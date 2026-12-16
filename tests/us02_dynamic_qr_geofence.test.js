import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import jsQR from "jsqr";
import { PNG } from "pngjs";
import { createApp } from "../src/server.js";

async function startClockControlledServer(t, initialTimeMs) {
  let currentNow = initialTimeMs;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "presensio-us02-geo-"));
  const dbPath = path.join(tmpDir, "us02.db");
  const { server } = createApp({ dbPath, nowFn: () => currentNow });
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

  return {
    baseUrl,
    adminToken,
    advanceMs(ms) {
      currentNow += ms;
    },
  };
}

test("US02-01: Registrasi menghasilkan token/hash unik (SHA-256) per peserta-acara & tersimpan di riwayat", async (t) => {
  const { baseUrl } = await startClockControlledServer(t, 1_765_000_000_000);
  const hashes = new Set();

  for (let i = 1; i <= 5; i++) {
    const res = await fetch(`${baseUrl}/api/registrations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        seminar_id: 1,
        full_name: `Peserta Hash ${i}`,
        nim_instansi: `630424050${i}`,
        email: `hash${i}@kampus.ac.id`,
        whatsapp: `08123456789${i}`,
      }),
    });
    assert.equal(res.status, 201);
    const { registration } = await res.json();
    assert.match(registration.ticket_hash, /^[0-9A-F]{24}$/);
    hashes.add(registration.ticket_hash);

    // Pastikan salinan tiket & hash tersedia di endpoint riwayat / notifikasi
    const hist = await (await fetch(`${baseUrl}/api/registrations?ticket=${registration.ticket_code}`)).json();
    assert.equal(hist.registrations[0].ticket_hash, registration.ticket_hash);
  }
  assert.equal(hashes.size, 5);
});

test("US02-02: QR Dinamis berubah tiap 10 detik — QR sebelumnya langsung INVALID (410), QR terbaru tetap bisa absensi (200)", async (t) => {
  const { baseUrl, adminToken, advanceMs } = await startClockControlledServer(t, 1_765_000_000_000);

  // Daftar peserta dulu
  const regRes = await fetch(`${baseUrl}/api/registrations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      seminar_id: 1,
      full_name: "Wan Nur Habibi",
      nim_instansi: "6304240078",
      email: "habibi.5s@kampus.ac.id",
      whatsapp: "081234567890",
    }),
  });
  const { registration } = await regRes.json();

  // Ambil QR pada t = 0 detik (slot N)
  const qrSlot1 = await (
    await fetch(`${baseUrl}/api/admin/seminars/1/live-qr`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    })
  ).json();

  // Majukan waktu 10 detik (10000ms -> masuk slot N+1)
  advanceMs(10000);

  const qrSlot2 = await (
    await fetch(`${baseUrl}/api/admin/seminars/1/live-qr`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    })
  ).json();

  // Token QR wajib berubah setiap 5 detik
  assert.notEqual(qrSlot1.dynamic_token, qrSlot2.dynamic_token);
  assert.equal(qrSlot2.slot, qrSlot1.slot + 1);

  // Scan memakai QR lama (slot N) HARUS DITOLAK 410 QR_EXPIRED!
  const expiredScan = await fetch(`${baseUrl}/api/attendance/scan`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ticket_code: registration.ticket_code,
      qr_token: qrSlot1.dynamic_token,
      latitude: 1.4547,
      longitude: 102.1508,
    }),
  });
  assert.equal(expiredScan.status, 410);
  const expBody = await expiredScan.json();
  assert.equal(expBody.code, "QR_EXPIRED");
  assert.equal(expBody.can_retry_latest_qr, true);

  // Peserta TETAP BISA absensi dengan memindai QR terbaru (slot N+1)!
  const freshScan = await fetch(`${baseUrl}/api/attendance/scan`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ticket_code: registration.ticket_code,
      qr_token: qrSlot2.dynamic_token,
      latitude: 1.4547,
      longitude: 102.1508,
    }),
  });
  assert.equal(freshScan.status, 200);
  const okBody = await freshScan.json();
  assert.equal(okBody.registration.ticket_status, "HADIR");
});

test("US02-03: GPS Geofencing EdLink — scan di luar area seminar ditolak (403 OUT_OF_RANGE) & tercatat di audit log, dalam area berhasil (200)", async (t) => {
  const { baseUrl, adminToken } = await startClockControlledServer(t, 1_765_000_010_000);

  const regRes = await fetch(`${baseUrl}/api/registrations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      seminar_id: 1,
      full_name: "Rezkiawan",
      nim_instansi: "6304240069",
      email: "rezki.geo@kampus.ac.id",
      whatsapp: "081355667788",
    }),
  });
  const { registration } = await regRes.json();

  const liveQr = await (
    await fetch(`${baseUrl}/api/admin/seminars/1/live-qr`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    })
  ).json();

  // 1. Tanpa koordinat GPS -> 400 GPS_REQUIRED
  const noGps = await fetch(`${baseUrl}/api/attendance/scan`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ticket_code: registration.ticket_code,
      qr_token: liveQr.dynamic_token,
    }),
  });
  assert.equal(noGps.status, 400);
  assert.equal((await noGps.json()).code, "GPS_REQUIRED");

  // 2. Di luar radius seminar (~550m dari venue 1.4547, 102.1508; radius 100m) -> 403 OUT_OF_RANGE
  const outsideRes = await fetch(`${baseUrl}/api/attendance/scan`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ticket_code: registration.ticket_code,
      qr_token: liveQr.dynamic_token,
      latitude: 1.4592,
      longitude: 102.1528,
    }),
  });
  assert.equal(outsideRes.status, 403);
  const outBody = await outsideRes.json();
  assert.equal(outBody.code, "OUT_OF_RANGE");
  assert.ok(outBody.distance_m > 100);

  // 3. Di dalam radius seminar (~12m dari venue) -> 200 HADIR
  const insideRes = await fetch(`${baseUrl}/api/attendance/scan`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ticket_code: registration.ticket_code,
      qr_token: liveQr.dynamic_token,
      latitude: 1.4548,
      longitude: 102.15085,
    }),
  });
  assert.equal(insideRes.status, 200);
  const inBody = await insideRes.json();
  assert.equal(inBody.registration.ticket_status, "HADIR");
  assert.ok(inBody.distance_m <= 100);

  // 4. Pastikan Admin audit log mencatat blokir OUT_OF_RANGE dan VALID_ATTENDANCE
  const partData = await (
    await fetch(`${baseUrl}/api/admin/seminars/1/participants`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    })
  ).json();
  const codes = partData.audit_logs.map((l) => l.result_code);
  assert.ok(codes.includes("OUT_OF_RANGE"));
  assert.ok(codes.includes("VALID_ATTENDANCE"));
});

test("US02-04: Optical Decode jsQR memverifikasi keterbacaan token QR Dinamis 5 detik", async (t) => {
  const { baseUrl, adminToken } = await startClockControlledServer(t, 1_765_000_020_000);
  const liveQr = await (
    await fetch(`${baseUrl}/api/admin/seminars/1/live-qr`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    })
  ).json();

  const pngRes = await fetch(`${baseUrl}/api/qr?text=${encodeURIComponent(liveQr.dynamic_token)}&format=png`);
  assert.equal(pngRes.status, 200);
  const parsed = PNG.sync.read(Buffer.from(await pngRes.arrayBuffer()));
  const decoded = jsQR(new Uint8ClampedArray(parsed.data.buffer, parsed.data.byteOffset, parsed.data.byteLength), parsed.width, parsed.height);
  assert.ok(decoded, "QR dinamis 5 detik harus terbaca oleh decoder optik jsQR");
  assert.equal(decoded.data, liveQr.dynamic_token);
});
