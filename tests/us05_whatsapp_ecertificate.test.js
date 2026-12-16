import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../src/server.js";

function tempDbPath(prefix) {
  return path.join(os.tmpdir(), `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2)}.db`);
}

async function startTestServer() {
  const dbPath = tempDbPath("presensio_us05");
  const { server, db } = createApp({ dbPath, port: 0, host: "127.0.0.1" });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    baseUrl,
    db,
    async close() {
      await new Promise((resolve) => server.close(resolve));
      try { db.close(); } catch {}
      for (const f of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
        try { fs.unlinkSync(f); } catch {}
      }
    },
  };
}

async function loginAdmin(baseUrl) {
  const res = await fetch(`${baseUrl}/api/admin/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      username: process.env.PRESENSIO_ADMIN_USER || "admin",
      password: process.env.PRESENSIO_ADMIN_PASS || "presensio2026",
    }),
  });
  assert.equal(res.status, 200);
  const setCookie = res.headers.get("set-cookie") || "";
  return setCookie.split(";")[0];
}

test("[US-05 AC1] Sertifikat ditolak sebelum check-in (403) dan otomatis tercetak rapi (SVG & PDF) setelah HADIR", async () => {
  const ctx = await startTestServer();
  try {
    const adminCookie = await loginAdmin(ctx.baseUrl);
    // Set seminar 1 to IMMEDIATE certificate release mode for US-05 immediate issuance test
    const sem1 = (await (await fetch(`${ctx.baseUrl}/api/seminars/1`)).json()).seminar;
    const updModeRes = await fetch(`${ctx.baseUrl}/api/admin/seminars/1`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: adminCookie },
      body: JSON.stringify({ ...sem1, certificate_release_mode: "IMMEDIATE" }),
    });
    assert.equal(updModeRes.status, 200);

    // 1. Register participant
    const regRes = await fetch(`${ctx.baseUrl}/api/registrations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        seminar_id: 1,
        full_name: "Wan Nur Habibi",
        identity_type: "NIM",
        nim_instansi: "6304240078",
        organization: "Politeknik Negeri Bengkalis",
        email: "habibi.us05@polbeng.ac.id",
        whatsapp: "081234567890",
      }),
    });
    assert.equal(regRes.status, 201);
    const { registration } = await regRes.json();

    // 2. Before check-in -> certificate must be blocked (403 CERT_NOT_READY)
    const preCert = await fetch(`${ctx.baseUrl}/api/certificates/${registration.ticket_code}`);
    assert.equal(preCert.status, 403);
    const preJson = await preCert.json();
    assert.equal(preJson.code, "CERT_NOT_READY");

    // 3. Check-in via live dynamic 10s QR + valid GPS
    const qrRes = await fetch(`${ctx.baseUrl}/api/admin/seminars/1/live-qr`, {
      headers: { Cookie: adminCookie },
    });
    const { dynamic_token } = await qrRes.json();

    const scanRes = await fetch(`${ctx.baseUrl}/api/attendance/scan`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ticket_code: registration.ticket_code,
        qr_token: dynamic_token,
        latitude: 1.45471,
        longitude: 102.15081,
        device_id: "DEV-US05-001",
      }),
    });
    assert.equal(scanRes.status, 200);
    const scanPayload = await scanRes.json();
    assert.ok(scanPayload.certificate_url.includes(registration.ticket_code));
    assert.ok(scanPayload.certificate_pdf_url.includes("format=pdf"));

    // 4. Dynamic SVG certificate contains participant name & seminar title
    const svgRes = await fetch(`${ctx.baseUrl}${scanPayload.certificate_url}`);
    assert.equal(svgRes.status, 200);
    assert.match(svgRes.headers.get("content-type") || "", /image\/svg\+xml/i);
    const svgText = await svgRes.text();
    assert.ok(svgText.includes("Wan Nur Habibi"));
    assert.ok(svgText.includes("Seminar Nasional Rekayasa"));
    assert.ok(svgText.includes(`CERT-${registration.ticket_code}`));

    // 5. Downloadable PDF binary starts with %PDF-1.4 and includes participant name & seminar title
    const pdfRes = await fetch(`${ctx.baseUrl}${scanPayload.certificate_pdf_url}`);
    assert.equal(pdfRes.status, 200);
    assert.match(pdfRes.headers.get("content-type") || "", /application\/pdf/i);
    assert.match(pdfRes.headers.get("content-disposition") || "", /E-Sertifikat_.*\.pdf/i);
    const pdfText = Buffer.from(await pdfRes.arrayBuffer()).toString("latin1");
    assert.ok(pdfText.startsWith("%PDF-1.4"));
    assert.ok(pdfText.includes("Wan Nur Habibi"));
    assert.ok(pdfText.includes("Seminar Nasional Rekayasa"));
  } finally {
    await ctx.close();
  }
});

test("[US-05 AC2] Auto-trigger pengiriman E-Sertifikat via WhatsApp API pasca check-in (peserta & panitia)", async () => {
  const ctx = await startTestServer();
  try {
    const adminCookie = await loginAdmin(ctx.baseUrl);
    // Set seminar 1 to IMMEDIATE certificate release mode for US-05 auto-trigger on check-in test
    const sem1 = (await (await fetch(`${ctx.baseUrl}/api/seminars/1`)).json()).seminar;
    const updModeRes = await fetch(`${ctx.baseUrl}/api/admin/seminars/1`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: adminCookie },
      body: JSON.stringify({ ...sem1, certificate_release_mode: "IMMEDIATE" }),
    });
    assert.equal(updModeRes.status, 200);

    // Register 2 participants
    const r1 = await (await fetch(`${ctx.baseUrl}/api/registrations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        seminar_id: 1,
        full_name: "M. Putra",
        identity_type: "NIM",
        nim_instansi: "6304240067",
        email: "putra.us05@polbeng.ac.id",
        whatsapp: "081277778888",
      }),
    })).json();

    // Check-in via Panitia Scanner API (/api/admin/checkin) -> must auto-trigger WhatsApp E-Certificate!
    const chkRes = await fetch(`${ctx.baseUrl}/api/admin/checkin`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: adminCookie },
      body: JSON.stringify({ ticket_code: r1.registration.ticket_code, seminar_id: 1 }),
    });
    assert.equal(chkRes.status, 200);
    const chkPayload = await chkRes.json();
    assert.ok(chkPayload.certificate_dispatch);
    assert.equal(chkPayload.certificate_dispatch.message_type, "E_CERTIFICATE");
    assert.equal(chkPayload.certificate_dispatch.status, "SENT_SANDBOX");
    assert.equal(chkPayload.certificate_dispatch.recipient_name, "M. Putra");
    assert.match(chkPayload.certificate_dispatch.attachment_filename, /\.pdf$/i);

    // Verify WhatsApp status endpoint reflects ecert_sent_count >= 1
    const stRes = await fetch(`${ctx.baseUrl}/api/admin/whatsapp/status`, {
      headers: { Cookie: adminCookie },
    });
    const stJson = await stRes.json();
    assert.equal(stJson.stats.ecert_sent_count, 1);
    assert.equal(stJson.recent_logs[0].ticket_code, r1.registration.ticket_code);
  } finally {
    await ctx.close();
  }
});

test("[US-05 AC3] Log status terkirim/gagal dan fitur Kirim Ulang (Resend) di dashboard panitia", async () => {
  const ctx = await startTestServer();
  try {
    const adminCookie = await loginAdmin(ctx.baseUrl);

    const r1 = await (await fetch(`${ctx.baseUrl}/api/registrations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        seminar_id: 1,
        full_name: "Muhammad Rezkiawan",
        identity_type: "NIM",
        nim_instansi: "6304240069",
        email: "rezkiawan.us05@polbeng.ac.id",
        whatsapp: "081299990000",
      }),
    })).json();

    // Check-in first
    await fetch(`${ctx.baseUrl}/api/admin/checkin`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: adminCookie },
      body: JSON.stringify({ ticket_code: r1.registration.ticket_code, seminar_id: 1 }),
    });

    // Simulate a failed delivery so dashboard records FAILED status
    const failRes = await fetch(`${ctx.baseUrl}/api/admin/whatsapp/send-certificate`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: adminCookie },
      body: JSON.stringify({ ticket_code: r1.registration.ticket_code, simulate_failure: true }),
    });
    assert.equal(failRes.status, 502);
    const failPayload = await failRes.json();
    assert.equal(failPayload.log.status, "FAILED");
    assert.equal(failPayload.readiness.stats.failed_count, 1);

    // Click "Kirim Ulang" via POST /api/admin/whatsapp/resend using failed log_id
    const resendRes = await fetch(`${ctx.baseUrl}/api/admin/whatsapp/resend`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: adminCookie },
      body: JSON.stringify({ log_id: failPayload.log.id }),
    });
    assert.equal(resendRes.status, 200);
    const resendPayload = await resendRes.json();
    assert.equal(resendPayload.log.status, "SENT_SANDBOX");
    assert.ok(resendPayload.log.retry_count >= 1);
    assert.match(resendPayload.log.detail, /Kirim Ulang/);

    // Verify participants API exposes latest WA e-certificate status & preview URL
    const partRes = await fetch(`${ctx.baseUrl}/api/admin/seminars/1/participants`, {
      headers: { Cookie: adminCookie },
    });
    const partJson = await partRes.json();
    const target = partJson.participants.find((p) => p.ticket_code === r1.registration.ticket_code);
    assert.equal(target.wa_cert_status, "SENT_SANDBOX");
    assert.ok(target.certificate_url);
    assert.ok(target.certificate_pdf_url);
  } finally {
    await ctx.close();
  }
});
