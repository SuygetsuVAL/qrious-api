import crypto from "node:crypto";

export function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ""), "utf8");
  const bb = Buffer.from(String(b || ""), "utf8");
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

export function hashAdminPassword(plain) {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(String(plain || ""), salt, 64).toString("hex");
  return `scrypt$${salt}$${derived}`;
}

export function verifyAdminPassword(candidate, expectedPlain, expectedHash = "") {
  const hashStr = String(expectedHash || "").trim();
  if (hashStr.startsWith("scrypt$")) {
    const parts = hashStr.split("$");
    if (parts.length !== 3 || !parts[1] || !parts[2]) return false;
    try {
      const expectedBuf = Buffer.from(parts[2], "hex");
      const actualBuf = crypto.scryptSync(String(candidate || ""), parts[1], expectedBuf.length);
      return expectedBuf.length === actualBuf.length && crypto.timingSafeEqual(expectedBuf, actualBuf);
    } catch {
      return false;
    }
  }
  return safeEqual(candidate, expectedPlain);
}
