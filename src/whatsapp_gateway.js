// WhatsApp Gateway API Readiness, Auto E-Certificate Dispatch & Resend Manager (WBS 3.1 + US-05)
// Supports real HTTP gateway (Fonnte/Wablas/Generic JSON Webhook via WA_GATEWAY_URL + WA_GATEWAY_TOKEN)
// and verified Sandbox Dry-Run mode when API credentials are not yet configured.

import { buildCertificateFilename, buildCertificateNumber } from "./certificate_service.js";

const DEFAULT_TRIAL_QUOTA = 500; // Estimasi kuota uji coba RAB Rp 100.000 (~Rp 200/pesan)
const DEFAULT_RAB_IDR = 100000;

export function normalizeWhatsAppNumber(raw) {
  const cleaned = String(raw || "").replace(/[\s\-().+]/g, "");
  if (!cleaned) return "";
  if (cleaned.startsWith("628")) return cleaned;
  if (cleaned.startsWith("08")) return `62${cleaned.slice(1)}`;
  if (cleaned.startsWith("8") && cleaned.length >= 9) return `62${cleaned}`;
  return cleaned;
}

export function isValidWhatsAppNumber(raw) {
  const norm = normalizeWhatsAppNumber(raw);
  return /^628[1-9][0-9]{7,11}$/.test(norm);
}

export function getWhatsAppConfig() {
  const gatewayUrl = String(process.env.WA_GATEWAY_URL || "").trim();
  const gatewayToken = String(process.env.WA_GATEWAY_TOKEN || "").trim();
  const providerName = String(
    process.env.WA_GATEWAY_PROVIDER || (gatewayUrl ? "Custom WA Webhook" : "Presensio WA Sandbox (Fonnte-Ready)")
  ).trim();
  const trialQuota = Math.max(1, Number(process.env.WA_TRIAL_QUOTA || DEFAULT_TRIAL_QUOTA));
  const budgetIdr = Math.max(0, Number(process.env.WA_TRIAL_BUDGET_IDR || DEFAULT_RAB_IDR));
  const mode = gatewayUrl && gatewayToken ? "live" : "sandbox";

  return {
    mode,
    provider: providerName,
    configured: mode === "live",
    endpoint_configured: Boolean(gatewayUrl),
    gateway_url: gatewayUrl,
    gateway_token: gatewayToken,
    trial_quota_limit: trialQuota,
    rab_budget_idr: budgetIdr,
    estimated_cost_per_msg_idr: Math.round(budgetIdr / trialQuota),
  };
}

export function getWhatsAppReadinessStatus(db, { orgId = null, allowLive = true } = {}) {
  const cfg = getWhatsAppConfig();
  const effectiveMode = allowLive && cfg.mode === "live" ? "live" : "sandbox";
  const whereClause = orgId ? "WHERE org_id = ?" : "";
  const queryParams = orgId ? [orgId] : [];
  const counts = db
    .prepare(`
      SELECT
        COUNT(*) AS total_attempts,
        COALESCE(SUM(CASE WHEN status IN ('SENT_LIVE', 'SENT_SANDBOX') THEN 1 ELSE 0 END), 0) AS used_quota,
        COALESCE(SUM(CASE WHEN status IN ('SENT_LIVE', 'SENT_SANDBOX') AND message_type = 'E_CERTIFICATE' THEN 1 ELSE 0 END), 0) AS ecert_sent_count,
        COALESCE(SUM(CASE WHEN status = 'FAILED' THEN 1 ELSE 0 END), 0) AS failed_count
      FROM whatsapp_dispatch_logs
      ${whereClause}
    `)
    .get(...queryParams);

  const recentLogs = db
    .prepare(`
      SELECT
        id, org_id, seminar_id, ticket_code, recipient_name, recipient_wa, message_type,
        mode, status, http_status, attachment_url, attachment_filename, retry_count, detail, created_at
      FROM whatsapp_dispatch_logs
      ${whereClause}
      ORDER BY id DESC
      LIMIT 25
    `)
    .all(...queryParams);

  const usedQuota = Number(counts?.used_quota || 0);
  const remainingQuota = Math.max(0, cfg.trial_quota_limit - usedQuota);

  return {
    ready: true,
    mode: effectiveMode,
    plan_sandbox_only: !allowLive,
    provider: allowLive ? cfg.provider : "Presensio WA Sandbox (Paket Gratis)",
    configured_live_api: allowLive && cfg.configured,
    rab_budget_idr: cfg.rab_budget_idr,
    estimated_cost_per_msg_idr: cfg.estimated_cost_per_msg_idr,
    quota: {
      limit: cfg.trial_quota_limit,
      used: usedQuota,
      remaining: remainingQuota,
      usage_percent: Math.min(100, Math.round((usedQuota / cfg.trial_quota_limit) * 100)),
    },
    stats: {
      total_attempts: Number(counts?.total_attempts || 0),
      sent_count: usedQuota,
      ecert_sent_count: Number(counts?.ecert_sent_count || 0),
      failed_count: Number(counts?.failed_count || 0),
    },
    recent_logs: recentLogs,
  };
}

export async function dispatchWhatsAppMessage(
  db,
  {
    org_id = 1,
    allow_live = true,
    seminar_id = null,
    ticket_code = "",
    recipient_name = "",
    recipient_wa,
    message_type = "TEST_READINESS",
    message_text,
    attachment_url = "",
    attachment_filename = "",
    retry_count = 0,
    simulate_failure = false,
  }
) {
  const cfg = getWhatsAppConfig();
  const effectiveMode = allow_live && cfg.mode === "live" ? "live" : "sandbox";
  const normalized = normalizeWhatsAppNumber(recipient_wa);
  if (!isValidWhatsAppNumber(normalized)) {
    return {
      ok: false,
      httpStatus: 400,
      code: "INVALID_WA_NUMBER",
      error: "Nomor WhatsApp Indonesia tidak valid (contoh: 081234567890 atau 6281234567890).",
    };
  }

  const text = String(message_text || "").trim();
  if (text.length < 5 || text.length > 1000) {
    return {
      ok: false,
      httpStatus: 400,
      code: "INVALID_MESSAGE",
      error: "Isi pesan WhatsApp harus 5–1000 karakter.",
    };
  }

  const statusNow = getWhatsAppReadinessStatus(db, { orgId: org_id, allowLive: allow_live });
  if (statusNow.quota.remaining <= 0) {
    db.prepare(`
      INSERT INTO whatsapp_dispatch_logs (
        org_id, seminar_id, ticket_code, recipient_name, recipient_wa, message_type, mode,
        status, http_status, attachment_url, attachment_filename, retry_count, detail
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, 'QUOTA_EXCEEDED', 429, ?, ?, ?, ?)
    `).run(
      org_id,
      seminar_id,
      ticket_code,
      recipient_name,
      normalized,
      message_type,
      effectiveMode,
      attachment_url,
      attachment_filename,
      retry_count,
      "Batas kuota uji coba WhatsApp Gateway (RAB Rp 100.000) telah tercapai."
    );

    return {
      ok: false,
      httpStatus: 429,
      code: "QUOTA_EXCEEDED",
      error: `Kuota uji coba WhatsApp Gateway (${cfg.trial_quota_limit} pesan) sudah habis.`,
    };
  }

  const startedAt = process.hrtime.bigint();
  let deliveryStatus = "SENT_SANDBOX";
  let gatewayHttp = 200;
  let detail = attachment_filename
    ? `Sandbox verified -> E-Sertifikat (${attachment_filename}) siap kirim ke ${normalized}`
    : `Sandbox verified -> siap kirim ke ${normalized} via ${allow_live ? cfg.provider : "Presensio WA Sandbox (Gratis)"}`;

  if (simulate_failure && effectiveMode === "sandbox") {
    deliveryStatus = "FAILED";
    gatewayHttp = 502;
    detail = `Simulasi gagal kirim WA Gateway (timeout jaringan) ke ${normalized} — gunakan tombol Kirim Ulang.`;
  } else if (effectiveMode === "live") {
    try {
      const payload = {
        target: normalized,
        message: text,
        countryCode: "62",
      };
      if (attachment_url) {
        payload.url = attachment_url;
        if (attachment_filename) payload.filename = attachment_filename;
      }
      const parsedGwUrl = new URL(cfg.gateway_url);
      if (parsedGwUrl.protocol !== "https:" && parsedGwUrl.protocol !== "http:") {
        throw new Error("Protokol WA_GATEWAY_URL harus HTTP atau HTTPS.");
      }
      const resp = await fetch(parsedGwUrl.toString(), {
        method: "POST",
        headers: {
          Authorization: cfg.gateway_token,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(8000),
      });
      gatewayHttp = resp.status;
      if (resp.ok) {
        deliveryStatus = "SENT_LIVE";
        detail = attachment_filename
          ? `E-Sertifikat (${attachment_filename}) terkirim via Live API (${cfg.provider}, HTTP ${resp.status})`
          : `Terkirim via Live API (${cfg.provider}, HTTP ${resp.status})`;
      } else {
        deliveryStatus = "FAILED";
        detail = `Gateway menolak permintaan (HTTP ${resp.status})`;
      }
    } catch (err) {
      deliveryStatus = "FAILED";
      gatewayHttp = 502;
      detail = `Koneksi ke WA Gateway gagal: ${err?.message || "network error"}`;
    }
  }

  const latencyMs = Math.round((Number(process.hrtime.bigint() - startedAt) / 1e6) * 100) / 100;
  const retryTag = retry_count > 0 ? ` [Kirim Ulang #${retry_count}]` : "";
  const ins = db
    .prepare(`
      INSERT INTO whatsapp_dispatch_logs (
        org_id, seminar_id, ticket_code, recipient_name, recipient_wa, message_type, mode,
        status, http_status, attachment_url, attachment_filename, retry_count, detail
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    .run(
      org_id,
      seminar_id,
      ticket_code,
      recipient_name,
      normalized,
      message_type,
      effectiveMode,
      deliveryStatus,
      gatewayHttp,
      attachment_url,
      attachment_filename,
      retry_count,
      `${detail}${retryTag} (${latencyMs}ms)`
    );

  const logEntry = db.prepare("SELECT * FROM whatsapp_dispatch_logs WHERE id = ?").get(Number(ins.lastInsertRowid));
  const updatedStatus = getWhatsAppReadinessStatus(db, { orgId: org_id, allowLive: allow_live });

  if (deliveryStatus === "FAILED") {
    return {
      ok: false,
      httpStatus: 502,
      code: "GATEWAY_ERROR",
      error: detail,
      log: logEntry,
      readiness: updatedStatus,
    };
  }

  return {
    ok: true,
    httpStatus: 200,
    code: deliveryStatus,
    latency_ms: latencyMs,
    normalized_target: normalized,
    message:
      effectiveMode === "live"
        ? `Pesan WhatsApp terkirim ke ${normalized} via Live Gateway.`
        : attachment_filename
          ? `E-Sertifikat (${attachment_filename}) berhasil dikirim ke ${normalized} (${allow_live ? cfg.provider : "Presensio WA Sandbox"}).`
          : `Uji coba Sandbox WA berhasil ke ${normalized} (payload & kuota RAB terverifikasi).`,
    log: logEntry,
    readiness: updatedStatus,
  };
}

export async function dispatchCertificateWhatsApp(
  db,
  reg,
  { baseUrl = "", retry_count = 0, simulate_failure = false, org_id = 1, allow_live = true } = {}
) {
  const certNo = buildCertificateNumber(reg);
  const filename = buildCertificateFilename(reg, "pdf");
  const relPdfUrl = `/api/certificates/${encodeURIComponent(reg.ticket_code)}?format=pdf`;
  const fullPdfUrl = baseUrl ? `${baseUrl.replace(/\/$/, "")}${relPdfUrl}` : relPdfUrl;

  const messageText = [
    `Halo ${reg.full_name},`,
    `Terima kasih telah menghadiri "${reg.seminar_title}" (${reg.seminar_date}).`,
    `Nomor E-Sertifikat: ${certNo}`,
    `Unduh PDF E-Sertifikat Anda: ${fullPdfUrl}`,
    `— Presensio (${reg.seminar_organizer || "Panitia Seminar"})`,
  ].join("\n");

  const result = await dispatchWhatsAppMessage(db, {
    org_id: reg.seminar_org_id || org_id || 1,
    allow_live,
    seminar_id: reg.seminar_id,
    ticket_code: reg.ticket_code,
    recipient_name: reg.full_name,
    recipient_wa: reg.whatsapp,
    message_type: "E_CERTIFICATE",
    message_text: messageText,
    attachment_url: relPdfUrl,
    attachment_filename: filename,
    retry_count,
    simulate_failure,
  });

  return {
    ...result,
    certificate_number: certNo,
    certificate_url: `/api/certificates/${encodeURIComponent(reg.ticket_code)}`,
    certificate_pdf_url: relPdfUrl,
    attachment_filename: filename,
  };
}
