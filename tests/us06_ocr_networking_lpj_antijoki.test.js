import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createApp } from "../src/server.js";
import { terminateOcrWorker } from "../src/ocr_service.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.join(__dirname, "fixtures");

async function bootServer(t) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "presensio-us06-"));
  const dbPath = path.join(tmpDir, "us06.db");
  const { server } = createApp({ dbPath, nowFn: () => 1_765_000_000_000 });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const loginRes = await fetch(`${baseUrl}/api/admin/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "admin", password: "presensio2026" }),
  });
  const { token: adminToken } = await loginRes.json();

  return { baseUrl, adminToken };
}

test.after(async () => {
  await terminateOcrWorker();
});

test("US06-01: Smart OCR API mengekstrak teks identitas (NIK, Nama, Instansi) dari gambar kartu nyata", async (t) => {
  const { baseUrl } = await bootServer(t);
  const imgB64 = fs.readFileSync(path.join(FIXTURES_DIR, "sample_id_card.png")).toString("base64");

  const res = await fetch(`${baseUrl}/api/ocr/extract`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      mode: "identity",
      image_base64: `data:image/png;base64,${imgB64}`,
    }),
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.mode, "identity");
  assert.ok(data.raw_text.length > 10);
  assert.equal(data.extracted.identity_type, "NIK");
  assert.equal(data.extracted.nim_instansi, "1403011205980002");
  assert.match(data.extracted.full_name, /Budi Santoso/i);
  assert.match(data.extracted.organization, /Teknologi Nusantara/i);
});

test("US06-02: Smart OCR Nota mengekstrak vendor & total biaya Rp 1.150.000 (dan wajib auth Admin)", async (t) => {
  const { baseUrl, adminToken } = await bootServer(t);
  const imgB64 = fs.readFileSync(path.join(FIXTURES_DIR, "sample_nota_pengeluaran.png")).toString("base64");

  // Tanpa auth admin -> 401
  const unauth = await fetch(`${baseUrl}/api/ocr/extract`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ mode: "receipt", image_base64: `data:image/png;base64,${imgB64}` }),
  });
  assert.equal(unauth.status, 401);

  const res = await fetch(`${baseUrl}/api/ocr/extract`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${adminToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ mode: "receipt", image_base64: `data:image/png;base64,${imgB64}` }),
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.mode, "receipt");
  assert.match(data.extracted.vendor_name, /PERCETAKAN KAMPUS JAYA/i);
  assert.equal(data.extracted.amount_idr, 1150000);
});

test("US06-03: Identitas Umum (NIK/NIP/NIM) & Micro-Networking menjaga privasi (tanpa email/WA/nomor identitas)", async (t) => {
  const { baseUrl } = await bootServer(t);

  // Peserta publik (opt-in networking = true) pakai NIK umum
  const r1 = await fetch(`${baseUrl}/api/registrations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      seminar_id: 1,
      full_name: "Budi Santoso",
      identity_type: "NIK",
      nim_instansi: "1403011205980002",
      organization: "PT Teknologi Nusantara",
      bio_networking: "Software Architect fokus AI & Cloud",
      networking_opt_in: true,
      email: "budi@nusantara.id",
      whatsapp: "081234567891",
    }),
  });
  assert.equal(r1.status, 201);

  // Peserta privat (opt-in networking = false) pakai NIP dosen
  const r2 = await fetch(`${baseUrl}/api/registrations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      seminar_id: 1,
      full_name: "Dr. Rina Sari",
      identity_type: "NIP",
      nim_instansi: "198805142015042001",
      organization: "Politeknik Negeri",
      bio_networking: "Peneliti Data Science",
      networking_opt_in: false,
      email: "rina@kampus.ac.id",
      whatsapp: "081234567892",
    }),
  });
  assert.equal(r2.status, 201);

  const netRes = await fetch(`${baseUrl}/api/seminars/1/networking`);
  assert.equal(netRes.status, 200);
  const net = await netRes.json();
  assert.equal(net.total_profiles, 1);
  assert.equal(net.profiles[0].full_name, "Budi Santoso");
  assert.equal(net.profiles[0].identity_type, "NIK");
  assert.equal(net.profiles[0].organization, "PT Teknologi Nusantara");

  // Pastikan data sensitif TIDAK bocor ke endpoint publik Micro-Networking
  assert.equal(net.profiles[0].email, undefined);
  assert.equal(net.profiles[0].whatsapp, undefined);
  assert.equal(net.profiles[0].nim_instansi, undefined);
});

test("US06-04: Kunci Perangkat Anti-Joki (1 perangkat hanya bisa check-in 1 peserta per seminar -> 403 DEVICE_LOCKED)", async (t) => {
  const { baseUrl, adminToken } = await bootServer(t);

  const regA = (
    await (
      await fetch(`${baseUrl}/api/registrations`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          seminar_id: 1,
          full_name: "Peserta Asli",
          identity_type: "NIM",
          nim_instansi: "6304240078",
          organization: "Politeknik",
          email: "asli@kampus.ac.id",
          whatsapp: "081234567801",
        }),
      })
    ).json()
  ).registration;

  const regB = (
    await (
      await fetch(`${baseUrl}/api/registrations`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          seminar_id: 1,
          full_name: "Teman Titip Absen",
          identity_type: "UMUM",
          nim_instansi: "UMUM-2026-099",
          organization: "Umum",
          email: "titip@kampus.ac.id",
          whatsapp: "081234567802",
        }),
      })
    ).json()
  ).registration;

  const liveQr = await (
    await fetch(`${baseUrl}/api/admin/seminars/1/live-qr`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    })
  ).json();

  // Peserta A check-in memakai HP DEV-HP-001 -> 200 HADIR
  const scanA = await fetch(`${baseUrl}/api/attendance/scan`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ticket_code: regA.ticket_code,
      qr_token: liveQr.dynamic_token,
      latitude: 1.4547,
      longitude: 102.1508,
      device_id: "DEV-HP-001",
    }),
  });
  assert.equal(scanA.status, 200);

  // Peserta B mencoba nitip check-in memakai HP YANG SAMA (DEV-HP-001) -> 403 DEVICE_LOCKED!
  const scanBJoki = await fetch(`${baseUrl}/api/attendance/scan`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ticket_code: regB.ticket_code,
      qr_token: liveQr.dynamic_token,
      latitude: 1.4547,
      longitude: 102.1508,
      device_id: "DEV-HP-001",
    }),
  });
  assert.equal(scanBJoki.status, 403);
  const jokiBody = await scanBJoki.json();
  assert.equal(jokiBody.code, "DEVICE_LOCKED");

  // Peserta B check-in memakai HP miliknya sendiri (DEV-HP-002) -> 200 HADIR!
  const scanBValid = await fetch(`${baseUrl}/api/attendance/scan`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ticket_code: regB.ticket_code,
      qr_token: liveQr.dynamic_token,
      latitude: 1.4547,
      longitude: 102.1508,
      device_id: "DEV-HP-002",
    }),
  });
  assert.equal(scanBValid.status, 200);
});

test("US06-05: Generator AI LPJ merangkum data kehadiran, sebaran identitas, blokir anti-joki & nota OCR", async (t) => {
  const { baseUrl, adminToken } = await bootServer(t);
  const auth = { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" };

  // Daftar + Check-in 1 peserta NIK
  const reg = (
    await (
      await fetch(`${baseUrl}/api/registrations`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          seminar_id: 1,
          full_name: "Budi Santoso",
          identity_type: "NIK",
          nim_instansi: "1403011205980002",
          organization: "PT Teknologi Nusantara",
          email: "budi.lpj@nusantara.id",
          whatsapp: "081234567893",
        }),
      })
    ).json()
  ).registration;

  await fetch(`${baseUrl}/api/admin/checkin`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ ticket_code: reg.ticket_code }),
  });

  // Simpan nota pengeluaran hasil OCR
  const expRes = await fetch(`${baseUrl}/api/admin/seminars/1/expenses`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({
      vendor_name: "PERCETAKAN KAMPUS JAYA",
      expense_date: "18/12/2026",
      item_summary: "Spanduk 3x1m & Konsumsi 100 Kotak",
      amount_idr: 1150000,
    }),
  });
  assert.equal(expRes.status, 201);

  // Generate AI LPJ
  const lpjRes = await fetch(`${baseUrl}/api/admin/seminars/1/generate-lpj`, {
    method: "POST",
    headers: auth,
  });
  assert.equal(lpjRes.status, 200);
  const lpj = await lpjRes.json();
  assert.equal(lpj.lpj_metrics.attendance_rate, 100);
  assert.equal(lpj.lpj_metrics.total_expense_idr, 1150000);
  assert.ok(lpj.lpj_draft.includes("NIK: 1"));
  assert.ok(lpj.lpj_draft.includes("PT Teknologi Nusantara"));
  assert.ok(lpj.lpj_draft.includes("PERCETAKAN KAMPUS JAYA"));
  assert.ok(lpj.lpj_draft.includes("1.150.000"));
});
