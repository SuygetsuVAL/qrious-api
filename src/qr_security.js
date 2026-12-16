import crypto from "node:crypto";

export const QR_ROTATION_MS = 10000;

export function generateQrSecret() {
  return crypto.randomBytes(24).toString("hex");
}

export function generateTicketHash(seminarId, ticketCode, email) {
  return crypto
    .createHash("sha256")
    .update(`${seminarId}:${ticketCode}:${String(email || "").toLowerCase()}:${crypto.randomBytes(8).toString("hex")}`)
    .digest("hex")
    .slice(0, 24)
    .toUpperCase();
}

export function getTimeSlot(nowMs = Date.now()) {
  return Math.floor(nowMs / QR_ROTATION_MS);
}

export function signSlot(seminar, slot) {
  return crypto
    .createHmac("sha256", seminar.qr_secret)
    .update(`${seminar.id}:${seminar.code}:${slot}`)
    .digest("hex")
    .slice(0, 8)
    .toUpperCase();
}

export function generateDynamicSessionToken(seminar, nowMs = Date.now()) {
  const slot = getTimeSlot(nowMs);
  const sig = signSlot(seminar, slot);
  const expiresInMs = QR_ROTATION_MS - (nowMs % QR_ROTATION_MS);
  return {
    dynamic_token: `${seminar.code}.${slot}.${sig}`,
    slot,
    expires_in_ms: expiresInMs,
    rotation_seconds: QR_ROTATION_MS / 1000,
  };
}

/**
 * Verifies a 5-second rotating EdLink QR token.
 * Strict policy: Any slot older than current 5s slot is INVALID (EXPIRED),
 * preventing screenshot sharing while still allowing the participant to scan the fresh QR.
 */
export function verifyDynamicSessionToken(seminar, rawToken, nowMs = Date.now()) {
  const token = String(rawToken || "").trim().toUpperCase();
  const parts = token.split(".");
  if (parts.length !== 3) {
    return {
      valid: false,
      code: "INVALID_FORMAT",
      message: "Format token QR dinamis tidak valid. Pastikan memindai QR aktif dari layar proyektor penyelenggara.",
    };
  }

  const [codePart, slotStr, sigPart] = parts;
  if (codePart !== String(seminar.code).toUpperCase()) {
    return {
      valid: false,
      code: "WRONG_SEMINAR",
      message: `Kode QR bukan untuk seminar tiket Anda (seharusnya sesi ${seminar.code}).`,
    };
  }

  const slot = Number(slotStr);
  if (!Number.isInteger(slot) || slot <= 0) {
    return {
      valid: false,
      code: "INVALID_FORMAT",
      message: "Slot waktu QR tidak valid.",
    };
  }

  const expectedSig = signSlot(seminar, slot);
  const a = Buffer.from(sigPart, "utf8");
  const b = Buffer.from(expectedSig, "utf8");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return {
      valid: false,
      code: "INVALID_SIGNATURE",
      message: "Tanda tangan QR Code tidak valid atau telah dimodifikasi.",
    };
  }

  const currentSlot = getTimeSlot(nowMs);
  if (slot < currentSlot) {
    return {
      valid: false,
      code: "QR_EXPIRED",
      message: "QR Code sudah kedaluwarsa (berubah setiap 10 detik). Silakan scan QR terbaru di layar proyektor untuk absensi.",
    };
  }
  if (slot > currentSlot) {
    return {
      valid: false,
      code: "QR_FUTURE_INVALID",
      message: "Token QR belum aktif.",
    };
  }

  return { valid: true, code: "OK", slot };
}

/**
 * Computes Haversine distance in meters between two WGS84 coordinates.
 */
export function haversineDistanceMeters(lat1, lng1, lat2, lng2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const R = 6371000; // Earth radius in meters
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}
