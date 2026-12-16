import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../src/server.js";

function makeTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "presensio-official-"));
  return { dir, dbPath: path.join(dir, "official.db") };
}

test("OFF-01: Verifikasi keaslian e-sertifikat publik (/verify/:code & /api/certificates/verify/:code) tanpa kebocoran PII", async (t) => {
  const { dir, dbPath } = makeTempDb();
  const app = createApp({ dbPath, demoMode: false });
  const server = app.server;

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  t.after(async () => {
    await new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(resolve);
    });
    try {
      app.db.close();
    } catch {
      // already closed by server close hook
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // 1. Unknown certificate returns 404
  const unknownRes = await fetch(`${baseUrl}/api/certificates/verify/CERT-PRS-UNKNOWN-999`);
  assert.equal(unknownRes.status, 404);
  const unknownData = await unknownRes.json();
  assert.equal(unknownData.valid, false);
  assert.equal(unknownData.status, "NOT_FOUND");

  // 2. Register participant to seminar #1 (status TERDAFTAR)
  const regRes = await fetch(`${baseUrl}/api/registrations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      seminar_id: 1,
      full_name: "Siti Rahmawati",
      identity_type: "NIK",
      nim_instansi: "3201012345670001",
      organization: "Universitas Teknologi Nusantara",
      email: "siti.rahma@example.ac.id",
      whatsapp: "081234567899",
      pdp_consent: true,
    }),
  });
  assert.equal(regRes.status, 201);
  const regData = await regRes.json();
  const ticketCode = regData.registration.ticket_code;
  const certNo = `CERT-${ticketCode}`;

  // 3. Before check-in -> status NOT_ATTENDED
  const beforeRes = await fetch(`${baseUrl}/api/certificates/verify/${encodeURIComponent(certNo)}`);
  assert.equal(beforeRes.status, 200);
  const beforeData = await beforeRes.json();
  assert.equal(beforeData.valid, false);
  assert.equal(beforeData.status, "NOT_ATTENDED");

  // 4. Mark attended via admin login + manual check-in
  const loginRes = await fetch(`${baseUrl}/api/admin/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "admin", password: "presensio2026" }),
  });
  assert.equal(loginRes.status, 200);
  const cookie = (loginRes.headers.get("set-cookie") || "").split(";")[0];

  const checkinRes = await fetch(`${baseUrl}/api/admin/checkin`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookie, Origin: baseUrl },
    body: JSON.stringify({ ticket_code: ticketCode }),
  });
  assert.equal(checkinRes.status, 200);

  // 5. After check-in -> VERIFIED with ZERO PII leaked
  const verifiedRes = await fetch(`${baseUrl}/api/certificates/verify/${encodeURIComponent(certNo)}`);
  assert.equal(verifiedRes.status, 200);
  const verified = await verifiedRes.json();
  assert.equal(verified.valid, true);
  assert.equal(verified.status, "VERIFIED");
  assert.equal(verified.certificate_no, certNo);
  assert.equal(verified.holder_name, "Siti Rahmawati");
  assert.ok(verified.seminar_title.includes("Rekayasa Perangkat Lunak"));
  assert.ok(verified.attended_at);
  assert.equal(verified.email, undefined);
  assert.equal(verified.whatsapp, undefined);
  assert.equal(verified.nim_instansi, undefined);
  assert.equal(verified.selfie_image, undefined);
  assert.equal(verified.device_id, undefined);
  assert.equal(verified.scan_lat, undefined);
  assert.equal(verified.scan_lng, undefined);

  // 6. Verify page HTML loads for /verify and /verify/:code and contains official Instagram link
  const pageRes = await fetch(`${baseUrl}/verify/${encodeURIComponent(certNo)}`);
  assert.equal(pageRes.status, 200);
  const html = await pageRes.text();
  assert.ok(html.includes("Verifikasi keaslian e-sertifikat resmi"));
  assert.ok(html.includes("https://www.instagram.com/presensio.id/"));

  // 7. Finish seminar so Certificate Release Gate unlocks, then verify SVG QR uses /verify/CERT-... URL
  const finishRes = await fetch(`${baseUrl}/api/admin/seminars/1/finish`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookie, Origin: baseUrl },
    body: JSON.stringify({}),
  });
  assert.equal(finishRes.status, 200);

  const svgRes = await fetch(`${baseUrl}/api/certificates/${encodeURIComponent(ticketCode)}?format=svg`);
  assert.equal(svgRes.status, 200);
  const svgText = await svgRes.text();
  assert.ok(svgText.includes(certNo));
});

test("OFF-02: Tautan khusus seminar (/e/:slug) & portal organisasi terisolasi (/org/:slug)", async (t) => {
  const { dir, dbPath } = makeTempDb();
  const app = createApp({ dbPath, demoMode: false });
  const server = app.server;

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  t.after(async () => {
    await new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(resolve);
    });
    try {
      app.db.close();
    } catch {
      // already closed by server close hook
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // Register a second organization
  const regOrgRes = await fetch(`${baseUrl}/api/auth/register-org`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      organization_name: "HMIF Official",
      full_name: "Budi Santoso",
      username: "hmif_owner",
      email: "owner@hmif.ac.id",
      password: "PasswordAman123",
      pdp_consent: true,
    }),
  });
  assert.equal(regOrgRes.status, 201);
  const orgData = await regOrgRes.json();
  const orgSlug = orgData.organization.slug;
  const cookie = (regOrgRes.headers.get("set-cookie") || "").split(";")[0];

  // Create a seminar under HMIF Official
  const semRes = await fetch(`${baseUrl}/api/admin/seminars`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookie, Origin: baseUrl },
    body: JSON.stringify({
      title: "Kuliah Tamu Cloud Security 2026",
      category: "Kuliah Umum",
      speaker: "Dr. Rina Kusuma",
      organizer: "HMIF Official",
      event_date: "25 Des 2026, 09:00 WIB",
      location: "Auditorium HMIF",
      latitude: 1.4547,
      longitude: 102.1508,
      radius_meters: 100,
      quota: 80,
      description: "Membahas arsitektur keamanan cloud modern untuk mahasiswa.",
      status: "OPEN",
    }),
  });
  assert.equal(semRes.status, 201);
  const createdSem = (await semRes.json()).seminar;
  assert.equal(createdSem.slug, "kuliah-tamu-cloud-security-2026");

  // Org portal API returns ONLY HMIF Official's seminar
  const orgPortalApi = await fetch(`${baseUrl}/api/org/${encodeURIComponent(orgSlug)}/events`);
  assert.equal(orgPortalApi.status, 200);
  const orgPortalJson = await orgPortalApi.json();
  assert.equal(orgPortalJson.organization.slug, orgSlug);
  assert.equal(orgPortalJson.seminars.length, 1);
  assert.equal(orgPortalJson.seminars[0].slug, "kuliah-tamu-cloud-security-2026");

  // Dedicated event API returns the single seminar
  const evApi = await fetch(`${baseUrl}/api/events/${encodeURIComponent(createdSem.slug)}`);
  assert.equal(evApi.status, 200);
  const evJson = await evApi.json();
  assert.equal(evJson.seminar.title, "Kuliah Tamu Cloud Security 2026");
  assert.equal(evJson.organization.slug, orgSlug);

  // Page routes return 200 for valid slugs and 404 for unknown slugs
  const evPage = await fetch(`${baseUrl}/e/${encodeURIComponent(createdSem.slug)}`);
  assert.equal(evPage.status, 200);
  const orgPage = await fetch(`${baseUrl}/org/${encodeURIComponent(orgSlug)}`);
  assert.equal(orgPage.status, 200);

  const missingEv = await fetch(`${baseUrl}/e/acara-tidak-pernah-ada`);
  assert.equal(missingEv.status, 404);
  const missingOrg = await fetch(`${baseUrl}/org/organisasi-tidak-ada`);
  assert.equal(missingOrg.status, 404);
});

test("OFF-03: Halaman Kontak & Form Permintaan Paket Kampus (/contact & POST /api/contact) + Instagram resmi", async (t) => {
  const { dir, dbPath } = makeTempDb();
  const app = createApp({ dbPath, demoMode: false });
  const server = app.server;

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  t.after(async () => {
    await new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(resolve);
    });
    try {
      app.db.close();
    } catch {
      // already closed by server close hook
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // Page loads cleanly with official Instagram link
  const contactPage = await fetch(`${baseUrl}/contact`);
  assert.equal(contactPage.status, 200);
  const html = await contactPage.text();
  assert.ok(html.includes("https://www.instagram.com/presensio.id/"));
  assert.ok(html.includes("Formulir Bantuan"));

  // Missing consent fails with 400
  const badRes = await fetch(`${baseUrl}/api/contact`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      inquiry_type: "KAMPUS_INSTANSI",
      full_name: "Dina Wijaya",
      email: "dina@kampus.ac.id",
      message: "Kami ingin mengajukan penawaran lisensi kampus.",
      contact_consent: false,
    }),
  });
  assert.equal(badRes.status, 400);

  // Valid inquiry persists and returns INQ-... ticket code
  const okRes = await fetch(`${baseUrl}/api/contact`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      inquiry_type: "KAMPUS_INSTANSI",
      full_name: "Dina Wijaya",
      organization_name: "Universitas Nusantara",
      email: "dina@kampus.ac.id",
      whatsapp: "081298765432",
      estimated_participants: "500 - 2.000 peserta",
      message: "Kami ingin mengajukan penawaran paket kampus untuk 12 seminar fakultas.",
      contact_consent: true,
    }),
  });
  assert.equal(okRes.status, 201);
  const okJson = await okRes.json();
  assert.match(okJson.inquiry_code, /^INQ-\d{4}-[A-F0-9]{6}$/);
  assert.equal(okJson.status, "NEW");
});

test("OFF-04: SEO (robots.txt, sitemap.xml, Open Graph, canonical) & PWA (manifest.webmanifest, OG & Apple Touch PNG)", async (t) => {
  const { dir, dbPath } = makeTempDb();
  const app = createApp({ dbPath, demoMode: false });
  const server = app.server;

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  t.after(async () => {
    await new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(resolve);
    });
    try {
      app.db.close();
    } catch {
      // already closed
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // 1. robots.txt
  const robotsRes = await fetch(`${baseUrl}/robots.txt`);
  assert.equal(robotsRes.status, 200);
  const robotsText = await robotsRes.text();
  assert.ok(robotsText.includes("Disallow: /admin"));
  assert.ok(robotsText.includes("Disallow: /api/"));
  assert.ok(robotsText.includes(`Sitemap: ${baseUrl}/sitemap.xml`));

  // 2. Dynamic sitemap.xml includes static routes + seeded org & seminar slugs
  const sitemapRes = await fetch(`${baseUrl}/sitemap.xml`);
  assert.equal(sitemapRes.status, 200);
  assert.ok((sitemapRes.headers.get("content-type") || "").includes("xml"));
  const sitemapXml = await sitemapRes.text();
  assert.ok(sitemapXml.includes(`<loc>${baseUrl}/</loc>`));
  assert.ok(sitemapXml.includes(`<loc>${baseUrl}/events</loc>`));
  assert.ok(sitemapXml.includes(`<loc>${baseUrl}/verify</loc>`));
  assert.ok(sitemapXml.includes(`<loc>${baseUrl}/contact</loc>`));
  assert.ok(sitemapXml.includes(`/org/presensio-kampus</loc>`));
  assert.ok(sitemapXml.includes(`/e/seminar-nasional-rekayasa-perangkat-lunak-ai</loc>`));

  // 3. manifest.webmanifest valid JSON & icons
  const manifestRes = await fetch(`${baseUrl}/manifest.webmanifest`);
  assert.equal(manifestRes.status, 200);
  assert.ok((manifestRes.headers.get("content-type") || "").includes("application/manifest+json"));
  const manifest = await manifestRes.json();
  assert.equal(manifest.short_name, "Presensio");
  assert.equal(manifest.start_url, "/events");
  assert.ok(Array.isArray(manifest.icons) && manifest.icons.length >= 2);

  // 4. OG image & Apple Touch Icon are valid PNGs (magic bytes 89 50 4E 47)
  for (const asset of ["/og-image.png", "/apple-touch-icon.png", "/icon-192.png", "/icon-512.png"]) {
    const res = await fetch(`${baseUrl}${asset}`);
    assert.equal(res.status, 200, `${asset} should return 200`);
    const buf = Buffer.from(await res.arrayBuffer());
    assert.equal(buf[0], 0x89);
    assert.equal(buf[1], 0x50);
    assert.equal(buf[2], 0x4e);
    assert.equal(buf[3], 0x47);
  }

  // 5. Landing HTML has Open Graph, Twitter Card, Canonical, Manifest & Apple Touch Icon
  const landingHtml = await (await fetch(`${baseUrl}/`)).text();
  assert.ok(landingHtml.includes('property="og:title"'));
  assert.ok(landingHtml.includes('property="og:image" content="/og-image.png"'));
  assert.ok(landingHtml.includes('rel="canonical"'));
  assert.ok(landingHtml.includes('rel="manifest" href="/manifest.webmanifest"'));
  assert.ok(landingHtml.includes('rel="apple-touch-icon"'));
});

test("OFF-05: Kotak Masuk /api/admin/inquiries membaca & menindaklanjuti tiket /contact dengan isolasi multi-tenant", async (t) => {
  const { dir, dbPath } = makeTempDb();
  const app = createApp({ dbPath, demoMode: false });
  const server = app.server;

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  t.after(async () => {
    await new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(resolve);
    });
    try {
      app.db.close();
    } catch {
      // already closed
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // 1. Public visitor submits a campus enterprise inquiry
  const submitRes = await fetch(`${baseUrl}/api/contact`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      inquiry_type: "KAMPUS_INSTANSI",
      full_name: "Rektorat Kampus Merdeka",
      organization_name: "Universitas Merdeka",
      email: "rektorat@merdeka.ac.id",
      whatsapp: "081233344455",
      estimated_participants: "> 2.000 peserta / Lisensi Kampus",
      message: "Mohon kirimkan proposal lisensi tahunan Presensio untuk 8 fakultas.",
      contact_consent: true,
    }),
  });
  assert.equal(submitRes.status, 201);
  const { inquiry_code } = await submitRes.json();

  // 2. Platform Admin (org_id = 1) logs in & sees new_count = 1 in overview + full inquiry in /api/admin/inquiries
  const loginRes = await fetch(`${baseUrl}/api/admin/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "admin", password: "presensio2026" }),
  });
  assert.equal(loginRes.status, 200);
  const adminCookie = (loginRes.headers.get("set-cookie") || "").split(";")[0];

  const ovRes = await fetch(`${baseUrl}/api/admin/overview`, { headers: { Cookie: adminCookie } });
  const ovData = await ovRes.json();
  assert.equal(ovData.inquiries_summary.new_count, 1);

  const listRes = await fetch(`${baseUrl}/api/admin/inquiries`, { headers: { Cookie: adminCookie } });
  assert.equal(listRes.status, 200);
  const listData = await listRes.json();
  assert.equal(listData.scope, "PLATFORM");
  assert.equal(listData.inquiries.length, 1);
  assert.equal(listData.inquiries[0].inquiry_code, inquiry_code);
  const inqId = listData.inquiries[0].id;

  // 3. Tenant Org B cannot read Universitas Merdeka's inquiry or mutate it
  const orgBRes = await fetch(`${baseUrl}/api/auth/register-org`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      organization_name: "UKM Robotika",
      full_name: "Andi Pratama",
      email: "andi@robotika.ac.id",
      password: "PasswordAman123",
      pdp_consent: true,
    }),
  });
  assert.equal(orgBRes.status, 201);
  const orgBCookie = (orgBRes.headers.get("set-cookie") || "").split(";")[0];

  const tenantList = await (await fetch(`${baseUrl}/api/admin/inquiries`, { headers: { Cookie: orgBCookie } })).json();
  assert.equal(tenantList.scope, "TENANT");
  assert.equal(tenantList.inquiries.length, 0);

  const forbidUpdate = await fetch(`${baseUrl}/api/admin/inquiries/${inqId}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Cookie: orgBCookie, Origin: baseUrl },
    body: JSON.stringify({ status: "RESOLVED" }),
  });
  assert.equal(forbidUpdate.status, 403);

  // 4. Platform Admin updates status NEW -> IN_PROGRESS -> RESOLVED
  const updRes = await fetch(`${baseUrl}/api/admin/inquiries/${inqId}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Cookie: adminCookie, Origin: baseUrl },
    body: JSON.stringify({ status: "RESOLVED" }),
  });
  assert.equal(updRes.status, 200);
  const updData = await updRes.json();
  assert.equal(updData.inquiry.status, "RESOLVED");
});

test("OFF-06: Panduan Panitia (/panduan), Lupa/Reset & Ganti Kata Sandi, serta Analitik Velocity SVG Overview", async (t) => {
  const { dir, dbPath } = makeTempDb();
  const app = createApp({ dbPath, demoMode: true });
  const server = app.server;

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  t.after(async () => {
    await new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(resolve);
    });
    try {
      app.db.close();
    } catch {
      // already closed
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // 1. /panduan page & sitemap inclusion
  const guideRes = await fetch(`${baseUrl}/panduan`);
  assert.equal(guideRes.status, 200);
  const guideHtml = await guideRes.text();
  assert.ok(guideHtml.includes("Panduan panitia 4 langkah."));
  const sitemapXml = await (await fetch(`${baseUrl}/sitemap.xml`)).text();
  assert.ok(sitemapXml.includes(`${baseUrl}/panduan</loc>`));

  // 2. Register organizer -> Forgot Password -> Reset Password -> Login with new password
  const regOrgRes = await fetch(`${baseUrl}/api/auth/register-org`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      org_name: "BEM Teknik Informasi",
      full_name: "Putri Handayani",
      email: "putri@bemti.ac.id",
      password: "PasswordAwal123",
      pdp_consent: true,
    }),
  });
  assert.equal(regOrgRes.status, 201);

  const forgotRes = await fetch(`${baseUrl}/api/auth/forgot-password`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: "putri@bemti.ac.id" }),
  });
  assert.equal(forgotRes.status, 200);
  const forgotData = await forgotRes.json();
  assert.ok(forgotData.demo_reset_token && forgotData.demo_reset_token.startsWith("RST-"));

  const resetRes = await fetch(`${baseUrl}/api/auth/reset-password`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      token: forgotData.demo_reset_token,
      new_password: "PasswordReset456",
    }),
  });
  assert.equal(resetRes.status, 200);

  // Old password rejected, new password accepted
  const badLogin = await fetch(`${baseUrl}/api/admin/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: "putri@bemti.ac.id", password: "PasswordAwal123" }),
  });
  assert.equal(badLogin.status, 401);

  const okLogin = await fetch(`${baseUrl}/api/admin/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: "putri@bemti.ac.id", password: "PasswordReset456" }),
  });
  assert.equal(okLogin.status, 200);
  const cookie = (okLogin.headers.get("set-cookie") || "").split(";")[0];

  // 3. Authenticated Change Password in Settings
  const chgRes = await fetch(`${baseUrl}/api/admin/change-password`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookie, Origin: baseUrl },
    body: JSON.stringify({
      current_password: "PasswordReset456",
      new_password: "PasswordBaru789",
    }),
  });
  assert.equal(chgRes.status, 200);

  const reLogin = await fetch(`${baseUrl}/api/admin/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: "putri@bemti.ac.id", password: "PasswordBaru789" }),
  });
  assert.equal(reLogin.status, 200);

  // 4. Overview analytics.velocity_buckets reflects checked-in participant
  const regPart = await fetch(`${baseUrl}/api/registrations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      seminar_id: 1,
      full_name: "Rizky Ramadhan",
      identity_type: "NIM",
      nim_instansi: "2201020099",
      email: "rizky@polbeng.ac.id",
      whatsapp: "081234567777",
      pdp_consent: true,
    }),
  });
  assert.equal(regPart.status, 201);
  const tcode = (await regPart.json()).registration.ticket_code;

  const admLogin = await fetch(`${baseUrl}/api/admin/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "admin", password: "presensio2026" }),
  });
  const admCookie = (admLogin.headers.get("set-cookie") || "").split(";")[0];
  await fetch(`${baseUrl}/api/admin/checkin`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: admCookie, Origin: baseUrl },
    body: JSON.stringify({ ticket_code: tcode }),
  });

  const ovData = await (await fetch(`${baseUrl}/api/admin/overview`, { headers: { Cookie: admCookie } })).json();
  assert.ok(Array.isArray(ovData.analytics?.velocity_buckets));
  assert.ok(ovData.analytics.velocity_buckets.length >= 1);
  assert.ok(ovData.analytics.velocity_buckets.some((b) => b.count >= 1));
});
