import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { generateQrSecret, generateTicketHash } from "./qr_security.js";

function ensureColumn(db, table, colName, colDef) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!cols.some((c) => c.name === colName)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${colName} ${colDef}`);
    return true;
  }
  return false;
}

export function normalizeWhatsappDigits(raw) {
  const digits = String(raw || "").replace(/\D/g, "");
  if (!digits) return "";
  if (digits.startsWith("0")) return `62${digits.slice(1)}`;
  if (digits.startsWith("62")) return digits;
  if (digits.startsWith("8")) return `62${digits}`;
  return digits;
}

export function slugifyText(raw, fallback = "acara") {
  const base = String(raw || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 68);
  return base || fallback;
}

export function allocateUniqueSeminarSlug(db, rawTitle, fallbackCode = "", excludeId = null) {
  const base = slugifyText(rawTitle, slugifyText(fallbackCode, "seminar"));
  let candidate = base;
  let seq = 2;
  const checkStmt = excludeId
    ? db.prepare("SELECT id FROM seminars WHERE slug = ? AND id != ?")
    : db.prepare("SELECT id FROM seminars WHERE slug = ?");
  while (true) {
    const exists = excludeId ? checkStmt.get(candidate, excludeId) : checkStmt.get(candidate);
    if (!exists) return candidate;
    candidate = `${base.slice(0, 62)}-${seq}`;
    seq += 1;
  }
}

function migrateLegacyRegistrationUniqueConstraint(db) {
  const meta = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'registrations'").get();
  if (!meta?.sql || !/UNIQUE\s*\(\s*seminar_id\s*,\s*nim_instansi\s*\)/i.test(meta.sql)) {
    return;
  }

  // Safely rebuild registrations table without strict UNIQUE(seminar_id, nim_instansi)
  // so OPTIONAL / HIDDEN identity policies can store empty nim_instansi without collision.
  const cols = db.prepare("PRAGMA table_info(registrations)").all().map((c) => c.name);
  db.exec("PRAGMA foreign_keys = OFF;");
  db.exec("BEGIN TRANSACTION;");
  try {
    db.exec(`
      CREATE TABLE registrations_v2 (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ticket_code TEXT NOT NULL UNIQUE,
        ticket_hash TEXT NOT NULL DEFAULT '',
        seminar_id INTEGER NOT NULL,
        full_name TEXT NOT NULL,
        identity_type TEXT NOT NULL DEFAULT 'NIM',
        nim_instansi TEXT NOT NULL DEFAULT '',
        organization TEXT NOT NULL DEFAULT '',
        bio_networking TEXT NOT NULL DEFAULT '',
        networking_opt_in INTEGER NOT NULL DEFAULT 1,
        email TEXT NOT NULL,
        whatsapp TEXT NOT NULL,
        whatsapp_norm TEXT NOT NULL DEFAULT '',
        contact_verified_at TEXT,
        registration_source TEXT NOT NULL DEFAULT 'PUBLIC',
        invite_token TEXT,
        invite_token_used_at TEXT,
        selfie_image TEXT,
        ticket_status TEXT NOT NULL DEFAULT 'TERDAFTAR' CHECK (ticket_status IN ('TERDAFTAR', 'HADIR', 'BATAL')),
        attended_at TEXT,
        scan_lat REAL,
        scan_lng REAL,
        scan_distance_m REAL,
        device_id TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        FOREIGN KEY (seminar_id) REFERENCES seminars(id) ON DELETE CASCADE,
        UNIQUE (seminar_id, email)
      );
    `);

    const targetCols = [
      "id",
      "ticket_code",
      "ticket_hash",
      "seminar_id",
      "full_name",
      "identity_type",
      "nim_instansi",
      "organization",
      "bio_networking",
      "networking_opt_in",
      "email",
      "whatsapp",
      "whatsapp_norm",
      "contact_verified_at",
      "registration_source",
      "invite_token",
      "invite_token_used_at",
      "selfie_image",
      "ticket_status",
      "attended_at",
      "scan_lat",
      "scan_lng",
      "scan_distance_m",
      "device_id",
      "created_at",
    ].filter((c) => cols.includes(c));

    const colList = targetCols.join(", ");
    db.exec(`INSERT INTO registrations_v2 (${colList}) SELECT ${colList} FROM registrations;`);
    db.exec("DROP TABLE registrations;");
    db.exec("ALTER TABLE registrations_v2 RENAME TO registrations;");
    db.exec("COMMIT;");
  } catch (err) {
    db.exec("ROLLBACK;");
    throw err;
  } finally {
    db.exec("PRAGMA foreign_keys = ON;");
  }
}

export function createDatabase(dbPath) {
  const dir = path.dirname(dbPath);
  if (dir && dir !== "." && !fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS organizations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      slug TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      plan TEXT NOT NULL DEFAULT 'FREE' CHECK (plan IN ('FREE', 'PREMIUM')),
      billing_cycle TEXT NOT NULL DEFAULT 'MONTHLY' CHECK (billing_cycle IN ('MONTHLY', 'ANNUAL')),
      plan_expires_at TEXT,
      retention_days INTEGER NOT NULL DEFAULT 90 CHECK (retention_days >= 7 AND retention_days <= 365),
      dpo_email TEXT NOT NULL DEFAULT '',
      cert_logo_data TEXT,
      cert_signature_data TEXT,
      cert_signer_name TEXT NOT NULL DEFAULT '',
      cert_signer_title TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS organizer_users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      org_id INTEGER NOT NULL,
      username TEXT NOT NULL UNIQUE,
      email TEXT NOT NULL UNIQUE,
      full_name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'PANITIA' CHECK (role IN ('OWNER', 'PANITIA')),
      status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'DISABLED')),
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS billing_invoices (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      invoice_no TEXT NOT NULL UNIQUE,
      org_id INTEGER NOT NULL,
      plan TEXT NOT NULL,
      billing_cycle TEXT NOT NULL DEFAULT 'MONTHLY',
      amount_idr INTEGER NOT NULL CHECK (amount_idr >= 0),
      status TEXT NOT NULL DEFAULT 'PAID',
      payment_method TEXT NOT NULL DEFAULT 'SIMULASI_QRIS',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS seminars (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      org_id INTEGER NOT NULL DEFAULT 1,
      code TEXT NOT NULL UNIQUE,
      slug TEXT NOT NULL DEFAULT '',
      qr_secret TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL,
      category TEXT NOT NULL,
      speaker TEXT NOT NULL,
      organizer TEXT NOT NULL,
      event_date TEXT NOT NULL,
      location TEXT NOT NULL,
      latitude REAL NOT NULL DEFAULT 1.454700,
      longitude REAL NOT NULL DEFAULT 102.150800,
      radius_meters INTEGER NOT NULL DEFAULT 100 CHECK (radius_meters >= 10),
      quota INTEGER NOT NULL CHECK (quota > 0),
      description TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'SCHEDULED', 'CLOSED')),
      registration_mode TEXT NOT NULL DEFAULT 'OPEN' CHECK (registration_mode IN ('OPEN', 'INVITE_ONLY')),
      identity_policy TEXT NOT NULL DEFAULT 'REQUIRED' CHECK (identity_policy IN ('REQUIRED', 'OPTIONAL', 'HIDDEN')),
      require_selfie INTEGER NOT NULL DEFAULT 0,
      require_otp INTEGER NOT NULL DEFAULT 0,
      certificate_release_mode TEXT NOT NULL DEFAULT 'AFTER_FINISH',
      require_questionnaire INTEGER NOT NULL DEFAULT 0,
      questionnaire_prompt TEXT NOT NULL DEFAULT 'Apa hal paling bermanfaat dari seminar ini atau pertanyaan Anda untuk narasumber?',
      finished_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS registrations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ticket_code TEXT NOT NULL UNIQUE,
      ticket_hash TEXT NOT NULL DEFAULT '',
      seminar_id INTEGER NOT NULL,
      full_name TEXT NOT NULL,
      identity_type TEXT NOT NULL DEFAULT 'NIM',
      nim_instansi TEXT NOT NULL DEFAULT '',
      organization TEXT NOT NULL DEFAULT '',
      bio_networking TEXT NOT NULL DEFAULT '',
      networking_opt_in INTEGER NOT NULL DEFAULT 1,
      email TEXT NOT NULL,
      whatsapp TEXT NOT NULL,
      whatsapp_norm TEXT NOT NULL DEFAULT '',
      contact_verified_at TEXT,
      registration_source TEXT NOT NULL DEFAULT 'PUBLIC',
      invite_token TEXT,
      invite_token_used_at TEXT,
      selfie_image TEXT,
      ticket_status TEXT NOT NULL DEFAULT 'TERDAFTAR' CHECK (ticket_status IN ('TERDAFTAR', 'HADIR', 'BATAL')),
      attended_at TEXT,
      scan_lat REAL,
      scan_lng REAL,
      scan_distance_m REAL,
      device_id TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (seminar_id) REFERENCES seminars(id) ON DELETE CASCADE,
      UNIQUE (seminar_id, email)
    );

    CREATE TABLE IF NOT EXISTS otp_challenges (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      seminar_id INTEGER NOT NULL,
      purpose TEXT NOT NULL CHECK (purpose IN ('REGISTER_OPEN', 'INVITE_ACCESS')),
      channel TEXT NOT NULL DEFAULT 'EMAIL_SIMULATION',
      recipient_email TEXT NOT NULL DEFAULT '',
      recipient_wa TEXT NOT NULL DEFAULT '',
      recipient_name TEXT NOT NULL DEFAULT '',
      ticket_code TEXT NOT NULL DEFAULT '',
      otp_code TEXT NOT NULL,
      verification_token TEXT NOT NULL DEFAULT '',
      delivery_mode TEXT NOT NULL DEFAULT 'simulation',
      delivery_status TEXT NOT NULL DEFAULT 'SENT_SIMULATION',
      delivery_detail TEXT NOT NULL DEFAULT '',
      attempts INTEGER NOT NULL DEFAULT 0,
      expires_at TEXT NOT NULL,
      verified_at TEXT,
      consumed_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (seminar_id) REFERENCES seminars(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS seminar_expenses (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      seminar_id INTEGER NOT NULL,
      vendor_name TEXT NOT NULL,
      expense_date TEXT NOT NULL,
      item_summary TEXT NOT NULL,
      amount_idr INTEGER NOT NULL CHECK (amount_idr >= 0),
      ocr_raw_text TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (seminar_id) REFERENCES seminars(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS attendance_audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      seminar_id INTEGER,
      ticket_code TEXT NOT NULL,
      result_code TEXT NOT NULL,
      distance_m REAL,
      user_lat REAL,
      user_lng REAL,
      detail TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS whatsapp_dispatch_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      org_id INTEGER NOT NULL DEFAULT 1,
      seminar_id INTEGER,
      ticket_code TEXT NOT NULL DEFAULT '',
      recipient_name TEXT NOT NULL DEFAULT '',
      recipient_wa TEXT NOT NULL,
      message_type TEXT NOT NULL DEFAULT 'TEST_READINESS',
      mode TEXT NOT NULL DEFAULT 'sandbox',
      status TEXT NOT NULL,
      http_status INTEGER NOT NULL DEFAULT 200,
      attachment_url TEXT NOT NULL DEFAULT '',
      attachment_filename TEXT NOT NULL DEFAULT '',
      retry_count INTEGER NOT NULL DEFAULT 0,
      detail TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS admin_sessions (
      token_hash TEXT PRIMARY KEY,
      user_id INTEGER,
      org_id INTEGER NOT NULL DEFAULT 1,
      username TEXT NOT NULL,
      email TEXT NOT NULL DEFAULT '',
      full_name TEXT NOT NULL DEFAULT '',
      role TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS contact_inquiries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      inquiry_code TEXT NOT NULL UNIQUE,
      inquiry_type TEXT NOT NULL DEFAULT 'KAMPUS_INSTANSI',
      full_name TEXT NOT NULL,
      organization_name TEXT NOT NULL DEFAULT '',
      email TEXT NOT NULL,
      whatsapp TEXT NOT NULL DEFAULT '',
      estimated_participants TEXT NOT NULL DEFAULT '',
      message TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'NEW' CHECK (status IN ('NEW', 'IN_PROGRESS', 'RESOLVED')),
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS password_reset_tokens (
      token_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      email TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      used_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES organizer_users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS participant_users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      full_name TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE,
      whatsapp TEXT NOT NULL DEFAULT '',
      whatsapp_norm TEXT NOT NULL DEFAULT '',
      identity_type TEXT NOT NULL DEFAULT 'NIM',
      nim_instansi TEXT NOT NULL DEFAULT '',
      organization TEXT NOT NULL DEFAULT '',
      password_hash TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS participant_sessions (
      token_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES participant_users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS participant_notes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      seminar_id INTEGER,
      seminar_title TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      is_pinned INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES participant_users(id) ON DELETE CASCADE,
      FOREIGN KEY (seminar_id) REFERENCES seminars(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS questionnaire_responses (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      seminar_id INTEGER NOT NULL,
      registration_id INTEGER NOT NULL UNIQUE,
      ticket_code TEXT NOT NULL UNIQUE,
      rating INTEGER NOT NULL CHECK (rating >= 1 AND rating <= 5),
      question_answer TEXT NOT NULL DEFAULT '',
      feedback TEXT NOT NULL DEFAULT '',
      submitted_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (seminar_id) REFERENCES seminars(id) ON DELETE CASCADE,
      FOREIGN KEY (registration_id) REFERENCES registrations(id) ON DELETE CASCADE
    );
  `);

  // Safe migration for pre-existing local SQLite databases
  migrateLegacyRegistrationUniqueConstraint(db);

  ensureColumn(db, "seminars", "org_id", "INTEGER NOT NULL DEFAULT 1");
  ensureColumn(db, "seminars", "slug", "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, "seminars", "qr_secret", "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, "seminars", "latitude", "REAL NOT NULL DEFAULT 1.454700");
  ensureColumn(db, "seminars", "longitude", "REAL NOT NULL DEFAULT 102.150800");
  ensureColumn(db, "seminars", "radius_meters", "INTEGER NOT NULL DEFAULT 100");
  ensureColumn(db, "seminars", "registration_mode", "TEXT NOT NULL DEFAULT 'OPEN'");
  ensureColumn(db, "seminars", "identity_policy", "TEXT NOT NULL DEFAULT 'REQUIRED'");
  ensureColumn(db, "seminars", "require_selfie", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "seminars", "require_otp", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "seminars", "banner_image", "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, "seminars", "brochure_image", "TEXT NOT NULL DEFAULT ''");
  const addedCertReleaseMode = ensureColumn(db, "seminars", "certificate_release_mode", "TEXT NOT NULL DEFAULT 'AFTER_FINISH'");
  ensureColumn(db, "seminars", "require_questionnaire", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(
    db,
    "seminars",
    "questionnaire_prompt",
    "TEXT NOT NULL DEFAULT 'Apa hal paling bermanfaat dari seminar ini atau pertanyaan Anda untuk narasumber?'"
  );
  ensureColumn(db, "seminars", "finished_at", "TEXT");

  ensureColumn(db, "registrations", "ticket_hash", "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, "registrations", "scan_lat", "REAL");
  ensureColumn(db, "registrations", "scan_lng", "REAL");
  ensureColumn(db, "registrations", "scan_distance_m", "REAL");
  ensureColumn(db, "registrations", "identity_type", "TEXT NOT NULL DEFAULT 'NIM'");
  ensureColumn(db, "registrations", "organization", "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, "registrations", "bio_networking", "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, "registrations", "networking_opt_in", "INTEGER NOT NULL DEFAULT 1");
  ensureColumn(db, "registrations", "device_id", "TEXT");
  ensureColumn(db, "registrations", "whatsapp_norm", "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, "registrations", "contact_verified_at", "TEXT");
  ensureColumn(db, "registrations", "registration_source", "TEXT NOT NULL DEFAULT 'PUBLIC'");
  ensureColumn(db, "registrations", "invite_token", "TEXT");
  ensureColumn(db, "registrations", "invite_token_used_at", "TEXT");
  ensureColumn(db, "registrations", "selfie_image", "TEXT");
  ensureColumn(db, "registrations", "pdp_consent_at", "TEXT");
  ensureColumn(db, "registrations", "selfie_consent_at", "TEXT");
  ensureColumn(db, "registrations", "anonymized_at", "TEXT");
  ensureColumn(db, "registrations", "participant_user_id", "INTEGER");

  ensureColumn(db, "whatsapp_dispatch_logs", "org_id", "INTEGER NOT NULL DEFAULT 1");
  ensureColumn(db, "whatsapp_dispatch_logs", "recipient_name", "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, "whatsapp_dispatch_logs", "attachment_url", "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, "whatsapp_dispatch_logs", "attachment_filename", "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, "whatsapp_dispatch_logs", "retry_count", "INTEGER NOT NULL DEFAULT 0");

  ensureColumn(db, "admin_sessions", "user_id", "INTEGER");
  ensureColumn(db, "admin_sessions", "org_id", "INTEGER NOT NULL DEFAULT 1");
  ensureColumn(db, "admin_sessions", "email", "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, "admin_sessions", "full_name", "TEXT NOT NULL DEFAULT ''");

  // Helpful indexes for US-07 & Multi-Tenant fast lookups
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_reg_seminar_wa_norm ON registrations (seminar_id, whatsapp_norm);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_reg_invite_token ON registrations (invite_token) WHERE invite_token IS NOT NULL AND invite_token != '';
    CREATE INDEX IF NOT EXISTS idx_otp_seminar_created ON otp_challenges (seminar_id, id DESC);
    CREATE INDEX IF NOT EXISTS idx_seminars_org_id ON seminars (org_id, id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_seminars_slug ON seminars (slug) WHERE slug IS NOT NULL AND slug != '';
    CREATE INDEX IF NOT EXISTS idx_org_users_org_id ON organizer_users (org_id, id);
    CREATE INDEX IF NOT EXISTS idx_invoices_org_id ON billing_invoices (org_id, id DESC);
    CREATE INDEX IF NOT EXISTS idx_wa_logs_org_id ON whatsapp_dispatch_logs (org_id, id DESC);
    CREATE INDEX IF NOT EXISTS idx_contact_inquiries_created ON contact_inquiries (id DESC);
    CREATE INDEX IF NOT EXISTS idx_participant_notes_user ON participant_notes (user_id, is_pinned DESC, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_reg_participant_user ON registrations (participant_user_id, id DESC);
    CREATE INDEX IF NOT EXISTS idx_qresp_seminar ON questionnaire_responses (seminar_id, id DESC);
  `);

  seedDefaultOrganization(db);
  seedInitialSeminars(db);
  backfillSecretsAndHashes(db, { addedCertReleaseMode });
  return db;
}

function seedDefaultOrganization(db) {
  const existing = db.prepare("SELECT id FROM organizations WHERE id = 1").get();
  if (existing) return;
  db.prepare(`
    INSERT INTO organizations (
      id, slug, name, plan, billing_cycle, retention_days, dpo_email, cert_signer_name, cert_signer_title
    )
    VALUES (1, 'presensio-kampus', 'Presensio Kampus (Default)', 'PREMIUM', 'ANNUAL', 90, 'privasi@presensio.id', 'Himpunan Mahasiswa RPL', 'Penyelenggara Resmi')
  `).run();
}

function backfillSecretsAndHashes(db, { addedCertReleaseMode = false } = {}) {
  const missingSecrets = db.prepare("SELECT id FROM seminars WHERE qr_secret = '' OR qr_secret IS NULL").all();
  const updSecret = db.prepare("UPDATE seminars SET qr_secret = ? WHERE id = ?");
  for (const row of missingSecrets) {
    updSecret.run(generateQrSecret(), row.id);
  }

  const missingSlugs = db.prepare("SELECT id, title, code FROM seminars WHERE slug = '' OR slug IS NULL").all();
  const updSlug = db.prepare("UPDATE seminars SET slug = ? WHERE id = ?");
  for (const row of missingSlugs) {
    updSlug.run(allocateUniqueSeminarSlug(db, row.title, row.code, row.id), row.id);
  }

  const missingHashes = db
    .prepare("SELECT id, seminar_id, ticket_code, email FROM registrations WHERE ticket_hash = '' OR ticket_hash IS NULL")
    .all();
  const updHash = db.prepare("UPDATE registrations SET ticket_hash = ? WHERE id = ?");
  for (const row of missingHashes) {
    updHash.run(generateTicketHash(row.seminar_id, row.ticket_code, row.email), row.id);
  }

  const missingWaNorm = db
    .prepare("SELECT id, whatsapp FROM registrations WHERE whatsapp_norm = '' OR whatsapp_norm IS NULL")
    .all();
  const updWa = db.prepare("UPDATE registrations SET whatsapp_norm = ? WHERE id = ?");
  for (const row of missingWaNorm) {
    updWa.run(normalizeWhatsappDigits(row.whatsapp), row.id);
  }

  // Backfill crisp high-DPI PNG banner & brochure assets for seeded seminars (handles rotated codes too)
  const seededMediaRules = [
    {
      match: (r) => r.code === "SEM26-8492" || r.code === "SEM26-8822" || /Rekayasa Perangkat Lunak/i.test(r.title || ""),
      banner: "/assets/banners/seminar-rpl-ai.png",
      brochure: "/assets/brochures/seminar-rpl-ai-poster.png",
      legacyBanners: ["", "/assets/banners/seminar-rpl-ai.svg"],
      legacyBrochures: ["", "/assets/brochures/seminar-rpl-ai-poster.svg"],
    },
    {
      match: (r) => r.code === "UIX26-3104" || /Lokakarya Praktis UI\/UX/i.test(r.title || ""),
      banner: "/assets/banners/lokakarya-uiux.png",
      brochure: "/assets/brochures/lokakarya-uiux-poster.png",
      legacyBanners: ["", "/assets/banners/lokakarya-uiux.svg"],
      legacyBrochures: ["", "/assets/brochures/lokakarya-uiux-poster.svg"],
    },
    {
      match: (r) => r.code === "DMO26-5521" || /Demo Day & Pameran Proyek/i.test(r.title || ""),
      banner: "/assets/banners/demo-day-ti.png",
      brochure: "/assets/brochures/demo-day-ti-poster.png",
      legacyBanners: ["", "/assets/banners/demo-day-ti.svg"],
      legacyBrochures: ["", "/assets/brochures/demo-day-ti-poster.svg"],
    },
  ];
  const allSeminars = db.prepare("SELECT id, code, title, banner_image, brochure_image FROM seminars").all();
  const updBannerById = db.prepare("UPDATE seminars SET banner_image = ? WHERE id = ?");
  const updBrochureById = db.prepare("UPDATE seminars SET brochure_image = ? WHERE id = ?");
  for (const row of allSeminars) {
    const rule = seededMediaRules.find((r) => r.match(row));
    if (!rule) continue;
    const curBanner = (row.banner_image || "").trim();
    const curBrochure = (row.brochure_image || "").trim();
    if (rule.legacyBanners.includes(curBanner)) {
      updBannerById.run(rule.banner, row.id);
    }
    if (rule.legacyBrochures.includes(curBrochure)) {
      updBrochureById.run(rule.brochure, row.id);
    }
  }

  if (addedCertReleaseMode) {
    db.prepare(`
      UPDATE seminars
      SET certificate_release_mode = 'AFTER_FINISH_AND_SURVEY',
          require_questionnaire = 1
      WHERE code = 'DMO26-5521' OR title LIKE '%Demo Day & Pameran Proyek%'
    `).run();
  }
}

function seedInitialSeminars(db) {
  const countRow = db.prepare("SELECT COUNT(*) AS cnt FROM seminars").get();
  if (countRow && countRow.cnt > 0) return;

  const insert = db.prepare(`
    INSERT INTO seminars (
      code, qr_secret, title, category, speaker, organizer, event_date, location,
      latitude, longitude, radius_meters, quota, description, status,
      registration_mode, identity_policy, require_selfie, require_otp,
      certificate_release_mode, require_questionnaire
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const seeds = [
    [
      "SEM26-8492",
      generateQrSecret(),
      "Seminar Nasional Rekayasa Perangkat Lunak & AI",
      "Seminar Nasional",
      "Dr. Hendra Wijaya, M.Kom",
      "Himpunan Mahasiswa RPL",
      "18 Des 2026, 08:30 WIB",
      "Auditorium Utama Kampus",
      1.4547,
      102.1508,
      100,
      200,
      "Membahas arsitektur web responsif, keamanan aplikasi, serta otomatisasi presensi acara kampus berbasis QR dinamis 10 detik & GPS geofencing EdLink.",
      "OPEN",
      "OPEN",
      "REQUIRED",
      0,
      0,
      "AFTER_FINISH",
      0,
    ],
    [
      "UIX26-3104",
      generateQrSecret(),
      "Lokakarya Praktis UI/UX & Design System Figma",
      "Lokakarya",
      "Nadia Kusuma, S.Ds",
      "Komunitas Desain Kampus",
      "20 Des 2026, 13:00 WIB",
      "Lab Multimedia 2",
      1.4551,
      102.1512,
      80,
      60,
      "Workshop hands-on membangun design system, komponen reusable, dan clickable prototype di Figma.",
      "SCHEDULED",
      "OPEN",
      "OPTIONAL",
      0,
      0,
      "AFTER_FINISH",
      0,
    ],
    [
      "DMO26-5521",
      generateQrSecret(),
      "Demo Day & Pameran Proyek Mahasiswa TI",
      "Demo Day",
      "Tim Inkubator Bisnis Kampus",
      "Program Studi Teknik Informatika",
      "22 Des 2026, 09:00 WIB",
      "Aula Fakultas Teknologi",
      1.4542,
      102.1503,
      120,
      150,
      "Pameran karya tugas akhir dan produk perangkat lunak mahasiswa semester berjalan terbuka untuk umum (verifikasi OTP & opsional selfie check-in).",
      "OPEN",
      "OPEN",
      "OPTIONAL",
      1,
      1,
      "AFTER_FINISH_AND_SURVEY",
      1,
    ],
  ];

  for (const s of seeds) {
    insert.run(...s);
  }
}
