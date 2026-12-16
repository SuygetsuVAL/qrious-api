import { createWorker } from "tesseract.js";

let workerPromise = null;

async function getOcrWorker() {
  if (!workerPromise) {
    workerPromise = createWorker("eng", 1, {
      logger: () => {},
    });
  }
  return workerPromise;
}

export async function terminateOcrWorker() {
  if (!workerPromise) return;
  try {
    const worker = await workerPromise;
    await worker.terminate();
  } catch {
    // ignore shutdown errors
  } finally {
    workerPromise = null;
  }
}

function hasValidImageMagic(buf) {
  if (!buf || buf.length < 12) return false;
  // PNG: 89 50 4E 47
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return true;
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true;
  // GIF: 47 49 46 38
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return true;
  // BMP: 42 4D
  if (buf[0] === 0x42 && buf[1] === 0x4d) return true;
  // WEBP: RIFF....WEBP
  if (
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return true;
  }
  return false;
}

function decodeBase64Image(imageBase64) {
  const raw = String(imageBase64 || "").trim();
  const match = raw.match(/^data:image\/([a-zA-Z0-9+.-]+);base64,(.+)$/);
  const b64 = match ? match[2] : raw;
  const buf = Buffer.from(b64, "base64");
  if (!buf.length || buf.length > 6 * 1024 * 1024) {
    throw new Error("INVALID_IMAGE_SIZE");
  }
  if (!hasValidImageMagic(buf)) {
    throw new Error("INVALID_IMAGE_FORMAT");
  }
  return buf;
}

export function parseIdentityText(rawText) {
  const text = String(rawText || "").replace(/\r/g, "\n");
  const lines = text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

  let identityType = "NIM";
  let identityNumber = "";
  let fullName = "";
  let organization = "";
  let email = "";
  let whatsapp = "";

  const upper = text.toUpperCase();
  if (/\bNIK\b/.test(upper)) identityType = "NIK";
  else if (/\bNIP\b/.test(upper)) identityType = "NIP";
  else if (/\bNIM\b|\bNPM\b|\bNRP\b/.test(upper)) identityType = "NIM";
  else if (/\bANGGOTA\b|\bMEMBER\b|\bID\s*CARD\b/.test(upper)) identityType = "ANGGOTA";

  const idMatch =
    text.match(/(?:NIK|NIP|NIM|NPM|NRP|ID\s*NO|NO\.?\s*ID|NOMOR\s*IDENTITAS)\s*[:=\-]?\s*([A-Z0-9.\-/]{5,24})/i) ||
    text.match(/\b(\d{16})\b/) ||
    text.match(/\b(\d{8,18})\b/);
  if (idMatch) {
    identityNumber = idMatch[1].replace(/[^A-Z0-9\-]/gi, "");
    if (identityNumber.length === 16 && /^\d+$/.test(identityNumber) && identityType === "NIM") {
      identityType = "NIK";
    }
  }

  const nameMatch = text.match(/(?:NAMA\s*LENGKAP|NAMA|NAME)\s*[:=\-]?\s*([A-Za-z.,' ]{3,80})/i);
  if (nameMatch) {
    fullName = nameMatch[1].split("\n")[0].trim().replace(/\s{2,}/g, " ");
  } else {
    const candidate = lines.find(
      (l) =>
        /^[A-Za-z][A-Za-z.' ]{3,60}$/.test(l) &&
        !/(KARTU|TANDA|MAHASISWA|PENDUDUK|INDONESIA|PRESENSIO|IDENTITAS|UNIVERSITAS|POLITEKNIK|FAKULTAS)/i.test(l)
    );
    if (candidate) fullName = candidate;
  }

  const orgMatch = text.match(/(?:INSTANSI|KAMPUS|UNIVERSITAS|POLITEKNIK|PERUSAHAAN|PRODI|ORG)\s*[:=\-]?\s*([A-Za-z0-9.,&'()\- ]{3,80})/i);
  if (orgMatch) {
    organization = orgMatch[1].split("\n")[0].trim();
  } else {
    const orgLine = lines.find((l) => /(POLITEKNIK|UNIVERSITAS|INSTITUT|SMK|SMA|PT\.?\s|CV\.?\s|DINAS|HIMPUNAN)/i.test(l));
    if (orgLine) organization = orgLine;
  }

  const emailMatch = text.match(/[^\s@]+@[^\s@]+\.[^\s@]{2,}/);
  if (emailMatch) email = emailMatch[0].toLowerCase();

  const waMatch = text.match(/(?:\+?62|0)8[1-9][0-9\-\s]{7,13}/);
  if (waMatch) whatsapp = waMatch[0].replace(/[\s\-]/g, "");

  return {
    identity_type: identityType,
    nim_instansi: identityNumber,
    full_name: fullName,
    organization,
    email,
    whatsapp,
  };
}

export function parseReceiptText(rawText) {
  const text = String(rawText || "").replace(/\r/g, "\n");
  const lines = text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

  const vendorName =
    lines.find((l) => l.length >= 3 && !/^(NOTA|KUITANSI|RECEIPT|INVOICE|TANGGAL|DATE|TOTAL|RP)/i.test(l)) ||
    lines[0] ||
    "Vendor Acara";

  const dateMatch =
    text.match(/(?:TANGGAL|TGL|DATE)\s*[:=\-]?\s*([0-9A-Za-z\/\-\., ]{6,28})/i) ||
    text.match(/\b(\d{1,2}[\/\-]\d{1,2}[\/\-]\d{2,4})\b/) ||
    text.match(/\b(\d{1,2}\s+(?:Jan|Feb|Mar|Apr|Mei|Jun|Jul|Agu|Sep|Okt|Nov|Des)[a-z]*\s+\d{4})\b/i);
  const expenseDate = dateMatch ? dateMatch[1].trim() : new Date().toISOString().slice(0, 10);

  let amountIdr = 0;
  const totalRegex = /(?:GRAND\s*TOTAL|TOTAL\s*BAYAR|TOTAL|JUMLAH|AMOUNT)\s*[:=\-]?\s*(?:RP\.?\s*)?([0-9]{1,3}(?:[.,][0-9]{3})+|[0-9]{4,9})/gi;
  let m;
  while ((m = totalRegex.exec(text)) !== null) {
    const val = Number(m[1].replace(/[.,]/g, ""));
    if (Number.isFinite(val) && val > amountIdr) amountIdr = val;
  }
  if (!amountIdr) {
    const rpMatches = [...text.matchAll(/RP\.?\s*([0-9]{1,3}(?:[.,][0-9]{3})+|[0-9]{4,9})/gi)];
    for (const rm of rpMatches) {
      const val = Number(rm[1].replace(/[.,]/g, ""));
      if (Number.isFinite(val) && val > amountIdr) amountIdr = val;
    }
  }

  const itemLines = lines
    .filter((l) => !/^(TOTAL|GRAND TOTAL|TANGGAL|TGL|DATE|TERIMA KASIH|KUITANSI|NOTA)/i.test(l) && l !== vendorName)
    .slice(0, 4);
  const itemSummary = itemLines.join("; ").slice(0, 220) || "Pengeluaran operasional seminar";

  return {
    vendor_name: vendorName.slice(0, 90),
    expense_date: expenseDate.slice(0, 40),
    amount_idr: amountIdr,
    item_summary: itemSummary,
  };
}

/**
 * Runs Smart OCR extraction.
 * Supports external API (OCR_API_URL + OCR_API_KEY) if configured, or built-in local Tesseract.js OCR.
 */
export async function runSmartOcr({ mode = "identity", image_base64 }) {
  const safeMode = mode === "receipt" ? "receipt" : "identity";
  const imgBuf = decodeBase64Image(image_base64);

  let rawText = "";
  let confidence = 0;
  let engine = "tesseract.js-local";

  if (process.env.OCR_API_URL && process.env.OCR_API_KEY) {
    const parsedOcrUrl = new URL(process.env.OCR_API_URL);
    if (parsedOcrUrl.protocol === "https:" || parsedOcrUrl.protocol === "http:") {
      const form = new URLSearchParams();
      form.set("base64Image", `data:image/png;base64,${imgBuf.toString("base64")}`);
      form.set("language", "eng");
      const extRes = await fetch(parsedOcrUrl.toString(), {
        method: "POST",
        headers: { apikey: process.env.OCR_API_KEY, "Content-Type": "application/x-www-form-urlencoded" },
        body: form.toString(),
        signal: AbortSignal.timeout(8000),
      });
      if (extRes.ok) {
        const json = await extRes.json();
        rawText = json?.ParsedResults?.[0]?.ParsedText || "";
        confidence = 90;
        engine = "external-ocr-api";
      }
    }
  }

  if (!rawText) {
    const worker = await getOcrWorker();
    const result = await worker.recognize(imgBuf);
    rawText = (result?.data?.text || "").trim();
    confidence = Math.round(result?.data?.confidence || 0);
  }

  const extracted = safeMode === "receipt" ? parseReceiptText(rawText) : parseIdentityText(rawText);
  return {
    engine,
    mode: safeMode,
    confidence,
    raw_text: rawText,
    extracted,
  };
}
