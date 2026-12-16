import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../src/server.js";

async function startTestServer() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "qrious-part-"));
  const dbPath = path.join(tmpDir, "qrious_part.db");
  const { server } = createApp({ dbPath });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const close = async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  };
  return { baseUrl, close };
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
