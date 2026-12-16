import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../src/server.js";

function setupServer() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "presensio-us01-"));
  const dbPath = path.join(tmpDir, "test.db");
  const { server } = createApp({ dbPath });
  return { server, tmpDir };
}

test("US-01: Daftar seminar, validasi form, simpan DB & status tiket TERDAFTAR -> HADIR", async (t) => {
  const { server, tmpDir } = setupServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 1. Cek GET /api/seminars
  const listRes = await fetch(`${baseUrl}/api/seminars`);
  assert.equal(listRes.status, 200);
  const listData = await listRes.json();
  assert.ok(Array.isArray(listData.seminars));
  assert.equal(listData.seminars.length, 3);
  const targetSeminar = listData.seminars[0];

  // 2. Cek validasi server menolak input tidak valid (400)
  const invalidRes = await fetch(`${baseUrl}/api/registrations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      seminar_id: targetSeminar.id,
      full_name: "A",
      nim_instansi: "12",
      email: "bukan-email",
      whatsapp: "12345",
    }),
  });
  assert.equal(invalidRes.status, 400);
  const invalidBody = await invalidRes.json();
  assert.ok(invalidBody.fields.full_name);
  assert.ok(invalidBody.fields.nim_instansi);
  assert.ok(invalidBody.fields.email);
  assert.ok(invalidBody.fields.whatsapp);

  // 3. Cek registrasi valid tersimpan ke DB dengan status TERDAFTAR (201)
  const createRes = await fetch(`${baseUrl}/api/registrations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      seminar_id: targetSeminar.id,
      full_name: "Wan Nur Habibi",
      nim_instansi: "6304240078",
      email: "habibi@kampus.ac.id",
      whatsapp: "081234567890",
    }),
  });
  assert.equal(createRes.status, 201);
  const created = await createRes.json();
  assert.equal(created.registration.ticket_status, "TERDAFTAR");
  assert.match(created.registration.ticket_code, /^PRS-SEM26-[0-9A-F]{4}$/);
  assert.equal(created.registration.seminar_title, targetSeminar.title);

  // 4. Cek tolak duplikasi pendaftaran untuk seminar & email/NIM yang sama (409)
  const dupRes = await fetch(`${baseUrl}/api/registrations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      seminar_id: targetSeminar.id,
      full_name: "Wan Nur Habibi",
      nim_instansi: "6304240078",
      email: "habibi@kampus.ac.id",
      whatsapp: "081234567890",
    }),
  });
  assert.equal(dupRes.status, 409);

  // 5. Cek GET /api/registrations?ticket=... memastikan data persist di SQLite
  const ticketCode = created.registration.ticket_code;
  const lookupRes = await fetch(`${baseUrl}/api/registrations?ticket=${encodeURIComponent(ticketCode)}`);
  assert.equal(lookupRes.status, 200);
  const lookupData = await lookupRes.json();
  assert.equal(lookupData.registrations.length, 1);
  assert.equal(lookupData.registrations[0].ticket_status, "TERDAFTAR");

  // 6. Cek Scan QR EdLink (token 5 detik aktif + GPS dalam area) mengubah TERDAFTAR -> HADIR
  const loginAdmin = await fetch(`${baseUrl}/api/admin/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "admin", password: "presensio2026" }),
  });
  const { token: adminToken } = await loginAdmin.json();
  const liveQr = await (
    await fetch(`${baseUrl}/api/admin/seminars/${targetSeminar.id}/live-qr`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    })
  ).json();

  const scanRes = await fetch(`${baseUrl}/api/attendance/scan`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ticket_code: ticketCode,
      qr_token: liveQr.dynamic_token,
      latitude: targetSeminar.latitude + 0.00005,
      longitude: targetSeminar.longitude + 0.00005,
    }),
  });
  assert.equal(scanRes.status, 200);
  const scanned = await scanRes.json();
  assert.equal(scanned.registration.ticket_status, "HADIR");
  assert.ok(scanned.registration.attended_at);

  // 7. Cek endpoint QR SVG real
  const qrRes = await fetch(`${baseUrl}/api/qr?text=${encodeURIComponent(ticketCode)}`);
  assert.equal(qrRes.status, 200);
  const qrSvg = await qrRes.text();
  assert.ok(qrSvg.includes("<svg"));

  // 8. Cek halaman publik (/) tidak memuat tombol/link menuju /admin
  const pubHtml = await (await fetch(`${baseUrl}/`)).text();
  assert.equal(pubHtml.includes("/admin"), false);
});

test("Admin Hidden Portal (/admin): Auth, CRUD Seminar, Regenerate QR, Data Peserta & CSV", async (t) => {
  const { server, tmpDir } = setupServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // Unauthenticated request ditolak 401
  const unauthRes = await fetch(`${baseUrl}/api/admin/overview`);
  assert.equal(unauthRes.status, 401);

  // Login dengan kredensial salah ditolak 401
  const badLogin = await fetch(`${baseUrl}/api/admin/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "admin", password: "salah" }),
  });
  assert.equal(badLogin.status, 401);

  // Login benar berhasil 200
  const loginRes = await fetch(`${baseUrl}/api/admin/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "admin", password: "presensio2026" }),
  });
  assert.equal(loginRes.status, 200);
  const { token } = await loginRes.json();
  assert.ok(token);

  const authHeaders = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
  };

  // Create seminar baru (auto-generate QR)
  const createRes = await fetch(`${baseUrl}/api/admin/seminars`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      title: "Kuliah Umum Cloud Security & DevSecOps",
      category: "Kuliah Umum",
      speaker: "Ir. Bagus Pratama",
      organizer: "Laboratorium Keamanan Siber",
      event_date: "28 Des 2026, 10:00 WIB",
      location: "Ruang Teater Gedung B",
      quota: 120,
      status: "OPEN",
      description: "Pembahasan praktis keamanan aplikasi web modern dan audit otomatis.",
    }),
  });
  assert.equal(createRes.status, 201);
  const created = await createRes.json();
  const semId = created.seminar.id;
  const initialCode = created.seminar.code;
  assert.match(initialCode, /^[A-Z]{3}26-\d{4}$/);

  // Regenerate QR Code baru
  const regenRes = await fetch(`${baseUrl}/api/admin/seminars/${semId}/regenerate-qr`, {
    method: "POST",
    headers: authHeaders,
  });
  assert.equal(regenRes.status, 200);
  const regenData = await regenRes.json();
  assert.notEqual(regenData.seminar.code, initialCode);

  // Edit seminar
  const editRes = await fetch(`${baseUrl}/api/admin/seminars/${semId}`, {
    method: "PUT",
    headers: authHeaders,
    body: JSON.stringify({
      title: "Kuliah Umum Cloud Security & DevSecOps (Revisi)",
      category: "Kuliah Umum",
      speaker: "Ir. Bagus Pratama",
      organizer: "Laboratorium Keamanan Siber",
      event_date: "28 Des 2026, 10:00 WIB",
      location: "Ruang Teater Gedung B",
      quota: 150,
      status: "OPEN",
      description: "Pembahasan praktis keamanan aplikasi web modern dan audit otomatis.",
    }),
  });
  assert.equal(editRes.status, 200);

  // Lihat data peserta & CSV
  const partRes = await fetch(`${baseUrl}/api/admin/seminars/${semId}/participants`, { headers: authHeaders });
  assert.equal(partRes.status, 200);
  const partData = await partRes.json();
  assert.ok(partData.lpj_draft.includes("LAPORAN PERTANGGUNGJAWABAN"));

  const csvRes = await fetch(`${baseUrl}/api/admin/seminars/${semId}/participants.csv`, { headers: authHeaders });
  assert.equal(csvRes.status, 200);
  assert.ok((await csvRes.text()).includes("Kode Tiket"));

  // Hapus seminar
  const delRes = await fetch(`${baseUrl}/api/admin/seminars/${semId}`, {
    method: "DELETE",
    headers: authHeaders,
  });
  assert.equal(delRes.status, 200);
});
