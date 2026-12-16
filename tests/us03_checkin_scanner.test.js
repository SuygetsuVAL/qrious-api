import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../src/server.js";

async function bootServer(t) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "presensio-us03-"));
  const dbPath = path.join(tmpDir, "us03.db");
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

async function registerSample(baseUrl, seminarId, suffix) {
  const res = await fetch(`${baseUrl}/api/registrations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      seminar_id: seminarId,
      full_name: `Peserta US03 ${suffix}`,
      nim_instansi: `63042480${suffix}`,
      email: `us03_${suffix}@kampus.ac.id`,
      whatsapp: `0812345680${suffix}`,
    }),
  });
  assert.equal(res.status, 201);
  return (await res.json()).registration;
}

test("US03-01: Panitia check-in QR tiket valid tercatat HADIR dalam < 2 detik", async (t) => {
  const { baseUrl, adminToken } = await bootServer(t);
  const reg = await registerSample(baseUrl, 1, "01");

  const t0 = performance.now();
  const res = await fetch(`${baseUrl}/api/admin/checkin`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${adminToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ ticket_code: reg.ticket_code, seminar_id: 1 }),
  });
  const elapsedMs = performance.now() - t0;

  assert.equal(res.status, 200);
  assert.ok(elapsedMs < 2000, `Check-in harus selesai < 2000ms, tercatat ${elapsedMs}ms`);
  const data = await res.json();
  assert.equal(data.code, "CHECKIN_OK");
  assert.equal(data.registration.ticket_status, "HADIR");
  assert.ok(data.registration.attended_at);
  assert.ok(typeof data.duration_ms === "number" && data.duration_ms < 2000);
});

test("US03-02: Panitia check-in ulang QR yang sudah dipakai otomatis ditolak 409 DUPLICATE_CHECKIN", async (t) => {
  const { baseUrl, adminToken } = await bootServer(t);
  const reg = await registerSample(baseUrl, 1, "02");

  const first = await fetch(`${baseUrl}/api/admin/checkin`, {
    method: "POST",
    headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ ticket_code: reg.ticket_code }),
  });
  assert.equal(first.status, 200);

  // Scan kedua pada QR tiket yang sama -> wajib ditolak 409 Conflict
  const second = await fetch(`${baseUrl}/api/admin/checkin`, {
    method: "POST",
    headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ ticket_code: reg.ticket_code }),
  });
  assert.equal(second.status, 409);
  const dup = await second.json();
  assert.equal(dup.code, "DUPLICATE_CHECKIN");
  assert.ok(dup.attended_at);
  assert.match(dup.error, /duplikat/i);

  // Pastikan audit log mencatat DUPLICATE_CHECKIN
  const part = await (
    await fetch(`${baseUrl}/api/admin/seminars/1/participants`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    })
  ).json();
  assert.ok(part.audit_logs.some((l) => l.result_code === "DUPLICATE_CHECKIN"));
});

test("US03-03: Peserta EdLink scan ulang tiket yang sudah HADIR otomatis ditolak 409 DUPLICATE_CHECKIN", async (t) => {
  const { baseUrl, adminToken } = await bootServer(t);
  const reg = await registerSample(baseUrl, 1, "03");

  const liveQr = await (
    await fetch(`${baseUrl}/api/admin/seminars/1/live-qr`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    })
  ).json();

  const first = await fetch(`${baseUrl}/api/attendance/scan`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ticket_code: reg.ticket_code,
      qr_token: liveQr.dynamic_token,
      latitude: 1.4547,
      longitude: 102.1508,
    }),
  });
  assert.equal(first.status, 200);

  const second = await fetch(`${baseUrl}/api/attendance/scan`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ticket_code: reg.ticket_code,
      qr_token: liveQr.dynamic_token,
      latitude: 1.4547,
      longitude: 102.1508,
    }),
  });
  assert.equal(second.status, 409);
  const body = await second.json();
  assert.equal(body.code, "DUPLICATE_CHECKIN");
});

test("US03-04: Anti-Duplikat Atomik (5 scan paralel bersamaan -> tepat 1 berhasil 200, 4 ditolak 409)", async (t) => {
  const { baseUrl, adminToken } = await bootServer(t);
  const reg = await registerSample(baseUrl, 1, "04");

  const responses = await Promise.all(
    Array.from({ length: 5 }, () =>
      fetch(`${baseUrl}/api/admin/checkin`, {
        method: "POST",
        headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ ticket_code: reg.ticket_code }),
      })
    )
  );

  const statuses = responses.map((r) => r.status).sort();
  assert.deepEqual(statuses, [200, 409, 409, 409, 409]);
});

test("US03-05: Validasi penolakan QR palsu (404), salah seminar (400), dan tanpa auth (401)", async (t) => {
  const { baseUrl, adminToken } = await bootServer(t);
  const regSem2 = await registerSample(baseUrl, 2, "05");

  // Tanpa auth admin -> 401
  const noAuth = await fetch(`${baseUrl}/api/admin/checkin`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ticket_code: regSem2.ticket_code }),
  });
  assert.equal(noAuth.status, 401);

  // Tiket palsu -> 404
  const fake = await fetch(`${baseUrl}/api/admin/checkin`, {
    method: "POST",
    headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ ticket_code: "PRS-PALSU-0000" }),
  });
  assert.equal(fake.status, 404);

  // Salah seminar filter -> 400 WRONG_SEMINAR
  const wrongSem = await fetch(`${baseUrl}/api/admin/checkin`, {
    method: "POST",
    headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ ticket_code: regSem2.ticket_code, seminar_id: 1 }),
  });
  assert.equal(wrongSem.status, 400);
  assert.equal((await wrongSem.json()).code, "WRONG_SEMINAR");
});

test("US03-06: Kesiapan kamera browser mobile Chrome/Safari (vendor jsQR lokal + atribut playsinline)", async (t) => {
  const { baseUrl } = await bootServer(t);

  const jsQrRes = await fetch(`${baseUrl}/vendor/jsQR.js`);
  assert.equal(jsQrRes.status, 200);
  assert.ok((await jsQrRes.text()).includes("jsQR"));

  const landingHtml = await (await fetch(`${baseUrl}/`)).text();
  assert.equal(landingHtml.includes("/admin"), false, "Route /admin tetap tersembunyi dari halaman utama");

  const pubHtml = await (await fetch(`${baseUrl}/events`)).text();
  assert.ok(pubHtml.includes("playsinline") && pubHtml.includes("mobile-camera-video"));
  assert.equal(pubHtml.includes("/admin"), false, "Route /admin tetap tersembunyi dari portal peserta");

  const adminHtml = await (await fetch(`${baseUrl}/admin`)).text();
  assert.ok(adminHtml.includes("playsinline") && adminHtml.includes("panitia-camera-video"));
  assert.ok(adminHtml.includes('type="date"') && adminHtml.includes('type="time"'));
});

test("US03-07: Scan QR acara tanpa isi Form Identitas (atau tiket seminar lain) mengembalikan 428 IDENTITY_REQUIRED + data seminar", async (t) => {
  const { baseUrl, adminToken } = await bootServer(t);
  const liveQrSem1 = await (
    await fetch(`${baseUrl}/api/admin/seminars/1/live-qr`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    })
  ).json();

  // 1. Peserta langsung scan QR seminar 1 tanpa kode tiket -> 428 IDENTITY_REQUIRED
  const resNoTicket = await fetch(`${baseUrl}/api/attendance/scan`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ticket_code: "",
      qr_token: liveQrSem1.dynamic_token,
      latitude: 1.4547,
      longitude: 102.1508,
    }),
  });
  assert.equal(resNoTicket.status, 428);
  const body1 = await resNoTicket.json();
  assert.equal(body1.code, "IDENTITY_REQUIRED");
  assert.equal(body1.seminar.id, 1);
  assert.equal(body1.seminar.code, "SEM26-8492");

  // 2. Peserta punya tiket Seminar 2 tapi scan QR Seminar 1 -> 428 IDENTITY_REQUIRED untuk Seminar 1
  const regSem2 = await registerSample(baseUrl, 2, "07");
  const resOtherSem = await fetch(`${baseUrl}/api/attendance/scan`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ticket_code: regSem2.ticket_code,
      qr_token: liveQrSem1.dynamic_token,
      latitude: 1.4547,
      longitude: 102.1508,
    }),
  });
  assert.equal(resOtherSem.status, 428);
  const body2 = await resOtherSem.json();
  assert.equal(body2.code, "IDENTITY_REQUIRED");
  assert.equal(body2.seminar.id, 1);
});
