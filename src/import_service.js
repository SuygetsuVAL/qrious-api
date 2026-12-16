import { normalizeWhatsapp, normalizeWhatsappKey } from "./validators.js";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const WA_RE = /^(?:\+?62|0)8[1-9][0-9]{7,11}$/;
const VALID_ID_TYPES = new Set(["NIM", "NIP", "NIK", "ANGGOTA", "LAINNYA", "UMUM"]);

function escapeXml(val) {
  return String(val ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function unescapeXml(val) {
  return String(val ?? "")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");
}

export function buildImportTemplateCsv() {
  const headers = ["nama_lengkap", "email", "whatsapp", "jenis_identitas", "nomor_identitas", "instansi"];
  const samples = [
    ["Aulia Rahmawati", "aulia.rahmawati@kampus.ac.id", "081234560901", "NIM", "6304240101", "Politeknik Negeri"],
    ["Dimas Pratama", "dimas.pratama@instansi.id", "081355660902", "NIP", "199204112020031004", "Dinas Kominfo"],
    ["Siti Nurhaliza", "siti.umum@gmail.com", "085277880903", "LAINNYA", "", "Peserta Undangan Umum"],
  ];
  const lines = [headers.join(","), ...samples.map((row) => row.map((v) => `"${String(v).replaceAll('"', '""')}"`).join(","))];
  return "\uFEFF" + lines.join("\r\n");
}

export function buildImportTemplateExcelXml() {
  const headers = ["nama_lengkap", "email", "whatsapp", "jenis_identitas", "nomor_identitas", "instansi"];
  const samples = [
    ["Aulia Rahmawati", "aulia.rahmawati@kampus.ac.id", "081234560901", "NIM", "6304240101", "Politeknik Negeri"],
    ["Dimas Pratama", "dimas.pratama@instansi.id", "081355660902", "NIP", "199204112020031004", "Dinas Kominfo"],
    ["Siti Nurhaliza", "siti.umum@gmail.com", "085277880903", "LAINNYA", "", "Peserta Undangan Umum"],
  ];

  const headerRow = `<Row>${headers
    .map((h) => `<Cell ss:StyleID="Header"><Data ss:Type="String">${escapeXml(h)}</Data></Cell>`)
    .join("")}</Row>`;
  const bodyRows = samples
    .map(
      (r) =>
        `<Row>${r.map((v) => `<Cell ss:StyleID="Cell"><Data ss:Type="String">${escapeXml(v)}</Data></Cell>`).join("")}</Row>`
    )
    .join("\n      ");

  return `<?xml version="1.0" encoding="UTF-8"?>
<?mso-application progid="Excel.Sheet"?>
<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet"
  xmlns:o="urn:schemas-microsoft-com:office:office"
  xmlns:x="urn:schemas-microsoft-com:office:excel"
  xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">
  <Styles>
    <Style ss:ID="Header"><Font ss:FontName="Calibri" ss:Size="11" ss:Bold="1" ss:Color="#FFFFFF"/><Interior ss:Color="#1E3A8A" ss:Pattern="Solid"/></Style>
    <Style ss:ID="Cell"><Font ss:FontName="Calibri" ss:Size="10"/></Style>
  </Styles>
  <Worksheet ss:Name="Template Undangan">
    <Table>
      ${headerRow}
      ${bodyRows}
    </Table>
  </Worksheet>
</Workbook>`;
}

function parseSpreadsheetXmlRows(xmlText) {
  const rows = [];
  const rowRegex = /<Row\b[^>]*>([\s\S]*?)<\/Row>/gi;
  let rMatch;
  while ((rMatch = rowRegex.exec(xmlText)) !== null) {
    const rowBody = rMatch[1];
    const cells = [];
    const cellRegex = /<Cell\b([^>]*)>([\s\S]*?)<\/Cell>/gi;
    let cMatch;
    while ((cMatch = cellRegex.exec(rowBody)) !== null) {
      const attrs = cMatch[1] || "";
      const idxMatch = attrs.match(/ss:Index="(\d+)"/i);
      if (idxMatch) {
        const targetIdx = Number(idxMatch[1]) - 1;
        while (cells.length < targetIdx) cells.push("");
      }
      const dataMatch = cMatch[2].match(/<Data\b[^>]*>([\s\S]*?)<\/Data>/i);
      cells.push(dataMatch ? unescapeXml(dataMatch[1]).trim() : "");
    }
    if (cells.some((c) => c !== "")) rows.push(cells);
  }
  return rows;
}

function detectDelimiter(headerLine) {
  const commas = (headerLine.match(/,/g) || []).length;
  const semis = (headerLine.match(/;/g) || []).length;
  const tabs = (headerLine.match(/\t/g) || []).length;
  if (tabs >= commas && tabs >= semis && tabs > 0) return "\t";
  if (semis > commas) return ";";
  return ",";
}

function parseDelimitedTextRows(rawText) {
  const clean = String(rawText || "").replace(/^\uFEFF/, "");
  const firstLine = clean.split(/\r?\n/).find((l) => l.trim().length > 0) || "";
  const delim = detectDelimiter(firstLine);

  const rows = [];
  let row = [];
  let cell = "";
  let inQuotes = false;

  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i];
    const next = clean[i + 1];

    if (inQuotes) {
      if (ch === '"' && next === '"') {
        cell += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === delim) {
      row.push(cell.trim());
      cell = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && next === "\n") i += 1;
      row.push(cell.trim());
      if (row.some((c) => c !== "")) rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell.trim());
    if (row.some((c) => c !== "")) rows.push(row);
  }
  return rows;
}

function mapColumnIndex(headers) {
  const norm = headers.map((h) => String(h || "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "_"));
  const findCol = (aliases) => norm.findIndex((h) => aliases.some((a) => h === a || h.includes(a)));

  return {
    full_name: findCol(["nama_lengkap", "nama", "full_name", "name", "peserta"]),
    email: findCol(["email", "e_mail", "surel"]),
    whatsapp: findCol(["whatsapp", "no_wa", "wa", "telepon", "hp", "phone"]),
    identity_type: findCol(["jenis_identitas", "identity_type", "tipe_id"]),
    nim_instansi: findCol(["nomor_identitas", "nim_instansi", "nim", "nip", "nik", "no_identitas", "nomor_anggota"]),
    organization: findCol(["instansi", "organization", "kampus", "perusahaan", "asal"]),
  };
}

export function parseInviteParticipantsFile(rawContent, identityPolicy = "OPTIONAL") {
  const text = String(rawContent || "").trim();
  if (!text) {
    return { valid: false, error: "File undangan kosong. Unduh template CSV/Excel terlebih dahulu." };
  }

  const isSpreadsheetXml = /<Workbook\b/i.test(text) && /<Row\b/i.test(text);
  const matrix = isSpreadsheetXml ? parseSpreadsheetXmlRows(text) : parseDelimitedTextRows(text);

  if (matrix.length < 2) {
    return {
      valid: false,
      error: "File harus memiliki minimal 1 baris header dan 1 baris data peserta undangan.",
    };
  }

  const headerIdx = mapColumnIndex(matrix[0]);
  if (headerIdx.full_name < 0 || headerIdx.email < 0 || headerIdx.whatsapp < 0) {
    return {
      valid: false,
      error: "Header kolom wajib memuat minimal: nama_lengkap, email, dan whatsapp (gunakan template resmi Presensio).",
    };
  }

  const policy = String(identityPolicy || "OPTIONAL").toUpperCase();
  const parsed = [];
  const errors = [];

  for (let i = 1; i < matrix.length; i += 1) {
    const r = matrix[i];
    const lineNo = i + 1;
    const fullName = String(r[headerIdx.full_name] || "").trim();
    const email = String(r[headerIdx.email] || "").trim().toLowerCase();
    const whatsapp = normalizeWhatsapp(r[headerIdx.whatsapp] || "");
    const whatsappNorm = normalizeWhatsappKey(whatsapp);
    const rawType = headerIdx.identity_type >= 0 ? String(r[headerIdx.identity_type] || "").trim().toUpperCase() : "";
    const identityType = VALID_ID_TYPES.has(rawType) ? rawType : policy === "HIDDEN" ? "LAINNYA" : "NIM";
    const nimInstansi = policy === "HIDDEN" ? "" : headerIdx.nim_instansi >= 0 ? String(r[headerIdx.nim_instansi] || "").trim() : "";
    const organization = headerIdx.organization >= 0 ? String(r[headerIdx.organization] || "").trim() : "";

    const rowErrs = [];
    if (fullName.length < 3 || fullName.length > 100) rowErrs.push("Nama minimal 3 karakter");
    if (!EMAIL_RE.test(email)) rowErrs.push("Format email tidak valid");
    if (!WA_RE.test(whatsapp)) rowErrs.push("Format WhatsApp Indonesia tidak valid");
    if (policy === "REQUIRED" && nimInstansi.length < 4) rowErrs.push("Nomor Identitas wajib diisi (minimal 4 karakter)");

    if (rowErrs.length) {
      errors.push({ row: lineNo, name: fullName || "(Kosong)", email, reason: rowErrs.join("; ") });
      continue;
    }

    parsed.push({
      row: lineNo,
      full_name: fullName,
      email,
      whatsapp,
      whatsapp_norm: whatsappNorm,
      identity_type: identityType,
      nim_instansi: nimInstansi,
      organization,
    });
  }

  return {
    valid: true,
    format: isSpreadsheetXml ? "excel_xml" : "csv",
    rows: parsed,
    errors,
  };
}
