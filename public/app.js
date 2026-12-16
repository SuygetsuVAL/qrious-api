import { createQrCameraController, decodeQrFromImageFile, playFeedbackTone } from "./qr_scanner.js";
import {
  closeAnimatedModal,
  createGrooveIndicator,
  openAnimatedModal,
  staggerChildren,
  triggerViewTransition,
} from "./motion.js?v=final2";

const MY_TICKETS_KEY = "presensio_my_tickets";
const DEVICE_ID_KEY = "presensio_device_id";
const WAVED_KEY = "presensio_waved_profiles";

function getOrCreateDeviceId() {
  try {
    let id = localStorage.getItem(DEVICE_ID_KEY);
    if (!id) {
      const rand =
        typeof crypto !== "undefined" && crypto.randomUUID
          ? crypto.randomUUID().slice(0, 18).toUpperCase()
          : Math.random().toString(36).slice(2, 14).toUpperCase();
      id = `DEV-${rand}`;
      localStorage.setItem(DEVICE_ID_KEY, id);
    }
    return id;
  } catch {
    return "DEV-SESSION-LOCAL";
  }
}

function loadWavedSet() {
  try {
    return new Set(JSON.parse(localStorage.getItem(WAVED_KEY) || "[]"));
  } catch {
    return new Set();
  }
}

function saveWavedSet(set) {
  try {
    localStorage.setItem(WAVED_KEY, JSON.stringify([...set]));
  } catch {
    // ignore
  }
}

function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error("Gagal membaca file gambar."));
    reader.readAsDataURL(file);
  });
}

function loadSavedTickets() {
  try {
    return JSON.parse(localStorage.getItem(MY_TICKETS_KEY) || "{}");
  } catch {
    return {};
  }
}

function saveMyTicket(reg) {
  if (!reg || !reg.ticket_code) return;
  const map = loadSavedTickets();
  const entry = {
    ticket_code: reg.ticket_code,
    seminar_id: reg.seminar_id,
    seminar_code: String(reg.seminar_code || "").toUpperCase(),
    seminar_title: reg.seminar_title,
  };
  if (entry.seminar_code) map[entry.seminar_code] = entry;
  if (entry.seminar_id) map[`id:${entry.seminar_id}`] = entry;
  try {
    localStorage.setItem(MY_TICKETS_KEY, JSON.stringify(map));
  } catch {
    // ignore storage quota errors
  }
}

function findSavedTicketForQr(rawQr) {
  const semCode = String(rawQr || "").trim().toUpperCase().split(".")[0];
  if (!semCode) return null;
  const map = loadSavedTickets();
  return map[semCode] || null;
}

const state = {
  seminars: [],
  selectedSeminar: null,
  lastRegistration: null,
  gps: { lat: null, lng: null, mode: "idle" },
  soundEnabled: true,
  isSubmittingScan: false,
  otpVerificationToken: "",
  otpVerifiedContact: "",
  selfieDataUrl: "",
  selfieStream: null,
  currentView: "beranda",
};

const desktopNavSlider = createGrooveIndicator(document.querySelector(".desktop-nav"), ".nav-link.active");
const FLOW_DEPTH = { beranda: 0, detail: 1, form: 2, konfirmasi: 3 };
const TAB_ORDER = { beranda: 0, detail: 0, form: 0, konfirmasi: 0, scan: 1, notifikasi: 2 };

const views = {
  beranda: document.getElementById("view-beranda"),
  detail: document.getElementById("view-detail"),
  form: document.getElementById("view-form"),
  konfirmasi: document.getElementById("view-konfirmasi"),
  scan: document.getElementById("view-scan"),
  notifikasi: document.getElementById("view-notifikasi"),
};

const ROLE_BADGE_MAP = {
  beranda: "Pengguna",
  detail: "Detail Seminar",
  form: "Form Identitas",
  konfirmasi: "Terdaftar",
  scan: "Kamera Scan",
  notifikasi: "Tiket Saya",
};

function escapeHtml(str) {
  return String(str ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function showView(name, explicitDirection = "") {
  const prevView = state.currentView;
  if (name !== "scan") {
    mobileCamera.stop();
    syncMobileCamButton();
    stopSelfieCamera();
  }

  let dir = explicitDirection;
  if (!dir) {
    if (prevView in FLOW_DEPTH && name in FLOW_DEPTH && prevView !== name) {
      dir = FLOW_DEPTH[name] > FLOW_DEPTH[prevView] ? "forward" : "back";
    } else if (prevView in TAB_ORDER && name in TAB_ORDER && TAB_ORDER[name] !== TAB_ORDER[prevView]) {
      dir = TAB_ORDER[name] > TAB_ORDER[prevView] ? "forward" : "back";
    } else {
      dir = "up";
    }
  }

  for (const [key, el] of Object.entries(views)) {
    const active = key === name;
    el.hidden = !active;
    el.classList.toggle("active", active);
  }
  state.currentView = name;

  const badgeEl = document.getElementById("topbar-role-badge");
  if (badgeEl) badgeEl.textContent = ROLE_BADGE_MAP[name] || "Pengguna";

  const navTab = name === "detail" || name === "form" || name === "konfirmasi" ? "beranda" : name;
  document.querySelectorAll("[data-nav]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.nav === navTab);
  });

  desktopNavSlider.sync();
  triggerViewTransition(views[name], dir);
  window.scrollTo({ top: 0, behavior: "instant" });
}

const routeOrgMatch = window.location.pathname.match(/^\/org\/([^/]+)\/?$/i);
const routeEventMatch = window.location.pathname.match(/^\/e\/([^/]+)\/?$/i);
const portalScope = {
  mode: routeEventMatch ? "event" : routeOrgMatch ? "org" : "all",
  slug: routeEventMatch
    ? decodeURIComponent(routeEventMatch[1])
    : routeOrgMatch
      ? decodeURIComponent(routeOrgMatch[1])
      : "",
  organization: null,
  allScopedSeminars: [],
};

function renderPortalScopeBanner() {
  const banner = document.getElementById("portal-scope-banner");
  const titleEl = document.getElementById("heading-beranda");
  const subEl = document.querySelector("#view-beranda .page-subtitle");
  if (!banner) return;

  if (portalScope.mode === "org" && portalScope.organization) {
    const org = portalScope.organization;
    document.title = `${org.name} | Portal Acara Presensio`;
    if (titleEl) titleEl.textContent = `Jadwal Seminar ${org.name}`;
    if (subEl) subEl.textContent = `Daftar seminar resmi yang diselenggarakan oleh ${org.name}.`;
    banner.innerHTML = `
      <div class="portal-scope-info">
        ${org.cert_logo_data ? `<img class="portal-scope-logo" src="${escapeHtml(org.cert_logo_data)}" alt="Logo ${escapeHtml(org.name)}" />` : ""}
        <div>
          <div class="portal-scope-title">Portal Resmi ${escapeHtml(org.name)}</div>
          <div class="portal-scope-sub">Tautan khusus organisasi: <span class="mono">/org/${escapeHtml(org.slug)}</span></div>
        </div>
      </div>
      <div class="portal-scope-actions">
        <a class="btn btn-stock btn-compact" href="/events">Lihat Semua Acara</a>
      </div>
    `;
    banner.hidden = false;
  } else if (portalScope.mode === "event" && state.seminars.length === 1) {
    const sem = state.seminars[0];
    const org = portalScope.organization;
    document.title = `${sem.title} | Presensio`;
    if (titleEl) titleEl.textContent = sem.title;
    if (subEl) subEl.textContent = `Tautan resmi pendaftaran dan presensi oleh ${sem.organizer}.`;
    const orgLink = org?.slug ? `/org/${encodeURIComponent(org.slug)}` : "/events";
    banner.innerHTML = `
      <div class="portal-scope-info">
        ${org?.cert_logo_data ? `<img class="portal-scope-logo" src="${escapeHtml(org.cert_logo_data)}" alt="Logo ${escapeHtml(org.name)}" />` : ""}
        <div>
          <div class="portal-scope-title">Tautan Khusus Acara (${escapeHtml(sem.organizer)})</div>
          <div class="portal-scope-sub">URL acara: <span class="mono">/e/${escapeHtml(sem.slug || sem.code)}</span></div>
        </div>
      </div>
      <div class="portal-scope-actions">
        ${org?.slug ? `<a class="btn btn-stock btn-compact" href="${orgLink}">Semua Acara ${escapeHtml(org.name)}</a>` : ""}
        <a class="btn btn-stock btn-compact" href="/events">Portal Publik</a>
      </div>
    `;
    banner.hidden = false;
  } else {
    banner.hidden = true;
  }
}

async function fetchSeminars(query = "") {
  if (portalScope.mode === "org" && portalScope.slug) {
    if (!portalScope.allScopedSeminars.length) {
      const res = await fetch(`/api/org/${encodeURIComponent(portalScope.slug)}/events`);
      if (!res.ok) throw new Error("Portal organisasi tidak ditemukan.");
      const data = await res.json();
      portalScope.organization = data.organization || null;
      portalScope.allScopedSeminars = data.seminars || [];
    }
    const q = String(query || "").trim().toLowerCase();
    state.seminars = q
      ? portalScope.allScopedSeminars.filter((s) =>
          `${s.title} ${s.category} ${s.location} ${s.code}`.toLowerCase().includes(q)
        )
      : [...portalScope.allScopedSeminars];
    renderPortalScopeBanner();
    renderSeminars();
    return;
  }

  if (portalScope.mode === "event" && portalScope.slug) {
    if (!portalScope.allScopedSeminars.length) {
      const res = await fetch(`/api/events/${encodeURIComponent(portalScope.slug)}`);
      if (!res.ok) throw new Error("Halaman acara tidak ditemukan.");
      const data = await res.json();
      portalScope.organization = data.organization || null;
      portalScope.allScopedSeminars = data.seminar ? [data.seminar] : [];
    }
    state.seminars = [...portalScope.allScopedSeminars];
    renderPortalScopeBanner();
    renderSeminars();
    return;
  }

  const url = query ? `/api/seminars?q=${encodeURIComponent(query)}` : "/api/seminars";
  const res = await fetch(url);
  if (!res.ok) throw new Error("Gagal memuat daftar seminar.");
  const data = await res.json();
  state.seminars = data.seminars || [];
  renderPortalScopeBanner();
  renderSeminars();
}

function renderSeminars() {
  const listEl = document.getElementById("seminar-list");
  if (!state.seminars.length) {
    listEl.innerHTML = `<div class="sheet"><p>Tidak ada seminar yang cocok dengan kata kunci tersebut. Coba hapus kata kunci atau cari berdasarkan nama ruangan.</p></div>`;
    return;
  }

  listEl.innerHTML = state.seminars
    .map((s) => {
      const statusText = s.status === "OPEN" ? "Dibuka" : s.status === "CLOSED" ? "Ditutup" : "Terjadwal";
      const statusCls = s.status === "OPEN" ? "status-tag is-open" : s.status === "CLOSED" ? "status-tag is-closed" : "status-tag";
      const isInvite = s.registration_mode === "INVITE_ONLY";
      const policyChips = [
        isInvite ? `<span class="status-tag is-closed">Khusus Undangan</span>` : "",
        s.require_otp ? `<span class="status-tag">OTP Wajib</span>` : "",
        s.require_selfie ? `<span class="status-tag">Selfie Check-In</span>` : "",
        s.identity_policy === "HIDDEN" ? `<span class="status-tag">Tanpa Nomor ID</span>` : s.identity_policy === "OPTIONAL" ? `<span class="status-tag">ID Opsional</span>` : "",
      ]
        .filter(Boolean)
        .join("");

      return `
        <article class="sheet seminar-sheet">
          <div class="sheet-top">
            <span class="status-tag">${escapeHtml(s.category)}</span>
            <span class="${statusCls}">${statusText}</span>
          </div>
          <h2 class="seminar-title">${escapeHtml(s.title)}</h2>
          ${policyChips ? `<div class="policy-chips">${policyChips}</div>` : ""}
          <dl class="meta-list">
            <div class="meta-row"><dt>Jadwal</dt><dd>${escapeHtml(s.event_date)}</dd></div>
            <div class="meta-row"><dt>Lokasi</dt><dd>${escapeHtml(s.location)}</dd></div>
            <div class="meta-row"><dt>Kode sesi</dt><dd class="mono">${escapeHtml(s.code)}</dd></div>
            <div class="meta-row"><dt>Kuota</dt><dd class="mono">${s.registered_count}/${s.quota} terdaftar</dd></div>
          </dl>
          <div class="card-actions">
            <button type="button" class="btn btn-primary btn-compact" data-open-detail="${s.id}">
              Lihat Detail
            </button>
            <button type="button" class="btn btn-stock btn-compact" data-quick-scan="${escapeHtml(s.code)}">
              Scan QR
            </button>
            ${s.slug ? `<a class="btn btn-stock btn-compact" href="/e/${encodeURIComponent(s.slug)}">Tautan Acara</a>` : ""}
          </div>
        </article>
      `;
    })
    .join("");
  staggerChildren(listEl, ".seminar-sheet");
}

function openDetail(seminarId) {
  const seminar = state.seminars.find((item) => item.id === Number(seminarId));
  if (!seminar) return;
  state.selectedSeminar = seminar;

  const isClosed = seminar.status === "CLOSED";
  const isInviteOnly = seminar.registration_mode === "INVITE_ONLY";
  const detailPillText = isClosed
    ? "Pendaftaran ditutup"
    : isInviteOnly
      ? "Mode Tertutup (Khusus Undangan)"
      : seminar.status === "SCHEDULED"
        ? "Terjadwal"
        : "Presensi dibuka";
  const detailPillClass = isClosed || isInviteOnly ? "status-tag is-closed" : seminar.status === "SCHEDULED" ? "status-tag" : "status-tag is-open";
  const idPolicyDesc =
    seminar.identity_policy === "HIDDEN"
      ? "Disembunyikan (tanpa kolom NIM/ID)"
      : seminar.identity_policy === "OPTIONAL"
        ? "Opsional (NIM / NIP / NIK / No. Anggota / Lainnya)"
        : "Wajib (NIM / NIP / NIK / No. Anggota / Lainnya)";

  const detailBody = document.getElementById("detail-card-body");
  detailBody.innerHTML = `
    <div class="sheet-top">
      <span class="${detailPillClass}">${detailPillText}</span>
      <span class="mono status-tag">Sisa kuota: ${seminar.remaining_quota}</span>
    </div>
    <h1 id="detail-title" class="page-title" style="margin-top:var(--space-md);">${escapeHtml(seminar.title)}</h1>
    <p class="page-subtitle">${escapeHtml(seminar.description)}</p>

    <div class="ticket-well">
      <dl class="ticket-dl">
        <dt>Jadwal</dt><dd>${escapeHtml(seminar.event_date)}</dd>
        <dt>Lokasi</dt><dd>${escapeHtml(seminar.location)}</dd>
        <dt>Pembicara</dt><dd>${escapeHtml(seminar.speaker)}</dd>
        <dt>Penyelenggara</dt><dd>${escapeHtml(seminar.organizer)}</dd>
        <dt>Kode sesi QR</dt><dd class="mono">${escapeHtml(seminar.code)}</dd>
        <dt>Mode pendaftaran</dt><dd>${isInviteOnly ? "Tertutup / Undangan (Excel/CSV)" : "Terbuka / Publik"}${seminar.require_otp ? " · Verifikasi OTP Wajib" : ""}</dd>
        <dt>Nomor identitas</dt><dd>${idPolicyDesc}</dd>
        <dt>Keamanan check-in</dt><dd>QR Dinamis 10 dtk · GPS Geofence · Kunci Perangkat${seminar.require_selfie ? " · <strong>Wajib Selfie</strong>" : " · Selfie Opsional"}</dd>
      </dl>
    </div>

    <div class="decision-well">
      <h2>Langkah mengikuti acara</h2>
      <ul>
        ${
          isInviteOnly
            ? `<li>Seminar ini khusus peserta undangan. Klaim tiket Anda via <strong>Link Sekali Pakai</strong> atau <strong>Verifikasi OTP</strong>.</li>`
            : `<li>Daftar melalui Form Identitas${seminar.require_otp ? " dan selesaikan verifikasi <strong>OTP Email/WhatsApp</strong>" : ""} untuk menerbitkan tiket QR.</li>`
        }
        <li>Saat tiba di ruangan, buka Scan QR (1 perangkat = 1 peserta)${seminar.require_selfie ? " beserta foto <strong>Selfie Check-In</strong>" : ""}.</li>
        <li>${
          seminar.certificate_release_mode === "IMMEDIATE"
            ? "E-sertifikat otomatis disiapkan dan terbuka langsung setelah status tiket tercatat Hadir."
            : seminar.certificate_release_mode === "AFTER_FINISH_AND_SURVEY"
              ? "Setelah panitia menutup seminar, lengkapi Kuesioner Akhir di menu <strong>Tiket Saya</strong> untuk membuka E-Sertifikat PDF."
              : "E-sertifikat otomatis terbuka di menu <strong>Tiket Saya</strong> setelah panitia menutup seminar."
        }</li>
      </ul>
    </div>

    <div class="decision-actions">
      <button type="button" class="btn btn-primary" id="btn-go-register" ${isClosed ? "disabled" : ""}>
        ${isClosed ? "Pendaftaran Ditutup" : isInviteOnly ? "Klaim Tiket Undangan (OTP / Link)" : "Daftar &amp; Isi Identitas"}
      </button>
      <button type="button" class="btn btn-stock" id="btn-go-scan">
        Buka Scanner QR
      </button>
      <button type="button" class="btn btn-stock" id="btn-go-home">
        Kembali ke Beranda
      </button>
    </div>
  `;

  document.getElementById("btn-go-register").addEventListener("click", () => openRegistrationForm(seminar));
  document.getElementById("btn-go-scan").addEventListener("click", () => {
    document.getElementById("scan_session_code").value = seminar.code;
    syncSelfiePolicyBadge(seminar);
    ensureGpsReady();
    showView("scan");
  });
  document.getElementById("btn-go-home").addEventListener("click", () => showView("beranda"));

  const netSearch = document.getElementById("networking-search");
  if (netSearch) netSearch.value = "";
  loadNetworkingProfiles(seminar.id, "").catch(() => {});

  showView("detail");
}

function getInitials(name) {
  const parts = String(name || "P").trim().split(/\s+/);
  return ((parts[0]?.[0] || "") + (parts[1]?.[0] || parts[0]?.[1] || "")).toUpperCase() || "PR";
}

async function loadNetworkingProfiles(seminarId, query = "") {
  const listEl = document.getElementById("networking-list");
  const pillEl = document.getElementById("networking-count-pill");
  if (!listEl) return;

  const url = query
    ? `/api/seminars/${seminarId}/networking?q=${encodeURIComponent(query)}`
    : `/api/seminars/${seminarId}/networking`;
  const res = await fetch(url);
  if (!res.ok) return;
  const data = await res.json();
  const profiles = data.profiles || [];
  if (pillEl) pillEl.textContent = `${profiles.length} peserta`;

  if (!profiles.length) {
    listEl.innerHTML = `<div class="net-profile"><div class="net-body"><p class="net-bio">Belum ada profil peserta publik pada pencarian ini. Daftarkan diri melalui Form Identitas untuk tampil di sini.</p></div></div>`;
    return;
  }

  const waved = loadWavedSet();
  listEl.innerHTML = profiles
    .map((p) => {
      const isWaved = waved.has(p.id);
      const statusBadge =
        p.ticket_status === "HADIR"
          ? `<span class="status-tag is-paid">Hadir</span>`
          : `<span class="status-tag">Terdaftar</span>`;
      const orgLine = [p.identity_type || "UMUM", p.organization || "Peserta Acara"].filter(Boolean).join(", ");
      const bio = p.bio_networking || "Siap berdiskusi dan berjejaring di acara ini.";
      return `
        <div class="net-profile">
          <div class="net-avatar" aria-hidden="true">${escapeHtml(getInitials(p.full_name))}</div>
          <div class="net-body">
            <div class="net-name-row">
              <span class="net-name">${escapeHtml(p.full_name)}</span>
              ${statusBadge}
            </div>
            <div class="net-org">${escapeHtml(orgLine)}</div>
            <p class="net-bio">${escapeHtml(bio)}</p>
            <button type="button" class="btn-wave ${isWaved ? "waved" : ""}" data-wave-id="${p.id}">
              ${isWaved ? "Tersapa ✓" : "Sapa / Koneksi"}
            </button>
          </div>
        </div>
      `;
    })
    .join("");
  staggerChildren(listEl, ".net-profile");
}

document.getElementById("networking-search")?.addEventListener("input", (e) => {
  if (!state.selectedSeminar) return;
  loadNetworkingProfiles(state.selectedSeminar.id, e.target.value).catch(() => {});
});

document.getElementById("networking-list")?.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-wave-id]");
  if (!btn) return;
  const id = Number(btn.dataset.waveId);
  const waved = loadWavedSet();
  if (waved.has(id)) {
    waved.delete(id);
    btn.classList.remove("waved");
    btn.textContent = "Sapa / Koneksi";
  } else {
    waved.add(id);
    btn.classList.add("waved");
    btn.textContent = "Tersapa ✓";
    playFeedbackTone("success", state.soundEnabled);
  }
  saveWavedSet(waved);
});

function resetOpenOtpState() {
  state.otpVerificationToken = "";
  state.otpVerifiedContact = "";
  const badge = document.getElementById("open-otp-badge");
  const statusEl = document.getElementById("open-otp-status");
  const codeInp = document.getElementById("reg_otp_code");
  if (badge) {
    badge.textContent = "Belum Terverifikasi";
    badge.className = "status-tag";
  }
  if (statusEl) statusEl.hidden = true;
  if (codeInp) codeInp.value = "";
}

function openRegistrationForm(seminar) {
  state.selectedSeminar = seminar;
  const isInvite = seminar.registration_mode === "INVITE_ONLY";
  const idPolicy = seminar.identity_policy || "REQUIRED";

  document.getElementById("form-seminar-summary").innerHTML = `
    <span class="status-tag">${escapeHtml(seminar.category)}</span>
    <h3 class="seminar-title" style="margin-top:var(--space-sm);">${escapeHtml(seminar.title)}</h3>
    <dl class="meta-list" style="margin-top:var(--space-sm);">
      <div class="meta-row"><dt>Jadwal</dt><dd>${escapeHtml(seminar.event_date)}</dd></div>
      <div class="meta-row"><dt>Lokasi</dt><dd>${escapeHtml(seminar.location)}</dd></div>
      <div class="meta-row"><dt>Kode sesi</dt><dd class="mono">${escapeHtml(seminar.code)}</dd></div>
      <div class="meta-row"><dt>Mode</dt><dd>${isInvite ? "Khusus Undangan" : "Terbuka"}${seminar.require_otp ? " (OTP Wajib)" : ""}</dd></div>
      <div class="meta-row"><dt>Sisa kuota</dt><dd class="mono">${seminar.remaining_quota}</dd></div>
    </dl>
  `;

  const invitePanel = document.getElementById("invite-claim-panel");
  const regForm = document.getElementById("registration-form");
  if (invitePanel && regForm) {
    invitePanel.hidden = !isInvite;
    regForm.hidden = isInvite;
  }

  // US-07 AC6: Dynamic Identity Policy (REQUIRED / OPTIONAL / HIDDEN)
  const idRow = document.getElementById("identity-field-row");
  const idInput = document.getElementById("nim_instansi");
  const idHint = document.getElementById("identity-num-hint");
  const idTypeReq = document.getElementById("identity-type-req");
  if (idRow && idInput) {
    if (idPolicy === "HIDDEN") {
      idRow.hidden = true;
      idInput.required = false;
      idInput.value = "";
    } else if (idPolicy === "OPTIONAL") {
      idRow.hidden = false;
      idInput.required = false;
      if (idHint) {
        idHint.textContent = "(Opsional)";
        idHint.className = "label-hint";
      }
      if (idTypeReq) idTypeReq.hidden = true;
    } else {
      idRow.hidden = false;
      idInput.required = true;
      if (idHint) {
        idHint.textContent = "*";
        idHint.className = "req";
      }
      if (idTypeReq) idTypeReq.hidden = false;
    }
  }

  // US-07 AC3: OTP Verification Box on Mode Terbuka
  resetOpenOtpState();
  const otpBox = document.getElementById("open-otp-box");
  if (otpBox) {
    otpBox.hidden = isInvite || !seminar.require_otp;
  }
  const invAlert = document.getElementById("invite-claim-alert");
  if (invAlert) invAlert.hidden = true;

  clearFormErrors();
  document.getElementById("form-alert").hidden = true;
  const ocrStatus = document.getElementById("ocr-identity-status");
  if (ocrStatus) ocrStatus.hidden = true;
  showView("form");
}

const IDENTITY_PLACEHOLDERS = {
  NIM: "Contoh: 6304240078",
  NIP: "Contoh: 198805142015041001",
  NIK: "Contoh: 1403011205980002",
  ANGGOTA: "Contoh: ORG-2026-041",
  LAINNYA: "Contoh: ID-PESERTA-2026",
  UMUM: "Contoh: ID-UMUM-2026",
};

document.getElementById("identity_type")?.addEventListener("change", (e) => {
  const inp = document.getElementById("nim_instansi");
  if (inp) inp.placeholder = IDENTITY_PLACEHOLDERS[e.target.value] || "Masukkan nomor identitas";
});

document.getElementById("btn-ocr-identity")?.addEventListener("click", () => {
  document.getElementById("ocr-identity-file")?.click();
});

document.getElementById("ocr-identity-file")?.addEventListener("change", async (e) => {
  const file = e.target.files?.[0];
  e.target.value = "";
  if (!file) return;

  const statusEl = document.getElementById("ocr-identity-status");
  const btn = document.getElementById("btn-ocr-identity");
  btn.disabled = true;
  btn.textContent = "Memindai OCR...";
  statusEl.className = "alert alert-warning";
  statusEl.textContent = "Smart OCR AI sedang membaca teks dari kartu identitas...";
  statusEl.hidden = false;

  try {
    const imageBase64 = await fileToBase64(file);
    const res = await fetch("/api/ocr/extract", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "identity", image_base64: imageBase64 }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "OCR gagal.");

    const ex = data.extracted || {};
    if (ex.identity_type && document.getElementById("identity_type")) {
      document.getElementById("identity_type").value = ex.identity_type;
    }
    if (ex.nim_instansi) document.getElementById("nim_instansi").value = ex.nim_instansi;
    if (ex.full_name) document.getElementById("full_name").value = ex.full_name;
    if (ex.organization) document.getElementById("organization").value = ex.organization;
    if (ex.email) document.getElementById("email").value = ex.email;
    if (ex.whatsapp) document.getElementById("whatsapp").value = ex.whatsapp;

    playFeedbackTone("success", state.soundEnabled);
    statusEl.className = "alert alert-success";
    statusEl.textContent = `Smart OCR selesai (${data.confidence}% confidence · ${data.engine}). Periksa hasil isian otomatis di bawah ini.`;
  } catch (err) {
    playFeedbackTone("error", state.soundEnabled);
    statusEl.className = "alert alert-error";
    statusEl.textContent = err.message || "Gagal membaca kartu identitas.";
  } finally {
    btn.disabled = false;
    btn.textContent = "Scan Kartu (OCR)";
  }
});

function clearFormErrors() {
  ["full_name", "nim_instansi", "email", "whatsapp"].forEach((field) => {
    document.getElementById(field).classList.remove("is-invalid");
    document.getElementById(`err-${field}`).textContent = "";
  });
}

function validateClientFields() {
  clearFormErrors();
  const idPolicy = state.selectedSeminar?.identity_policy || "REQUIRED";
  const fullName = document.getElementById("full_name").value.trim();
  const identityType = idPolicy === "HIDDEN" ? "LAINNYA" : document.getElementById("identity_type")?.value || "NIM";
  const nimInstansi = idPolicy === "HIDDEN" ? "" : document.getElementById("nim_instansi").value.trim();
  const organization = document.getElementById("organization")?.value.trim() || "";
  const bioNetworking = document.getElementById("bio_networking")?.value.trim() || "";
  const networkingOptIn = document.getElementById("networking_opt_in")?.checked ?? true;
  const email = document.getElementById("email").value.trim();
  const whatsapp = document.getElementById("whatsapp").value.replace(/[\s\-().]/g, "");

  const errs = {};
  if (fullName.length < 3) errs.full_name = "Nama lengkap minimal 3 karakter.";
  if (idPolicy === "REQUIRED" && nimInstansi.length < 4) {
    errs.nim_instansi = "Nomor identitas minimal 4 karakter.";
  } else if (idPolicy === "OPTIONAL" && nimInstansi.length > 0 && nimInstansi.length < 4) {
    errs.nim_instansi = "Jika diisi, nomor identitas minimal 4 karakter.";
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) errs.email = "Format email aktif tidak valid.";
  if (!/^(?:\+?62|0)8[1-9][0-9]{7,11}$/.test(whatsapp)) errs.whatsapp = "Nomor WhatsApp valid wajib diisi (08xxxxxxxxxx).";

  for (const [k, msg] of Object.entries(errs)) {
    document.getElementById(k).classList.add("is-invalid");
    document.getElementById(`err-${k}`).textContent = msg;
  }

  // UI/UX Pro Max: Focusable Error Summary dengan tautan langsung ke kolom tidak valid
  const errKeys = Object.keys(errs);
  const alertEl = document.getElementById("form-alert");
  if (errKeys.length > 0 && alertEl) {
    alertEl.innerHTML = `
      <strong>Periksa kembali ${errKeys.length} kolom berikut sebelum melanjutkan:</strong>
      <ul class="error-summary-list">
        ${errKeys.map((k) => `<li><a href="#${k}">${escapeHtml(errs[k])}</a></li>`).join("")}
      </ul>
    `;
    alertEl.hidden = false;
    alertEl.focus();
  }

  return errKeys.length === 0
    ? {
        full_name: fullName,
        identity_type: identityType,
        nim_instansi: nimInstansi,
        organization,
        bio_networking: bioNetworking,
        networking_opt_in: networkingOptIn,
        email,
        whatsapp,
      }
    : null;
}

function renderConfirmation(reg) {
  state.lastRegistration = reg;
  saveMyTicket(reg);
  const body = document.getElementById("confirm-card-body");
  body.innerHTML = `
    <div class="confirm-head">
      <div>
        <h1 id="heading-konfirmasi" class="page-title">Pendaftaran Tercatat</h1>
        <p class="page-subtitle">Kartu tiket Anda sudah tersimpan ke database dengan status ${escapeHtml(reg.ticket_status)}.</p>
      </div>
      <span class="coral-stamp">${escapeHtml(reg.ticket_status)}</span>
    </div>

    <div class="ticket-qr-wrap">
      <img class="ticket-qr-img" src="/api/qr?text=${encodeURIComponent(reg.ticket_code)}" alt="QR Tiket ${escapeHtml(reg.ticket_code)}" width="120" height="120" />
      <div class="ticket-qr-meta">
        <span class="mono ticket-code-lg">${escapeHtml(reg.ticket_code)}</span>
        <span class="hash-chip">Hash: ${escapeHtml(reg.ticket_hash || "-")}</span>
        <span class="ocr-sub">Salinan tiket tersimpan otomatis pada tab Tiket Saya.</span>
      </div>
    </div>

    <div class="ticket-well">
      <dl class="ticket-dl">
        <dt>Seminar</dt><dd>${escapeHtml(reg.seminar_title)}</dd>
        <dt>Nama peserta</dt><dd>${escapeHtml(reg.full_name)}</dd>
        ${reg.nim_instansi ? `<dt>Identitas (${escapeHtml(reg.identity_type || "NIM")})</dt><dd class="mono">${escapeHtml(reg.nim_instansi)}</dd>` : `<dt>Identitas</dt><dd>Tanpa Nomor ID</dd>`}
        ${reg.organization ? `<dt>Instansi</dt><dd>${escapeHtml(reg.organization)}</dd>` : ""}
        <dt>Email</dt><dd>${escapeHtml(reg.email)}</dd>
        <dt>WhatsApp</dt><dd class="mono">${escapeHtml(reg.whatsapp)}</dd>
        ${reg.contact_verified_at ? `<dt>Verifikasi</dt><dd><span class="status-tag is-open">Terverifikasi OTP / Undangan ✓</span></dd>` : ""}
      </dl>
    </div>

    <div class="decision-actions">
      <button type="button" class="btn btn-primary" id="btn-confirm-to-scan">
        Lanjut Scan QR
      </button>
      <button type="button" class="btn btn-stock" id="btn-confirm-to-notif">
        Lihat Tiket Saya
      </button>
      <button type="button" class="btn btn-stock" id="btn-confirm-home">
        Kembali ke Beranda
      </button>
    </div>
  `;

  document.getElementById("btn-confirm-to-scan").addEventListener("click", () => {
    document.getElementById("scan_ticket_code").value = reg.ticket_code;
    document.getElementById("scan_session_code").value = "";
    syncSelfiePolicyBadge(state.seminars.find((item) => item.id === reg.seminar_id) || state.selectedSeminar);
    ensureGpsReady();
    showView("scan");
  });
  document.getElementById("btn-confirm-to-notif").addEventListener("click", async () => {
    await loadTickets(reg.ticket_code);
    showView("notifikasi");
  });
  document.getElementById("btn-confirm-home").addEventListener("click", () => showView("beranda"));

  showView("konfirmasi");
}

function getSavedTicketCodesList() {
  const map = loadSavedTickets();
  const seen = new Set();
  for (const val of Object.values(map)) {
    const code = String(val?.ticket_code || "").trim().toUpperCase();
    if (code) seen.add(code);
  }
  return [...seen].slice(0, 20);
}

async function loadTickets(query = "") {
  const listEl = document.getElementById("ticket-list");
  const cleanQuery = String(query || "").trim().toUpperCase();
  let url = "";

  if (cleanQuery) {
    url = `/api/registrations?ticket=${encodeURIComponent(cleanQuery)}`;
  } else {
    const savedCodes = getSavedTicketCodesList();
    if (!savedCodes.length) {
      listEl.innerHTML = `
        <div class="sheet ticket-empty-sheet">
          <h2 class="ticket-empty-title">Belum ada kartu tiket tersimpan di perangkat ini</h2>
          <p class="ticket-empty-desc">Pilih seminar terbuka di Beranda untuk menerbitkan tiket QR pribadi Anda, atau cari tiket yang sudah dimiliki menggunakan kode <span class="mono">PRS-SEM26-XXXX</span> pada kolom pencarian di atas.</p>
          <div class="ticket-empty-actions">
            <button type="button" class="btn btn-primary btn-compact" data-go-beranda="1">Lihat Jadwal Seminar</button>
            <a class="btn btn-stock btn-compact" href="/verify">Verifikasi E-Sertifikat</a>
          </div>
        </div>
      `;
      return;
    }
    url = `/api/registrations?tickets=${encodeURIComponent(savedCodes.join(","))}`;
  }

  listEl.innerHTML = `
    <div class="sheet ticket-empty-sheet" aria-hidden="true">
      <div class="skeleton-stack">
        <div class="skeleton-bar is-short"></div>
        <div class="skeleton-bar is-tall"></div>
        <div class="skeleton-bar"></div>
      </div>
    </div>
  `;

  const res = await fetch(url, { cache: "no-store" });
  const data = await res.json();
  const rows = res.ok ? data.registrations || [] : [];

  if (!rows.length) {
    listEl.innerHTML = `
      <div class="sheet ticket-empty-sheet">
        <h2 class="ticket-empty-title">Kartu tiket tidak ditemukan</h2>
        <p class="ticket-empty-desc">${escapeHtml(data.error || "Pastikan kode tiket yang dimasukkan sudah benar (contoh: PRS-SEM26-XXXX), atau daftar ke salah satu seminar aktif.")}</p>
        <div class="ticket-empty-actions">
          <button type="button" class="btn btn-primary btn-compact" data-go-beranda="1">Lihat Jadwal Seminar</button>
          <a class="btn btn-stock btn-compact" href="/verify">Verifikasi E-Sertifikat</a>
        </div>
      </div>
    `;
    return;
  }

  listEl.innerHTML = rows
    .map((r) => {
      const distInfo =
        r.scan_distance_m !== null && r.scan_distance_m !== undefined
          ? `<div class="gps-verified-note">GPS terverifikasi (${Math.round(r.scan_distance_m)}m dari lokasi)</div>`
          : "";
      const isHadir = r.ticket_status === "HADIR";
      const certUnlocked = r.certificate_unlocked !== undefined ? Boolean(r.certificate_unlocked) : isHadir;
      const lockReason = r.certificate_lock_reason || null;
      const idText = r.identity_masked
        ? `${escapeHtml(r.identity_type || "NIM")} ${escapeHtml(r.identity_masked)}`
        : "Tanpa Nomor ID";
      const waText = r.whatsapp_masked || r.whatsapp || "-";
      const qPrompt = r.questionnaire_prompt || "Apa materi atau insight paling berkesan dari seminar ini?";
      const safeCode = escapeHtml(r.ticket_code);

      let certSectionHtml = "";
      if (certUnlocked) {
        certSectionHtml = `
          <div class="inline-actions" style="margin-top:var(--space-xs);display:flex;gap:var(--space-xs);flex-wrap:wrap;">
            <a href="/api/certificates/${encodeURIComponent(r.ticket_code)}" target="_blank" rel="noopener" class="btn btn-stock btn-compact">Lihat E-Sertifikat</a>
            <a href="/api/certificates/${encodeURIComponent(r.ticket_code)}?format=pdf" download class="btn btn-primary btn-compact">Unduh PDF</a>
            <a href="/verify/CERT-${encodeURIComponent(r.ticket_code)}" class="btn btn-stock btn-compact">Halaman Verifikasi</a>
          </div>`;
      } else if (isHadir && lockReason === "SEMINAR_NOT_FINISHED") {
        certSectionHtml = `
          <div class="cert-gate-banner" role="status">
            <div class="cert-gate-banner-title">E-Sertifikat Terkunci Sementara</div>
            <p>Kehadiran sah tercatat. E-Sertifikat otomatis terbuka setelah panitia menutup seminar.</p>
          </div>`;
      }

      const questionnaireCardHtml =
        isHadir && !certUnlocked && lockReason === "QUESTIONNAIRE_REQUIRED"
          ? `
          <div class="cert-questionnaire-card">
            <div class="cert-questionnaire-head">
              <div>
                <h3 class="cert-questionnaire-title">Isi Kuesioner Akhir Seminar</h3>
                <p class="cert-questionnaire-sub">Seminar telah selesai. Lengkapi penilaian singkat di bawah ini untuk langsung membuka E-Sertifikat Anda.</p>
              </div>
              <span class="status-tag">Wajib untuk Sertifikat</span>
            </div>
            <form class="cert-questionnaire-form" data-questionnaire-form="1" data-seminar-id="${Number(r.seminar_id)}" data-ticket-code="${safeCode}" novalidate>
              <div class="field-group">
                <label class="field-label">Penilaian Seminar (1–5 Bintang) <span class="req" aria-hidden="true">*</span></label>
                <input type="hidden" name="rating" value="5" />
                <div class="star-rating-group" role="group" aria-label="Pilih penilaian 1 sampai 5 bintang">
                  ${[1, 2, 3, 4, 5]
                    .map(
                      (n) =>
                        `<button type="button" class="star-btn is-active" data-star-value="${n}" aria-label="${n} bintang" aria-pressed="true">★</button>`
                    )
                    .join("")}
                  <span class="star-rating-label mono">5 / 5 bintang</span>
                </div>
              </div>
              <div class="field-group">
                <label for="q-ans-${safeCode}" class="field-label">${escapeHtml(qPrompt)} <span class="req" aria-hidden="true">*</span></label>
                <textarea id="q-ans-${safeCode}" name="question_answer" class="field-input" rows="2" placeholder="Tuliskan jawaban atau refleksi singkat Anda…" required minlength="3" maxlength="500"></textarea>
              </div>
              <div class="field-group">
                <label for="q-fb-${safeCode}" class="field-label">Saran / Masukan Tambahan (Opsional)</label>
                <input id="q-fb-${safeCode}" name="feedback" type="text" class="field-input" placeholder="Masukan untuk panitia atau topik berikutnya…" maxlength="400" />
              </div>
              <div class="alert cert-q-alert" hidden role="status" aria-live="polite"></div>
              <button type="submit" class="btn btn-primary btn-block">Kirim Kuesioner &amp; Buka Sertifikat</button>
            </form>
          </div>`
          : "";

      return `
      <article class="sheet">
        <div class="sheet-top">
          <span class="mono" style="font-weight:600;">${safeCode}</span>
          <span class="status-tag ${isHadir ? "is-paid" : ""}">${escapeHtml(r.ticket_status)}</span>
        </div>
        <h2 class="seminar-title" style="margin-top:var(--space-sm);">${escapeHtml(r.seminar_title)}</h2>
        <div class="ticket-copy-row">
          <img class="ticket-mini-qr" src="/api/qr?text=${encodeURIComponent(r.ticket_code)}" alt="Salinan QR ${safeCode}" width="88" height="88" />
          <div class="ticket-copy-meta">
            <div><strong>${escapeHtml(r.full_name)}</strong></div>
            <div class="mono" style="font-size:var(--text-xs); color:var(--color-muted);">${idText}</div>
            <div class="mono" style="font-size:var(--text-xs); color:var(--color-muted);">WA ${escapeHtml(waText)}${r.contact_verified ? " · OTP ✓" : ""}</div>
            <div class="hash-chip">Hash: ${escapeHtml(r.ticket_hash || "-")}</div>
            ${distInfo}
            ${certSectionHtml}
          </div>
        </div>
        ${questionnaireCardHtml}
      </article>
    `;
    })
    .join("");
  staggerChildren(listEl, ".sheet");
}

// Event bindings
document.getElementById("search-input").addEventListener("input", (e) => {
  fetchSeminars(e.target.value).catch(console.error);
});

document.getElementById("ticket-list")?.addEventListener("click", (e) => {
  if (e.target.closest("[data-go-beranda]")) {
    showView("beranda");
    return;
  }
  const starBtn = e.target.closest("[data-star-value]");
  if (starBtn) {
    const val = Number(starBtn.dataset.starValue) || 5;
    const group = starBtn.closest(".star-rating-group");
    const form = starBtn.closest("form");
    if (group) {
      group.querySelectorAll("[data-star-value]").forEach((btn) => {
        const n = Number(btn.dataset.starValue);
        const active = n <= val;
        btn.classList.toggle("is-active", active);
        btn.setAttribute("aria-pressed", String(active));
      });
      const lbl = group.querySelector(".star-rating-label");
      if (lbl) lbl.textContent = `${val} / 5 bintang`;
    }
    const ratingInp = form?.querySelector('input[name="rating"]');
    if (ratingInp) ratingInp.value = String(val);
  }
});

document.getElementById("ticket-list")?.addEventListener("submit", async (e) => {
  const form = e.target.closest("[data-questionnaire-form]");
  if (!form) return;
  e.preventDefault();

  const seminarId = Number(form.dataset.seminarId);
  const ticketCode = form.dataset.ticketCode || "";
  const rating = Number(form.querySelector('input[name="rating"]')?.value || 5);
  const questionAnswer = form.querySelector('textarea[name="question_answer"]')?.value.trim() || "";
  const feedback = form.querySelector('input[name="feedback"]')?.value.trim() || "";
  const alertEl = form.querySelector(".cert-q-alert");
  const submitBtn = form.querySelector('button[type="submit"]');

  if (alertEl) alertEl.hidden = true;
  if (questionAnswer.length < 3) {
    if (alertEl) {
      alertEl.className = "alert alert-error cert-q-alert";
      alertEl.textContent = "Mohon isi jawaban kuesioner minimal 3 karakter sebelum membuka sertifikat.";
      alertEl.hidden = false;
    }
    form.querySelector('textarea[name="question_answer"]')?.focus();
    return;
  }

  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.textContent = "Mengirim Kuesioner…";
  }

  try {
    const res = await fetch(`/api/seminars/${seminarId}/questionnaire`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ticket_code: ticketCode,
        rating,
        question_answer: questionAnswer,
        feedback,
      }),
    });
    const data = await res.json();
    if (!res.ok) {
      if (alertEl) {
        alertEl.className = "alert alert-error cert-q-alert";
        alertEl.textContent = data.error || "Gagal mengirim kuesioner. Silakan coba lagi.";
        alertEl.hidden = false;
      }
      playFeedbackTone("error", state.soundEnabled);
      return;
    }

    playFeedbackTone("success", state.soundEnabled);
    await loadTickets(document.getElementById("ticket-query")?.value.trim() || "");
  } catch {
    if (alertEl) {
      alertEl.className = "alert alert-error cert-q-alert";
      alertEl.textContent = "Gagal terhubung ke server. Periksa koneksi Anda.";
      alertEl.hidden = false;
    }
    playFeedbackTone("error", state.soundEnabled);
  } finally {
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.textContent = "Kirim Kuesioner & Buka Sertifikat";
    }
  }
});

document.getElementById("seminar-list").addEventListener("click", (e) => {
  const detailBtn = e.target.closest("[data-open-detail]");
  if (detailBtn) {
    openDetail(detailBtn.dataset.openDetail);
    return;
  }
  const scanBtn = e.target.closest("[data-quick-scan]");
  if (scanBtn) {
    const semCode = scanBtn.dataset.quickScan;
    const targetSem = state.seminars.find((s) => s.code === semCode) || null;
    if (targetSem) state.selectedSeminar = targetSem;
    syncSelfiePolicyBadge(targetSem);
    const saved = findSavedTicketForQr(semCode);
    document.getElementById("scan_ticket_code").value = saved ? saved.ticket_code : "";
    document.getElementById("scan_session_code").value = "";
    ensureGpsReady();
    showView("scan");
  }
});

document.getElementById("btn-detail-back").addEventListener("click", () => showView("beranda"));
document.getElementById("btn-form-back").addEventListener("click", () => showView("detail"));
document.getElementById("brand-home").addEventListener("click", (e) => {
  e.preventDefault();
  showView("beranda");
});

document.querySelectorAll("[data-nav]").forEach((btn) => {
  btn.addEventListener("click", async () => {
    const target = btn.dataset.nav;
    if (target === "scan") {
      ensureGpsReady();
    }
    showView(target);
    if (target === "notifikasi") {
      await loadTickets(document.getElementById("ticket-query").value.trim());
    }
  });
});

function setGpsState(lat, lng, modeLabel, statusKind = "idle", detailMsg = "") {
  state.gps = { lat, lng, mode: modeLabel };
  const badge = document.getElementById("gps-badge");
  const text = document.getElementById("gps-coords-text");
  if (badge) {
    badge.textContent = modeLabel;
    badge.className = `status-tag ${statusKind === "ok" ? "is-open" : statusKind === "error" ? "is-closed" : ""}`;
  }
  if (text) {
    const hasCoords = lat !== null && lng !== null;
    text.classList.toggle("mono", hasCoords);
    text.textContent = hasCoords
      ? `Lat: ${lat.toFixed(6)}, Lng: ${lng.toFixed(6)}`
      : detailMsg || "Koordinat GPS belum tersedia. Aktifkan izin lokasi browser Anda.";
  }
}

function ensureGpsReady() {
  if (state.gps.lat !== null && state.gps.lng !== null) return;
  requestRealGps();
}

function requestRealGps() {
  if (!navigator.geolocation) {
    setGpsState(
      null,
      null,
      "GPS Tidak Didukung",
      "error",
      "Browser/perangkat ini tidak mendukung Geolocation. Presensi membutuhkan lokasi GPS nyata."
    );
    return;
  }
  setGpsState(null, null, "Mendeteksi GPS…", "idle", "Meminta izin lokasi perangkat…");
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      const acc = Number.isFinite(pos.coords.accuracy) ? ` (±${Math.round(pos.coords.accuracy)}m)` : "";
      setGpsState(pos.coords.latitude, pos.coords.longitude, `GPS Perangkat Aktif${acc}`, "ok");
    },
    (err) => {
      const deniedMsg =
        err?.code === 1
          ? "Izin lokasi GPS ditolak. Izinkan akses Lokasi pada pengaturan browser (HTTPS) lalu klik Deteksi GPS Perangkat."
          : "Gagal memperoleh sinyal GPS perangkat. Pastikan GPS aktif lalu klik Deteksi GPS Perangkat.";
      setGpsState(null, null, "Izin GPS Diperlukan", "error", deniedMsg);
    },
    { enableHighAccuracy: true, timeout: 8000, maximumAge: 0 }
  );
}

document.getElementById("btn-gps-real").addEventListener("click", requestRealGps);

document.getElementById("registration-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const alertEl = document.getElementById("form-alert");
  alertEl.hidden = true;

  const validated = validateClientFields();
  if (!validated || !state.selectedSeminar) return;

  const pdpEl = document.getElementById("pdp_consent");
  const pdpErr = document.getElementById("err-pdp_consent");
  if (pdpErr) pdpErr.textContent = "";
  if (pdpEl && !pdpEl.checked) {
    if (pdpErr) pdpErr.textContent = "Anda wajib menyetujui pemrosesan data pribadi (UU PDP No. 27/2022).";
    alertEl.textContent = "Centang kotak persetujuan Kebijakan Privasi (UU PDP No. 27/2022) sebelum mendaftar.";
    alertEl.hidden = false;
    pdpEl.focus();
    return;
  }

  if (state.selectedSeminar.require_otp && !state.otpVerificationToken) {
    alertEl.textContent = "Seminar ini mewajibkan verifikasi OTP terlebih dahulu. Klik Kirim Kode OTP lalu Verifikasi OTP di atas tombol simpan.";
    alertEl.hidden = false;
    alertEl.focus();
    return;
  }

  const submitBtn = document.getElementById("btn-submit-reg");
  submitBtn.disabled = true;
  submitBtn.textContent = "Menyimpan ke database...";

  try {
    const res = await fetch("/api/registrations", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        seminar_id: state.selectedSeminar.id,
        ...validated,
        pdp_consent: pdpEl ? Boolean(pdpEl.checked) : true,
        otp_verification_token: state.otpVerificationToken || undefined,
      }),
    });
    const payload = await res.json();
    if (!res.ok) {
      if (payload.fields) {
        for (const [k, msg] of Object.entries(payload.fields)) {
          const inp = document.getElementById(k);
          const err = document.getElementById(`err-${k}`);
          if (inp) inp.classList.add("is-invalid");
          if (err) err.textContent = msg;
        }
      }
      alertEl.textContent = payload.error || "Gagal menyimpan pendaftaran.";
      alertEl.hidden = false;
      return;
    }

    document.getElementById("registration-form").reset();
    await fetchSeminars(document.getElementById("search-input").value);
    renderConfirmation(payload.registration);
  } catch {
    alertEl.textContent = "Koneksi ke server terputus. Coba lagi.";
    alertEl.hidden = false;
  } finally {
    submitBtn.disabled = false;
    submitBtn.textContent = "Simpan Identitas & Lanjut";
  }
});

document.getElementById("ticket-search-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  await loadTickets(document.getElementById("ticket-query").value.trim());
});

const mobileCamFrame = document.getElementById("mobile-camera-frame");
const mobileCamStatus = document.getElementById("mobile-cam-status");
const mobileCamBtn = document.getElementById("btn-mobile-cam-toggle");

function syncMobileCamButton() {
  if (!mobileCamBtn) return;
  mobileCamBtn.textContent = mobileCamera.isActive() ? "Matikan Kamera" : "Nyalakan Kamera";
}

function flashMobileFrame(cls) {
  if (!mobileCamFrame) return;
  mobileCamFrame.classList.remove("flash-success", "flash-duplicate", "flash-error");
  void mobileCamFrame.offsetWidth;
  mobileCamFrame.classList.add(cls);
  setTimeout(() => mobileCamFrame.classList.remove(cls), 1400);
}

const mobileCamera = createQrCameraController({
  videoEl: document.getElementById("mobile-camera-video"),
  onDecode: (decodedText) => {
    const inp = document.getElementById("scan_session_code");
    if (inp) inp.value = decodedText;
    const ticketInp = document.getElementById("scan_ticket_code");
    const saved = findSavedTicketForQr(decodedText);
    if (saved && ticketInp && !ticketInp.value.trim()) {
      ticketInp.value = saved.ticket_code;
    }
    submitMobileAttendanceScan();
  },
  onStatus: (st, msg) => {
    if (mobileCamStatus) {
      mobileCamStatus.textContent = st === "idle" ? "QR DINAMIS 10 DETIK · GPS TRACKING AKTIF" : msg;
    }
    syncMobileCamButton();
  },
});

mobileCamBtn?.addEventListener("click", async () => {
  if (mobileCamera.isActive()) {
    mobileCamera.stop();
  } else {
    ensureGpsReady();
    await mobileCamera.start();
  }
  syncMobileCamButton();
});

document.getElementById("btn-mobile-sound")?.addEventListener("click", (e) => {
  state.soundEnabled = !state.soundEnabled;
  e.currentTarget.textContent = state.soundEnabled ? "Suara: ON" : "Suara: OFF";
  e.currentTarget.setAttribute("aria-pressed", String(state.soundEnabled));
  if (state.soundEnabled) playFeedbackTone("success", true);
});

document.getElementById("btn-mobile-upload-qr")?.addEventListener("click", () => {
  document.getElementById("mobile-qr-file")?.click();
});

document.getElementById("mobile-qr-file")?.addEventListener("change", async (e) => {
  const file = e.target.files?.[0];
  e.target.value = "";
  if (!file) return;
  try {
    const decoded = await decodeQrFromImageFile(file);
    document.getElementById("scan_session_code").value = decoded;
    const ticketInp = document.getElementById("scan_ticket_code");
    const saved = findSavedTicketForQr(decoded);
    if (saved && ticketInp && !ticketInp.value.trim()) {
      ticketInp.value = saved.ticket_code;
    }
    await submitMobileAttendanceScan();
  } catch (err) {
    playFeedbackTone("error", state.soundEnabled);
    const alertEl = document.getElementById("scan-alert");
    alertEl.className = "alert alert-error";
    alertEl.textContent = err.message || "Gagal membaca gambar QR.";
    alertEl.hidden = false;
  }
});

async function submitMobileAttendanceScan() {
  if (state.isSubmittingScan) return;
  state.isSubmittingScan = true;
  const alertEl = document.getElementById("scan-alert");
  alertEl.hidden = true;
  alertEl.className = "alert";

  const qrToken = document.getElementById("scan_session_code").value.trim();
  const ticketInp = document.getElementById("scan_ticket_code");
  let ticketCode = ticketInp.value.trim();

  // Auto-isi kode tiket tersimpan untuk seminar sesuai QR jika user sudah pernah daftar di perangkat ini
  const savedForQr = findSavedTicketForQr(qrToken);
  if (!ticketCode && savedForQr) {
    ticketCode = savedForQr.ticket_code;
    ticketInp.value = ticketCode;
  }

  const selfieConsentChecked = Boolean(document.getElementById("selfie_pdp_consent")?.checked);
  if (state.selfieDataUrl && !selfieConsentChecked) {
    const errSelfie = document.getElementById("err-selfie_consent");
    if (errSelfie) errSelfie.textContent = "Centang persetujuan foto wajah (UU PDP) sebelum mengirim presensi.";
    alertEl.className = "alert alert-error";
    alertEl.textContent = "Centang kotak persetujuan pengambilan foto wajah (UU PDP No. 27/2022) sebelum mengirim selfie.";
    alertEl.hidden = false;
    state.isSubmittingScan = false;
    return;
  }

  const t0 = performance.now();

  try {
    const res = await fetch("/api/attendance/scan", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ticket_code: ticketCode,
        qr_token: qrToken,
        latitude: state.gps.lat,
        longitude: state.gps.lng,
        device_id: getOrCreateDeviceId(),
        selfie_image: state.selfieDataUrl || undefined,
        selfie_consent: state.selfieDataUrl ? selfieConsentChecked : undefined,
      }),
    });
    const payload = await res.json();
    const elapsedMs = Math.max(1, Math.round(performance.now() - t0));

    if (!res.ok) {
      if (res.status === 400 && payload.code === "SELFIE_REQUIRED") {
        playFeedbackTone("duplicate", state.soundEnabled);
        flashMobileFrame("flash-duplicate");
        const well = document.getElementById("selfie-checkin-well");
        if (well) {
          well.classList.add("is-highlight");
          well.scrollIntoView({ behavior: "smooth", block: "center" });
        }
        syncSelfiePolicyBadge({ require_selfie: 1 });
        alertEl.classList.add("alert-warning");
        alertEl.textContent = payload.error;
        alertEl.hidden = false;
        return;
      }
      if (res.status === 428 && payload.code === "IDENTITY_REQUIRED" && payload.seminar) {
        playFeedbackTone("duplicate", state.soundEnabled);
        flashMobileFrame("flash-duplicate");
        alertEl.classList.add("alert-warning");
        alertEl.innerHTML = `
          <div>${escapeHtml(payload.error)}</div>
          <button type="button" class="btn btn-primary btn-compact" id="btn-inline-fill-identity" style="margin-top:10px; width:100%;">
            Isi Form Identitas Seminar Ini Sekarang
          </button>
        `;
        alertEl.hidden = false;
        document.getElementById("btn-inline-fill-identity")?.addEventListener("click", () => {
          openRegistrationForm(payload.seminar);
        });
        showIdentityRequiredModal(payload.seminar, payload.error);
        return;
      }

      if (res.status === 409 && payload.code === "DUPLICATE_CHECKIN") {
        playFeedbackTone("duplicate", state.soundEnabled);
        flashMobileFrame("flash-duplicate");
        alertEl.classList.add("alert-warning");
        alertEl.textContent = `${payload.error} (${elapsedMs} ms)`;
      } else {
        playFeedbackTone("error", state.soundEnabled);
        flashMobileFrame("flash-error");
        alertEl.classList.add("alert-error");
        alertEl.textContent = payload.error || "Scan QR gagal.";
      }
      alertEl.hidden = false;
      return;
    }

    playFeedbackTone("success", state.soundEnabled);
    flashMobileFrame("flash-success");
    clearSelfieCapture();
    alertEl.classList.add("alert-success");
    alertEl.textContent = `${payload.message} (${elapsedMs} ms · Status: ${payload.registration.ticket_status}).`;
    alertEl.hidden = false;
    showScanSuccessModal(payload.registration, payload.distance_m, elapsedMs);
    await fetchSeminars();
  } catch {
    playFeedbackTone("error", state.soundEnabled);
    flashMobileFrame("flash-error");
    alertEl.classList.add("alert-error");
    alertEl.textContent = "Gagal menghubungi server presensi. Periksa koneksi Anda.";
    alertEl.hidden = false;
  } finally {
    state.isSubmittingScan = false;
  }
}

document.getElementById("scan-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  await submitMobileAttendanceScan();
});

function showScanSuccessModal(reg, distanceM, elapsedMs) {
  mobileCamera.stop();
  syncMobileCamButton();
  const modal = document.getElementById("scan-success-modal");
  const body = document.getElementById("scan-modal-body");
  const distText = distanceM !== undefined && distanceM !== null ? `${distanceM}m (Dalam Area)` : "Terverifikasi";
  const speedText = elapsedMs ? `${elapsedMs} ms` : "< 2 detik";
  const certUnlocked = reg.certificate_unlocked !== undefined ? Boolean(reg.certificate_unlocked) : true;
  const certWellHtml = certUnlocked
    ? `
    <div class="cert-well">
      <h3>E-Sertifikat Instan Terkirim</h3>
      <p>E-Sertifikat PDF otomatis dipicu ke WhatsApp <strong class="mono">${escapeHtml(reg.whatsapp)}</strong> dan dapat langsung Anda unduh di bawah ini.</p>
      <div style="display:flex;gap:8px;margin-top:10px;flex-wrap:wrap;">
        <a href="/api/certificates/${encodeURIComponent(reg.ticket_code)}" target="_blank" rel="noopener" class="btn btn-stock">Lihat E-Sertifikat</a>
        <a href="/api/certificates/${encodeURIComponent(reg.ticket_code)}?format=pdf" download class="btn btn-primary">Unduh PDF (.pdf)</a>
      </div>
    </div>`
    : reg.certificate_lock_reason === "QUESTIONNAIRE_REQUIRED"
      ? `
    <div class="cert-gate-banner" role="status">
      <div class="cert-gate-banner-title">Seminar Selesai · Isi Kuesioner Akhir</div>
      <p>Buka menu <strong>Tiket Saya</strong> untuk mengisi Kuesioner Akhir Seminar dan langsung membuka E-Sertifikat PDF Anda.</p>
    </div>`
      : `
    <div class="cert-gate-banner" role="status">
      <div class="cert-gate-banner-title">E-Sertifikat Menunggu Seminar Selesai</div>
      <p>Kehadiran sah tercatat. E-Sertifikat otomatis terbuka setelah panitia menutup seminar.</p>
    </div>`;

  body.innerHTML = `
    <div class="confirm-head">
      <div>
        <h2 id="modal-scan-title" class="section-title">Presensi Tercatat</h2>
        <p class="section-desc" style="margin-bottom:0;">QR dinamis dan lokasi GPS terverifikasi (${escapeHtml(speedText)}).</p>
      </div>
      <span class="coral-stamp">HADIR</span>
    </div>
    <div class="ticket-well">
      <dl class="ticket-dl">
        <dt>Seminar</dt><dd>${escapeHtml(reg.seminar_title)}</dd>
        <dt>Peserta</dt><dd>${escapeHtml(reg.full_name)}</dd>
        <dt>Kode tiket</dt><dd class="mono">${escapeHtml(reg.ticket_code)}</dd>
        <dt>Lokasi GPS</dt><dd><span class="status-tag is-open">${escapeHtml(distText)}</span></dd>
        ${reg.has_selfie ? `<dt>Foto selfie</dt><dd><span class="status-tag is-open">Tersimpan di Data Peserta ✓</span></dd>` : ""}
        <dt>Status</dt><dd><span class="status-tag is-paid">${escapeHtml(reg.ticket_status)}</span></dd>
      </dl>
    </div>
    ${certWellHtml}
    <div class="decision-actions">
      ${
        !certUnlocked
          ? `<button type="button" class="btn btn-stock btn-block" id="btn-scan-modal-tickets">Buka Tiket Saya</button>`
          : ""
      }
      <button type="button" class="btn btn-primary btn-block" id="btn-close-scan-modal">
        Selesai &amp; Kembali
      </button>
    </div>
  `;
  openAnimatedModal(modal, { focusSelector: "#btn-close-scan-modal" });
  document.getElementById("btn-scan-modal-tickets")?.addEventListener("click", async () => {
    closeAnimatedModal(modal);
    await loadTickets(reg.ticket_code);
    showView("notifikasi");
  });
  document.getElementById("btn-close-scan-modal").addEventListener("click", () => {
    closeAnimatedModal(modal);
    showView("beranda", "back");
  });
}

document.getElementById("scan-success-modal").addEventListener("click", (e) => {
  if (e.target.id === "scan-success-modal") {
    closeAnimatedModal(e.currentTarget);
  }
});

function showIdentityRequiredModal(seminar, message) {
  mobileCamera.stop();
  syncMobileCamButton();
  const modal = document.getElementById("identity-required-modal");
  const body = document.getElementById("identity-modal-body");
  body.innerHTML = `
    <div class="confirm-head">
      <div>
        <h2 id="modal-idreq-title" class="section-title">Form Identitas Belum Diisi</h2>
        <p class="section-desc" style="margin-bottom:0;">${escapeHtml(message)}</p>
      </div>
      <span class="status-tag is-closed">Perlu Daftar</span>
    </div>
    <div class="ticket-well">
      <dl class="ticket-dl">
        <dt>Acara</dt><dd>${escapeHtml(seminar.title)}</dd>
        <dt>Kode sesi</dt><dd class="mono">${escapeHtml(seminar.code)}</dd>
        <dt>Jadwal</dt><dd>${escapeHtml(seminar.event_date)}</dd>
        <dt>Lokasi</dt><dd>${escapeHtml(seminar.location)}</dd>
      </dl>
    </div>
    <div class="decision-actions">
      <button type="button" class="btn btn-primary btn-block" id="btn-modal-go-identity">
        Isi Form Identitas
      </button>
      <button type="button" class="btn btn-stock btn-block" id="btn-modal-enter-ticket">
        Masukkan Kode Tiket
      </button>
    </div>
  `;
  openAnimatedModal(modal, { focusSelector: "#btn-modal-go-identity" });

  document.getElementById("btn-modal-go-identity").addEventListener("click", () => {
    closeAnimatedModal(modal);
    openRegistrationForm(seminar);
  });
  document.getElementById("btn-modal-enter-ticket").addEventListener("click", () => {
    closeAnimatedModal(modal);
    const inp = document.getElementById("scan_ticket_code");
    inp?.focus();
  });
}

document.getElementById("identity-required-modal")?.addEventListener("click", (e) => {
  if (e.target.id === "identity-required-modal") {
    closeAnimatedModal(e.currentTarget);
  }
});

// --- US-07: OTP VERIFICATION (MODE TERBUKA & MODE UNDANGAN) + MAGIC LINK CLAIM + SELFIE CHECK-IN ---
document.getElementById("btn-open-req-otp")?.addEventListener("click", async () => {
  if (!state.selectedSeminar) return;
  const email = document.getElementById("email")?.value.trim() || "";
  const whatsapp = document.getElementById("whatsapp")?.value.trim() || "";
  const fullName = document.getElementById("full_name")?.value.trim() || "";
  const channel = document.getElementById("open-otp-channel")?.value || "EMAIL";
  const statusEl = document.getElementById("open-otp-status");
  const btn = document.getElementById("btn-open-req-otp");

  btn.disabled = true;
  btn.textContent = "Mengirim…";
  try {
    const res = await fetch("/api/otp/request", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        seminar_id: state.selectedSeminar.id,
        purpose: "REGISTER_OPEN",
        channel,
        email,
        whatsapp,
        full_name: fullName,
      }),
    });
    const data = await res.json();
    if (statusEl) {
      statusEl.hidden = false;
      statusEl.className = `alert ${res.ok ? "alert-success" : "alert-error"}`;
      statusEl.textContent = data.message || data.error || "Permintaan OTP diproses.";
    }
  } catch {
    if (statusEl) {
      statusEl.hidden = false;
      statusEl.className = "alert alert-error";
      statusEl.textContent = "Gagal mengirim permintaan OTP.";
    }
  } finally {
    btn.disabled = false;
    btn.textContent = "Kirim Kode OTP";
  }
});

document.getElementById("btn-open-verify-otp")?.addEventListener("click", async () => {
  if (!state.selectedSeminar) return;
  const email = document.getElementById("email")?.value.trim() || "";
  const whatsapp = document.getElementById("whatsapp")?.value.trim() || "";
  const otpCode = document.getElementById("reg_otp_code")?.value.trim() || "";
  const statusEl = document.getElementById("open-otp-status");
  const badge = document.getElementById("open-otp-badge");
  const btn = document.getElementById("btn-open-verify-otp");

  btn.disabled = true;
  btn.textContent = "Memeriksa…";
  try {
    const res = await fetch("/api/otp/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        seminar_id: state.selectedSeminar.id,
        purpose: "REGISTER_OPEN",
        email,
        whatsapp,
        otp_code: otpCode,
      }),
    });
    const data = await res.json();
    if (!res.ok) {
      if (statusEl) {
        statusEl.hidden = false;
        statusEl.className = "alert alert-error";
        statusEl.textContent = data.error || "Kode OTP tidak valid.";
      }
      return;
    }
    state.otpVerificationToken = data.verification_token;
    state.otpVerifiedContact = email;
    if (badge) {
      badge.textContent = "OTP Terverifikasi ✓";
      badge.className = "status-tag is-open";
    }
    if (statusEl) {
      statusEl.hidden = false;
      statusEl.className = "alert alert-success";
      statusEl.textContent = data.message;
    }
    playFeedbackTone("success", state.soundEnabled);
  } catch {
    if (statusEl) {
      statusEl.hidden = false;
      statusEl.className = "alert alert-error";
      statusEl.textContent = "Gagal memverifikasi OTP.";
    }
  } finally {
    btn.disabled = false;
    btn.textContent = "Verifikasi OTP";
  }
});

// Reset OTP verification if user changes email after verifying
document.getElementById("email")?.addEventListener("input", () => {
  if (state.otpVerificationToken && document.getElementById("email").value.trim() !== state.otpVerifiedContact) {
    resetOpenOtpState();
  }
});

// Mode Tertutup (Undangan): Request OTP & Verify OTP
document.getElementById("btn-invite-req-otp")?.addEventListener("click", async () => {
  if (!state.selectedSeminar) return;
  const contact = document.getElementById("invite_contact")?.value.trim() || "";
  const alertEl = document.getElementById("invite-claim-alert");
  const isEmail = contact.includes("@");
  const btn = document.getElementById("btn-invite-req-otp");

  btn.disabled = true;
  btn.textContent = "Mengirim…";
  try {
    const res = await fetch("/api/otp/request", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        seminar_id: state.selectedSeminar.id,
        purpose: "INVITE_ACCESS",
        channel: isEmail ? "EMAIL" : "WHATSAPP",
        email: isEmail ? contact : "",
        whatsapp: isEmail ? "" : contact,
      }),
    });
    const data = await res.json();
    if (alertEl) {
      alertEl.hidden = false;
      alertEl.className = `alert ${res.ok ? "alert-success" : "alert-error"}`;
      alertEl.textContent = data.message || data.error || "Permintaan OTP diproses.";
    }
  } catch {
    if (alertEl) {
      alertEl.hidden = false;
      alertEl.className = "alert alert-error";
      alertEl.textContent = "Gagal mengirim OTP undangan.";
    }
  } finally {
    btn.disabled = false;
    btn.textContent = "Kirim OTP";
  }
});

document.getElementById("btn-invite-verify-otp")?.addEventListener("click", async () => {
  if (!state.selectedSeminar) return;
  const contact = document.getElementById("invite_contact")?.value.trim() || "";
  const otpCode = document.getElementById("invite_otp_code")?.value.trim() || "";
  const alertEl = document.getElementById("invite-claim-alert");
  const isEmail = contact.includes("@");
  const btn = document.getElementById("btn-invite-verify-otp");

  btn.disabled = true;
  btn.textContent = "Membuka…";
  try {
    const res = await fetch("/api/otp/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        seminar_id: state.selectedSeminar.id,
        purpose: "INVITE_ACCESS",
        email: isEmail ? contact : "",
        whatsapp: isEmail ? "" : contact,
        otp_code: otpCode,
      }),
    });
    const data = await res.json();
    if (!res.ok) {
      if (alertEl) {
        alertEl.hidden = false;
        alertEl.className = "alert alert-error";
        alertEl.textContent = data.error || "Kode OTP undangan tidak valid.";
      }
      return;
    }
    playFeedbackTone("success", state.soundEnabled);
    renderConfirmation(data.registration);
  } catch {
    if (alertEl) {
      alertEl.hidden = false;
      alertEl.className = "alert alert-error";
      alertEl.textContent = "Gagal memverifikasi OTP undangan.";
    }
  } finally {
    btn.disabled = false;
    btn.textContent = "Buka Tiket";
  }
});

async function claimInviteMagicToken(tokenStr) {
  const tok = String(tokenStr || "").trim().toUpperCase();
  const alertEl = document.getElementById("invite-claim-alert");
  if (!tok) return;
  const res = await fetch("/api/invitations/claim", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ invite_token: tok }),
  });
  const data = await res.json();
  if (!res.ok) {
    if (alertEl) {
      alertEl.hidden = false;
      alertEl.className = "alert alert-error";
      alertEl.textContent = data.error || "Tautan undangan tidak valid.";
    }
    return false;
  }
  playFeedbackTone("success", state.soundEnabled);
  renderConfirmation(data.registration);
  return true;
}

document.getElementById("btn-invite-claim-token")?.addEventListener("click", async () => {
  const tok = document.getElementById("invite_magic_token")?.value.trim() || "";
  await claimInviteMagicToken(tok);
});

// --- US-07 AC5: SELFIE CHECK-IN CAMERA & UPLOAD COMPRESSOR ---
function syncSelfiePolicyBadge(seminar) {
  const badge = document.getElementById("selfie-policy-badge");
  const well = document.getElementById("selfie-checkin-well");
  if (!badge) return;
  if (seminar?.require_selfie) {
    badge.textContent = "Wajib Selfie";
    badge.className = "status-tag is-closed";
  } else {
    badge.textContent = "Opsional";
    badge.className = "status-tag";
    if (well) well.classList.remove("is-highlight");
  }
}

function stopSelfieCamera() {
  if (state.selfieStream) {
    state.selfieStream.getTracks().forEach((t) => t.stop());
    state.selfieStream = null;
  }
  const wrap = document.getElementById("selfie-live-wrap");
  if (wrap) wrap.hidden = true;
}

function setSelfieCapture(dataUrl) {
  state.selfieDataUrl = dataUrl;
  const prevWrap = document.getElementById("selfie-preview-wrap");
  const thumb = document.getElementById("selfie-preview-thumb");
  const clearBtn = document.getElementById("btn-selfie-clear");
  const well = document.getElementById("selfie-checkin-well");
  if (thumb) thumb.src = dataUrl;
  if (prevWrap) prevWrap.hidden = false;
  if (clearBtn) clearBtn.hidden = false;
  if (well) well.classList.remove("is-highlight");
}

function clearSelfieCapture() {
  state.selfieDataUrl = "";
  stopSelfieCamera();
  const prevWrap = document.getElementById("selfie-preview-wrap");
  const thumb = document.getElementById("selfie-preview-thumb");
  const clearBtn = document.getElementById("btn-selfie-clear");
  if (thumb) thumb.src = "";
  if (prevWrap) prevWrap.hidden = true;
  if (clearBtn) clearBtn.hidden = true;
}

function compressImageToSelfieDataUrl(sourceEl, srcW, srcH) {
  const maxW = 320;
  const ratio = Math.min(1, maxW / Math.max(1, srcW));
  const w = Math.max(80, Math.round(srcW * ratio));
  const h = Math.max(80, Math.round(srcH * ratio));
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  ctx.drawImage(sourceEl, 0, 0, w, h);
  return canvas.toDataURL("image/jpeg", 0.78);
}

function ensureSelfiePdpConsent() {
  const cb = document.getElementById("selfie_pdp_consent");
  const errEl = document.getElementById("err-selfie_consent");
  if (errEl) errEl.textContent = "";
  if (cb && !cb.checked) {
    if (errEl) errEl.textContent = "Setujui persetujuan foto wajah (UU PDP) di atas terlebih dahulu.";
    cb.focus();
    return false;
  }
  return true;
}

document.getElementById("btn-selfie-cam")?.addEventListener("click", async () => {
  if (!ensureSelfiePdpConsent()) return;
  if (!navigator.mediaDevices?.getUserMedia) {
    document.getElementById("selfie-file-input")?.click();
    return;
  }
  try {
    mobileCamera.stop();
    syncMobileCamButton();
    const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "user" }, audio: false });
    state.selfieStream = stream;
    const vid = document.getElementById("selfie-live-video");
    if (vid) {
      vid.srcObject = stream;
      await vid.play();
    }
    const wrap = document.getElementById("selfie-live-wrap");
    if (wrap) wrap.hidden = false;
  } catch {
    document.getElementById("selfie-file-input")?.click();
  }
});

document.getElementById("btn-selfie-snap")?.addEventListener("click", () => {
  const vid = document.getElementById("selfie-live-video");
  if (!vid || !vid.videoWidth) return;
  const dataUrl = compressImageToSelfieDataUrl(vid, vid.videoWidth, vid.videoHeight);
  stopSelfieCamera();
  setSelfieCapture(dataUrl);
  playFeedbackTone("success", state.soundEnabled);
});

document.getElementById("btn-selfie-cancel")?.addEventListener("click", stopSelfieCamera);
document.getElementById("btn-selfie-clear")?.addEventListener("click", clearSelfieCapture);
document.getElementById("btn-selfie-upload")?.addEventListener("click", () => {
  if (!ensureSelfiePdpConsent()) return;
  document.getElementById("selfie-file-input")?.click();
});

document.getElementById("selfie-file-input")?.addEventListener("change", async (e) => {
  const file = e.target.files?.[0];
  e.target.value = "";
  if (!file) return;
  try {
    const raw = await fileToBase64(file);
    const img = new Image();
    img.onload = () => {
      const compressed = compressImageToSelfieDataUrl(img, img.naturalWidth || 320, img.naturalHeight || 240);
      setSelfieCapture(compressed);
      playFeedbackTone("success", state.soundEnabled);
    };
    img.onerror = () => setSelfieCapture(raw);
    img.src = raw;
  } catch {
    // ignore
  }
});

async function handleIncomingMagicLink() {
  const params = new URLSearchParams(window.location.search);
  const claimToken = params.get("claim");
  if (!claimToken) return;
  window.history.replaceState({}, document.title, window.location.pathname);
  const ok = await claimInviteMagicToken(claimToken);
  if (!ok) {
    const alertEl = document.getElementById("invite-claim-alert");
    const invitePanel = document.getElementById("invite-claim-panel");
    const regForm = document.getElementById("registration-form");
    if (invitePanel && regForm) {
      invitePanel.hidden = false;
      regForm.hidden = true;
    }
    const tokInp = document.getElementById("invite_magic_token");
    if (tokInp) tokInp.value = claimToken;
    showView("form");
    if (alertEl) alertEl.hidden = false;
  }
}

fetchSeminars()
  .then(() => {
    if (portalScope.mode === "event" && state.seminars.length === 1 && !new URLSearchParams(window.location.search).get("claim")) {
      openDetail(state.seminars[0].id);
    }
    return handleIncomingMagicLink();
  })
  .catch(console.error);
