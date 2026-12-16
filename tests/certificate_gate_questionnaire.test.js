import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../src/server.js";

async function startTestServer() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "presensio-gate-"));
  const dbPath = path.join(dir, "gate.db");
  const { server } = createApp({ dbPath });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    baseUrl,
    async close() {
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function loginAdmin(baseUrl) {
  const res = await fetch(`${baseUrl}/api/admin/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "admin", password: "presensio2026" }),
  });
  assert.equal(res.status, 200);
  const { token } = await res.json();
  return {
    "Content-Type": "application/json",
    Authorization: `Bearer ${token}`,
  };
}

test("GATE-01: Peserta HADIR sebelum seminar selesai tetap terkunci (403 SEMINAR_NOT_FINISHED) & tidak auto-kirim WA", async () => {
  const ctx = await startTestServer();
  try {
    const auth = await loginAdmin(ctx.baseUrl);

    // Seeded seminar 1 defaults to AFTER_FINISH, seminar 3 defaults to AFTER_FINISH_AND_SURVEY
    const sem1 = (await (await fetch(`${ctx.baseUrl}/api/seminars/1`)).json()).seminar;
    assert.equal(sem1.certificate_release_mode, "AFTER_FINISH");
    assert.equal(sem1.require_questionnaire, 0);
    assert.equal(sem1.finished_at, null);

    const sem3 = (await (await fetch(`${ctx.baseUrl}/api/seminars/3`)).json()).seminar;
    assert.equal(sem3.certificate_release_mode, "AFTER_FINISH_AND_SURVEY");
    assert.equal(sem3.require_questionnaire, 1);

    // Register participant on seminar 1
    const regRes = await fetch(`${ctx.baseUrl}/api/registrations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        seminar_id: 1,
        full_name: "Andi Pratama",
        identity_type: "NIM",
        nim_instansi: "6304241101",
        organization: "Politeknik Negeri Bengkalis",
        email: "andi.gate01@polbeng.ac.id",
        whatsapp: "081211110001",
      }),
    });
    assert.equal(regRes.status, 201);
    const { registration } = await regRes.json();
    assert.equal(registration.certificate_unlocked, false);
    assert.equal(registration.certificate_lock_reason, "NOT_ATTENDED");

    // Check-in via live dynamic QR + valid GPS
    const { dynamic_token } = await (await fetch(`${ctx.baseUrl}/api/admin/seminars/1/live-qr`, { headers: auth })).json();
    const scanRes = await fetch(`${ctx.baseUrl}/api/attendance/scan`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ticket_code: registration.ticket_code,
        qr_token: dynamic_token,
        latitude: 1.45471,
        longitude: 102.15081,
        device_id: "DEV-GATE-01",
      }),
    });
    assert.equal(scanRes.status, 200);
    const scanJson = await scanRes.json();
    assert.equal(scanJson.certificate_unlocked, false);
    assert.equal(scanJson.certificate_lock_reason, "SEMINAR_NOT_FINISHED");
    assert.equal(scanJson.certificate_dispatch, null);
    assert.equal(scanJson.registration.certificate_unlocked, false);
    assert.equal(scanJson.registration.certificate_lock_reason, "SEMINAR_NOT_FINISHED");

    // Certificate endpoint must block with 403 SEMINAR_NOT_FINISHED
    const certRes = await fetch(`${ctx.baseUrl}/api/certificates/${encodeURIComponent(registration.ticket_code)}`);
    assert.equal(certRes.status, 403);
    const certJson = await certRes.json();
    assert.equal(certJson.code, "SEMINAR_NOT_FINISHED");

    // Ticket lookup also reflects lock status
    const lookupRes = await fetch(`${ctx.baseUrl}/api/registrations?ticket=${encodeURIComponent(registration.ticket_code)}`);
    assert.equal(lookupRes.status, 200);
    const lookupJson = await lookupRes.json();
    assert.equal(lookupJson.registrations[0].certificate_unlocked, false);
    assert.equal(lookupJson.registrations[0].certificate_lock_reason, "SEMINAR_NOT_FINISHED");

    // Questionnaire submission before seminar finishes must also return 403 SEMINAR_NOT_FINISHED
    const earlyQ = await fetch(`${ctx.baseUrl}/api/seminars/1/questionnaire`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ticket_code: registration.ticket_code,
        rating: 5,
        question_answer: "Sangat baik",
        feedback: "Mantap",
      }),
    });
    assert.equal(earlyQ.status, 403);
    const earlyQJson = await earlyQ.json();
    assert.equal(earlyQJson.code, "SEMINAR_NOT_FINISHED");
  } finally {
    await ctx.close();
  }
});

test("GATE-02: Admin menekan Selesaikan Seminar (POST /finish) membuka E-Sertifikat SVG/PDF (AFTER_FINISH) & mendukung Reopen", async () => {
  const ctx = await startTestServer();
  try {
    const auth = await loginAdmin(ctx.baseUrl);

    const reg = (
      await (
        await fetch(`${ctx.baseUrl}/api/registrations`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            seminar_id: 1,
            full_name: "Budi Santoso",
            identity_type: "NIM",
            nim_instansi: "6304241102",
            email: "budi.gate02@polbeng.ac.id",
            whatsapp: "081211110002",
          }),
        })
      ).json()
    ).registration;

    // Check-in by admin
    const chk = await fetch(`${ctx.baseUrl}/api/admin/checkin`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ ticket_code: reg.ticket_code, seminar_id: 1 }),
    });
    assert.equal(chk.status, 200);
    const chkJson = await chk.json();
    assert.equal(chkJson.certificate_unlocked, false);
    assert.equal(chkJson.certificate_dispatch, null);

    // Finish seminar 1
    const finRes = await fetch(`${ctx.baseUrl}/api/admin/seminars/1/finish`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({}),
    });
    assert.equal(finRes.status, 200);
    const finJson = await finRes.json();
    assert.ok(finJson.seminar.finished_at);
    assert.equal(finJson.seminar.status, "CLOSED");
    assert.equal(finJson.dispatched_count, 1);

    // SVG & PDF must now unlock (200)
    const svgRes = await fetch(`${ctx.baseUrl}/api/certificates/${encodeURIComponent(reg.ticket_code)}`);
    assert.equal(svgRes.status, 200);
    const svgText = await svgRes.text();
    assert.ok(svgText.includes("Budi Santoso"));

    const pdfRes = await fetch(`${ctx.baseUrl}/api/certificates/${encodeURIComponent(reg.ticket_code)}?format=pdf`);
    assert.equal(pdfRes.status, 200);
    const pdfText = Buffer.from(await pdfRes.arrayBuffer()).toString("latin1");
    assert.ok(pdfText.startsWith("%PDF-1.4"));

    // Reopen seminar -> re-locks certificate
    const reopenRes = await fetch(`${ctx.baseUrl}/api/admin/seminars/1/finish`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ reopen: true }),
    });
    assert.equal(reopenRes.status, 200);
    const reopenJson = await reopenRes.json();
    assert.equal(reopenJson.seminar.finished_at, null);
    assert.equal(reopenJson.seminar.status, "OPEN");

    const lockedAgain = await fetch(`${ctx.baseUrl}/api/certificates/${encodeURIComponent(reg.ticket_code)}`);
    assert.equal(lockedAgain.status, 403);
    assert.equal((await lockedAgain.json()).code, "SEMINAR_NOT_FINISHED");

    // Finish again -> does NOT duplicate WhatsApp dispatch
    const finAgain = await (
      await fetch(`${ctx.baseUrl}/api/admin/seminars/1/finish`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({}),
      })
    ).json();
    assert.equal(finAgain.dispatched_count, 0);
  } finally {
    await ctx.close();
  }
});

test("GATE-03: Mode AFTER_FINISH_AND_SURVEY tetap 403 QUESTIONNAIRE_REQUIRED pasca finish hingga kuesioner dikirim -> lalu 200 SVG/PDF terbuka", async () => {
  const ctx = await startTestServer();
  try {
    const auth = await loginAdmin(ctx.baseUrl);

    // Create a seminar with AFTER_FINISH_AND_SURVEY & custom prompt
    const createRes = await fetch(`${ctx.baseUrl}/api/admin/seminars`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        title: "Seminar Evaluasi & Kuesioner Akhir",
        category: "Seminar",
        speaker: "Dr. Rina Kusuma",
        organizer: "Himpunan Mahasiswa TI",
        event_date: "25 Des 2026, 09:00 WIB",
        location: "Auditorium B",
        quota: 100,
        description: "Uji gerbang sertifikat berbasis kuesioner evaluasi akhir seminar.",
        status: "OPEN",
        certificate_release_mode: "AFTER_FINISH_AND_SURVEY",
        require_questionnaire: 1,
        questionnaire_prompt: "Materi mana yang paling Anda terapkan di proyek kampus?",
      }),
    });
    assert.equal(createRes.status, 201);
    const sem = (await createRes.json()).seminar;
    assert.equal(sem.certificate_release_mode, "AFTER_FINISH_AND_SURVEY");
    assert.equal(sem.require_questionnaire, 1);
    assert.equal(sem.questionnaire_prompt, "Materi mana yang paling Anda terapkan di proyek kampus?");

    // Register & check-in participant
    const reg = (
      await (
        await fetch(`${ctx.baseUrl}/api/registrations`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            seminar_id: sem.id,
            full_name: "Citra Lestari",
            identity_type: "NIM",
            nim_instansi: "6304241103",
            email: "citra.gate03@polbeng.ac.id",
            whatsapp: "081211110003",
          }),
        })
      ).json()
    ).registration;

    await fetch(`${ctx.baseUrl}/api/admin/checkin`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ ticket_code: reg.ticket_code, seminar_id: sem.id }),
    });

    // Finish seminar -> should NOT auto-dispatch WA yet because questionnaire is required
    const finRes = await fetch(`${ctx.baseUrl}/api/admin/seminars/${sem.id}/finish`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({}),
    });
    assert.equal(finRes.status, 200);
    const finJson = await finRes.json();
    assert.equal(finJson.dispatched_count, 0);

    // Certificate must return 403 QUESTIONNAIRE_REQUIRED
    const certBlocked = await fetch(`${ctx.baseUrl}/api/certificates/${encodeURIComponent(reg.ticket_code)}`);
    assert.equal(certBlocked.status, 403);
    assert.equal((await certBlocked.json()).code, "QUESTIONNAIRE_REQUIRED");

    // GET questionnaire metadata before submit
    const qGet = await (
      await fetch(`${ctx.baseUrl}/api/seminars/${sem.id}/questionnaire?ticket=${encodeURIComponent(reg.ticket_code)}`)
    ).json();
    assert.equal(qGet.finished, true);
    assert.equal(qGet.require_questionnaire, true);
    assert.equal(qGet.prompt, "Materi mana yang paling Anda terapkan di proyek kampus?");
    assert.equal(qGet.already_submitted, false);
    assert.equal(qGet.response, null);

    // Invalid rating (0 or 6) -> 400 INVALID_RATING
    const badRating = await fetch(`${ctx.baseUrl}/api/seminars/${sem.id}/questionnaire`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ticket_code: reg.ticket_code, rating: 6, question_answer: "Test", feedback: "Test" }),
    });
    assert.equal(badRating.status, 400);
    assert.equal((await badRating.json()).code, "INVALID_RATING");

    // Submit valid questionnaire -> 201 + unlocks certificate + dispatches WA
    const qPost = await fetch(`${ctx.baseUrl}/api/seminars/${sem.id}/questionnaire`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ticket_code: reg.ticket_code,
        rating: 5,
        question_answer: "Arsitektur keamanan QR dinamis & SQLite",
        feedback: "Penyampaian narasumber sangat jelas dan aplikatif.",
      }),
    });
    assert.equal(qPost.status, 201);
    const qPostJson = await qPost.json();
    assert.equal(qPostJson.certificate_unlocked, true);
    assert.equal(qPostJson.registration.questionnaire_submitted, true);
    assert.equal(qPostJson.registration.certificate_unlocked, true);
    assert.equal(qPostJson.registration.certificate_lock_reason, null);
    assert.ok(qPostJson.certificate_dispatch);

    // Now SVG & PDF unlock (200)
    const svgRes = await fetch(`${ctx.baseUrl}/api/certificates/${encodeURIComponent(reg.ticket_code)}`);
    assert.equal(svgRes.status, 200);
    assert.ok((await svgRes.text()).includes("Citra Lestari"));

    const pdfRes = await fetch(`${ctx.baseUrl}/api/certificates/${encodeURIComponent(reg.ticket_code)}?format=pdf`);
    assert.equal(pdfRes.status, 200);
    assert.ok(Buffer.from(await pdfRes.arrayBuffer()).toString("latin1").startsWith("%PDF-1.4"));
  } finally {
    await ctx.close();
  }
});

test("GATE-04: Admin membaca rekap kuesioner (GET /api/admin/seminars/:id/questionnaire-responses) dengan avg_rating & feedback", async () => {
  const ctx = await startTestServer();
  try {
    const auth = await loginAdmin(ctx.baseUrl);

    // Create seminar requiring questionnaire
    const sem = (
      await (
        await fetch(`${ctx.baseUrl}/api/admin/seminars`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({
            title: "Seminar Rekap Evaluasi",
            category: "Workshop",
            speaker: "Pak Budi",
            organizer: "Lab RPL",
            event_date: "26 Des 2026, 13:00 WIB",
            location: "Lab 3",
            quota: 50,
            description: "Uji agregasi rating rata-rata dan daftar feedback peserta.",
            status: "OPEN",
            certificate_release_mode: "AFTER_FINISH_AND_SURVEY",
          }),
        })
      ).json()
    ).seminar;

    // Register & check-in 2 participants
    const participants = [];
    for (const [idx, p] of [
      { full_name: "Dina Wijaya", nim: "6304241104", email: "dina.g4@polbeng.ac.id", wa: "081211110004", rating: 5, ans: "Sangat bermanfaat", fb: "Sesi tanya jawab seru!" },
      { full_name: "Eko Saputra", nim: "6304241105", email: "eko.g4@polbeng.ac.id", wa: "081211110005", rating: 4, ans: "Demo live coding", fb: "Durasi boleh ditambah 30 menit." },
    ].entries()) {
      const reg = (
        await (
          await fetch(`${ctx.baseUrl}/api/registrations`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              seminar_id: sem.id,
              full_name: p.full_name,
              identity_type: "NIM",
              nim_instansi: p.nim,
              email: p.email,
              whatsapp: p.wa,
            }),
          })
        ).json()
      ).registration;
      await fetch(`${ctx.baseUrl}/api/admin/checkin`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ ticket_code: reg.ticket_code, seminar_id: sem.id }),
      });
      participants.push({ ...p, ticket_code: reg.ticket_code, idx });
    }

    // Finish seminar
    await fetch(`${ctx.baseUrl}/api/admin/seminars/${sem.id}/finish`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({}),
    });

    // Both submit questionnaire
    for (const p of participants) {
      const sub = await fetch(`${ctx.baseUrl}/api/seminars/${sem.id}/questionnaire`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ticket_code: p.ticket_code,
          rating: p.rating,
          question_answer: p.ans,
          feedback: p.fb,
        }),
      });
      assert.equal(sub.status, 201);
    }

    // Unauthorized access must be 401
    const unauthRes = await fetch(`${ctx.baseUrl}/api/admin/seminars/${sem.id}/questionnaire-responses`);
    assert.equal(unauthRes.status, 401);

    // Admin fetches questionnaire responses
    const adminResp = await fetch(`${ctx.baseUrl}/api/admin/seminars/${sem.id}/questionnaire-responses`, {
      headers: auth,
    });
    assert.equal(adminResp.status, 200);
    const data = await adminResp.json();
    assert.equal(data.total_responses, 2);
    assert.equal(data.avg_rating, 4.5);
    assert.equal(data.responses.length, 2);
    assert.ok(data.responses.some((r) => r.full_name === "Dina Wijaya" && r.rating === 5 && r.feedback === "Sesi tanya jawab seru!"));
    assert.ok(data.responses.some((r) => r.full_name === "Eko Saputra" && r.rating === 4 && r.feedback === "Durasi boleh ditambah 30 menit."));
  } finally {
    await ctx.close();
  }
});
