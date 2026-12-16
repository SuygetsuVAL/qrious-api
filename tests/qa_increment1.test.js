import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import jsQR from "jsqr";
import { PNG } from "pngjs";
import { createApp } from "../src/server.js";

async function startIsolatedServer(t) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "presensio-qa-inc1-"));
  const dbPath = path.join(tmpDir, "qa.db");
  const { server, db } = createApp({ dbPath });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  return { baseUrl, db };
}

function decodeQrPngBuffer(buf) {
  const parsed = PNG.sync.read(buf);
  const clamped = new Uint8ClampedArray(parsed.data.buffer, parsed.data.byteOffset, parsed.data.byteLength);
  return jsQR(clamped, parsed.width, parsed.height);
}

test("TC-01 [US-01]: Menolak seluruh field kosong dengan HTTP 400 dan pesan error spesifik", async (t) => {
  const { baseUrl } = await startIsolatedServer(t);
  const res = await fetch(`${baseUrl}/api/registrations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      seminar_id: "",
      full_name: "",
      nim_instansi: "",
      email: "",
      whatsapp: "",
    }),
  });
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.ok(body.fields.seminar_id);
  assert.ok(body.fields.full_name);
  assert.ok(body.fields.nim_instansi);
  assert.ok(body.fields.email);
  assert.ok(body.fields.whatsapp);
});

test("TC-02 [US-01]: Menolak panjang Nama (<3) dan NIM/Instansi (<4)", async (t) => {
  const { baseUrl } = await startIsolatedServer(t);
  const res = await fetch(`${baseUrl}/api/registrations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      seminar_id: 1,
      full_name: "Al",
      nim_instansi: "123",
      email: "valid@kampus.ac.id",
      whatsapp: "081234567890",
    }),
  });
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.ok(body.fields.full_name);
  assert.ok(body.fields.nim_instansi);
  assert.equal(body.fields.email, undefined);
  assert.equal(body.fields.whatsapp, undefined);
});

test("TC-03 [US-01]: Menolak berbagai format email tidak valid", async (t) => {
  const { baseUrl } = await startIsolatedServer(t);
  const badEmails = ["bukan-email", "habibi@", "@kampus.ac.id", "habibi@kampus", "a b@kampus.ac.id"];
  for (const email of badEmails) {
    const res = await fetch(`${baseUrl}/api/registrations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        seminar_id: 1,
        full_name: "Wan Nur Habibi",
        nim_instansi: "6304240078",
        email,
        whatsapp: "081234567890",
      }),
    });
    assert.equal(res.status, 400, `Email invalid "${email}" harus ditolak 400`);
    const body = await res.json();
    assert.ok(body.fields.email);
  }
});

test("TC-04 [US-01]: Validasi format nomor WhatsApp salah (400) dan valid Indonesia (201)", async (t) => {
  const { baseUrl } = await startIsolatedServer(t);
  const badPhones = ["12345", "071234567890", "08123", "abcd08123456", "+14155552671"];
  for (const whatsapp of badPhones) {
    const res = await fetch(`${baseUrl}/api/registrations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        seminar_id: 1,
        full_name: "Peserta Uji WA",
        nim_instansi: "6304240999",
        email: "wa-test@kampus.ac.id",
        whatsapp,
      }),
    });
    assert.equal(res.status, 400, `WA invalid "${whatsapp}" harus ditolak 400`);
    const body = await res.json();
    assert.ok(body.fields.whatsapp);
  }

  const validFormats = ["081234567890", "+6281234567891", "62812-3456-7892"];
  for (let i = 0; i < validFormats.length; i++) {
    const res = await fetch(`${baseUrl}/api/registrations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        seminar_id: 1,
        full_name: `Peserta Valid ${i + 1}`,
        nim_instansi: `630424010${i}`,
        email: `valid${i}@kampus.ac.id`,
        whatsapp: validFormats[i],
      }),
    });
    assert.equal(res.status, 201, `WA valid "${validFormats[i]}" harus diterima 201`);
  }
});

test("TC-05 [US-01]: Menolak duplikat pendaftaran berdasarkan Email atau NIM pada seminar sama (409)", async (t) => {
  const { baseUrl } = await startIsolatedServer(t);
  const first = await fetch(`${baseUrl}/api/registrations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      seminar_id: 1,
      full_name: "Wan Nur Habibi",
      nim_instansi: "6304240078",
      email: "habibi@kampus.ac.id",
      whatsapp: "081234567890",
    }),
  });
  assert.equal(first.status, 201);
  const firstData = await first.json();

  // Duplikat Email (NIM beda)
  const dupEmail = await fetch(`${baseUrl}/api/registrations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      seminar_id: 1,
      full_name: "Orang Lain",
      nim_instansi: "6304249999",
      email: "HABIBI@kampus.ac.id",
      whatsapp: "081355667788",
    }),
  });
  assert.equal(dupEmail.status, 409);
  const dupEmailBody = await dupEmail.json();
  assert.equal(dupEmailBody.existing_ticket, firstData.registration.ticket_code);

  // Duplikat NIM (Email beda)
  const dupNim = await fetch(`${baseUrl}/api/registrations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      seminar_id: 1,
      full_name: "Wan Nur Habibi",
      nim_instansi: "6304240078",
      email: "habibi.alt@kampus.ac.id",
      whatsapp: "081355667788",
    }),
  });
  assert.equal(dupNim.status, 409);

  // Peserta sama boleh mendaftar di seminar lain (seminar_id: 2)
  const otherSem = await fetch(`${baseUrl}/api/registrations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      seminar_id: 2,
      full_name: "Wan Nur Habibi",
      nim_instansi: "6304240078",
      email: "habibi@kampus.ac.id",
      whatsapp: "081234567890",
    }),
  });
  assert.equal(otherSem.status, 201);
});

test("TC-06 [US-01]: Validasi batas kuota penuh (409), seminar CLOSED (400) & tidak ditemukan (404)", async (t) => {
  const { baseUrl, db } = await startIsolatedServer(t);

  // Seminar tidak ditemukan
  const notFound = await fetch(`${baseUrl}/api/registrations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      seminar_id: 9999,
      full_name: "Test User",
      nim_instansi: "6304240111",
      email: "nf@kampus.ac.id",
      whatsapp: "081234567890",
    }),
  });
  assert.equal(notFound.status, 404);

  // Buat seminar kuota = 1 dan seminar CLOSED
  db.prepare(`
    INSERT INTO seminars (code, title, category, speaker, organizer, event_date, location, quota, description, status)
    VALUES ('LIM26-0001', 'Seminar Kuota Terbatas', 'Workshop', 'Pembicara', 'Panitia', '30 Des 2026', 'Ruang 1', 1, 'Deskripsi uji kuota penuh.', 'OPEN')
  `).run();
  db.prepare(`
    INSERT INTO seminars (code, title, category, speaker, organizer, event_date, location, quota, description, status)
    VALUES ('CLS26-0002', 'Seminar Ditutup', 'Workshop', 'Pembicara', 'Panitia', '30 Des 2026', 'Ruang 2', 10, 'Deskripsi uji seminar ditutup.', 'CLOSED')
  `).run();

  const limId = db.prepare("SELECT id FROM seminars WHERE code = 'LIM26-0001'").get().id;
  const clsId = db.prepare("SELECT id FROM seminars WHERE code = 'CLS26-0002'").get().id;

  const firstSeat = await fetch(`${baseUrl}/api/registrations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      seminar_id: limId,
      full_name: "Peserta Satu",
      nim_instansi: "6304240201",
      email: "seat1@kampus.ac.id",
      whatsapp: "081234567890",
    }),
  });
  assert.equal(firstSeat.status, 201);

  const secondSeat = await fetch(`${baseUrl}/api/registrations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      seminar_id: limId,
      full_name: "Peserta Dua",
      nim_instansi: "6304240202",
      email: "seat2@kampus.ac.id",
      whatsapp: "081234567891",
    }),
  });
  assert.equal(secondSeat.status, 409);

  const closedRes = await fetch(`${baseUrl}/api/registrations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      seminar_id: clsId,
      full_name: "Peserta Tutup",
      nim_instansi: "6304240203",
      email: "closed@kampus.ac.id",
      whatsapp: "081234567892",
    }),
  });
  assert.equal(closedRes.status, 400);
});

test("TC-07 [US-02]: Stress-test keunikan 50 tiket registrasi berturut-turut (0 kolisi)", async (t) => {
  const { baseUrl } = await startIsolatedServer(t);
  const ticketSet = new Set();

  for (let i = 1; i <= 50; i++) {
    const res = await fetch(`${baseUrl}/api/registrations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        seminar_id: 1,
        full_name: `Peserta Stress ${i}`,
        nim_instansi: `630424${String(1000 + i)}`,
        email: `stress${i}@kampus.ac.id`,
        whatsapp: `08123456${String(1000 + i)}`,
      }),
    });
    assert.equal(res.status, 201);
    const data = await res.json();
    assert.match(data.registration.ticket_code, /^PRS-SEM26-[0-9A-F]{4}$/);
    assert.equal(data.registration.ticket_status, "TERDAFTAR");
    ticketSet.add(data.registration.ticket_code);
  }

  assert.equal(ticketSet.size, 50, "Seluruh 50 kode tiket wajib 100% unik");
});

test("TC-08 [US-02]: Keunikan Regenerate QR Code Sesi Penyelenggara (10x berturut-turut)", async (t) => {
  const { baseUrl } = await startIsolatedServer(t);
  const login = await fetch(`${baseUrl}/api/admin/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "admin", password: "presensio2026" }),
  });
  assert.equal(login.status, 200);
  const { token } = await login.json();

  const generatedCodes = new Set(["SEM26-8492"]);
  let prev = "SEM26-8492";
  for (let i = 0; i < 10; i++) {
    const res = await fetch(`${baseUrl}/api/admin/seminars/1/regenerate-qr`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    const nextCode = data.seminar.code;
    assert.notEqual(nextCode, prev);
    assert.match(nextCode, /^[A-Z]{3}26-\d{4}$/);
    generatedCodes.add(nextCode);
    prev = nextCode;
  }
  assert.ok(generatedCodes.size >= 10);
});

test("TC-09 [US-02]: Verifikasi keterbacaan optik (decode nyata) QR Code Tiket & Sesi via jsQR", async (t) => {
  const { baseUrl } = await startIsolatedServer(t);

  // Buat tiket nyata
  const regRes = await fetch(`${baseUrl}/api/registrations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      seminar_id: 1,
      full_name: "Wan Nur Habibi",
      nim_instansi: "6304240078",
      email: "habibi.qr@kampus.ac.id",
      whatsapp: "081234567890",
    }),
  });
  assert.equal(regRes.status, 201);
  const { registration } = await regRes.json();

  const payloadsToVerify = [registration.ticket_code, registration.seminar_code];
  for (const expectedPayload of payloadsToVerify) {
    // 1. Cek format SVG valid
    const svgRes = await fetch(`${baseUrl}/api/qr?text=${encodeURIComponent(expectedPayload)}`);
    assert.equal(svgRes.status, 200);
    assert.ok((svgRes.headers.get("content-type") || "").includes("image/svg+xml"));
    const svgText = await svgRes.text();
    assert.ok(svgText.includes("<svg") && svgText.includes("viewBox"));

    // 2. Cek format PNG & decode optik nyata dengan jsQR
    const pngRes = await fetch(`${baseUrl}/api/qr?text=${encodeURIComponent(expectedPayload)}&format=png`);
    assert.equal(pngRes.status, 200);
    assert.ok((pngRes.headers.get("content-type") || "").includes("image/png"));
    const buf = Buffer.from(await pngRes.arrayBuffer());
    const decoded = decodeQrPngBuffer(buf);
    assert.ok(decoded, `QR Code untuk "${expectedPayload}" gagal terbaca oleh decoder optik jsQR`);
    assert.equal(decoded.data, expectedPayload, "Payload hasil decode QR harus 100% sama persis");
  }
});

test("TC-10 [US-02]: Alur Scan QR EdLink menolak kode sesi salah (400) dan mencatat HADIR pada token 5s + GPS valid (200)", async (t) => {
  const { baseUrl } = await startIsolatedServer(t);

  const regRes = await fetch(`${baseUrl}/api/registrations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      seminar_id: 1,
      full_name: "Aulia Rahma",
      nim_instansi: "6304240104",
      email: "aulia@kampus.ac.id",
      whatsapp: "081399001122",
    }),
  });
  assert.equal(regRes.status, 201);
  const { registration } = await regRes.json();

  // Kode sesi salah
  const wrongScan = await fetch(`${baseUrl}/api/attendance/scan`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ticket_code: registration.ticket_code,
      qr_token: "WRONG-9999.12345.DEADBEEF",
      latitude: 1.4547,
      longitude: 102.1508,
    }),
  });
  assert.equal(wrongScan.status, 400);

  // Ambil live 5s QR dari admin
  const login = await fetch(`${baseUrl}/api/admin/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "admin", password: "presensio2026" }),
  });
  const { token } = await login.json();
  const liveQr = await (
    await fetch(`${baseUrl}/api/admin/seminars/1/live-qr`, {
      headers: { Authorization: `Bearer ${token}` },
    })
  ).json();

  // Scan dengan token dinamis aktif + GPS dalam area (0m)
  const okScan = await fetch(`${baseUrl}/api/attendance/scan`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ticket_code: registration.ticket_code,
      qr_token: liveQr.dynamic_token,
      latitude: 1.4547,
      longitude: 102.1508,
    }),
  });
  assert.equal(okScan.status, 200);
  const scanned = await okScan.json();
  assert.equal(scanned.registration.ticket_status, "HADIR");
  assert.ok(scanned.registration.attended_at);
});
