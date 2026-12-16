import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createApp } from "../src/server.js";

async function startTestServer(options = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "qrious-part-"));
  const dbPath = path.join(tmpDir, "qrious_part.db");
  const { server } = createApp({ dbPath, ...options });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const close = async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  };
  return { baseUrl, dbPath, close };
}

test("PART-01: Daftar akun peserta, login, profil /me & logout berjalan aman dengan scrypt + Bearer", async () => {
  const { baseUrl, close } = await startTestServer();
  try {
    // Reject invalid register
    const badReg = await fetch(`${baseUrl}/api/participant/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ full_name: "A", email: "bukan-email", whatsapp: "123", password: "123" }),
    });
    assert.equal(badReg.status, 400);

    // Register valid participant
    const regRes = await fetch(`${baseUrl}/api/participant/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        full_name: "Wan Nur Habibi",
        email: "habibi@polbeng.ac.id",
        whatsapp: "081234567890",
        identity_type: "NIM",
        nim_instansi: "6304240078",
        organization: "D4 RPL",
        password: "password123",
      }),
    });
    assert.equal(regRes.status, 201);
    const regData = await regRes.json();
    assert.ok(regData.token);
    assert.equal(regData.user.email, "habibi@polbeng.ac.id");

    // Duplicate email rejected 409
    const dupRes = await fetch(`${baseUrl}/api/participant/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        full_name: "Duplikat",
        email: "habibi@polbeng.ac.id",
        whatsapp: "081234567899",
        password: "password123",
      }),
    });
    assert.equal(dupRes.status, 409);

    // Login
    const loginRes = await fetch(`${baseUrl}/api/participant/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "habibi@polbeng.ac.id", password: "password123" }),
    });
    assert.equal(loginRes.status, 200);
    const loginData = await loginRes.json();
    assert.ok(loginData.token);

    // GET /me & PUT /me
    const meRes = await fetch(`${baseUrl}/api/participant/me`, {
      headers: { Authorization: `Bearer ${loginData.token}` },
    });
    assert.equal(meRes.status, 200);
    assert.equal((await meRes.json()).user.nim_instansi, "6304240078");

    const updMe = await fetch(`${baseUrl}/api/participant/me`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${loginData.token}` },
      body: JSON.stringify({ organization: "Politeknik Negeri Bengkalis" }),
    });
    assert.equal(updMe.status, 200);
    assert.equal((await updMe.json()).user.organization, "Politeknik Negeri Bengkalis");

    // Logout revokes token
    const logoutRes = await fetch(`${baseUrl}/api/participant/logout`, {
      method: "POST",
      headers: { Authorization: `Bearer ${loginData.token}` },
    });
    assert.equal(logoutRes.status, 200);
    const afterLogout = await fetch(`${baseUrl}/api/participant/me`, {
      headers: { Authorization: `Bearer ${loginData.token}` },
    });
    assert.equal(afterLogout.status, 401);
  } finally {
    await close();
  }
});

test("PART-02: CRUD Tiket Peserta (Create daftar -> Read -> Update profil/bio -> Delete batal & kembalikan kuota)", async () => {
  const { baseUrl, close } = await startTestServer();
  try {
    const regUser = await fetch(`${baseUrl}/api/participant/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        full_name: "Peserta Satu",
        email: "peserta1@kampus.ac.id",
        whatsapp: "081211112222",
        nim_instansi: "6304240001",
        organization: "Teknik Informatika",
        password: "secret123",
      }),
    });
    const { token } = await regUser.json();
    const auth = { "Content-Type": "application/json", Authorization: `Bearer ${token}` };

    // CREATE registration linked to logged-in participant
    const createReg = await fetch(`${baseUrl}/api/registrations`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        seminar_id: 1,
        full_name: "Peserta Satu",
        identity_type: "NIM",
        nim_instansi: "6304240001",
        organization: "Teknik Informatika",
        email: "peserta1@kampus.ac.id",
        whatsapp: "081211112222",
        pdp_consent: true,
      }),
    });
    assert.equal(createReg.status, 201);
    const ticket = (await createReg.json()).registration;

    // READ /api/participant/tickets
    const listRes = await fetch(`${baseUrl}/api/participant/tickets`, { headers: auth });
    assert.equal(listRes.status, 200);
    const listData = await listRes.json();
    assert.equal(listData.tickets.length, 1);
    assert.equal(listData.tickets[0].ticket_code, ticket.ticket_code);

    // UPDATE ticket profile/bio
    const updRes = await fetch(`${baseUrl}/api/participant/tickets/${ticket.ticket_code}`, {
      method: "PUT",
      headers: auth,
      body: JSON.stringify({
        full_name: "Peserta Satu Revisi",
        organization: "D4 Rekayasa Perangkat Lunak",
        bio_networking: "Tertarik kolaborasi Android Kotlin & AI",
      }),
    });
    assert.equal(updRes.status, 200);
    const updData = await updRes.json();
    assert.equal(updData.ticket.full_name, "Peserta Satu Revisi");
    assert.equal(updData.ticket.bio_networking, "Tertarik kolaborasi Android Kotlin & AI");

    // DELETE (cancel registration)
    const delRes = await fetch(`${baseUrl}/api/participant/tickets/${ticket.ticket_code}`, {
      method: "DELETE",
      headers: auth,
    });
    assert.equal(delRes.status, 200);

    // Confirm empty list after cancellation
    const afterDel = await (await fetch(`${baseUrl}/api/participant/tickets`, { headers: auth })).json();
    assert.equal(afterDel.tickets.length, 0);
  } finally {
    await close();
  }
});

test("PART-03: CRUD Catatan Seminar (/api/participant/notes) penuh dengan isolasi ketat antar pengguna", async () => {
  const { baseUrl, close } = await startTestServer();
  try {
    const userA = await (
      await fetch(`${baseUrl}/api/participant/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          full_name: "User A",
          email: "usera@kampus.ac.id",
          whatsapp: "081233334444",
          password: "passwordA",
        }),
      })
    ).json();

    const userB = await (
      await fetch(`${baseUrl}/api/participant/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          full_name: "User B",
          email: "userb@kampus.ac.id",
          whatsapp: "081255556666",
          password: "passwordB",
        }),
      })
    ).json();

    const authA = { "Content-Type": "application/json", Authorization: `Bearer ${userA.token}` };
    const authB = { "Content-Type": "application/json", Authorization: `Bearer ${userB.token}` };

    // CREATE note for User A
    const crRes = await fetch(`${baseUrl}/api/participant/notes`, {
      method: "POST",
      headers: authA,
      body: JSON.stringify({
        seminar_id: 1,
        title: "Poin Penting Arsitektur AI",
        content: "Gunakan QR 10 detik dan geofence untuk mencegah titip absen.",
        is_pinned: true,
      }),
    });
    assert.equal(crRes.status, 201);
    const createdNote = (await crRes.json()).note;
    assert.equal(createdNote.is_pinned, true);
    assert.ok(createdNote.seminar_title.includes("Rekayasa Perangkat Lunak"));

    // READ User A sees note, User B sees 0 notes (strict isolation!)
    const listA = await (await fetch(`${baseUrl}/api/participant/notes?q=arsitektur`, { headers: authA })).json();
    assert.equal(listA.notes.length, 1);
    const listB = await (await fetch(`${baseUrl}/api/participant/notes`, { headers: authB })).json();
    assert.equal(listB.notes.length, 0);

    // User B CANNOT update or delete User A's note (404)
    const hijackUpd = await fetch(`${baseUrl}/api/participant/notes/${createdNote.id}`, {
      method: "PUT",
      headers: authB,
      body: JSON.stringify({ title: "Diubah Orang Lain", content: "Hack" }),
    });
    assert.equal(hijackUpd.status, 404);

    // UPDATE by User A succeeds
    const updA = await fetch(`${baseUrl}/api/participant/notes/${createdNote.id}`, {
      method: "PUT",
      headers: authA,
      body: JSON.stringify({ title: "Ringkasan Final RPL & AI", content: "Materi lengkap + contoh kode.", is_pinned: false }),
    });
    assert.equal(updA.status, 200);
    assert.equal((await updA.json()).note.title, "Ringkasan Final RPL & AI");

    // DELETE by User A succeeds
    const delA = await fetch(`${baseUrl}/api/participant/notes/${createdNote.id}`, {
      method: "DELETE",
      headers: authA,
    });
    assert.equal(delA.status, 200);

    const listAfter = await (await fetch(`${baseUrl}/api/participant/notes`, { headers: authA })).json();
    assert.equal(listAfter.notes.length, 0);
  } finally {
    await close();
  }
});

test("PART-04: DELETE /api/participant/me menghapus akun permanen, mencabut token, menghapus catatan, dan menganonimisasi registrasi", async () => {
  const { baseUrl, dbPath, close } = await startTestServer();
  try {
    // 1. Register participant account
    const regUserRes = await fetch(`${baseUrl}/api/participant/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        full_name: "Peserta Hapus Akun",
        email: "hapusakun@kampus.ac.id",
        whatsapp: "081277778888",
        identity_type: "NIM",
        nim_instansi: "6304240099",
        organization: "D4 RPL",
        password: "passwordHapus123",
      }),
    });
    assert.equal(regUserRes.status, 201);
    const { token, user } = await regUserRes.json();
    const auth = { "Content-Type": "application/json", Authorization: `Bearer ${token}` };

    // 2. Create a registration linked to this participant
    const createRegRes = await fetch(`${baseUrl}/api/registrations`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        seminar_id: 1,
        full_name: "Peserta Hapus Akun",
        identity_type: "NIM",
        nim_instansi: "6304240099",
        organization: "D4 RPL",
        bio_networking: "Bio sensitif yang harus dihapus",
        email: "hapusakun@kampus.ac.id",
        whatsapp: "081277778888",
        pdp_consent: true,
      }),
    });
    assert.equal(createRegRes.status, 201);
    const ticket = (await createRegRes.json()).registration;

    // 3. Create a participant note
    const noteRes = await fetch(`${baseUrl}/api/participant/notes`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        seminar_id: 1,
        title: "Catatan Pribadi",
        content: "Isi catatan pribadi peserta yang akan dihapus.",
        is_pinned: true,
      }),
    });
    assert.equal(noteRes.status, 201);

    // 4. Reject unauthenticated DELETE /api/participant/me
    const unauthDel = await fetch(`${baseUrl}/api/participant/me`, { method: "DELETE" });
    assert.equal(unauthDel.status, 401);

    // 5. Delete account with valid Bearer token
    const delRes = await fetch(`${baseUrl}/api/participant/me`, {
      method: "DELETE",
      headers: auth,
    });
    assert.equal(delRes.status, 200);
    const delBody = await delRes.json();
    assert.equal(delBody.message, "Akun peserta dan data pribadi berhasil dihapus permanen.");

    // 6. Token is immediately invalidated (401 on /api/participant/me)
    const afterMe = await fetch(`${baseUrl}/api/participant/me`, { headers: auth });
    assert.equal(afterMe.status, 401);

    // 7. Account can no longer log in
    const afterLogin = await fetch(`${baseUrl}/api/participant/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "hapusakun@kampus.ac.id", password: "passwordHapus123" }),
    });
    assert.equal(afterLogin.status, 401);

    // 8. Verify registration anonymized via public ticket lookup
    const ticketLookup = await fetch(`${baseUrl}/api/registrations?ticket=${encodeURIComponent(ticket.ticket_code)}`);
    assert.equal(ticketLookup.status, 200);
    const ticketData = (await ticketLookup.json()).registrations[0];
    assert.equal(ticketData.full_name, "Peserta Dihapus");
    assert.ok(ticketData.anonymized_at);
    assert.equal(ticketData.bio_networking, "");

    // 9. Verify SQLite database rows directly (account, sessions, notes deleted; registration anonymized)
    const inspectDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const userRow = inspectDb.prepare("SELECT * FROM participant_users WHERE id = ?").get(user.id);
      assert.equal(userRow, undefined);

      const sessionsCount = inspectDb
        .prepare("SELECT COUNT(*) AS cnt FROM participant_sessions WHERE user_id = ?")
        .get(user.id).cnt;
      assert.equal(sessionsCount, 0);

      const notesCount = inspectDb
        .prepare("SELECT COUNT(*) AS cnt FROM participant_notes WHERE user_id = ?")
        .get(user.id).cnt;
      assert.equal(notesCount, 0);

      const regRow = inspectDb
        .prepare("SELECT * FROM registrations WHERE ticket_code = ?")
        .get(ticket.ticket_code);
      assert.ok(regRow);
      assert.equal(regRow.participant_user_id, null);
      assert.equal(regRow.full_name, "Peserta Dihapus");
      assert.equal(regRow.email, `deleted-${regRow.id}@anonymized.local`);
      assert.equal(regRow.whatsapp, "");
      assert.equal(regRow.whatsapp_norm, "");
      assert.equal(regRow.nim_instansi, "");
      assert.equal(regRow.bio_networking, "");
      assert.equal(regRow.selfie_image, null);
      assert.ok(regRow.anonymized_at);
    } finally {
      inspectDb.close();
    }
  } finally {
    await close();
  }
});

test("PART-05: Import CSV Undangan -> INVITE_ONLY tersembunyi dari publik -> Aktivasi OTP + Buat Password -> Tiket & Seminar tampil", async () => {
  const { baseUrl, close } = await startTestServer({ demoMode: true });
  try {
    // 1. Admin login & create INVITE_ONLY seminar
    const adminLoginRes = await fetch(`${baseUrl}/api/admin/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Client-Platform": "android" },
      body: JSON.stringify({ username: "admin", password: process.env.ADMIN_PASS || "presensio2026" }),
    });
    assert.equal(adminLoginRes.status, 200);
    const adminToken = (await adminLoginRes.json()).token;
    const adminHeaders = { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` };

    const createSemRes = await fetch(`${baseUrl}/api/admin/seminars`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        title: "Kuliah Umum Khusus Undangan CSV",
        category: "Kuliah Umum",
        speaker: "Prof. Dr. Rudi Santoso",
        organizer: "Jurusan TI",
        event_date: "28 Des 2026, 09:00 WIB",
        location: "Auditorium Tertutup",
        quota: 50,
        description: "Acara tertutup khusus peserta undangan dari import CSV panitia.",
        status: "OPEN",
        registration_mode: "INVITE_ONLY",
        identity_policy: "OPTIONAL",
      }),
    });
    assert.equal(createSemRes.status, 201);
    const inviteSeminar = (await createSemRes.json()).seminar;

    // 2. Import CSV participant
    const csvContent = [
      "nama_lengkap,email,whatsapp,jenis_identitas,nomor_identitas,instansi",
      '"Aulia Undangan","aulia.invite@kampus.ac.id","081234560999","NIM","6304240199","D4 RPL"',
    ].join("\r\n");

    const importRes = await fetch(`${baseUrl}/api/admin/seminars/${inviteSeminar.id}/import-participants`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ content: csvContent, switch_to_invite_only: true }),
    });
    assert.equal(importRes.status, 201);
    const importData = await importRes.json();
    assert.equal(importData.imported_count, 1);
    const otpCode = importData.imported[0].otp_code;
    assert.equal(otpCode.length, 6);

    // 3. Public GET /api/seminars hides INVITE_ONLY seminar
    const publicSems = (await (await fetch(`${baseUrl}/api/seminars`)).json()).seminars;
    assert.equal(publicSems.some((s) => s.id === inviteSeminar.id), false, "INVITE_ONLY harus tersembunyi dari publik");

    // 4. Reject wrong OTP on activate-invite
    const badAct = await fetch(`${baseUrl}/api/participant/activate-invite`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "aulia.invite@kampus.ac.id", otp_code: "000000", password: "PasswordBaru123" }),
    });
    assert.equal(badAct.status, 400);

    // 5. Activate invited account with valid OTP + new password
    const actRes = await fetch(`${baseUrl}/api/participant/activate-invite`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "aulia.invite@kampus.ac.id", otp_code: otpCode, password: "PasswordBaru123" }),
    });
    assert.equal(actRes.status, 200);
    const actData = await actRes.json();
    assert.ok(actData.token);
    assert.equal(actData.user.email, "aulia.invite@kampus.ac.id");
    assert.equal(actData.linked_tickets_count, 1);

    const partAuth = { Authorization: `Bearer ${actData.token}` };

    // 6. Invited participant NOW sees the INVITE_ONLY seminar in GET /api/seminars & linked ticket in /api/participant/tickets
    const mySems = (await (await fetch(`${baseUrl}/api/seminars`, { headers: partAuth })).json()).seminars;
    assert.equal(mySems.some((s) => s.id === inviteSeminar.id), true, "Peserta undangan harus melihat seminar INVITE_ONLY");

    const myTickets = (await (await fetch(`${baseUrl}/api/participant/tickets`, { headers: partAuth })).json()).tickets;
    assert.equal(myTickets.length, 1);
    assert.equal(myTickets[0].seminar_id, inviteSeminar.id);

    // 7. Participant can re-login using email + newly created password
    const loginAgain = await fetch(`${baseUrl}/api/participant/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "aulia.invite@kampus.ac.id", password: "PasswordBaru123" }),
    });
    assert.equal(loginAgain.status, 200);
  } finally {
    await close();
  }
});
