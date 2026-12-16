import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import QRCode from "qrcode";
import { allocateUniqueSeminarSlug, createDatabase } from "./db.js";
import {
  DEFAULT_QUESTIONNAIRE_PROMPT,
  normalizeWhatsappKey,
  validateExpenseInput,
  validateOrgRegistrationInput,
  validateOrgSettingsInput,
  validateRegistrationInput,
  validateSelfieImageDataUrl,
  validateSeminarInput,
  validateTeamMemberInput,
} from "./validators.js";
import { PLANS, getPlanConfig, getPublicPlansCatalog, isPremiumPlan } from "./plans.js";
import { hashAdminPassword, safeEqual, verifyAdminPassword } from "./password.js";
import { runSmartOcr } from "./ocr_service.js";
import { dispatchCertificateWhatsApp, dispatchWhatsAppMessage, getWhatsAppReadinessStatus } from "./whatsapp_gateway.js";
import { buildCertificateFilename, buildCertificateNumber, renderCertificatePdf, renderCertificateSvg } from "./certificate_service.js";
import {
  consumeVerifiedOtpToken,
  createOtpChallenge,
  generateInviteToken,
  getAdminOtpLogs,
  getSmtpConfig,
  sendSmtpEmailRaw,
  verifyOtpChallenge,
} from "./otp_service.js";
import {
  buildImportTemplateCsv,
  buildImportTemplateExcelXml,
  parseInviteParticipantsFile,
} from "./import_service.js";
import {
  generateDynamicSessionToken,
  generateQrSecret,
  generateTicketHash,
  haversineDistanceMeters,
  verifyDynamicSessionToken,
} from "./qr_security.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, "..", "public");
const DEFAULT_DB_PATH = path.resolve(__dirname, "..", "data", "presensio_edlink.db");

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
};

const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_ADMIN_SESSIONS = 100;
const LOGIN_RATE_WINDOW_MS = 5 * 60 * 1000;
const LOGIN_MAX_FAILS = 5;
const DEFAULT_ADMIN_PASS = "presensio2026";

const BASE_SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "same-origin",
  "Permissions-Policy": "camera=(self), geolocation=(self), microphone=()",
  "Cross-Origin-Resource-Policy": "same-origin",
};

const HTML_SECURITY_HEADERS = {
  ...BASE_SECURITY_HEADERS,
  "X-Frame-Options": "DENY",
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://api.fontshare.com https://fonts.googleapis.com; font-src 'self' https://cdn.fontshare.com https://api.fontshare.com https://fonts.gstatic.com; img-src 'self' data: blob:; connect-src 'self'; media-src 'self' blob:; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
};

const SVG_SANDBOX_HEADERS = {
  ...BASE_SECURITY_HEADERS,
  "Content-Security-Policy": "default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox",
};

export { hashAdminPassword, verifyAdminPassword };

function slugifyOrgName(name) {
  const base = String(name || "org")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return base || "org";
}

function hashSessionToken(token) {
  return crypto.createHash("sha256").update(String(token || "")).digest("hex");
}

function createWindowRateLimiter({ windowMs, max, maxKeys = 2000, nowFn }) {
  const buckets = new Map();
  return {
    consume(key) {
      const now = nowFn();
      if (buckets.size >= maxKeys) {
        for (const [k, v] of buckets.entries()) {
          if (now - v.firstAt > windowMs) buckets.delete(k);
        }
        if (buckets.size >= maxKeys) {
          const oldest = buckets.keys().next().value;
          if (oldest !== undefined) buckets.delete(oldest);
        }
      }
      const rec = buckets.get(key);
      if (!rec || now - rec.firstAt > windowMs) {
        buckets.set(key, { count: 1, firstAt: now });
        return { blocked: false, remaining: Math.max(0, max - 1), retrySec: 0 };
      }
      if (rec.count >= max) {
        const retrySec = Math.max(1, Math.ceil((windowMs - (now - rec.firstAt)) / 1000));
        return { blocked: true, remaining: 0, retrySec };
      }
      rec.count += 1;
      return { blocked: false, remaining: Math.max(0, max - rec.count), retrySec: 0 };
    },
  };
}

function isRequestHttps(req, trustProxy = false) {
  if (req.socket?.encrypted) return true;
  if (trustProxy && String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase() === "https") {
    return true;
  }
  return false;
}

function withTransportSecurity(req, headers, trustProxy = false) {
  if (!isRequestHttps(req, trustProxy)) return headers;
  return {
    ...headers,
    "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
  };
}

function validateSameOriginMutation(req) {
  const fetchSite = String(req.headers["sec-fetch-site"] || "").trim().toLowerCase();
  if (fetchSite === "cross-site" || fetchSite === "same-site") {
    return false;
  }
  const reqHost = String(req.headers.host || "").trim().toLowerCase();
  const originHeader = String(req.headers.origin || "").trim();
  if (originHeader) {
    if (originHeader === "null") return false;
    try {
      const parsedOrigin = new URL(originHeader);
      if (reqHost && parsedOrigin.host.toLowerCase() !== reqHost) {
        return false;
      }
    } catch {
      return false;
    }
  } else {
    const refererHeader = String(req.headers.referer || "").trim();
    if (refererHeader) {
      try {
        const parsedRef = new URL(refererHeader);
        if (reqHost && parsedRef.host.toLowerCase() !== reqHost) {
          return false;
        }
      } catch {
        return false;
      }
    }
  }
  return true;
}

function sendJson(res, statusCode, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    ...BASE_SECURITY_HEADERS,
    ...extraHeaders,
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("PAYLOAD_TOO_LARGE"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8").trim();
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error("INVALID_JSON"));
      }
    });
    req.on("error", reject);
  });
}

function parseCookies(req) {
  const out = {};
  const header = req.headers.cookie || "";
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx > 0) {
      out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return out;
}

function generateTicketCode(seminarCode) {
  const prefix = String(seminarCode || "PRS").split("-")[0].slice(0, 5).toUpperCase();
  const token = crypto.randomBytes(2).toString("hex").toUpperCase();
  return `PRS-${prefix}-${token}`;
}

function generateSessionCode(category = "SEM") {
  const letters = String(category || "SEM").replace(/[^A-Za-z]/g, "").slice(0, 3).toUpperCase() || "SEM";
  const num = crypto.randomInt(1000, 9999);
  return `${letters}26-${num}`;
}

function csvCell(val) {
  let str = String(val ?? "");
  // Prevent Excel/Sheets CSV Formula Injection (BUG-04 fix)
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  return `"${str.replaceAll('"', '""')}"`;
}

function escapeXml(val) {
  let str = String(val ?? "");
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  return str
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function queryFilteredParticipants(db, seminarId, rawQ = "", rawStatus = "ALL", orderDir = "DESC") {
  const q = String(rawQ || "").trim().toLowerCase();
  const statusNorm = String(rawStatus || "ALL").trim().toUpperCase();
  const dir = orderDir === "ASC" ? "ASC" : "DESC";

  const where = ["r.seminar_id = ?"];
  const params = [seminarId];

  if (statusNorm === "HADIR") {
    where.push("r.ticket_status = 'HADIR'");
  } else if (statusNorm === "BELUM_HADIR" || statusNorm === "TERDAFTAR") {
    where.push("r.ticket_status = 'TERDAFTAR'");
  } else if (statusNorm === "BATAL") {
    where.push("r.ticket_status = 'BATAL'");
  }

  if (q) {
    const like = `%${q}%`;
    where.push(
      "(LOWER(r.full_name) LIKE ? OR LOWER(r.nim_instansi) LIKE ? OR LOWER(r.organization) LIKE ? OR LOWER(r.email) LIKE ? OR LOWER(r.ticket_code) LIKE ? OR LOWER(r.identity_type) LIKE ?)"
    );
    params.push(like, like, like, like, like, like);
  }

  return db
    .prepare(`
      SELECT r.id, r.ticket_code, r.ticket_hash, r.full_name, r.identity_type, r.nim_instansi, r.organization,
             r.bio_networking, r.networking_opt_in, r.email, r.whatsapp, r.whatsapp_norm,
             r.contact_verified_at, r.registration_source, r.invite_token, r.invite_token_used_at,
             r.selfie_image, r.pdp_consent_at, r.selfie_consent_at, r.anonymized_at, r.ticket_status,
             r.attended_at, r.scan_lat, r.scan_lng, r.scan_distance_m, r.device_id, r.created_at,
             qr.submitted_at AS questionnaire_submitted_at, qr.rating AS questionnaire_rating
      FROM registrations r
      LEFT JOIN questionnaire_responses qr ON qr.registration_id = r.id
      WHERE ${where.join(" AND ")}
      ORDER BY r.id ${dir}
    `)
    .all(...params);
}

function buildExcelSpreadsheetXml(seminar, participants, filterMeta = {}) {
  const rate = seminar.registered_count > 0 ? Math.round((seminar.attended_count / seminar.registered_count) * 100) : 0;
  const notAttended = Math.max(0, seminar.registered_count - seminar.attended_count);
  const headers = [
    "No",
    "Kode Tiket",
    "Nama Lengkap",
    "Jenis Identitas",
    "Nomor Identitas (NIM/NIP/NIK)",
    "Instansi / Asal",
    "Email",
    "WhatsApp",
    "Status Kehadiran",
    "Jarak GPS (m)",
    "Waktu Check-In",
    "Waktu Daftar",
  ];

  const headerCells = headers
    .map((h) => `<Cell ss:StyleID="Header"><Data ss:Type="String">${escapeXml(h)}</Data></Cell>`)
    .join("");

  const dataRows = participants
    .map((p, idx) => {
      const statusLabel = p.ticket_status === "HADIR" ? "HADIR" : p.ticket_status === "TERDAFTAR" ? "BELUM HADIR" : p.ticket_status;
      const statusStyle = p.ticket_status === "HADIR" ? "StatusHadir" : "StatusBelum";
      const vals = [
        { t: "Number", v: String(idx + 1), s: "Cell" },
        { t: "String", v: p.ticket_code, s: "Cell" },
        { t: "String", v: p.full_name, s: "Cell" },
        { t: "String", v: p.identity_type || "NIM", s: "Cell" },
        { t: "String", v: p.nim_instansi, s: "Cell" },
        { t: "String", v: p.organization || "-", s: "Cell" },
        { t: "String", v: p.email, s: "Cell" },
        { t: "String", v: p.whatsapp, s: "Cell" },
        { t: "String", v: statusLabel, s: statusStyle },
        { t: "String", v: p.scan_distance_m !== null && p.scan_distance_m !== undefined ? `${Math.round(p.scan_distance_m)}m` : "-", s: "Cell" },
        { t: "String", v: p.attended_at || "-", s: "Cell" },
        { t: "String", v: p.created_at || "-", s: "Cell" },
      ];
      return `<Row>${vals.map((c) => `<Cell ss:StyleID="${c.s}"><Data ss:Type="${c.t}">${escapeXml(c.v)}</Data></Cell>`).join("")}</Row>`;
    })
    .join("\n      ");

  const filterNote =
    filterMeta.q || (filterMeta.status && filterMeta.status !== "ALL")
      ? `Filter aktif: Status=${filterMeta.status || "ALL"}${filterMeta.q ? `, Pencarian="${filterMeta.q}"` : ""}`
      : "Seluruh peserta terdaftar";

  return `<?xml version="1.0" encoding="UTF-8"?>
<?mso-application progid="Excel.Sheet"?>
<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet"
  xmlns:o="urn:schemas-microsoft-com:office:office"
  xmlns:x="urn:schemas-microsoft-com:office:excel"
  xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">
  <Styles>
    <Style ss:ID="Title"><Font ss:FontName="Calibri" ss:Size="14" ss:Bold="1" ss:Color="#1E3A8A"/></Style>
    <Style ss:ID="Meta"><Font ss:FontName="Calibri" ss:Size="10" ss:Color="#475569"/></Style>
    <Style ss:ID="Header"><Font ss:FontName="Calibri" ss:Size="11" ss:Bold="1" ss:Color="#FFFFFF"/><Interior ss:Color="#1E3A8A" ss:Pattern="Solid"/></Style>
    <Style ss:ID="Cell"><Font ss:FontName="Calibri" ss:Size="10"/></Style>
    <Style ss:ID="StatusHadir"><Font ss:FontName="Calibri" ss:Size="10" ss:Bold="1" ss:Color="#065F46"/><Interior ss:Color="#D1FAE5" ss:Pattern="Solid"/></Style>
    <Style ss:ID="StatusBelum"><Font ss:FontName="Calibri" ss:Size="10" ss:Bold="1" ss:Color="#92400E"/><Interior ss:Color="#FEF3C7" ss:Pattern="Solid"/></Style>
  </Styles>
  <Worksheet ss:Name="Daftar Hadir">
    <Table>
      <Row><Cell ss:StyleID="Title"><Data ss:Type="String">DAFTAR HADIR PESERTA — ${escapeXml(seminar.title)}</Data></Cell></Row>
      <Row><Cell ss:StyleID="Meta"><Data ss:Type="String">Kode Sesi: ${escapeXml(seminar.code)} | Jadwal: ${escapeXml(seminar.event_date)} | Lokasi: ${escapeXml(seminar.location)}</Data></Cell></Row>
      <Row><Cell ss:StyleID="Meta"><Data ss:Type="String">Total Pendaftar: ${seminar.registered_count} | Sudah Hadir: ${seminar.attended_count} | Belum Hadir: ${notAttended} | Persentase Kehadiran: ${rate}% (${escapeXml(filterNote)})</Data></Cell></Row>
      <Row/>
      <Row>${headerCells}</Row>
      ${dataRows}
    </Table>
  </Worksheet>
</Workbook>`;
}

function formatIdr(amount) {
  return "Rp " + Number(amount || 0).toLocaleString("id-ID");
}

function buildAiLpjReport(db, seminar) {
  const rate = seminar.registered_count > 0 ? Math.round((seminar.attended_count / seminar.registered_count) * 100) : 0;
  const idBreakdown = db
    .prepare(`
      SELECT identity_type, COUNT(*) AS cnt
      FROM registrations
      WHERE seminar_id = ? AND ticket_status != 'BATAL'
      GROUP BY identity_type
      ORDER BY cnt DESC
    `)
    .all(seminar.id);
  const topOrgs = db
    .prepare(`
      SELECT organization, COUNT(*) AS cnt
      FROM registrations
      WHERE seminar_id = ? AND organization != '' AND ticket_status != 'BATAL'
      GROUP BY organization
      ORDER BY cnt DESC
      LIMIT 5
    `)
    .all(seminar.id);
  const auditCounts = db
    .prepare(`
      SELECT result_code, COUNT(*) AS cnt
      FROM attendance_audit_logs
      WHERE seminar_id = ?
      GROUP BY result_code
    `)
    .all(seminar.id);
  const auditMap = Object.fromEntries(auditCounts.map((r) => [r.result_code, r.cnt]));

  const expenses = db
    .prepare(`
      SELECT id, vendor_name, expense_date, item_summary, amount_idr
      FROM seminar_expenses
      WHERE seminar_id = ?
      ORDER BY id ASC
    `)
    .all(seminar.id);
  const totalExpense = expenses.reduce((sum, e) => sum + Number(e.amount_idr || 0), 0);

  const idLines = idBreakdown.length
    ? idBreakdown.map((r) => `${r.identity_type}: ${r.cnt}`).join(" | ")
    : "Belum ada pendaftar";
  const orgLines = topOrgs.length
    ? topOrgs.map((o) => `  - ${o.organization} (${o.cnt} peserta)`).join("\n")
    : "  - (Belum ada data instansi tercatat)";
  const expLines = expenses.length
    ? expenses
        .map((e, i) => `  ${i + 1}. [${e.expense_date}] ${e.vendor_name} — ${e.item_summary}: ${formatIdr(e.amount_idr)}`)
        .join("\n")
    : "  - Belum ada nota pengeluaran hasil Smart OCR yang disimpan.";

  const recommendation =
    seminar.registered_count === 0
      ? "Publikasikan tautan registrasi seminar lebih awal dan aktifkan Micro-Networking agar antusiasme peserta meningkat."
      : rate >= 80
        ? "Tingkat kehadiran sangat baik (>=80%). Pertahankan pengingat jadwal dan skema presensi QR dinamis 10 detik + geofencing."
        : rate >= 50
          ? "Tingkat kehadiran cukup baik (50–79%). Disarankan mengirim pengingat H-1 via WhatsApp/Email untuk peserta berstatus TERDAFTAR."
          : "Tingkat kehadiran di bawah 50%. Evaluasi waktu pelaksanaan acara serta aktifkan pengingat otomatis sebelum sesi dimulai.";

  const draft =
    `====================================================================\n` +
    `DRAFT LAPORAN PERTANGGUNGJAWABAN (AI LPJ — PRESENSIO EDLINK)\n` +
    `====================================================================\n` +
    `Judul Acara       : ${seminar.title} (${seminar.category})\n` +
    `Penyelenggara     : ${seminar.organizer}\n` +
    `Pembicara         : ${seminar.speaker}\n` +
    `Jadwal & Lokasi   : ${seminar.event_date} | ${seminar.location}\n` +
    `Keamanan Presensi : QR Dinamis 10 Detik (${seminar.code}) + Geofence Radius ${seminar.radius_meters}m + Kunci Perangkat\n\n` +
    `1. RINGKASAN KEHADIRAN PESERTA\n` +
    `- Kuota Maksimal         : ${seminar.quota} peserta\n` +
    `- Total Pendaftar        : ${seminar.registered_count} peserta\n` +
    `- Total Hadir Valid      : ${seminar.attended_count} peserta (${rate}%)\n` +
    `- Sebaran Jenis Identitas: ${idLines}\n` +
    `- Top Instansi / Asal    :\n${orgLines}\n\n` +
    `2. AUDIT KEAMANAN ANTI-JOKI & ANTI-DUPLIKAT\n` +
    `- Presensi Valid (Peserta & Panitia) : ${(auditMap.VALID_ATTENDANCE || 0) + (auditMap.VALID_CHECKIN_PANITIA || 0)}\n` +
    `- Diblokir Luar Area GPS             : ${auditMap.OUT_OF_RANGE || 0}\n` +
    `- Diblokir QR Kedaluwarsa (>10 dtk)  : ${auditMap.QR_EXPIRED || 0}\n` +
    `- Diblokir Check-In Duplikat         : ${auditMap.DUPLICATE_CHECKIN || 0}\n` +
    `- Diblokir Kunci Perangkat (Joki)    : ${auditMap.DEVICE_LOCKED || 0}\n\n` +
    `3. REKAPITULASI ANGGARAN / NOTA (SMART OCR)\n` +
    `${expLines}\n` +
    `Total Pengeluaran Tercatat: ${formatIdr(totalExpense)}\n\n` +
    `4. KESIMPULAN & REKOMENDASI AI\n` +
    `- Distribusi E-Sertifikat: ${seminar.attended_count} peserta berstatus HADIR terverifikasi untuk penerbitan sertifikat.\n` +
    `- Rekomendasi            : ${recommendation}\n`;

  return {
    draft,
    metrics: {
      attendance_rate: rate,
      total_expense_idr: totalExpense,
      expense_count: expenses.length,
      identity_breakdown: idBreakdown,
      audit_summary: auditMap,
    },
    expenses,
  };
}

function computeCertificateGate(row) {
  if (!row || row.ticket_status !== "HADIR") {
    return { unlocked: false, reason: "NOT_ATTENDED" };
  }
  const mode = String(row.certificate_release_mode || "AFTER_FINISH").trim().toUpperCase();
  const reqSurvey = mode === "AFTER_FINISH_AND_SURVEY" || Number(row.require_questionnaire || 0) === 1;
  if (mode !== "IMMEDIATE" && !row.seminar_finished_at) {
    return { unlocked: false, reason: "SEMINAR_NOT_FINISHED" };
  }
  if (reqSurvey && !row.questionnaire_submitted_at) {
    return { unlocked: false, reason: "QUESTIONNAIRE_REQUIRED" };
  }
  return { unlocked: true, reason: null };
}

function toPublicSeminar(row) {
  if (!row) return null;
  const { qr_secret: _hidden, ...rest } = row;
  return {
    ...rest,
    banner_image: rest.banner_image || "",
    brochure_image: rest.brochure_image || "",
    certificate_release_mode: rest.certificate_release_mode || "AFTER_FINISH",
    require_questionnaire: Number(rest.require_questionnaire || 0),
    questionnaire_prompt: rest.questionnaire_prompt || DEFAULT_QUESTIONNAIRE_PROMPT,
    finished_at: rest.finished_at || null,
    remaining_quota: Math.max(0, row.quota - row.registered_count),
    public_url: rest.slug ? `/e/${rest.slug}` : `/events`,
    org_portal_url: rest.org_slug ? `/org/${rest.org_slug}` : `/events`,
  };
}

function maskEmail(email) {
  const s = String(email || "").trim();
  const at = s.indexOf("@");
  if (at <= 1) return s ? `***${s.slice(Math.max(0, at))}` : "";
  return `${s.slice(0, 2)}***${s.slice(at)}`;
}

function maskPhone(phone) {
  const s = String(phone || "").trim();
  if (s.length <= 6) return s ? "••••" : "";
  return `${s.slice(0, 4)}••••${s.slice(-4)}`;
}

function maskIdentity(val) {
  const s = String(val || "").trim();
  if (!s) return "";
  if (s.length <= 4) return "••••";
  return `${s.slice(0, 3)}••••${s.slice(-2)}`;
}

function toPublicRegistration(row, { maskSensitive = true } = {}) {
  if (!row) return null;
  const gate = computeCertificateGate(row);
  const certMode = String(row.certificate_release_mode || "AFTER_FINISH").trim().toUpperCase();
  const reqSurvey = certMode === "AFTER_FINISH_AND_SURVEY" || Number(row.require_questionnaire || 0) === 1;
  const base = {
    id: row.id,
    ticket_code: row.ticket_code,
    ticket_hash: row.ticket_hash,
    seminar_id: row.seminar_id,
    seminar_code: row.seminar_code,
    seminar_title: row.seminar_title,
    seminar_category: row.seminar_category,
    seminar_date: row.seminar_date,
    seminar_location: row.seminar_location,
    seminar_speaker: row.seminar_speaker,
    seminar_organizer: row.seminar_organizer,
    seminar_finished_at: row.seminar_finished_at || null,
    certificate_release_mode: certMode,
    require_questionnaire: reqSurvey,
    questionnaire_prompt: row.questionnaire_prompt || DEFAULT_QUESTIONNAIRE_PROMPT,
    questionnaire_submitted: Boolean(row.questionnaire_submitted_at),
    certificate_unlocked: gate.unlocked,
    certificate_lock_reason: gate.reason,
    full_name: row.full_name,
    identity_type: row.identity_type,
    organization: row.organization || "",
    bio_networking: row.bio_networking || "",
    networking_opt_in: Number(row.networking_opt_in ?? 1) === 1,
    ticket_status: row.ticket_status,
    attended_at: row.attended_at || null,
    scan_distance_m: row.scan_distance_m ?? null,
    has_selfie: Boolean(row.selfie_image),
    contact_verified: Boolean(row.contact_verified_at),
    contact_verified_at: row.contact_verified_at || null,
    pdp_consent_at: row.pdp_consent_at || null,
    selfie_consent_at: row.selfie_consent_at || null,
    anonymized_at: row.anonymized_at || null,
    created_at: row.created_at,
  };

  if (maskSensitive) {
    return {
      ...base,
      identity_masked: maskIdentity(row.nim_instansi),
      email_masked: maskEmail(row.email),
      whatsapp_masked: maskPhone(row.whatsapp),
    };
  }

  return {
    ...base,
    nim_instansi: row.nim_instansi || "",
    identity_masked: maskIdentity(row.nim_instansi),
    email: row.email,
    email_masked: maskEmail(row.email),
    whatsapp: row.whatsapp,
    whatsapp_masked: maskPhone(row.whatsapp),
    scan_lat: row.scan_lat ?? null,
    scan_lng: row.scan_lng ?? null,
  };
}

export function createApp(options = {}) {
  const dbPath = options.dbPath || process.env.DB_PATH || DEFAULT_DB_PATH;
  const nodeEnv = String(options.nodeEnv || process.env.NODE_ENV || "").trim().toLowerCase();
  const adminUser = options.adminUser || process.env.ADMIN_USER || "admin";
  const adminPassHash = options.adminPassHash || process.env.ADMIN_PASS_HASH || "";
  const explicitAdminPass = options.adminPass || process.env.ADMIN_PASS || "";
  const adminPass = explicitAdminPass || DEFAULT_ADMIN_PASS;
  if (nodeEnv === "production" && !adminPassHash && (!explicitAdminPass || explicitAdminPass === DEFAULT_ADMIN_PASS)) {
    throw new Error(
      "SECURITY_ERROR: Set ADMIN_PASS (non-default) or ADMIN_PASS_HASH (scrypt) before running with NODE_ENV=production."
    );
  }
  const trustProxy =
    options.trustProxy !== undefined
      ? Boolean(options.trustProxy)
      : process.env.TRUST_PROXY === "1" || String(process.env.TRUST_PROXY || "").toLowerCase() === "true";
  const demoMode =
    options.demoMode !== undefined
      ? Boolean(options.demoMode)
      : process.env.DEMO_MODE === "1" || String(process.env.DEMO_MODE || "").toLowerCase() === "true";
  const staticApiKey = String(options.apiKey ?? process.env.API_KEY ?? "").trim();
  const nowFn = options.nowFn || (() => Date.now());
  const db = createDatabase(dbPath);
  const loginAttempts = new Map();
  const sseClients = new Set();

  const authRegLimiter = createWindowRateLimiter({
    windowMs: 5 * 60 * 1000,
    max: options.orgRegisterRateLimitMax ?? 10,
    nowFn,
  });
  const contactLimiter = createWindowRateLimiter({
    windowMs: 10 * 60 * 1000,
    max: options.contactRateLimitMax ?? 12,
    nowFn,
  });
  const otpReqLimiter = createWindowRateLimiter({
    windowMs: 5 * 60 * 1000,
    max: options.otpRateLimitMax ?? 6,
    nowFn,
  });
  const otpVerifyLimiter = createWindowRateLimiter({
    windowMs: 5 * 60 * 1000,
    max: options.otpVerifyRateLimitMax ?? 20,
    nowFn,
  });
  const inviteClaimLimiter = createWindowRateLimiter({
    windowMs: 5 * 60 * 1000,
    max: options.inviteClaimRateLimitMax ?? 10,
    nowFn,
  });
  const ocrLimiter = createWindowRateLimiter({
    windowMs: 5 * 60 * 1000,
    max: options.ocrRateLimitMax ?? 10,
    nowFn,
  });
  const registerLimiter = createWindowRateLimiter({
    windowMs: 5 * 60 * 1000,
    max: options.registerRateLimitMax ?? 60,
    nowFn,
  });
  const scanLimiter = createWindowRateLimiter({
    windowMs: 5 * 60 * 1000,
    max: options.scanRateLimitMax ?? 30,
    nowFn,
  });

  function broadcastAdminEvent(eventName, payload, orgId = null) {
    if (!sseClients.size) return;
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const client of [...sseClients]) {
      if (orgId && client.orgId !== orgId) continue;
      try {
        client.res.write(frame);
      } catch {
        sseClients.delete(client);
      }
    }
  }

  function getClientKey(req) {
    if (trustProxy) {
      const fwd = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
      if (fwd) return fwd;
    }
    return req.socket?.remoteAddress || "local";
  }

  function checkLoginRateLimit(key) {
    const now = nowFn();
    const rec = loginAttempts.get(key);
    if (!rec || now - rec.firstAt > LOGIN_RATE_WINDOW_MS) {
      loginAttempts.delete(key);
      return { blocked: false, count: 0 };
    }
    if (rec.count >= LOGIN_MAX_FAILS) {
      const retrySec = Math.max(1, Math.ceil((LOGIN_RATE_WINDOW_MS - (now - rec.firstAt)) / 1000));
      return { blocked: true, retrySec, count: rec.count };
    }
    return { blocked: false, count: rec.count };
  }

  function recordFailedLogin(key) {
    const now = nowFn();
    if (loginAttempts.size >= 2000) {
      for (const [k, v] of loginAttempts.entries()) {
        if (now - v.firstAt > LOGIN_RATE_WINDOW_MS) loginAttempts.delete(k);
      }
    }
    const rec = loginAttempts.get(key);
    if (!rec || now - rec.firstAt > LOGIN_RATE_WINDOW_MS) {
      loginAttempts.set(key, { count: 1, firstAt: now });
    } else {
      rec.count += 1;
    }
  }

  const getOrgByIdStmt = db.prepare("SELECT * FROM organizations WHERE id = ?");

  function getOrgSummary(orgId) {
    const org = getOrgByIdStmt.get(Number(orgId) || 1);
    if (!org) return null;
    const planCfg = getPlanConfig(org.plan);
    const activeSeminars = db
      .prepare("SELECT COUNT(*) AS cnt FROM seminars WHERE org_id = ? AND status != 'CLOSED'")
      .get(org.id).cnt;
    const totalSeminars = db
      .prepare("SELECT COUNT(*) AS cnt FROM seminars WHERE org_id = ?")
      .get(org.id).cnt;
    const totalParticipants = db
      .prepare(`
        SELECT COUNT(*) AS cnt FROM registrations r
        JOIN seminars s ON s.id = r.seminar_id
        WHERE s.org_id = ? AND r.ticket_status != 'BATAL'
      `)
      .get(org.id).cnt;
    const teamCount = db
      .prepare("SELECT COUNT(*) AS cnt FROM organizer_users WHERE org_id = ? AND status = 'ACTIVE'")
      .get(org.id).cnt;
    return {
      organization: {
        id: org.id,
        slug: org.slug,
        name: org.name,
        plan: org.plan,
        billing_cycle: org.billing_cycle || "MONTHLY",
        plan_expires_at: org.plan_expires_at || null,
        retention_days: Number(org.retention_days || 90),
        dpo_email: org.dpo_email || "",
        has_cert_logo: Boolean(org.cert_logo_data),
        has_cert_signature: Boolean(org.cert_signature_data),
        cert_logo_data: org.cert_logo_data || null,
        cert_signature_data: org.cert_signature_data || null,
        cert_signer_name: org.cert_signer_name || "",
        cert_signer_title: org.cert_signer_title || "",
        created_at: org.created_at,
      },
      plan_config: planCfg,
      usage: {
        active_seminars: Number(activeSeminars || 0),
        total_seminars: Number(totalSeminars || 0),
        total_participants: Number(totalParticipants || 0),
        team_members: Math.max(1, Number(teamCount || 0)),
      },
    };
  }

  function requireOwnerRole(sess, res) {
    if (String(sess?.role || "").toUpperCase() !== "OWNER") {
      sendJson(
        res,
        403,
        {
          code: "FORBIDDEN_ROLE",
          error: "Aksi ini hanya dapat dilakukan oleh peran Owner organisasi.",
        },
        { "Cache-Control": "no-store" }
      );
      return false;
    }
    return true;
  }

  function requirePremiumFeature(org, res, feature, message) {
    if (!isPremiumPlan(org?.plan)) {
      sendJson(
        res,
        403,
        {
          code: "PREMIUM_REQUIRED",
          feature,
          current_plan: org?.plan || "FREE",
          upgrade_url: "/admin#billing",
          error: message || "Fitur ini tersedia pada paket Premium. Silakan upgrade paket organisasi Anda.",
        },
        { "Cache-Control": "no-store" }
      );
      return false;
    }
    return true;
  }

  function checkSeminarPlanConstraints(org, seminarData, { editingSeminarId = null } = {}) {
    const planCfg = getPlanConfig(org?.plan);
    if (planCfg.max_active_seminars !== null && seminarData.status !== "CLOSED") {
      const cntRow = editingSeminarId
        ? db
            .prepare("SELECT COUNT(*) AS cnt FROM seminars WHERE org_id = ? AND status != 'CLOSED' AND id != ?")
            .get(org.id, editingSeminarId)
        : db.prepare("SELECT COUNT(*) AS cnt FROM seminars WHERE org_id = ? AND status != 'CLOSED'").get(org.id);
      if (Number(cntRow?.cnt || 0) >= planCfg.max_active_seminars) {
        return {
          ok: false,
          code: "PLAN_LIMIT_EXCEEDED",
          feature: "active_seminars",
          error: `Paket Gratis maksimal memiliki ${planCfg.max_active_seminars} seminar aktif. Tutup seminar lama atau upgrade ke Premium untuk seminar tanpa batas.`,
        };
      }
    }
    if (planCfg.max_quota_per_seminar !== null && seminarData.quota > planCfg.max_quota_per_seminar) {
      return {
        ok: false,
        code: "PLAN_LIMIT_EXCEEDED",
        feature: "quota",
        error: `Paket Gratis dibatasi maksimal ${planCfg.max_quota_per_seminar} peserta per seminar. Upgrade ke Premium untuk kuota tanpa batas.`,
      };
    }
    if (seminarData.require_selfie === 1 && !planCfg.allow_selfie_checkin) {
      return {
        ok: false,
        code: "PREMIUM_REQUIRED",
        feature: "selfie_checkin",
        error: "Selfie Check-In Anti-Joki hanya tersedia pada paket Premium.",
      };
    }
    if (seminarData.registration_mode === "INVITE_ONLY" && !planCfg.allow_invite_import) {
      return {
        ok: false,
        code: "PREMIUM_REQUIRED",
        feature: "invite_import",
        error: "Mode Undangan Tertutup & Import Excel hanya tersedia pada paket Premium.",
      };
    }
    if (seminarData.require_otp === 1 && !planCfg.smtp_otp_live) {
      return {
        ok: false,
        code: "PREMIUM_REQUIRED",
        feature: "smtp_otp",
        error: "Verifikasi OTP via SMTP hanya tersedia pada paket Premium.",
      };
    }
    return { ok: true };
  }

  const insertAdminSessionStmt = db.prepare(`
    INSERT OR REPLACE INTO admin_sessions (token_hash, user_id, org_id, username, email, full_name, role, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const getAdminSessionStmt = db.prepare(`
    SELECT token_hash, user_id, org_id, username, email, full_name, role, expires_at
    FROM admin_sessions
    WHERE token_hash = ?
  `);
  const deleteAdminSessionStmt = db.prepare("DELETE FROM admin_sessions WHERE token_hash = ?");
  const pruneExpiredSessionsStmt = db.prepare("DELETE FROM admin_sessions WHERE expires_at <= ?");

  function createAdminSession({ userId = null, orgId = 1, username, email = "", fullName = "", role = "OWNER" }) {
    const now = nowFn();
    pruneExpiredSessionsStmt.run(now);
    const activeCount = db.prepare("SELECT COUNT(*) AS cnt FROM admin_sessions").get().cnt;
    if (activeCount >= MAX_ADMIN_SESSIONS) {
      db.prepare(`
        DELETE FROM admin_sessions
        WHERE token_hash IN (
          SELECT token_hash FROM admin_sessions ORDER BY expires_at ASC LIMIT ?
        )
      `).run(activeCount - MAX_ADMIN_SESSIONS + 1);
    }
    const token = crypto.randomBytes(32).toString("hex");
    const tokenHash = hashSessionToken(token);
    insertAdminSessionStmt.run(
      tokenHash,
      userId,
      Number(orgId) || 1,
      username,
      email,
      fullName || username,
      String(role || "OWNER").toUpperCase(),
      now + SESSION_TTL_MS
    );
    return token;
  }

  function getAdminSession(req) {
    const authHeader = req.headers.authorization || "";
    const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    const cookies = parseCookies(req);
    const token = bearer || cookies.presensio_admin_sid || "";
    if (!token) return null;
    const tokenHash = hashSessionToken(token);
    const sess = getAdminSessionStmt.get(tokenHash);
    if (!sess) return null;
    if (nowFn() > Number(sess.expires_at)) {
      deleteAdminSessionStmt.run(tokenHash);
      return null;
    }
    return {
      token,
      tokenHash,
      authSource: bearer ? "bearer" : "cookie",
      userId: sess.user_id ?? null,
      orgId: Number(sess.org_id) || 1,
      username: sess.username,
      email: sess.email || "",
      fullName: sess.full_name || sess.username,
      role: String(sess.role || "OWNER").toUpperCase(),
      expiresAt: Number(sess.expires_at),
    };
  }

  // --- QRIOUS MOBILE: PARTICIPANT ACCOUNT SESSIONS (ISOLATED PER USER_ID) ---
  const PARTICIPANT_SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 14; // 14 days
  const insertParticipantSessionStmt = db.prepare(`
    INSERT INTO participant_sessions (token_hash, user_id, expires_at)
    VALUES (?, ?, ?)
  `);
  const getParticipantSessionStmt = db.prepare(`
    SELECT ps.token_hash, ps.user_id, ps.expires_at,
           u.full_name, u.email, u.whatsapp, u.whatsapp_norm,
           u.identity_type, u.nim_instansi, u.organization, u.created_at
    FROM participant_sessions ps
    JOIN participant_users u ON u.id = ps.user_id
    WHERE ps.token_hash = ?
  `);
  const deleteParticipantSessionStmt = db.prepare("DELETE FROM participant_sessions WHERE token_hash = ?");

  function toPublicParticipantUser(row) {
    if (!row) return null;
    return {
      id: Number(row.id ?? row.user_id),
      full_name: row.full_name || "",
      email: row.email || "",
      whatsapp: row.whatsapp || "",
      identity_type: row.identity_type || "NIM",
      nim_instansi: row.nim_instansi || "",
      organization: row.organization || "",
      created_at: row.created_at || "",
    };
  }

  function createParticipantSession(userId) {
    const now = nowFn();
    db.prepare("DELETE FROM participant_sessions WHERE expires_at <= ?").run(now);
    const token = crypto.randomBytes(32).toString("hex");
    insertParticipantSessionStmt.run(hashSessionToken(token), userId, now + PARTICIPANT_SESSION_TTL_MS);
    return token;
  }

  function getParticipantSession(req) {
    const authHeader = req.headers.authorization || "";
    const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    if (!bearer) return null;
    const tokenHash = hashSessionToken(bearer);
    const row = getParticipantSessionStmt.get(tokenHash);
    if (!row) return null;
    if (nowFn() > Number(row.expires_at)) {
      deleteParticipantSessionStmt.run(tokenHash);
      return null;
    }
    return {
      token: bearer,
      tokenHash,
      userId: Number(row.user_id),
      user: toPublicParticipantUser(row),
      expiresAt: Number(row.expires_at),
    };
  }

  function enforceRateLimit(res, req, limiter, customMsg) {
    const result = limiter.consume(getClientKey(req));
    if (result.blocked) {
      sendJson(
        res,
        429,
        {
          code: "RATE_LIMITED",
          error: customMsg || `Terlalu banyak permintaan. Coba lagi dalam ${result.retrySec} detik.`,
          retry_after_seconds: result.retrySec,
        },
        withTransportSecurity(req, { "Cache-Control": "no-store", "Retry-After": String(result.retrySec) }, trustProxy)
      );
      return true;
    }
    return false;
  }

  const listSeminarsStmt = db.prepare(`
    SELECT
      s.*,
      o.slug AS org_slug,
      o.name AS org_name,
      o.plan AS org_plan,
      o.retention_days AS org_retention_days,
      o.dpo_email AS org_dpo_email,
      COALESCE((SELECT COUNT(*) FROM registrations r WHERE r.seminar_id = s.id AND r.ticket_status != 'BATAL'), 0) AS registered_count,
      COALESCE((SELECT COUNT(*) FROM registrations r WHERE r.seminar_id = s.id AND r.ticket_status = 'HADIR'), 0) AS attended_count
    FROM seminars s
    LEFT JOIN organizations o ON o.id = s.org_id
    WHERE (
      ? = ''
      OR LOWER(s.title) LIKE ?
      OR LOWER(s.category) LIKE ?
      OR LOWER(s.location) LIKE ?
      OR LOWER(s.code) LIKE ?
    )
    ORDER BY s.id ASC
  `);

  const listOrgSeminarsStmt = db.prepare(`
    SELECT
      s.*,
      o.slug AS org_slug,
      o.name AS org_name,
      o.plan AS org_plan,
      o.retention_days AS org_retention_days,
      o.dpo_email AS org_dpo_email,
      COALESCE((SELECT COUNT(*) FROM registrations r WHERE r.seminar_id = s.id AND r.ticket_status != 'BATAL'), 0) AS registered_count,
      COALESCE((SELECT COUNT(*) FROM registrations r WHERE r.seminar_id = s.id AND r.ticket_status = 'HADIR'), 0) AS attended_count
    FROM seminars s
    LEFT JOIN organizations o ON o.id = s.org_id
    WHERE s.org_id = ?
    ORDER BY s.id ASC
  `);

  const getSeminarStmt = db.prepare(`
    SELECT
      s.*,
      o.slug AS org_slug,
      o.name AS org_name,
      o.plan AS org_plan,
      o.retention_days AS org_retention_days,
      o.dpo_email AS org_dpo_email,
      COALESCE((SELECT COUNT(*) FROM registrations r WHERE r.seminar_id = s.id AND r.ticket_status != 'BATAL'), 0) AS registered_count,
      COALESCE((SELECT COUNT(*) FROM registrations r WHERE r.seminar_id = s.id AND r.ticket_status = 'HADIR'), 0) AS attended_count
    FROM seminars s
    LEFT JOIN organizations o ON o.id = s.org_id
    WHERE s.id = ?
  `);

  const getSeminarBySlugStmt = db.prepare(`
    SELECT
      s.*,
      o.slug AS org_slug,
      o.name AS org_name,
      o.plan AS org_plan,
      o.retention_days AS org_retention_days,
      o.dpo_email AS org_dpo_email,
      COALESCE((SELECT COUNT(*) FROM registrations r WHERE r.seminar_id = s.id AND r.ticket_status != 'BATAL'), 0) AS registered_count,
      COALESCE((SELECT COUNT(*) FROM registrations r WHERE r.seminar_id = s.id AND r.ticket_status = 'HADIR'), 0) AS attended_count
    FROM seminars s
    LEFT JOIN organizations o ON o.id = s.org_id
    WHERE LOWER(s.slug) = LOWER(?) OR UPPER(s.code) = UPPER(?)
    LIMIT 1
  `);

  const getOrgSeminarStmt = db.prepare(`
    SELECT
      s.*,
      o.slug AS org_slug,
      o.name AS org_name,
      o.plan AS org_plan,
      o.retention_days AS org_retention_days,
      o.dpo_email AS org_dpo_email,
      COALESCE((SELECT COUNT(*) FROM registrations r WHERE r.seminar_id = s.id AND r.ticket_status != 'BATAL'), 0) AS registered_count,
      COALESCE((SELECT COUNT(*) FROM registrations r WHERE r.seminar_id = s.id AND r.ticket_status = 'HADIR'), 0) AS attended_count
    FROM seminars s
    LEFT JOIN organizations o ON o.id = s.org_id
    WHERE s.id = ? AND s.org_id = ?
  `);

  const getRegistrationJoinedStmt = db.prepare(`
    SELECT
      r.*,
      s.org_id AS seminar_org_id,
      s.code AS seminar_code,
      s.title AS seminar_title,
      s.category AS seminar_category,
      s.event_date AS seminar_date,
      s.location AS seminar_location,
      s.speaker AS seminar_speaker,
      s.organizer AS seminar_organizer,
      s.latitude AS seminar_latitude,
      s.longitude AS seminar_longitude,
      s.radius_meters AS seminar_radius_meters,
      s.registration_mode AS seminar_registration_mode,
      s.identity_policy AS seminar_identity_policy,
      s.require_selfie AS seminar_require_selfie,
      s.require_otp AS seminar_require_otp,
      s.finished_at AS seminar_finished_at,
      s.certificate_release_mode AS certificate_release_mode,
      s.require_questionnaire AS require_questionnaire,
      s.questionnaire_prompt AS questionnaire_prompt,
      qr.submitted_at AS questionnaire_submitted_at
    FROM registrations r
    JOIN seminars s ON s.id = r.seminar_id
    LEFT JOIN questionnaire_responses qr ON qr.registration_id = r.id
    WHERE r.id = ?
  `);

  const insertAuditStmt = db.prepare(`
    INSERT INTO attendance_audit_logs (seminar_id, ticket_code, result_code, distance_m, user_lat, user_lng, detail)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    const pathname = reqUrl.pathname;
    if (isRequestHttps(req, trustProxy)) {
      res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    }

    try {
      // --- STATIC API KEY GUARD (when API_KEY is configured) ---
      if (
        staticApiKey &&
        pathname.startsWith("/api/") &&
        pathname !== "/api/health" &&
        pathname !== "/api/qr" &&
        !pathname.startsWith("/api/certificates/")
      ) {
        const isSameOriginUi = String(req.headers["sec-fetch-site"] || "").toLowerCase() === "same-origin";
        const providedKey = String(req.headers["x-api-key"] || reqUrl.searchParams.get("api_key") || "").trim();
        if (!isSameOriginUi && (!providedKey || !safeEqual(providedKey, staticApiKey))) {
          return sendJson(res, 401, {
            error: "API Key tidak valid atau tidak disertakan. Kirim header X-API-Key atau parameter ?api_key=.",
            code: "INVALID_API_KEY",
          });
        }
      }

      // --- PUBLIC HEALTH, PLANS, ORG REGISTRATION & QR GENERATOR ---
      if (pathname === "/api/health" && req.method === "GET") {
        return sendJson(res, 200, {
          status: "ok",
          service: "presensio-edlink",
          qr_rotation_seconds: 10,
          geofencing: true,
          multi_tenant: true,
          api_key_required: Boolean(staticApiKey),
          demo_mode: demoMode,
          timestamp: new Date(nowFn()).toISOString(),
        });
      }

      if (pathname === "/api/plans" && req.method === "GET") {
        return sendJson(res, 200, { plans: getPublicPlansCatalog() });
      }

      if (pathname === "/api/auth/register-org" && req.method === "POST") {
        if (enforceRateLimit(res, req, authRegLimiter, "Terlalu banyak pendaftaran organisasi dari alamat ini. Coba beberapa menit lagi.")) {
          return;
        }
        const body = await readJsonBody(req);
        const check = validateOrgRegistrationInput(body);
        if (!check.valid) {
          return sendJson(
            res,
            400,
            {
              code: "VALIDATION_ERROR",
              error: "Data pendaftaran organisasi belum valid. Periksa kolom yang ditandai.",
              fields: check.errors,
            },
            { "Cache-Control": "no-store" }
          );
        }

        const { org_name, full_name, email, password, plan: requestedPlan } = check.data;
        if (email === "admin" || email === String(adminUser || "").toLowerCase()) {
          return sendJson(
            res,
            409,
            { code: "EMAIL_TAKEN", error: "Email tersebut tidak tersedia." },
            { "Cache-Control": "no-store" }
          );
        }

        const existingUser = db
          .prepare("SELECT id FROM organizer_users WHERE LOWER(email) = LOWER(?) OR LOWER(username) = LOWER(?)")
          .get(email, email);
        if (existingUser) {
          return sendJson(
            res,
            409,
            { code: "EMAIL_TAKEN", error: "Email tersebut sudah terdaftar pada organisasi lain. Silakan masuk." },
            { "Cache-Control": "no-store" }
          );
        }

        const baseSlug = slugifyOrgName(org_name);
        let slug = baseSlug;
        while (db.prepare("SELECT 1 FROM organizations WHERE slug = ?").get(slug)) {
          slug = `${baseSlug}-${crypto.randomBytes(2).toString("hex")}`;
        }

        // Security invariant: new orgs always start on FREE until billing checkout completes
        const orgInfo = db
          .prepare(`
            INSERT INTO organizations (slug, name, plan, billing_cycle, retention_days, dpo_email)
            VALUES (?, ?, 'FREE', 'MONTHLY', 90, ?)
          `)
          .run(slug, org_name, email);
        const newOrgId = Number(orgInfo.lastInsertRowid);

        const passHash = hashAdminPassword(password);
        const userInfo = db
          .prepare(`
            INSERT INTO organizer_users (org_id, username, email, full_name, password_hash, role, status)
            VALUES (?, ?, ?, ?, ?, 'OWNER', 'ACTIVE')
          `)
          .run(newOrgId, email, email, full_name, passHash);
        const newUserId = Number(userInfo.lastInsertRowid);

        const token = createAdminSession({
          userId: newUserId,
          orgId: newOrgId,
          username: email,
          email,
          fullName: full_name,
          role: "OWNER",
        });

        const orgSummary = getOrgSummary(newOrgId);
        const secureAttr = isRequestHttps(req, trustProxy) ? "; Secure" : "";
        return sendJson(
          res,
          201,
          {
            message:
              requestedPlan === "PREMIUM"
                ? `Organisasi "${org_name}" berhasil dibuat! Lanjutkan aktivasi paket Premium di tab Paket & Billing.`
                : `Organisasi "${org_name}" berhasil dibuat pada paket Gratis!`,
            token,
            next_tab: requestedPlan === "PREMIUM" ? "billing" : "dashboard",
            admin: {
              id: newUserId,
              org_id: newOrgId,
              username: email,
              email,
              full_name,
              role: "OWNER",
            },
            organization: orgSummary.organization,
            plan_config: orgSummary.plan_config,
            usage: orgSummary.usage,
          },
          {
            "Cache-Control": "no-store",
            "Set-Cookie": `presensio_admin_sid=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}${secureAttr}`,
          }
        );
      }

      // --- ORGANIZER FORGOT & RESET PASSWORD ---
      if (pathname === "/api/auth/forgot-password" && req.method === "POST") {
        if (enforceRateLimit(res, req, authRegLimiter, "Terlalu banyak permintaan reset kata sandi. Coba beberapa menit lagi.")) {
          return;
        }
        const body = await readJsonBody(req);
        const email = String(body?.email || "").trim().toLowerCase();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
          return sendJson(res, 400, { error: "Masukkan alamat email organisasi yang valid." }, { "Cache-Control": "no-store" });
        }

        const user = db
          .prepare("SELECT id, email, full_name, status FROM organizer_users WHERE LOWER(email) = ? LIMIT 1")
          .get(email);

        let demoToken = null;
        if (user && user.status === "ACTIVE") {
          const rawToken = `RST-${crypto.randomBytes(16).toString("hex").toUpperCase()}`;
          const tokenHash = crypto.createHash("sha256").update(rawToken).digest("hex");
          const expiresAt = nowFn() + 15 * 60 * 1000;
          db.prepare("DELETE FROM password_reset_tokens WHERE user_id = ?").run(user.id);
          db.prepare(`
            INSERT INTO password_reset_tokens (token_hash, user_id, email, expires_at)
            VALUES (?, ?, ?, ?)
          `).run(tokenHash, user.id, user.email, expiresAt);

          const smtp = getSmtpConfig();
          if (smtp.configured) {
            const proto = isRequestHttps(req, trustProxy) ? "https" : "http";
            const baseOrigin = req.headers.host ? `${proto}://${req.headers.host}` : "";
            try {
              await sendSmtpEmailRaw({
                ...smtp,
                to: user.email,
                subject: "[Presensio] Token Reset Kata Sandi Penyelenggara",
                text:
                  `Halo ${user.full_name || "Penyelenggara"},\n\n` +
                  `Gunakan kode token reset kata sandi berikut (berlaku 15 menit):\n\n` +
                  `    ${rawToken}\n\n` +
                  (baseOrigin ? `Atau buka tautan: ${baseOrigin}/organizer/login?reset=${encodeURIComponent(rawToken)}\n` : ""),
              });
            } catch {
              // keep silent to avoid leaking account state
            }
          }
          if (demoMode) {
            demoToken = rawToken;
          }
        }

        const payload = {
          message:
            "Jika email terdaftar pada akun penyelenggara aktif, instruksi dan token reset kata sandi (berlaku 15 menit) telah disiapkan.",
        };
        if (demoToken) {
          payload.demo_reset_token = demoToken;
        }
        return sendJson(res, 200, payload, { "Cache-Control": "no-store" });
      }

      if (pathname === "/api/auth/reset-password" && req.method === "POST") {
        if (enforceRateLimit(res, req, authRegLimiter, "Terlalu banyak percobaan reset kata sandi. Coba beberapa menit lagi.")) {
          return;
        }
        const body = await readJsonBody(req);
        const rawToken = String(body?.token || "").trim();
        const newPassword = String(body?.new_password || "");
        if (!rawToken || rawToken.length < 12) {
          return sendJson(res, 400, { error: "Token reset kata sandi tidak valid." }, { "Cache-Control": "no-store" });
        }
        if (newPassword.length < 8 || newPassword.length > 128) {
          return sendJson(res, 400, { error: "Kata sandi baru wajib 8 sampai 128 karakter." }, { "Cache-Control": "no-store" });
        }

        const tokenHash = crypto.createHash("sha256").update(rawToken).digest("hex");
        const row = db
          .prepare("SELECT * FROM password_reset_tokens WHERE token_hash = ? LIMIT 1")
          .get(tokenHash);
        if (!row || row.used_at || Number(row.expires_at) < nowFn()) {
          return sendJson(res, 400, { error: "Token reset sudah tidak berlaku atau tidak ditemukan." }, { "Cache-Control": "no-store" });
        }

        const nextHash = hashAdminPassword(newPassword);
        db.prepare("UPDATE organizer_users SET password_hash = ? WHERE id = ?").run(nextHash, row.user_id);
        db.prepare("UPDATE password_reset_tokens SET used_at = datetime('now') WHERE token_hash = ?").run(tokenHash);
        db.prepare("DELETE FROM admin_sessions WHERE user_id = ?").run(row.user_id);

        return sendJson(
          res,
          200,
          { message: "Kata sandi penyelenggara berhasil diperbarui. Silakan masuk dengan kata sandi baru Anda." },
          { "Cache-Control": "no-store" }
        );
      }

      if (pathname === "/api/qr" && req.method === "GET") {
        const text = (reqUrl.searchParams.get("text") || "").trim();
        const format = (reqUrl.searchParams.get("format") || "svg").toLowerCase();
        if (!text || text.length > 160) {
          return sendJson(res, 400, { error: "Parameter text QR wajib diisi (1–160 karakter)." });
        }
        if (format === "png") {
          const pngBuf = await QRCode.toBuffer(text, {
            type: "png",
            margin: 2,
            width: 280,
            errorCorrectionLevel: "M",
            color: { dark: "#0B1324", light: "#FFFFFF" },
          });
          res.writeHead(
            200,
            withTransportSecurity(
              req,
              {
                ...BASE_SECURITY_HEADERS,
                "Content-Type": "image/png",
                "Content-Length": pngBuf.length,
                "Cache-Control": "no-store",
              },
              trustProxy
            )
          );
          return res.end(pngBuf);
        }
        const svg = await QRCode.toString(text, {
          type: "svg",
          margin: 1,
          width: 240,
          errorCorrectionLevel: "M",
          color: { dark: "#0B1324", light: "#FFFFFF" },
        });
        res.writeHead(
          200,
          withTransportSecurity(
            req,
            {
              ...SVG_SANDBOX_HEADERS,
              "Content-Type": "image/svg+xml; charset=utf-8",
              "Cache-Control": "no-store",
            },
            trustProxy
          )
        );
        return res.end(svg);
      }

      // --- US-06: SMART OCR AI EXTRACTION (IDENTITAS & NOTA) ---
      if (pathname === "/api/ocr/extract" && req.method === "POST") {
        if (enforceRateLimit(res, req, ocrLimiter, "Batas permintaan Smart OCR tercapai. Tunggu beberapa menit sebelum memindai ulang.")) {
          return;
        }
        const body = await readJsonBody(req, 8 * 1024 * 1024);
        const mode = String(body?.mode || "identity").toLowerCase();
        if (mode === "receipt") {
          const receiptSess = getAdminSession(req);
          if (!receiptSess) {
            return sendJson(res, 401, { error: "Login penyelenggara diperlukan untuk OCR nota pengeluaran." });
          }
          if (receiptSess.authSource === "cookie" && !validateSameOriginMutation(req)) {
            return sendJson(
              res,
              403,
              { code: "CSRF_BLOCKED", error: "Permintaan OCR lintas-origin (CSRF) ditolak." },
              { "Cache-Control": "no-store" }
            );
          }
          const receiptOrg = getOrgByIdStmt.get(receiptSess.orgId);
          if (!requirePremiumFeature(receiptOrg, res, "ai_lpj", "Smart OCR Nota & Generator AI LPJ hanya tersedia pada paket Premium.")) {
            return;
          }
        }
        if (!body?.image_base64) {
          return sendJson(res, 400, { error: "Gambar kartu identitas atau nota (image_base64) wajib dikirim." });
        }
        try {
          const ocrResult = await runSmartOcr({ mode, image_base64: body.image_base64 });
          return sendJson(res, 200, ocrResult);
        } catch (err) {
          if (err?.message === "INVALID_IMAGE_SIZE") {
            return sendJson(res, 400, { code: "INVALID_IMAGE_SIZE", error: "Ukuran gambar tidak valid atau melebihi batas 6 MB." });
          }
          if (err?.message === "INVALID_IMAGE_FORMAT") {
            return sendJson(res, 400, { code: "INVALID_IMAGE_FORMAT", error: "Format file bukan gambar valid (gunakan PNG, JPG, WEBP, BMP, atau GIF)." });
          }
          console.error("[presensio-ocr] Error:", err);
          return sendJson(res, 500, { error: "Gagal mengekstrak teks dari gambar OCR." });
        }
      }

      // --- US-05: DYNAMIC E-CERTIFICATE GENERATOR (SVG PREVIEW & DOWNLOADABLE PDF) ---
      const certMatch = pathname.match(/^\/api\/certificates\/([A-Za-z0-9_-]+)$/);
      if (certMatch && req.method === "GET") {
        const code = decodeURIComponent(certMatch[1]).trim().toUpperCase();
        const row = db
          .prepare(`
            SELECT r.*, s.org_id AS seminar_org_id, s.code AS seminar_code, s.title AS seminar_title, s.category AS seminar_category,
                   s.event_date AS seminar_date, s.location AS seminar_location,
                   s.speaker AS seminar_speaker, s.organizer AS seminar_organizer,
                   s.finished_at AS seminar_finished_at, s.certificate_release_mode AS certificate_release_mode,
                   s.require_questionnaire AS require_questionnaire, s.questionnaire_prompt AS questionnaire_prompt,
                   qr.submitted_at AS questionnaire_submitted_at,
                   o.name AS org_name, o.plan AS org_plan,
                   o.cert_logo_data AS org_cert_logo, o.cert_signature_data AS org_cert_sig,
                   o.cert_signer_name AS org_cert_signer_name, o.cert_signer_title AS org_cert_signer_title
            FROM registrations r
            JOIN seminars s ON s.id = r.seminar_id
            LEFT JOIN questionnaire_responses qr ON qr.registration_id = r.id
            LEFT JOIN organizations o ON o.id = s.org_id
            WHERE UPPER(r.ticket_code) = ? OR UPPER(r.ticket_hash) = ?
          `)
          .get(code, code);
        if (!row) {
          return sendJson(res, 404, { code: "TICKET_NOT_FOUND", error: "Tiket peserta tidak ditemukan." });
        }
        const gate = computeCertificateGate(row);
        if (!gate.unlocked) {
          if (gate.reason === "NOT_ATTENDED") {
            return sendJson(res, 403, {
              code: "CERT_NOT_READY",
              error: "E-Sertifikat baru dapat diakses setelah peserta berhasil check-in (status HADIR).",
            });
          }
          if (gate.reason === "SEMINAR_NOT_FINISHED") {
            return sendJson(res, 403, {
              code: "SEMINAR_NOT_FINISHED",
              error: "Seminar masih berlangsung. E-Sertifikat baru dapat diakses setelah panitia menekan Selesaikan Seminar.",
            });
          }
          if (gate.reason === "QUESTIONNAIRE_REQUIRED") {
            return sendJson(res, 403, {
              code: "QUESTIONNAIRE_REQUIRED",
              error: "Silakan isi kuesioner evaluasi akhir seminar terlebih dahulu untuk membuka E-Sertifikat Anda.",
            });
          }
        }

        const format = (reqUrl.searchParams.get("format") || "svg").trim().toLowerCase();
        const proto = isRequestHttps(req, trustProxy) ? "https" : "http";
        const baseOrigin = req.headers.host ? `${proto}://${req.headers.host}` : "";
        const certOpts = {
          baseUrl: baseOrigin,
          orgPlan: row.org_plan || "PREMIUM",
          orgName: row.seminar_org_id === 1 ? "" : row.org_name || "",
          certLogoData: row.org_cert_logo || null,
          certSignatureData: row.org_cert_sig || null,
          certSignerName: row.org_cert_signer_name || "",
          certSignerTitle: row.org_cert_signer_title || "",
        };

        if (format === "pdf") {
          const pdfBuf = renderCertificatePdf(row, certOpts);
          const filename = buildCertificateFilename(row, "pdf");
          const disposition = reqUrl.searchParams.get("inline") === "1" ? "inline" : "attachment";
          res.writeHead(
            200,
            withTransportSecurity(
              req,
              {
                ...BASE_SECURITY_HEADERS,
                "Content-Type": "application/pdf",
                "Content-Disposition": `${disposition}; filename="${filename}"`,
                "Content-Length": pdfBuf.length,
                "Cache-Control": "no-store",
              },
              trustProxy
            )
          );
          res.end(pdfBuf);
          return;
        }

        const svg = await renderCertificateSvg(row, certOpts);
        const buf = Buffer.from(svg, "utf8");
        res.writeHead(
          200,
          withTransportSecurity(
            req,
            {
              ...SVG_SANDBOX_HEADERS,
              "Content-Type": "image/svg+xml; charset=utf-8",
              "Content-Length": buf.length,
              "Cache-Control": "no-store",
            },
            trustProxy
          )
        );
        res.end(buf);
        return;
      }

      // --- OFFICIAL PUBLIC VERIFICATION: E-SERTIFIKAT (PRIVACY-SAFE, ZERO PII) ---
      const certVerifyMatch = pathname.match(/^\/api\/certificates\/verify\/([^/]+)$/);
      if (certVerifyMatch && req.method === "GET") {
        let rawCode = "";
        try {
          rawCode = decodeURIComponent(certVerifyMatch[1]).trim().toUpperCase();
        } catch {
          return sendJson(res, 400, { valid: false, status: "INVALID_CODE", error: "Format kode sertifikat tidak valid." });
        }
        const cleanTicket = rawCode.startsWith("CERT-") ? rawCode.slice(5) : rawCode;
        if (!cleanTicket || cleanTicket.length > 64) {
          return sendJson(res, 400, { valid: false, status: "INVALID_CODE", error: "Kode sertifikat tidak valid." });
        }

        const reg = db
          .prepare(`
            SELECT
              r.ticket_code,
              r.ticket_hash,
              r.full_name,
              r.ticket_status,
              r.attended_at,
              r.anonymized_at,
              s.code AS seminar_code,
              s.slug AS seminar_slug,
              s.title AS seminar_title,
              s.category AS seminar_category,
              s.event_date AS seminar_date,
              s.location AS seminar_location,
              s.organizer AS seminar_organizer,
              s.speaker AS seminar_speaker,
              o.slug AS org_slug,
              o.name AS org_name,
              o.plan AS org_plan
            FROM registrations r
            JOIN seminars s ON s.id = r.seminar_id
            LEFT JOIN organizations o ON o.id = s.org_id
            WHERE UPPER(r.ticket_code) = ?
            LIMIT 1
          `)
          .get(cleanTicket);

        if (!reg) {
          return sendJson(
            res,
            404,
            {
              valid: false,
              status: "NOT_FOUND",
              queried_code: rawCode,
              error: "Nomor sertifikat tidak terdaftar dalam catatan resmi Presensio.",
            },
            { "Cache-Control": "no-store" }
          );
        }

        const certNo = buildCertificateNumber(reg);
        if (reg.ticket_status !== "HADIR") {
          return sendJson(
            res,
            200,
            {
              valid: false,
              status: "NOT_ATTENDED",
              certificate_no: certNo,
              seminar_title: reg.seminar_title,
              seminar_organizer: reg.seminar_organizer,
              message: "Nomor tiket ditemukan, namun peserta belum tercatat hadir sehingga e-sertifikat resmi belum terbit.",
            },
            { "Cache-Control": "no-store" }
          );
        }

        return sendJson(
          res,
          200,
          {
            valid: true,
            status: "VERIFIED",
            certificate_no: certNo,
            ticket_code: reg.ticket_code,
            holder_name: reg.full_name,
            role: "Peserta",
            seminar_code: reg.seminar_code,
            seminar_slug: reg.seminar_slug || "",
            seminar_title: reg.seminar_title,
            seminar_category: reg.seminar_category,
            seminar_date: reg.seminar_date,
            seminar_location: reg.seminar_location,
            seminar_organizer: reg.seminar_organizer,
            seminar_speaker: reg.seminar_speaker,
            org_name: reg.org_name || reg.seminar_organizer,
            org_slug: reg.org_slug || "",
            org_plan: reg.org_plan || "FREE",
            attended_at: reg.attended_at,
            verification_hash: String(reg.ticket_hash || reg.ticket_code || "").slice(0, 18),
            anonymized: Boolean(reg.anonymized_at),
            privacy_notice: "Data sensitif (NIK/NIM, email, nomor WhatsApp, dan lokasi) disembunyikan sesuai UU PDP No. 27/2022.",
          },
          { "Cache-Control": "no-store" }
        );
      }

      // --- OFFICIAL DEDICATED SEMINAR SLUG & ORGANIZATION PORTAL APIS ---
      const eventSlugMatch = pathname.match(/^\/api\/events\/([^/]+)$/);
      if (eventSlugMatch && req.method === "GET") {
        let slugParam = "";
        try {
          slugParam = decodeURIComponent(eventSlugMatch[1]).trim();
        } catch {
          return sendJson(res, 400, { error: "Slug acara tidak valid." });
        }
        const seminar = getSeminarBySlugStmt.get(slugParam, slugParam);
        if (!seminar) {
          return sendJson(res, 404, { error: "Halaman acara tidak ditemukan." });
        }
        const orgRow = db
          .prepare("SELECT id, slug, name, plan, cert_logo_data FROM organizations WHERE id = ?")
          .get(seminar.org_id || 1);
        return sendJson(res, 200, {
          seminar: toPublicSeminar(seminar),
          organization: orgRow
            ? {
                id: orgRow.id,
                slug: orgRow.slug,
                name: orgRow.name,
                plan: orgRow.plan,
                cert_logo_data: isPremiumPlan(orgRow.plan) ? orgRow.cert_logo_data || null : null,
              }
            : null,
        });
      }

      const orgEventsMatch = pathname.match(/^\/api\/org\/([^/]+)\/events$/);
      if (orgEventsMatch && req.method === "GET") {
        let orgSlug = "";
        try {
          orgSlug = decodeURIComponent(orgEventsMatch[1]).trim().toLowerCase();
        } catch {
          return sendJson(res, 400, { error: "Slug organisasi tidak valid." });
        }
        const orgRow = db
          .prepare("SELECT id, slug, name, plan, cert_logo_data FROM organizations WHERE LOWER(slug) = ?")
          .get(orgSlug);
        if (!orgRow) {
          return sendJson(res, 404, { error: "Portal organisasi tidak ditemukan." });
        }
        const seminars = listOrgSeminarsStmt.all(orgRow.id).map(toPublicSeminar);
        return sendJson(res, 200, {
          organization: {
            id: orgRow.id,
            slug: orgRow.slug,
            name: orgRow.name,
            plan: orgRow.plan,
            cert_logo_data: isPremiumPlan(orgRow.plan) ? orgRow.cert_logo_data || null : null,
          },
          seminars,
        });
      }

      // --- OFFICIAL CONTACT / SUPPORT & CAMPUS ENTERPRISE INQUIRY API ---
      if (pathname === "/api/contact" && req.method === "POST") {
        if (enforceRateLimit(res, req, contactLimiter, "Terlalu banyak permintaan kontak. Coba lagi beberapa menit lagi.")) {
          return;
        }
        const body = await readJsonBody(req);
        const allowedTypes = new Set(["KAMPUS_INSTANSI", "DEMO_PRODUK", "BANTUAN_TEKNIS", "KEMITRAAN"]);
        const inquiryType = allowedTypes.has(String(body?.inquiry_type || "").trim().toUpperCase())
          ? String(body.inquiry_type).trim().toUpperCase()
          : "KAMPUS_INSTANSI";
        const fullName = String(body?.full_name || "").trim();
        const orgName = String(body?.organization_name || "").trim();
        const email = String(body?.email || "").trim().toLowerCase();
        const whatsapp = String(body?.whatsapp || "").trim();
        const estParticipants = String(body?.estimated_participants || "").trim().slice(0, 60);
        const message = String(body?.message || "").trim();
        const consent = body?.contact_consent === true || body?.contact_consent === "true" || body?.contact_consent === 1;

        const fieldErrors = {};
        if (fullName.length < 3 || fullName.length > 100) fieldErrors.full_name = "Nama lengkap minimal 3 karakter.";
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fieldErrors.email = "Format email tidak valid.";
        if (whatsapp && whatsapp.replace(/\D/g, "").length < 9) fieldErrors.whatsapp = "Nomor WhatsApp tidak valid.";
        if (message.length < 10 || message.length > 2000) fieldErrors.message = "Pesan minimal 10 karakter.";
        if (!consent) fieldErrors.contact_consent = "Persetujuan kontak sesuai Kebijakan Privasi wajib dicentang.";

        if (Object.keys(fieldErrors).length > 0) {
          return sendJson(res, 400, { error: "Mohon lengkapi formulir kontak dengan benar.", fields: fieldErrors });
        }

        const inquiryCode = `INQ-${new Date(nowFn()).getFullYear()}-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
        db.prepare(`
          INSERT INTO contact_inquiries (
            inquiry_code, inquiry_type, full_name, organization_name, email, whatsapp, estimated_participants, message
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(inquiryCode, inquiryType, fullName, orgName, email, whatsapp, estParticipants, message);
        broadcastAdminEvent("inquiry_update", { kind: "new_inquiry", inquiry_code: inquiryCode }, 1);

        return sendJson(
          res,
          201,
          {
            inquiry_code: inquiryCode,
            status: "NEW",
            message: `Permintaan Anda tercatat dengan nomor tiket ${inquiryCode}. Tim Presensio akan menghubungi Anda dalam 1×24 jam kerja.`,
          },
          { "Cache-Control": "no-store" }
        );
      }

      // --- QRIOUS MOBILE: PARTICIPANT AUTH, PROFILE, TICKET CRUD & NOTES CRUD ---
      if (pathname === "/api/participant/register" && req.method === "POST") {
        if (enforceRateLimit(res, req, authRegLimiter, "Terlalu banyak percobaan pendaftaran akun. Tunggu beberapa menit.")) {
          return;
        }
        const body = await readJsonBody(req);
        const fullName = String(body?.full_name || "").trim();
        const email = String(body?.email || "").trim().toLowerCase();
        const whatsapp = String(body?.whatsapp || "").trim();
        const waNorm = normalizeWhatsappKey(whatsapp);
        const identityType = String(body?.identity_type || "NIM").trim().toUpperCase();
        const nimInstansi = String(body?.nim_instansi || "").trim();
        const organization = String(body?.organization || "").trim();
        const password = String(body?.password || "");

        const fields = {};
        if (fullName.length < 3 || fullName.length > 100) fields.full_name = "Nama lengkap minimal 3 karakter.";
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) fields.email = "Format email aktif tidak valid.";
        if (!/^(?:\+?62|0)8[1-9][0-9]{7,11}$/.test(whatsapp.replace(/[\s\-().]/g, ""))) {
          fields.whatsapp = "Nomor WhatsApp Indonesia tidak valid (contoh: 081234567890).";
        }
        if (password.length < 6 || password.length > 128) fields.password = "Kata sandi minimal 6 karakter.";
        if (!["NIM", "NIP", "NIK", "ANGGOTA", "LAINNYA"].includes(identityType)) {
          fields.identity_type = "Jenis identitas tidak valid.";
        }
        if (Object.keys(fields).length > 0) {
          return sendJson(res, 400, { error: "Data pendaftaran akun belum valid.", fields }, { "Cache-Control": "no-store" });
        }

        const existing = db.prepare("SELECT id FROM participant_users WHERE LOWER(email) = LOWER(?)").get(email);
        if (existing) {
          return sendJson(res, 409, { error: "Email tersebut sudah terdaftar. Silakan masuk menggunakan akun Anda." }, { "Cache-Control": "no-store" });
        }

        const passwordHash = hashAdminPassword(password);
        const info = db
          .prepare(`
            INSERT INTO participant_users (
              full_name, email, whatsapp, whatsapp_norm, identity_type, nim_instansi, organization, password_hash
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          `)
          .run(fullName, email, whatsapp, waNorm, identityType, nimInstansi, organization, passwordHash);

        const userId = Number(info.lastInsertRowid);
        const createdUser = db.prepare("SELECT * FROM participant_users WHERE id = ?").get(userId);
        const token = createParticipantSession(userId);

        // Link any pre-existing registrations with the same email to this participant account
        db.prepare("UPDATE registrations SET participant_user_id = ? WHERE LOWER(email) = LOWER(?) AND participant_user_id IS NULL").run(
          userId,
          email
        );

        return sendJson(
          res,
          201,
          {
            message: `Selamat datang di QRious, ${createdUser.full_name}!`,
            token,
            user: toPublicParticipantUser(createdUser),
          },
          { "Cache-Control": "no-store" }
        );
      }

      if (pathname === "/api/participant/login" && req.method === "POST") {
        const clientKey = getClientKey(req);
        const rate = checkLoginRateLimit(`part:${clientKey}`);
        if (rate.blocked) {
          return sendJson(
            res,
            429,
            { error: `Terlalu banyak percobaan login gagal. Coba lagi dalam ${rate.retrySec} detik.` },
            { "Cache-Control": "no-store", "Retry-After": String(rate.retrySec) }
          );
        }
        const body = await readJsonBody(req);
        const email = String(body?.email || "").trim().toLowerCase();
        const password = String(body?.password || "");

        const user = email ? db.prepare("SELECT * FROM participant_users WHERE LOWER(email) = LOWER(?)").get(email) : null;
        if (!user || !verifyAdminPassword(password, "", user.password_hash)) {
          recordFailedLogin(`part:${clientKey}`);
          return sendJson(res, 401, { error: "Email atau kata sandi akun peserta salah." }, { "Cache-Control": "no-store" });
        }

        loginAttempts.delete(`part:${clientKey}`);
        // Auto-link any verified/imported registrations for this email
        db.prepare(`
          UPDATE registrations
          SET participant_user_id = ?
          WHERE participant_user_id IS NULL AND LOWER(email) = LOWER(?) AND (contact_verified_at IS NOT NULL OR registration_source = 'INVITE_IMPORT')
        `).run(user.id, user.email);
        const token = createParticipantSession(user.id);
        return sendJson(
          res,
          200,
          {
            message: `Berhasil masuk sebagai ${user.full_name}.`,
            token,
            user: toPublicParticipantUser(user),
          },
          { "Cache-Control": "no-store" }
        );
      }

      if (pathname === "/api/participant/request-invite-otp" && req.method === "POST") {
        if (enforceRateLimit(res, req, otpReqLimiter, "Terlalu banyak permintaan OTP undangan. Coba beberapa menit lagi.")) {
          return;
        }
        const body = await readJsonBody(req);
        const email = String(body?.email || "").trim().toLowerCase();
        if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
          return sendJson(res, 400, { error: "Masukkan alamat email undangan yang valid." });
        }
        const invited = db
          .prepare(`
            SELECT r.*, s.title AS seminar_title, s.org_id AS seminar_org_id
            FROM registrations r
            JOIN seminars s ON s.id = r.seminar_id
            WHERE LOWER(r.email) = LOWER(?)
              AND (r.registration_source = 'INVITE_IMPORT' OR s.registration_mode = 'INVITE_ONLY')
            ORDER BY r.id DESC
            LIMIT 1
          `)
          .get(email);
        if (!invited) {
          return sendJson(res, 404, {
            code: "INVITE_NOT_FOUND",
            error: "Email tersebut tidak terdaftar pada daftar undangan CSV/Excel panitia.",
          });
        }
        const inviteOrg = db.prepare("SELECT plan FROM organizations WHERE id = ?").get(invited.seminar_org_id || 1);
        const { challenge } = await createOtpChallenge(
          db,
          {
            seminar_id: invited.seminar_id,
            seminar_title: invited.seminar_title,
            purpose: "INVITE_ACCESS",
            channel: "EMAIL",
            email: invited.email,
            whatsapp: invited.whatsapp,
            recipient_name: invited.full_name,
            ticket_code: invited.ticket_code,
          },
          nowFn(),
          { demoMode, allowLiveSmtp: isPremiumPlan(inviteOrg?.plan || "PREMIUM") }
        );
        const payload = {
          message: `Kode OTP 6 digit untuk undangan "${invited.seminar_title}" telah dikirim ke ${invited.email}.`,
          seminar_title: invited.seminar_title,
          delivery_status: challenge.delivery_status,
        };
        if (demoMode) {
          payload.demo_otp = challenge.otp_code;
        }
        return sendJson(res, 200, payload, { "Cache-Control": "no-store" });
      }

      if (pathname === "/api/participant/activate-invite" && req.method === "POST") {
        if (enforceRateLimit(res, req, otpVerifyLimiter, "Terlalu banyak percobaan aktivasi OTP. Coba beberapa menit lagi.")) {
          return;
        }
        const body = await readJsonBody(req);
        const email = String(body?.email || "").trim().toLowerCase();
        const otpCode = String(body?.otp_code || "").replace(/\D/g, "");
        const password = String(body?.password || "");

        if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
          return sendJson(res, 400, { error: "Format email undangan tidak valid." });
        }
        if (otpCode.length !== 6) {
          return sendJson(res, 400, { error: "Masukkan 6 digit kode OTP undangan." });
        }
        if (password.length < 6) {
          return sendJson(res, 400, { error: "Kata sandi baru minimal 6 karakter." });
        }

        const challenge = db
          .prepare(`
            SELECT * FROM otp_challenges
            WHERE purpose = 'INVITE_ACCESS'
              AND LOWER(recipient_email) = LOWER(?)
              AND consumed_at IS NULL
            ORDER BY id DESC
            LIMIT 1
          `)
          .get(email);

        if (!challenge) {
          return sendJson(res, 404, {
            code: "OTP_NOT_FOUND",
            error: "Kode OTP undangan tidak ditemukan untuk email ini. Tekan Kirim Ulang OTP terlebih dahulu.",
          });
        }
        if (Number(challenge.attempts || 0) >= 5) {
          return sendJson(res, 429, {
            code: "OTP_MAX_ATTEMPTS",
            error: "Percobaan OTP melebihi batas. Minta kode OTP baru.",
          });
        }
        const expMs = Date.parse(challenge.expires_at);
        if (Number.isFinite(expMs) && nowFn() > expMs) {
          return sendJson(res, 410, {
            code: "OTP_EXPIRED",
            error: "Kode OTP sudah kedaluwarsa. Minta kode OTP baru.",
          });
        }
        if (!safeEqual(otpCode, String(challenge.otp_code || ""))) {
          db.prepare("UPDATE otp_challenges SET attempts = attempts + 1 WHERE id = ?").run(challenge.id);
          return sendJson(res, 400, {
            code: "OTP_INVALID",
            error: "Kode OTP salah. Periksa kembali 6 digit kode OTP undangan Anda.",
          });
        }

        const invitedReg = db
          .prepare(`
            SELECT * FROM registrations
            WHERE LOWER(email) = LOWER(?)
            ORDER BY id DESC
            LIMIT 1
          `)
          .get(email);
        if (!invitedReg) {
          return sendJson(res, 404, {
            code: "INVITE_NOT_FOUND",
            error: "Data pendaftaran undangan untuk email ini tidak ditemukan.",
          });
        }

        const passHash = hashAdminPassword(password);
        const nowIso = new Date(nowFn()).toISOString();
        let userId = null;

        db.exec("BEGIN IMMEDIATE");
        try {
          db.prepare("UPDATE otp_challenges SET verified_at = COALESCE(verified_at, ?), consumed_at = ? WHERE id = ?").run(
            nowIso,
            nowIso,
            challenge.id
          );
          const existingUser = db.prepare("SELECT * FROM participant_users WHERE LOWER(email) = LOWER(?)").get(email);
          if (existingUser) {
            db.prepare("UPDATE participant_users SET password_hash = ? WHERE id = ?").run(passHash, existingUser.id);
            userId = existingUser.id;
          } else {
            const ins = db
              .prepare(`
                INSERT INTO participant_users (
                  full_name, email, whatsapp, whatsapp_norm, identity_type, nim_instansi, organization, password_hash
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
              `)
              .run(
                invitedReg.full_name || "Peserta Undangan",
                email,
                invitedReg.whatsapp || "",
                invitedReg.whatsapp_norm || "",
                invitedReg.identity_type || "NIM",
                invitedReg.nim_instansi || "",
                invitedReg.organization || "",
                passHash
              );
            userId = Number(ins.lastInsertRowid);
          }

          db.prepare(`
            UPDATE registrations
            SET participant_user_id = ?, contact_verified_at = COALESCE(contact_verified_at, ?)
            WHERE LOWER(email) = LOWER(?)
          `).run(userId, nowIso, email);

          db.exec("COMMIT");
        } catch (err) {
          db.exec("ROLLBACK");
          throw err;
        }

        const activatedUser = db.prepare("SELECT * FROM participant_users WHERE id = ?").get(userId);
        const linkedCountRow = db
          .prepare("SELECT COUNT(*) AS cnt FROM registrations WHERE participant_user_id = ?")
          .get(userId);
        const token = createParticipantSession(userId);

        return sendJson(
          res,
          200,
          {
            message: `Aktivasi berhasil! Selamat datang, ${activatedUser.full_name}. ${linkedCountRow?.cnt || 0} tiket undangan terhubung.`,
            token,
            user: toPublicParticipantUser(activatedUser),
            linked_tickets_count: Number(linkedCountRow?.cnt || 0),
          },
          { "Cache-Control": "no-store" }
        );
      }

      if (pathname === "/api/participant/logout" && req.method === "POST") {
        const partSess = getParticipantSession(req);
        if (partSess) deleteParticipantSessionStmt.run(partSess.tokenHash);
        return sendJson(res, 200, { message: "Berhasil keluar dari akun peserta." }, { "Cache-Control": "no-store" });
      }

      if (pathname.startsWith("/api/participant/")) {
        const partSess = getParticipantSession(req);
        if (!partSess) {
          return sendJson(res, 401, { error: "Silakan masuk ke akun peserta QRious terlebih dahulu." }, { "Cache-Control": "no-store" });
        }

        if (pathname === "/api/participant/me" && req.method === "GET") {
          return sendJson(res, 200, { user: partSess.user }, { "Cache-Control": "no-store" });
        }

        if (pathname === "/api/participant/me" && req.method === "PUT") {
          const body = await readJsonBody(req);
          const fullName = String(body?.full_name ?? partSess.user.full_name).trim();
          const whatsapp = String(body?.whatsapp ?? partSess.user.whatsapp).trim();
          const waNorm = normalizeWhatsappKey(whatsapp);
          const identityType = String(body?.identity_type ?? partSess.user.identity_type).trim().toUpperCase();
          const nimInstansi = String(body?.nim_instansi ?? partSess.user.nim_instansi).trim();
          const organization = String(body?.organization ?? partSess.user.organization).trim();

          if (fullName.length < 3) {
            return sendJson(res, 400, { error: "Nama lengkap minimal 3 karakter." }, { "Cache-Control": "no-store" });
          }
          if (!/^(?:\+?62|0)8[1-9][0-9]{7,11}$/.test(whatsapp.replace(/[\s\-().]/g, ""))) {
            return sendJson(res, 400, { error: "Nomor WhatsApp Indonesia tidak valid." }, { "Cache-Control": "no-store" });
          }

          db.prepare(`
            UPDATE participant_users
            SET full_name = ?, whatsapp = ?, whatsapp_norm = ?, identity_type = ?, nim_instansi = ?, organization = ?
            WHERE id = ?
          `).run(fullName, whatsapp, waNorm, identityType, nimInstansi, organization, partSess.userId);
          const updated = db.prepare("SELECT * FROM participant_users WHERE id = ?").get(partSess.userId);
          return sendJson(res, 200, { message: "Profil akun berhasil diperbarui.", user: toPublicParticipantUser(updated) }, { "Cache-Control": "no-store" });
        }

        if (pathname === "/api/participant/me" && req.method === "DELETE") {
          db.exec("BEGIN TRANSACTION;");
          try {
            db.prepare("DELETE FROM participant_notes WHERE user_id = ?").run(partSess.userId);
            db.prepare("DELETE FROM participant_sessions WHERE user_id = ?").run(partSess.userId);
            db.prepare(`
              UPDATE registrations
              SET participant_user_id = NULL,
                  full_name = 'Peserta Dihapus',
                  email = 'deleted-' || id || '@anonymized.local',
                  whatsapp = '',
                  whatsapp_norm = '',
                  nim_instansi = '',
                  bio_networking = '',
                  selfie_image = NULL,
                  anonymized_at = datetime('now')
              WHERE participant_user_id = ?
            `).run(partSess.userId);
            db.prepare("DELETE FROM participant_users WHERE id = ?").run(partSess.userId);
            db.exec("COMMIT;");
          } catch (err) {
            try {
              db.exec("ROLLBACK;");
            } catch {
              // ignore rollback failure
            }
            throw err;
          }
          return sendJson(
            res,
            200,
            { message: "Akun peserta dan data pribadi berhasil dihapus permanen." },
            { "Cache-Control": "no-store" }
          );
        }

        // READ Participant's own tickets
        if (pathname === "/api/participant/tickets" && req.method === "GET") {
          const rows = db
            .prepare(`
              SELECT r.*, s.code AS seminar_code, s.title AS seminar_title, s.category AS seminar_category,
                     s.event_date AS seminar_date, s.location AS seminar_location,
                     s.speaker AS seminar_speaker, s.organizer AS seminar_organizer,
                     s.finished_at AS seminar_finished_at, s.certificate_release_mode AS certificate_release_mode,
                     s.require_questionnaire AS require_questionnaire, s.questionnaire_prompt AS questionnaire_prompt,
                     qr.submitted_at AS questionnaire_submitted_at
              FROM registrations r
              JOIN seminars s ON s.id = r.seminar_id
              LEFT JOIN questionnaire_responses qr ON qr.registration_id = r.id
              WHERE r.participant_user_id = ? OR LOWER(r.email) = LOWER(?)
              ORDER BY r.id DESC
            `)
            .all(partSess.userId, partSess.user.email);
          return sendJson(
            res,
            200,
            { tickets: rows.map((r) => toPublicRegistration(r, { maskSensitive: false })) },
            { "Cache-Control": "no-store" }
          );
        }

        // UPDATE / DELETE Participant's own ticket (before check-in HADIR)
        const partTicketMatch = pathname.match(/^\/api\/participant\/tickets\/([A-Za-z0-9-]+)$/);
        if (partTicketMatch && (req.method === "PUT" || req.method === "DELETE")) {
          const ticketCode = decodeURIComponent(partTicketMatch[1]).trim().toUpperCase();
          const owned = db
            .prepare(`
              SELECT r.*, s.org_id AS seminar_org_id
              FROM registrations r
              JOIN seminars s ON s.id = r.seminar_id
              WHERE UPPER(r.ticket_code) = ?
                AND (r.participant_user_id = ? OR LOWER(r.email) = LOWER(?))
            `)
            .get(ticketCode, partSess.userId, partSess.user.email);

          if (!owned) {
            return sendJson(res, 404, { error: "Tiket tidak ditemukan pada akun Anda." }, { "Cache-Control": "no-store" });
          }

          if (owned.ticket_status === "HADIR") {
            return sendJson(
              res,
              409,
              {
                code: "ALREADY_ATTENDED",
                error: req.method === "DELETE"
                  ? "Tiket yang sudah berstatus HADIR tidak dapat dibatalkan agar keabsahan presensi dan e-sertifikat tetap terjaga."
                  : "Data tiket yang sudah berstatus HADIR tidak dapat diubah lagi.",
              },
              { "Cache-Control": "no-store" }
            );
          }

          if (req.method === "PUT") {
            const body = await readJsonBody(req);
            const fullName = String(body?.full_name ?? owned.full_name).trim();
            const organization = String(body?.organization ?? owned.organization).trim();
            const bioNetworking = String(body?.bio_networking ?? owned.bio_networking).trim().slice(0, 220);
            const whatsapp = String(body?.whatsapp ?? owned.whatsapp).trim();
            const waNorm = normalizeWhatsappKey(whatsapp);
            const networkingOptIn = body?.networking_opt_in !== undefined ? (body.networking_opt_in ? 1 : 0) : owned.networking_opt_in;

            if (fullName.length < 3 || fullName.length > 100) {
              return sendJson(res, 400, { error: "Nama lengkap peserta harus 3–100 karakter." }, { "Cache-Control": "no-store" });
            }
            if (!/^(?:\+?62|0)8[1-9][0-9]{7,11}$/.test(whatsapp.replace(/[\s\-().]/g, ""))) {
              return sendJson(res, 400, { error: "Nomor WhatsApp Indonesia tidak valid." }, { "Cache-Control": "no-store" });
            }

            db.prepare(`
              UPDATE registrations
              SET full_name = ?, organization = ?, bio_networking = ?, whatsapp = ?, whatsapp_norm = ?, networking_opt_in = ?, participant_user_id = COALESCE(participant_user_id, ?)
              WHERE id = ?
            `).run(fullName, organization, bioNetworking, whatsapp, waNorm, networkingOptIn, partSess.userId, owned.id);

            const updated = getRegistrationJoinedStmt.get(owned.id);
            return sendJson(
              res,
              200,
              {
                message: `Data tiket ${ticketCode} berhasil diperbarui.`,
                ticket: toPublicRegistration(updated, { maskSensitive: false }),
              },
              { "Cache-Control": "no-store" }
            );
          }

          if (req.method === "DELETE") {
            db.prepare("DELETE FROM registrations WHERE id = ?").run(owned.id);
            broadcastAdminEvent(
              "attendance_update",
              { kind: "registration_cancelled", seminar_id: owned.seminar_id, ticket_code: owned.ticket_code, timestamp: new Date(nowFn()).toISOString() },
              owned.seminar_org_id
            );
            return sendJson(
              res,
              200,
              { message: `Pendaftaran tiket ${ticketCode} dibatalkan dan kuota kursi dikembalikan.` },
              { "Cache-Control": "no-store" }
            );
          }
        }

        // PARTICIPANT NOTES CRUD (/api/participant/notes)
        if (pathname === "/api/participant/notes" && req.method === "GET") {
          const q = (reqUrl.searchParams.get("q") || "").trim().toLowerCase();
          const like = `%${q}%`;
          const semIdParam = Number(reqUrl.searchParams.get("seminar_id") || 0);
          const rows = db
            .prepare(`
              SELECT n.*, COALESCE(s.title, n.seminar_title, '') AS resolved_seminar_title
              FROM participant_notes n
              LEFT JOIN seminars s ON s.id = n.seminar_id
              WHERE n.user_id = ?
                AND (? = 0 OR n.seminar_id = ?)
                AND (? = '' OR LOWER(n.title) LIKE ? OR LOWER(n.content) LIKE ? OR LOWER(COALESCE(s.title, n.seminar_title, '')) LIKE ?)
              ORDER BY n.is_pinned DESC, n.updated_at DESC, n.id DESC
            `)
            .all(partSess.userId, semIdParam, semIdParam, q, like, like, like)
            .map((r) => ({
              id: r.id,
              seminar_id: r.seminar_id ?? null,
              seminar_title: r.resolved_seminar_title || "",
              title: r.title,
              content: r.content,
              is_pinned: Number(r.is_pinned) === 1,
              created_at: r.created_at,
              updated_at: r.updated_at,
            }));
          return sendJson(res, 200, { notes: rows }, { "Cache-Control": "no-store" });
        }

        if (pathname === "/api/participant/notes" && req.method === "POST") {
          const body = await readJsonBody(req);
          const title = String(body?.title || "").trim();
          const content = String(body?.content || "").trim();
          const seminarId = body?.seminar_id ? Number(body.seminar_id) : null;
          const isPinned = body?.is_pinned ? 1 : 0;

          if (title.length < 2 || title.length > 120) {
            return sendJson(res, 400, { error: "Judul catatan wajib diisi (2–120 karakter)." }, { "Cache-Control": "no-store" });
          }
          if (content.length < 3 || content.length > 3000) {
            return sendJson(res, 400, { error: "Isi catatan minimal 3 karakter." }, { "Cache-Control": "no-store" });
          }

          let semTitle = String(body?.seminar_title || "").trim();
          let validSemId = null;
          if (seminarId && Number.isInteger(seminarId) && seminarId > 0) {
            const sem = db.prepare("SELECT id, title FROM seminars WHERE id = ?").get(seminarId);
            if (sem) {
              validSemId = sem.id;
              semTitle = sem.title;
            }
          }

          const info = db
            .prepare(`
              INSERT INTO participant_notes (user_id, seminar_id, seminar_title, title, content, is_pinned)
              VALUES (?, ?, ?, ?, ?, ?)
            `)
            .run(partSess.userId, validSemId, semTitle, title, content, isPinned);

          const created = db.prepare("SELECT * FROM participant_notes WHERE id = ?").get(Number(info.lastInsertRowid));
          return sendJson(
            res,
            201,
            {
              message: "Catatan seminar berhasil disimpan.",
              note: {
                id: created.id,
                seminar_id: created.seminar_id ?? null,
                seminar_title: created.seminar_title || "",
                title: created.title,
                content: created.content,
                is_pinned: Number(created.is_pinned) === 1,
                created_at: created.created_at,
                updated_at: created.updated_at,
              },
            },
            { "Cache-Control": "no-store" }
          );
        }

        const noteIdMatch = pathname.match(/^\/api\/participant\/notes\/(\d+)$/);
        if (noteIdMatch && req.method === "PUT") {
          const noteId = Number(noteIdMatch[1]);
          const existing = db.prepare("SELECT * FROM participant_notes WHERE id = ? AND user_id = ?").get(noteId, partSess.userId);
          if (!existing) {
            return sendJson(res, 404, { error: "Catatan tidak ditemukan." }, { "Cache-Control": "no-store" });
          }
          const body = await readJsonBody(req);
          const title = String(body?.title ?? existing.title).trim();
          const content = String(body?.content ?? existing.content).trim();
          const isPinned = body?.is_pinned !== undefined ? (body.is_pinned ? 1 : 0) : existing.is_pinned;
          let validSemId = existing.seminar_id;
          let semTitle = existing.seminar_title;
          if (body?.seminar_id !== undefined) {
            const parsedSem = body.seminar_id ? Number(body.seminar_id) : null;
            if (parsedSem && Number.isInteger(parsedSem) && parsedSem > 0) {
              const sem = db.prepare("SELECT id, title FROM seminars WHERE id = ?").get(parsedSem);
              if (sem) {
                validSemId = sem.id;
                semTitle = sem.title;
              }
            } else {
              validSemId = null;
              semTitle = String(body?.seminar_title || "").trim();
            }
          }

          if (title.length < 2 || title.length > 120) {
            return sendJson(res, 400, { error: "Judul catatan wajib diisi (2–120 karakter)." }, { "Cache-Control": "no-store" });
          }
          if (content.length < 3 || content.length > 3000) {
            return sendJson(res, 400, { error: "Isi catatan minimal 3 karakter." }, { "Cache-Control": "no-store" });
          }

          db.prepare(`
            UPDATE participant_notes
            SET seminar_id = ?, seminar_title = ?, title = ?, content = ?, is_pinned = ?, updated_at = datetime('now')
            WHERE id = ? AND user_id = ?
          `).run(validSemId, semTitle, title, content, isPinned, noteId, partSess.userId);

          const updated = db.prepare("SELECT * FROM participant_notes WHERE id = ?").get(noteId);
          return sendJson(
            res,
            200,
            {
              message: "Catatan berhasil diperbarui.",
              note: {
                id: updated.id,
                seminar_id: updated.seminar_id ?? null,
                seminar_title: updated.seminar_title || "",
                title: updated.title,
                content: updated.content,
                is_pinned: Number(updated.is_pinned) === 1,
                created_at: updated.created_at,
                updated_at: updated.updated_at,
              },
            },
            { "Cache-Control": "no-store" }
          );
        }

        if (noteIdMatch && req.method === "DELETE") {
          const noteId = Number(noteIdMatch[1]);
          const existing = db.prepare("SELECT id, title FROM participant_notes WHERE id = ? AND user_id = ?").get(noteId, partSess.userId);
          if (!existing) {
            return sendJson(res, 404, { error: "Catatan tidak ditemukan." }, { "Cache-Control": "no-store" });
          }
          db.prepare("DELETE FROM participant_notes WHERE id = ? AND user_id = ?").run(noteId, partSess.userId);
          return sendJson(res, 200, { message: `Catatan "${existing.title}" berhasil dihapus.` }, { "Cache-Control": "no-store" });
        }
      }

      // --- PUBLIC SEMINAR & REGISTRATION ROUTES ---
      if (pathname === "/api/seminars" && req.method === "GET") {
        const q = (reqUrl.searchParams.get("q") || "").trim().toLowerCase();
        const statusFilter = (reqUrl.searchParams.get("status") || "").trim().toUpperCase();
        const like = `%${q}%`;
        const pSess = getParticipantSession(req);
        const invitedSeminarIds = new Set();
        if (pSess) {
          const myRegs = db
            .prepare("SELECT DISTINCT seminar_id FROM registrations WHERE participant_user_id = ? OR LOWER(email) = LOWER(?)")
            .all(pSess.userId, pSess.user.email);
          for (const r of myRegs) invitedSeminarIds.add(Number(r.seminar_id));
        }
        let rows = listSeminarsStmt
          .all(q, like, like, like, like)
          .map(toPublicSeminar)
          .filter((s) => s.registration_mode !== "INVITE_ONLY" || invitedSeminarIds.has(Number(s.id)));
        if (statusFilter && ["OPEN", "SCHEDULED", "CLOSED"].includes(statusFilter)) {
          rows = rows.filter((s) => String(s.status || "").toUpperCase() === statusFilter);
        }
        return sendJson(res, 200, { seminars: rows });
      }

      // --- QRIOUS MOBILE: BROSUR EVENT AKAN HADIR (UPCOMING / SCHEDULED) ---
      if (pathname === "/api/brochures" && req.method === "GET") {
        const q = (reqUrl.searchParams.get("q") || "").trim().toLowerCase();
        const like = `%${q}%`;
        const pSess = getParticipantSession(req);
        const invitedSeminarIds = new Set();
        if (pSess) {
          const myRegs = db
            .prepare("SELECT DISTINCT seminar_id FROM registrations WHERE participant_user_id = ? OR LOWER(email) = LOWER(?)")
            .all(pSess.userId, pSess.user.email);
          for (const r of myRegs) invitedSeminarIds.add(Number(r.seminar_id));
        }
        const allRows = listSeminarsStmt
          .all(q, like, like, like, like)
          .map(toPublicSeminar)
          .filter((s) => s.registration_mode !== "INVITE_ONLY" || invitedSeminarIds.has(Number(s.id)));
        const brochures = allRows
          .filter((s) => s.status === "SCHEDULED" || Boolean(s.brochure_image))
          .sort((a, b) => {
            if (a.status === "SCHEDULED" && b.status !== "SCHEDULED") return -1;
            if (b.status === "SCHEDULED" && a.status !== "SCHEDULED") return 1;
            return a.id - b.id;
          });
        return sendJson(res, 200, { brochures });
      }

      const seminarMatch = pathname.match(/^\/api\/seminars\/(\d+)$/);
      if (seminarMatch && req.method === "GET") {
        const seminar = getSeminarStmt.get(Number(seminarMatch[1]));
        if (!seminar) {
          return sendJson(res, 404, { error: "Acara seminar tidak ditemukan." });
        }
        return sendJson(res, 200, { seminar: toPublicSeminar(seminar) });
      }

      // --- END-OF-SEMINAR QUESTIONNAIRE (CERTIFICATE RELEASE GATE) ---
      const questionnaireMatch = pathname.match(/^\/api\/seminars\/(\d+)\/questionnaire$/);
      if (questionnaireMatch && req.method === "GET") {
        const semId = Number(questionnaireMatch[1]);
        const seminar = getSeminarStmt.get(semId);
        if (!seminar) {
          return sendJson(res, 404, { code: "SEMINAR_NOT_FOUND", error: "Acara seminar tidak ditemukan." });
        }
        const ticketCode = (reqUrl.searchParams.get("ticket") || reqUrl.searchParams.get("ticket_code") || "")
          .trim()
          .toUpperCase();
        const existingResp = ticketCode
          ? db
              .prepare(`
                SELECT id, seminar_id, registration_id, ticket_code, rating, question_answer, feedback, submitted_at
                FROM questionnaire_responses
                WHERE seminar_id = ? AND UPPER(ticket_code) = ?
              `)
              .get(semId, ticketCode)
          : null;
        const mode = String(seminar.certificate_release_mode || "AFTER_FINISH").trim().toUpperCase();
        const reqSurvey = mode === "AFTER_FINISH_AND_SURVEY" || Number(seminar.require_questionnaire || 0) === 1;
        return sendJson(
          res,
          200,
          {
            seminar_id: seminar.id,
            seminar_title: seminar.title,
            finished: Boolean(seminar.finished_at),
            finished_at: seminar.finished_at || null,
            certificate_release_mode: mode,
            require_questionnaire: reqSurvey,
            prompt: seminar.questionnaire_prompt || DEFAULT_QUESTIONNAIRE_PROMPT,
            already_submitted: Boolean(existingResp),
            response: existingResp || null,
          },
          { "Cache-Control": "no-store" }
        );
      }

      if (questionnaireMatch && req.method === "POST") {
        const semId = Number(questionnaireMatch[1]);
        const seminar = getSeminarStmt.get(semId);
        if (!seminar) {
          return sendJson(res, 404, { code: "SEMINAR_NOT_FOUND", error: "Acara seminar tidak ditemukan." });
        }
        const body = await readJsonBody(req);
        const ticketCode = String(body?.ticket_code || "").trim().toUpperCase();
        const rating = Number(body?.rating);
        const questionAnswer = String(body?.question_answer || "").trim().slice(0, 2000);
        const feedback = String(body?.feedback || "").trim().slice(0, 2000);

        if (!ticketCode) {
          return sendJson(res, 400, { code: "MISSING_TICKET", error: "Kode tiket peserta wajib diisi." });
        }
        if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
          return sendJson(res, 400, {
            code: "INVALID_RATING",
            error: "Rating kepuasan seminar wajib berupa angka bulat 1 sampai 5.",
          });
        }

        const reg = db
          .prepare("SELECT * FROM registrations WHERE seminar_id = ? AND UPPER(ticket_code) = ?")
          .get(semId, ticketCode);
        if (!reg) {
          return sendJson(res, 404, {
            code: "TICKET_NOT_FOUND",
            error: "Tiket peserta tidak ditemukan pada seminar ini.",
          });
        }
        if (reg.ticket_status !== "HADIR") {
          return sendJson(res, 403, {
            code: "CERT_NOT_READY",
            error: "Kuesioner hanya dapat diisi oleh peserta yang sudah tercatat HADIR.",
          });
        }
        if (!seminar.finished_at) {
          return sendJson(res, 403, {
            code: "SEMINAR_NOT_FINISHED",
            error: "Seminar masih berlangsung. Kuesioner evaluasi baru dibuka setelah panitia menekan Selesaikan Seminar.",
          });
        }

        const nowIso = new Date(nowFn()).toISOString();
        db.prepare(`
          INSERT INTO questionnaire_responses (seminar_id, registration_id, ticket_code, rating, question_answer, feedback, submitted_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(registration_id) DO UPDATE SET
            rating = excluded.rating,
            question_answer = excluded.question_answer,
            feedback = excluded.feedback,
            submitted_at = excluded.submitted_at
        `).run(semId, reg.id, reg.ticket_code, rating, questionAnswer, feedback, nowIso);

        const updated = getRegistrationJoinedStmt.get(reg.id);
        const alreadySent = db
          .prepare(
            "SELECT id FROM whatsapp_dispatch_logs WHERE org_id = ? AND UPPER(ticket_code) = UPPER(?) AND message_type = 'E_CERTIFICATE' LIMIT 1"
          )
          .get(updated.seminar_org_id || 1, updated.ticket_code);

        let certDispatch = null;
        if (!alreadySent && computeCertificateGate(updated).unlocked) {
          const proto = isRequestHttps(req, trustProxy) ? "https" : "http";
          const baseOrigin = req.headers.host ? `${proto}://${req.headers.host}` : "";
          const semOrg = getOrgByIdStmt.get(updated.seminar_org_id || 1);
          try {
            certDispatch = await dispatchCertificateWhatsApp(db, updated, {
              baseUrl: baseOrigin,
              org_id: updated.seminar_org_id || 1,
              allow_live: isPremiumPlan(semOrg?.plan),
            });
          } catch {
            certDispatch = null;
          }
        }

        broadcastAdminEvent(
          "attendance_update",
          {
            kind: "questionnaire_submitted",
            seminar_id: updated.seminar_id,
            ticket_code: updated.ticket_code,
            rating,
            timestamp: nowIso,
          },
          updated.seminar_org_id || 1
        );

        return sendJson(
          res,
          201,
          {
            message: "Terima kasih! Kuesioner tersimpan dan E-Sertifikat Anda kini terbuka.",
            certificate_unlocked: true,
            certificate_url: `/api/certificates/${encodeURIComponent(updated.ticket_code)}`,
            certificate_pdf_url: `/api/certificates/${encodeURIComponent(updated.ticket_code)}?format=pdf`,
            certificate_dispatch: certDispatch?.log || null,
            registration: toPublicRegistration(updated, { maskSensitive: false }),
          },
          { "Cache-Control": "no-store" }
        );
      }

      // --- US-06: MICRO-NETWORKING PROFIL SINGKAT PESERTA (PRIVACY-SAFE) ---
      const netMatch = pathname.match(/^\/api\/seminars\/(\d+)\/networking$/);
      if (netMatch && req.method === "GET") {
        const semId = Number(netMatch[1]);
        const seminar = getSeminarStmt.get(semId);
        if (!seminar) {
          return sendJson(res, 404, { error: "Acara seminar tidak ditemukan." });
        }
        const q = (reqUrl.searchParams.get("q") || "").trim().toLowerCase();
        const like = `%${q}%`;
        const profiles = db
          .prepare(`
            SELECT id, full_name, identity_type, organization, bio_networking, ticket_status, created_at
            FROM registrations
            WHERE seminar_id = ?
              AND networking_opt_in = 1
              AND ticket_status != 'BATAL'
              AND (? = '' OR LOWER(full_name) LIKE ? OR LOWER(organization) LIKE ? OR LOWER(bio_networking) LIKE ?)
            ORDER BY CASE WHEN ticket_status = 'HADIR' THEN 0 ELSE 1 END, id DESC
            LIMIT 100
          `)
          .all(semId, q, like, like, like);
        return sendJson(res, 200, {
          seminar_id: semId,
          seminar_title: seminar.title,
          total_profiles: profiles.length,
          profiles,
        });
      }

      if (pathname === "/api/registrations" && req.method === "GET") {
        const singleTicket = (reqUrl.searchParams.get("ticket") || "").trim().toUpperCase();
        const multiTicketsRaw = (reqUrl.searchParams.get("tickets") || "").trim().toUpperCase();
        const ticketCodes = [];
        if (singleTicket) ticketCodes.push(singleTicket);
        if (multiTicketsRaw) {
          for (const part of multiTicketsRaw.split(",")) {
            const clean = part.trim();
            if (clean && !ticketCodes.includes(clean)) ticketCodes.push(clean);
            if (ticketCodes.length >= 20) break;
          }
        }

        const validCodes = ticketCodes.filter((c) => /^[A-Z0-9-]{4,32}$/.test(c));
        if (!validCodes.length) {
          return sendJson(
            res,
            400,
            {
              code: "TICKET_REQUIRED",
              error: "Masukkan kode tiket peserta (contoh: PRS-SEM26-XXXX) untuk mengakses kartu tiket Anda.",
            },
            { "Cache-Control": "no-store" }
          );
        }

        const placeholders = validCodes.map(() => "?").join(", ");
        const rows = db
          .prepare(`
            SELECT r.*, s.code AS seminar_code, s.title AS seminar_title, s.category AS seminar_category,
                   s.event_date AS seminar_date, s.location AS seminar_location,
                   s.speaker AS seminar_speaker, s.organizer AS seminar_organizer,
                   s.finished_at AS seminar_finished_at, s.certificate_release_mode AS certificate_release_mode,
                   s.require_questionnaire AS require_questionnaire, s.questionnaire_prompt AS questionnaire_prompt,
                   qr.submitted_at AS questionnaire_submitted_at
            FROM registrations r
            JOIN seminars s ON s.id = r.seminar_id
            LEFT JOIN questionnaire_responses qr ON qr.registration_id = r.id
            WHERE UPPER(r.ticket_code) IN (${placeholders})
            ORDER BY r.id DESC
          `)
          .all(...validCodes);

        return sendJson(
          res,
          200,
          { registrations: rows.map((r) => toPublicRegistration(r, { maskSensitive: true })) },
          { "Cache-Control": "no-store" }
        );
      }

      // --- US-07: VERIFIKASI OTP (MODE TERBUKA & AKSES UNDANGAN) + KLAIM LINK SEKALI PAKAI ---
      if (pathname === "/api/otp/request" && req.method === "POST") {
        if (enforceRateLimit(res, req, otpReqLimiter, "Terlalu banyak permintaan kode OTP. Tunggu beberapa menit sebelum meminta ulang.")) {
          return;
        }
        const body = await readJsonBody(req);
        const seminarId = Number(body?.seminar_id);
        const purpose = String(body?.purpose || "REGISTER_OPEN").trim().toUpperCase();
        const email = String(body?.email || "").trim().toLowerCase();
        const whatsapp = String(body?.whatsapp || "").trim();
        const waNorm = normalizeWhatsappKey(whatsapp);
        const channel = String(body?.channel || (email ? "EMAIL" : "WHATSAPP")).trim().toUpperCase();

        if (!Number.isInteger(seminarId) || seminarId <= 0) {
          return sendJson(res, 400, { code: "INVALID_SEMINAR", error: "Pilih seminar yang valid terlebih dahulu." });
        }
        const seminar = getSeminarStmt.get(seminarId);
        if (!seminar) {
          return sendJson(res, 404, { code: "SEMINAR_NOT_FOUND", error: "Acara seminar tidak ditemukan." });
        }
        if (seminar.status === "CLOSED") {
          return sendJson(res, 400, { code: "SEMINAR_CLOSED", error: "Seminar ini sudah ditutup." });
        }

        if (purpose === "INVITE_ACCESS") {
          if (!email && !waNorm) {
            return sendJson(res, 400, {
              code: "CONTACT_REQUIRED",
              error: "Masukkan Email atau Nomor WhatsApp yang terdaftar pada daftar undangan panitia.",
            });
          }
          const invited = db
            .prepare(`
              SELECT * FROM registrations
              WHERE seminar_id = ? AND ticket_status != 'BATAL'
                AND ((? != '' AND LOWER(email) = LOWER(?)) OR (? != '' AND whatsapp_norm = ?))
              LIMIT 1
            `)
            .get(seminarId, email, email, waNorm, waNorm);

          if (!invited) {
            return sendJson(res, 404, {
              code: "INVITE_NOT_FOUND",
              error: "Email atau nomor WhatsApp Anda tidak ditemukan pada daftar undangan seminar ini. Hubungi panitia.",
            });
          }

          const { challenge, smtpConfigured } = await createOtpChallenge(
            db,
            {
              seminar_id: seminarId,
              seminar_title: seminar.title,
              purpose: "INVITE_ACCESS",
              channel,
              email: invited.email,
              whatsapp: invited.whatsapp,
              recipient_name: invited.full_name,
              ticket_code: invited.ticket_code,
            },
            nowFn(),
            { demoMode, allowLiveSmtp: isPremiumPlan(seminar.org_plan) }
          );

          broadcastAdminEvent(
            "otp_update",
            {
              kind: "otp_request",
              seminar_id: seminarId,
              purpose: "INVITE_ACCESS",
              recipient: invited.email || invited.whatsapp,
              timestamp: new Date(nowFn()).toISOString(),
            },
            seminar.org_id
          );

          return sendJson(res, 200, {
            message: smtpConfigured && challenge.delivery_mode === "smtp_live"
              ? `Kode OTP 6 digit telah dikirim ke email ${maskEmail(invited.email)}.`
              : demoMode
                ? `Kode OTP undangan telah diterbitkan (${challenge.delivery_status}). Untuk demo, lihat kode OTP di Panel Simulasi Admin.`
                : `Kode OTP undangan telah diterbitkan (${challenge.delivery_status}). Periksa email/WhatsApp terdaftar Anda.`,
            challenge_id: challenge.id,
            purpose: challenge.purpose,
            delivery_mode: challenge.delivery_mode,
            delivery_status: challenge.delivery_status,
            delivery_detail: challenge.delivery_detail,
            expires_at: challenge.expires_at,
          });
        }

        // Default: REGISTER_OPEN
        if (seminar.registration_mode === "INVITE_ONLY") {
          return sendJson(res, 403, {
            code: "INVITE_ONLY",
            error: "Seminar ini menggunakan Mode Tertutup (Khusus Undangan). Pendaftaran publik ditutup.",
          });
        }
        if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
          return sendJson(res, 400, { code: "INVALID_EMAIL", error: "Masukkan format email aktif yang valid untuk menerima OTP." });
        }
        if (whatsapp && !/^(?:\+?62|0)8[1-9][0-9]{7,11}$/.test(whatsapp.replace(/[\s\-().]/g, ""))) {
          return sendJson(res, 400, { code: "INVALID_WA", error: "Format nomor WhatsApp Indonesia tidak valid." });
        }

        const dup = db
          .prepare(`
            SELECT id, ticket_code FROM registrations
            WHERE seminar_id = ? AND (LOWER(email) = LOWER(?) OR (? != '' AND whatsapp_norm = ?))
          `)
          .get(seminarId, email, waNorm, waNorm);
        if (dup) {
          return sendJson(res, 409, {
            code: "DUPLICATE_CONTACT",
            error: `Email atau nomor WhatsApp tersebut sudah terdaftar pada seminar ini (Tiket: ${dup.ticket_code}).`,
            existing_ticket: dup.ticket_code,
          });
        }

        const { challenge, smtpConfigured } = await createOtpChallenge(
          db,
          {
            seminar_id: seminarId,
            seminar_title: seminar.title,
            purpose: "REGISTER_OPEN",
            channel,
            email,
            whatsapp,
            recipient_name: String(body?.full_name || "").trim(),
          },
          nowFn(),
          { demoMode, allowLiveSmtp: isPremiumPlan(seminar.org_plan) }
        );

        broadcastAdminEvent(
          "otp_update",
          {
            kind: "otp_request",
            seminar_id: seminarId,
            purpose: "REGISTER_OPEN",
            recipient: email,
            timestamp: new Date(nowFn()).toISOString(),
          },
          seminar.org_id
        );

        return sendJson(res, 200, {
          message: smtpConfigured && challenge.delivery_mode === "smtp_live"
            ? `Kode OTP 6 digit telah dikirim ke email ${maskEmail(email)}.`
            : demoMode
              ? `Kode OTP 6 digit telah dibuat (${challenge.delivery_status}). Untuk demo, lihat kode OTP di layar Dashboard Admin.`
              : `Kode OTP 6 digit telah dibuat (${challenge.delivery_status}). Periksa kotak masuk email Anda.`,
          challenge_id: challenge.id,
          purpose: challenge.purpose,
          delivery_mode: challenge.delivery_mode,
          delivery_status: challenge.delivery_status,
          delivery_detail: challenge.delivery_detail,
          expires_at: challenge.expires_at,
        });
      }

      if (pathname === "/api/otp/verify" && req.method === "POST") {
        if (enforceRateLimit(res, req, otpVerifyLimiter, "Terlalu banyak percobaan verifikasi OTP. Tunggu beberapa menit.")) {
          return;
        }
        const body = await readJsonBody(req);
        const seminarId = Number(body?.seminar_id);
        const purpose = String(body?.purpose || "REGISTER_OPEN").trim().toUpperCase();
        const result = verifyOtpChallenge(db, { ...body, seminar_id: seminarId, purpose }, nowFn());
        if (!result.valid) {
          return sendJson(res, result.status, { code: result.code, error: result.error });
        }

        if (purpose === "INVITE_ACCESS") {
          const ch = result.challenge;
          const reg = db
            .prepare(`
              SELECT id FROM registrations
              WHERE seminar_id = ?
                AND (
                  (? != '' AND UPPER(ticket_code) = UPPER(?))
                  OR (? != '' AND LOWER(email) = LOWER(?))
                  OR (? != '' AND whatsapp_norm = ?)
                )
              LIMIT 1
            `)
            .get(seminarId, ch.ticket_code, ch.ticket_code, ch.recipient_email, ch.recipient_email, ch.recipient_wa, ch.recipient_wa);

          if (!reg) {
            return sendJson(res, 404, { code: "INVITE_NOT_FOUND", error: "Data tiket undangan tidak ditemukan." });
          }

          db.prepare("UPDATE registrations SET contact_verified_at = COALESCE(contact_verified_at, ?) WHERE id = ?").run(
            result.verified_at,
            reg.id
          );
          db.prepare("UPDATE otp_challenges SET consumed_at = ? WHERE id = ?").run(result.verified_at, ch.id);
          const joined = getRegistrationJoinedStmt.get(reg.id);

          broadcastAdminEvent("otp_update", {
            kind: "invite_otp_verified",
            seminar_id: seminarId,
            ticket_code: joined.ticket_code,
            timestamp: result.verified_at,
          });

          return sendJson(res, 200, {
            verified: true,
            purpose: "INVITE_ACCESS",
            message: `Verifikasi OTP berhasil! Tiket undangan ${joined.ticket_code} siap digunakan untuk check-in.`,
            registration: toPublicRegistration(joined, { maskSensitive: false }),
          });
        }

        broadcastAdminEvent("otp_update", {
          kind: "register_otp_verified",
          seminar_id: seminarId,
          recipient: result.challenge.recipient_email,
          timestamp: result.verified_at,
        });

        return sendJson(res, 200, {
          verified: true,
          purpose: "REGISTER_OPEN",
          verification_token: result.verification_token,
          verified_at: result.verified_at,
          message: "Kode OTP terverifikasi! Silakan klik Simpan Identitas untuk menerbitkan tiket QR.",
        });
      }

      if (pathname === "/api/invitations/claim" && req.method === "POST") {
        if (enforceRateLimit(res, req, inviteClaimLimiter, "Terlalu banyak percobaan klaim undangan. Coba lagi beberapa menit lagi.")) {
          return;
        }
        const body = await readJsonBody(req);
        const inviteToken = String(body?.invite_token || body?.token || "").trim().toUpperCase();
        if (!inviteToken) {
          return sendJson(res, 400, { code: "MISSING_TOKEN", error: "Token tautan undangan wajib diisi." });
        }

        const reg = db
          .prepare("SELECT * FROM registrations WHERE UPPER(invite_token) = ?")
          .get(inviteToken);
        if (!reg) {
          return sendJson(res, 404, {
            code: "INVITE_TOKEN_INVALID",
            error: "Tautan login sekali pakai tidak valid atau tidak ditemukan.",
          });
        }
        if (reg.invite_token_used_at) {
          return sendJson(res, 410, {
            code: "INVITE_LINK_USED",
            error: `Tautan login sekali pakai ini sudah pernah digunakan pada ${reg.invite_token_used_at}. Gunakan verifikasi OTP untuk membuka tiket kembali.`,
          });
        }

        const nowIso = new Date(nowFn()).toISOString();
        const upd = db
          .prepare(`
            UPDATE registrations
            SET invite_token_used_at = ?,
                contact_verified_at = COALESCE(contact_verified_at, ?)
            WHERE id = ? AND invite_token_used_at IS NULL
          `)
          .run(nowIso, nowIso, reg.id);

        if (upd.changes === 0) {
          return sendJson(res, 410, {
            code: "INVITE_LINK_USED",
            error: "Tautan login sekali pakai sudah digunakan.",
          });
        }

        const joined = getRegistrationJoinedStmt.get(reg.id);
        broadcastAdminEvent(
          "otp_update",
          {
            kind: "invite_link_claimed",
            seminar_id: joined.seminar_id,
            ticket_code: joined.ticket_code,
            timestamp: nowIso,
          },
          joined.seminar_org_id
        );

        return sendJson(res, 200, {
          claimed: true,
          message: `Tautan sekali pakai valid! Tiket undangan ${joined.ticket_code} (${joined.full_name}) berhasil diklaim.`,
          registration: toPublicRegistration(joined, { maskSensitive: false }),
        });
      }

      if (pathname === "/api/registrations" && req.method === "POST") {
        if (enforceRateLimit(res, req, registerLimiter, "Terlalu banyak permintaan pendaftaran dari alamat ini. Tunggu beberapa menit.")) {
          return;
        }
        const body = await readJsonBody(req);
        const requestedSemId = Number(body?.seminar_id);
        const seminar = Number.isInteger(requestedSemId) && requestedSemId > 0 ? getSeminarStmt.get(requestedSemId) : null;

        if (seminar && seminar.status === "CLOSED") {
          return sendJson(res, 400, { error: "Pendaftaran seminar ini sudah ditutup." });
        }
        if (seminar && seminar.registration_mode === "INVITE_ONLY") {
          return sendJson(res, 403, {
            code: "INVITE_ONLY",
            error:
              "Seminar ini menggunakan Mode Tertutup (Khusus Undangan). Pendaftaran publik ditutup; silakan gunakan tautan sekali pakai atau verifikasi OTP undangan dari panitia.",
          });
        }

        if (body?.pdp_consent === false) {
          return sendJson(res, 400, {
            code: "PDP_CONSENT_REQUIRED",
            error: "Anda wajib menyetujui persetujuan pemrosesan data pribadi sesuai UU PDP No. 27/2022 sebelum mendaftar.",
            fields: { pdp_consent: "Persetujuan Kebijakan Privasi (UU PDP) wajib dicentang." },
          });
        }

        const identityPolicy = seminar?.identity_policy || "REQUIRED";
        const check = validateRegistrationInput(body, { identityPolicy });
        if (!check.valid) {
          return sendJson(res, 400, {
            error: "Data pendaftaran belum valid. Periksa kolom yang ditandai.",
            fields: check.errors,
          });
        }

        const {
          seminar_id,
          full_name,
          identity_type,
          nim_instansi,
          organization,
          bio_networking,
          networking_opt_in,
          email,
          whatsapp,
          whatsapp_norm,
        } = check.data;

        if (!seminar) {
          return sendJson(res, 404, { error: "Acara seminar tidak ditemukan." });
        }
        if (seminar.registered_count >= seminar.quota) {
          return sendJson(res, 409, { error: "Kuota peserta seminar sudah penuh." });
        }

        // US-07 AC7: Validasi duplikat utama berdasarkan Email & Nomor WhatsApp terverifikasi
        const dupContact = db
          .prepare(`
            SELECT id, ticket_code, email, whatsapp_norm FROM registrations
            WHERE seminar_id = ?
              AND (LOWER(email) = LOWER(?) OR (? != '' AND whatsapp_norm = ?))
          `)
          .get(seminar_id, email, whatsapp_norm, whatsapp_norm);

        if (dupContact) {
          return sendJson(res, 409, {
            code: "DUPLICATE_CONTACT",
            error: `Peserta dengan Email atau Nomor WhatsApp tersebut sudah terdaftar pada seminar ini (Tiket: ${dupContact.ticket_code}).`,
            existing_ticket: dupContact.ticket_code,
          });
        }

        // Cek duplikat Nomor Identitas hanya jika kebijakan REQUIRED dan terisi
        if (identityPolicy === "REQUIRED" && nim_instansi) {
          const dupId = db
            .prepare(`
              SELECT id, ticket_code FROM registrations
              WHERE seminar_id = ? AND LOWER(nim_instansi) = LOWER(?) AND nim_instansi != ''
            `)
            .get(seminar_id, nim_instansi);
          if (dupId) {
            return sendJson(res, 409, {
              code: "DUPLICATE_IDENTITY",
              error: `Peserta dengan Nomor Identitas tersebut sudah terdaftar (Tiket: ${dupId.ticket_code}).`,
              existing_ticket: dupId.ticket_code,
            });
          }
        }

        // US-07 AC3: Verifikasi OTP untuk Mode Terbuka bila seminar mewajibkan OTP
        let contactVerifiedAt = null;
        const otpVerificationToken = String(body?.otp_verification_token || "").trim();
        if (seminar.require_otp === 1) {
          const verifiedOtp = consumeVerifiedOtpToken(
            db,
            { seminarId: seminar_id, email, whatsapp, verificationToken: otpVerificationToken },
            nowFn()
          );
          if (!verifiedOtp) {
            return sendJson(res, 403, {
              code: "OTP_REQUIRED",
              error: "Seminar ini mewajibkan verifikasi OTP ke Email/WhatsApp sebelum tiket QR diterbitkan. Klik Kirim OTP lalu verifikasi kode terlebih dahulu.",
            });
          }
          contactVerifiedAt = verifiedOtp.verified_at || new Date(nowFn()).toISOString();
        } else if (otpVerificationToken) {
          const verifiedOtp = consumeVerifiedOtpToken(
            db,
            { seminarId: seminar_id, email, whatsapp, verificationToken: otpVerificationToken },
            nowFn()
          );
          if (verifiedOtp) contactVerifiedAt = verifiedOtp.verified_at || new Date(nowFn()).toISOString();
        }

        let ticketCode = generateTicketCode(seminar.code);
        while (db.prepare("SELECT 1 FROM registrations WHERE ticket_code = ?").get(ticketCode)) {
          ticketCode = generateTicketCode(seminar.code);
        }
        const ticketHash = generateTicketHash(seminar_id, ticketCode, email);

        const pdpConsentAt = body?.pdp_consent === true ? new Date(nowFn()).toISOString() : null;
        const participantSess = getParticipantSession(req);
        const participantUserId = participantSess?.userId ?? null;
        const info = db
          .prepare(`
            INSERT INTO registrations (
              ticket_code, ticket_hash, seminar_id, full_name, identity_type, nim_instansi,
              organization, bio_networking, networking_opt_in, email, whatsapp, whatsapp_norm,
              contact_verified_at, pdp_consent_at, participant_user_id, registration_source, ticket_status
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PUBLIC', 'TERDAFTAR')
          `)
          .run(
            ticketCode,
            ticketHash,
            seminar_id,
            full_name,
            identity_type,
            nim_instansi,
            organization,
            bio_networking,
            networking_opt_in,
            email,
            whatsapp,
            whatsapp_norm,
            contactVerifiedAt,
            pdpConsentAt,
            participantUserId
          );

        const created = getRegistrationJoinedStmt.get(Number(info.lastInsertRowid));
        broadcastAdminEvent(
          "attendance_update",
          {
            kind: "registration",
            seminar_id: created.seminar_id,
            ticket_code: created.ticket_code,
            full_name: created.full_name,
            ticket_status: created.ticket_status,
            timestamp: new Date(nowFn()).toISOString(),
          },
          created.seminar_org_id
        );
        return sendJson(res, 201, {
          message: contactVerifiedAt
            ? "Pendaftaran terverifikasi OTP berhasil disimpan ke database!"
            : "Pendaftaran berhasil disimpan ke database!",
          registration: toPublicRegistration(created, { maskSensitive: false }),
        });
      }

      // --- EDLINK ATTENDANCE SCAN: 10-SECOND ROTATING QR + GPS GEOFENCING + DEVICE BINDING + OPTIONAL SELFIE ---
      if (pathname === "/api/attendance/scan" && req.method === "POST") {
        if (enforceRateLimit(res, req, scanLimiter, "Terlalu banyak percobaan scan presensi. Tunggu beberapa saat lalu coba lagi.")) {
          return;
        }
        const body = await readJsonBody(req, 1024 * 1024);
        const rawQrToken = String(body?.qr_token || body?.session_code || "").trim().toUpperCase();
        const ticketCode = String(body?.ticket_code || "").trim().toUpperCase();
        const userLat = body?.latitude !== undefined && body?.latitude !== null && body?.latitude !== "" ? Number(body.latitude) : NaN;
        const userLng = body?.longitude !== undefined && body?.longitude !== null && body?.longitude !== "" ? Number(body.longitude) : NaN;
        const deviceId = String(body?.device_id || "").trim().slice(0, 80);
        const rawSelfie = body?.selfie_image || "";

        const scannedSemCode = rawQrToken ? rawQrToken.split(".")[0].trim() : "";
        const scannedSeminar = scannedSemCode
          ? db
              .prepare(`
                SELECT s.*,
                  COALESCE((SELECT COUNT(*) FROM registrations r WHERE r.seminar_id = s.id AND r.ticket_status != 'BATAL'), 0) AS registered_count,
                  COALESCE((SELECT COUNT(*) FROM registrations r WHERE r.seminar_id = s.id AND r.ticket_status = 'HADIR'), 0) AS attended_count
                FROM seminars s WHERE UPPER(s.code) = ?
              `)
              .get(scannedSemCode)
          : null;

        if (!rawQrToken) {
          return sendJson(res, 400, {
            code: "MISSING_FIELDS",
            error: "Token QR dinamis dari proyektor seminar wajib diisi.",
          });
        }

        // Jika peserta langsung scan QR acara tanpa mengisi Form Identitas (belum punya kode tiket)
        if (!ticketCode) {
          if (scannedSeminar) {
            return sendJson(res, 428, {
              code: "IDENTITY_REQUIRED",
              error:
                scannedSeminar.registration_mode === "INVITE_ONLY"
                  ? `Seminar "${scannedSeminar.title}" khusus undangan (Mode Tertutup). Silakan klaim tiket undangan Anda via tautan sekali pakai atau OTP terlebih dahulu.`
                  : `Anda belum mengisi Form Identitas untuk acara "${scannedSeminar.title}". Silakan isi Form Identitas terlebih dahulu agar mendapatkan kode tiket peserta.`,
              seminar: toPublicSeminar(scannedSeminar),
            });
          }
          return sendJson(res, 400, {
            code: "MISSING_FIELDS",
            error: "Kode tiket peserta wajib diisi atau pindai QR seminar yang valid.",
          });
        }

        const reg = db
          .prepare(`
            SELECT r.*, s.code AS seminar_code, s.qr_secret AS seminar_qr_secret,
                   s.title AS seminar_title, s.event_date AS seminar_date, s.location AS seminar_location,
                   s.latitude AS seminar_latitude, s.longitude AS seminar_longitude, s.radius_meters AS seminar_radius_meters,
                   s.require_selfie AS seminar_require_selfie, s.registration_mode AS seminar_registration_mode
            FROM registrations r JOIN seminars s ON s.id = r.seminar_id
            WHERE UPPER(r.ticket_code) = ?
          `)
          .get(ticketCode);

        if (!reg) {
          if (scannedSeminar) {
            return sendJson(res, 428, {
              code: "IDENTITY_REQUIRED",
              error: `Tiket ${ticketCode} tidak ditemukan. Silakan isi Form Identitas untuk acara "${scannedSeminar.title}" terlebih dahulu.`,
              seminar: toPublicSeminar(scannedSeminar),
            });
          }
          return sendJson(res, 404, { code: "TICKET_NOT_FOUND", error: `Tiket ${ticketCode} tidak ditemukan.` });
        }

        // Jika tiket milik seminar lain, sementara peserta memindai QR seminar valid lainnya -> arahkan isi Form Identitas seminar yang dipindai!
        if (scannedSeminar && scannedSeminar.id !== reg.seminar_id) {
          return sendJson(res, 428, {
            code: "IDENTITY_REQUIRED",
            error: `Anda belum terdaftar di acara "${scannedSeminar.title}" (tiket Anda milik "${reg.seminar_title}"). Silakan isi Form Identitas untuk acara ini terlebih dahulu.`,
            seminar: toPublicSeminar(scannedSeminar),
          });
        }

        const seminarObj = {
          id: reg.seminar_id,
          code: reg.seminar_code,
          qr_secret: reg.seminar_qr_secret,
        };

        // 1. Verifikasi Token QR Dinamis (berubah tiap 10 detik; QR lama langsung invalid!)
        const qrCheck = verifyDynamicSessionToken(seminarObj, rawQrToken, nowFn());
        if (!qrCheck.valid) {
          const status = qrCheck.code === "QR_EXPIRED" ? 410 : 400;
          insertAuditStmt.run(
            reg.seminar_id,
            ticketCode,
            qrCheck.code,
            null,
            Number.isFinite(userLat) ? userLat : null,
            Number.isFinite(userLng) ? userLng : null,
            qrCheck.message
          );
          return sendJson(res, status, {
            code: qrCheck.code,
            error: qrCheck.message,
            can_retry_latest_qr: true,
          });
        }

        // 1.5. Validasi Anti-Duplikat Check-In (US-03): QR/Tiket sudah pernah check-in -> 409 Conflict
        if (reg.ticket_status === "HADIR") {
          const msg = `Duplikat ditolak! Tiket ${ticketCode} (${reg.full_name}) sudah tercatat HADIR pada ${reg.attended_at || "-"}.`;
          insertAuditStmt.run(
            reg.seminar_id,
            ticketCode,
            "DUPLICATE_CHECKIN",
            null,
            Number.isFinite(userLat) ? userLat : null,
            Number.isFinite(userLng) ? userLng : null,
            msg
          );
          return sendJson(res, 409, {
            code: "DUPLICATE_CHECKIN",
            error: msg,
            attended_at: reg.attended_at,
            registration: toPublicRegistration(getRegistrationJoinedStmt.get(reg.id), { maskSensitive: true }),
          });
        }

        // 2. Verifikasi Lokasi GPS Geofencing (EdLink Location Tracking)
        if (!Number.isFinite(userLat) || !Number.isFinite(userLng) || userLat < -90 || userLat > 90 || userLng < -180 || userLng > 180) {
          const msg = "Lokasi GPS wajib aktif untuk memverifikasi bahwa Anda berada di area seminar.";
          insertAuditStmt.run(reg.seminar_id, ticketCode, "GPS_REQUIRED", null, null, null, msg);
          return sendJson(res, 400, { code: "GPS_REQUIRED", error: msg });
        }

        const distanceMeters = haversineDistanceMeters(userLat, userLng, reg.seminar_latitude, reg.seminar_longitude);
        const roundedDist = Math.round(distanceMeters);
        if (distanceMeters > reg.seminar_radius_meters) {
          const msg = `Absensi invalid (Di Luar Area Seminar)! Jarak Anda ${roundedDist}m dari ${reg.seminar_location} (maksimal radius ${reg.seminar_radius_meters}m).`;
          insertAuditStmt.run(reg.seminar_id, ticketCode, "OUT_OF_RANGE", roundedDist, userLat, userLng, msg);
          return sendJson(res, 403, {
            code: "OUT_OF_RANGE",
            error: msg,
            distance_m: roundedDist,
            max_radius_m: reg.seminar_radius_meters,
          });
        }

        // 2.5. Kunci Perangkat Anti-Joki (Device Binding: 1 perangkat = 1 peserta per seminar!)
        if (deviceId) {
          const usedByOther = db
            .prepare(`
              SELECT id, ticket_code, full_name
              FROM registrations
              WHERE seminar_id = ? AND device_id = ? AND ticket_status = 'HADIR' AND id != ?
            `)
            .get(reg.seminar_id, deviceId, reg.id);
          if (usedByOther) {
            const msg = `Absensi ditolak (Kunci Perangkat Anti-Joki)! Perangkat ini sudah digunakan untuk presensi peserta lain (${usedByOther.ticket_code}) pada seminar ini.`;
            insertAuditStmt.run(reg.seminar_id, ticketCode, "DEVICE_LOCKED", roundedDist, userLat, userLng, msg);
            return sendJson(res, 403, {
              code: "DEVICE_LOCKED",
              error: msg,
              locked_ticket: usedByOther.ticket_code,
            });
          }
        }

        // 2.6. US-07 AC5 + UU PDP: Validasi Selfie Check-In & Persetujuan Biometrik
        let validatedSelfie = null;
        if (rawSelfie) {
          if (body?.selfie_consent === false) {
            return sendJson(res, 400, {
              code: "SELFIE_CONSENT_REQUIRED",
              error: "Anda wajib menyetujui persetujuan pengambilan foto wajah (UU PDP No. 27/2022) sebelum mengirim selfie.",
            });
          }
          const selfieCheck = validateSelfieImageDataUrl(rawSelfie);
          if (!selfieCheck.valid) {
            return sendJson(res, 400, { code: "INVALID_SELFIE", error: selfieCheck.error });
          }
          validatedSelfie = selfieCheck.dataUrl;
        } else if (reg.seminar_require_selfie === 1) {
          const msg = `Seminar "${reg.seminar_title}" mewajibkan foto selfie saat check-in untuk pencegahan joki fisik. Ambil foto selfie terlebih dahulu lalu kirim ulang presensi.`;
          insertAuditStmt.run(reg.seminar_id, ticketCode, "SELFIE_REQUIRED", roundedDist, userLat, userLng, msg);
          return sendJson(res, 400, {
            code: "SELFIE_REQUIRED",
            error: msg,
            require_selfie: true,
          });
        }

        // 3. Valid QR (slot 10 detik aktif) + Dalam Area Geofence + Device Unik (+ Selfie) -> Catat HADIR secara atomik!
        const startedAt = process.hrtime.bigint();
        const nowIso = new Date(nowFn()).toISOString();
        const selfieConsentAt = validatedSelfie && body?.selfie_consent === true ? nowIso : null;
        const upd = db
          .prepare(`
            UPDATE registrations
            SET ticket_status = 'HADIR',
                attended_at = ?,
                scan_lat = ?,
                scan_lng = ?,
                scan_distance_m = ?,
                device_id = CASE WHEN ? != '' THEN ? ELSE device_id END,
                selfie_image = COALESCE(?, selfie_image),
                selfie_consent_at = COALESCE(?, selfie_consent_at)
            WHERE id = ? AND ticket_status != 'HADIR'
          `)
          .run(nowIso, userLat, userLng, roundedDist, deviceId, deviceId, validatedSelfie, selfieConsentAt, reg.id);

        if (upd.changes === 0) {
          const latest = getRegistrationJoinedStmt.get(reg.id);
          const msg = `Duplikat ditolak! Tiket ${ticketCode} (${reg.full_name}) sudah tercatat HADIR pada ${latest?.attended_at || "-"}.`;
          insertAuditStmt.run(reg.seminar_id, ticketCode, "DUPLICATE_CHECKIN", roundedDist, userLat, userLng, msg);
          return sendJson(res, 409, {
            code: "DUPLICATE_CHECKIN",
            error: msg,
            attended_at: latest?.attended_at,
            registration: toPublicRegistration(latest, { maskSensitive: true }),
          });
        }

        insertAuditStmt.run(
          reg.seminar_id,
          ticketCode,
          "VALID_ATTENDANCE",
          roundedDist,
          userLat,
          userLng,
          `Presensi valid dalam area (${roundedDist}m <= ${reg.seminar_radius_meters}m)${validatedSelfie ? " + Foto Selfie terlampir" : ""}`
        );

        const durationMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
        const updated = getRegistrationJoinedStmt.get(reg.id);

        // US-05 + Certificate Release Gate: Auto-trigger E-Sertifikat via WhatsApp hanya jika gerbang sudah terbuka
        const certGate = computeCertificateGate(updated);
        let certDispatch = null;
        if (certGate.unlocked) {
          const proto = isRequestHttps(req, trustProxy) ? "https" : "http";
          const baseOrigin = req.headers.host ? `${proto}://${req.headers.host}` : "";
          const scanOrg = getOrgByIdStmt.get(updated.seminar_org_id || 1);
          try {
            certDispatch = await dispatchCertificateWhatsApp(db, updated, {
              baseUrl: baseOrigin,
              org_id: updated.seminar_org_id || 1,
              allow_live: isPremiumPlan(scanOrg?.plan),
            });
          } catch {
            certDispatch = null;
          }
        }

        const certNote = certGate.unlocked
          ? "Presensi tercatat & e-sertifikat otomatis dikirim via WhatsApp."
          : certGate.reason === "QUESTIONNAIRE_REQUIRED"
            ? "Presensi tercatat (HADIR). E-Sertifikat akan terbuka setelah Anda mengisi kuesioner evaluasi seminar."
            : updated.require_questionnaire || updated.certificate_release_mode === "AFTER_FINISH_AND_SURVEY"
              ? "Presensi tercatat (HADIR). E-Sertifikat akan terbuka setelah panitia menekan Selesaikan Seminar dan Anda mengisi kuesioner akhir."
              : "Presensi tercatat (HADIR). E-Sertifikat akan terbuka setelah panitia menekan Selesaikan Seminar.";

        broadcastAdminEvent(
          "attendance_update",
          {
            kind: "checkin_mobile",
            seminar_id: updated.seminar_id,
            ticket_code: updated.ticket_code,
            full_name: updated.full_name,
            ticket_status: updated.ticket_status,
            has_selfie: Boolean(validatedSelfie),
            wa_status: certDispatch?.log?.status || null,
            timestamp: new Date(nowFn()).toISOString(),
          },
          updated.seminar_org_id || 1
        );
        return sendJson(res, 200, {
          message: `Scan berhasil! Lokasi terverifikasi (${roundedDist}m dari ${reg.seminar_location})${validatedSelfie ? " & foto selfie tersimpan" : ""}. ${certNote}`,
          distance_m: roundedDist,
          max_radius_m: reg.seminar_radius_meters,
          selfie_captured: Boolean(validatedSelfie),
          duration_ms: Math.round(durationMs * 100) / 100,
          certificate_unlocked: certGate.unlocked,
          certificate_lock_reason: certGate.reason,
          certificate_url: certGate.unlocked ? `/api/certificates/${encodeURIComponent(updated.ticket_code)}` : null,
          certificate_pdf_url: certGate.unlocked ? `/api/certificates/${encodeURIComponent(updated.ticket_code)}?format=pdf` : null,
          certificate_dispatch: certDispatch?.log || null,
          registration: toPublicRegistration(updated, { maskSensitive: false }),
        });
      }

      // --- HIDDEN ADMIN (PENYELENGGARA MULTI-TENANT) AUTH & CRUD API ---
      if (pathname === "/api/admin/login" && req.method === "POST") {
        const clientKey = getClientKey(req);
        const rate = checkLoginRateLimit(clientKey);
        if (rate.blocked) {
          return sendJson(
            res,
            429,
            {
              code: "TOO_MANY_ATTEMPTS",
              error: `Terlalu banyak percobaan login gagal. Coba lagi dalam ${rate.retrySec} detik.`,
              retry_after_seconds: rate.retrySec,
            },
            { "Cache-Control": "no-store", "Retry-After": String(rate.retrySec) }
          );
        }

        const body = await readJsonBody(req);
        const identifier = String(body?.email || body?.username || "").trim();
        const password = String(body?.password || "");

        // 1. Check multi-tenant organizer_users table first (Owner & Panitia)
        const orgUser = identifier
          ? db
              .prepare("SELECT * FROM organizer_users WHERE LOWER(email) = LOWER(?) OR LOWER(username) = LOWER(?)")
              .get(identifier, identifier)
          : null;

        let authedSessionPayload = null;
        if (orgUser) {
          if (orgUser.status === "ACTIVE" && verifyAdminPassword(password, "", orgUser.password_hash)) {
            authedSessionPayload = {
              userId: orgUser.id,
              orgId: orgUser.org_id,
              username: orgUser.username,
              email: orgUser.email,
              fullName: orgUser.full_name,
              role: orgUser.role,
            };
          }
        } else {
          // 2. Fallback to default seeded Owner account (Org #1) for backward compatibility
          const userOk = safeEqual(identifier, adminUser);
          const passOk = verifyAdminPassword(password, adminPass, adminPassHash);
          if (userOk && passOk) {
            authedSessionPayload = {
              userId: null,
              orgId: 1,
              username: adminUser,
              email: "admin@presensio.local",
              fullName: "Owner Presensio",
              role: "OWNER",
            };
          }
        }

        if (!authedSessionPayload) {
          recordFailedLogin(clientKey);
          return sendJson(
            res,
            401,
            { error: "Email/username atau kata sandi penyelenggara salah." },
            { "Cache-Control": "no-store" }
          );
        }

        loginAttempts.delete(clientKey);
        const token = createAdminSession(authedSessionPayload);
        const orgSummary = getOrgSummary(authedSessionPayload.orgId);

        const isHttps = isRequestHttps(req, trustProxy);
        const secureAttr = isHttps ? "; Secure" : "";

        return sendJson(
          res,
          200,
          {
            message: `Berhasil masuk ke Dashboard ${orgSummary?.organization?.name || "Penyelenggara"}.`,
            token,
            admin: {
              id: authedSessionPayload.userId,
              org_id: authedSessionPayload.orgId,
              username: authedSessionPayload.username,
              email: authedSessionPayload.email,
              full_name: authedSessionPayload.fullName,
              role: authedSessionPayload.role,
            },
            organization: orgSummary?.organization || null,
            plan_config: orgSummary?.plan_config || null,
            usage: orgSummary?.usage || null,
          },
          {
            "Cache-Control": "no-store",
            "Set-Cookie": `presensio_admin_sid=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}${secureAttr}`,
          }
        );
      }

      // --- ORGANIZER FORGOT & RESET PASSWORD ---
      if (pathname === "/api/auth/forgot-password" && req.method === "POST") {
        if (enforceRateLimit(res, req, authRegLimiter, "Terlalu banyak permintaan reset kata sandi. Coba beberapa menit lagi.")) {
          return;
        }
        const body = await readJsonBody(req);
        const email = String(body?.email || "").trim().toLowerCase();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
          return sendJson(res, 400, { error: "Masukkan alamat email organisasi yang valid." }, { "Cache-Control": "no-store" });
        }

        const user = db
          .prepare("SELECT id, email, full_name, status FROM organizer_users WHERE LOWER(email) = ? LIMIT 1")
          .get(email);

        let demoToken = null;
        if (user && user.status === "ACTIVE") {
          const rawToken = `RST-${crypto.randomBytes(16).toString("hex").toUpperCase()}`;
          const tokenHash = crypto.createHash("sha256").update(rawToken).digest("hex");
          const expiresAt = nowFn() + 15 * 60 * 1000;
          db.prepare("DELETE FROM password_reset_tokens WHERE user_id = ?").run(user.id);
          db.prepare(`
            INSERT INTO password_reset_tokens (token_hash, user_id, email, expires_at)
            VALUES (?, ?, ?, ?)
          `).run(tokenHash, user.id, user.email, expiresAt);

          const smtp = getSmtpConfig();
          if (smtp.configured) {
            const proto = isRequestHttps(req, trustProxy) ? "https" : "http";
            const baseOrigin = req.headers.host ? `${proto}://${req.headers.host}` : "";
            try {
              await sendSmtpEmailRaw({
                ...smtp,
                to: user.email,
                subject: "[Presensio] Token Reset Kata Sandi Penyelenggara",
                text:
                  `Halo ${user.full_name || "Penyelenggara"},\n\n` +
                  `Gunakan kode token reset kata sandi berikut (berlaku 15 menit):\n\n` +
                  `    ${rawToken}\n\n` +
                  (baseOrigin ? `Atau buka tautan: ${baseOrigin}/organizer/login?reset=${encodeURIComponent(rawToken)}\n` : ""),
              });
            } catch {
              // keep silent to avoid leaking account state
            }
          }
          if (demoMode) {
            demoToken = rawToken;
          }
        }

        const payload = {
          message:
            "Jika email terdaftar pada akun penyelenggara aktif, instruksi dan token reset kata sandi (berlaku 15 menit) telah disiapkan.",
        };
        if (demoToken) {
          payload.demo_reset_token = demoToken;
        }
        return sendJson(res, 200, payload, { "Cache-Control": "no-store" });
      }

      if (pathname === "/api/auth/reset-password" && req.method === "POST") {
        if (enforceRateLimit(res, req, authRegLimiter, "Terlalu banyak percobaan reset kata sandi. Coba beberapa menit lagi.")) {
          return;
        }
        const body = await readJsonBody(req);
        const rawToken = String(body?.token || "").trim();
        const newPassword = String(body?.new_password || "");
        if (!rawToken || rawToken.length < 12) {
          return sendJson(res, 400, { error: "Token reset kata sandi tidak valid." }, { "Cache-Control": "no-store" });
        }
        if (newPassword.length < 8 || newPassword.length > 128) {
          return sendJson(res, 400, { error: "Kata sandi baru wajib 8 sampai 128 karakter." }, { "Cache-Control": "no-store" });
        }

        const tokenHash = crypto.createHash("sha256").update(rawToken).digest("hex");
        const row = db
          .prepare("SELECT * FROM password_reset_tokens WHERE token_hash = ? LIMIT 1")
          .get(tokenHash);
        if (!row || row.used_at || Number(row.expires_at) < nowFn()) {
          return sendJson(res, 400, { error: "Token reset sudah tidak berlaku atau tidak ditemukan." }, { "Cache-Control": "no-store" });
        }

        const nextHash = hashAdminPassword(newPassword);
        db.prepare("UPDATE organizer_users SET password_hash = ? WHERE id = ?").run(nextHash, row.user_id);
        db.prepare("UPDATE password_reset_tokens SET used_at = datetime('now') WHERE token_hash = ?").run(tokenHash);
        db.prepare("DELETE FROM admin_sessions WHERE user_id = ?").run(row.user_id);

        return sendJson(
          res,
          200,
          { message: "Kata sandi penyelenggara berhasil diperbarui. Silakan masuk dengan kata sandi baru Anda." },
          { "Cache-Control": "no-store" }
        );
      }

      if (pathname === "/api/admin/logout" && req.method === "POST") {
        const sess = getAdminSession(req);
        if (sess && sess.authSource === "cookie" && !validateSameOriginMutation(req)) {
          return sendJson(
            res,
            403,
            { code: "CSRF_BLOCKED", error: "Permintaan logout lintas-origin (CSRF) ditolak." },
            { "Cache-Control": "no-store" }
          );
        }
        if (sess) deleteAdminSessionStmt.run(sess.tokenHash);
        const secureAttr = isRequestHttps(req, trustProxy) ? "; Secure" : "";
        return sendJson(
          res,
          200,
          { message: "Sesi penyelenggara diakhiri." },
          {
            "Cache-Control": "no-store",
            "Set-Cookie": `presensio_admin_sid=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secureAttr}`,
          }
        );
      }

      if (pathname === "/api/admin/me" && req.method === "GET") {
        const sess = getAdminSession(req);
        if (!sess) return sendJson(res, 401, { error: "Belum login." }, { "Cache-Control": "no-store" });
        const orgSummary = getOrgSummary(sess.orgId);
        return sendJson(
          res,
          200,
          {
            admin: {
              id: sess.userId,
              org_id: sess.orgId,
              username: sess.username,
              email: sess.email,
              full_name: sess.fullName,
              role: sess.role,
            },
            organization: orgSummary?.organization || null,
            plan_config: orgSummary?.plan_config || null,
            usage: orgSummary?.usage || null,
          },
          { "Cache-Control": "no-store" }
        );
      }

      if (pathname.startsWith("/api/admin/")) {
        const sess = getAdminSession(req);
        if (!sess) {
          return sendJson(res, 401, { error: "Sesi tidak valid. Silakan login kembali." }, { "Cache-Control": "no-store" });
        }
        if (
          sess.authSource === "cookie" &&
          req.method !== "GET" &&
          req.method !== "HEAD" &&
          !validateSameOriginMutation(req)
        ) {
          return sendJson(
            res,
            403,
            { code: "CSRF_BLOCKED", error: "Permintaan mutasi lintas-origin (CSRF) ditolak." },
            { "Cache-Control": "no-store" }
          );
        }

        const currentOrg = getOrgByIdStmt.get(sess.orgId);
        if (!currentOrg) {
          return sendJson(res, 403, { error: "Organisasi tidak ditemukan." }, { "Cache-Control": "no-store" });
        }
        const currentPlanCfg = getPlanConfig(currentOrg.plan);

        // --- MULTI-TENANT ORGANIZATION SETTINGS, TEAM RBAC & BILLING ---
        if (pathname === "/api/admin/organization" && req.method === "GET") {
          return sendJson(
            res,
            200,
            { ...getOrgSummary(sess.orgId), role: sess.role },
            { "Cache-Control": "no-store" }
          );
        }

        if (pathname === "/api/admin/organization" && req.method === "PUT") {
          if (!requireOwnerRole(sess, res)) return;
          const body = await readJsonBody(req, 2 * 1024 * 1024);
          const check = validateOrgSettingsInput(body);
          if (!check.valid) {
            return sendJson(res, 400, { error: "Pengaturan organisasi belum valid.", fields: check.errors });
          }
          const d = check.data;
          const wantsCustomBranding =
            Boolean(d.cert_logo_data) ||
            Boolean(d.cert_signature_data) ||
            Boolean(d.cert_signer_name) ||
            Boolean(d.cert_signer_title);
          if (wantsCustomBranding && !isPremiumPlan(currentOrg.plan)) {
            return requirePremiumFeature(
              currentOrg,
              res,
              "custom_cert_branding",
              "Logo, tanda tangan, dan nama penandatangan kustom di e-sertifikat hanya tersedia pada paket Premium."
            );
          }

          const nextLogo = d.cert_logo_data === undefined ? currentOrg.cert_logo_data : d.cert_logo_data;
          const nextSig = d.cert_signature_data === undefined ? currentOrg.cert_signature_data : d.cert_signature_data;
          db.prepare(`
            UPDATE organizations
            SET name = ?, retention_days = ?, dpo_email = ?,
                cert_logo_data = ?, cert_signature_data = ?,
                cert_signer_name = ?, cert_signer_title = ?
            WHERE id = ?
          `).run(
            d.name,
            d.retention_days,
            d.dpo_email,
            nextLogo,
            nextSig,
            d.cert_signer_name,
            d.cert_signer_title,
            sess.orgId
          );

          return sendJson(
            res,
            200,
            {
              message: "Pengaturan organisasi & retensi data UU PDP berhasil disimpan.",
              ...getOrgSummary(sess.orgId),
            },
            { "Cache-Control": "no-store" }
          );
        }

        if (pathname === "/api/admin/change-password" && req.method === "POST") {
          const body = await readJsonBody(req);
          const currentPass = String(body?.current_password || "");
          const newPass = String(body?.new_password || "");
          if (!currentPass) {
            return sendJson(res, 400, { error: "Kata sandi saat ini wajib diisi." }, { "Cache-Control": "no-store" });
          }
          if (newPass.length < 8 || newPass.length > 128) {
            return sendJson(res, 400, { error: "Kata sandi baru wajib 8 sampai 128 karakter." }, { "Cache-Control": "no-store" });
          }
          if (currentPass === newPass) {
            return sendJson(res, 400, { error: "Kata sandi baru harus berbeda dari kata sandi saat ini." }, { "Cache-Control": "no-store" });
          }

          if (!sess.userId) {
            return sendJson(
              res,
              400,
              { error: "Akun root env (admin) dikelola lewat environment variable ADMIN_PASS_HASH / ADMIN_PASS." },
              { "Cache-Control": "no-store" }
            );
          }

          const dbUser = db
            .prepare("SELECT id, password_hash FROM organizer_users WHERE id = ? AND org_id = ? LIMIT 1")
            .get(sess.userId, sess.orgId);
          if (!dbUser || !verifyAdminPassword(currentPass, "", dbUser.password_hash)) {
            return sendJson(res, 401, { error: "Kata sandi saat ini tidak sesuai." }, { "Cache-Control": "no-store" });
          }

          const nextHash = hashAdminPassword(newPass);
          db.prepare("UPDATE organizer_users SET password_hash = ? WHERE id = ?").run(nextHash, dbUser.id);
          return sendJson(
            res,
            200,
            { message: "Kata sandi akun berhasil diperbarui dengan aman." },
            { "Cache-Control": "no-store" }
          );
        }

        if (pathname === "/api/admin/team" && req.method === "GET") {
          const members = db
            .prepare(`
              SELECT id, org_id, username, email, full_name, role, status, created_at
              FROM organizer_users
              WHERE org_id = ?
              ORDER BY CASE WHEN role = 'OWNER' THEN 0 ELSE 1 END, id ASC
            `)
            .all(sess.orgId);
          return sendJson(
            res,
            200,
            {
              members,
              role: sess.role,
              max_team_members: currentPlanCfg.max_team_members,
              plan: currentOrg.plan,
            },
            { "Cache-Control": "no-store" }
          );
        }

        if (pathname === "/api/admin/team" && req.method === "POST") {
          if (!requireOwnerRole(sess, res)) return;
          const existingCount = db
            .prepare("SELECT COUNT(*) AS cnt FROM organizer_users WHERE org_id = ? AND status = 'ACTIVE'")
            .get(sess.orgId).cnt;
          if (Number(existingCount || 0) >= currentPlanCfg.max_team_members) {
            return requirePremiumFeature(
              currentOrg,
              res,
              "team_members",
              `Paket ${currentPlanCfg.name} dibatasi maksimal ${currentPlanCfg.max_team_members} akun admin. Upgrade ke Premium untuk menambah akun Panitia.`
            );
          }

          const body = await readJsonBody(req);
          const check = validateTeamMemberInput(body);
          if (!check.valid) {
            return sendJson(res, 400, { error: "Data anggota tim belum valid.", fields: check.errors });
          }
          const d = check.data;
          const dup = db
            .prepare("SELECT id FROM organizer_users WHERE LOWER(email) = LOWER(?) OR LOWER(username) = LOWER(?)")
            .get(d.email, d.email);
          if (dup || d.email === String(adminUser || "").toLowerCase()) {
            return sendJson(res, 409, { code: "EMAIL_TAKEN", error: "Email anggota tim sudah digunakan oleh akun lain." });
          }

          const info = db
            .prepare(`
              INSERT INTO organizer_users (org_id, username, email, full_name, password_hash, role, status)
              VALUES (?, ?, ?, ?, ?, ?, 'ACTIVE')
            `)
            .run(sess.orgId, d.email, d.email, d.full_name, hashAdminPassword(d.password), d.role);
          const created = db
            .prepare("SELECT id, org_id, username, email, full_name, role, status, created_at FROM organizer_users WHERE id = ?")
            .get(Number(info.lastInsertRowid));
          return sendJson(
            res,
            201,
            {
              message: `Akun ${d.role === "OWNER" ? "Owner" : "Panitia"} (${d.full_name}) berhasil ditambahkan!`,
              member: created,
            },
            { "Cache-Control": "no-store" }
          );
        }

        const teamDelMatch = pathname.match(/^\/api\/admin\/team\/(\d+)$/);
        if (teamDelMatch && req.method === "DELETE") {
          if (!requireOwnerRole(sess, res)) return;
          const targetId = Number(teamDelMatch[1]);
          if (sess.userId && targetId === sess.userId) {
            return sendJson(res, 400, { error: "Anda tidak dapat menghapus akun Owner yang sedang aktif digunakan." });
          }
          const target = db
            .prepare("SELECT id, full_name, role FROM organizer_users WHERE id = ? AND org_id = ?")
            .get(targetId, sess.orgId);
          if (!target) {
            return sendJson(res, 404, { error: "Anggota tim tidak ditemukan." });
          }
          db.prepare("DELETE FROM admin_sessions WHERE user_id = ?").run(targetId);
          db.prepare("DELETE FROM organizer_users WHERE id = ? AND org_id = ?").run(targetId, sess.orgId);
          return sendJson(res, 200, { message: `Akses anggota "${target.full_name}" berhasil dicabut.` });
        }

        if (pathname === "/api/admin/billing" && req.method === "GET") {
          const invoices = db
            .prepare("SELECT * FROM billing_invoices WHERE org_id = ? ORDER BY id DESC LIMIT 20")
            .all(sess.orgId);
          return sendJson(
            res,
            200,
            {
              ...getOrgSummary(sess.orgId),
              plans: getPublicPlansCatalog(),
              invoices,
              role: sess.role,
            },
            { "Cache-Control": "no-store" }
          );
        }

        if (pathname === "/api/admin/billing/upgrade" && req.method === "POST") {
          if (!requireOwnerRole(sess, res)) return;
          const body = await readJsonBody(req);
          const cycle = String(body?.billing_cycle || "MONTHLY").trim().toUpperCase() === "ANNUAL" ? "ANNUAL" : "MONTHLY";
          const method = String(body?.payment_method || "QRIS_INSTAN").trim().slice(0, 40);
          const amountIdr = cycle === "ANNUAL" ? PLANS.PREMIUM.price_annual_idr : PLANS.PREMIUM.price_monthly_idr;
          const daysToAdd = cycle === "ANNUAL" ? 365 : 30;
          const expiresAt = new Date(nowFn() + daysToAdd * 24 * 60 * 60 * 1000).toISOString();
          const invoiceNo = `INV-PRS-${new Date(nowFn()).getFullYear()}-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;

          db.prepare(`
            UPDATE organizations
            SET plan = 'PREMIUM', billing_cycle = ?, plan_expires_at = ?
            WHERE id = ?
          `).run(cycle, expiresAt, sess.orgId);

          db.prepare(`
            INSERT INTO billing_invoices (invoice_no, org_id, plan, billing_cycle, amount_idr, status, payment_method)
            VALUES (?, ?, 'PREMIUM', ?, ?, 'PAID', ?)
          `).run(invoiceNo, sess.orgId, cycle, amountIdr, method);

          const invoice = db.prepare("SELECT * FROM billing_invoices WHERE invoice_no = ?").get(invoiceNo);
          return sendJson(
            res,
            200,
            {
              message: `Upgrade ke Presensio Premium (${cycle === "ANNUAL" ? "Tahunan" : "Bulanan"}) berhasil aktif!`,
              invoice,
              ...getOrgSummary(sess.orgId),
            },
            { "Cache-Control": "no-store" }
          );
        }

        if (pathname === "/api/admin/billing/downgrade" && req.method === "POST") {
          if (!requireOwnerRole(sess, res)) return;
          db.prepare(`
            UPDATE organizations
            SET plan = 'FREE', billing_cycle = 'MONTHLY', plan_expires_at = NULL
            WHERE id = ?
          `).run(sess.orgId);
          return sendJson(
            res,
            200,
            {
              message: "Paket organisasi dikembalikan ke Presensio Gratis.",
              ...getOrgSummary(sess.orgId),
            },
            { "Cache-Control": "no-store" }
          );
        }

        // --- KOTAK MASUK KONTAK & PERMINTAAN PAKET KAMPUS (/contact -> /admin) ---
        if (pathname === "/api/admin/inquiries" && req.method === "GET") {
          const isPlatformOrg = sess.orgId === 1;
          const statusFilter = String(reqUrl.searchParams.get("status") || "ALL").trim().toUpperCase();
          const q = String(reqUrl.searchParams.get("q") || "").trim().toLowerCase();
          const like = `%${q}%`;

          let allScopedRows = [];
          if (isPlatformOrg) {
            allScopedRows = db
              .prepare("SELECT * FROM contact_inquiries ORDER BY CASE WHEN status = 'NEW' THEN 0 WHEN status = 'IN_PROGRESS' THEN 1 ELSE 2 END, id DESC LIMIT 200")
              .all();
          } else {
            const orgNameLower = String(currentOrg?.name || "").trim().toLowerCase();
            const dpoLower = String(currentOrg?.dpo_email || "").trim().toLowerCase();
            const sessEmailLower = String(sess.email || "").trim().toLowerCase();
            allScopedRows = db
              .prepare(`
                SELECT * FROM contact_inquiries
                WHERE (? != '' AND LOWER(email) = ?)
                   OR (? != '' AND LOWER(email) = ?)
                   OR (? != '' AND LOWER(organization_name) = ?)
                ORDER BY id DESC
                LIMIT 100
              `)
              .all(sessEmailLower, sessEmailLower, dpoLower, dpoLower, orgNameLower, orgNameLower);
          }

          const counts = {
            total: allScopedRows.length,
            new_count: allScopedRows.filter((r) => r.status === "NEW").length,
            in_progress_count: allScopedRows.filter((r) => r.status === "IN_PROGRESS").length,
            resolved_count: allScopedRows.filter((r) => r.status === "RESOLVED").length,
          };

          const filtered = allScopedRows.filter((r) => {
            if (statusFilter !== "ALL" && r.status !== statusFilter) return false;
            if (!q) return true;
            const hay = `${r.inquiry_code} ${r.inquiry_type} ${r.full_name} ${r.organization_name} ${r.email} ${r.whatsapp} ${r.message}`.toLowerCase();
            return hay.includes(q);
          });

          return sendJson(
            res,
            200,
            {
              scope: isPlatformOrg ? "PLATFORM" : "TENANT",
              can_manage: isPlatformOrg,
              counts,
              inquiries: filtered,
            },
            { "Cache-Control": "no-store" }
          );
        }

        const inquiryIdMatch = pathname.match(/^\/api\/admin\/inquiries\/(\d+)$/);
        if (inquiryIdMatch && (req.method === "PUT" || req.method === "DELETE")) {
          if (sess.orgId !== 1) {
            return sendJson(
              res,
              403,
              { code: "FORBIDDEN_TENANT", error: "Hanya tim resmi platform Presensio yang dapat mengubah status kotak masuk publik." },
              { "Cache-Control": "no-store" }
            );
          }
          const id = Number(inquiryIdMatch[1]);
          const existing = db.prepare("SELECT * FROM contact_inquiries WHERE id = ?").get(id);
          if (!existing) {
            return sendJson(res, 404, { error: "Tiket kontak tidak ditemukan." }, { "Cache-Control": "no-store" });
          }

          if (req.method === "DELETE") {
            if (!requireOwnerRole(sess, res)) return;
            db.prepare("DELETE FROM contact_inquiries WHERE id = ?").run(id);
            broadcastAdminEvent("inquiry_update", { kind: "deleted_inquiry", id }, 1);
            return sendJson(
              res,
              200,
              { message: `Tiket ${existing.inquiry_code} berhasil dihapus.` },
              { "Cache-Control": "no-store" }
            );
          }

          const body = await readJsonBody(req);
          const nextStatus = String(body?.status || "").trim().toUpperCase();
          if (!["NEW", "IN_PROGRESS", "RESOLVED"].includes(nextStatus)) {
            return sendJson(res, 400, { error: "Status tiket harus NEW, IN_PROGRESS, atau RESOLVED." }, { "Cache-Control": "no-store" });
          }
          db.prepare("UPDATE contact_inquiries SET status = ? WHERE id = ?").run(nextStatus, id);
          const updated = db.prepare("SELECT * FROM contact_inquiries WHERE id = ?").get(id);
          broadcastAdminEvent("inquiry_update", { kind: "status_changed", id, status: nextStatus }, 1);
          return sendJson(
            res,
            200,
            {
              message: `Status tiket ${existing.inquiry_code} diperbarui menjadi ${nextStatus}.`,
              inquiry: updated,
            },
            { "Cache-Control": "no-store" }
          );
        }

        // --- UU PDP (UU No. 27/2022): HAPUS / ANONIMISASI DATA PESERTA PASCA ACARA (OWNER ONLY) ---
        const purgePdpMatch = pathname.match(/^\/api\/admin\/seminars\/(\d+)\/purge-pdp$/);
        if (purgePdpMatch && req.method === "POST") {
          if (!requireOwnerRole(sess, res)) return;
          const id = Number(purgePdpMatch[1]);
          const seminar = getOrgSeminarStmt.get(id, sess.orgId);
          if (!seminar) return sendJson(res, 404, { error: "Seminar tidak ditemukan." });

          const body = await readJsonBody(req);
          const mode = String(body?.mode || "ANONYMIZE").trim().toUpperCase();
          if (mode !== "ANONYMIZE" && mode !== "DELETE_ALL") {
            return sendJson(res, 400, { error: "Mode penghapusan UU PDP harus ANONYMIZE atau DELETE_ALL." });
          }

          const nowIso = new Date(nowFn()).toISOString();
          if (mode === "DELETE_ALL") {
            const delRegs = db.prepare("DELETE FROM registrations WHERE seminar_id = ?").run(id);
            db.prepare("DELETE FROM otp_challenges WHERE seminar_id = ?").run(id);
            db.prepare("DELETE FROM attendance_audit_logs WHERE seminar_id = ?").run(id);
            db.prepare("DELETE FROM whatsapp_dispatch_logs WHERE seminar_id = ?").run(id);
            return sendJson(res, 200, {
              mode: "DELETE_ALL",
              affected_count: Number(delRegs.changes || 0),
              purged_at: nowIso,
              message: `Sebanyak ${delRegs.changes} data peserta, foto selfie, GPS, OTP, dan log audit seminar "${seminar.title}" telah dihapus permanen sesuai UU PDP No. 27/2022.`,
            });
          }

          // ANONYMIZE sensitive PII while preserving attendance counts & certificate serials
          const updRegs = db
            .prepare(`
              UPDATE registrations
              SET full_name = 'Peserta Teranonimisasi #' || id,
                  nim_instansi = 'TERANONIMISASI',
                  organization = '',
                  bio_networking = '',
                  networking_opt_in = 0,
                  email = 'anon-' || id || '@removed.pdp',
                  whatsapp = '-',
                  whatsapp_norm = '',
                  selfie_image = NULL,
                  scan_lat = NULL,
                  scan_lng = NULL,
                  device_id = NULL,
                  invite_token = NULL,
                  anonymized_at = ?
              WHERE seminar_id = ?
            `)
            .run(nowIso, id);
          db.prepare("DELETE FROM otp_challenges WHERE seminar_id = ?").run(id);
          db.prepare("UPDATE attendance_audit_logs SET user_lat = NULL, user_lng = NULL WHERE seminar_id = ?").run(id);

          return sendJson(res, 200, {
            mode: "ANONYMIZE",
            affected_count: Number(updRegs.changes || 0),
            purged_at: nowIso,
            message: `Sebanyak ${updRegs.changes} data sensitif peserta (NIK/NIM, foto selfie, lokasi GPS, email, WhatsApp, device ID) berhasil dianonimisasi sesuai UU PDP No. 27/2022.`,
          });
        }

        // --- US-04: REAL-TIME SERVER-SENT EVENTS (SSE) STREAM UNTUK DASHBOARD PANITIA (TENANT-SCOPED) ---
        if (pathname === "/api/admin/events" && req.method === "GET") {
          res.writeHead(200, {
            ...BASE_SECURITY_HEADERS,
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache, no-store, no-transform",
            Connection: "keep-alive",
          });
          res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, org_id: sess.orgId, timestamp: new Date(nowFn()).toISOString() })}\n\n`);
          const clientEntry = { res, orgId: sess.orgId };
          sseClients.add(clientEntry);
          const keepAlive = setInterval(() => {
            try {
              res.write(": ping\n\n");
            } catch {
              clearInterval(keepAlive);
              sseClients.delete(clientEntry);
            }
          }, 25000);
          keepAlive.unref?.();
          req.on("close", () => {
            clearInterval(keepAlive);
            sseClients.delete(clientEntry);
          });
          return;
        }

        // --- WBS 3.1: KESIAPAN KUOTA WHATSAPP GATEWAY API (RAB Rp 100.000, TENANT & PLAN SCOPED) ---
        if (pathname === "/api/admin/whatsapp/status" && req.method === "GET") {
          return sendJson(
            res,
            200,
            getWhatsAppReadinessStatus(db, { orgId: sess.orgId, allowLive: isPremiumPlan(currentOrg.plan) }),
            { "Cache-Control": "no-store" }
          );
        }

        if (pathname === "/api/admin/whatsapp/test" && req.method === "POST") {
          const body = await readJsonBody(req);
          const result = await dispatchWhatsAppMessage(db, {
            org_id: sess.orgId,
            allow_live: isPremiumPlan(currentOrg.plan),
            seminar_id: body?.seminar_id ? Number(body.seminar_id) : null,
            ticket_code: String(body?.ticket_code || "").trim().toUpperCase(),
            recipient_name: String(body?.recipient_name || "").trim(),
            recipient_wa: body?.recipient_wa || body?.whatsapp || "",
            message_type: String(body?.message_type || "TEST_READINESS").slice(0, 40),
            message_text:
              body?.message_text ||
              "[Presensio EdLink] Uji kesiapan WhatsApp Gateway API (WBS 3.1). Tiket & e-sertifikat otomatis siap dikirim.",
            simulate_failure: Boolean(body?.simulate_failure),
          });
          broadcastAdminEvent("whatsapp_update", { kind: "wa_test", status: result.log?.status || result.code }, sess.orgId);
          return sendJson(res, result.httpStatus, result, { "Cache-Control": "no-store" });
        }

        // --- US-05: KIRIM / SIMULASI E-SERTIFIKAT WHATSAPP & KIRIM ULANG (RESEND) ---
        if (pathname === "/api/admin/whatsapp/send-certificate" && req.method === "POST") {
          const body = await readJsonBody(req);
          const code = String(body?.ticket_code || "").trim().toUpperCase();
          if (!code) {
            return sendJson(res, 400, { code: "MISSING_TICKET", error: "Kode tiket peserta wajib diisi." });
          }
          const regRow = db
            .prepare(`
              SELECT r.*, s.org_id AS seminar_org_id, s.code AS seminar_code, s.title AS seminar_title, s.category AS seminar_category,
                     s.event_date AS seminar_date, s.location AS seminar_location,
                     s.speaker AS seminar_speaker, s.organizer AS seminar_organizer
              FROM registrations r JOIN seminars s ON s.id = r.seminar_id
              WHERE UPPER(r.ticket_code) = ? AND s.org_id = ?
            `)
            .get(code, sess.orgId);
          if (!regRow) {
            return sendJson(res, 404, { code: "TICKET_NOT_FOUND", error: `Tiket ${code} tidak ditemukan.` });
          }
          if (regRow.ticket_status !== "HADIR") {
            return sendJson(res, 400, {
              code: "NOT_ATTENDED",
              error: `Peserta ${regRow.full_name} belum berstatus HADIR sehingga e-sertifikat belum bisa dikirim.`,
            });
          }
          const proto = isRequestHttps(req, trustProxy) ? "https" : "http";
          const baseOrigin = req.headers.host ? `${proto}://${req.headers.host}` : "";
          const prevCount = db
            .prepare("SELECT COUNT(*) AS cnt FROM whatsapp_dispatch_logs WHERE org_id = ? AND UPPER(ticket_code) = ? AND message_type = 'E_CERTIFICATE'")
            .get(sess.orgId, code).cnt;
          const result = await dispatchCertificateWhatsApp(db, regRow, {
            baseUrl: baseOrigin,
            org_id: sess.orgId,
            allow_live: isPremiumPlan(currentOrg.plan),
            retry_count: Number(prevCount || 0),
            simulate_failure: Boolean(body?.simulate_failure),
          });
          broadcastAdminEvent(
            "whatsapp_update",
            {
              kind: "ecert_send",
              ticket_code: regRow.ticket_code,
              status: result.log?.status || result.code,
            },
            sess.orgId
          );
          return sendJson(res, result.httpStatus, result, { "Cache-Control": "no-store" });
        }

        if (pathname === "/api/admin/whatsapp/resend" && req.method === "POST") {
          const body = await readJsonBody(req);
          const logId = body?.log_id ? Number(body.log_id) : null;
          let targetCode = String(body?.ticket_code || "").trim().toUpperCase();
          let prevLog = null;

          if (logId && Number.isInteger(logId)) {
            prevLog = db.prepare("SELECT * FROM whatsapp_dispatch_logs WHERE id = ? AND org_id = ?").get(logId, sess.orgId);
            if (!prevLog) {
              return sendJson(res, 404, { code: "LOG_NOT_FOUND", error: `Log pengiriman #${logId} tidak ditemukan.` });
            }
            if (!targetCode && prevLog.ticket_code) {
              targetCode = String(prevLog.ticket_code).toUpperCase();
            }
          }

          const proto = isRequestHttps(req, trustProxy) ? "https" : "http";
          const baseOrigin = req.headers.host ? `${proto}://${req.headers.host}` : "";

          // If associated with a participant ticket -> resend dynamic E-Certificate!
          if (targetCode) {
            const regRow = db
              .prepare(`
                SELECT r.*, s.org_id AS seminar_org_id, s.code AS seminar_code, s.title AS seminar_title, s.category AS seminar_category,
                       s.event_date AS seminar_date, s.location AS seminar_location,
                       s.speaker AS seminar_speaker, s.organizer AS seminar_organizer
                FROM registrations r JOIN seminars s ON s.id = r.seminar_id
                WHERE UPPER(r.ticket_code) = ? AND s.org_id = ?
              `)
              .get(targetCode, sess.orgId);
            if (regRow && regRow.ticket_status === "HADIR") {
              const nextRetry = Number(prevLog?.retry_count || 0) + 1;
              const result = await dispatchCertificateWhatsApp(db, regRow, {
                baseUrl: baseOrigin,
                org_id: sess.orgId,
                allow_live: isPremiumPlan(currentOrg.plan),
                retry_count: nextRetry,
                simulate_failure: Boolean(body?.simulate_failure),
              });
              broadcastAdminEvent(
                "whatsapp_update",
                {
                  kind: "ecert_resend",
                  ticket_code: regRow.ticket_code,
                  status: result.log?.status || result.code,
                },
                sess.orgId
              );
              return sendJson(res, result.httpStatus, result, { "Cache-Control": "no-store" });
            }
          }

          if (!prevLog) {
            return sendJson(res, 400, { code: "MISSING_TARGET", error: "Berikan log_id atau ticket_code peserta HADIR untuk kirim ulang." });
          }

          const result = await dispatchWhatsAppMessage(db, {
            org_id: sess.orgId,
            allow_live: isPremiumPlan(currentOrg.plan),
            seminar_id: prevLog.seminar_id,
            ticket_code: prevLog.ticket_code || "",
            recipient_name: prevLog.recipient_name || "",
            recipient_wa: prevLog.recipient_wa,
            message_type: prevLog.message_type || "TEST_READINESS",
            message_text: `[Presensio] Kirim ulang notifikasi WhatsApp untuk ${prevLog.recipient_name || prevLog.recipient_wa}.`,
            attachment_url: prevLog.attachment_url || "",
            attachment_filename: prevLog.attachment_filename || "",
            retry_count: Number(prevLog.retry_count || 0) + 1,
            simulate_failure: Boolean(body?.simulate_failure),
          });
          broadcastAdminEvent("whatsapp_update", { kind: "wa_resend", status: result.log?.status || result.code }, sess.orgId);
          return sendJson(res, result.httpStatus, result, { "Cache-Control": "no-store" });
        }

        if (pathname === "/api/admin/overview" && req.method === "GET") {
          const seminars = listOrgSeminarsStmt.all(sess.orgId).map(toPublicSeminar);
          const totalRegistered = seminars.reduce((acc, s) => acc + s.registered_count, 0);
          const totalAttended = seminars.reduce((acc, s) => acc + s.attended_count, 0);
          const totalNotAttended = Math.max(0, totalRegistered - totalAttended);
          const attendanceRate = totalRegistered > 0 ? Math.round((totalAttended / totalRegistered) * 100) : 0;
          const blockedOutOfRange = db
            .prepare(`
              SELECT COUNT(*) AS cnt FROM attendance_audit_logs a
              JOIN seminars s ON s.id = a.seminar_id
              WHERE s.org_id = ? AND a.result_code = 'OUT_OF_RANGE'
            `)
            .get(sess.orgId).cnt;
          const blockedDuplicate = db
            .prepare(`
              SELECT COUNT(*) AS cnt FROM attendance_audit_logs a
              JOIN seminars s ON s.id = a.seminar_id
              WHERE s.org_id = ? AND a.result_code = 'DUPLICATE_CHECKIN'
            `)
            .get(sess.orgId).cnt;
          const blockedDeviceLock = db
            .prepare(`
              SELECT COUNT(*) AS cnt FROM attendance_audit_logs a
              JOIN seminars s ON s.id = a.seminar_id
              WHERE s.org_id = ? AND a.result_code = 'DEVICE_LOCKED'
            `)
            .get(sess.orgId).cnt;
          const orgSummary = getOrgSummary(sess.orgId);
          const isPlatformOrg = sess.orgId === 1;
          const unreadInquiriesCount = isPlatformOrg
            ? db.prepare("SELECT COUNT(*) AS cnt FROM contact_inquiries WHERE status = 'NEW'").get().cnt
            : 0;

          // Real DB Check-in Velocity Timeline buckets (grouped by hour slot from attended_at)
          const velocityRows = db
            .prepare(`
              SELECT strftime('%H:00', r.attended_at) AS slot_label, COUNT(*) AS cnt
              FROM registrations r
              JOIN seminars s ON s.id = r.seminar_id
              WHERE s.org_id = ? AND r.ticket_status = 'HADIR' AND r.attended_at IS NOT NULL
              GROUP BY slot_label
              ORDER BY slot_label ASC
              LIMIT 12
            `)
            .all(sess.orgId);

          return sendJson(res, 200, {
            admin: {
              id: sess.userId,
              org_id: sess.orgId,
              username: sess.username,
              email: sess.email,
              full_name: sess.fullName,
              role: sess.role,
            },
            organization: orgSummary?.organization || null,
            plan_config: orgSummary?.plan_config || null,
            usage: orgSummary?.usage || null,
            demo_mode: demoMode,
            inquiries_summary: {
              is_platform_inbox: isPlatformOrg,
              new_count: Number(unreadInquiriesCount || 0),
            },
            analytics: {
              velocity_buckets: velocityRows.map((v) => ({
                label: v.slot_label || "--:00",
                count: Number(v.cnt || 0),
              })),
            },
            kpi: {
              total_seminars: seminars.length,
              total_registered: totalRegistered,
              total_attended: totalAttended,
              total_not_attended: totalNotAttended,
              attendance_rate: attendanceRate,
              blocked_out_of_range: blockedOutOfRange,
              blocked_duplicate: blockedDuplicate,
              blocked_device_lock: blockedDeviceLock,
            },
            seminars,
          });
        }

        // --- US-03: REAL-TIME PANITIA CHECK-IN SCANNER (ANTI-DUPLIKAT ATOMIK, TENANT-SCOPED) ---
        if (pathname === "/api/admin/checkin" && req.method === "POST") {
          const startedAt = process.hrtime.bigint();
          const body = await readJsonBody(req);
          const rawCode = String(body?.ticket_code || body?.qr_value || "").trim().toUpperCase();
          const filterSeminarId =
            body?.seminar_id !== undefined && body?.seminar_id !== null && body?.seminar_id !== ""
              ? Number(body.seminar_id)
              : null;

          if (!rawCode) {
            return sendJson(res, 400, { code: "MISSING_TICKET", error: "Kode QR tiket peserta wajib diisi." });
          }

          const reg = db
            .prepare(`
              SELECT r.*, s.org_id AS seminar_org_id, s.code AS seminar_code, s.title AS seminar_title, s.location AS seminar_location,
                     s.event_date AS seminar_date
              FROM registrations r JOIN seminars s ON s.id = r.seminar_id
              WHERE s.org_id = ? AND (UPPER(r.ticket_code) = ? OR UPPER(r.ticket_hash) = ?)
            `)
            .get(sess.orgId, rawCode, rawCode);

          if (!reg) {
            const msg = `QR Code "${rawCode}" tidak ditemukan di database peserta organisasi ini.`;
            insertAuditStmt.run(filterSeminarId || null, rawCode, "TICKET_NOT_FOUND", null, null, null, msg);
            return sendJson(res, 404, { code: "TICKET_NOT_FOUND", error: msg });
          }

          if (filterSeminarId && Number.isInteger(filterSeminarId) && reg.seminar_id !== filterSeminarId) {
            const msg = `Tiket ${reg.ticket_code} terdaftar untuk seminar lain (${reg.seminar_title}).`;
            insertAuditStmt.run(reg.seminar_id, reg.ticket_code, "WRONG_SEMINAR", null, null, null, msg);
            return sendJson(res, 400, { code: "WRONG_SEMINAR", error: msg });
          }

          if (reg.ticket_status === "BATAL") {
            return sendJson(res, 400, { code: "TICKET_CANCELLED", error: `Tiket ${reg.ticket_code} berstatus BATAL.` });
          }

          const nowIso = new Date(nowFn()).toISOString();
          const upd = db
            .prepare(`
              UPDATE registrations
              SET ticket_status = 'HADIR',
                  attended_at = ?,
                  scan_distance_m = COALESCE(scan_distance_m, 0)
              WHERE id = ? AND ticket_status = 'TERDAFTAR'
            `)
            .run(nowIso, reg.id);

          const durationMs = Math.round((Number(process.hrtime.bigint() - startedAt) / 1e6) * 100) / 100;

          if (upd.changes === 0) {
            const existing = getRegistrationJoinedStmt.get(reg.id);
            const msg = `Duplikat ditolak! Tiket ${reg.ticket_code} (${reg.full_name}) sudah digunakan untuk check-in pada ${existing?.attended_at || "-"}.`;
            insertAuditStmt.run(reg.seminar_id, reg.ticket_code, "DUPLICATE_CHECKIN", 0, null, null, msg);
            return sendJson(res, 409, {
              code: "DUPLICATE_CHECKIN",
              error: msg,
              attended_at: existing?.attended_at,
              duration_ms: durationMs,
              registration: existing,
            });
          }

          const msg = `Check-in valid! ${reg.full_name} (${reg.nim_instansi}) berhasil tercatat HADIR.`;
          insertAuditStmt.run(reg.seminar_id, reg.ticket_code, "VALID_CHECKIN_PANITIA", 0, null, null, `${msg} (${durationMs}ms)`);
          const updated = getRegistrationJoinedStmt.get(reg.id);

          // US-05 + Certificate Release Gate: Auto-trigger E-Sertifikat via WhatsApp hanya jika gerbang sudah terbuka
          const certGate = computeCertificateGate(updated);
          let certDispatch = null;
          if (certGate.unlocked) {
            const proto = isRequestHttps(req, trustProxy) ? "https" : "http";
            const baseOrigin = req.headers.host ? `${proto}://${req.headers.host}` : "";
            try {
              certDispatch = await dispatchCertificateWhatsApp(db, updated, {
                baseUrl: baseOrigin,
                org_id: sess.orgId,
                allow_live: isPremiumPlan(currentOrg.plan),
              });
            } catch {
              certDispatch = null;
            }
          }

          const certNote = certGate.unlocked
            ? "E-Sertifikat otomatis dikirim ke WhatsApp."
            : certGate.reason === "QUESTIONNAIRE_REQUIRED"
              ? "E-Sertifikat akan terbuka setelah peserta mengisi kuesioner evaluasi seminar."
              : updated.require_questionnaire || updated.certificate_release_mode === "AFTER_FINISH_AND_SURVEY"
                ? "E-Sertifikat akan terbuka setelah panitia menyelesaikan seminar & peserta mengisi kuesioner akhir."
                : "E-Sertifikat akan terbuka setelah panitia menekan Selesaikan Seminar.";

          broadcastAdminEvent(
            "attendance_update",
            {
              kind: "checkin_panitia",
              seminar_id: updated.seminar_id,
              ticket_code: updated.ticket_code,
              full_name: updated.full_name,
              ticket_status: updated.ticket_status,
              wa_status: certDispatch?.log?.status || null,
              timestamp: new Date(nowFn()).toISOString(),
            },
            sess.orgId
          );
          return sendJson(res, 200, {
            code: "CHECKIN_OK",
            message: `${msg} ${certNote}`,
            duration_ms: durationMs,
            certificate_unlocked: certGate.unlocked,
            certificate_lock_reason: certGate.reason,
            certificate_url: certGate.unlocked ? `/api/certificates/${encodeURIComponent(updated.ticket_code)}` : null,
            certificate_pdf_url: certGate.unlocked ? `/api/certificates/${encodeURIComponent(updated.ticket_code)}?format=pdf` : null,
            certificate_dispatch: certDispatch?.log || null,
            registration: {
              ...updated,
              ...toPublicRegistration(updated, { maskSensitive: false }),
            },
          });
        }

        // Live 10-Second Dynamic QR Token Endpoint for Admin Projector (Tenant-scoped)
        const liveQrMatch = pathname.match(/^\/api\/admin\/seminars\/(\d+)\/live-qr$/);
        if (liveQrMatch && req.method === "GET") {
          const id = Number(liveQrMatch[1]);
          const seminar = getOrgSeminarStmt.get(id, sess.orgId);
          if (!seminar) return sendJson(res, 404, { error: "Seminar tidak ditemukan." });

          const dyn = generateDynamicSessionToken(seminar, nowFn());
          return sendJson(res, 200, {
            seminar_id: seminar.id,
            seminar_code: seminar.code,
            seminar_title: seminar.title,
            location: seminar.location,
            latitude: seminar.latitude,
            longitude: seminar.longitude,
            radius_meters: seminar.radius_meters,
            ...dyn,
            qr_svg_url: `/api/qr?text=${encodeURIComponent(dyn.dynamic_token)}`,
          });
        }

        // --- US-07: TEMPLATE UNDANGAN (CSV / EXCEL) & PANEL SIMULASI OTP ADMIN ---
        if (pathname === "/api/admin/import-template" && req.method === "GET") {
          const fmt = String(reqUrl.searchParams.get("format") || "csv").trim().toLowerCase();
          if (fmt === "xls" || fmt === "excel") {
            const xls = buildImportTemplateExcelXml();
            res.writeHead(200, {
              ...BASE_SECURITY_HEADERS,
              "Cache-Control": "no-store",
              "Content-Type": "application/vnd.ms-excel; charset=utf-8",
              "Content-Disposition": `attachment; filename="template_undangan_presensio.xls"`,
            });
            return res.end(xls);
          }
          const csv = buildImportTemplateCsv();
          res.writeHead(200, {
            ...BASE_SECURITY_HEADERS,
            "Cache-Control": "no-store",
            "Content-Type": "text/csv; charset=utf-8",
            "Content-Disposition": `attachment; filename="template_undangan_presensio.csv"`,
          });
          return res.end(csv);
        }

        if (pathname === "/api/admin/otp-logs" && req.method === "GET") {
          const semIdParam = reqUrl.searchParams.get("seminar_id");
          const semId = semIdParam ? Number(semIdParam) : null;
          const proto = isRequestHttps(req, trustProxy) ? "https" : "http";
          const baseOrigin = req.headers.host ? `${proto}://${req.headers.host}` : "";
          const data = getAdminOtpLogs(db, Number.isInteger(semId) && semId > 0 ? semId : null, {
            demoMode,
            orgId: sess.orgId,
          });
          data.invite_links = data.invite_links.map((item) => ({
            ...item,
            magic_link: demoMode && item.invite_token ? `${baseOrigin}/events?claim=${encodeURIComponent(item.invite_token)}` : null,
          }));
          return sendJson(res, 200, data, { "Cache-Control": "no-store" });
        }

        const importPartMatch = pathname.match(/^\/api\/admin\/seminars\/(\d+)\/import-participants$/);
        if (importPartMatch && req.method === "POST") {
          if (
            !requirePremiumFeature(
              currentOrg,
              res,
              "invite_import",
              "Import Excel/CSV undangan & tautan login sekali pakai hanya tersedia pada paket Premium."
            )
          ) {
            return;
          }
          const id = Number(importPartMatch[1]);
          const seminar = getOrgSeminarStmt.get(id, sess.orgId);
          if (!seminar) return sendJson(res, 404, { error: "Seminar tidak ditemukan." });

          const body = await readJsonBody(req, 4 * 1024 * 1024);
          const content = String(body?.content || "");
          const parsed = parseInviteParticipantsFile(content, seminar.identity_policy || "OPTIONAL");
          if (!parsed.valid) {
            return sendJson(res, 400, { code: "INVALID_IMPORT_FILE", error: parsed.error });
          }

          const proto = isRequestHttps(req, trustProxy) ? "https" : "http";
          const baseOrigin = req.headers.host ? `${proto}://${req.headers.host}` : "";

          const imported = [];
          const skipped = [...parsed.errors];
          let currentRegistered = Number(seminar.registered_count || 0);

          const findDupStmt = db.prepare(`
            SELECT id, ticket_code FROM registrations
            WHERE seminar_id = ? AND (LOWER(email) = LOWER(?) OR (? != '' AND whatsapp_norm = ?))
          `);
          const insertStmt = db.prepare(`
            INSERT INTO registrations (
              ticket_code, ticket_hash, seminar_id, full_name, identity_type, nim_instansi,
              organization, bio_networking, networking_opt_in, email, whatsapp, whatsapp_norm,
              registration_source, invite_token, ticket_status
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, '', 1, ?, ?, ?, 'INVITE_IMPORT', ?, 'TERDAFTAR')
          `);

          for (const row of parsed.rows) {
            if (currentRegistered >= seminar.quota) {
              skipped.push({
                row: row.row,
                name: row.full_name,
                email: row.email,
                reason: `Kuota seminar penuh (${seminar.quota} peserta)`,
              });
              continue;
            }
            const dup = findDupStmt.get(id, row.email, row.whatsapp_norm, row.whatsapp_norm);
            if (dup) {
              skipped.push({
                row: row.row,
                name: row.full_name,
                email: row.email,
                reason: `Duplikat email atau WhatsApp (sudah ada tiket ${dup.ticket_code})`,
              });
              continue;
            }

            let ticketCode = generateTicketCode(seminar.code);
            while (db.prepare("SELECT 1 FROM registrations WHERE ticket_code = ?").get(ticketCode)) {
              ticketCode = generateTicketCode(seminar.code);
            }
            const ticketHash = generateTicketHash(id, ticketCode, row.email);
            const inviteToken = generateInviteToken();

            insertStmt.run(
              ticketCode,
              ticketHash,
              id,
              row.full_name,
              row.identity_type,
              row.nim_instansi,
              row.organization,
              row.email,
              row.whatsapp,
              row.whatsapp_norm,
              inviteToken
            );
            currentRegistered += 1;

            // Terbitkan OTP undangan awal + magic link sekali pakai (kode hanya tampil pada DEMO_MODE=1)
            const { challenge } = await createOtpChallenge(
              db,
              {
                seminar_id: id,
                seminar_title: seminar.title,
                purpose: "INVITE_ACCESS",
                channel: "EMAIL",
                email: row.email,
                whatsapp: row.whatsapp,
                recipient_name: row.full_name,
                ticket_code: ticketCode,
              },
              nowFn(),
              { demoMode, allowLiveSmtp: isPremiumPlan(currentOrg.plan) }
            );

            const importItem = {
              row: row.row,
              full_name: row.full_name,
              email: row.email,
              whatsapp: row.whatsapp,
              identity_type: row.identity_type,
              nim_instansi: row.nim_instansi,
              ticket_code: ticketCode,
              delivery_status: challenge.delivery_status,
            };
            if (demoMode) {
              importItem.invite_token = inviteToken;
              importItem.magic_link = `${baseOrigin}/events?claim=${encodeURIComponent(inviteToken)}`;
              importItem.otp_code = challenge.otp_code;
            }
            imported.push(importItem);
          }

          // Otomatis aktifkan mode tertutup jika admin menghendaki (opsional via flag)
          if (body?.switch_to_invite_only && seminar.registration_mode !== "INVITE_ONLY") {
            db.prepare("UPDATE seminars SET registration_mode = 'INVITE_ONLY' WHERE id = ?").run(id);
          }

          broadcastAdminEvent(
            "attendance_update",
            {
              kind: "invite_import",
              seminar_id: id,
              imported_count: imported.length,
              timestamp: new Date(nowFn()).toISOString(),
            },
            sess.orgId
          );
          broadcastAdminEvent(
            "otp_update",
            {
              kind: "invite_import",
              seminar_id: id,
              imported_count: imported.length,
              timestamp: new Date(nowFn()).toISOString(),
            },
            sess.orgId
          );

          return sendJson(res, 201, {
            message: `Berhasil mengimpor ${imported.length} peserta undangan${skipped.length ? ` (${skipped.length} baris dilewati)` : ""}. Tiket unik, link sekali pakai, dan OTP siap digunakan!`,
            format: parsed.format,
            imported_count: imported.length,
            skipped_count: skipped.length,
            imported,
            skipped,
            seminar: toPublicSeminar(getOrgSeminarStmt.get(id, sess.orgId)),
          });
        }

        if (pathname === "/api/admin/seminars" && req.method === "POST") {
          const body = await readJsonBody(req, 4 * 1024 * 1024);
          const check = validateSeminarInput(body);
          if (!check.valid) {
            return sendJson(res, 400, { error: "Data seminar belum lengkap atau tidak valid.", fields: check.errors });
          }

          const d = check.data;
          const planCheck = checkSeminarPlanConstraints(currentOrg, d);
          if (!planCheck.ok) {
            return sendJson(
              res,
              403,
              {
                code: planCheck.code,
                feature: planCheck.feature,
                current_plan: currentOrg.plan,
                upgrade_url: "/admin#billing",
                error: planCheck.error,
              },
              { "Cache-Control": "no-store" }
            );
          }

          let code = d.code || generateSessionCode(d.category);
          while (db.prepare("SELECT 1 FROM seminars WHERE UPPER(code) = UPPER(?)").get(code)) {
            code = generateSessionCode(d.category);
          }
          const slug = allocateUniqueSeminarSlug(db, body?.slug || d.title, code);

          const info = db
            .prepare(`
              INSERT INTO seminars (
                org_id, code, slug, qr_secret, title, category, speaker, organizer, event_date, location,
                latitude, longitude, radius_meters, quota, description, status,
                registration_mode, identity_policy, require_selfie, require_otp,
                certificate_release_mode, require_questionnaire, questionnaire_prompt,
                banner_image, brochure_image
              )
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `)
            .run(
              sess.orgId,
              code,
              slug,
              generateQrSecret(),
              d.title,
              d.category,
              d.speaker,
              d.organizer,
              d.event_date,
              d.location,
              d.latitude,
              d.longitude,
              d.radius_meters,
              d.quota,
              d.description,
              d.status,
              d.registration_mode,
              d.identity_policy,
              d.require_selfie,
              d.require_otp,
              d.certificate_release_mode,
              d.require_questionnaire,
              d.questionnaire_prompt,
              d.banner_image,
              d.brochure_image
            );

          const created = getOrgSeminarStmt.get(Number(info.lastInsertRowid), sess.orgId);
          return sendJson(res, 201, {
            message: "Seminar berhasil dibuat!",
            seminar: toPublicSeminar(created),
          });
        }

        const adminSemIdMatch = pathname.match(/^\/api\/admin\/seminars\/(\d+)$/);
        if (adminSemIdMatch && req.method === "PUT") {
          const id = Number(adminSemIdMatch[1]);
          const existing = getOrgSeminarStmt.get(id, sess.orgId);
          if (!existing) return sendJson(res, 404, { error: "Seminar tidak ditemukan." });

          const body = await readJsonBody(req, 4 * 1024 * 1024);
          const mergedBody = {
            registration_mode: existing.registration_mode || "OPEN",
            identity_policy: existing.identity_policy || "REQUIRED",
            require_selfie: existing.require_selfie || 0,
            require_otp: existing.require_otp || 0,
            certificate_release_mode: existing.certificate_release_mode || "AFTER_FINISH",
            require_questionnaire: existing.require_questionnaire || 0,
            questionnaire_prompt: existing.questionnaire_prompt || DEFAULT_QUESTIONNAIRE_PROMPT,
            banner_image: existing.banner_image || "",
            brochure_image: existing.brochure_image || "",
            ...body,
          };
          const check = validateSeminarInput(mergedBody);
          if (!check.valid) {
            return sendJson(res, 400, { error: "Data seminar belum valid.", fields: check.errors });
          }
          const d = check.data;
          const planCheck = checkSeminarPlanConstraints(currentOrg, d, { editingSeminarId: id });
          if (!planCheck.ok) {
            return sendJson(
              res,
              403,
              {
                code: planCheck.code,
                feature: planCheck.feature,
                current_plan: currentOrg.plan,
                upgrade_url: "/admin#billing",
                error: planCheck.error,
              },
              { "Cache-Control": "no-store" }
            );
          }

          const nextCode = d.code || existing.code;

          const conflict = db
            .prepare("SELECT id FROM seminars WHERE UPPER(code) = UPPER(?) AND id != ?")
            .get(nextCode, id);
          if (conflict) {
            return sendJson(res, 409, { error: `Kode QR ${nextCode} sudah dipakai seminar lain.` });
          }

          db.prepare(`
            UPDATE seminars
            SET code = ?, title = ?, category = ?, speaker = ?, organizer = ?, event_date = ?, location = ?,
                latitude = ?, longitude = ?, radius_meters = ?, quota = ?, description = ?, status = ?,
                registration_mode = ?, identity_policy = ?, require_selfie = ?, require_otp = ?,
                certificate_release_mode = ?, require_questionnaire = ?, questionnaire_prompt = ?,
                banner_image = ?, brochure_image = ?
            WHERE id = ? AND org_id = ?
          `).run(
            nextCode,
            d.title,
            d.category,
            d.speaker,
            d.organizer,
            d.event_date,
            d.location,
            d.latitude,
            d.longitude,
            d.radius_meters,
            d.quota,
            d.description,
            d.status,
            d.registration_mode,
            d.identity_policy,
            d.require_selfie,
            d.require_otp,
            d.certificate_release_mode,
            d.require_questionnaire,
            d.questionnaire_prompt,
            d.banner_image,
            d.brochure_image,
            id,
            sess.orgId
          );

          const updated = getOrgSeminarStmt.get(id, sess.orgId);
          return sendJson(res, 200, {
            message: "Data seminar berhasil diperbarui!",
            seminar: toPublicSeminar(updated),
          });
        }

        if (adminSemIdMatch && req.method === "DELETE") {
          if (!requireOwnerRole(sess, res)) return;
          const id = Number(adminSemIdMatch[1]);
          const existing = getOrgSeminarStmt.get(id, sess.orgId);
          if (!existing) return sendJson(res, 404, { error: "Seminar tidak ditemukan." });

          db.prepare("DELETE FROM seminars WHERE id = ? AND org_id = ?").run(id, sess.orgId);
          return sendJson(res, 200, { message: `Seminar "${existing.title}" berhasil dihapus.` });
        }

        const regenMatch = pathname.match(/^\/api\/admin\/seminars\/(\d+)\/regenerate-qr$/);
        if (regenMatch && req.method === "POST") {
          const id = Number(regenMatch[1]);
          const existing = getOrgSeminarStmt.get(id, sess.orgId);
          if (!existing) return sendJson(res, 404, { error: "Seminar tidak ditemukan." });

          let newCode = generateSessionCode(existing.category);
          while (db.prepare("SELECT 1 FROM seminars WHERE UPPER(code) = UPPER(?)").get(newCode)) {
            newCode = generateSessionCode(existing.category);
          }

          db.prepare("UPDATE seminars SET code = ?, qr_secret = ? WHERE id = ? AND org_id = ?").run(newCode, generateQrSecret(), id, sess.orgId);
          const updated = getOrgSeminarStmt.get(id, sess.orgId);
          const dyn = generateDynamicSessionToken(updated, nowFn());
          return sendJson(res, 200, {
            message: `Kode sesi & secret QR diperbarui menjadi ${newCode} (rotasi otomatis 10 detik).`,
            seminar: toPublicSeminar(updated),
            live_qr: dyn,
          });
        }

        // --- CERTIFICATE RELEASE GATE: FINISH / REOPEN SEMINAR ---
        const finishMatch = pathname.match(/^\/api\/admin\/seminars\/(\d+)\/finish$/);
        if (finishMatch && req.method === "POST") {
          const id = Number(finishMatch[1]);
          const existing = getOrgSeminarStmt.get(id, sess.orgId);
          if (!existing) return sendJson(res, 404, { error: "Seminar tidak ditemukan." });

          const body = await readJsonBody(req);
          if (body?.reopen === true) {
            db.prepare("UPDATE seminars SET finished_at = NULL, status = 'OPEN' WHERE id = ? AND org_id = ?").run(
              id,
              sess.orgId
            );
            const updated = getOrgSeminarStmt.get(id, sess.orgId);
            broadcastAdminEvent(
              "attendance_update",
              { kind: "seminar_reopened", seminar_id: id, timestamp: new Date(nowFn()).toISOString() },
              sess.orgId
            );
            return sendJson(res, 200, {
              message: "Seminar dibuka kembali.",
              seminar: toPublicSeminar(updated),
            });
          }

          const nowIso = new Date(nowFn()).toISOString();
          db.prepare("UPDATE seminars SET finished_at = ?, status = 'CLOSED' WHERE id = ? AND org_id = ?").run(
            nowIso,
            id,
            sess.orgId
          );
          const updated = getOrgSeminarStmt.get(id, sess.orgId);

          const attendedRows = db
            .prepare(`
              SELECT r.*, s.org_id AS seminar_org_id, s.code AS seminar_code, s.title AS seminar_title,
                     s.category AS seminar_category, s.event_date AS seminar_date, s.location AS seminar_location,
                     s.speaker AS seminar_speaker, s.organizer AS seminar_organizer,
                     s.finished_at AS seminar_finished_at, s.certificate_release_mode AS certificate_release_mode,
                     s.require_questionnaire AS require_questionnaire, s.questionnaire_prompt AS questionnaire_prompt,
                     qr.submitted_at AS questionnaire_submitted_at
              FROM registrations r
              JOIN seminars s ON s.id = r.seminar_id
              LEFT JOIN questionnaire_responses qr ON qr.registration_id = r.id
              WHERE r.seminar_id = ? AND r.ticket_status = 'HADIR'
            `)
            .all(id);

          const proto = isRequestHttps(req, trustProxy) ? "https" : "http";
          const baseOrigin = req.headers.host ? `${proto}://${req.headers.host}` : "";
          const checkSentStmt = db.prepare(
            "SELECT id FROM whatsapp_dispatch_logs WHERE org_id = ? AND UPPER(ticket_code) = UPPER(?) AND message_type = 'E_CERTIFICATE' LIMIT 1"
          );
          let dispatchedCount = 0;
          for (const row of attendedRows) {
            if (!computeCertificateGate(row).unlocked) continue;
            if (checkSentStmt.get(sess.orgId, row.ticket_code)) continue;
            try {
              await dispatchCertificateWhatsApp(db, row, {
                baseUrl: baseOrigin,
                org_id: sess.orgId,
                allow_live: isPremiumPlan(currentOrg.plan),
              });
              dispatchedCount += 1;
            } catch {
              // ignore individual dispatch failure
            }
          }

          broadcastAdminEvent(
            "attendance_update",
            { kind: "seminar_finished", seminar_id: id, finished_at: nowIso, dispatched_count: dispatchedCount, timestamp: nowIso },
            sess.orgId
          );

          return sendJson(res, 200, {
            message: "Seminar selesai! Gerbang e-sertifikat kini terbuka untuk peserta hadir.",
            dispatched_count: dispatchedCount,
            seminar: toPublicSeminar(updated),
          });
        }

        // --- ADMIN READ QUESTIONNAIRE RESPONSES ---
        const qRespMatch = pathname.match(/^\/api\/admin\/seminars\/(\d+)\/questionnaire-responses$/);
        if (qRespMatch && req.method === "GET") {
          const id = Number(qRespMatch[1]);
          const seminar = getOrgSeminarStmt.get(id, sess.orgId);
          if (!seminar) return sendJson(res, 404, { error: "Seminar tidak ditemukan." });

          const responses = db
            .prepare(`
              SELECT qr.id, qr.seminar_id, qr.registration_id, qr.ticket_code,
                     r.full_name, r.organization, r.email,
                     qr.rating, qr.question_answer, qr.feedback, qr.submitted_at
              FROM questionnaire_responses qr
              JOIN registrations r ON r.id = qr.registration_id
              WHERE qr.seminar_id = ?
              ORDER BY qr.id DESC
            `)
            .all(id);
          const totalResponses = responses.length;
          const avgRating =
            totalResponses > 0
              ? Math.round((responses.reduce((sum, item) => sum + Number(item.rating || 0), 0) / totalResponses) * 100) / 100
              : 0;

          return sendJson(
            res,
            200,
            {
              seminar_id: seminar.id,
              seminar_title: seminar.title,
              prompt: seminar.questionnaire_prompt || DEFAULT_QUESTIONNAIRE_PROMPT,
              total_responses: totalResponses,
              avg_rating: avgRating,
              responses,
            },
            { "Cache-Control": "no-store" }
          );
        }

        const partMatch = pathname.match(/^\/api\/admin\/seminars\/(\d+)\/participants$/);
        if (partMatch && req.method === "GET") {
          const id = Number(partMatch[1]);
          const seminar = getOrgSeminarStmt.get(id, sess.orgId);
          if (!seminar) return sendJson(res, 404, { error: "Seminar tidak ditemukan." });

          const q = (reqUrl.searchParams.get("q") || "").trim();
          const statusFilter = (reqUrl.searchParams.get("status") || "ALL").trim().toUpperCase();
          const rawParticipants = queryFilteredParticipants(db, id, q, statusFilter, "DESC");
          const latestCertStmt = db.prepare(`
            SELECT id, status, retry_count, created_at
            FROM whatsapp_dispatch_logs
            WHERE org_id = ? AND UPPER(ticket_code) = UPPER(?) AND message_type = 'E_CERTIFICATE'
            ORDER BY id DESC
            LIMIT 1
          `);
          const participants = rawParticipants.map((p) => {
            const certLog = latestCertStmt.get(sess.orgId, p.ticket_code);
            const pGate = computeCertificateGate({
              ...p,
              seminar_finished_at: seminar.finished_at,
              certificate_release_mode: seminar.certificate_release_mode,
              require_questionnaire: seminar.require_questionnaire,
            });
            return {
              ...p,
              questionnaire_submitted: Boolean(p.questionnaire_submitted_at),
              certificate_unlocked: pGate.unlocked,
              certificate_lock_reason: pGate.reason,
              certificate_url: p.ticket_status === "HADIR" ? `/api/certificates/${encodeURIComponent(p.ticket_code)}` : null,
              certificate_pdf_url: p.ticket_status === "HADIR" ? `/api/certificates/${encodeURIComponent(p.ticket_code)}?format=pdf` : null,
              wa_cert_status: certLog?.status || null,
              wa_cert_log_id: certLog?.id || null,
              wa_cert_retry_count: certLog?.retry_count || 0,
            };
          });

          const auditLogs = db
            .prepare(`
              SELECT id, ticket_code, result_code, distance_m, user_lat, user_lng, detail, created_at
              FROM attendance_audit_logs
              WHERE seminar_id = ?
              ORDER BY id DESC
              LIMIT 25
            `)
            .all(id);

          const lpjAllowed = isPremiumPlan(currentOrg.plan);
          const lpj = lpjAllowed
            ? buildAiLpjReport(db, seminar)
            : { draft: "", metrics: null, expenses: [] };
          const notAttended = Math.max(0, seminar.registered_count - seminar.attended_count);
          const attendanceRate = seminar.registered_count > 0 ? Math.round((seminar.attended_count / seminar.registered_count) * 100) : 0;

          return sendJson(res, 200, {
            seminar: toPublicSeminar(seminar),
            retention_days: Number(currentOrg.retention_days || 90),
            role: sess.role,
            lpj_locked: !lpjAllowed,
            stats: {
              total_registered: seminar.registered_count,
              total_attended: seminar.attended_count,
              total_not_attended: notAttended,
              attendance_rate: attendanceRate,
              filtered_count: participants.length,
              query: q,
              status_filter: statusFilter,
            },
            participants,
            audit_logs: auditLogs,
            expenses: lpj.expenses,
            lpj_metrics: lpj.metrics,
            lpj_draft: lpj.draft,
          });
        }

        // --- US-06: ADMIN EXPENSES (HASIL SMART OCR NOTA) & GENERATOR AI LPJ ---
        const expMatch = pathname.match(/^\/api\/admin\/seminars\/(\d+)\/expenses$/);
        if (expMatch && req.method === "GET") {
          const id = Number(expMatch[1]);
          const seminar = getOrgSeminarStmt.get(id, sess.orgId);
          if (!seminar) return sendJson(res, 404, { error: "Seminar tidak ditemukan." });
          const expenses = db
            .prepare("SELECT * FROM seminar_expenses WHERE seminar_id = ? ORDER BY id DESC")
            .all(id);
          return sendJson(res, 200, { expenses });
        }

        if (expMatch && req.method === "POST") {
          if (!requirePremiumFeature(currentOrg, res, "ai_lpj", "Smart OCR Nota & AI LPJ hanya tersedia pada paket Premium.")) {
            return;
          }
          const id = Number(expMatch[1]);
          const seminar = getOrgSeminarStmt.get(id, sess.orgId);
          if (!seminar) return sendJson(res, 404, { error: "Seminar tidak ditemukan." });
          const body = await readJsonBody(req);
          const check = validateExpenseInput(body);
          if (!check.valid) {
            return sendJson(res, 400, { error: "Data nota pengeluaran belum valid.", fields: check.errors });
          }
          const d = check.data;
          const info = db
            .prepare(`
              INSERT INTO seminar_expenses (seminar_id, vendor_name, expense_date, item_summary, amount_idr, ocr_raw_text)
              VALUES (?, ?, ?, ?, ?, ?)
            `)
            .run(id, d.vendor_name, d.expense_date, d.item_summary, d.amount_idr, d.ocr_raw_text);
          const created = db.prepare("SELECT * FROM seminar_expenses WHERE id = ?").get(Number(info.lastInsertRowid));
          const lpj = buildAiLpjReport(db, seminar);
          return sendJson(res, 201, {
            message: "Nota pengeluaran berhasil disimpan & dimasukkan ke AI LPJ!",
            expense: created,
            lpj_draft: lpj.draft,
            lpj_metrics: lpj.metrics,
          });
        }

        const delExpMatch = pathname.match(/^\/api\/admin\/expenses\/(\d+)$/);
        if (delExpMatch && req.method === "DELETE") {
          const expId = Number(delExpMatch[1]);
          const existing = db
            .prepare(`
              SELECT e.* FROM seminar_expenses e
              JOIN seminars s ON s.id = e.seminar_id
              WHERE e.id = ? AND s.org_id = ?
            `)
            .get(expId, sess.orgId);
          if (!existing) return sendJson(res, 404, { error: "Nota tidak ditemukan." });
          db.prepare("DELETE FROM seminar_expenses WHERE id = ?").run(expId);
          return sendJson(res, 200, { message: "Nota pengeluaran dihapus." });
        }

        const genLpjMatch = pathname.match(/^\/api\/admin\/seminars\/(\d+)\/generate-lpj$/);
        if (genLpjMatch && req.method === "POST") {
          if (!requirePremiumFeature(currentOrg, res, "ai_lpj", "Generator AI LPJ otomatis hanya tersedia pada paket Premium.")) {
            return;
          }
          const id = Number(genLpjMatch[1]);
          const seminar = getOrgSeminarStmt.get(id, sess.orgId);
          if (!seminar) return sendJson(res, 404, { error: "Seminar tidak ditemukan." });
          const lpj = buildAiLpjReport(db, seminar);
          return sendJson(res, 200, {
            message: "Draft AI LPJ berhasil digenerate dari data kehadiran & nota OCR!",
            lpj_draft: lpj.draft,
            lpj_metrics: lpj.metrics,
            expenses: lpj.expenses,
          });
        }

        const csvMatch = pathname.match(/^\/api\/admin\/seminars\/(\d+)\/participants\.csv$/);
        if (csvMatch && req.method === "GET") {
          const id = Number(csvMatch[1]);
          const seminar = getOrgSeminarStmt.get(id, sess.orgId);
          if (!seminar) return sendJson(res, 404, { error: "Seminar tidak ditemukan." });

          const q = (reqUrl.searchParams.get("q") || "").trim();
          const statusFilter = (reqUrl.searchParams.get("status") || "ALL").trim().toUpperCase();
          const participants = queryFilteredParticipants(db, id, q, statusFilter, "ASC");

          const header = [
            "Kode Tiket",
            "Token Hash",
            "Nama Lengkap",
            "Jenis Identitas",
            "Nomor Identitas",
            "Instansi",
            "Email",
            "WhatsApp",
            "Status Tiket",
            "Jarak Scan (m)",
            "Waktu Scan",
            "Waktu Daftar",
          ];
          const lines = [header.map(csvCell).join(",")];
          for (const p of participants) {
            lines.push(
              [
                p.ticket_code,
                p.ticket_hash,
                p.full_name,
                p.identity_type || "NIM",
                p.nim_instansi,
                p.organization || "-",
                p.email,
                p.whatsapp,
                p.ticket_status,
                p.scan_distance_m !== null && p.scan_distance_m !== undefined ? `${p.scan_distance_m}m` : "-",
                p.attended_at || "-",
                p.created_at,
              ]
                .map(csvCell)
                .join(",")
            );
          }
          const csvBody = "\uFEFF" + lines.join("\r\n");
          res.writeHead(200, {
            ...BASE_SECURITY_HEADERS,
            "Cache-Control": "no-store",
            "Content-Type": "text/csv; charset=utf-8",
            "Content-Disposition": `attachment; filename="peserta_${seminar.code}.csv"`,
          });
          return res.end(csvBody);
        }

        // --- US-04: EKSPOR DAFTAR HADIR FORMAT EXCEL (.xls SpreadsheetML) ---
        const xlsMatch = pathname.match(/^\/api\/admin\/seminars\/(\d+)\/participants\.xls$/);
        if (xlsMatch && req.method === "GET") {
          const id = Number(xlsMatch[1]);
          const seminar = getOrgSeminarStmt.get(id, sess.orgId);
          if (!seminar) return sendJson(res, 404, { error: "Seminar tidak ditemukan." });

          const q = (reqUrl.searchParams.get("q") || "").trim();
          const statusFilter = (reqUrl.searchParams.get("status") || "ALL").trim().toUpperCase();
          const participants = queryFilteredParticipants(db, id, q, statusFilter, "ASC");
          const xlsBody = buildExcelSpreadsheetXml(seminar, participants, { q, status: statusFilter });

          res.writeHead(200, {
            ...BASE_SECURITY_HEADERS,
            "Cache-Control": "no-store",
            "Content-Type": "application/vnd.ms-excel; charset=utf-8",
            "Content-Disposition": `attachment; filename="daftar_hadir_${seminar.code}.xls"`,
          });
          return res.end(xlsBody);
        }

        return sendJson(res, 404, { error: "Endpoint admin tidak ditemukan." });
      }

      if (pathname.startsWith("/api/")) {
        return sendJson(res, 404, { code: "NOT_FOUND", error: "Endpoint API tidak ditemukan." });
      }

      // --- SEO: ROBOTS.TXT & DYNAMIC SITEMAP.XML ---
      if (pathname === "/robots.txt" && req.method === "GET") {
        const proto = isRequestHttps(req, trustProxy) ? "https" : "http";
        const origin = (process.env.BASE_URL || (req.headers.host ? `${proto}://${req.headers.host}` : "https://presensio.id")).replace(/\/+$/, "");
        const body = [
          "User-agent: *",
          "Allow: /",
          "Allow: /events",
          "Allow: /verify",
          "Allow: /panduan",
          "Allow: /contact",
          "Allow: /privacy",
          "Allow: /terms",
          "Allow: /e/",
          "Allow: /org/",
          "Disallow: /admin",
          "Disallow: /api/",
          "Disallow: /organizer/",
          "",
          `Sitemap: ${origin}/sitemap.xml`,
          "",
        ].join("\n");
        res.writeHead(200, {
          ...BASE_SECURITY_HEADERS,
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "public, max-age=3600",
        });
        return res.end(body);
      }

      if (pathname === "/sitemap.xml" && req.method === "GET") {
        const proto = isRequestHttps(req, trustProxy) ? "https" : "http";
        const origin = (process.env.BASE_URL || (req.headers.host ? `${proto}://${req.headers.host}` : "https://presensio.id")).replace(/\/+$/, "");
        const today = new Date(nowFn()).toISOString().slice(0, 10);
        const escapeXmlUrl = (u) =>
          String(u)
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;")
            .replace(/"/g, "&quot;")
            .replace(/'/g, "&apos;");

        const staticEntries = [
          { path: "/", priority: "1.0", changefreq: "weekly" },
          { path: "/events", priority: "0.9", changefreq: "daily" },
          { path: "/verify", priority: "0.8", changefreq: "monthly" },
          { path: "/panduan", priority: "0.8", changefreq: "monthly" },
          { path: "/contact", priority: "0.7", changefreq: "monthly" },
          { path: "/privacy", priority: "0.5", changefreq: "yearly" },
          { path: "/terms", priority: "0.5", changefreq: "yearly" },
        ];

        const orgSlugs = db
          .prepare("SELECT slug FROM organizations WHERE slug IS NOT NULL AND slug != '' ORDER BY id ASC LIMIT 200")
          .all();
        const semSlugs = db
          .prepare("SELECT slug FROM seminars WHERE slug IS NOT NULL AND slug != '' AND status != 'CLOSED' ORDER BY id DESC LIMIT 500")
          .all();

        const urls = [
          ...staticEntries.map(
            (e) =>
              `  <url><loc>${escapeXmlUrl(`${origin}${e.path}`)}</loc><lastmod>${today}</lastmod><changefreq>${e.changefreq}</changefreq><priority>${e.priority}</priority></url>`
          ),
          ...orgSlugs.map(
            (o) =>
              `  <url><loc>${escapeXmlUrl(`${origin}/org/${encodeURIComponent(o.slug)}`)}</loc><lastmod>${today}</lastmod><changefreq>weekly</changefreq><priority>0.7</priority></url>`
          ),
          ...semSlugs.map(
            (s) =>
              `  <url><loc>${escapeXmlUrl(`${origin}/e/${encodeURIComponent(s.slug)}`)}</loc><lastmod>${today}</lastmod><changefreq>daily</changefreq><priority>0.8</priority></url>`
          ),
        ];

        const xml = [
          '<?xml version="1.0" encoding="UTF-8"?>',
          '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
          ...urls,
          "</urlset>",
          "",
        ].join("\n");

        res.writeHead(200, {
          ...BASE_SECURITY_HEADERS,
          "Content-Type": "application/xml; charset=utf-8",
          "Cache-Control": "public, max-age=600",
        });
        return res.end(xml);
      }

      // --- ROOT LANDING PAGE (/) & MAGIC-LINK REDIRECT TO PARTICIPANT PORTAL (/events) ---
      if (pathname === "/") {
        const claimParam = reqUrl.searchParams.get("claim");
        if (claimParam) {
          res.writeHead(302, {
            ...BASE_SECURITY_HEADERS,
            Location: `/events?claim=${encodeURIComponent(claimParam)}`,
            "Cache-Control": "no-store",
          });
          return res.end();
        }
        const landingHtml = path.join(PUBLIC_DIR, "landing.html");
        if (fs.existsSync(landingHtml)) {
          res.writeHead(200, {
            ...HTML_SECURITY_HEADERS,
            "Cache-Control": "no-cache",
            "Content-Type": "text/html; charset=utf-8",
          });
          return fs.createReadStream(landingHtml).pipe(res);
        }
      }

      // --- NAMED HTML PAGE ROUTES (PORTAL PESERTA /events, ADMIN, PRICING, ORGANIZER AUTH, LEGAL UU PDP) ---
      const htmlRouteMap = {
        "/events": { file: "index.html", noStore: false },
        "/events/": { file: "index.html", noStore: false },
        "/acara": { file: "index.html", noStore: false },
        "/peserta": { file: "index.html", noStore: false },
        "/admin": { file: "admin.html", noStore: true },
        "/admin/": { file: "admin.html", noStore: true },
        "/pricing": { file: "landing.html", noStore: false },
        "/pricing/": { file: "landing.html", noStore: false },
        "/landing": { file: "landing.html", noStore: false },
        "/harga": { file: "landing.html", noStore: false },
        "/organizer/register": { file: "auth.html", noStore: true },
        "/organizer/login": { file: "auth.html", noStore: true },
        "/daftar": { file: "auth.html", noStore: true },
        "/masuk": { file: "auth.html", noStore: true },
        "/privacy": { file: "privacy.html", noStore: false },
        "/kebijakan-privasi": { file: "privacy.html", noStore: false },
        "/terms": { file: "terms.html", noStore: false },
        "/syarat-layanan": { file: "terms.html", noStore: false },
        "/verify": { file: "verify.html", noStore: false },
        "/verify/": { file: "verify.html", noStore: false },
        "/verifikasi": { file: "verify.html", noStore: false },
        "/verifikasi/": { file: "verify.html", noStore: false },
        "/contact": { file: "contact.html", noStore: false },
        "/contact/": { file: "contact.html", noStore: false },
        "/kontak": { file: "contact.html", noStore: false },
        "/bantuan": { file: "contact.html", noStore: false },
        "/panduan": { file: "guide.html", noStore: false },
        "/panduan/": { file: "guide.html", noStore: false },
        "/guide": { file: "guide.html", noStore: false },
        "/docs": { file: "guide.html", noStore: false },
      };

      const matchedPage = htmlRouteMap[pathname];
      if (matchedPage) {
        const pageFile = path.join(PUBLIC_DIR, matchedPage.file);
        if (fs.existsSync(pageFile)) {
          res.writeHead(200, {
            ...HTML_SECURITY_HEADERS,
            "Cache-Control": matchedPage.noStore ? "no-store" : "no-cache",
            "Content-Type": "text/html; charset=utf-8",
          });
          return fs.createReadStream(pageFile).pipe(res);
        }
      }

      // --- PUBLIC DYNAMIC ROUTES: /verify/:code, /e/:slug, /org/:slug ---
      if (/^\/(verify|verifikasi)\/[^/]+\/?$/.test(pathname)) {
        const verifyHtml = path.join(PUBLIC_DIR, "verify.html");
        if (fs.existsSync(verifyHtml)) {
          res.writeHead(200, {
            ...HTML_SECURITY_HEADERS,
            "Cache-Control": "no-cache",
            "Content-Type": "text/html; charset=utf-8",
          });
          return fs.createReadStream(verifyHtml).pipe(res);
        }
      }

      const dedicatedEventRoute = pathname.match(/^\/e\/([^/]+)\/?$/);
      if (dedicatedEventRoute) {
        let slugParam = "";
        try {
          slugParam = decodeURIComponent(dedicatedEventRoute[1]).trim();
        } catch {
          slugParam = "";
        }
        const exists = slugParam ? getSeminarBySlugStmt.get(slugParam, slugParam) : null;
        if (exists) {
          const indexHtml = path.join(PUBLIC_DIR, "index.html");
          res.writeHead(200, {
            ...HTML_SECURITY_HEADERS,
            "Cache-Control": "no-cache",
            "Content-Type": "text/html; charset=utf-8",
          });
          return fs.createReadStream(indexHtml).pipe(res);
        }
      }

      const dedicatedOrgRoute = pathname.match(/^\/org\/([^/]+)\/?$/);
      if (dedicatedOrgRoute) {
        let slugParam = "";
        try {
          slugParam = decodeURIComponent(dedicatedOrgRoute[1]).trim().toLowerCase();
        } catch {
          slugParam = "";
        }
        const exists = slugParam
          ? db.prepare("SELECT id FROM organizations WHERE LOWER(slug) = ?").get(slugParam)
          : null;
        if (exists) {
          const indexHtml = path.join(PUBLIC_DIR, "index.html");
          res.writeHead(200, {
            ...HTML_SECURITY_HEADERS,
            "Cache-Control": "no-cache",
            "Content-Type": "text/html; charset=utf-8",
          });
          return fs.createReadStream(indexHtml).pipe(res);
        }
      }

      // --- STATIC ASSETS ---
      let decodedPath = pathname;
      try {
        decodedPath = decodeURIComponent(pathname);
      } catch {
        res.writeHead(400, BASE_SECURITY_HEADERS);
        return res.end("Bad Request");
      }
      const safeRelPath = decodedPath.replace(/^\/+/, "");
      const filePath = path.resolve(PUBLIC_DIR, safeRelPath);
      if (filePath !== PUBLIC_DIR && !filePath.startsWith(PUBLIC_DIR + path.sep)) {
        res.writeHead(403, BASE_SECURITY_HEADERS);
        return res.end("Forbidden");
      }

      if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
        const ext = path.extname(filePath).toLowerCase();
        const isHtml = ext === ".html";
        const isPrivateHtml = path.basename(filePath) === "admin.html" || path.basename(filePath) === "auth.html";
        res.writeHead(200, {
          ...(isHtml ? HTML_SECURITY_HEADERS : BASE_SECURITY_HEADERS),
          "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
          "Cache-Control": isPrivateHtml ? "no-store" : "no-cache",
        });
        return fs.createReadStream(filePath).pipe(res);
      }

      // --- REAL HTTP 404 PAGE ---
      const notFoundHtml = path.join(PUBLIC_DIR, "404.html");
      if (fs.existsSync(notFoundHtml)) {
        res.writeHead(404, {
          ...HTML_SECURITY_HEADERS,
          "Cache-Control": "no-store",
          "Content-Type": "text/html; charset=utf-8",
        });
        return fs.createReadStream(notFoundHtml).pipe(res);
      }
      res.writeHead(404, { ...BASE_SECURITY_HEADERS, "Content-Type": "text/plain; charset=utf-8" });
      return res.end("404 Halaman tidak ditemukan.");
    } catch (err) {
      if (err?.message === "INVALID_JSON") {
        return sendJson(res, 400, { error: "Format JSON tidak valid." });
      }
      if (err?.message === "PAYLOAD_TOO_LARGE") {
        return sendJson(res, 413, { error: "Ukuran payload terlalu besar." });
      }
      console.error("[presensio-edlink] Error:", err);
      return sendJson(res, 500, { error: "Terjadi kesalahan pada server." });
    }
  });

  server.on("close", () => {
    for (const client of [...sseClients]) {
      try {
        client.res.end();
      } catch {
        // ignore closed stream
      }
    }
    sseClients.clear();
    try {
      db.close();
    } catch {
      // ignore double close
    }
  });

  return { server, db };
}

function loadDotEnvIfPresent(envFilePath) {
  if (!fs.existsSync(envFilePath)) return;
  const lines = fs.readFileSync(envFilePath, "utf8").split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith("\"") && val.endsWith("\"")) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (key && process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  loadDotEnvIfPresent(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", ".env"));
  const port = Number(process.env.PORT || 3080);
  const host = process.env.HOST || (process.env.PORT ? "0.0.0.0" : "127.0.0.1");
  const { server } = createApp();
  server.listen(port, host, () => {
    console.log(`Presensio Brand Landing: http://${host}:${port}/`);
    console.log(`Portal Peserta (/events): http://${host}:${port}/events`);
    console.log(`Organizer Admin Portal:   http://127.0.0.1:${port}/admin`);
  });
}
