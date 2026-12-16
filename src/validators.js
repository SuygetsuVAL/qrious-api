const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const WA_RE = /^(?:\+?62|0)8[1-9][0-9]{7,11}$/;
const VALID_STATUSES = new Set(["OPEN", "SCHEDULED", "CLOSED"]);
const VALID_IDENTITY_TYPES = new Set(["NIM", "NIP", "NIK", "ANGGOTA", "LAINNYA", "UMUM"]);
const VALID_REGISTRATION_MODES = new Set(["OPEN", "INVITE_ONLY"]);
const VALID_IDENTITY_POLICIES = new Set(["REQUIRED", "OPTIONAL", "HIDDEN"]);
const VALID_CERT_RELEASE_MODES = new Set(["IMMEDIATE", "AFTER_FINISH", "AFTER_FINISH_AND_SURVEY"]);
export const DEFAULT_QUESTIONNAIRE_PROMPT =
  "Apa hal paling bermanfaat dari seminar ini atau pertanyaan Anda untuk narasumber?";

export function normalizeWhatsapp(raw) {
  return String(raw || "").replace(/[\s\-().]/g, "");
}

export function normalizeWhatsappKey(raw) {
  const digits = String(raw || "").replace(/\D/g, "");
  if (!digits) return "";
  if (digits.startsWith("0")) return `62${digits.slice(1)}`;
  if (digits.startsWith("62")) return digits;
  if (digits.startsWith("8")) return `62${digits}`;
  return digits;
}

export function validateRegistrationInput(payload, options = {}) {
  const identityPolicy = VALID_IDENTITY_POLICIES.has(String(options.identityPolicy || "REQUIRED").toUpperCase())
    ? String(options.identityPolicy || "REQUIRED").toUpperCase()
    : "REQUIRED";

  const errors = {};
  const seminarId = Number(payload?.seminar_id);
  const fullName = String(payload?.full_name || "").trim();
  const rawIdentityType = String(payload?.identity_type || (identityPolicy === "HIDDEN" ? "LAINNYA" : "NIM"))
    .trim()
    .toUpperCase();
  const identityType = identityPolicy === "HIDDEN" ? "LAINNYA" : rawIdentityType;
  const nimInstansi = identityPolicy === "HIDDEN" ? "" : String(payload?.nim_instansi || "").trim();
  const organization = String(payload?.organization || "").trim();
  const bioNetworking = String(payload?.bio_networking || "").trim();
  const networkingOptIn = payload?.networking_opt_in === undefined ? true : Boolean(payload.networking_opt_in);
  const email = String(payload?.email || "").trim().toLowerCase();
  const whatsapp = normalizeWhatsapp(payload?.whatsapp);
  const whatsappNorm = normalizeWhatsappKey(whatsapp);

  if (!Number.isInteger(seminarId) || seminarId <= 0) {
    errors.seminar_id = "Pilih acara seminar yang valid.";
  }

  if (fullName.length < 3 || fullName.length > 100) {
    errors.full_name = "Nama lengkap wajib diisi (3–100 karakter).";
  }

  if (identityPolicy !== "HIDDEN" && !VALID_IDENTITY_TYPES.has(identityType)) {
    errors.identity_type = "Jenis identitas tidak valid (pilih NIM, NIP, NIK, ANGGOTA, atau LAINNYA).";
  }

  if (identityPolicy === "REQUIRED") {
    if (nimInstansi.length < 4 || nimInstansi.length > 60) {
      errors.nim_instansi = "Nomor Identitas (NIM/NIP/NIK/Nomor Anggota) wajib diisi (minimal 4 karakter).";
    }
  } else if (identityPolicy === "OPTIONAL" && nimInstansi.length > 0) {
    if (nimInstansi.length < 4 || nimInstansi.length > 60) {
      errors.nim_instansi = "Jika diisi, Nomor Identitas harus 4–60 karakter.";
    }
  }

  if (organization.length > 100) {
    errors.organization = "Nama instansi/kampus maksimal 100 karakter.";
  }

  if (bioNetworking.length > 160) {
    errors.bio_networking = "Profil singkat micro-networking maksimal 160 karakter.";
  }

  if (!EMAIL_RE.test(email)) {
    errors.email = "Format email aktif tidak valid (contoh: nama@kampus.ac.id).";
  }

  if (!WA_RE.test(whatsapp)) {
    errors.whatsapp = "Nomor WhatsApp wajib format Indonesia (contoh: 081234567890 atau +6281234567890).";
  }

  return {
    valid: Object.keys(errors).length === 0,
    errors,
    data: {
      seminar_id: seminarId,
      full_name: fullName,
      identity_type: identityType,
      nim_instansi: nimInstansi,
      organization,
      bio_networking: bioNetworking,
      networking_opt_in: networkingOptIn ? 1 : 0,
      email,
      whatsapp,
      whatsapp_norm: whatsappNorm,
    },
  };
}

export function validateExpenseInput(payload) {
  const errors = {};
  const vendorName = String(payload?.vendor_name || "").trim();
  const expenseDate = String(payload?.expense_date || "").trim();
  const itemSummary = String(payload?.item_summary || "").trim();
  const amountIdr = Number(payload?.amount_idr);
  const ocrRawText = String(payload?.ocr_raw_text || "").slice(0, 2000);

  if (vendorName.length < 2 || vendorName.length > 100) {
    errors.vendor_name = "Nama toko/vendor nota wajib diisi.";
  }
  if (expenseDate.length < 4 || expenseDate.length > 40) {
    errors.expense_date = "Tanggal nota wajib diisi.";
  }
  if (itemSummary.length < 3 || itemSummary.length > 260) {
    errors.item_summary = "Rincian item pengeluaran wajib diisi.";
  }
  if (!Number.isInteger(amountIdr) || amountIdr < 0 || amountIdr > 1_000_000_000) {
    errors.amount_idr = "Nominal biaya (Rp) harus berupa angka bulat >= 0.";
  }

  return {
    valid: Object.keys(errors).length === 0,
    errors,
    data: {
      vendor_name: vendorName,
      expense_date: expenseDate,
      item_summary: itemSummary,
      amount_idr: amountIdr,
      ocr_raw_text: ocrRawText,
    },
  };
}

export function validateSeminarInput(payload) {
  const errors = {};
  const title = String(payload?.title || "").trim();
  const category = String(payload?.category || "").trim();
  const speaker = String(payload?.speaker || "").trim();
  const organizer = String(payload?.organizer || "").trim();
  const eventDate = String(payload?.event_date || "").trim();
  const location = String(payload?.location || "").trim();
  const description = String(payload?.description || "").trim();
  const quota = Number(payload?.quota);
  const status = String(payload?.status || "OPEN").trim().toUpperCase();
  const code = String(payload?.code || "").trim().toUpperCase();
  const latitude = payload?.latitude !== undefined && payload?.latitude !== "" ? Number(payload.latitude) : 1.4547;
  const longitude = payload?.longitude !== undefined && payload?.longitude !== "" ? Number(payload.longitude) : 102.1508;
  const radiusMeters =
    payload?.radius_meters !== undefined && payload?.radius_meters !== "" ? Number(payload.radius_meters) : 100;
  const registrationMode = String(payload?.registration_mode || "OPEN").trim().toUpperCase();
  const identityPolicy = String(payload?.identity_policy || "REQUIRED").trim().toUpperCase();
  const requireSelfie = payload?.require_selfie ? 1 : 0;
  const requireOtp = payload?.require_otp ? 1 : 0;
  const certificateReleaseMode = String(payload?.certificate_release_mode || "AFTER_FINISH").trim().toUpperCase();
  const requireQuestionnaire =
    certificateReleaseMode === "AFTER_FINISH_AND_SURVEY" ? 1 : payload?.require_questionnaire ? 1 : 0;
  const rawPrompt = String(payload?.questionnaire_prompt ?? "").trim();
  const questionnairePrompt = rawPrompt || DEFAULT_QUESTIONNAIRE_PROMPT;
  const bannerCheck = validateEventMediaInput(payload?.banner_image, {
    fieldLabel: "Banner acara",
    maxBytes: 1500 * 1024,
  });
  const brochureCheck = validateEventMediaInput(payload?.brochure_image, {
    fieldLabel: "Brosur acara",
    maxBytes: 1500 * 1024,
  });

  if (title.length < 4 || title.length > 140) {
    errors.title = "Judul seminar wajib diisi (4–140 karakter).";
  }
  if (category.length < 2 || category.length > 50) {
    errors.category = "Kategori seminar wajib diisi.";
  }
  if (speaker.length < 3 || speaker.length > 100) {
    errors.speaker = "Nama pembicara wajib diisi.";
  }
  if (organizer.length < 3 || organizer.length > 100) {
    errors.organizer = "Nama penyelenggara wajib diisi.";
  }
  if (eventDate.length < 5 || eventDate.length > 80) {
    errors.event_date = "Tanggal dan jam seminar wajib diisi.";
  }
  if (location.length < 3 || location.length > 120) {
    errors.location = "Lokasi acara wajib diisi.";
  }
  if (!Number.isInteger(quota) || quota < 1 || quota > 10000) {
    errors.quota = "Kuota peserta harus angka antara 1 hingga 10.000.";
  }
  if (description.length < 10 || description.length > 600) {
    errors.description = "Deskripsi seminar minimal 10 karakter.";
  }
  if (!VALID_STATUSES.has(status)) {
    errors.status = "Status harus OPEN, SCHEDULED, atau CLOSED.";
  }
  if (!VALID_REGISTRATION_MODES.has(registrationMode)) {
    errors.registration_mode = "Mode pendaftaran harus OPEN (Terbuka) atau INVITE_ONLY (Tertutup/Undangan).";
  }
  if (!VALID_IDENTITY_POLICIES.has(identityPolicy)) {
    errors.identity_policy = "Kebijakan Nomor Identitas harus REQUIRED, OPTIONAL, atau HIDDEN.";
  }
  if (!VALID_CERT_RELEASE_MODES.has(certificateReleaseMode)) {
    errors.certificate_release_mode =
      "Mode rilis e-sertifikat harus IMMEDIATE, AFTER_FINISH, atau AFTER_FINISH_AND_SURVEY.";
  }
  if (questionnairePrompt.length > 400) {
    errors.questionnaire_prompt = "Pertanyaan kuesioner maksimal 400 karakter.";
  }
  if (code && !/^[A-Z0-9-]{4,24}$/.test(code)) {
    errors.code = "Kode QR hanya boleh huruf kapital, angka, dan tanda hubung (4–24 karakter).";
  }
  if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90) {
    errors.latitude = "Latitude GPS tidak valid (-90 s/d 90).";
  }
  if (!Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
    errors.longitude = "Longitude GPS tidak valid (-180 s/d 180).";
  }
  if (!Number.isInteger(radiusMeters) || radiusMeters < 10 || radiusMeters > 5000) {
    errors.radius_meters = "Radius area geofencing harus antara 10 hingga 5000 meter.";
  }
  if (!bannerCheck.valid) {
    errors.banner_image = bannerCheck.error;
  }
  if (!brochureCheck.valid) {
    errors.brochure_image = brochureCheck.error;
  }

  return {
    valid: Object.keys(errors).length === 0,
    errors,
    data: {
      title,
      category,
      speaker,
      organizer,
      event_date: eventDate,
      location,
      latitude,
      longitude,
      radius_meters: radiusMeters,
      quota,
      description,
      status,
      code,
      registration_mode: registrationMode,
      identity_policy: identityPolicy,
      require_selfie: requireSelfie,
      require_otp: requireOtp,
      certificate_release_mode: certificateReleaseMode,
      require_questionnaire: requireQuestionnaire,
      questionnaire_prompt: questionnairePrompt,
      banner_image: bannerCheck.value,
      brochure_image: brochureCheck.value,
    },
  };
}

export function validateEventMediaInput(raw, { fieldLabel = "Gambar acara", maxBytes = 1500 * 1024 } = {}) {
  if (raw === undefined || raw === null) return { valid: true, value: "" };
  if (typeof raw !== "string") return { valid: false, value: "", error: `${fieldLabel} harus berupa teks path aset atau data URL gambar.` };
  const trimmed = raw.trim();
  if (!trimmed) return { valid: true, value: "" };

  // Allow safe built-in relative asset paths (/assets/banners/... or /assets/brochures/...)
  if (trimmed.startsWith("/assets/")) {
    if (trimmed.includes("..") || !/^\/assets\/[a-zA-Z0-9/_-]+\.(png|jpe?g|webp|svg)$/i.test(trimmed)) {
      return { valid: false, value: "", error: `Path aset ${fieldLabel} tidak valid.` };
    }
    return { valid: true, value: trimmed };
  }

  // Allow base64 image data URLs (PNG/JPEG/WEBP) with strict magic-byte verification
  const match = trimmed.match(/^data:image\/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/=\s]+)$/i);
  if (!match) {
    return {
      valid: false,
      value: "",
      error: `${fieldLabel} harus berupa gambar PNG/JPEG/WEBP (data URL base64) atau path /assets/.`,
    };
  }
  const subtype = match[1].toLowerCase();
  const b64 = match[2].replace(/\s+/g, "");
  const bytes = Buffer.from(b64, "base64");
  if (bytes.length < 32 || bytes.length > maxBytes) {
    return {
      valid: false,
      value: "",
      error: `Ukuran ${fieldLabel} tidak valid (maksimal ${Math.round(maxBytes / 1024)} KB).`,
    };
  }
  if (!hasValidSelfieMagicBytes(bytes, subtype)) {
    return {
      valid: false,
      value: "",
      error: `Signature file ${fieldLabel} tidak cocok dengan format gambar (magic bytes tidak valid).`,
    };
  }
  return { valid: true, value: `data:image/${subtype === "jpg" ? "jpeg" : subtype};base64,${b64}` };
}

function hasValidSelfieMagicBytes(bytes, mimeSubtype) {
  if (!bytes || bytes.length < 12) return false;
  const sub = String(mimeSubtype || "").toLowerCase();
  if (sub === "png") {
    return bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
  }
  if (sub === "jpeg" || sub === "jpg") {
    return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  }
  if (sub === "webp") {
    return (
      bytes[0] === 0x52 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x46 &&
      bytes[8] === 0x57 &&
      bytes[9] === 0x45 &&
      bytes[10] === 0x42 &&
      bytes[11] === 0x50
    );
  }
  return false;
}

export function validateSelfieImageDataUrl(raw) {
  if (!raw || typeof raw !== "string") return { valid: false, error: "Foto selfie tidak ditemukan." };
  const trimmed = raw.trim();
  const match = trimmed.match(/^data:image\/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/=\s]+)$/i);
  if (!match) {
    return { valid: false, error: "Format foto selfie harus gambar JPEG/PNG/WEBP (data URL base64)." };
  }
  const subtype = match[1].toLowerCase();
  const b64 = match[2].replace(/\s+/g, "");
  const bytes = Buffer.from(b64, "base64");
  if (bytes.length < 32 || bytes.length > 600 * 1024) {
    return { valid: false, error: "Ukuran foto selfie tidak valid (maksimal 600 KB)." };
  }
  if (!hasValidSelfieMagicBytes(bytes, subtype)) {
    return { valid: false, error: "Isi biner foto selfie bukan gambar JPEG/PNG/WEBP yang valid." };
  }
  return {
    valid: true,
    dataUrl: `data:image/${subtype === "jpg" ? "jpeg" : subtype};base64,${b64}`,
    byteLength: bytes.length,
  };
}

export function validateBrandingImageDataUrl(raw, label = "Gambar branding") {
  if (!raw || typeof raw !== "string") return { valid: false, error: `${label} tidak ditemukan.` };
  const trimmed = raw.trim();
  const match = trimmed.match(/^data:image\/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/=\s]+)$/i);
  if (!match) {
    return { valid: false, error: `${label} harus berupa gambar PNG, JPEG, atau WEBP (data URL base64).` };
  }
  const subtype = match[1].toLowerCase();
  const b64 = match[2].replace(/\s+/g, "");
  const bytes = Buffer.from(b64, "base64");
  if (bytes.length < 32 || bytes.length > 400 * 1024) {
    return { valid: false, error: `Ukuran ${label.toLowerCase()} maksimal 400 KB.` };
  }
  if (!hasValidSelfieMagicBytes(bytes, subtype)) {
    return { valid: false, error: `Isi biner ${label.toLowerCase()} bukan gambar JPEG/PNG/WEBP yang valid.` };
  }
  return {
    valid: true,
    dataUrl: `data:image/${subtype === "jpg" ? "jpeg" : subtype};base64,${b64}`,
    byteLength: bytes.length,
  };
}

export function validateOrgRegistrationInput(payload) {
  const errors = {};
  const orgName = String(payload?.org_name || payload?.organization_name || "").trim();
  const fullName = String(payload?.full_name || payload?.owner_name || "").trim();
  const email = String(payload?.email || "").trim().toLowerCase();
  const password = String(payload?.password || "");
  const plan = String(payload?.plan || "FREE").trim().toUpperCase();
  const pdpConsent = Boolean(payload?.pdp_consent);

  if (orgName.length < 3 || orgName.length > 100) {
    errors.org_name = "Nama organisasi wajib diisi (3–100 karakter).";
  }
  if (fullName.length < 3 || fullName.length > 100) {
    errors.full_name = "Nama lengkap Owner wajib diisi (3–100 karakter).";
  }
  if (!EMAIL_RE.test(email)) {
    errors.email = "Format email organisasi tidak valid.";
  }
  if (password.length < 8 || password.length > 128) {
    errors.password = "Kata sandi minimal 8 karakter.";
  }
  if (plan !== "FREE" && plan !== "PREMIUM") {
    errors.plan = "Pilihan paket harus FREE atau PREMIUM.";
  }
  if (!pdpConsent) {
    errors.pdp_consent = "Anda wajib menyetujui Kebijakan Privasi (UU PDP) & Syarat Layanan.";
  }

  return {
    valid: Object.keys(errors).length === 0,
    errors,
    data: {
      org_name: orgName,
      full_name: fullName,
      email,
      password,
      plan,
      pdp_consent: pdpConsent,
    },
  };
}

export function validateTeamMemberInput(payload) {
  const errors = {};
  const fullName = String(payload?.full_name || "").trim();
  const email = String(payload?.email || "").trim().toLowerCase();
  const password = String(payload?.password || "");
  const role = String(payload?.role || "PANITIA").trim().toUpperCase();

  if (fullName.length < 3 || fullName.length > 100) {
    errors.full_name = "Nama anggota tim wajib diisi (3–100 karakter).";
  }
  if (!EMAIL_RE.test(email)) {
    errors.email = "Format email anggota tim tidak valid.";
  }
  if (password.length < 8 || password.length > 128) {
    errors.password = "Kata sandi sementara minimal 8 karakter.";
  }
  if (role !== "OWNER" && role !== "PANITIA") {
    errors.role = "Peran harus OWNER atau PANITIA.";
  }

  return {
    valid: Object.keys(errors).length === 0,
    errors,
    data: { full_name: fullName, email, password, role },
  };
}

export function validateOrgSettingsInput(payload) {
  const errors = {};
  const name = String(payload?.name || "").trim();
  const retentionDays = Number(payload?.retention_days ?? 90);
  const dpoEmail = String(payload?.dpo_email || "").trim().toLowerCase();
  const certSignerName = String(payload?.cert_signer_name || "").trim();
  const certSignerTitle = String(payload?.cert_signer_title || "").trim();

  if (name.length < 3 || name.length > 100) {
    errors.name = "Nama organisasi wajib diisi (3–100 karakter).";
  }
  if (!Number.isInteger(retentionDays) || retentionDays < 7 || retentionDays > 365) {
    errors.retention_days = "Masa retensi data UU PDP harus antara 7 hingga 365 hari.";
  }
  if (dpoEmail && !EMAIL_RE.test(dpoEmail)) {
    errors.dpo_email = "Format email kontak privasi/DPO tidak valid.";
  }
  if (certSignerName.length > 100) {
    errors.cert_signer_name = "Nama penandatangan maksimal 100 karakter.";
  }
  if (certSignerTitle.length > 100) {
    errors.cert_signer_title = "Jabatan penandatangan maksimal 100 karakter.";
  }

  let certLogoData = undefined;
  if (payload?.clear_cert_logo) {
    certLogoData = null;
  } else if (payload?.cert_logo_data) {
    const chk = validateBrandingImageDataUrl(payload.cert_logo_data, "Logo sertifikat");
    if (!chk.valid) errors.cert_logo_data = chk.error;
    else certLogoData = chk.dataUrl;
  }

  let certSignatureData = undefined;
  if (payload?.clear_cert_signature) {
    certSignatureData = null;
  } else if (payload?.cert_signature_data) {
    const chk = validateBrandingImageDataUrl(payload.cert_signature_data, "Tanda tangan sertifikat");
    if (!chk.valid) errors.cert_signature_data = chk.error;
    else certSignatureData = chk.dataUrl;
  }

  return {
    valid: Object.keys(errors).length === 0,
    errors,
    data: {
      name,
      retention_days: retentionDays,
      dpo_email: dpoEmail,
      cert_signer_name: certSignerName,
      cert_signer_title: certSignerTitle,
      cert_logo_data: certLogoData,
      cert_signature_data: certSignatureData,
    },
  };
}
