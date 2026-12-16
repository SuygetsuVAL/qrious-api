// Dynamic E-Certificate Generator (US-05: SVG Preview + Standard Landscape A4 PDF Binary)
// Automatically prints participant name, identity, seminar title, schedule, organizer, speaker, and verification QR.

import QRCode from "qrcode";

function escapeXml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function escapePdfText(str) {
  return String(str ?? "")
    .normalize("NFKD")
    .replace(/[^\x20-\x7E]/g, " ")
    .replace(/\\/g, "\\\\")
    .replace(/\(/g, "\\(")
    .replace(/\)/g, "\\)")
    .trim();
}

function wrapLines(text, maxChars) {
  const words = String(text || "").trim().split(/\s+/).filter(Boolean);
  if (!words.length) return ["-"];
  const lines = [];
  let cur = "";
  for (const w of words) {
    if (!cur) {
      cur = w;
    } else if (cur.length + 1 + w.length <= maxChars) {
      cur += ` ${w}`;
    } else {
      lines.push(cur);
      cur = w;
    }
  }
  if (cur) lines.push(cur);
  return lines;
}

export function buildCertificateNumber(reg) {
  const code = String(reg?.ticket_code || "PRESENSIO").toUpperCase();
  return `CERT-${code}`;
}

export function buildCertificateFilename(reg, ext = "pdf") {
  const safeName = String(reg?.full_name || "Peserta")
    .replace(/[^a-zA-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 36);
  const code = String(reg?.ticket_code || "TICKET").replace(/[^A-Z0-9-]/gi, "");
  return `E-Sertifikat_${code}_${safeName || "Peserta"}.${ext}`;
}

export async function renderCertificateSvg(
  reg,
  {
    baseUrl = "",
    orgPlan = "PREMIUM",
    orgName = "",
    certLogoData = null,
    certSignatureData = null,
    certSignerName = "",
    certSignerTitle = "",
  } = {}
) {
  const isFreePlan = String(orgPlan || "PREMIUM").toUpperCase() === "FREE";
  const allowCustomBranding = !isFreePlan;
  const certNo = buildCertificateNumber(reg);
  const participantName = String(reg?.full_name || "Peserta Seminar").trim();
  const idType = String(reg?.identity_type || "NIM").trim();
  const idVal = String(reg?.nim_instansi || "-").trim();
  const org = String(reg?.organization || "").trim();
  const identityLine = org ? `${idType}: ${idVal}  |  ${org}` : `${idType}: ${idVal}`;

  const seminarTitle = String(reg?.seminar_title || "Seminar Kampus Presensio").trim();
  const titleLines = wrapLines(seminarTitle, 48).slice(0, 2);
  const seminarDate = String(reg?.seminar_date || "-").trim();
  const seminarLocation = String(reg?.seminar_location || "-").trim();
  const organizer = String(reg?.seminar_organizer || orgName || "Panitia Penyelenggara").trim();
  const signerDisplayName =
    allowCustomBranding && certSignerName ? String(certSignerName).trim() : organizer;
  const signerDisplaySub =
    allowCustomBranding && certSignerTitle
      ? String(certSignerTitle).trim()
      : null;
  const speaker = String(reg?.seminar_speaker || "Narasumber Utama").trim();
  const hashShort = String(reg?.ticket_hash || reg?.ticket_code || "").slice(0, 18);
  const attendedDisplay = reg?.attended_at
    ? new Date(reg.attended_at).toLocaleString("id-ID", { dateStyle: "medium", timeStyle: "short" })
    : seminarDate;

  const verifyPayload = baseUrl
    ? `${baseUrl.replace(/\/$/, "")}/verify/${encodeURIComponent(certNo)}`
    : `PRESENSIO-CERT|${certNo}|${reg.ticket_code}|${hashShort}`;

  let qrInner = "";
  try {
    const rawSvg = await QRCode.toString(verifyPayload, {
      type: "svg",
      margin: 1,
      width: 108,
      color: { dark: "#0F172A", light: "#FFFFFF" },
    });
    const innerMatch = rawSvg.match(/<svg[^>]*viewBox="0 0 (\d+) (\d+)"[^>]*>([\s\S]*?)<\/svg>/i);
    if (innerMatch) {
      const vb = Number(innerMatch[1]) || 33;
      const scale = (104 / vb).toFixed(4);
      qrInner = `<g transform="translate(918, 590) scale(${scale})">${innerMatch[3]}</g>`;
    }
  } catch {
    qrInner = `<rect x="944" y="610" width="104" height="104" fill="#F1F5F9" stroke="#CBD5E1"/>`;
  }

  const nameFontSize = participantName.length > 28 ? 38 : participantName.length > 22 ? 44 : 50;
  const titleSvg = titleLines
    .map(
      (line, idx) =>
        `<text x="561.5" y="${462 + idx * 34}" text-anchor="middle" font-family="Plus Jakarta Sans, Inter, Segoe UI, Arial, sans-serif" font-size="25" font-weight="700" fill="#1E3A8A">${escapeXml(line)}</text>`
    )
    .join("\n  ");

  const metaY = titleLines.length > 1 ? 532 : 508;
  const brandTitle = allowCustomBranding && orgName ? orgName : "Presensio";
  const brandSubtitle =
    allowCustomBranding && orgName
      ? "E-Sertifikat Resmi Terverifikasi QR & GPS"
      : "E-Sertifikat Kehadiran Terverifikasi QR & GPS";

  const logoMarkup =
    allowCustomBranding && certLogoData
      ? `<image href="${escapeXml(certLogoData)}" x="0" y="2" width="40" height="40" preserveAspectRatio="xMidYMid meet"/>`
      : `<g transform="scale(0.145)">
      <path fill="#1E3A8A" d="M 28 86 V 48 C 28 36 36 28 48 28 H 86 V 54 H 54 V 86 Z"/>
      <path fill="#1E3A8A" d="M 228 170 V 208 C 228 220 220 228 208 228 H 170 V 202 H 202 V 170 Z"/>
      <path fill="#1E3A8A" d="M 54 128 L 80 102 L 116 138 L 90 164 Z"/>
      <path fill="#0EA5E9" d="M 102 176 L 196 82 L 222 108 L 128 202 Z"/>
    </g>`;

  const customSigMarkup =
    allowCustomBranding && certSignatureData
      ? `<image href="${escapeXml(certSignatureData)}" x="415" y="18" width="140" height="46" preserveAspectRatio="xMidYMid meet"/>`
      : "";

  const watermarkSvg = isFreePlan
    ? `
  <!-- Free Plan Watermark -->
  <g opacity="0.14" transform="translate(561.5, 420) rotate(-20)">
    <text x="0" y="0" text-anchor="middle" font-family="Plus Jakarta Sans, Inter, Segoe UI, Arial, sans-serif" font-size="56" font-weight="800" letter-spacing="6" fill="#1E3A8A">PRESENSIO FREE</text>
  </g>
  <text x="561.5" y="746" text-anchor="middle" font-family="Inter, Segoe UI, Arial, sans-serif" font-size="11" font-weight="600" fill="#64748B">Watermark Presensio Gratis · Upgrade ke Premium untuk logo &amp; tanda tangan organisasi sendiri</text>`
    : "";

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1123 794" width="1123" height="794" role="img" aria-label="E-Sertifikat ${escapeXml(participantName)}">
  <title>E-Sertifikat ${escapeXml(participantName)} — ${escapeXml(seminarTitle)}</title>
  <!-- Paper background -->
  <rect width="1123" height="794" fill="#F8FAFC"/>
  <rect x="24" y="24" width="1075" height="746" rx="14" fill="#FFFFFF" stroke="#1E3A8A" stroke-width="3"/>
  <rect x="38" y="38" width="1047" height="718" rx="8" fill="none" stroke="#CBD5E1" stroke-width="1.2"/>

  <!-- Top Navy & Cyan Ribbon Accent -->
  <rect x="24" y="24" width="1075" height="14" rx="4" fill="#1E3A8A"/>
  <rect x="24" y="38" width="380" height="5" fill="#0EA5E9"/>

  <!-- Decorative Scanner Viewfinder Corners -->
  <path d="M 56 96 V 58 H 94" fill="none" stroke="#1E3A8A" stroke-width="4" stroke-linecap="round"/>
  <path d="M 1067 96 V 58 H 1029" fill="none" stroke="#0EA5E9" stroke-width="4" stroke-linecap="round"/>
  <path d="M 56 698 V 736 H 94" fill="none" stroke="#0EA5E9" stroke-width="4" stroke-linecap="round"/>
  <path d="M 1067 698 V 736 H 1029" fill="none" stroke="#1E3A8A" stroke-width="4" stroke-linecap="round"/>

  <!-- Brand Lockup Top-Left -->
  <g transform="translate(76, 72)">
    ${logoMarkup}
    <text x="50" y="25" font-family="Plus Jakarta Sans, Inter, Segoe UI, Arial, sans-serif" font-size="22" font-weight="800" letter-spacing="-0.5" fill="#0F172A">${escapeXml(brandTitle)}</text>
    <text x="50" y="43" font-family="Inter, Segoe UI, Arial, sans-serif" font-size="11.5" fill="#64748B">${escapeXml(brandSubtitle)}</text>
  </g>

  <!-- Certificate Serial Pill Top-Right -->
  <g transform="translate(772, 74)">
    <rect x="0" y="0" width="275" height="44" rx="10" fill="#EFF6FF" stroke="#BFDBFE" stroke-width="1"/>
    <text x="137.5" y="18" text-anchor="middle" font-family="Inter, Segoe UI, Arial, sans-serif" font-size="10.5" font-weight="600" fill="#475569">NOMOR SERTIFIKAT RESMI</text>
    <text x="137.5" y="36" text-anchor="middle" font-family="JetBrains Mono, Consolas, monospace" font-size="13.5" font-weight="700" fill="#1E3A8A">${escapeXml(certNo)}</text>
  </g>

  <!-- Main Heading -->
  <text x="561.5" y="186" text-anchor="middle" font-family="Plus Jakarta Sans, Inter, Segoe UI, Arial, sans-serif" font-size="14" font-weight="700" letter-spacing="4" fill="#0EA5E9">E-SERTIFIKAT KEHADIRAN</text>
  <text x="561.5" y="230" text-anchor="middle" font-family="Plus Jakarta Sans, Inter, Segoe UI, Arial, sans-serif" font-size="34" font-weight="800" letter-spacing="-0.5" fill="#0F172A">SERTIFIKAT PENGHARGAAN</text>
  <line x1="436" y1="248" x2="687" y2="248" stroke="#0EA5E9" stroke-width="3" stroke-linecap="round"/>

  <text x="561.5" y="286" text-anchor="middle" font-family="Inter, Segoe UI, Arial, sans-serif" font-size="15.5" fill="#475569">Diberikan dengan bangga kepada:</text>

  <!-- Participant Name (Dynamic) -->
  <text x="561.5" y="346" text-anchor="middle" font-family="Plus Jakarta Sans, Inter, Segoe UI, Arial, sans-serif" font-size="${nameFontSize}" font-weight="800" letter-spacing="-0.8" fill="#0F172A">${escapeXml(participantName)}</text>
  <line x1="250" y1="364" x2="873" y2="364" stroke="#CBD5E1" stroke-width="1.5"/>
  <text x="561.5" y="388" text-anchor="middle" font-family="JetBrains Mono, Consolas, monospace" font-size="13.5" font-weight="600" fill="#475569">${escapeXml(identityLine)}</text>

  <!-- Event Details (Dynamic) -->
  <text x="561.5" y="428" text-anchor="middle" font-family="Inter, Segoe UI, Arial, sans-serif" font-size="15" fill="#475569">Atas partisipasi aktif dan kehadiran terverifikasi sebagai <tspan font-weight="700" fill="#0F172A">Peserta</tspan> dalam acara:</text>
  ${titleSvg}

  <text x="561.5" y="${metaY}" text-anchor="middle" font-family="Inter, Segoe UI, Arial, sans-serif" font-size="14" fill="#334155">Diselenggarakan oleh <tspan font-weight="700" fill="#0F172A">${escapeXml(organizer)}</tspan> · ${escapeXml(seminarDate)} · ${escapeXml(seminarLocation)}</text>

  <!-- Footer Signatures & Verification QR -->
  <g id="Signatures" transform="translate(86, 616)">
    <!-- Speaker Signature -->
    <text x="140" y="16" text-anchor="middle" font-family="Inter, Segoe UI, Arial, sans-serif" font-size="12" fill="#64748B">Pembicara / Narasumber</text>
    <line x1="20" y1="68" x2="260" y2="68" stroke="#94A3B8" stroke-width="1.2"/>
    <text x="140" y="88" text-anchor="middle" font-family="Plus Jakarta Sans, Inter, Segoe UI, Arial, sans-serif" font-size="14.5" font-weight="700" fill="#0F172A">${escapeXml(speaker)}</text>
    <text x="140" y="105" text-anchor="middle" font-family="Inter, Segoe UI, Arial, sans-serif" font-size="11" fill="#64748B">Narasumber Resmi Acara</text>

    <!-- Organizer Signature -->
    <text x="485" y="16" text-anchor="middle" font-family="Inter, Segoe UI, Arial, sans-serif" font-size="12" fill="#64748B">Penyelenggara Kegiatan</text>
    ${customSigMarkup}
    <line x1="365" y1="68" x2="605" y2="68" stroke="#94A3B8" stroke-width="1.2"/>
    <text x="485" y="88" text-anchor="middle" font-family="Plus Jakarta Sans, Inter, Segoe UI, Arial, sans-serif" font-size="14.5" font-weight="700" fill="#0F172A">${escapeXml(signerDisplayName)}</text>
    <text x="485" y="105" text-anchor="middle" font-family="Inter, Segoe UI, Arial, sans-serif" font-size="11" fill="#64748B">${escapeXml(signerDisplaySub || `Terverifikasi Check-In: ${attendedDisplay}`)}</text>
  </g>

  <!-- QR Verification Box -->
  <rect x="910" y="582" width="120" height="120" rx="10" fill="#FFFFFF" stroke="#CBD5E1" stroke-width="1.2"/>
  ${qrInner}
  <text x="970" y="718" text-anchor="middle" font-family="JetBrains Mono, Consolas, monospace" font-size="9.5" fill="#475569">Hash: ${escapeXml(hashShort)}</text>
  ${watermarkSvg}
</svg>`;
}

// Exact standard Adobe AFM character widths (per 1000 units) for precise centering in PDF
const HELV_WIDTHS = {
  " ": 278, "!": 278, "\"": 355, "#": 556, "$": 556, "%": 889, "&": 667, "'": 191,
  "(": 333, ")": 333, "*": 389, "+": 584, ",": 278, "-": 333, ".": 278, "/": 278,
  "0": 556, "1": 556, "2": 556, "3": 556, "4": 556, "5": 556, "6": 556, "7": 556, "8": 556, "9": 556,
  ":": 278, ";": 278, "<": 584, "=": 584, ">": 584, "?": 556, "@": 1015,
  A: 667, B: 667, C: 722, D: 722, E: 667, F: 611, G: 778, H: 722, I: 278, J: 500, K: 667, L: 556, M: 833,
  N: 722, O: 778, P: 667, Q: 778, R: 722, S: 667, T: 611, U: 722, V: 667, W: 944, X: 667, Y: 667, Z: 611,
  "[": 278, "\\": 278, "]": 278, "^": 469, "_": 556, "`": 333,
  a: 556, b: 556, c: 500, d: 556, e: 556, f: 278, g: 556, h: 556, i: 222, j: 222, k: 500, l: 222, m: 833,
  n: 556, o: 556, p: 556, q: 556, r: 333, s: 500, t: 278, u: 556, v: 500, w: 722, x: 500, y: 500, z: 500,
  "|": 260,
};

function measurePdfText(text, fontSize, bold = false) {
  let sum = 0;
  for (const ch of String(text || "")) {
    sum += HELV_WIDTHS[ch] || 556;
  }
  return (sum / 1000) * fontSize * (bold ? 1.045 : 1.0);
}

// Pure zero-dependency standard PDF 1.4 Landscape A4 (842 x 595 pt) binary builder
// Visual parity with SVG: official Presensio vector logo, 4 viewfinder corners, real scannable QR matrix, exact AFM centering.
export function renderCertificatePdf(
  reg,
  {
    baseUrl = "",
    orgPlan = "PREMIUM",
    orgName = "",
    certSignerName = "",
    certSignerTitle = "",
  } = {}
) {
  const isFreePlan = String(orgPlan || "PREMIUM").toUpperCase() === "FREE";
  const allowCustomBranding = !isFreePlan;
  const W = 842;
  const H = 595;
  const certNo = escapePdfText(buildCertificateNumber(reg));
  const participantName = escapePdfText(reg?.full_name || "Peserta Seminar");
  const idType = escapePdfText(reg?.identity_type || "NIM");
  const idVal = escapePdfText(reg?.nim_instansi || "-");
  const org = escapePdfText(reg?.organization || "");
  const identityLine = org ? `${idType}: ${idVal}  |  ${org}` : `${idType}: ${idVal}`;

  const seminarTitle = escapePdfText(reg?.seminar_title || "Seminar Kampus Presensio");
  const titleLines = wrapLines(seminarTitle, 48).slice(0, 2);
  const seminarDate = escapePdfText(reg?.seminar_date || "-");
  const seminarLocation = escapePdfText(reg?.seminar_location || "-");
  const organizer = escapePdfText(reg?.seminar_organizer || orgName || "Panitia Penyelenggara");
  const pdfBrandTitle = escapePdfText(allowCustomBranding && orgName ? orgName : "Presensio");
  const pdfSignerName = escapePdfText(allowCustomBranding && certSignerName ? certSignerName : organizer);
  const pdfSignerTitle = allowCustomBranding && certSignerTitle ? escapePdfText(certSignerTitle) : "";
  const speaker = escapePdfText(reg?.seminar_speaker || "Narasumber Utama");
  const hashShort = escapePdfText(String(reg?.ticket_hash || reg?.ticket_code || "").slice(0, 18));
  const attendedDisplay = escapePdfText(
    reg?.attended_at
      ? new Date(reg.attended_at).toLocaleString("id-ID", { dateStyle: "medium", timeStyle: "short" })
      : seminarDate
  );

  const verifyPayload = baseUrl
    ? `${baseUrl.replace(/\/$/, "")}/verify/${encodeURIComponent(certNo)}`
    : `PRESENSIO-CERT|${certNo}|${reg.ticket_code}|${hashShort}`;

  const centerAt = (cx, text, fontSize, bold = false) => {
    const w = measurePdfText(text, fontSize, bold);
    return Math.round((cx - w / 2) * 100) / 100;
  };
  const centerX = (text, fontSize, bold = false) => centerAt(W / 2, text, fontSize, bold);

  const cmds = [];
  // Paper background & double border (exact match to SVG proportions)
  cmds.push("0.973 0.980 0.988 rg 0 0 842 595 re f");
  cmds.push("1 1 1 rg 18 18 806 559 re f");
  cmds.push("0.118 0.227 0.541 RG 2.25 w 18 18 806 559 re S");
  cmds.push("0.796 0.835 0.882 RG 0.9 w 28 28 786 539 re S");

  // Top Navy + Cyan Ribbon Bar
  cmds.push("0.118 0.227 0.541 rg 18 566 806 11 re f");
  cmds.push("0.055 0.647 0.914 rg 18 562 285 4 re f");

  // Decorative 4 Scanner Viewfinder Corners (matching SVG L-corners!)
  cmds.push("1 J 1 j");
  cmds.push("0.118 0.227 0.541 RG 3 w 42 522 m 42 551 l 70 551 l S");       // Top-Left Navy
  cmds.push("0.055 0.647 0.914 RG 3 w 800 522 m 800 551 l 772 551 l S");     // Top-Right Cyan
  cmds.push("0.055 0.647 0.914 RG 3 w 42 73 m 42 44 l 70 44 l S");           // Bottom-Left Cyan
  cmds.push("0.118 0.227 0.541 RG 3 w 800 73 m 800 44 l 772 44 l S");        // Bottom-Right Navy

  // Official Presensio Kinetic Ribbon Vector Logo Top-Left (scaled to 28x28pt at x=57, y=514)
  const lx = 57;
  const lyTop = 542;
  const ls = 28 / 256;
  const pt = (sx, sy) => `${(lx + sx * ls).toFixed(2)} ${(lyTop - sy * ls).toFixed(2)}`;
  // Top-left scanner bracket (Navy)
  cmds.push(
    `0.118 0.227 0.541 rg ${pt(28, 86)} m ${pt(28, 28)} l ${pt(86, 28)} l ${pt(86, 54)} l ${pt(54, 54)} l ${pt(54, 86)} l h f`
  );
  // Bottom-right scanner bracket (Navy)
  cmds.push(
    `0.118 0.227 0.541 rg ${pt(228, 170)} m ${pt(228, 228)} l ${pt(170, 228)} l ${pt(170, 202)} l ${pt(202, 202)} l ${pt(202, 170)} l h f`
  );
  // Short check bar (Navy)
  cmds.push(
    `0.118 0.227 0.541 rg ${pt(54, 128)} m ${pt(80, 102)} l ${pt(116, 138)} l ${pt(90, 164)} l h f`
  );
  // Long ascending pulse bar (Pulse Cyan)
  cmds.push(
    `0.055 0.647 0.914 rg ${pt(102, 176)} m ${pt(196, 82)} l ${pt(222, 108)} l ${pt(128, 202)} l h f`
  );

  // Brand Wordmark Top-Left
  cmds.push(`BT /F2 17.5 Tf 0.059 0.090 0.165 rg 92 522 Td (${pdfBrandTitle}) Tj ET`);
  cmds.push("BT /F1 8.8 Tf 0.392 0.455 0.545 rg 92 508 Td (E-Sertifikat Kehadiran Terverifikasi QR & GPS) Tj ET");

  // Certificate Serial Pill Top-Right (exact centered)
  cmds.push("0.937 0.965 1 rg 578 506 206 34 re f");
  cmds.push("0.749 0.859 0.996 RG 0.8 w 578 506 206 34 re S");
  const serialLbl = "NOMOR SERTIFIKAT RESMI";
  cmds.push(`BT /F1 8 Tf 0.278 0.333 0.412 rg ${centerAt(681, serialLbl, 8, false)} 526 Td (${serialLbl}) Tj ET`);
  cmds.push(`BT /F2 10.5 Tf 0.118 0.227 0.541 rg ${centerAt(681, certNo, 10.5, true)} 512 Td (${certNo}) Tj ET`);

  // Main Headings
  const k1 = "E - S E R T I F I K A T   K E H A D I R A N";
  cmds.push(`BT /F2 10 Tf 0.055 0.647 0.914 rg ${centerX(k1, 10, true)} 456 Td (${k1}) Tj ET`);
  const k2 = "SERTIFIKAT PENGHARGAAN";
  cmds.push(`BT /F2 26 Tf 0.059 0.090 0.165 rg ${centerX(k2, 26, true)} 422 Td (${k2}) Tj ET`);
  cmds.push("0.055 0.647 0.914 RG 2.2 w 328 409 m 514 409 l S");

  const given = "Diberikan dengan bangga kepada:";
  cmds.push(`BT /F1 11.5 Tf 0.278 0.333 0.412 rg ${centerX(given, 11.5, false)} 380 Td (${given}) Tj ET`);

  // Dynamic Participant Name (exact centered)
  const nameSize = participantName.length > 28 ? 28 : participantName.length > 22 ? 32 : 36;
  cmds.push(`BT /F2 ${nameSize} Tf 0.059 0.090 0.165 rg ${centerX(participantName, nameSize, true)} 334 Td (${participantName}) Tj ET`);
  cmds.push("0.796 0.835 0.882 RG 1.1 w 188 320 m 654 320 l S");
  cmds.push(`BT /F1 10.5 Tf 0.278 0.333 0.412 rg ${centerX(identityLine, 10.5, false)} 302 Td (${identityLine}) Tj ET`);

  // Participation & Dynamic Seminar Title
  const partText = "Atas partisipasi aktif dan kehadiran terverifikasi sebagai Peserta dalam acara:";
  cmds.push(`BT /F1 11.2 Tf 0.278 0.333 0.412 rg ${centerX(partText, 11.2, false)} 270 Td (${partText}) Tj ET`);

  titleLines.forEach((line, idx) => {
    const y = 242 - idx * 25;
    cmds.push(`BT /F2 19 Tf 0.118 0.227 0.541 rg ${centerX(line, 19, true)} ${y} Td (${line}) Tj ET`);
  });

  const metaLine = `Diselenggarakan oleh ${organizer}  |  ${seminarDate}  |  ${seminarLocation}`;
  const metaY = titleLines.length > 1 ? 190 : 206;
  cmds.push(`BT /F1 10.5 Tf 0.200 0.255 0.333 rg ${centerX(metaLine, 10.5, false)} ${metaY} Td (${metaLine}) Tj ET`);

  // Signatures (centered around x=170 and x=430, matching SVG)
  const s1Lbl = "Pembicara / Narasumber";
  const s1Sub = "Narasumber Resmi Acara";
  cmds.push(`BT /F1 9.2 Tf 0.392 0.455 0.545 rg ${centerAt(170, s1Lbl, 9.2, false)} 132 Td (${s1Lbl}) Tj ET`);
  cmds.push("0.580 0.639 0.722 RG 0.9 w 80 94 m 260 94 l S");
  cmds.push(`BT /F2 11 Tf 0.059 0.090 0.165 rg ${centerAt(170, speaker, 11, true)} 79 Td (${speaker}) Tj ET`);
  cmds.push(`BT /F1 8.5 Tf 0.392 0.455 0.545 rg ${centerAt(170, s1Sub, 8.5, false)} 66 Td (${s1Sub}) Tj ET`);

  const s2Lbl = "Penyelenggara Kegiatan";
  const s2Sub = pdfSignerTitle || `Terverifikasi Check-In: ${attendedDisplay}`;
  cmds.push(`BT /F1 9.2 Tf 0.392 0.455 0.545 rg ${centerAt(430, s2Lbl, 9.2, false)} 132 Td (${s2Lbl}) Tj ET`);
  cmds.push("0.580 0.639 0.722 RG 0.9 w 340 94 m 520 94 l S");
  cmds.push(`BT /F2 11 Tf 0.059 0.090 0.165 rg ${centerAt(430, pdfSignerName, 11, true)} 79 Td (${pdfSignerName}) Tj ET`);
  cmds.push(`BT /F1 8.5 Tf 0.392 0.455 0.545 rg ${centerAt(430, s2Sub, 8.5, false)} 66 Td (${s2Sub}) Tj ET`);

  if (isFreePlan) {
    const wm = "PRESENSIO FREE EDITION - Diterbitkan oleh Presensio Gratis";
    cmds.push(`BT /F2 8.5 Tf 0.580 0.639 0.722 rg ${centerX(wm, 8.5, true)} 38 Td (${wm}) Tj ET`);
  }

  // Real Scannable Vector QR Code Box Bottom-Right (matching SVG!)
  const qrBoxX = 682;
  const qrBoxY = 68;
  const qrBoxSize = 90;
  cmds.push(`1 1 1 rg ${qrBoxX} ${qrBoxY} ${qrBoxSize} ${qrBoxSize} re f`);
  cmds.push(`0.796 0.835 0.882 RG 0.9 w ${qrBoxX} ${qrBoxY} ${qrBoxSize} ${qrBoxSize} re S`);

  try {
    const qrObj = QRCode.create(verifyPayload, { errorCorrectionLevel: "M" });
    const count = qrObj.modules.size;
    const pad = 6;
    const inner = qrBoxSize - pad * 2;
    const mod = inner / count;
    cmds.push("0.059 0.090 0.165 rg");
    for (let r = 0; r < count; r++) {
      for (let c = 0; c < count; c++) {
        if (qrObj.modules.get(r, c)) {
          const rx = (qrBoxX + pad + c * mod).toFixed(2);
          const ry = (qrBoxY + qrBoxSize - pad - (r + 1) * mod).toFixed(2);
          const s = (mod + 0.06).toFixed(2);
          cmds.push(`${rx} ${ry} ${s} ${s} re f`);
        }
      }
    }
  } catch {
    cmds.push(`0.945 0.961 0.976 rg ${qrBoxX + 8} ${qrBoxY + 8} ${qrBoxSize - 16} ${qrBoxSize - 16} re f`);
  }

  const hashLbl = `Hash: ${hashShort}`;
  cmds.push(`BT /F1 7.5 Tf 0.278 0.333 0.412 rg ${centerAt(qrBoxX + qrBoxSize / 2, hashLbl, 7.5, false)} 56 Td (${hashLbl}) Tj ET`);

  const streamContent = cmds.join("\n") + "\n";
  const streamLen = Buffer.byteLength(streamContent, "latin1");

  const objects = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    `3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>\nendobj\n`,
    "4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
    "5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>\nendobj\n",
    `6 0 obj\n<< /Length ${streamLen} >>\nstream\n${streamContent}endstream\nendobj\n`,
  ];

  let pdf = "%PDF-1.4\n";
  const offsets = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, "latin1"));
    pdf += obj;
  }
  const xrefPos = Buffer.byteLength(pdf, "latin1");
  pdf += `xref\n0 ${objects.length + 1}\n`;
  pdf += "0000000000 65535 f \n";
  for (let i = 1; i <= objects.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;

  return Buffer.from(pdf, "latin1");
}
