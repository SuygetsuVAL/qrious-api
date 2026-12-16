import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../src/server.js";

async function bootServer(t) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "presensio-us04-"));
  const dbPath = path.join(tmpDir, "us04.db");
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

test("US04-01: Counter real-time (total pendaftar, hadir, belum hadir, persentase) & live SSE /api/admin/events", async (t) => {
  const { baseUrl, adminToken } = await bootServer(t);
  const auth = { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" };

  // Tanpa auth SSE ditolak 401
  const unauthSse = await fetch(`${baseUrl}/api/admin/events`);
  assert.equal(unauthSse.status, 401);

  // Sambungkan klien SSE terautentikasi
  const controller = new AbortController();
  const sseRes = await fetch(`${baseUrl}/api/admin/events`, {
    headers: { Authorization: `Bearer ${adminToken}` },
    signal: controller.signal,
  });
  assert.equal(sseRes.status, 200);
  assert.ok((sseRes.headers.get("content-type") || "").includes("text/event-stream"));

  const reader = sseRes.body.getReader();
  const decoder = new TextDecoder();
  let streamBuf = "";

  async function readUntil(substring, timeoutMs = 4000) {
    const deadline = Date.now() + timeoutMs;
    while (!streamBuf.includes(substring)) {
      if (Date.now() > deadline) throw new Error(`Timeout menunggu SSE "${substring}", buffer=${streamBuf}`);
      const { value, done } = await reader.read();
      if (done) break;
      streamBuf += decoder.decode(value, { stream: true });
    }
  }

  await readUntil("event: connected");

  // Daftarkan 2 peserta -> SSE menerima event pendaftaran
  const r1 = (
    await (
      await fetch(`${baseUrl}/api/registrations`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          seminar_id: 1,
          full_name: "Wan Nur Habibi",
          identity_type: "NIM",
          nim_instansi: "6304240078",
          organization: "Politeknik Negeri",
          email: "habibi.us04@kampus.ac.id",
          whatsapp: "081234560101",
        }),
      })
    ).json()
  ).registration;

  const r2 = (
    await (
      await fetch(`${baseUrl}/api/registrations`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          seminar_id: 1,
          full_name: "Siti Rahmawati",
          identity_type: "NIK",
          nim_instansi: "1403011205980088",
          organization: "PT Karya Digital",
          email: "siti.us04@digital.id",
          whatsapp: "081234560102",
        }),
      })
    ).json()
  ).registration;

  await readUntil("event: attendance_update");
  assert.ok(streamBuf.includes("Wan Nur Habibi"));

  // Check-in 1 peserta -> SSE langsung push status HADIR & counter naik ke 50%
  const chk = await fetch(`${baseUrl}/api/admin/checkin`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ ticket_code: r1.ticket_code, seminar_id: 1 }),
  });
  assert.equal(chk.status, 200);
  await readUntil('"ticket_status":"HADIR"');

  const ov = await (await fetch(`${baseUrl}/api/admin/overview`, { headers: auth })).json();
  assert.equal(ov.kpi.total_registered, 2);
  assert.equal(ov.kpi.total_attended, 1);
  assert.equal(ov.kpi.total_not_attended, 1);
  assert.equal(ov.kpi.attendance_rate, 50);

  controller.abort();
  await reader.cancel().catch(() => {});
  assert.ok(r2.ticket_code);
});

test("US04-02: Pencarian Nama/NIM/Instansi & Filter Status Hadir / Belum Hadir pada Tabel Peserta", async (t) => {
  const { baseUrl, adminToken } = await bootServer(t);
  const auth = { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" };

  const fixtures = [
    { full_name: "Wan Nur Habibi", identity_type: "NIM", nim_instansi: "6304240078", organization: "Politeknik Negeri", email: "habibi@k.ac.id", whatsapp: "081234560201" },
    { full_name: "Rezkiawan Pratama", identity_type: "NIM", nim_instansi: "6304240099", organization: "Himpunan Mahasiswa RPL", email: "rezki@k.ac.id", whatsapp: "081234560202" },
    { full_name: "Budi Santoso", identity_type: "NIK", nim_instansi: "1403011205980002", organization: "PT Teknologi Nusantara", email: "budi@n.id", whatsapp: "081234560203" },
  ];
  const regs = [];
  for (const f of fixtures) {
    const res = await fetch(`${baseUrl}/api/registrations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ seminar_id: 1, ...f }),
    });
    assert.equal(res.status, 201);
    regs.push((await res.json()).registration);
  }

  // Check-in hanya peserta ke-1 dan ke-3 (2 Hadir, 1 Belum Hadir -> 67%)
  await fetch(`${baseUrl}/api/admin/checkin`, { method: "POST", headers: auth, body: JSON.stringify({ ticket_code: regs[0].ticket_code }) });
  await fetch(`${baseUrl}/api/admin/checkin`, { method: "POST", headers: auth, body: JSON.stringify({ ticket_code: regs[2].ticket_code }) });

  // 1. Semua peserta
  const all = await (await fetch(`${baseUrl}/api/admin/seminars/1/participants`, { headers: auth })).json();
  assert.equal(all.stats.total_registered, 3);
  assert.equal(all.stats.total_attended, 2);
  assert.equal(all.stats.total_not_attended, 1);
  assert.equal(all.stats.attendance_rate, 67);
  assert.equal(all.participants.length, 3);

  // 2. Filter status HADIR
  const hadir = await (await fetch(`${baseUrl}/api/admin/seminars/1/participants?status=HADIR`, { headers: auth })).json();
  assert.equal(hadir.participants.length, 2);
  assert.ok(hadir.participants.every((p) => p.ticket_status === "HADIR"));

  // 3. Filter status BELUM_HADIR
  const belum = await (await fetch(`${baseUrl}/api/admin/seminars/1/participants?status=BELUM_HADIR`, { headers: auth })).json();
  assert.equal(belum.participants.length, 1);
  assert.equal(belum.participants[0].full_name, "Rezkiawan Pratama");
  assert.equal(belum.participants[0].ticket_status, "TERDAFTAR");

  // 4. Pencarian berdasarkan NIM
  const byNim = await (await fetch(`${baseUrl}/api/admin/seminars/1/participants?q=6304240078`, { headers: auth })).json();
  assert.equal(byNim.participants.length, 1);
  assert.equal(byNim.participants[0].full_name, "Wan Nur Habibi");

  // 5. Kombinasi pencarian nama + filter status HADIR
  const comboHit = await (await fetch(`${baseUrl}/api/admin/seminars/1/participants?q=Budi&status=HADIR`, { headers: auth })).json();
  assert.equal(comboHit.participants.length, 1);
  assert.equal(comboHit.participants[0].nim_instansi, "1403011205980002");

  const comboMiss = await (await fetch(`${baseUrl}/api/admin/seminars/1/participants?q=Rezkiawan&status=HADIR`, { headers: auth })).json();
  assert.equal(comboMiss.participants.length, 0);
});

test("US04-03: Ekspor Daftar Hadir Format CSV & Excel (.xls) Mendukung Filter Aktif & Anti Formula Injection", async (t) => {
  const { baseUrl, adminToken } = await bootServer(t);
  const auth = { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" };

  const r1 = (
    await (
      await fetch(`${baseUrl}/api/registrations`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          seminar_id: 1,
          full_name: "Aulia Rahma",
          identity_type: "NIM",
          nim_instansi: "6304240301",
          organization: "Politeknik Negeri",
          email: "aulia.exp@kampus.ac.id",
          whatsapp: "081234560301",
        }),
      })
    ).json()
  ).registration;

  await fetch(`${baseUrl}/api/registrations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      seminar_id: 1,
      full_name: "=HYPERLINK(\"http://evil\",\"Klik\")",
      identity_type: "UMUM",
      nim_instansi: "UMUM-2026-88",
      organization: "Komunitas Web",
      email: "belum.exp@komunitas.id",
      whatsapp: "081234560302",
    }),
  });

  await fetch(`${baseUrl}/api/admin/checkin`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ ticket_code: r1.ticket_code }),
  });

  // 1. Ekspor CSV terfilter hanya status HADIR
  const csvHadir = await fetch(`${baseUrl}/api/admin/seminars/1/participants.csv?status=HADIR`, { headers: auth });
  assert.equal(csvHadir.status, 200);
  const csvText = await csvHadir.text();
  assert.ok(csvText.includes("Aulia Rahma"));
  assert.equal(csvText.includes("UMUM-2026-88"), false, "CSV filter HADIR tidak boleh memuat peserta belum hadir");

  // 2. Ekspor Excel (.xls) penuh — wajib XML SpreadsheetML valid + ringkasan persentase + anti formula injection
  const xlsRes = await fetch(`${baseUrl}/api/admin/seminars/1/participants.xls`, { headers: auth });
  assert.equal(xlsRes.status, 200);
  assert.ok((xlsRes.headers.get("content-type") || "").includes("application/vnd.ms-excel"));
  assert.ok((xlsRes.headers.get("content-disposition") || "").includes(".xls"));
  const xlsText = await xlsRes.text();
  assert.ok(xlsText.includes("<Workbook") && xlsText.includes("DAFTAR HADIR PESERTA"));
  assert.ok(xlsText.includes("Persentase Kehadiran: 50%"));
  assert.ok(xlsText.includes("Aulia Rahma"));
  assert.ok(xlsText.includes("&apos;=HYPERLINK"), "Excel export wajib menetralkan formula injection");

  // 3. Ekspor Excel (.xls) terfilter BELUM_HADIR
  const xlsBelum = await fetch(`${baseUrl}/api/admin/seminars/1/participants.xls?status=BELUM_HADIR`, { headers: auth });
  assert.equal(xlsBelum.status, 200);
  const xlsBelumText = await xlsBelum.text();
  assert.equal(xlsBelumText.includes("Aulia Rahma"), false);
  assert.ok(xlsBelumText.includes("BELUM HADIR"));

  // 4. Tanpa auth ditolak 401
  const unauthXls = await fetch(`${baseUrl}/api/admin/seminars/1/participants.xls`);
  assert.equal(unauthXls.status, 401);
});
