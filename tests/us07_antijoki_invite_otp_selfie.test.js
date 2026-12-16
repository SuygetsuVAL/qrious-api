import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../src/server.js";

// Valid minimal 1x1 PNG data URL for selfie check-in testing
const SAMPLE_SELFIE_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

async function startIsolated(t) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "presensio-us07-"));
  const dbPath = path.join(tmpDir, "us07.db");
  let currentNow = 1_765_500_000_000;
  const { server, db } = createApp({ dbPath, demoMode: true, nowFn: () => currentNow });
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
  const { token } = await loginRes.json();

  return {
    baseUrl,
    db,
    auth: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    advanceMs: (ms) => {
      currentNow += ms;
    },
  };
}

test("[US-07 AC1] Panitia dapat memilih mode seminar (Terbuka/Tertutup), kebijakan identitas, OTP & selfie saat buat/edit seminar", async (t) => {
  const { baseUrl, auth } = await startIsolated(t);

  const createRes = await fetch(`${baseUrl}/api/admin/seminars`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({
      title: "Kuliah Umum Keamanan Siber (Undangan)",
      category: "Kuliah Umum",
      speaker: "Dr. Raka Pratama",
      organizer: "Jurusan TI",
      event_date: "25 Des 2026, 09:00 WIB",
      location: "Ruang Sidang Utama",
      quota: 50,
      description: "Kuliah umum khusus mahasiswa undangan dengan proteksi anti-joki penuh.",
      status: "OPEN",
      registration_mode: "INVITE_ONLY",
      identity_policy: "OPTIONAL",
      require_otp: true,
      require_selfie: true,
    }),
  });
  assert.equal(createRes.status, 201);
  const created = await createRes.json();
  assert.equal(created.seminar.registration_mode, "INVITE_ONLY");
  assert.equal(created.seminar.identity_policy, "OPTIONAL");
  assert.equal(created.seminar.require_otp, 1);
  assert.equal(created.seminar.require_selfie, 1);

  // Edit seminar -> ubah mode ke OPEN & identitas ke HIDDEN
  const editRes = await fetch(`${baseUrl}/api/admin/seminars/${created.seminar.id}`, {
    method: "PUT",
    headers: auth,
    body: JSON.stringify({
      ...created.seminar,
      registration_mode: "OPEN",
      identity_policy: "HIDDEN",
      require_selfie: false,
      require_otp: true,
    }),
  });
  assert.equal(editRes.status, 200);
  const edited = await editRes.json();
  assert.equal(edited.seminar.registration_mode, "OPEN");
  assert.equal(edited.seminar.identity_policy, "HIDDEN");
  assert.equal(edited.seminar.require_selfie, 0);
  assert.equal(edited.seminar.require_otp, 1);
});

test("[US-07 AC2] Unduh template & upload Excel/CSV di Mode Tertutup membuat tiket unik otomatis & menutup pendaftaran publik", async (t) => {
  const { baseUrl, auth } = await startIsolated(t);

  // 1. Unduh template CSV & Excel (.xls)
  const tplCsvRes = await fetch(`${baseUrl}/api/admin/import-template?format=csv`, { headers: auth });
  assert.equal(tplCsvRes.status, 200);
  const tplCsv = await tplCsvRes.text();
  assert.match(tplCsv, /nama_lengkap,email,whatsapp/);

  const tplXlsRes = await fetch(`${baseUrl}/api/admin/import-template?format=xls`, { headers: auth });
  assert.equal(tplXlsRes.status, 200);
  const tplXls = await tplXlsRes.text();
  assert.match(tplXls, /<Workbook/);

  // 2. Buat seminar Mode Tertutup
  const semRes = await fetch(`${baseUrl}/api/admin/seminars`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({
      title: "Pelatihan Instansi Tertutup 2026",
      category: "Pelatihan",
      speaker: "Tim Instruktur",
      organizer: "BPSDMP",
      event_date: "27 Des 2026, 08:30 WIB",
      location: "Aula Pelatihan",
      quota: 40,
      description: "Pelatihan khusus peserta undangan via import Excel/CSV.",
      status: "OPEN",
      registration_mode: "INVITE_ONLY",
      identity_policy: "OPTIONAL",
      require_otp: true,
    }),
  });
  const { seminar } = await semRes.json();

  // 3. Pendaftaran publik wajib ditolak 403 INVITE_ONLY
  const pubRes = await fetch(`${baseUrl}/api/registrations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      seminar_id: seminar.id,
      full_name: "Pendaftar Publik Liar",
      email: "publik@gmail.com",
      whatsapp: "081234560099",
    }),
  });
  assert.equal(pubRes.status, 403);
  const pubErr = await pubRes.json();
  assert.equal(pubErr.code, "INVITE_ONLY");

  // 4. Upload Excel XML template resmi ke endpoint import
  const impXlsRes = await fetch(`${baseUrl}/api/admin/seminars/${seminar.id}/import-participants`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({
      filename: "template_undangan_presensio.xls",
      content: tplXls,
    }),
  });
  assert.equal(impXlsRes.status, 201);
  const impData = await impXlsRes.json();
  assert.equal(impData.format, "excel_xml");
  assert.equal(impData.imported_count, 3);
  assert.equal(impData.skipped_count, 0);
  assert.ok(impData.imported[0].ticket_code.startsWith("PRS-"));
  assert.ok(impData.imported[0].invite_token.startsWith("INV-"));
  assert.match(impData.imported[0].otp_code, /^\d{6}$/);

  // 5. Upload CSV dengan 1 peserta baru + 1 duplikat WhatsApp (format +62) -> 1 berhasil, 1 dilewati
  const extraCsv =
    "nama_lengkap,email,whatsapp,jenis_identitas,nomor_identitas,instansi\n" +
    "Rina Kartika,rina.kartika@instansi.id,081988776655,ANGGOTA,AGT-019,Asosiasi TI\n" +
    "Duplikat WA,dup.wa@instansi.id,+6281234560901,LAINNYA,,Instansi X\n";
  const impCsvRes = await fetch(`${baseUrl}/api/admin/seminars/${seminar.id}/import-participants`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ filename: "tambahan.csv", content: extraCsv }),
  });
  assert.equal(impCsvRes.status, 201);
  const impCsvData = await impCsvRes.json();
  assert.equal(impCsvData.format, "csv");
  assert.equal(impCsvData.imported_count, 1);
  assert.equal(impCsvData.skipped_count, 1);
  assert.match(impCsvData.skipped[0].reason, /Duplikat/i);
});

test("[US-07 AC3] Verifikasi OTP Mode Terbuka & Link Sekali Pakai / OTP Mode Tertutup + Panel Simulasi Admin", async (t) => {
  const { baseUrl, auth } = await startIsolated(t);

  // A. Mode Terbuka dengan OTP Wajib (Seminar 3: Demo Day sudah require_otp = 1)
  const noOtpRes = await fetch(`${baseUrl}/api/registrations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      seminar_id: 3,
      full_name: "Peserta Tanpa OTP",
      email: "no-otp@kampus.ac.id",
      whatsapp: "081234561111",
    }),
  });
  assert.equal(noOtpRes.status, 403);
  assert.equal((await noOtpRes.json()).code, "OTP_REQUIRED");

  // Request OTP Mode Terbuka
  const reqOtp = await fetch(`${baseUrl}/api/otp/request`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      seminar_id: 3,
      purpose: "REGISTER_OPEN",
      channel: "EMAIL",
      email: "otp.valid@kampus.ac.id",
      whatsapp: "081234561112",
      full_name: "Peserta Terverifikasi OTP",
    }),
  });
  assert.equal(reqOtp.status, 200);
  const reqOtpData = await reqOtp.json();
  assert.equal(reqOtpData.delivery_mode, "simulation");
  assert.equal(reqOtpData.otp_code, undefined, "Kode OTP tidak boleh bocor ke response publik");

  // Ambil kode OTP dari Panel Simulasi Admin (/api/admin/otp-logs)
  const logsRes = await fetch(`${baseUrl}/api/admin/otp-logs?seminar_id=3`, { headers: auth });
  assert.equal(logsRes.status, 200);
  const logsData = await logsRes.json();
  const latestOtp = logsData.otp_logs.find((o) => o.recipient_email === "otp.valid@kampus.ac.id");
  assert.ok(latestOtp && /^\d{6}$/.test(latestOtp.otp_code));

  // Kode OTP salah -> ditolak 400
  const wrongVerify = await fetch(`${baseUrl}/api/otp/verify`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      seminar_id: 3,
      purpose: "REGISTER_OPEN",
      email: "otp.valid@kampus.ac.id",
      otp_code: "000000",
    }),
  });
  assert.equal(wrongVerify.status, 400);

  // Kode OTP benar -> mendapat verification_token
  const okVerify = await fetch(`${baseUrl}/api/otp/verify`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      seminar_id: 3,
      purpose: "REGISTER_OPEN",
      email: "otp.valid@kampus.ac.id",
      otp_code: latestOtp.otp_code,
    }),
  });
  assert.equal(okVerify.status, 200);
  const { verification_token } = await okVerify.json();
  assert.ok(verification_token.startsWith("OTPV-"));

  // Submit pendaftaran dengan verification_token -> 201 & contact_verified_at tercatat!
  const regOk = await fetch(`${baseUrl}/api/registrations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      seminar_id: 3,
      full_name: "Peserta Terverifikasi OTP",
      email: "otp.valid@kampus.ac.id",
      whatsapp: "081234561112",
      otp_verification_token: verification_token,
    }),
  });
  assert.equal(regOk.status, 201);
  const regOkData = await regOk.json();
  assert.ok(regOkData.registration.contact_verified_at);

  // B. Mode Tertutup: Akses via Link Sekali Pakai (1x pakai) & via OTP Undangan
  const semInvRes = await fetch(`${baseUrl}/api/admin/seminars`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({
      title: "Forum Pimpinan Kampus",
      category: "Forum",
      speaker: "Rektor",
      organizer: "Sekretariat",
      event_date: "29 Des 2026, 10:00 WIB",
      location: "Ruang Rapat Senat",
      quota: 20,
      description: "Forum khusus pimpinan dengan akses link sekali pakai & OTP.",
      status: "OPEN",
      registration_mode: "INVITE_ONLY",
      identity_policy: "HIDDEN",
      require_otp: true,
    }),
  });
  const { seminar: semInv } = await semInvRes.json();

  const impRes = await fetch(`${baseUrl}/api/admin/seminars/${semInv.id}/import-participants`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({
      content:
        "nama_lengkap,email,whatsapp\n" +
        "Undangan Link,link.user@kampus.ac.id,081234562201\n" +
        "Undangan OTP,otp.user@kampus.ac.id,081234562202\n",
    }),
  });
  const imp = await impRes.json();
  const inv1 = imp.imported[0];
  const inv2 = imp.imported[1];

  // Klaim link sekali pakai (percobaan ke-1 berhasil 200)
  const claim1 = await fetch(`${baseUrl}/api/invitations/claim`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ invite_token: inv1.invite_token }),
  });
  assert.equal(claim1.status, 200);
  const claim1Data = await claim1.json();
  assert.equal(claim1Data.registration.ticket_code, inv1.ticket_code);
  assert.ok(claim1Data.registration.contact_verified_at);

  // Klaim ulang link yang sama -> ditolak 410 INVITE_LINK_USED (benar-benar sekali pakai!)
  const claimReuse = await fetch(`${baseUrl}/api/invitations/claim`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ invite_token: inv1.invite_token }),
  });
  assert.equal(claimReuse.status, 410);
  assert.equal((await claimReuse.json()).code, "INVITE_LINK_USED");

  // Undangan ke-2 buka tiket via OTP Undangan
  const invOtpVerify = await fetch(`${baseUrl}/api/otp/verify`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      seminar_id: semInv.id,
      purpose: "INVITE_ACCESS",
      email: "otp.user@kampus.ac.id",
      otp_code: inv2.otp_code,
    }),
  });
  assert.equal(invOtpVerify.status, 200);
  const invOtpData = await invOtpVerify.json();
  assert.equal(invOtpData.registration.ticket_code, inv2.ticket_code);
  assert.ok(invOtpData.registration.contact_verified_at);
});

test("[US-07 AC4 & AC5] Device Binding (1 perangkat = 1 peserta) & Selfie Check-In wajib/opsional tampil di Data Peserta", async (t) => {
  const { baseUrl, auth } = await startIsolated(t);

  // Buat seminar dengan Wajib Selfie + Tanpa OTP agar fokus uji Scan, Device Binding & Selfie
  const semRes = await fetch(`${baseUrl}/api/admin/seminars`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({
      title: "Ujian Praktik & Seminar Anti-Joki Fisik",
      category: "Seminar",
      speaker: "Prof. Agus",
      organizer: "Panitia Akademik",
      event_date: "30 Des 2026, 08:00 WIB",
      location: "Lab Utama",
      latitude: 1.4547,
      longitude: 102.1508,
      radius_meters: 100,
      quota: 30,
      description: "Seminar dengan selfie check-in wajib dan kunci perangkat anti-joki.",
      status: "OPEN",
      registration_mode: "OPEN",
      identity_policy: "OPTIONAL",
      require_otp: false,
      require_selfie: true,
    }),
  });
  const { seminar } = await semRes.json();

  const regA = await (
    await fetch(`${baseUrl}/api/registrations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        seminar_id: seminar.id,
        full_name: "Peserta Alfa",
        email: "alfa@kampus.ac.id",
        whatsapp: "081234563301",
      }),
    })
  ).json();

  const regB = await (
    await fetch(`${baseUrl}/api/registrations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        seminar_id: seminar.id,
        full_name: "Peserta Beta",
        email: "beta@kampus.ac.id",
        whatsapp: "081234563302",
      }),
    })
  ).json();

  const liveQr = await (
    await fetch(`${baseUrl}/api/admin/seminars/${seminar.id}/live-qr`, { headers: auth })
  ).json();

  // 1. Scan tanpa selfie -> ditolak 400 SELFIE_REQUIRED
  const noSelfieScan = await fetch(`${baseUrl}/api/attendance/scan`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ticket_code: regA.registration.ticket_code,
      qr_token: liveQr.dynamic_token,
      latitude: 1.45471,
      longitude: 102.15081,
      device_id: "DEV-HP-ALFA-001",
    }),
  });
  assert.equal(noSelfieScan.status, 400);
  assert.equal((await noSelfieScan.json()).code, "SELFIE_REQUIRED");

  // 2. Scan Peserta Alfa dengan selfie valid + GPS valid + Device A -> 200 HADIR
  const okScanA = await fetch(`${baseUrl}/api/attendance/scan`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ticket_code: regA.registration.ticket_code,
      qr_token: liveQr.dynamic_token,
      latitude: 1.45471,
      longitude: 102.15081,
      device_id: "DEV-HP-ALFA-001",
      selfie_image: SAMPLE_SELFIE_PNG,
    }),
  });
  assert.equal(okScanA.status, 200);
  const okScanAData = await okScanA.json();
  assert.equal(okScanAData.selfie_captured, true);
  assert.equal(okScanAData.registration.has_selfie, true);
  assert.equal(okScanAData.registration.selfie_image, undefined, "Foto selfie mentah tidak boleh bocor di respons publik");

  // 3. Peserta Beta coba check-in pakai HP yang sama (DEV-HP-ALFA-001) -> ditolak 403 DEVICE_LOCKED!
  const jokiScanB = await fetch(`${baseUrl}/api/attendance/scan`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ticket_code: regB.registration.ticket_code,
      qr_token: liveQr.dynamic_token,
      latitude: 1.45471,
      longitude: 102.15081,
      device_id: "DEV-HP-ALFA-001",
      selfie_image: SAMPLE_SELFIE_PNG,
    }),
  });
  assert.equal(jokiScanB.status, 403);
  assert.equal((await jokiScanB.json()).code, "DEVICE_LOCKED");

  // 4. Verifikasi foto selfie & audit log DEVICE_LOCKED tampil di Data Peserta panitia!
  const partData = await (
    await fetch(`${baseUrl}/api/admin/seminars/${seminar.id}/participants`, { headers: auth })
  ).json();
  const alfaRow = partData.participants.find((p) => p.ticket_code === regA.registration.ticket_code);
  assert.equal(alfaRow.selfie_image, SAMPLE_SELFIE_PNG);
  assert.equal(alfaRow.device_id, "DEV-HP-ALFA-001");
  assert.ok(partData.audit_logs.some((l) => l.result_code === "DEVICE_LOCKED"));
  assert.ok(partData.audit_logs.some((l) => l.result_code === "SELFIE_REQUIRED"));
});

test("[US-07 AC6 & AC7] Identitas Fleksibel (HIDDEN/OPTIONAL/LAINNYA/ANGGOTA) & Duplikat Utama Email/WA + GPS tetap tercatat", async (t) => {
  const { baseUrl, auth } = await startIsolated(t);

  // Seminar umum dengan identity_policy = HIDDEN
  const semHidden = (
    await (
      await fetch(`${baseUrl}/api/admin/seminars`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          title: "Seminar Umum Kewirausahaan Digital",
          category: "Seminar Umum",
          speaker: "Founder Startup",
          organizer: "Inkubator",
          event_date: "31 Des 2026, 13:00 WIB",
          location: "Gedung Serbaguna",
          quota: 100,
          description: "Acara terbuka untuk masyarakat umum tanpa kolom NIM.",
          status: "OPEN",
          registration_mode: "OPEN",
          identity_policy: "HIDDEN",
          require_otp: false,
        }),
      })
    ).json()
  ).seminar;

  // Dua peserta mendaftar TANPA nim_instansi -> keduanya berhasil (tidak tabrakan UNIQUE nim_instansi!)
  const u1 = await fetch(`${baseUrl}/api/registrations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      seminar_id: semHidden.id,
      full_name: "Masyarakat Umum Satu",
      email: "umum1@gmail.com",
      whatsapp: "081234564401",
    }),
  });
  assert.equal(u1.status, 201);
  const u1Data = await u1.json();
  assert.equal(u1Data.registration.nim_instansi, "");

  const u2 = await fetch(`${baseUrl}/api/registrations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      seminar_id: semHidden.id,
      full_name: "Masyarakat Umum Dua",
      email: "umum2@gmail.com",
      whatsapp: "081234564402",
    }),
  });
  assert.equal(u2.status, 201);

  // Validasi duplikat utama beralih ke WhatsApp (meski email beda & format +62 vs 08) -> 409 DUPLICATE_CONTACT!
  const dupWa = await fetch(`${baseUrl}/api/registrations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      seminar_id: semHidden.id,
      full_name: "Duplikat Nomor WA",
      email: "emailbaru@gmail.com",
      whatsapp: "+6281234564401",
    }),
  });
  assert.equal(dupWa.status, 409);
  const dupWaBody = await dupWa.json();
  assert.equal(dupWaBody.code, "DUPLICATE_CONTACT");
  assert.equal(dupWaBody.existing_ticket, u1Data.registration.ticket_code);

  // Jenis identitas ANGGOTA & LAINNYA diterima di seminar OPTIONAL (Seminar 2)
  const memReg = await fetch(`${baseUrl}/api/registrations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      seminar_id: 2,
      full_name: "Anggota Komunitas",
      identity_type: "LAINNYA",
      nim_instansi: "KMT-2026-009",
      email: "komunitas@org.id",
      whatsapp: "081234564499",
    }),
  });
  assert.equal(memReg.status, 201);
  const memData = await memReg.json();
  assert.equal(memData.registration.identity_type, "LAINNYA");

  // GPS tetap tercatat sebagai lapisan verifikasi tambahan saat check-in
  const liveQr = await (await fetch(`${baseUrl}/api/admin/seminars/${semHidden.id}/live-qr`, { headers: auth })).json();
  const scanRes = await fetch(`${baseUrl}/api/attendance/scan`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ticket_code: u1Data.registration.ticket_code,
      qr_token: liveQr.dynamic_token,
      latitude: 1.45472,
      longitude: 102.15082,
      device_id: "DEV-UMUM-1",
    }),
  });
  assert.equal(scanRes.status, 200);
  const scanData = await scanRes.json();
  assert.equal(typeof scanData.registration.scan_lat, "number");
  assert.equal(typeof scanData.registration.scan_lng, "number");
  assert.ok(scanData.distance_m <= 100);
});
