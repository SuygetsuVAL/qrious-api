import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createApp } from "../src/server.js";
import { terminateOcrWorker } from "../src/ocr_service.js";
import { normalizeWhatsAppNumber } from "../src/whatsapp_gateway.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, "..", "public");
const FIXTURES_DIR = path.join(__dirname, "fixtures");

async function bootServer(t, extraOpts = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "presensio-wbs31-"));
  const dbPath = path.join(tmpDir, "wbs31.db");
  const { server, db } = createApp({ dbPath, nowFn: () => 1_765_000_000_000, ...extraOpts });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  return { baseUrl, db };
}

test.after(async () => {
  await terminateOcrWorker();
});

test("WBS31-01: Uji Autentikasi Panitia, Hak Akses Endpoint Admin, Security Headers & Rate-Limit Brute-Force", async (t) => {
  const { baseUrl } = await bootServer(t, { trustProxy: true });

  // 1. Seluruh endpoint sensitif Admin wajib menolak akses tanpa autentikasi (401)
  const protectedEndpoints = [
    { method: "GET", url: "/api/admin/me" },
    { method: "GET", url: "/api/admin/overview" },
    { method: "GET", url: "/api/admin/seminars/1/live-qr" },
    { method: "GET", url: "/api/admin/seminars/1/participants" },
    { method: "GET", url: "/api/admin/seminars/1/participants.csv" },
    { method: "GET", url: "/api/admin/seminars/1/expenses" },
    { method: "GET", url: "/api/admin/whatsapp/status" },
    { method: "POST", url: "/api/admin/checkin", body: { ticket_code: "PRS-SEM26-0001" } },
    { method: "POST", url: "/api/admin/seminars/1/generate-lpj" },
    { method: "POST", url: "/api/admin/whatsapp/test", body: { recipient_wa: "081234567890" } },
    { method: "DELETE", url: "/api/admin/seminars/1" },
  ];

  for (const ep of protectedEndpoints) {
    const r = await fetch(`${baseUrl}${ep.url}`, {
      method: ep.method,
      headers: ep.body ? { "Content-Type": "application/json" } : {},
      body: ep.body ? JSON.stringify(ep.body) : undefined,
    });
    assert.equal(r.status, 401, `${ep.method} ${ep.url} wajib 401 tanpa login`);
  }

  // 2. Token palsu juga wajib ditolak (401)
  const fakeRes = await fetch(`${baseUrl}/api/admin/overview`, {
    headers: { Authorization: "Bearer token_palsu_12345" },
  });
  assert.equal(fakeRes.status, 401);

  // 3. Halaman /admin mengirim header keamanan X-Frame-Options: DENY, nosniff & Cache-Control: no-store
  const adminPageRes = await fetch(`${baseUrl}/admin`);
  assert.equal(adminPageRes.status, 200);
  assert.equal(adminPageRes.headers.get("x-frame-options"), "DENY");
  assert.equal(adminPageRes.headers.get("x-content-type-options"), "nosniff");
  assert.equal(adminPageRes.headers.get("cache-control"), "no-store");

  // 4. Halaman publik (/) tidak pernah membocorkan tautan /admin
  const pubHtml = await (await fetch(`${baseUrl}/`)).text();
  assert.equal(pubHtml.includes("/admin"), false);

  // 5. Brute-force rate-limit pada /api/admin/login (5x salah -> percobaan ke-6 ditolak 429)
  const attackerHeaders = { "Content-Type": "application/json", "X-Forwarded-For": "203.0.113.55" };
  for (let i = 0; i < 5; i++) {
    const fail = await fetch(`${baseUrl}/api/admin/login`, {
      method: "POST",
      headers: attackerHeaders,
      body: JSON.stringify({ username: "admin", password: `wrong-pass-${i}` }),
    });
    assert.equal(fail.status, 401);
  }
  const blocked = await fetch(`${baseUrl}/api/admin/login`, {
    method: "POST",
    headers: attackerHeaders,
    body: JSON.stringify({ username: "admin", password: "presensio2026" }),
  });
  assert.equal(blocked.status, 429);
  const blockedBody = await blocked.json();
  assert.equal(blockedBody.code, "TOO_MANY_ATTEMPTS");

  // 6. Login valid dari IP panitia -> terima cookie HttpOnly -> akses berhasil -> logout mencabut sesi
  const okLogin = await fetch(`${baseUrl}/api/admin/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Forwarded-For": "198.51.100.10" },
    body: JSON.stringify({ username: "admin", password: "presensio2026" }),
  });
  assert.equal(okLogin.status, 200);
  const setCookie = okLogin.headers.get("set-cookie") || "";
  assert.ok(setCookie.includes("HttpOnly"), "Cookie sesi admin wajib HttpOnly");
  const { token } = await okLogin.json();

  const meBefore = await fetch(`${baseUrl}/api/admin/me`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(meBefore.status, 200);

  // Logout mencabut token secara langsung
  const logoutRes = await fetch(`${baseUrl}/api/admin/logout`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(logoutRes.status, 200);

  const afterLogout = await fetch(`${baseUrl}/api/admin/overview`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(afterLogout.status, 401, "Token setelah logout wajib langsung invalid");
});

test("WBS31-02: Integrasi Dashboard Real-Time, Audit Log Check-In Panitia & Sinkronisasi KPI", async (t) => {
  const { baseUrl } = await bootServer(t);
  const { token } = await (
    await fetch(`${baseUrl}/api/admin/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "presensio2026" }),
    })
  ).json();
  const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

  // Daftar 2 peserta (1 akademis NIM, 1 umum NIK)
  const reg1 = (
    await (
      await fetch(`${baseUrl}/api/registrations`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          seminar_id: 1,
          full_name: "Nadia Putri",
          identity_type: "NIM",
          nim_instansi: "6304240150",
          organization: "Politeknik Negeri",
          email: "nadia@kampus.ac.id",
          whatsapp: "081234560001",
        }),
      })
    ).json()
  ).registration;

  const reg2 = (
    await (
      await fetch(`${baseUrl}/api/registrations`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          seminar_id: 1,
          full_name: "=SUM(A1:A2) Formula Test",
          identity_type: "NIK",
          nim_instansi: "1403011205980077",
          organization: "PT Digital Riau",
          email: "formula@digital.id",
          whatsapp: "081234560002",
        }),
      })
    ).json()
  ).registration;

  // Check-in Peserta 1 via Scanner Panitia (/api/admin/checkin)
  const chk1 = await fetch(`${baseUrl}/api/admin/checkin`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ ticket_code: reg1.ticket_code, seminar_id: 1 }),
  });
  assert.equal(chk1.status, 200);

  // Dashboard overview langsung merefleksikan KPI real-time (2 terdaftar, 1 hadir = 50%)
  const ov = await (await fetch(`${baseUrl}/api/admin/overview`, { headers: auth })).json();
  assert.equal(ov.kpi.total_registered, 2);
  assert.equal(ov.kpi.total_attended, 1);
  assert.equal(ov.kpi.attendance_rate, 50);

  // Audit log menyimpan VALID_CHECKIN_PANITIA dan admin.js kini memetakan badge hijau untuk kode ini (BUG-03 fix)
  const partData = await (await fetch(`${baseUrl}/api/admin/seminars/1/participants`, { headers: auth })).json();
  assert.ok(partData.audit_logs.some((l) => l.result_code === "VALID_CHECKIN_PANITIA"));
  const adminJsSrc = fs.readFileSync(path.join(PUBLIC_DIR, "admin.js"), "utf8");
  assert.ok(adminJsSrc.includes('l.result_code === "VALID_CHECKIN_PANITIA"'), "BUG-03 fix: audit badge wajib mengenali VALID_CHECKIN_PANITIA");

  // Verifikasi BUG-04 fix: Ekspor CSV menyertakan kolom Jenis Identitas & Instansi + melindungi CSV Formula Injection
  const csvRes = await fetch(`${baseUrl}/api/admin/seminars/1/participants.csv`, { headers: auth });
  assert.equal(csvRes.status, 200);
  const csvText = await csvRes.text();
  assert.ok(csvText.includes("Jenis Identitas") && csvText.includes("Instansi"));
  assert.ok(csvText.includes("'=SUM(A1:A2) Formula Test"), "BUG-04 fix: formula CSV wajib dinetralkan dengan prefix apostrof");
  assert.ok(reg2.ticket_code);
});

test("WBS31-03: Uji Ketahanan Smart OCR AI (Reject Non-Image 400 tanpa Crash 500) & Generator AI LPJ", async (t) => {
  const { baseUrl } = await bootServer(t);
  const { token } = await (
    await fetch(`${baseUrl}/api/admin/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "presensio2026" }),
    })
  ).json();
  const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

  // 1. Payload teks biasa/korup bukan gambar -> wajib ditolak 400 INVALID_IMAGE_FORMAT (bukan 500 crash!)
  const badImg = Buffer.from("INI BUKAN FILE GAMBAR PNG ATAU JPG").toString("base64");
  const badRes = await fetch(`${baseUrl}/api/ocr/extract`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ mode: "identity", image_base64: `data:image/png;base64,${badImg}` }),
  });
  assert.equal(badRes.status, 400);
  const badBody = await badRes.json();
  assert.equal(badBody.code, "INVALID_IMAGE_FORMAT");

  // 2. Gambar kartu identitas & nota asli tetap terekstrak akurat dan masuk ke AI LPJ
  const notaB64 = fs.readFileSync(path.join(FIXTURES_DIR, "sample_nota_pengeluaran.png")).toString("base64");
  const ocrRes = await fetch(`${baseUrl}/api/ocr/extract`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ mode: "receipt", image_base64: `data:image/png;base64,${notaB64}` }),
  });
  assert.equal(ocrRes.status, 200);
  const ocr = await ocrRes.json();
  assert.equal(ocr.extracted.amount_idr, 1150000);

  const saveExp = await fetch(`${baseUrl}/api/admin/seminars/1/expenses`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({
      vendor_name: ocr.extracted.vendor_name,
      expense_date: ocr.extracted.expense_date,
      item_summary: ocr.extracted.item_summary,
      amount_idr: ocr.extracted.amount_idr,
      ocr_raw_text: ocr.raw_text,
    }),
  });
  assert.equal(saveExp.status, 201);
  const saved = await saveExp.json();
  assert.ok(saved.lpj_draft.includes("1.150.000"));
});

test("WBS31-04: Uji Kesiapan Kuota WhatsApp Gateway API (RAB Rp 100.000, Normalisasi 628 & Proteksi Batas Kuota)", async (t) => {
  const prevQuota = process.env.WA_TRIAL_QUOTA;
  process.env.WA_TRIAL_QUOTA = "2";
  t.after(() => {
    if (prevQuota === undefined) delete process.env.WA_TRIAL_QUOTA;
    else process.env.WA_TRIAL_QUOTA = prevQuota;
  });

  const { baseUrl } = await bootServer(t);
  const { token } = await (
    await fetch(`${baseUrl}/api/admin/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "presensio2026" }),
    })
  ).json();
  const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

  assert.equal(normalizeWhatsAppNumber("0812-3456-7890"), "6281234567890");
  assert.equal(normalizeWhatsAppNumber("+62 813 9988 7766"), "6281399887766");

  // Status awal kesiapan WA Gateway
  const st0 = await (await fetch(`${baseUrl}/api/admin/whatsapp/status`, { headers: auth })).json();
  assert.equal(st0.ready, true);
  assert.equal(st0.rab_budget_idr, 100000);
  assert.equal(st0.quota.limit, 2);
  assert.equal(st0.quota.remaining, 2);

  // Nomor tidak valid ditolak 400
  const invalidWa = await fetch(`${baseUrl}/api/admin/whatsapp/test`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ recipient_wa: "12345", message_text: "Tes gagal nomor" }),
  });
  assert.equal(invalidWa.status, 400);

  // Kirim 2 pesan uji coba berhasil & mengurangi kuota -> 0 tersisa
  for (let i = 1; i <= 2; i++) {
    const send = await fetch(`${baseUrl}/api/admin/whatsapp/test`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        seminar_id: 1,
        recipient_wa: `08123456789${i}`,
        message_text: `[Presensio] Pesan uji kesiapan WA #${i}`,
      }),
    });
    assert.equal(send.status, 200);
    const body = await send.json();
    assert.equal(body.normalized_target, `628123456789${i}`);
    assert.equal(body.readiness.quota.used, i);
  }

  // Pesan ke-3 melebihi batas kuota uji coba RAB -> ditolak 429 QUOTA_EXCEEDED
  const over = await fetch(`${baseUrl}/api/admin/whatsapp/test`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({
      recipient_wa: "081234567899",
      message_text: "[Presensio] Uji melebihi kuota RAB",
    }),
  });
  assert.equal(over.status, 429);
  const overBody = await over.json();
  assert.equal(overBody.code, "QUOTA_EXCEEDED");
});

test("WBS31-05: Verifikasi Perbaikan Concurrency Guard, Fallback Kamera Multi-Browser & Copy 10 Detik", () => {
  const scannerJs = fs.readFileSync(path.join(PUBLIC_DIR, "qr_scanner.js"), "utf8");
  const appJs = fs.readFileSync(path.join(PUBLIC_DIR, "app.js"), "utf8");

  // BUG-02 fix: isDecoding lock & OverconstrainedError fallback untuk Chrome/Safari/Firefox
  assert.ok(scannerJs.includes("isDecoding"), "qr_scanner.js wajib memiliki lock isDecoding anti-race");
  assert.ok(scannerJs.includes("OverconstrainedError"), "qr_scanner.js wajib punya fallback constraint kamera");
  assert.ok(scannerJs.includes('playsinline", "true"') && scannerJs.includes('webkit-playsinline", "true"'));
  assert.ok(appJs.includes("isSubmittingScan"), "app.js wajib memiliki lock anti double-submit scan");
  assert.ok(appJs.includes('"Ditutup"'), "BUG-06 fix: status CLOSED wajib tampil Ditutup");
});
