import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../src/server.js";

const SAMPLE_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

async function bootApp(t, extra = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "presensio-prem-"));
  const dbPath = path.join(tmpDir, "prem.db");
  const { server, db } = createApp({ dbPath, nowFn: () => 1_765_800_000_000, ...extra });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  return { baseUrl, db };
}

async function registerOrg(baseUrl, { org_name, full_name, email, password = "PasswordAman#123", plan = "FREE" }) {
  const res = await fetch(`${baseUrl}/api/auth/register-org`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ org_name, full_name, email, password, plan, pdp_consent: true }),
  });
  const data = await res.json();
  return { status: res.status, data, auth: { Authorization: `Bearer ${data.token}`, "Content-Type": "application/json" } };
}

test("PREM-01: Daftar organisasi multi-tenant & isolasi ketat data antar tenant (Org A vs Org B)", async (t) => {
  const { baseUrl } = await bootApp(t);

  // Pendaftaran tanpa persetujuan UU PDP ditolak 400
  const noConsent = await fetch(`${baseUrl}/api/auth/register-org`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      org_name: "BEM Alpha",
      full_name: "Ketua Alpha",
      email: "owner@alpha.ac.id",
      password: "PasswordAman#123",
      pdp_consent: false,
    }),
  });
  assert.equal(noConsent.status, 400);

  const orgA = await registerOrg(baseUrl, { org_name: "BEM Alpha", full_name: "Owner Alpha", email: "owner@alpha.ac.id" });
  const orgB = await registerOrg(baseUrl, { org_name: "HIMA Beta", full_name: "Owner Beta", email: "owner@beta.ac.id" });
  assert.equal(orgA.status, 201);
  assert.equal(orgB.status, 201);
  assert.equal(orgA.data.organization.plan, "FREE");
  assert.equal(orgA.data.admin.role, "OWNER");
  assert.notEqual(orgA.data.organization.id, orgB.data.organization.id);

  // Org A membuat seminarnya sendiri
  const semARes = await fetch(`${baseUrl}/api/admin/seminars`, {
    method: "POST",
    headers: orgA.auth,
    body: JSON.stringify({
      title: "Seminar Internal Alpha",
      category: "Seminar",
      speaker: "Dr. Alpha",
      organizer: "BEM Alpha",
      event_date: "15 Jan 2027, 09:00 WIB",
      location: "Gedung Alpha",
      quota: 80,
      description: "Acara resmi khusus milik organisasi BEM Alpha.",
      status: "OPEN",
    }),
  });
  assert.equal(semARes.status, 201);
  const semA = (await semARes.json()).seminar;

  // Peserta mendaftar ke Seminar A
  const regA = (
    await (
      await fetch(`${baseUrl}/api/registrations`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          seminar_id: semA.id,
          full_name: "Peserta Alpha Satu",
          nim_instansi: "ALPHA001",
          email: "peserta.a1@alpha.ac.id",
          whatsapp: "081211112222",
          pdp_consent: true,
        }),
      })
    ).json()
  ).registration;

  // Org B TIDAK boleh melihat seminar A di overview, peserta A, live QR A, hapus seminar A, atau check-in tiket A!
  const ovB = await (await fetch(`${baseUrl}/api/admin/overview`, { headers: orgB.auth })).json();
  assert.equal(ovB.seminars.length, 0);

  const crossPart = await fetch(`${baseUrl}/api/admin/seminars/${semA.id}/participants`, { headers: orgB.auth });
  assert.equal(crossPart.status, 404);

  const crossQr = await fetch(`${baseUrl}/api/admin/seminars/${semA.id}/live-qr`, { headers: orgB.auth });
  assert.equal(crossQr.status, 404);

  const crossDel = await fetch(`${baseUrl}/api/admin/seminars/${semA.id}`, { method: "DELETE", headers: orgB.auth });
  assert.equal(crossDel.status, 404);

  const crossCheckin = await fetch(`${baseUrl}/api/admin/checkin`, {
    method: "POST",
    headers: orgB.auth,
    body: JSON.stringify({ ticket_code: regA.ticket_code }),
  });
  assert.equal(crossCheckin.status, 404);
});

test("PREM-02: Paket Gratis menegakkan batas 1 seminar aktif, maks 100 peserta, WA sandbox, & mengunci fitur Premium", async (t) => {
  const { baseUrl } = await bootApp(t);
  const freeOrg = await registerOrg(baseUrl, {
    org_name: "Komunitas Gratis",
    full_name: "Founder Komunitas",
    email: "founder@gratis.id",
    plan: "PREMIUM", // Security invariant: signup tetap mulai FREE sampai billing checkout!
  });
  assert.equal(freeOrg.data.organization.plan, "FREE");
  assert.equal(freeOrg.data.next_tab, "billing");

  // 1. Kuota > 100 ditolak (403 PLAN_LIMIT_EXCEEDED)
  const overQuota = await fetch(`${baseUrl}/api/admin/seminars`, {
    method: "POST",
    headers: freeOrg.auth,
    body: JSON.stringify({
      title: "Seminar Kuota Besar",
      category: "Seminar",
      speaker: "Dr. Besar",
      organizer: "Komunitas Gratis",
      event_date: "16 Jan 2027, 09:00 WIB",
      location: "Aula",
      quota: 250,
      description: "Mencoba kuota melebihi batas paket Gratis.",
      status: "OPEN",
    }),
  });
  assert.equal(overQuota.status, 403);
  assert.equal((await overQuota.json()).code, "PLAN_LIMIT_EXCEEDED");

  // 2. Selfie / Invite Only / OTP ditolak pada paket Gratis (403 PREMIUM_REQUIRED)
  const selfieBlocked = await fetch(`${baseUrl}/api/admin/seminars`, {
    method: "POST",
    headers: freeOrg.auth,
    body: JSON.stringify({
      title: "Seminar Selfie Gratis",
      category: "Seminar",
      speaker: "Dr. Selfie",
      organizer: "Komunitas Gratis",
      event_date: "16 Jan 2027, 09:00 WIB",
      location: "Aula",
      quota: 50,
      description: "Mencoba selfie check-in di paket Gratis.",
      status: "OPEN",
      require_selfie: true,
    }),
  });
  assert.equal(selfieBlocked.status, 403);
  assert.equal((await selfieBlocked.json()).code, "PREMIUM_REQUIRED");

  // 3. Buat seminar ke-1 (kuota 100) -> BERHASIL 201
  const sem1Res = await fetch(`${baseUrl}/api/admin/seminars`, {
    method: "POST",
    headers: freeOrg.auth,
    body: JSON.stringify({
      title: "Seminar Gratis Pertama",
      category: "Seminar",
      speaker: "Dr. Satu",
      organizer: "Komunitas Gratis",
      event_date: "16 Jan 2027, 09:00 WIB",
      location: "Ruang 1",
      quota: 100,
      description: "Seminar aktif pertama yang diizinkan pada paket Gratis.",
      status: "OPEN",
    }),
  });
  assert.equal(sem1Res.status, 201);
  const sem1 = (await sem1Res.json()).seminar;

  // 4. Seminar aktif ke-2 -> DITOLAK 403 PLAN_LIMIT_EXCEEDED
  const sem2Res = await fetch(`${baseUrl}/api/admin/seminars`, {
    method: "POST",
    headers: freeOrg.auth,
    body: JSON.stringify({
      title: "Seminar Gratis Kedua",
      category: "Seminar",
      speaker: "Dr. Dua",
      organizer: "Komunitas Gratis",
      event_date: "17 Jan 2027, 09:00 WIB",
      location: "Ruang 2",
      quota: 50,
      description: "Seminar aktif kedua harus ditolak paket Gratis.",
      status: "OPEN",
    }),
  });
  assert.equal(sem2Res.status, 403);
  assert.equal((await sem2Res.json()).code, "PLAN_LIMIT_EXCEEDED");

  // 5. Import Excel, AI LPJ, Custom Branding Sertifikat, dan Tambah Panitia terkunci pada Gratis
  const impLocked = await fetch(`${baseUrl}/api/admin/seminars/${sem1.id}/import-participants`, {
    method: "POST",
    headers: freeOrg.auth,
    body: JSON.stringify({ content: "nama_lengkap,email,whatsapp\nTest,a@b.id,081234567890\n" }),
  });
  assert.equal(impLocked.status, 403);

  const lpjLocked = await fetch(`${baseUrl}/api/admin/seminars/${sem1.id}/generate-lpj`, {
    method: "POST",
    headers: freeOrg.auth,
  });
  assert.equal(lpjLocked.status, 403);

  const brandLocked = await fetch(`${baseUrl}/api/admin/organization`, {
    method: "PUT",
    headers: freeOrg.auth,
    body: JSON.stringify({
      name: "Komunitas Gratis",
      retention_days: 60,
      cert_logo_data: SAMPLE_PNG,
    }),
  });
  assert.equal(brandLocked.status, 403);

  const teamLocked = await fetch(`${baseUrl}/api/admin/team`, {
    method: "POST",
    headers: freeOrg.auth,
    body: JSON.stringify({
      full_name: "Staf Panitia",
      email: "panitia@gratis.id",
      password: "PasswordAman#123",
      role: "PANITIA",
    }),
  });
  assert.equal(teamLocked.status, 403);

  // 6. WhatsApp status pada Gratis selalu sandbox
  const waStatus = await (await fetch(`${baseUrl}/api/admin/whatsapp/status`, { headers: freeOrg.auth })).json();
  assert.equal(waStatus.mode, "sandbox");
  assert.equal(waStatus.plan_sandbox_only, true);
});

test("PREM-03 & PREM-04: Upgrade Billing ke Premium membuka seluruh fitur & menegakkan RBAC Owner vs Panitia", async (t) => {
  const { baseUrl } = await bootApp(t);
  const org = await registerOrg(baseUrl, {
    org_name: "Universitas Nusantara",
    full_name: "Dr. Owner Nusantara",
    email: "owner@nusantara.ac.id",
  });

  // Upgrade ke Premium (Tahunan)
  const upRes = await fetch(`${baseUrl}/api/admin/billing/upgrade`, {
    method: "POST",
    headers: org.auth,
    body: JSON.stringify({ billing_cycle: "ANNUAL", payment_method: "QRIS_INSTAN" }),
  });
  assert.equal(upRes.status, 200);
  const upBody = await upRes.json();
  assert.equal(upBody.organization.plan, "PREMIUM");
  assert.equal(upBody.invoice.amount_idr, 1490000);
  assert.equal(upBody.invoice.status, "PAID");

  // Sekarang bebas buat >1 seminar, kuota 500, selfie wajib, OTP wajib, AI LPJ, & tambah akun Panitia!
  const semRes = await fetch(`${baseUrl}/api/admin/seminars`, {
    method: "POST",
    headers: org.auth,
    body: JSON.stringify({
      title: "Konferensi Nasional Nusantara",
      category: "Konferensi",
      speaker: "Prof. Bintang",
      organizer: "Universitas Nusantara",
      event_date: "20 Jan 2027, 08:30 WIB",
      location: "Convention Hall",
      quota: 500,
      description: "Konferensi skala nasional pada paket Premium.",
      status: "OPEN",
      require_selfie: true,
      require_otp: true,
    }),
  });
  assert.equal(semRes.status, 201);
  const sem = (await semRes.json()).seminar;

  const lpjOk = await fetch(`${baseUrl}/api/admin/seminars/${sem.id}/generate-lpj`, {
    method: "POST",
    headers: org.auth,
  });
  assert.equal(lpjOk.status, 200);

  // Owner menambahkan akun PANITIA
  const addPanitia = await fetch(`${baseUrl}/api/admin/team`, {
    method: "POST",
    headers: org.auth,
    body: JSON.stringify({
      full_name: "Staf Check-In 1",
      email: "panitia1@nusantara.ac.id",
      password: "PanitiaPass#2026",
      role: "PANITIA",
    }),
  });
  assert.equal(addPanitia.status, 201);

  // Panitia login dengan akun sendiri
  const panLogin = await fetch(`${baseUrl}/api/admin/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: "panitia1@nusantara.ac.id", password: "PanitiaPass#2026" }),
  });
  assert.equal(panLogin.status, 200);
  const panData = await panLogin.json();
  assert.equal(panData.admin.role, "PANITIA");
  const panAuth = { Authorization: `Bearer ${panData.token}`, "Content-Type": "application/json" };

  // Panitia BOLEH akses overview & live QR
  assert.equal((await fetch(`${baseUrl}/api/admin/overview`, { headers: panAuth })).status, 200);
  assert.equal((await fetch(`${baseUrl}/api/admin/seminars/${sem.id}/live-qr`, { headers: panAuth })).status, 200);

  // Panitia DILARANG (403 FORBIDDEN_ROLE) hapus seminar, ubah org settings, tambah tim, upgrade/downgrade billing, & purge UU PDP!
  assert.equal((await fetch(`${baseUrl}/api/admin/seminars/${sem.id}`, { method: "DELETE", headers: panAuth })).status, 403);
  assert.equal(
    (
      await fetch(`${baseUrl}/api/admin/organization`, {
        method: "PUT",
        headers: panAuth,
        body: JSON.stringify({ name: "Dibajak Panitia", retention_days: 30 }),
      })
    ).status,
    403
  );
  assert.equal(
    (
      await fetch(`${baseUrl}/api/admin/billing/downgrade`, { method: "POST", headers: panAuth })
    ).status,
    403
  );
  assert.equal(
    (
      await fetch(`${baseUrl}/api/admin/seminars/${sem.id}/purge-pdp`, {
        method: "POST",
        headers: panAuth,
        body: JSON.stringify({ mode: "ANONYMIZE" }),
      })
    ).status,
    403
  );
});

test("PREM-05: Sertifikat Paket Gratis menampilkan Watermark Presensio; Paket Premium mendukung Logo & Tanda Tangan sendiri tanpa Watermark", async (t) => {
  const { baseUrl } = await bootApp(t);
  const org = await registerOrg(baseUrl, {
    org_name: "Akademi Kreatif",
    full_name: "Direktur Akademi",
    email: "owner@akademikreatif.id",
  });

  const sem = (
    await (
      await fetch(`${baseUrl}/api/admin/seminars`, {
        method: "POST",
        headers: org.auth,
        body: JSON.stringify({
          title: "Workshop Branding Sertifikat",
          category: "Workshop",
          speaker: "Ibu Desainer",
          organizer: "Akademi Kreatif",
          event_date: "21 Jan 2027, 10:00 WIB",
          location: "Studio A",
          quota: 50,
          description: "Uji perbedaan sertifikat paket Gratis vs Premium.",
          status: "OPEN",
        }),
      })
    ).json()
  ).seminar;

  const reg = (
    await (
      await fetch(`${baseUrl}/api/registrations`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          seminar_id: sem.id,
          full_name: "Peserta Sertifikat",
          nim_instansi: "AK2026-01",
          email: "sert@akademikreatif.id",
          whatsapp: "081244445555",
          pdp_consent: true,
        }),
      })
    ).json()
  ).registration;

  // Check-in panitia & selesaikan seminar agar gerbang e-sertifikat terbuka
  await fetch(`${baseUrl}/api/admin/checkin`, {
    method: "POST",
    headers: org.auth,
    body: JSON.stringify({ ticket_code: reg.ticket_code }),
  });
  const finRes = await fetch(`${baseUrl}/api/admin/seminars/${sem.id}/finish`, {
    method: "POST",
    headers: org.auth,
    body: JSON.stringify({}),
  });
  assert.equal(finRes.status, 200);

  // 1. Saat masih FREE -> SVG & PDF memuat Watermark Presensio Free
  const freeSvg = await (await fetch(`${baseUrl}/api/certificates/${encodeURIComponent(reg.ticket_code)}`)).text();
  assert.match(freeSvg, /PRESENSIO FREE/i);
  const freePdf = Buffer.from(
    await (await fetch(`${baseUrl}/api/certificates/${encodeURIComponent(reg.ticket_code)}?format=pdf`)).arrayBuffer()
  ).toString("latin1");
  assert.match(freePdf, /PRESENSIO FREE EDITION/i);

  // 2. Upgrade ke PREMIUM + pasang logo, tanda tangan, dan penandatangan kustom
  await fetch(`${baseUrl}/api/admin/billing/upgrade`, {
    method: "POST",
    headers: org.auth,
    body: JSON.stringify({ billing_cycle: "MONTHLY" }),
  });
  const brandRes = await fetch(`${baseUrl}/api/admin/organization`, {
    method: "PUT",
    headers: org.auth,
    body: JSON.stringify({
      name: "Akademi Kreatif",
      retention_days: 60,
      dpo_email: "dpo@akademikreatif.id",
      cert_signer_name: "Rektor Akademi Kreatif",
      cert_signer_title: "Direktur Utama",
      cert_logo_data: SAMPLE_PNG,
      cert_signature_data: SAMPLE_PNG,
    }),
  });
  assert.equal(brandRes.status, 200);

  const premSvg = await (await fetch(`${baseUrl}/api/certificates/${encodeURIComponent(reg.ticket_code)}`)).text();
  assert.doesNotMatch(premSvg, /PRESENSIO FREE/i);
  assert.match(premSvg, /Rektor Akademi Kreatif/);
  assert.match(premSvg, /Direktur Utama/);
  assert.match(premSvg, /<image href="data:image\/png;base64,/);

  const premPdf = Buffer.from(
    await (await fetch(`${baseUrl}/api/certificates/${encodeURIComponent(reg.ticket_code)}?format=pdf`)).arrayBuffer()
  ).toString("latin1");
  assert.doesNotMatch(premPdf, /PRESENSIO FREE EDITION/i);
  assert.match(premPdf, /Rektor Akademi Kreatif/);
});

test("PREM-06: UU PDP No. 27/2022 — Persetujuan eksplisit daftar & selfie, serta Anonimisasi & Hapus Permanen pasca acara", async (t) => {
  const { baseUrl, db } = await bootApp(t);
  const org = await registerOrg(baseUrl, {
    org_name: "Organisasi PDP",
    full_name: "DPO Organisasi",
    email: "dpo@pdp.id",
  });
  await fetch(`${baseUrl}/api/admin/billing/upgrade`, {
    method: "POST",
    headers: org.auth,
    body: JSON.stringify({ billing_cycle: "MONTHLY" }),
  });

  const sem = (
    await (
      await fetch(`${baseUrl}/api/admin/seminars`, {
        method: "POST",
        headers: org.auth,
        body: JSON.stringify({
          title: "Seminar Privasi Data",
          category: "Seminar",
          speaker: "Dr. PDP",
          organizer: "Organisasi PDP",
          event_date: "25 Jan 2027, 09:00 WIB",
          location: "Ruang PDP",
          quota: 50,
          description: "Pengujian kepatuhan UU PDP No. 27/2022.",
          status: "OPEN",
          require_selfie: true,
        }),
      })
    ).json()
  ).seminar;

  // 1. Pendaftaran menolak pdp_consent: false (400 PDP_CONSENT_REQUIRED)
  const deniedReg = await fetch(`${baseUrl}/api/registrations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      seminar_id: sem.id,
      full_name: "Peserta Tolak PDP",
      identity_type: "NIK",
      nim_instansi: "1403011205980001",
      email: "tolak@pdp.id",
      whatsapp: "081277778888",
      pdp_consent: false,
    }),
  });
  assert.equal(deniedReg.status, 400);
  assert.equal((await deniedReg.json()).code, "PDP_CONSENT_REQUIRED");

  // 2. Daftar dengan pdp_consent: true -> menyimpan timestamp persetujuan
  const okReg = (
    await (
      await fetch(`${baseUrl}/api/registrations`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          seminar_id: sem.id,
          full_name: "Peserta Setuju PDP",
          identity_type: "NIK",
          nim_instansi: "1403011205980002",
          email: "setuju@pdp.id",
          whatsapp: "081277779999",
          pdp_consent: true,
        }),
      })
    ).json()
  ).registration;
  assert.ok(okReg.pdp_consent_at);

  // 3. Selfie check-in menolak selfie_consent: false (400 SELFIE_CONSENT_REQUIRED)
  const liveQr = await (await fetch(`${baseUrl}/api/admin/seminars/${sem.id}/live-qr`, { headers: org.auth })).json();
  const deniedSelfie = await fetch(`${baseUrl}/api/attendance/scan`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ticket_code: okReg.ticket_code,
      qr_token: liveQr.dynamic_token,
      latitude: 1.45472,
      longitude: 102.15082,
      device_id: "DEV-PDP-1",
      selfie_image: SAMPLE_PNG,
      selfie_consent: false,
    }),
  });
  assert.equal(deniedSelfie.status, 400);
  assert.equal((await deniedSelfie.json()).code, "SELFIE_CONSENT_REQUIRED");

  // 4. Selfie check-in dengan selfie_consent: true -> berhasil & mencatat selfie_consent_at
  const okScan = await fetch(`${baseUrl}/api/attendance/scan`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ticket_code: okReg.ticket_code,
      qr_token: liveQr.dynamic_token,
      latitude: 1.45472,
      longitude: 102.15082,
      device_id: "DEV-PDP-1",
      selfie_image: SAMPLE_PNG,
      selfie_consent: true,
    }),
  });
  assert.equal(okScan.status, 200);
  assert.ok((await okScan.json()).registration.selfie_consent_at);

  // 5. Owner menjalankan ANONYMIZE -> NIK, selfie, GPS, WA, email, device_id bersih total!
  const anonRes = await fetch(`${baseUrl}/api/admin/seminars/${sem.id}/purge-pdp`, {
    method: "POST",
    headers: org.auth,
    body: JSON.stringify({ mode: "ANONYMIZE" }),
  });
  assert.equal(anonRes.status, 200);
  assert.equal((await anonRes.json()).affected_count, 1);

  const rowAfterAnon = db.prepare("SELECT * FROM registrations WHERE id = ?").get(okReg.id);
  assert.equal(rowAfterAnon.nim_instansi, "TERANONIMISASI");
  assert.equal(rowAfterAnon.selfie_image, null);
  assert.equal(rowAfterAnon.scan_lat, null);
  assert.equal(rowAfterAnon.scan_lng, null);
  assert.equal(rowAfterAnon.device_id, null);
  assert.match(rowAfterAnon.email, /@removed\.pdp$/);
  assert.ok(rowAfterAnon.anonymized_at);
  assert.equal(rowAfterAnon.ticket_status, "HADIR"); // Statistik kehadiran tetap terjaga!

  // 6. Owner menjalankan DELETE_ALL -> seluruh baris peserta & audit log seminar terhapus permanen!
  const delRes = await fetch(`${baseUrl}/api/admin/seminars/${sem.id}/purge-pdp`, {
    method: "POST",
    headers: org.auth,
    body: JSON.stringify({ mode: "DELETE_ALL" }),
  });
  assert.equal(delRes.status, 200);
  assert.equal(db.prepare("SELECT COUNT(*) AS cnt FROM registrations WHERE seminar_id = ?").get(sem.id).cnt, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS cnt FROM attendance_audit_logs WHERE seminar_id = ?").get(sem.id).cnt, 0);
});

test("PREM-07: Halaman utama (/) adalah Landing Brand Presensio, /events Portal Peserta, redirect ?claim=, & halaman 404 asli", async (t) => {
  const { baseUrl } = await bootApp(t);

  // Root / menyajikan Landing Page Brand Presensio + Harga
  const rootRes = await fetch(`${baseUrl}/`);
  assert.equal(rootRes.status, 200);
  const rootHtml = await rootRes.text();
  assert.match(rootHtml, /Presensi seminar anti-joki/i);
  assert.match(rootHtml, /href="\/events"/);
  assert.equal(rootHtml.includes("/admin"), false);

  // Tautan undangan lama /?claim=INV-TEST redirect 302 ke /events?claim=INV-TEST
  const claimRedir = await fetch(`${baseUrl}/?claim=INV-TEST123`, { redirect: "manual" });
  assert.equal(claimRedir.status, 302);
  assert.equal(claimRedir.headers.get("location"), "/events?claim=INV-TEST123");

  // Portal Peserta tersedia di /events, /acara, /peserta
  for (const portalRoute of ["/events", "/acara", "/peserta"]) {
    const pRes = await fetch(`${baseUrl}${portalRoute}`);
    assert.equal(pRes.status, 200, `Expected 200 on ${portalRoute}`);
    const pHtml = await pRes.text();
    assert.match(pHtml, /Jadwal Seminar Terbuka/i);
    assert.match(pHtml, /pdp_consent/);
    assert.equal(pHtml.includes("/admin"), false);
  }

  for (const route of ["/pricing", "/organizer/register", "/organizer/login", "/privacy", "/terms"]) {
    const res = await fetch(`${baseUrl}${route}`);
    assert.equal(res.status, 200, `Expected 200 on ${route}`);
    assert.match(res.headers.get("content-security-policy") || "", /script-src 'self'/);
    assert.equal(res.headers.get("x-frame-options"), "DENY");
  }

  // API catalog paket publik
  const plansRes = await fetch(`${baseUrl}/api/plans`);
  assert.equal(plansRes.status, 200);
  const { plans } = await plansRes.json();
  assert.equal(plans.length, 2);
  assert.equal(plans[0].code, "FREE");
  assert.equal(plans[1].code, "PREMIUM");

  // Rute HTML tidak dikenal -> HTTP 404 asli dengan halaman 404.html!
  const nfHtml = await fetch(`${baseUrl}/halaman-tidak-ditemukan-xyz`);
  assert.equal(nfHtml.status, 404);
  const nfText = await nfHtml.text();
  assert.match(nfText, /404/);
  assert.match(nfText, /Halaman tidak ditemukan/i);

  // Rute API tidak dikenal -> JSON 404
  const nfApi = await fetch(`${baseUrl}/api/endpoint-tidak-ada`);
  assert.equal(nfApi.status, 404);
  assert.equal((await nfApi.json()).code, "NOT_FOUND");
});
