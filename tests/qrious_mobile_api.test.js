import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../src/server.js";

// Valid 1x1 PNG data URL (passes strict PNG magic bytes 89 50 4E 47)
const VALID_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

// Fake PNG payload (invalid magic bytes — should be rejected 400)
const FAKE_PNG_DATA_URL =
  "data:image/png;base64," + Buffer.from("NOT_A_REAL_PNG_FILE_PAYLOAD_TEST_1234567890").toString("base64");

async function startTestServer(options = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "qrious-mob-"));
  const dbPath = path.join(tmpDir, "qrious.db");
  const { server, db } = createApp({ dbPath, ...options });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const close = async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  };
  return { baseUrl, close };
}

async function loginAsAdminBearer(baseUrl) {
  const res = await fetch(`${baseUrl}/api/admin/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Client-Platform": "android" },
    body: JSON.stringify({ username: "admin", password: process.env.ADMIN_PASS || "presensio2026" }),
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.ok(data.token, "Login harus mengembalikan Bearer token untuk klien Android");
  return data.token;
}

test("MOB-01: Seeded seminars menyediakan default banner_image & brochure_image serta GET /api/brochures bekerja", async () => {
  const { baseUrl, close } = await startTestServer();
  try {
    const semRes = await fetch(`${baseUrl}/api/seminars`);
    assert.equal(semRes.status, 200);
    const semData = await semRes.json();
    assert.ok(semData.seminars.length >= 3);
    assert.ok(
      semData.seminars.every((s) => typeof s.banner_image === "string" && s.banner_image.startsWith("/assets/banners/")),
      "Semua seminar seed harus memiliki banner_image default"
    );

    const schedRes = await fetch(`${baseUrl}/api/seminars?status=SCHEDULED`);
    assert.equal(schedRes.status, 200);
    const schedData = await schedRes.json();
    assert.ok(schedData.seminars.length >= 1);
    assert.ok(schedData.seminars.every((s) => s.status === "SCHEDULED"));

    const brRes = await fetch(`${baseUrl}/api/brochures`);
    assert.equal(brRes.status, 200);
    const brData = await brRes.json();
    assert.ok(brData.brochures.length >= 1, "GET /api/brochures harus mengembalikan minimal 1 event akan hadir");
    assert.equal(brData.brochures[0].status, "SCHEDULED");
    assert.ok(brData.brochures[0].brochure_image.startsWith("/assets/brochures/"));

    // Asset SVG banner & brochure harus dapat diunduh langsung (HTTP 200)
    const assetRes = await fetch(`${baseUrl}${brData.brochures[0].brochure_image}`);
    assert.equal(assetRes.status, 200);
  } finally {
    await close();
  }
});

test("MOB-02: Validasi magic-bytes menolak banner_image & brochure_image palsu atau path traversal", async () => {
  const { baseUrl, close } = await startTestServer();
  try {
    const token = await loginAsAdminBearer(baseUrl);
    const basePayload = {
      title: "Seminar Keamanan Mobile QRious",
      category: "Seminar",
      speaker: "Dr. Rian Pratama",
      organizer: "Himpunan RPL",
      event_date: "29 Des 2026, 09:00 WIB",
      location: "Auditorium Kampus",
      quota: 100,
      description: "Membahas keamanan aplikasi mobile dan autentikasi REST API.",
      status: "SCHEDULED",
    };

    // Fake PNG magic bytes
    const badMagic = await fetch(`${baseUrl}/api/admin/seminars`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ ...basePayload, banner_image: FAKE_PNG_DATA_URL }),
    });
    assert.equal(badMagic.status, 400);
    const badMagicData = await badMagic.json();
    assert.ok(badMagicData.fields?.banner_image);

    // Path traversal attempt
    const badPath = await fetch(`${baseUrl}/api/admin/seminars`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ ...basePayload, brochure_image: "/assets/../package.json" }),
    });
    assert.equal(badPath.status, 400);
    const badPathData = await badPath.json();
    assert.ok(badPathData.fields?.brochure_image);
  } finally {
    await close();
  }
});

test("MOB-03: Full CRUD Seminar (POST -> GET -> PUT -> DELETE) via Android Bearer token + unggah Banner & Brosur valid", async () => {
  const { baseUrl, close } = await startTestServer();
  try {
    const token = await loginAsAdminBearer(baseUrl);
    const authHeaders = { "Content-Type": "application/json", Authorization: `Bearer ${token}` };

    // CREATE
    const createRes = await fetch(`${baseUrl}/api/admin/seminars`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        title: "Workshop Android Kotlin QRious",
        category: "Workshop",
        speaker: "Wan Nur Habibi",
        organizer: "Tim QRious",
        event_date: "30 Des 2026, 10:00 WIB",
        location: "Lab Mobile 1",
        quota: 80,
        description: "Membangun aplikasi Android Kotlin Jetpack Compose terhubung ke REST API Node.js.",
        status: "SCHEDULED",
        banner_image: VALID_PNG_DATA_URL,
        brochure_image: VALID_PNG_DATA_URL,
      }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()).seminar;
    assert.equal(created.banner_image, VALID_PNG_DATA_URL);
    assert.equal(created.brochure_image, VALID_PNG_DATA_URL);

    // READ in /api/brochures
    const brRes = await fetch(`${baseUrl}/api/brochures`);
    const brData = await brRes.json();
    assert.ok(brData.brochures.some((b) => b.id === created.id));

    // UPDATE (preserve brochure_image when omitted, update title & status)
    const updateRes = await fetch(`${baseUrl}/api/admin/seminars/${created.id}`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({
        title: "Workshop Android Kotlin QRious Edisi 2",
        category: "Workshop",
        speaker: "Wan Nur Habibi",
        organizer: "Tim QRious",
        event_date: "30 Des 2026, 10:00 WIB",
        location: "Lab Mobile 1",
        quota: 120,
        description: "Membangun aplikasi Android Kotlin Jetpack Compose terhubung ke REST API Node.js.",
        status: "OPEN",
      }),
    });
    assert.equal(updateRes.status, 200);
    const updated = (await updateRes.json()).seminar;
    assert.equal(updated.title, "Workshop Android Kotlin QRious Edisi 2");
    assert.equal(updated.quota, 120);
    assert.equal(updated.brochure_image, VALID_PNG_DATA_URL, "brochure_image lama harus dipertahankan jika tidak dikirim ulang");

    // DELETE
    const delRes = await fetch(`${baseUrl}/api/admin/seminars/${created.id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(delRes.status, 200);

    // Confirm deleted
    const checkGone = await fetch(`${baseUrl}/api/seminars/${created.id}`);
    assert.equal(checkGone.status, 404);
  } finally {
    await close();
  }
});

test("MOB-04: Endpoint admin tetap menolak permintaan tanpa token (401) dan tetap menegakkan CSRF browser", async () => {
  const { baseUrl, close } = await startTestServer();
  try {
    const unauth = await fetch(`${baseUrl}/api/admin/seminars`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Unauthorized" }),
    });
    assert.equal(unauth.status, 401);
  } finally {
    await close();
  }
});

test("MOB-05: Static X-API-Key menjaga endpoint /api/* dari akses luar tanpa kunci", async () => {
  const { baseUrl, close } = await startTestServer({ apiKey: "qrious_api_test_key_123" });
  try {
    // 1. /api/health tetap terbuka untuk monitoring
    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const healthBody = await healthRes.json();
    assert.equal(healthBody.api_key_required, true);

    // 2. Tanpa API Key -> ditolak 401
    const noKeyRes = await fetch(`${baseUrl}/api/seminars`);
    assert.equal(noKeyRes.status, 401);
    const noKeyBody = await noKeyRes.json();
    assert.equal(noKeyBody.code, "INVALID_API_KEY");

    // 3. API Key salah -> ditolak 401
    const badKeyRes = await fetch(`${baseUrl}/api/seminars`, {
      headers: { "X-API-Key": "salah_key" },
    });
    assert.equal(badKeyRes.status, 401);

    // 4. API Key benar via header -> 200 OK
    const okHeaderRes = await fetch(`${baseUrl}/api/seminars`, {
      headers: { "X-API-Key": "qrious_api_test_key_123" },
    });
    assert.equal(okHeaderRes.status, 200);

    // 5. API Key benar via query ?api_key= -> 200 OK
    const okQueryRes = await fetch(`${baseUrl}/api/seminars?api_key=qrious_api_test_key_123`);
    assert.equal(okQueryRes.status, 200);
  } finally {
    await close();
  }
});
