import crypto from "node:crypto";
import net from "node:net";
import tls from "node:tls";
import { normalizeWhatsappKey } from "./validators.js";

const OTP_TTL_MS = 5 * 60 * 1000;
const OTP_MAX_ATTEMPTS = 5;

export function getSmtpConfig() {
  const host = String(process.env.SMTP_HOST || "").trim();
  const port = Number(process.env.SMTP_PORT || 587);
  const user = String(process.env.SMTP_USER || "").trim();
  const pass = String(process.env.SMTP_PASS || "").trim();
  const from = String(process.env.SMTP_FROM || user || "no-reply@presensio.local").trim();
  const secure = String(process.env.SMTP_SECURE || "").toLowerCase() === "true" || port === 465;
  return {
    configured: Boolean(host && user && pass),
    host,
    port,
    user,
    pass,
    from,
    secure,
  };
}

export function sanitizeSmtpHeaderValue(val) {
  return String(val || "").replace(/[\r\n\0]+/g, " ").trim();
}

export function sanitizeSmtpAddress(addr) {
  const clean = String(addr || "").trim();
  if (/[\r\n\0<>]/.test(clean) || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(clean)) {
    throw new Error("INVALID_SMTP_ADDRESS");
  }
  return clean;
}

export function sendSmtpEmailRaw({ host, port, user, pass, from, secure, to, subject, text }) {
  const safeFrom = sanitizeSmtpAddress(from);
  const safeTo = sanitizeSmtpAddress(to);
  const safeSubject = sanitizeSmtpHeaderValue(subject).slice(0, 200);
  // Dot-stuff SMTP body lines starting with "." per RFC 5321 § 4.5.2
  const safeBody = String(text || "").replace(/\r?\n/g, "\r\n").replace(/(^|\r\n)\./g, "$1..");

  return new Promise((resolve, reject) => {
    const socket = secure
      ? tls.connect({ host, port, servername: host, timeout: 6000 })
      : net.connect({ host, port, timeout: 6000 });

    let buffer = "";
    const queue = [
      { expect: 220, send: `EHLO presensio.local\r\n` },
      { expect: 250, send: `AUTH LOGIN\r\n` },
      { expect: 334, send: `${Buffer.from(user).toString("base64")}\r\n` },
      { expect: 334, send: `${Buffer.from(pass).toString("base64")}\r\n` },
      { expect: 235, send: `MAIL FROM:<${safeFrom}>\r\n` },
      { expect: 250, send: `RCPT TO:<${safeTo}>\r\n` },
      { expect: 250, send: `DATA\r\n` },
      {
        expect: 354,
        send:
          `From: Presensio <${safeFrom}>\r\n` +
          `To: <${safeTo}>\r\n` +
          `Subject: ${safeSubject}\r\n` +
          `MIME-Version: 1.0\r\n` +
          `Content-Type: text/plain; charset=UTF-8\r\n\r\n` +
          `${safeBody}\r\n.\r\n`,
      },
      { expect: 250, send: `QUIT\r\n` },
    ];
    let step = 0;

    const fail = (err) => {
      try {
        socket.destroy();
      } catch {
        // ignore
      }
      reject(err);
    };

    socket.on("timeout", () => fail(new Error("SMTP_TIMEOUT")));
    socket.on("error", fail);
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || "";
      for (const line of lines) {
        if (!line || /^\d{3}-/.test(line)) continue;
        const code = Number(line.slice(0, 3));
        const current = queue[step];
        if (!current) continue;
        if (code !== current.expect) {
          return fail(new Error(`SMTP_ERR_${code}: ${line}`));
        }
        socket.write(current.send);
        step += 1;
        if (step >= queue.length) {
          socket.end();
          return resolve({ ok: true });
        }
      }
    });
  });
}

export function generateOtpCode() {
  return String(crypto.randomInt(100000, 1000000));
}

export function generateInviteToken() {
  return `INV-${crypto.randomBytes(12).toString("hex").toUpperCase()}`;
}

export async function createOtpChallenge(db, payload, nowMs = Date.now(), { demoMode = false, allowLiveSmtp = true } = {}) {
  const seminarId = Number(payload.seminar_id);
  const purpose = payload.purpose === "INVITE_ACCESS" ? "INVITE_ACCESS" : "REGISTER_OPEN";
  const email = String(payload.email || "").trim().toLowerCase();
  const whatsapp = String(payload.whatsapp || "").trim();
  const whatsappNorm = normalizeWhatsappKey(whatsapp);
  const recipientName = String(payload.recipient_name || "").trim();
  const ticketCode = String(payload.ticket_code || "").trim().toUpperCase();
  const requestedChannel = String(payload.channel || "EMAIL").trim().toUpperCase();
  const seminarTitle = String(payload.seminar_title || "Seminar Presensio").trim();

  const otpCode = generateOtpCode();
  const expiresAt = new Date(nowMs + OTP_TTL_MS).toISOString();
  const smtp = getSmtpConfig();

  let deliveryMode = demoMode ? "simulation" : "protected";
  let deliveryStatus = demoMode ? "SENT_SIMULATION" : "PENDING_SMTP_CONFIG";
  let deliveryDetail = demoMode
    ? "Mode Simulasi Demo Aktif — Kode OTP 6 digit diterbitkan (berlaku 5 menit)."
    : "Kode OTP 6 digit diterbitkan secara aman (mode produksi; kode dirahasiakan dari dashboard admin).";
  let channel = requestedChannel === "WHATSAPP" ? "WHATSAPP_SIMULATION" : "EMAIL_SIMULATION";

  if (requestedChannel === "EMAIL" && email && smtp.configured && allowLiveSmtp) {
    channel = "SMTP_EMAIL";
    try {
      await sendSmtpEmailRaw({
        ...smtp,
        to: email,
        subject: `[Presensio] Kode OTP Verifikasi — ${seminarTitle}`,
        text:
          `Halo ${recipientName || "Peserta"},\n\n` +
          `Kode OTP verifikasi Presensio Anda untuk acara "${seminarTitle}" adalah:\n\n` +
          `    ${otpCode}\n\n` +
          `Kode berlaku selama 5 menit. Jangan bagikan kode ini kepada siapa pun.\n`,
      });
      deliveryMode = "smtp_live";
      deliveryStatus = "SENT_SMTP";
      deliveryDetail = `OTP terkirim ke email ${email} melalui SMTP (${smtp.host}).`;
    } catch (err) {
      deliveryMode = demoMode ? "simulation" : "smtp_failed";
      deliveryStatus = demoMode ? "FALLBACK_SIMULATION" : "SMTP_FAILED";
      deliveryDetail = demoMode
        ? `SMTP gagal (${err?.message || "error"}), dialihkan ke Mode Simulasi Demo.`
        : `Pengiriman SMTP gagal (${err?.message || "error"}).`;
    }
  } else if (requestedChannel === "WHATSAPP" && whatsappNorm) {
    deliveryDetail = demoMode
      ? `OTP WhatsApp (${whatsappNorm}) diterbitkan pada Mode Simulasi Demo (berlaku 5 menit).`
      : `OTP WhatsApp (${whatsappNorm}) diterbitkan (mode produksi; kode dirahasiakan).`;
  }

  const info = db
    .prepare(`
      INSERT INTO otp_challenges (
        seminar_id, purpose, channel, recipient_email, recipient_wa, recipient_name,
        ticket_code, otp_code, delivery_mode, delivery_status, delivery_detail, expires_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    .run(
      seminarId,
      purpose,
      channel,
      email,
      whatsappNorm || whatsapp,
      recipientName,
      ticketCode,
      otpCode,
      deliveryMode,
      deliveryStatus,
      deliveryDetail,
      expiresAt
    );

  const row = db.prepare("SELECT * FROM otp_challenges WHERE id = ?").get(Number(info.lastInsertRowid));
  return {
    challenge: row,
    smtpConfigured: smtp.configured,
  };
}

export function verifyOtpChallenge(db, payload, nowMs = Date.now()) {
  const seminarId = Number(payload.seminar_id);
  const purpose = payload.purpose === "INVITE_ACCESS" ? "INVITE_ACCESS" : "REGISTER_OPEN";
  const email = String(payload.email || "").trim().toLowerCase();
  const whatsappNorm = normalizeWhatsappKey(payload.whatsapp || "");
  const codeInput = String(payload.otp_code || "").trim();

  if (!/^\d{6}$/.test(codeInput)) {
    return { valid: false, status: 400, code: "OTP_FORMAT_INVALID", error: "Kode OTP harus terdiri dari 6 digit angka." };
  }

  const challenge = db
    .prepare(`
      SELECT * FROM otp_challenges
      WHERE seminar_id = ?
        AND purpose = ?
        AND consumed_at IS NULL
        AND (
          (? != '' AND LOWER(recipient_email) = LOWER(?))
          OR (? != '' AND recipient_wa = ?)
        )
      ORDER BY id DESC
      LIMIT 1
    `)
    .get(seminarId, purpose, email, email, whatsappNorm, whatsappNorm);

  if (!challenge) {
    return {
      valid: false,
      status: 404,
      code: "OTP_NOT_FOUND",
      error: "Kode OTP belum diminta atau sudah digunakan. Klik Kirim OTP terlebih dahulu.",
    };
  }

  if (nowMs > Date.parse(challenge.expires_at)) {
    return {
      valid: false,
      status: 410,
      code: "OTP_EXPIRED",
      error: "Kode OTP sudah kedaluwarsa (> 5 menit). Silakan minta kode OTP baru.",
    };
  }

  if (challenge.attempts >= OTP_MAX_ATTEMPTS) {
    return {
      valid: false,
      status: 429,
      code: "OTP_LOCKED",
      error: "Terlalu banyak percobaan OTP salah. Silakan minta kode OTP baru.",
    };
  }

  if (challenge.otp_code !== codeInput) {
    db.prepare("UPDATE otp_challenges SET attempts = attempts + 1 WHERE id = ?").run(challenge.id);
    const remaining = Math.max(0, OTP_MAX_ATTEMPTS - (challenge.attempts + 1));
    return {
      valid: false,
      status: 400,
      code: "OTP_MISMATCH",
      error: `Kode OTP tidak cocok. Sisa percobaan: ${remaining}x.`,
    };
  }

  const verificationToken = `OTPV-${crypto.randomBytes(16).toString("hex").toUpperCase()}`;
  const nowIso = new Date(nowMs).toISOString();
  db.prepare(`
    UPDATE otp_challenges
    SET verified_at = ?, verification_token = ?
    WHERE id = ?
  `).run(nowIso, verificationToken, challenge.id);

  return {
    valid: true,
    status: 200,
    verification_token: verificationToken,
    verified_at: nowIso,
    challenge: db.prepare("SELECT * FROM otp_challenges WHERE id = ?").get(challenge.id),
  };
}

export function consumeVerifiedOtpToken(db, { seminarId, email, whatsapp, verificationToken }, nowMs = Date.now()) {
  const tok = String(verificationToken || "").trim();
  if (!tok) return null;

  const waNorm = normalizeWhatsappKey(whatsapp || "");
  const row = db
    .prepare(`
      SELECT * FROM otp_challenges
      WHERE seminar_id = ?
        AND purpose = 'REGISTER_OPEN'
        AND verification_token = ?
        AND verified_at IS NOT NULL
        AND consumed_at IS NULL
    `)
    .get(Number(seminarId), tok);

  if (!row) return null;
  if (nowMs > Date.parse(row.expires_at) + 10 * 60 * 1000) return null;

  const emailMatch = row.recipient_email && email && row.recipient_email.toLowerCase() === String(email).toLowerCase();
  const waMatch = row.recipient_wa && waNorm && row.recipient_wa === waNorm;
  if (!emailMatch && !waMatch) return null;

  const nowIso = new Date(nowMs).toISOString();
  db.prepare("UPDATE otp_challenges SET consumed_at = ? WHERE id = ?").run(nowIso, row.id);
  return { ...row, consumed_at: nowIso };
}

export function getAdminOtpLogs(db, seminarId = null, { demoMode = false, orgId = null } = {}) {
  const smtp = getSmtpConfig();
  const otpConds = [];
  const otpParams = [];
  if (orgId) {
    otpConds.push("s.org_id = ?");
    otpParams.push(Number(orgId));
  }
  if (seminarId) {
    otpConds.push("o.seminar_id = ?");
    otpParams.push(Number(seminarId));
  }
  const where = otpConds.length ? `WHERE ${otpConds.join(" AND ")}` : "";

  const rawOtpRows = db
    .prepare(`
      SELECT o.id, o.seminar_id, s.title AS seminar_title, s.code AS seminar_code,
             o.purpose, o.channel, o.recipient_email, o.recipient_wa, o.recipient_name,
             o.ticket_code, o.otp_code, o.delivery_mode, o.delivery_status, o.delivery_detail,
             o.expires_at, o.verified_at, o.consumed_at, o.created_at
      FROM otp_challenges o
      JOIN seminars s ON s.id = o.seminar_id
      ${where}
      ORDER BY o.id DESC
      LIMIT 25
    `)
    .all(...otpParams);

  const otpRows = rawOtpRows.map((row) => ({
    ...row,
    otp_code: demoMode ? row.otp_code : null,
    otp_code_masked: "••••••",
    delivery_detail: demoMode ? row.delivery_detail : String(row.delivery_detail || "").replace(/\b\d{6}\b/g, "••••••"),
  }));

  const invConds = ["r.invite_token IS NOT NULL", "r.invite_token != ''"];
  const invParams = [];
  if (orgId) {
    invConds.push("s.org_id = ?");
    invParams.push(Number(orgId));
  }
  if (seminarId) {
    invConds.push("r.seminar_id = ?");
    invParams.push(Number(seminarId));
  }
  const rawInviteLinks = db
    .prepare(`
      SELECT r.id, r.seminar_id, s.title AS seminar_title, s.code AS seminar_code,
             r.ticket_code, r.full_name, r.email, r.whatsapp,
             r.invite_token, r.invite_token_used_at, r.contact_verified_at, r.created_at
      FROM registrations r
      JOIN seminars s ON s.id = r.seminar_id
      WHERE ${invConds.join(" AND ")}
      ORDER BY r.id DESC
      LIMIT 25
    `)
    .all(...invParams);

  const inviteLinks = rawInviteLinks.map((item) => ({
    ...item,
    invite_token: demoMode ? item.invite_token : null,
    invite_token_masked: "INV-••••••••",
  }));

  return {
    demo_mode: Boolean(demoMode),
    otp_codes_visible: Boolean(demoMode),
    smtp_configured: smtp.configured,
    smtp_host: smtp.configured ? smtp.host : null,
    mode: demoMode ? (smtp.configured ? "smtp_live_demo" : "simulation_demo") : smtp.configured ? "smtp_live" : "production_protected",
    otp_logs: otpRows,
    invite_links: inviteLinks,
  };
}
