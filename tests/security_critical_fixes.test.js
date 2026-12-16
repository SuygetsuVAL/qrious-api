import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createApp, hashAdminPassword } from "../src/server.js";
import { validateSelfieImageDataUrl } from "../src/validators.js";
import { sanitizeSmtpAddress, sanitizeSmtpHeaderValue } from "../src/otp_service.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, "..", "public");

const SAMPLE_SELFIE_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

async function startServer(t, extraOptions = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "presensio-sec-"));
  const dbPath = path.join(tmpDir, "sec.db");
  const { server, db } = createApp({ dbPath, nowFn: () => 1_765_600_000_000, ...extraOptions });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  if (extraOptions.skipLogin) {
    return { baseUrl, db, dbPath, tmpDir, auth: null };
  }

  const loginRes = await fetch(`${baseUrl}/api/admin/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      username: extraOptions.adminUser || "admin",
      password: extraOptions.loginPassword || extraOptions.adminPass || "presensio2026",
    }),
  });
  const { token } = await loginRes.json();

  return {
    baseUrl,
    db,
    dbPath,
    tmpDir,
    token,
    setCookie: loginRes.headers.get("set-cookie") || "",
    auth: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
  };
}

test("SEC-01: GET /api/registrations menolak dump publik & enumerasi NIM/email, serta menyamarkan PII & rahasia", async (t) => {
  const { baseUrl, auth } = await startServer(t);

  // Import peserta undangan agar punya invite_token di DB
  const sem = (
    await (
      await fetch(`${baseUrl}/api/admin/seminars`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          title: "Seminar Keamanan Data",
          category: "Seminar",
          speaker: "Dr. Keamanan",
          organizer: "Tim Sec",
          event_date: "29 Des 2026, 09:00 WIB",
          location: "Ruang Aman",
          quota: 20,
          description: "Uji proteksi kebocoran PII pada API publik.",
          status: "OPEN",
          registration_mode: "INVITE_ONLY",
          identity_policy: "OPTIONAL",
          require_selfie: true,
        }),
      })
    ).json()
  ).seminar;

  const imp = await (
    await fetch(`${baseUrl}/api/admin/seminars/${sem.id}/import-participants`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        content: "nama_lengkap,email,whatsapp,jenis_identitas,nomor_identitas\nKorban Uji,korban@kampus.ac.id,081299887766,NIK,1403011205980009\n",
      }),
    })
  ).json();
  const ticketCode = imp.imported[0].ticket_code;

  // Check-in dengan selfie + device_id + GPS agar seluruh field sensitif terisi di DB
  const liveQr = await (await fetch(`${baseUrl}/api/admin/seminars/${sem.id}/live-qr`, { headers: auth })).json();
  const scanRes = await fetch(`${baseUrl}/api/attendance/scan`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ticket_code: ticketCode,
      qr_token: liveQr.dynamic_token,
      latitude: 1.45472,
      longitude: 102.15082,
      device_id: "DEV-SECRET-999",
      selfie_image: SAMPLE_SELFIE_PNG,
    }),
  });
  assert.equal(scanRes.status, 200);
  const scanBody = await scanRes.json();
  assert.equal(scanBody.registration.invite_token, undefined);
  assert.equal(scanBody.registration.device_id, undefined);
  assert.equal(scanBody.registration.selfie_image, undefined);
  assert.equal(scanBody.registration.has_selfie, true);

  // 1. Bare GET /api/registrations -> WAJIB ditolak 400 (tidak boleh dump 50 pendaftar!)
  const bareDump = await fetch(`${baseUrl}/api/registrations`);
  assert.equal(bareDump.status, 400);
  assert.equal((await bareDump.json()).code, "TICKET_REQUIRED");

  // 2. Enumerasi via ?nim= atau email -> WAJIB ditolak 400
  const enumNim = await fetch(`${baseUrl}/api/registrations?nim=1403011205980009`);
  assert.equal(enumNim.status, 400);
  const enumEmail = await fetch(`${baseUrl}/api/registrations?nim=korban@kampus.ac.id`);
  assert.equal(enumEmail.status, 400);

  // 3. Lookup via ?ticket= valid -> PII disamarkan & field rahasia dihapus total!
  const lookup = await fetch(`${baseUrl}/api/registrations?ticket=${encodeURIComponent(ticketCode)}`);
  assert.equal(lookup.status, 200);
  const { registrations } = await lookup.json();
  assert.equal(registrations.length, 1);
  const rec = registrations[0];
  assert.equal(rec.ticket_code, ticketCode);
  assert.equal(rec.invite_token, undefined, "invite_token tidak boleh bocor!");
  assert.equal(rec.device_id, undefined, "device_id tidak boleh bocor!");
  assert.equal(rec.selfie_image, undefined, "selfie_image tidak boleh bocor!");
  assert.equal(rec.email, undefined, "email mentah harus disamarkan!");
  assert.equal(rec.whatsapp, undefined, "whatsapp mentah harus disamarkan!");
  assert.equal(rec.nim_instansi, undefined, "NIK/NIM mentah harus disamarkan!");
  assert.equal(rec.scan_lat, undefined, "Koordinat GPS peserta tidak boleh bocor!");
  assert.equal(rec.scan_lng, undefined);
  assert.match(rec.email_masked, /\*\*\*@kampus\.ac\.id$/);
  assert.match(rec.whatsapp_masked, /••••/);
  assert.match(rec.identity_masked, /••••/);
});

test("SEC-02: Halaman Scan peserta tidak memiliki tombol GPS palsu maupun fallback GPS otomatis saat izin ditolak", async (t) => {
  const indexHtml = fs.readFileSync(path.join(PUBLIC_DIR, "index.html"), "utf8");
  const appJs = fs.readFileSync(path.join(PUBLIC_DIR, "app.js"), "utf8");

  assert.doesNotMatch(indexHtml, /btn-gps-inside|btn-gps-outside|Uji Dalam Area|Uji Luar Area/i);
  assert.doesNotMatch(appJs, /btn-gps-inside|btn-gps-outside|GPS Demo \(Dalam Area\)|GPS Simulasi \(Dalam Area\)|getTargetVenueCoords/i);

  // Server juga tetap menolak presensi tanpa GPS valid (400 GPS_REQUIRED)
  const { baseUrl, auth } = await startServer(t);
  const reg = (
    await (
      await fetch(`${baseUrl}/api/registrations`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          seminar_id: 1,
          full_name: "Peserta Tolak GPS",
          nim_instansi: "6304248881",
          email: "nogps@kampus.ac.id",
          whatsapp: "081234568881",
        }),
      })
    ).json()
  ).registration;

  const liveQr = await (await fetch(`${baseUrl}/api/admin/seminars/1/live-qr`, { headers: auth })).json();
  const scanNoGps = await fetch(`${baseUrl}/api/attendance/scan`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ticket_code: reg.ticket_code,
      qr_token: liveQr.dynamic_token,
      latitude: null,
      longitude: null,
    }),
  });
  assert.equal(scanNoGps.status, 400);
  assert.equal((await scanNoGps.json()).code, "GPS_REQUIRED");
});

test("SEC-03: Mode Produksi (default DEMO_MODE=false) merahasiakan kode OTP & link undangan dari Admin; DEMO_MODE=true menampilkannya", async (t) => {
  // A. Mode Produksi (default, tanpa DEMO_MODE)
  const prod = await startServer(t, { demoMode: false });

  const health = await (await fetch(`${prod.baseUrl}/api/health`)).json();
  assert.equal(health.demo_mode, false);

  // Request OTP pada seminar 3
  const otpReq = await fetch(`${prod.baseUrl}/api/otp/request`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      seminar_id: 3,
      purpose: "REGISTER_OPEN",
      channel: "EMAIL",
      email: "rahasia@kampus.ac.id",
      whatsapp: "081234569911",
    }),
  });
  assert.equal(otpReq.status, 200);
  const otpReqBody = await otpReq.json();
  assert.doesNotMatch(JSON.stringify(otpReqBody), /\b\d{6}\b/, "Respons /api/otp/request tidak boleh membocorkan kode 6 digit!");

  // Import undangan di mode produksi -> tidak boleh mengembalikan otp_code / invite_token / magic_link
  const impProd = await (
    await fetch(`${prod.baseUrl}/api/admin/seminars/3/import-participants`, {
      method: "POST",
      headers: prod.auth,
      body: JSON.stringify({
        content: "nama_lengkap,email,whatsapp\nPeserta Produksi,prod.user@kampus.ac.id,081234569922\n",
      }),
    })
  ).json();
  assert.equal(impProd.imported[0].otp_code, undefined);
  assert.equal(impProd.imported[0].invite_token, undefined);
  assert.equal(impProd.imported[0].magic_link, undefined);

  // Admin GET /api/admin/otp-logs di mode produksi -> semua kode & link disamarkan!
  const prodLogs = await (await fetch(`${prod.baseUrl}/api/admin/otp-logs`, { headers: prod.auth })).json();
  assert.equal(prodLogs.demo_mode, false);
  assert.equal(prodLogs.otp_codes_visible, false);
  assert.ok(prodLogs.otp_logs.length >= 2);
  for (const log of prodLogs.otp_logs) {
    assert.equal(log.otp_code, null);
    assert.equal(log.otp_code_masked, "••••••");
    assert.doesNotMatch(String(log.delivery_detail || ""), /\b\d{6}\b/);
  }
  for (const inv of prodLogs.invite_links) {
    assert.equal(inv.invite_token, null);
    assert.equal(inv.magic_link, null);
  }

  // B. Mode Demo eksplisit (demoMode: true / DEMO_MODE=1) -> kode tampil untuk demo lokal
  const demo = await startServer(t, { demoMode: true });
  await fetch(`${demo.baseUrl}/api/otp/request`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      seminar_id: 3,
      purpose: "REGISTER_OPEN",
      channel: "EMAIL",
      email: "demo.ok@kampus.ac.id",
      whatsapp: "081234569933",
    }),
  });
  const demoLogs = await (await fetch(`${demo.baseUrl}/api/admin/otp-logs`, { headers: demo.auth })).json();
  assert.equal(demoLogs.demo_mode, true);
  assert.equal(demoLogs.otp_codes_visible, true);
  assert.match(demoLogs.otp_logs[0].otp_code, /^\d{6}$/);
});

test("SEC-04: Spoof X-Forwarded-For tidak membypass rate-limit login, production fail-closed & scrypt hash bekerja", async (t) => {
  // 1. Fail-closed di NODE_ENV=production bila masih memakai password default
  const tmpProdDir = fs.mkdtempSync(path.join(os.tmpdir(), "presensio-prod-guard-"));
  t.after(() => fs.rmSync(tmpProdDir, { recursive: true, force: true }));
  assert.throws(
    () => createApp({ dbPath: path.join(tmpProdDir, "fail.db"), nodeEnv: "production" }),
    /SECURITY_ERROR/
  );

  // 2. scrypt hash pada mode production berhasil boot & verifikasi sandi
  const strongPass = "SandiKuat#Presensio2026!";
  const passHash = hashAdminPassword(strongPass);
  assert.match(passHash, /^scrypt\$[0-9a-f]{32}\$[0-9a-f]{128}$/);

  const { baseUrl } = await startServer(t, {
    nodeEnv: "production",
    adminPassHash: passHash,
    skipLogin: true,
  });

  // Spoof X-Forwarded-For berbeda di setiap percobaan -> tetap kena limit 429 pada percobaan ke-6!
  for (let i = 1; i <= 5; i++) {
    const r = await fetch(`${baseUrl}/api/admin/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Forwarded-For": `203.0.113.${i}`,
      },
      body: JSON.stringify({ username: "admin", password: "presensio2026" }),
    });
    assert.equal(r.status, 401);
  }
  const blocked = await fetch(`${baseUrl}/api/admin/login`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Forwarded-For": "203.0.113.99",
    },
    body: JSON.stringify({ username: "admin", password: strongPass }),
  });
  assert.equal(blocked.status, 429);
  assert.equal((await blocked.json()).code, "TOO_MANY_ATTEMPTS");

  // 3. Login benar dengan scrypt hash berhasil pada server baru
  const okSrv = await startServer(t, {
    nodeEnv: "production",
    adminPassHash: passHash,
    loginPassword: strongPass,
  });
  const me = await fetch(`${okSrv.baseUrl}/api/admin/me`, { headers: okSrv.auth });
  assert.equal(me.status, 200);
});

test("SEC-05: Admin UI bebas sessionStorage, sesi SQLite ter-hash persisten, & proteksi CSRF SameSite=Strict + Origin", async (t) => {
  const adminJs = fs.readFileSync(path.join(PUBLIC_DIR, "admin.js"), "utf8");
  assert.doesNotMatch(adminJs, /sessionStorage|TOKEN_KEY|headers\.Authorization/i);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "presensio-sess-"));
  const dbPath = path.join(tmpDir, "sess.db");
  let app1 = null;
  let app1Closed = false;
  let app2 = null;
  t.after(async () => {
    if (app1 && !app1Closed) {
      app1.server.closeAllConnections?.();
      await new Promise((resolve) => app1.server.close(resolve));
    }
    if (app2) {
      app2.server.closeAllConnections?.();
      await new Promise((resolve) => app2.server.close(resolve));
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  app1 = createApp({ dbPath, nowFn: () => 1_765_600_000_000 });
  await new Promise((resolve) => app1.server.listen(0, "127.0.0.1", resolve));
  const port1 = app1.server.address().port;
  const base1 = `http://127.0.0.1:${port1}`;

  const loginRes = await fetch(`${base1}/api/admin/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "admin", password: "presensio2026" }),
  });
  assert.equal(loginRes.status, 200);
  const setCookie = loginRes.headers.get("set-cookie") || "";
  assert.match(setCookie, /HttpOnly/i);
  assert.match(setCookie, /SameSite=Strict/i);
  const cookiePair = setCookie.split(";")[0];
  const { token } = await loginRes.json();

  // Pastikan di SQLite hanya hash SHA-256 yang tersimpan (bukan token mentah!)
  const stored = app1.db.prepare("SELECT token_hash FROM admin_sessions").all();
  assert.equal(stored.length, 1);
  assert.notEqual(stored[0].token_hash, token);
  assert.equal(stored[0].token_hash.length, 64);

  // Tutup server 1 lalu jalankan server 2 pada DB yang sama -> sesi cookie TETAP hidup!
  app1.server.closeAllConnections?.();
  await new Promise((resolve) => app1.server.close(resolve));
  app1Closed = true;
  app2 = createApp({ dbPath, nowFn: () => 1_765_600_000_000 });
  await new Promise((resolve) => app2.server.listen(0, "127.0.0.1", resolve));
  const port2 = app2.server.address().port;
  const base2 = `http://127.0.0.1:${port2}`;

  const meAfterRestart = await fetch(`${base2}/api/admin/me`, {
    headers: { Cookie: cookiePair },
  });
  assert.equal(meAfterRestart.status, 200);

  // Mutasi dengan cookie + cross-site Origin / Sec-Fetch-Site -> WAJIB 403 CSRF_BLOCKED
  const csrfOrigin = await fetch(`${base2}/api/admin/seminars`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Cookie: cookiePair,
      Origin: "https://evil-attacker.example",
    },
    body: JSON.stringify({ title: "CSRF Attack" }),
  });
  assert.equal(csrfOrigin.status, 403);
  assert.equal((await csrfOrigin.json()).code, "CSRF_BLOCKED");

  const csrfSite = await fetch(`${base2}/api/admin/seminars`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Cookie: cookiePair,
      "Sec-Fetch-Site": "cross-site",
    },
    body: JSON.stringify({ title: "CSRF Attack 2" }),
  });
  assert.equal(csrfSite.status, 403);
  assert.equal((await csrfSite.json()).code, "CSRF_BLOCKED");

  const csrfNullOrigin = await fetch(`${base2}/api/admin/seminars`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Cookie: cookiePair,
      Origin: "null",
    },
    body: JSON.stringify({ title: "CSRF Null Origin" }),
  });
  assert.equal(csrfNullOrigin.status, 403);

  // Mutasi same-origin dengan cookie -> BERHASIL 201
  const sameOriginOk = await fetch(`${base2}/api/admin/seminars`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Cookie: cookiePair,
      Origin: base2,
      "Sec-Fetch-Site": "same-origin",
    },
    body: JSON.stringify({
      title: "Seminar CSRF Valid",
      category: "Seminar",
      speaker: "Dr. Aman",
      organizer: "HIMA",
      event_date: "30 Des 2026, 09:00 WIB",
      location: "Aula Utama",
      quota: 50,
      description: "Uji mutasi same-origin cookie.",
      status: "OPEN",
    }),
  });
  assert.equal(sameOriginOk.status, 201);

  // Logout dengan cookie menghapus hash sesi di DB
  const logoutRes = await fetch(`${base2}/api/admin/logout`, {
    method: "POST",
    headers: { Cookie: cookiePair, Origin: base2, "Sec-Fetch-Site": "same-origin" },
  });
  assert.equal(logoutRes.status, 200);
  const meAfterLogout = await fetch(`${base2}/api/admin/me`, { headers: { Cookie: cookiePair } });
  assert.equal(meAfterLogout.status, 401);
});

test("SEC-06: Endpoint publik (/api/otp/request, /api/invitations/claim, /api/ocr/extract) memiliki rate-limit 429", async (t) => {
  const { baseUrl } = await startServer(t, {
    otpRateLimitMax: 2,
    inviteClaimRateLimitMax: 2,
    ocrRateLimitMax: 2,
    skipLogin: true,
  });

  // OTP request limit
  for (let i = 0; i < 2; i++) {
    const r = await fetch(`${baseUrl}/api/otp/request`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ seminar_id: 3, purpose: "REGISTER_OPEN", email: `rl${i}@kampus.ac.id` }),
    });
    assert.equal(r.status, 200);
  }
  const otpBlocked = await fetch(`${baseUrl}/api/otp/request`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ seminar_id: 3, purpose: "REGISTER_OPEN", email: "rl3@kampus.ac.id" }),
  });
  assert.equal(otpBlocked.status, 429);
  assert.ok(Number(otpBlocked.headers.get("retry-after")) >= 1);
  assert.equal((await otpBlocked.json()).code, "RATE_LIMITED");

  // Invitation claim limit
  for (let i = 0; i < 2; i++) {
    await fetch(`${baseUrl}/api/invitations/claim`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ invite_token: `INV-FAKE-${i}` }),
    });
  }
  const claimBlocked = await fetch(`${baseUrl}/api/invitations/claim`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ invite_token: "INV-FAKE-3" }),
  });
  assert.equal(claimBlocked.status, 429);
  assert.equal((await claimBlocked.json()).code, "RATE_LIMITED");

  // OCR extract limit
  for (let i = 0; i < 2; i++) {
    await fetch(`${baseUrl}/api/ocr/extract`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "identity" }),
    });
  }
  const ocrBlocked = await fetch(`${baseUrl}/api/ocr/extract`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ mode: "identity" }),
  });
  assert.equal(ocrBlocked.status, 429);
  assert.equal((await ocrBlocked.json()).code, "RATE_LIMITED");
});

test("SEC-07: Header keamanan lengkap (CSP, X-Frame-Options, Permissions-Policy, CORP, SVG sandbox, HSTS)", async (t) => {
  const { baseUrl } = await startServer(t, { trustProxy: true, skipLogin: true });

  for (const route of ["/", "/admin"]) {
    const res = await fetch(`${baseUrl}${route}`);
    assert.equal(res.status, 200);
    const csp = res.headers.get("content-security-policy") || "";
    assert.match(csp, /script-src 'self'/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.equal(res.headers.get("x-frame-options"), "DENY");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.equal(res.headers.get("cross-origin-resource-policy"), "same-origin");
    assert.match(res.headers.get("permissions-policy") || "", /microphone=\(\)/);
  }

  // SVG endpoints (/api/qr & /api/certificates/:code) memakai sandbox CSP
  const qrRes = await fetch(`${baseUrl}/api/qr?text=PRESENSIO-SEC-TEST`);
  assert.equal(qrRes.status, 200);
  const qrCsp = qrRes.headers.get("content-security-policy") || "";
  assert.match(qrCsp, /default-src 'none'/);
  assert.match(qrCsp, /\bsandbox\b/);
  assert.equal(qrRes.headers.get("x-content-type-options"), "nosniff");

  // HSTS & Secure cookie aktif saat HTTPS lewat trusted proxy
  const httpsRes = await fetch(`${baseUrl}/api/admin/login`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Forwarded-Proto": "https",
    },
    body: JSON.stringify({ username: "admin", password: "presensio2026" }),
  });
  assert.equal(httpsRes.status, 200);
  assert.match(httpsRes.headers.get("strict-transport-security") || "", /max-age=31536000/);
  assert.match(httpsRes.headers.get("set-cookie") || "", /;\s*Secure\b/i);
  const { token: sec7Token } = await httpsRes.json();

  // Cek /api/certificates/:code SVG sandbox header setelah peserta HADIR
  const reg7 = (
    await (
      await fetch(`${baseUrl}/api/registrations`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          seminar_id: 1,
          full_name: "Peserta Header Sertifikat",
          nim_instansi: "6304247799",
          email: "cert.hdr@kampus.ac.id",
          whatsapp: "081234567799",
        }),
      })
    ).json()
  ).registration;
  await fetch(`${baseUrl}/api/admin/checkin`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${sec7Token}` },
    body: JSON.stringify({ ticket_code: reg7.ticket_code }),
  });
  await fetch(`${baseUrl}/api/admin/seminars/1/finish`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${sec7Token}` },
    body: JSON.stringify({}),
  });
  const certSvgRes = await fetch(`${baseUrl}/api/certificates/${encodeURIComponent(reg7.ticket_code)}`);
  assert.equal(certSvgRes.status, 200);
  assert.match(certSvgRes.headers.get("content-security-policy") || "", /default-src 'none'.*\bsandbox\b/);
  assert.equal(certSvgRes.headers.get("x-content-type-options"), "nosniff");
});

test("SEC-08: Validasi magic-bytes foto selfie menolak payload palsu & sanitasi SMTP mencegah injeksi CRLF", async (t) => {
  // 1. Magic-bytes selfie
  const fakePng = `data:image/png;base64,${Buffer.from("<script>alert(1)</script>").toString("base64")}`;
  const fakeCheck = validateSelfieImageDataUrl(fakePng);
  assert.equal(fakeCheck.valid, false);
  assert.equal(validateSelfieImageDataUrl(SAMPLE_SELFIE_PNG).valid, true);

  // Coba kirim selfie palsu ke endpoint scan -> ditolak 400 INVALID_SELFIE
  const { baseUrl, auth } = await startServer(t);
  const reg = (
    await (
      await fetch(`${baseUrl}/api/registrations`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          seminar_id: 1,
          full_name: "Peserta Magic Bytes",
          nim_instansi: "6304247711",
          email: "magic@kampus.ac.id",
          whatsapp: "081234567711",
        }),
      })
    ).json()
  ).registration;
  const liveQr = await (await fetch(`${baseUrl}/api/admin/seminars/1/live-qr`, { headers: auth })).json();
  const badScan = await fetch(`${baseUrl}/api/attendance/scan`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ticket_code: reg.ticket_code,
      qr_token: liveQr.dynamic_token,
      latitude: 1.45472,
      longitude: 102.15082,
      selfie_image: fakePng,
    }),
  });
  assert.equal(badScan.status, 400);
  assert.equal((await badScan.json()).code, "INVALID_SELFIE");

  // 2. SMTP CRLF header injection guard
  assert.throws(() => sanitizeSmtpAddress("victim@kampus.ac.id\r\nRCPT TO:<evil@attacker.test>"), /INVALID_SMTP_ADDRESS/);
  assert.throws(() => sanitizeSmtpAddress("victim@kampus.ac.id>\r\nDATA"), /INVALID_SMTP_ADDRESS/);
  assert.equal(sanitizeSmtpAddress("valid.user@kampus.ac.id"), "valid.user@kampus.ac.id");
  assert.equal(sanitizeSmtpHeaderValue("Kode OTP\r\nBcc: evil@attacker.test"), "Kode OTP Bcc: evil@attacker.test");
});
