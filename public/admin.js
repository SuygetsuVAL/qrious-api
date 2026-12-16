
import { createQrCameraController, decodeQrFromImageFile, playFeedbackTone } from "./qr_scanner.js";
import {
  animateCountUp,
  closeAnimatedModal,
  createGrooveIndicator,
  flashCopyButton,
  openAnimatedModal,
  prefersReducedMotion,
  pulseQrSwap,
  staggerChildren,
  triggerViewTransition,
} from "./motion.js?v=final2";

const adminState = {
  admin: null,
  organization: null,
  planConfig: null,
  usage: null,
  pendingLogoData: undefined,
  pendingSigData: undefined,
  clearLogoFlag: false,
  clearSigFlag: false,
  seminars: [],
  kpi: null,
  selectedSeminarId: null,
  deleteTargetId: null,
  finishTargetId: null,
  lastLpjDraft: "",
  liveQr: null,
  liveQrFetchedAt: 0,
  tickTimer: null,
  realtimeTimer: null,
  sseSource: null,
  livePaused: false,
  soundEnabled: true,
  scanFeed: [],
  waStatus: null,
  partFilter: {
    q: "",
    status: "ALL",
  },
  inqFilter: {
    q: "",
    status: "ALL",
  },
  inquiriesSummary: null,
  currentView: "dashboard",
  hasAnimatedInitialList: false,
};

const adminNavSlider = createGrooveIndicator(document.querySelector("#admin-app-shell .admin-nav"), ".nav-tab.active");
const statusFilterSlider = createGrooveIndicator(document.querySelector(".status-filter-group"), ".filter-pill.active");
const inqFilterSlider = createGrooveIndicator(document.getElementById("inq-filter-group"), ".filter-pill.active");
const ADMIN_TAB_ORDER = { dashboard: 0, scanner: 1, participants: 2, inquiries: 3, settings: 4, billing: 5, form: 6 };

const loginView = document.getElementById("admin-login-view");
const appShell = document.getElementById("admin-app-shell");
const views = {
  dashboard: document.getElementById("view-dashboard"),
  scanner: document.getElementById("view-scanner"),
  form: document.getElementById("view-form"),
  participants: document.getElementById("view-participants"),
  inquiries: document.getElementById("view-inquiries"),
  settings: document.getElementById("view-settings"),
  billing: document.getElementById("view-billing"),
};

function escapeHtml(str) {
  return String(str ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

const toastElGlobal = document.getElementById("admin-toast");
let toastHoverPaused = false;
if (toastElGlobal) {
  toastElGlobal.addEventListener("mouseenter", () => {
    toastHoverPaused = true;
    clearTimeout(showToast._timer);
  });
  toastElGlobal.addEventListener("mouseleave", () => {
    toastHoverPaused = false;
    if (!toastElGlobal.hidden) {
      showToast._timer = setTimeout(hideToastAnimated, 1800);
    }
  });
}

function hideToastAnimated() {
  const el = document.getElementById("admin-toast");
  if (!el || el.hidden || toastHoverPaused) return;
  el.classList.add("keep-motion");
  el.classList.remove("is-opening");
  el.classList.add("is-closing");
  clearTimeout(showToast._exitTimer);
  showToast._exitTimer = setTimeout(() => {
    el.hidden = true;
    el.classList.remove("is-closing");
  }, prefersReducedMotion() ? 125 : 155);
}

function showToast(msg) {
  const el = document.getElementById("admin-toast");
  if (!el) return;
  clearTimeout(showToast._timer);
  clearTimeout(showToast._exitTimer);
  el.textContent = msg;
  el.classList.add("keep-motion");
  el.classList.remove("is-closing");
  el.hidden = false;
  el.classList.remove("is-opening");
  void el.offsetWidth;
  el.classList.add("is-opening");
  showToast._timer = setTimeout(hideToastAnimated, 3600);
}

function clearSensitiveAdminDom() {
  adminState.seminars = [];
  adminState.kpi = null;
  adminState.liveQr = null;
  adminState.lastLpjDraft = "";
  adminState.scanFeed = [];
  adminState.waStatus = null;
  adminState.hasAnimatedInitialList = false;
  ["kpi-grid", "dashboard-progress-wrap", "part-kpi-grid", "part-progress-wrap", "admin-seminar-list", "participants-tbody", "audit-tbody", "expenses-tbody", "wa-log-list", "otp-log-list", "invite-link-list"].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.innerHTML = "";
  });
  const lpjEl = document.getElementById("lpj-content");
  if (lpjEl) lpjEl.textContent = "";
}

async function apiFetch(url, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (options.body && !headers["Content-Type"]) {
    headers["Content-Type"] = "application/json";
  }
  const res = await fetch(url, { ...options, headers, credentials: "same-origin" });
  if (res.status === 401 && url !== "/api/admin/login") {
    stopLiveQrLoop();
    clearSensitiveAdminDom();
    showLogin();
    throw new Error("UNAUTHORIZED");
  }
  return res;
}

function showLogin() {
  loginView.hidden = false;
  appShell.hidden = true;
}

function showApp() {
  loginView.hidden = true;
  appShell.hidden = false;
  requestAnimationFrame(() => adminNavSlider.sync(true));
}

let navLoadSeq = 0;
let navLoadingTimer = null;

async function switchAdminTabInstant(viewName, loaderFn, afterSwitchFn = null) {
  const seq = ++navLoadSeq;
  clearTimeout(navLoadingTimer);
  Object.values(views).forEach((el) => {
    if (el) {
      el.classList.remove("is-view-loading");
      el.removeAttribute("aria-busy");
    }
  });

  showAdminView(viewName);
  if (typeof afterSwitchFn === "function") afterSwitchFn();
  if (!loaderFn) return;

  const targetEl = views[viewName];
  navLoadingTimer = setTimeout(() => {
    if (seq === navLoadSeq && targetEl && !targetEl.hidden) {
      targetEl.classList.add("is-view-loading");
      targetEl.setAttribute("aria-busy", "true");
    }
  }, 80);

  try {
    await loaderFn();
  } finally {
    if (seq === navLoadSeq) {
      clearTimeout(navLoadingTimer);
      if (targetEl) {
        targetEl.classList.remove("is-view-loading");
        targetEl.removeAttribute("aria-busy");
      }
    }
  }
}
function showAdminView(name, explicitDirection = "") {
  const prevView = adminState.currentView;
  if (name !== "scanner") {
    panitiaCamera.stop();
    syncPanitiaCamButton();
  }

  let dir = explicitDirection;
  if (!dir) {
    if (prevView in ADMIN_TAB_ORDER && name in ADMIN_TAB_ORDER && prevView !== name) {
      dir = ADMIN_TAB_ORDER[name] > ADMIN_TAB_ORDER[prevView] ? "forward" : "back";
    } else {
      dir = "up";
    }
  }

  for (const [k, el] of Object.entries(views)) {
    const active = k === name;
    el.hidden = !active;
    el.classList.toggle("active", active);
  }
  adminState.currentView = name;

  document.querySelectorAll("[data-admin-view]").forEach((btn) => {
    const isActive = btn.dataset.adminView === name;
    btn.classList.toggle("active", isActive);
    if (isActive) {
      btn.scrollIntoView?.({ inline: "nearest", block: "nearest" });
    }
  });

  adminNavSlider.sync();
  if (name === "participants") {
    requestAnimationFrame(() => statusFilterSlider.sync(true));
  } else if (name === "inquiries") {
    requestAnimationFrame(() => inqFilterSlider.sync(true));
  }
  triggerViewTransition(views[name], dir);
}

function getSelectedSeminar() {
  return adminState.seminars.find((s) => s.id === adminState.selectedSeminarId) || adminState.seminars[0] || null;
}

function stopLiveQrLoop() {
  if (adminState.tickTimer) {
    clearInterval(adminState.tickTimer);
    adminState.tickTimer = null;
  }
  if (adminState.realtimeTimer) {
    clearInterval(adminState.realtimeTimer);
    adminState.realtimeTimer = null;
  }
  if (adminState.sseSource) {
    try {
      adminState.sseSource.close();
    } catch {
      // ignore
    }
    adminState.sseSource = null;
  }
}

function connectAdminSse() {
  if (adminState.sseSource || typeof window.EventSource !== "function" || appShell.hidden) return;
  try {
    const es = new EventSource("/api/admin/events", { withCredentials: true });
    adminState.sseSource = es;

    es.addEventListener("connected", () => {
      const syncPill = document.getElementById("realtime-sync-pill");
      if (syncPill && !adminState.livePaused) {
        syncPill.textContent = `Live SSE (${new Date().toLocaleTimeString("id-ID")})`;
      }
    });

    es.addEventListener("attendance_update", (ev) => {
      let info = null;
      try {
        info = JSON.parse(ev.data || "{}");
      } catch {
        info = null;
      }
      refreshDashboardMetricsOnly().catch(() => {});
      loadWhatsAppReadiness().catch(() => {});
      if (!views.participants.hidden && adminState.selectedSeminarId) {
        if (!info?.seminar_id || Number(info.seminar_id) === Number(adminState.selectedSeminarId)) {
          loadParticipantsData(adminState.selectedSeminarId, { keepView: true }).catch(() => {});
        }
      }
      if (info?.full_name) {
        const label = info.kind === "registration" ? "Pendaftar baru" : "Check-in real-time";
        showToast(`${label}: ${info.full_name} (${info.ticket_status})`);
      }
    });

    es.addEventListener("whatsapp_update", () => {
      loadWhatsAppReadiness().catch(() => {});
      if (!views.participants.hidden && adminState.selectedSeminarId) {
        loadParticipantsData(adminState.selectedSeminarId, { keepView: true }).catch(() => {});
      }
    });

    es.addEventListener("otp_update", () => {
      loadOtpLogs().catch(() => {});
      if (!views.participants.hidden && adminState.selectedSeminarId) {
        loadParticipantsData(adminState.selectedSeminarId, { keepView: true }).catch(() => {});
      }
    });

    es.addEventListener("inquiry_update", () => {
      refreshDashboardMetricsOnly().catch(() => {});
      if (views.inquiries && !views.inquiries.hidden) {
        loadInquiriesView().catch(() => {});
      }
    });

    es.onerror = () => {
      // EventSource akan mencoba reconnect otomatis; fallback polling 5 detik tetap aktif
    };
  } catch {
    // ignore SSE unsupported
  }
}

async function fetchLiveQrForSelected() {
  const s = getSelectedSeminar();
  if (!s || appShell.hidden) return;
  try {
    const res = await apiFetch(`/api/admin/seminars/${s.id}/live-qr`);
    if (!res.ok) return;
    const data = await res.json();
    const changed = !adminState.liveQr || adminState.liveQr.dynamic_token !== data.dynamic_token;
    adminState.liveQr = data;
    adminState.liveQrFetchedAt = Date.now();
    if (changed) {
      updateProjectorDom();
    }
    updateCountdownBars();
  } catch {
    // ignore transient poll error
  }
}

function startLiveQrLoop() {
  stopLiveQrLoop();
  fetchLiveQrForSelected();
  adminState.tickTimer = setInterval(() => {
    if (appShell.hidden || adminState.livePaused) return;
    if (!adminState.liveQr) {
      fetchLiveQrForSelected();
      return;
    }
    const elapsed = Date.now() - adminState.liveQrFetchedAt;
    const remaining = Math.max(0, adminState.liveQr.expires_in_ms - elapsed);
    updateCountdownBars(remaining);
    if (remaining <= 120) {
      fetchLiveQrForSelected();
    }
  }, 200);

  // Real-time Dashboard & Peserta Auto-Sync (US-04): SSE Push + fallback polling 5 detik
  connectAdminSse();
  adminState.realtimeTimer = setInterval(() => {
    if (appShell.hidden || adminState.livePaused) return;
    if (!views.dashboard.hidden) {
      refreshDashboardMetricsOnly().catch(() => {});
    } else if (!views.participants.hidden && adminState.selectedSeminarId) {
      loadParticipantsData(adminState.selectedSeminarId, { keepView: true }).catch(() => {});
    }
  }, 5000);
}

async function refreshDashboardMetricsOnly() {
  const res = await apiFetch("/api/admin/overview");
  if (!res.ok) return;
  const data = await res.json();
  adminState.seminars = data.seminars || [];
  adminState.kpi = data.kpi;
  adminState.inquiriesSummary = data.inquiries_summary || null;
  adminState.analytics = data.analytics || null;
  syncInquiriesBadgeUi();
  renderKpis();
  renderDashboardAnalytics();
  renderSeminarList();
  const syncPill = document.getElementById("realtime-sync-pill");
  if (syncPill && !adminState.livePaused) {
    syncPill.textContent = `Real-Time (${new Date().toLocaleTimeString("id-ID")})`;
  }
}

function updateCountdownBars(overrideRemaining) {
  if (!adminState.liveQr) return;
  const totalMs = (Number(adminState.liveQr.rotation_seconds) || 10) * 1000;
  const elapsed = Date.now() - adminState.liveQrFetchedAt;
  const remaining = overrideRemaining !== undefined ? overrideRemaining : Math.max(0, adminState.liveQr.expires_in_ms - elapsed);
  const secs = Math.max(1, Math.ceil(remaining / 1000));
  const ratio = Math.max(0, Math.min(1, remaining / totalMs));

  const panelBadge = document.getElementById("panel-countdown-badge");
  const panelBar = document.getElementById("panel-timer-bar");
  if (panelBadge) panelBadge.textContent = `${secs} detik`;
  if (panelBar) panelBar.style.transform = `scaleX(${ratio.toFixed(4)})`;

  const fsLabel = document.getElementById("fs-countdown-label");
  const fsBar = document.getElementById("fs-timer-bar");
  if (fsLabel) fsLabel.textContent = `QR berubah otomatis dalam ${secs} detik (QR lama langsung invalid)`;
  if (fsBar) fsBar.style.transform = `scaleX(${ratio.toFixed(4)})`;
}

function updateProjectorDom() {
  const s = getSelectedSeminar();
  const q = adminState.liveQr;
  if (!s || !q) return;

  const img = document.getElementById("panel-qr-img");
  const codeEl = document.getElementById("panel-qr-token");
  if (img) img.src = `${q.qr_svg_url}&t=${q.slot}`;
  if (codeEl) codeEl.textContent = q.dynamic_token;
  pulseQrSwap(img, codeEl);

  if (!document.getElementById("fullscreen-qr-modal").hidden) {
    document.getElementById("fs-qr-title").textContent = s.title;
    document.getElementById("fs-qr-meta").textContent = `${s.event_date} | ${s.location} · Radius Geofence ${s.radius_meters}m — Hadir: ${s.attended_count}/${s.registered_count}`;
    const fsImg = document.getElementById("fs-qr-img");
    const fsCode = document.getElementById("fs-qr-code");
    fsImg.src = `${q.qr_svg_url}&t=${q.slot}`;
    fsCode.textContent = q.dynamic_token;
    pulseQrSwap(fsImg, fsCode);
  }
}

async function loadOverview() {
  const res = await apiFetch("/api/admin/overview");
  const data = await res.json();
  adminState.admin = data.admin || adminState.admin;
  adminState.organization = data.organization || adminState.organization;
  adminState.planConfig = data.plan_config || adminState.planConfig;
  adminState.usage = data.usage || adminState.usage;
  adminState.seminars = data.seminars || [];
  adminState.kpi = data.kpi;
  adminState.inquiriesSummary = data.inquiries_summary || null;
  adminState.analytics = data.analytics || null;
  syncOrgRoleHeaderUi();
  syncInquiriesBadgeUi();

  if (!adminState.selectedSeminarId || !adminState.seminars.some((s) => s.id === adminState.selectedSeminarId)) {
    adminState.selectedSeminarId = adminState.seminars[0]?.id || null;
  }

  renderKpis();
  renderDashboardAnalytics();
  renderSeminarList();
  renderProjectorPanel();
  syncParticipantSelect();
  const syncPill = document.getElementById("realtime-sync-pill");
  if (syncPill && !adminState.livePaused) {
    syncPill.textContent = `Real-Time (${new Date().toLocaleTimeString("id-ID")})`;
  }
  await Promise.all([
    fetchLiveQrForSelected(),
    loadWhatsAppReadiness().catch(() => {}),
    loadOtpLogs().catch(() => {}),
  ]);
}

async function loadOtpLogs() {
  const res = await apiFetch("/api/admin/otp-logs");
  if (!res.ok) return;
  const data = await res.json();
  renderOtpLogs(data);
}

function renderOtpLogs(data) {
  const modeBadge = document.getElementById("otp-mode-badge");
  const subEl = document.getElementById("otp-panel-sub");
  const otpList = document.getElementById("otp-log-list");
  const invList = document.getElementById("invite-link-list");
  if (!otpList || !invList || !data) return;

  const isDemo = Boolean(data.demo_mode && data.otp_codes_visible);

  if (modeBadge) {
    if (isDemo) {
      modeBadge.textContent = data.smtp_configured ? `Demo + SMTP (${data.smtp_host})` : "Mode Simulasi Demo (DEMO_MODE=1)";
      modeBadge.className = "status-tag pill-terdaftar";
    } else {
      modeBadge.textContent = data.smtp_configured ? `Produksi · SMTP (${data.smtp_host})` : "Mode Produksi Aman";
      modeBadge.className = "status-tag is-open";
    }
  }
  if (subEl) {
    subEl.textContent = isDemo
      ? "DEMO_MODE aktif — kode OTP 6 digit & tautan sekali pakai ditampilkan untuk pengujian lokal."
      : "Mode produksi aman — kode OTP & tautan sekali pakai peserta dirahasiakan dari panitia. Aktifkan DEMO_MODE=1 hanya saat demo lokal.";
  }

  const otps = data.otp_logs || [];
  if (!otps.length) {
    otpList.innerHTML = `<li class="feed-empty">Belum ada permintaan kode OTP.</li>`;
  } else {
    otpList.innerHTML = otps
      .slice(0, 8)
      .map((o) => {
        const purposeLbl = o.purpose === "INVITE_ACCESS" ? "Undangan" : "Daftar Terbuka";
        const stateLbl = o.consumed_at ? "Terpakai" : o.verified_at ? "Terverifikasi" : "Menunggu";
        const stateCls = o.consumed_at || o.verified_at ? "pill-hadir" : "pill-terdaftar";
        const codeHtml =
          isDemo && o.otp_code
            ? `<span class="otp-code-pill mono">${escapeHtml(o.otp_code)}</span>`
            : `<span class="status-tag mono">${escapeHtml(o.otp_code_masked || "••••••")}</span>`;
        const copyHtml =
          isDemo && o.otp_code
            ? `<button type="button" class="btn btn-stock btn-compact" data-copy-text="${escapeHtml(o.otp_code)}" data-copy-label="Kode OTP ${escapeHtml(o.otp_code)}">Salin OTP</button>`
            : "";
        return `
          <li>
            <div>
              <div>
                <span class="status-tag">${purposeLbl}</span>
                ${codeHtml}
                <strong>${escapeHtml(o.recipient_email || o.recipient_wa)}</strong>
              </div>
              <div class="cell-sub">${escapeHtml(o.seminar_code)} · ${escapeHtml(o.delivery_status)} · ${escapeHtml(o.created_at || "")}</div>
            </div>
            <div class="wa-log-actions">
              <span class="status-tag ${stateCls}">${stateLbl}</span>
              ${copyHtml}
            </div>
          </li>
        `;
      })
      .join("");
  }

  const links = data.invite_links || [];
  if (!links.length) {
    invList.innerHTML = `<li class="feed-empty">Belum ada peserta undangan yang diimpor.</li>`;
  } else {
    invList.innerHTML = links
      .slice(0, 8)
      .map((l) => {
        const used = Boolean(l.invite_token_used_at);
        const copyHtml =
          isDemo && l.magic_link
            ? `<button type="button" class="btn btn-stock btn-compact" data-copy-text="${escapeHtml(l.magic_link)}" data-copy-label="Tautan undangan ${escapeHtml(l.full_name)}">Salin Link</button>`
            : `<span class="status-tag mono">${escapeHtml(l.invite_token_masked || "INV-••••••••")}</span>`;
        return `
          <li>
            <div>
              <div>
                <strong>${escapeHtml(l.full_name)}</strong>
                <span class="status-tag mono">${escapeHtml(l.ticket_code)}</span>
              </div>
              <div class="cell-sub">${escapeHtml(l.email)} · ${escapeHtml(l.seminar_code)}</div>
            </div>
            <div class="wa-log-actions">
              <span class="status-tag ${used ? "pill-hadir" : "pill-terdaftar"}">${used ? "Sudah Diklaim" : "Link Aktif 1x"}</span>
              ${copyHtml}
            </div>
          </li>
        `;
      })
      .join("");
  }
}

async function loadWhatsAppReadiness() {
  const res = await apiFetch("/api/admin/whatsapp/status");
  if (!res.ok) return;
  const data = await res.json();
  adminState.waStatus = data;
  renderWhatsAppReadiness(data);
}

function renderWhatsAppReadiness(data) {
  const badge = document.getElementById("wa-mode-badge");
  const metricsEl = document.getElementById("wa-metrics-row");
  const logList = document.getElementById("wa-log-list");
  const logCountEl = document.getElementById("wa-log-count");
  if (!badge || !metricsEl || !logList || !data) return;
  if (logCountEl) logCountEl.textContent = String((data.logs || []).length);

  badge.textContent = data.configured_live_api ? `Live API (${data.provider})` : `Sandbox Ready (${data.provider})`;
  badge.className = `status-tag ${data.configured_live_api ? "is-open" : "pill-terdaftar"}`;

  metricsEl.innerHTML = `
    <div class="wa-stat-box">
      <div class="wa-stat-label">Anggaran RAB uji coba</div>
      <div class="wa-stat-val mono">Rp ${Number(data.rab_budget_idr || 0).toLocaleString("id-ID")}</div>
    </div>
    <div class="wa-stat-box">
      <div class="wa-stat-label">Kuota pesan tersisa</div>
      <div class="wa-stat-val mono">${data.quota.remaining} / ${data.quota.limit}</div>
    </div>
    <div class="wa-stat-box">
      <div class="wa-stat-label">E-Sertifikat terkirim</div>
      <div class="wa-stat-val mono">${Number(data.stats?.ecert_sent_count || 0)} peserta (${data.quota.used} total)</div>
    </div>
    <div class="wa-stat-box">
      <div class="wa-stat-label">Status gagal kirim</div>
      <div class="wa-stat-val mono">${Number(data.stats?.failed_count || 0)} log</div>
    </div>
  `;

  const logs = data.recent_logs || [];
  if (!logs.length) {
    logList.innerHTML = `<li class="feed-empty">Belum ada riwayat pengiriman WhatsApp atau E-Sertifikat. Lakukan check-in peserta atau klik Uji Kirim WA.</li>`;
    return;
  }
  logList.innerHTML = logs
    .slice(0, 10)
    .map((l) => {
      const ok = l.status === "SENT_LIVE" || l.status === "SENT_SANDBOX";
      const statusText = ok ? (l.status === "SENT_LIVE" ? "Terkirim (Live)" : "Terkirim") : "Gagal";
      const isCert = l.message_type === "E_CERTIFICATE" && Boolean(l.ticket_code);
      const typeTag = isCert ? `<span class="status-tag">E-Sertifikat</span>` : `<span class="status-tag">Uji WA</span>`;
      const who = l.recipient_name ? `${escapeHtml(l.recipient_name)} · ` : "";
      const ticketMeta = l.ticket_code ? ` <span class="mono">(${escapeHtml(l.ticket_code)})</span>` : "";
      const previewBtn = isCert
        ? `<button type="button" class="btn btn-stock btn-compact" data-preview-cert="${escapeHtml(l.ticket_code)}" data-cert-name="${escapeHtml(l.recipient_name || l.ticket_code)}">Lihat Sertifikat</button>`
        : "";
      const resendBtn = `<button type="button" class="btn ${ok ? "btn-stock" : "btn-primary"} btn-compact" data-resend-wa="${l.id}" data-resend-ticket="${escapeHtml(l.ticket_code || "")}">Kirim Ulang</button>`;
      return `
        <li>
          <div>
            <div>${typeTag} <strong>${who}<span class="mono">${escapeHtml(l.recipient_wa)}</span></strong>${ticketMeta}</div>
            <div class="cell-sub">${escapeHtml(l.detail)} · ${escapeHtml(l.created_at || "")}</div>
          </div>
          <div class="wa-log-actions">
            <span class="status-tag ${ok ? "pill-hadir" : "pill-danger"}">${statusText}</span>
            ${previewBtn}
            ${resendBtn}
          </div>
        </li>
      `;
    })
    .join("");
}

function openCertPreviewModal(ticketCode, participantName = "") {
  const modal = document.getElementById("cert-preview-modal");
  const img = document.getElementById("cert-preview-img");
  const titleEl = document.getElementById("cert-modal-title");
  const subEl = document.getElementById("cert-modal-sub");
  const openBtn = document.getElementById("btn-cert-open-svg");
  const pdfBtn = document.getElementById("btn-cert-download-pdf");
  if (!modal || !img || !ticketCode) return;

  const svgUrl = `/api/certificates/${encodeURIComponent(ticketCode)}?t=${Date.now()}`;
  const pdfUrl = `/api/certificates/${encodeURIComponent(ticketCode)}?format=pdf`;
  titleEl.textContent = participantName ? `E-Sertifikat — ${participantName}` : `E-Sertifikat (${ticketCode})`;
  subEl.textContent = `Kode Tiket: ${ticketCode} · Terverifikasi QR Dinamis & GPS Geofencing`;
  img.src = svgUrl;
  openBtn.href = `/api/certificates/${encodeURIComponent(ticketCode)}`;
  pdfBtn.href = pdfUrl;
  openAnimatedModal(modal, { focusSelector: "#btn-cert-download-pdf" });
}

async function triggerWaResend({ logId = null, ticketCode = "", triggerBtn = null }) {
  const alertEl = document.getElementById("wa-test-alert");
  if (triggerBtn) {
    triggerBtn.disabled = true;
    triggerBtn.dataset.origLabel = triggerBtn.textContent;
    triggerBtn.textContent = "Mengirim…";
  }
  try {
    const res = await apiFetch("/api/admin/whatsapp/resend", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        log_id: logId ? Number(logId) : undefined,
        ticket_code: ticketCode || undefined,
      }),
    });
    const data = await res.json();
    if (alertEl) {
      alertEl.hidden = false;
      alertEl.className = `alert ${res.ok ? "alert-success" : "alert-error"}`;
      alertEl.textContent = data.message || data.error || "Status kirim ulang diperbarui.";
    }
    if (data.readiness) renderWhatsAppReadiness(data.readiness);
    else await loadWhatsAppReadiness();
    if (!views.participants.hidden && adminState.selectedSeminarId) {
      await loadParticipantsData(adminState.selectedSeminarId, { keepView: true });
    }
  } catch {
    if (alertEl) {
      alertEl.hidden = false;
      alertEl.className = "alert alert-error";
      alertEl.textContent = "Gagal mengirim ulang notifikasi WhatsApp.";
    }
  } finally {
    if (triggerBtn) {
      triggerBtn.disabled = false;
      triggerBtn.textContent = triggerBtn.dataset.origLabel || "Kirim Ulang";
    }
  }
}

function renderKpis() {
  const k = adminState.kpi || {
    total_seminars: 0,
    total_registered: 0,
    total_attended: 0,
    total_not_attended: 0,
    attendance_rate: 0,
    blocked_out_of_range: 0,
    blocked_device_lock: 0,
  };
  const notAttended = k.total_not_attended ?? Math.max(0, (k.total_registered || 0) - (k.total_attended || 0));
  const totalBlocked = (k.blocked_out_of_range || 0) + (k.blocked_device_lock || 0);
  const ratio = Math.min(1, Math.max(0, (k.attendance_rate || 0) / 100));

  const grid = document.getElementById("kpi-grid");
  if (!grid.querySelector("#kpi-total-registered")) {
    grid.innerHTML = `
      <div class="kpi-cell">
        <div class="kpi-label">Total pendaftar</div>
        <div class="kpi-value" id="kpi-total-registered">0</div>
        <div class="kpi-subnote" id="kpi-sub-seminars"></div>
      </div>
      <div class="kpi-cell">
        <div class="kpi-label">Total hadir valid</div>
        <div class="kpi-value is-success" id="kpi-total-attended">0</div>
        <div class="kpi-subnote">Terverifikasi QR dan GPS</div>
      </div>
      <div class="kpi-cell">
        <div class="kpi-label">Belum hadir</div>
        <div class="kpi-value is-warning" id="kpi-total-not-attended">0</div>
        <div class="kpi-subnote">Menunggu check-in</div>
      </div>
      <div class="kpi-cell">
        <div class="kpi-label">Persentase kehadiran</div>
        <div class="kpi-value is-paid" id="kpi-attendance-rate">0%</div>
        <div class="kpi-subnote" id="kpi-sub-blocked"></div>
      </div>
    `;
  }
  animateCountUp(document.getElementById("kpi-total-registered"), k.total_registered);
  animateCountUp(document.getElementById("kpi-total-attended"), k.total_attended);
  animateCountUp(document.getElementById("kpi-total-not-attended"), notAttended);
  animateCountUp(document.getElementById("kpi-attendance-rate"), k.attendance_rate, { suffix: "%" });
  const subSem = document.getElementById("kpi-sub-seminars");
  if (subSem) subSem.textContent = `${k.total_seminars} seminar aktif`;
  const subBlk = document.getElementById("kpi-sub-blocked");
  if (subBlk) subBlk.textContent = `${totalBlocked} blokir anti-joki`;

  const progEl = document.getElementById("dashboard-progress-wrap");
  if (progEl) {
    progEl.innerHTML = `
      <div class="progress-strip-top">
        <span>Progres check-in real-time seluruh seminar</span>
        <span class="mono">${k.total_attended} / ${k.total_registered} hadir (${k.attendance_rate}%)</span>
      </div>
      <div class="progress-strip-track" role="progressbar" aria-valuenow="${k.attendance_rate}" aria-valuemin="0" aria-valuemax="100">
        <div class="progress-strip-fill" style="transform:scaleX(${ratio.toFixed(4)})"></div>
      </div>
    `;
  }
}

function renderDashboardAnalytics() {
  const bulletBody = document.getElementById("analytics-bullet-body");
  const bulletBadge = document.getElementById("analytics-bullet-badge");
  const velBody = document.getElementById("analytics-velocity-body");
  const velBadge = document.getElementById("analytics-velocity-badge");
  const velSummary = document.getElementById("analytics-velocity-summary");

  const seminars = adminState.seminars || [];
  if (bulletBadge) bulletBadge.textContent = `${seminars.length} seminar`;
  if (bulletBody) {
    if (!seminars.length) {
      bulletBody.innerHTML = `<p class="page-sub">Buat seminar pertama untuk melihat grafik progres kehadiran.</p>`;
    } else {
      bulletBody.innerHTML = seminars
        .slice(0, 5)
        .map((s) => {
          const quota = Math.max(1, Number(s.quota) || 1);
          const reg = Math.max(0, Number(s.registered_count) || 0);
          const hadir = Math.max(0, Number(s.attended_count) || 0);
          const regPct = Math.min(100, Math.round((reg / quota) * 100));
          const hadirPct = Math.min(100, Math.round((hadir / quota) * 100));
          const targetMarker = 80;
          return `
            <div class="bullet-row">
              <div class="bullet-meta">
                <span class="bullet-name" title="${escapeHtml(s.title)}">${escapeHtml(s.title)}</span>
                <span class="bullet-nums mono">${hadir} hadir / ${reg} daftar (kuota ${quota})</span>
              </div>
              <svg class="bullet-svg" viewBox="0 0 400 22" role="img" aria-label="Grafik bullet ${escapeHtml(s.title)}: ${hadir} hadir dari ${reg} pendaftar, kuota ${quota}">
                <title>${escapeHtml(s.title)}: ${hadir} hadir, ${reg} terdaftar, kuota ${quota}</title>
                <rect x="0" y="4" width="400" height="14" rx="4" fill="var(--color-paper-2)" />
                <rect x="0" y="4" width="${Math.round(regPct * 4)}" height="14" rx="4" fill="var(--color-paid-soft)" stroke="var(--color-paid-border)" stroke-width="1" />
                <rect x="0" y="7" width="${Math.round(hadirPct * 4)}" height="8" rx="3" fill="var(--color-board)" />
                <line x1="${targetMarker * 4}" y1="2" x2="${targetMarker * 4}" y2="20" stroke="var(--color-ink)" stroke-width="2" />
              </svg>
            </div>
          `;
        })
        .join("");
    }
  }

  const buckets = adminState.analytics?.velocity_buckets || [];
  const totalCheckins = buckets.reduce((acc, b) => acc + Number(b.count || 0), 0);
  if (velBadge) velBadge.textContent = `${totalCheckins} check-in`;
  if (velBody) {
    if (!buckets.length) {
      if (velSummary) velSummary.textContent = "Grafik laju check-in per jam otomatis tergambar saat peserta mulai hadir.";
      velBody.innerHTML = `
        <svg class="velocity-svg" viewBox="0 0 420 150" role="img" aria-label="Grafik laju check-in peserta masih kosong">
          <title>Laju Check-In Peserta</title>
          <line x1="24" y1="118" x2="396" y2="118" stroke="var(--color-rule)" stroke-width="1" />
          <text x="210" y="74" text-anchor="middle" fill="var(--color-muted)" font-size="12">Menunggu data check-in pertama…</text>
        </svg>
      `;
    } else {
      const peak = buckets.reduce((best, cur) => (cur.count > best.count ? cur : best), buckets[0]);
      if (velSummary) {
        velSummary.textContent = `Puncak kedatangan pada pukul ${peak.label} (${peak.count} peserta terverifikasi).`;
      }
      const maxCount = Math.max(1, ...buckets.map((b) => Number(b.count || 0)));
      const chartW = 420;
      const chartH = 156;
      const padL = 28;
      const padR = 16;
      const plotW = chartW - padL - padR;
      const baseLineY = 122;
      const maxBarH = 88;
      const slotW = plotW / buckets.length;
      const barW = Math.max(12, Math.min(36, slotW * 0.6));

      const barsSvg = buckets
        .map((b, idx) => {
          const val = Number(b.count || 0);
          const barH = Math.max(6, Math.round((val / maxCount) * maxBarH));
          const x = Math.round(padL + idx * slotW + (slotW - barW) / 2);
          const y = baseLineY - barH;
          const labelX = Math.round(x + barW / 2);
          return `
            <g class="velocity-bar-group" tabindex="0" aria-label="Jam ${escapeHtml(b.label)}: ${val} peserta check-in">
              <title>${escapeHtml(b.label)}: ${val} peserta check-in</title>
              <rect class="v-bar" x="${x}" y="${y}" width="${barW}" height="${barH}" rx="4" fill="var(--color-board)" />
              <text x="${labelX}" y="${y - 6}" text-anchor="middle" fill="var(--color-ink)" font-size="10" font-weight="600">${val}</text>
              <text x="${labelX}" y="${baseLineY + 16}" text-anchor="middle" fill="var(--color-muted)" font-size="10">${escapeHtml(b.label)}</text>
            </g>
          `;
        })
        .join("");

      velBody.innerHTML = `
        <svg class="velocity-svg" viewBox="0 0 ${chartW} ${chartH}" role="img" aria-label="Grafik batang laju check-in peserta per jam. Total ${totalCheckins} check-in.">
          <title>Laju Check-In Peserta per Jam</title>
          <line x1="${padL}" y1="${baseLineY}" x2="${chartW - padR}" y2="${baseLineY}" stroke="var(--color-rule)" stroke-width="1" />
          ${barsSvg}
        </svg>
      `;
    }
  }
}

function renderSeminarList() {
  const listEl = document.getElementById("admin-seminar-list");
  if (!adminState.seminars.length) {
    listEl.innerHTML = `<div class="sheet"><p>Belum ada data seminar. Klik Tambah Seminar untuk membuat acara pertama.</p></div>`;
    return;
  }

  listEl.innerHTML = adminState.seminars
    .map((s) => {
      const selected = s.id === adminState.selectedSeminarId ? "is-selected" : "";
      const stClass = s.status === "OPEN" ? "pill-hadir" : s.status === "CLOSED" ? "pill-danger" : "pill-terdaftar";
      const isInvite = s.registration_mode === "INVITE_ONLY";
      const isFinished = Boolean(s.finished_at);
      const certMode = s.certificate_release_mode || "AFTER_FINISH";
      const certModeLabel =
        certMode === "AFTER_FINISH_AND_SURVEY"
          ? "Sertifikat + Kuesioner"
          : certMode === "IMMEDIATE"
            ? "Sertifikat Langsung"
            : "Sertifikat Pasca Selesai";
      const idPolLabel =
        s.identity_policy === "HIDDEN" ? "Tanpa ID" : s.identity_policy === "OPTIONAL" ? "ID Opsional" : "";
      return `
        <article class="sheet seminar-row-card ${selected}" data-select-seminar="${s.id}">
          <div class="row-top">
            <div class="row-code-group">
              <span class="status-tag mono">${escapeHtml(s.code)}</span>
              <span class="status-tag ${stClass}">${escapeHtml(s.status)}</span>
              ${isFinished ? `<span class="status-tag pill-hadir">Seminar Selesai</span>` : ""}
              <span class="status-tag ${isInvite ? "pill-terdaftar" : ""}">${isInvite ? "Mode Undangan" : "Terbuka"}</span>
              <span class="status-tag">${certModeLabel}</span>
              ${s.require_otp ? `<span class="status-tag">OTP Wajib</span>` : ""}
              ${s.require_selfie ? `<span class="status-tag">Selfie Check-In</span>` : ""}
              ${idPolLabel ? `<span class="status-tag">${idPolLabel}</span>` : ""}
              <span class="status-tag mono">Radius ${s.radius_meters}m</span>
            </div>
            <span class="row-hadir mono">${s.attended_count} hadir / ${s.registered_count} daftar (kuota ${s.quota})</span>
          </div>
          <h2 class="row-title">${escapeHtml(s.title)}</h2>
          <div class="row-meta">${escapeHtml(s.event_date)}, ${escapeHtml(s.location)} (GPS ${Number(s.latitude).toFixed(4)}, ${Number(s.longitude).toFixed(4)})</div>
          <div class="row-actions">
            <button type="button" class="btn btn-primary btn-compact" data-action="participants" data-id="${s.id}">Data Peserta</button>
            ${
              isFinished
                ? `<button type="button" class="btn btn-stock btn-compact" data-action="reopen-seminar" data-id="${s.id}">Buka Kembali</button>
                   <button type="button" class="btn btn-stock btn-compact" data-action="view-questionnaire" data-id="${s.id}">Lihat Kuesioner</button>`
                : `<button type="button" class="btn btn-primary btn-compact" data-action="finish-seminar" data-id="${s.id}">Selesaikan Seminar</button>`
            }
            <button type="button" class="btn btn-stock btn-compact" data-action="qr" data-id="${s.id}">Tampilkan QR</button>
            <button type="button" class="btn btn-stock btn-compact" data-action="copy-link" data-id="${s.id}" data-slug="${escapeHtml(s.slug || s.code)}">Salin Tautan</button>
            <button type="button" class="btn btn-stock btn-compact" data-action="edit" data-id="${s.id}">Edit</button>
            <button type="button" class="btn btn-danger-ghost btn-compact" data-action="delete" data-id="${s.id}">Hapus</button>
          </div>
        </article>
      `;
    })
    .join("");

  if (!adminState.hasAnimatedInitialList) {
    staggerChildren(listEl, ".seminar-row-card");
    adminState.hasAnimatedInitialList = true;
  }
}

function renderProjectorPanel() {
  const body = document.getElementById("projector-body");
  const s = getSelectedSeminar();
  if (!s) {
    body.innerHTML = `<p>Buat seminar terlebih dahulu untuk menampilkan QR sesi.</p>`;
    return;
  }

  const tokenText = adminState.liveQr?.seminar_id === s.id ? adminState.liveQr.dynamic_token : `${s.code} (Memuat…)`;
  const qrSrc = adminState.liveQr?.seminar_id === s.id ? `${adminState.liveQr.qr_svg_url}&t=${adminState.liveQr.slot}` : `/api/qr?text=${encodeURIComponent(s.code)}`;

  body.innerHTML = `
    <span class="geo-pill mono">Geofence radius ${s.radius_meters}m</span>
    <h3 class="proj-title">${escapeHtml(s.title)}</h3>
    <div class="qr-frame">
      <img id="panel-qr-img" src="${qrSrc}" width="200" height="200" alt="QR Code Dinamis 10 Detik ${escapeHtml(s.code)}" />
    </div>
    <div id="panel-qr-token" class="proj-code mono">${escapeHtml(tokenText)}</div>

    <div class="qr-timer-box">
      <div class="qr-timer-top">
        <span>Rotasi otomatis (QR lama invalid)</span>
        <span id="panel-countdown-badge" class="timer-badge mono">10 detik</span>
      </div>
      <div class="timer-track"><div id="panel-timer-bar" class="timer-fill"></div></div>
    </div>

    <div class="proj-actions">
      <button type="button" class="btn btn-stock btn-block btn-compact" id="btn-panel-fullscreen">
        Layar Penuh Proyektor
      </button>
      <button type="button" class="btn btn-outline-dark btn-block btn-compact" id="btn-panel-copy-token">
        Salin Token QR Aktif
      </button>
      <button type="button" class="btn btn-outline-dark btn-block btn-compact" id="btn-panel-regen">
        Reset Kode Sesi Baru
      </button>
      <button type="button" class="btn btn-outline-dark btn-block btn-compact" id="btn-panel-part">
        Peserta (${s.attended_count}/${s.registered_count})
      </button>
    </div>
  `;

  document.getElementById("btn-panel-fullscreen").addEventListener("click", () => openFullscreenQr(s));
  document.getElementById("btn-panel-copy-token").addEventListener("click", async (e) => {
    const tok = adminState.liveQr?.dynamic_token || "";
    if (!tok) return;
    await navigator.clipboard.writeText(tok).catch(() => {});
    flashCopyButton(e.currentTarget, "Token Tersalin ✓");
    showToast(`Token QR aktif disalin (berlaku 10 detik): ${tok}`);
  });
  document.getElementById("btn-panel-regen").addEventListener("click", () => regenerateQr(s.id));
  document.getElementById("btn-panel-part").addEventListener("click", () => openParticipants(s.id));
}

function openFullscreenQr(seminar) {
  if (!seminar) return;
  openAnimatedModal(document.getElementById("fullscreen-qr-modal"), { focusSelector: "#btn-fs-close" });
  updateProjectorDom();
  updateCountdownBars();
}

async function regenerateQr(seminarId) {
  const res = await apiFetch(`/api/admin/seminars/${seminarId}/regenerate-qr`, { method: "POST" });
  const data = await res.json();
  if (!res.ok) {
    showToast(data.error || "Gagal memperbarui kode QR.");
    return;
  }
  adminState.liveQr = null;
  await loadOverview();
  showToast(data.message);
}

const MONTHS_ID = ["Jan", "Feb", "Mar", "Apr", "Mei", "Jun", "Jul", "Agu", "Sep", "Okt", "Nov", "Des"];
const MONTHS_MAP = {
  jan: "01", januari: "01",
  feb: "02", februari: "02",
  mar: "03", maret: "03",
  apr: "04", april: "04",
  mei: "05", may: "05",
  jun: "06", juni: "06",
  jul: "07", juli: "07",
  agu: "08", ags: "08", agustus: "08", aug: "08",
  sep: "09", september: "09",
  okt: "10", oktober: "10", oct: "10",
  nov: "11", november: "11",
  des: "12", desember: "12", dec: "12",
};

function formatPickerEventDate() {
  const d = document.getElementById("sem-date-picker")?.value || "";
  const t = document.getElementById("sem-time-picker")?.value || "";
  const tz = document.getElementById("sem-tz-picker")?.value || "WIB";
  if (!d || !t) return "";
  const [yyyy, mm, dd] = d.split("-");
  const mIdx = Number(mm) - 1;
  const monLabel = MONTHS_ID[mIdx] || mm;
  return `${Number(dd)} ${monLabel} ${yyyy}, ${t} ${tz}`;
}

function updateDatePreview() {
  const prev = document.getElementById("sem-date-preview");
  if (!prev) return;
  const formatted = formatPickerEventDate();
  prev.textContent = formatted ? `Jadwal tampil: ${formatted}` : "Pilih tanggal dan jam mulai seminar.";
}

function applyDateStringToPickers(rawDateStr) {
  const dateEl = document.getElementById("sem-date-picker");
  const timeEl = document.getElementById("sem-time-picker");
  const tzEl = document.getElementById("sem-tz-picker");
  if (!dateEl || !timeEl || !tzEl) return;

  const str = String(rawDateStr || "").trim();
  const m = str.match(/(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})(?:,?\s*(\d{1,2})[:.](\d{2}))?(?:\s*(WIB|WITA|WIT))?/i);
  if (m) {
    const dd = String(Number(m[1])).padStart(2, "0");
    const mm = MONTHS_MAP[m[2].toLowerCase()] || "12";
    const yyyy = m[3];
    const hh = m[4] ? String(Number(m[4])).padStart(2, "0") : "08";
    const min = m[5] || "30";
    const tz = (m[6] || "WIB").toUpperCase();
    dateEl.value = `${yyyy}-${mm}-${dd}`;
    timeEl.value = `${hh}:${min}`;
    tzEl.value = ["WIB", "WITA", "WIT"].includes(tz) ? tz : "WIB";
  } else {
    const today = new Date();
    const yyyy = today.getFullYear();
    const mm = String(today.getMonth() + 1).padStart(2, "0");
    const dd = String(today.getDate()).padStart(2, "0");
    dateEl.value = `${yyyy}-${mm}-${dd}`;
    timeEl.value = "08:30";
    tzEl.value = "WIB";
  }
  updateDatePreview();
}

function openCreateForm() {
  document.getElementById("seminar-form-heading").textContent = "Form Pembuatan Seminar";
  document.getElementById("seminar-form").reset();
  document.getElementById("sem-id").value = "";
  document.getElementById("sem-quota").value = "200";
  document.getElementById("sem-status").value = "OPEN";
  document.getElementById("sem-lat").value = "1.454700";
  document.getElementById("sem-lng").value = "102.150800";
  document.getElementById("sem-radius").value = "100";
  const regModeEl = document.getElementById("sem-registration-mode");
  if (regModeEl) regModeEl.value = "OPEN";
  const idPolEl = document.getElementById("sem-identity-policy");
  if (idPolEl) idPolEl.value = "REQUIRED";
  const otpChk = document.getElementById("sem-require-otp");
  if (otpChk) otpChk.checked = true;
  const selfieChk = document.getElementById("sem-require-selfie");
  if (selfieChk) selfieChk.checked = false;
  const certModeEl = document.getElementById("sem-cert-release-mode");
  if (certModeEl) certModeEl.value = "AFTER_FINISH";
  const qPromptEl = document.getElementById("sem-questionnaire-prompt");
  if (qPromptEl) qPromptEl.value = "Apa materi atau insight paling berkesan dari seminar ini?";
  applyDateStringToPickers("");
  document.getElementById("seminar-form-error").hidden = true;
  showAdminView("form");
}

function openEditForm(seminarId) {
  const s = adminState.seminars.find((item) => item.id === seminarId);
  if (!s) return;
  document.getElementById("seminar-form-heading").textContent = "Edit Data Seminar";
  document.getElementById("sem-id").value = s.id;
  document.getElementById("sem-title").value = s.title;
  document.getElementById("sem-category").value = s.category;
  document.getElementById("sem-code").value = s.code;
  applyDateStringToPickers(s.event_date);
  document.getElementById("sem-location").value = s.location;
  document.getElementById("sem-speaker").value = s.speaker;
  document.getElementById("sem-organizer").value = s.organizer;
  document.getElementById("sem-quota").value = s.quota;
  document.getElementById("sem-status").value = s.status;
  document.getElementById("sem-lat").value = Number(s.latitude).toFixed(6);
  document.getElementById("sem-lng").value = Number(s.longitude).toFixed(6);
  document.getElementById("sem-radius").value = s.radius_meters;
  document.getElementById("sem-description").value = s.description;
  const regModeEl = document.getElementById("sem-registration-mode");
  if (regModeEl) regModeEl.value = s.registration_mode || "OPEN";
  const idPolEl = document.getElementById("sem-identity-policy");
  if (idPolEl) idPolEl.value = s.identity_policy || "REQUIRED";
  const otpChk = document.getElementById("sem-require-otp");
  if (otpChk) otpChk.checked = Boolean(s.require_otp);
  const selfieChk = document.getElementById("sem-require-selfie");
  if (selfieChk) selfieChk.checked = Boolean(s.require_selfie);
  const certModeEl = document.getElementById("sem-cert-release-mode");
  if (certModeEl) certModeEl.value = s.certificate_release_mode || "AFTER_FINISH";
  const qPromptEl = document.getElementById("sem-questionnaire-prompt");
  if (qPromptEl) qPromptEl.value = s.questionnaire_prompt || "";
  document.getElementById("seminar-form-error").hidden = true;
  showAdminView("form");
}

function syncParticipantSelect() {
  const sel = document.getElementById("part-seminar-select");
  sel.innerHTML = adminState.seminars
    .map((s) => `<option value="${s.id}" ${s.id === adminState.selectedSeminarId ? "selected" : ""}>${escapeHtml(s.title)} (${escapeHtml(s.code)})</option>`)
    .join("");

  const scanSel = document.getElementById("scanner-seminar-filter");
  if (scanSel) {
    const prev = scanSel.value;
    scanSel.innerHTML =
      `<option value="">Semua Seminar (Auto-Deteksi)</option>` +
      adminState.seminars
        .map((s) => `<option value="${s.id}">${escapeHtml(s.title)} (${escapeHtml(s.code)})</option>`)
        .join("");
    if (prev) scanSel.value = prev;
  }
}

function buildParticipantFilterQuery() {
  const params = new URLSearchParams();
  if (adminState.partFilter.q.trim()) params.set("q", adminState.partFilter.q.trim());
  if (adminState.partFilter.status && adminState.partFilter.status !== "ALL") {
    params.set("status", adminState.partFilter.status);
  }
  const qs = params.toString();
  return qs ? `?${qs}` : "";
}

function syncFilterButtonsUi() {
  document.querySelectorAll("[data-status-filter]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.statusFilter === adminState.partFilter.status);
  });
  statusFilterSlider.sync();
}

async function openParticipants(seminarId, opts = {}) {
  const id = seminarId || adminState.selectedSeminarId || adminState.seminars[0]?.id;
  if (!id) return;
  if (opts.resetFilter !== false && adminState.selectedSeminarId !== id) {
    adminState.partFilter = { q: "", status: "ALL" };
    const searchEl = document.getElementById("part-search-input");
    if (searchEl) searchEl.value = "";
    syncFilterButtonsUi();
  }
  adminState.selectedSeminarId = id;
  syncParticipantSelect();
  const ocrEl = document.getElementById("ocr-receipt-status");
  if (ocrEl) ocrEl.hidden = true;
  if (opts.alreadySwitched) {
    await loadParticipantsData(id, { keepView: true });
  } else {
    await switchAdminTabInstant("participants", () => loadParticipantsData(id, { keepView: true }));
  }
}

async function loadParticipantsData(seminarId, { keepView = false } = {}) {
  const qs = buildParticipantFilterQuery();
  const res = await apiFetch(`/api/admin/seminars/${seminarId}/participants${qs}`);
  const data = await res.json();
  if (!res.ok) return;

  const s = data.seminar;
  const st = data.stats || {
    total_registered: s.registered_count,
    total_attended: s.attended_count,
    total_not_attended: Math.max(0, s.registered_count - s.attended_count),
    attendance_rate: s.registered_count > 0 ? Math.round((s.attended_count / s.registered_count) * 100) : 0,
    filtered_count: (data.participants || []).length,
  };
  const rows = data.participants || [];
  const logs = data.audit_logs || [];
  adminState.lastLpjDraft = data.lpj_draft || "";

  document.getElementById("part-seminar-title").textContent = s.title;
  const modeLabel = s.registration_mode === "INVITE_ONLY" ? "Mode Tertutup (Undangan)" : "Mode Terbuka (Publik)";
  const idLabel = s.identity_policy === "HIDDEN" ? "ID Disembunyikan" : s.identity_policy === "OPTIONAL" ? "ID Opsional" : "ID Wajib";
  document.getElementById("part-seminar-meta").textContent = `${s.event_date} | ${s.location} | Geofence ${s.radius_meters}m | ${modeLabel} | ${idLabel}${s.require_selfie ? " | Selfie Wajib" : ""}${s.require_otp ? " | OTP Wajib" : ""}`;
  document.getElementById("part-summary-badge").textContent = `${st.total_attended} Hadir / ${st.total_registered} Terdaftar (${st.attendance_rate}%)`;

  const modeBadgeEl = document.getElementById("part-mode-badge");
  if (modeBadgeEl) {
    modeBadgeEl.textContent = modeLabel;
    modeBadgeEl.className = `status-tag ${s.registration_mode === "INVITE_ONLY" ? "pill-terdaftar" : "is-open"}`;
  }

  const isSemFinished = Boolean(s.finished_at);
  const partFinishedBadge = document.getElementById("part-finished-badge");
  const btnPartFinish = document.getElementById("btn-part-finish-seminar");
  const btnPartReopen = document.getElementById("btn-part-reopen-seminar");
  const btnPartViewQ = document.getElementById("btn-part-view-questionnaire");
  if (partFinishedBadge) partFinishedBadge.hidden = !isSemFinished;
  if (btnPartFinish) btnPartFinish.hidden = isSemFinished;
  if (btnPartReopen) btnPartReopen.hidden = !isSemFinished;
  if (btnPartViewQ) btnPartViewQ.hidden = !isSemFinished;

  // UU PDP retention summary & Owner-only purge button
  const pdpSum = document.getElementById("pdp-retention-summary");
  const pdpBtn = document.getElementById("btn-open-pdp-purge");
  const retentionDays = Number(data.retention_days || adminState.organization?.retention_days || 90);
  const consentedCount = rows.filter((p) => Boolean(p.pdp_consent_at)).length;
  if (pdpSum) {
    pdpSum.textContent = `Aturan retensi organisasi: data sensitif (NIK, foto wajah, GPS) disimpan maksimal ${retentionDays} hari pasca acara sesuai UU PDP No. 27/2022 (${consentedCount} persetujuan eksplisit tercatat pada tampilan ini).`;
  }
  if (pdpBtn) {
    const isOwner = (data.role || adminState.admin?.role || "OWNER") === "OWNER";
    pdpBtn.hidden = !isOwner;
  }

  const partKpiEl = document.getElementById("part-kpi-grid");
  const ratio = Math.min(1, Math.max(0, (st.attendance_rate || 0) / 100));
  if (partKpiEl) {
    if (!partKpiEl.querySelector("#part-kpi-registered")) {
      partKpiEl.innerHTML = `
        <div class="kpi-cell">
          <div class="kpi-label">Total pendaftar</div>
          <div class="kpi-value" id="part-kpi-registered">0</div>
        </div>
        <div class="kpi-cell">
          <div class="kpi-label">Sudah hadir</div>
          <div class="kpi-value is-success" id="part-kpi-attended">0</div>
        </div>
        <div class="kpi-cell">
          <div class="kpi-label">Belum hadir</div>
          <div class="kpi-value is-warning" id="part-kpi-not-attended">0</div>
        </div>
        <div class="kpi-cell">
          <div class="kpi-label">Persentase kehadiran</div>
          <div class="kpi-value is-paid" id="part-kpi-rate">0%</div>
        </div>
      `;
    }
    animateCountUp(document.getElementById("part-kpi-registered"), st.total_registered);
    animateCountUp(document.getElementById("part-kpi-attended"), st.total_attended);
    animateCountUp(document.getElementById("part-kpi-not-attended"), st.total_not_attended);
    animateCountUp(document.getElementById("part-kpi-rate"), st.attendance_rate, { suffix: "%" });
  }

  const partProgEl = document.getElementById("part-progress-wrap");
  if (partProgEl) {
    partProgEl.innerHTML = `
      <div class="progress-strip-top">
        <span>Monitoring kehadiran real-time: ${escapeHtml(s.title)}</span>
        <span class="mono">${st.total_attended} dari ${st.total_registered} hadir (${st.attendance_rate}%)</span>
      </div>
      <div class="progress-strip-track" role="progressbar" aria-valuenow="${st.attendance_rate}" aria-valuemin="0" aria-valuemax="100">
        <div class="progress-strip-fill" style="transform:scaleX(${ratio.toFixed(4)})"></div>
      </div>
    `;
  }

  const metaEl = document.getElementById("part-filter-meta");
  if (metaEl) {
    const statusText =
      adminState.partFilter.status === "HADIR"
        ? "Status: Hadir"
        : adminState.partFilter.status === "BELUM_HADIR"
          ? "Status: Belum Hadir"
          : "Status: Semua";
    const qText = adminState.partFilter.q.trim() ? `, pencarian "${adminState.partFilter.q.trim()}"` : "";
    metaEl.textContent = `Menampilkan ${rows.length} dari ${st.total_registered} peserta (${statusText}${qText})`;
  }

  document.getElementById("lpj-content").textContent = adminState.lastLpjDraft;
  if (!keepView) {
    document.getElementById("lpj-drawer").hidden = true;
  }

  const tbody = document.getElementById("participants-tbody");
  adminState.currentParticipantsMap = new Map();
  if (!rows.length) {
    const emptyMsg =
      adminState.partFilter.q.trim() || adminState.partFilter.status !== "ALL"
        ? "Tidak ada peserta yang cocok dengan kata kunci atau filter ini. Klik Reset untuk melihat seluruh peserta."
        : "Belum ada peserta terdaftar untuk seminar ini.";
    tbody.innerHTML = `<tr><td colspan="9" class="feed-empty">${emptyMsg}</td></tr>`;
  } else {
    tbody.innerHTML = rows
      .map((p) => {
        adminState.currentParticipantsMap.set(p.ticket_code, p);
        const isHadir = p.ticket_status === "HADIR";
        const statusDisplay = isHadir ? "Hadir" : p.ticket_status === "TERDAFTAR" ? "Belum Hadir" : p.ticket_status;
        const waOk = p.wa_cert_status === "SENT_LIVE" || p.wa_cert_status === "SENT_SANDBOX";
        const waFailed = p.wa_cert_status === "FAILED";
        const certLocked = isHadir && p.certificate_unlocked === false;
        const lockLabel =
          p.certificate_lock_reason === "QUESTIONNAIRE_REQUIRED"
            ? "Menunggu Kuesioner"
            : "Menunggu Selesai";
        const certHtml = isHadir
          ? certLocked
            ? `<div class="cert-cell-actions">
                 <span class="status-tag pill-terdaftar">${lockLabel}</span>
               </div>`
            : `<div class="cert-cell-actions">
                 <span class="status-tag ${waFailed ? "pill-danger" : "pill-hadir"}">${waOk ? "Terkirim WA" : waFailed ? "Gagal WA" : "Siap Kirim"}</span>
                 <button type="button" class="btn btn-stock btn-compact" data-preview-cert="${escapeHtml(p.ticket_code)}" data-cert-name="${escapeHtml(p.full_name)}">Lihat</button>
                 <button type="button" class="btn ${waFailed ? "btn-primary" : "btn-stock"} btn-compact" data-resend-ticket="${escapeHtml(p.ticket_code)}" data-resend-wa="${p.wa_cert_log_id || ""}">Kirim Ulang</button>
               </div>`
          : `<span class="status-tag">Menunggu scan</span>`;
        const scanTime = p.attended_at ? new Date(p.attended_at).toLocaleString("id-ID") : "-";
        const distBadge =
          p.scan_distance_m !== null && p.scan_distance_m !== undefined
            ? `<span class="status-tag pill-hadir mono">${Math.round(p.scan_distance_m)}m valid</span>${p.device_id ? `<div class="cell-sub mono">${escapeHtml(p.device_id.slice(0, 14))}</div>` : ""}`
            : `<span class="cell-sub">-</span>`;
        const selfieHtml = p.selfie_image
          ? `<button type="button" class="selfie-thumb-btn" data-view-selfie="${escapeHtml(p.ticket_code)}" title="Klik untuk perbesar foto selfie check-in">
               <img class="selfie-thumb-img" src="${escapeHtml(p.selfie_image)}" alt="Selfie ${escapeHtml(p.full_name)}" />
             </button>`
          : `<span class="cell-sub">-</span>`;
        const sourceBadges = [
          p.registration_source === "INVITE_IMPORT" ? `<span class="status-tag pill-terdaftar">Undangan</span>` : "",
          p.contact_verified_at ? `<span class="status-tag pill-hadir">OTP ✓</span>` : "",
        ]
          .filter(Boolean)
          .join(" ");
        const idCellHtml = p.nim_instansi
          ? `<span class="status-tag">${escapeHtml(p.identity_type || "NIM")}</span> <span class="mono">${escapeHtml(p.nim_instansi)}</span>`
          : `<span class="cell-sub">Tanpa Nomor ID</span>`;
        return `
          <tr>
            <td><strong>${escapeHtml(p.full_name)}</strong><div class="cell-sub">${escapeHtml(p.email)} ${sourceBadges}</div></td>
            <td>${idCellHtml}${p.organization ? `<div class="cell-sub">${escapeHtml(p.organization)}</div>` : ""}</td>
            <td class="mono">${escapeHtml(p.whatsapp)}</td>
            <td class="mono"><strong>${escapeHtml(p.ticket_code)}</strong><div class="cell-sub">#${escapeHtml(p.ticket_hash || "-")}</div></td>
            <td>${distBadge}</td>
            <td>${selfieHtml}</td>
            <td class="mono">${escapeHtml(scanTime)}</td>
            <td><span class="status-tag ${isHadir ? "pill-paid" : "pill-terdaftar"}">${escapeHtml(statusDisplay)}</span></td>
            <td>${certHtml}</td>
          </tr>
        `;
      })
      .join("");
  }

  const auditTbody = document.getElementById("audit-tbody");
  if (!logs.length) {
    auditTbody.innerHTML = `<tr><td colspan="5" class="feed-empty">Belum ada aktivitas pemindaian QR tercatat.</td></tr>`;
  } else {
    auditTbody.innerHTML = logs
      .map((l) => {
        const isOk = l.result_code === "VALID_ATTENDANCE" || l.result_code === "VALID_CHECKIN_PANITIA";
        const pillCls = isOk ? "pill-hadir" : "pill-danger";
        const distTxt = l.distance_m !== null && l.distance_m !== undefined ? `${Math.round(l.distance_m)}m` : "-";
        return `
          <tr>
            <td class="mono">${escapeHtml(l.created_at)}</td>
            <td class="mono"><strong>${escapeHtml(l.ticket_code)}</strong></td>
            <td><span class="status-tag ${pillCls} mono">${escapeHtml(l.result_code)}</span></td>
            <td class="mono">${distTxt}</td>
            <td>${escapeHtml(l.detail)}</td>
          </tr>
        `;
      })
      .join("");
  }

  renderExpensesTable(data.expenses || []);
  if (!keepView) {
    const ocrEl = document.getElementById("ocr-receipt-status");
    if (ocrEl) ocrEl.hidden = true;
    showAdminView("participants");
  }
}

function renderExpensesTable(expenses) {
  const tbody = document.getElementById("expenses-tbody");
  if (!tbody) return;
  if (!expenses.length) {
    tbody.innerHTML = `<tr><td colspan="5" class="feed-empty">Belum ada nota pengeluaran tersimpan. Unggah foto nota via Smart OCR atau isi form di atas.</td></tr>`;
    return;
  }
  tbody.innerHTML = expenses
    .map(
      (e) => `
      <tr>
        <td class="mono">${escapeHtml(e.expense_date)}</td>
        <td><strong>${escapeHtml(e.vendor_name)}</strong></td>
        <td>${escapeHtml(e.item_summary)}</td>
        <td class="mono"><strong>Rp ${Number(e.amount_idr || 0).toLocaleString("id-ID")}</strong></td>
        <td><button type="button" class="btn btn-danger-ghost btn-compact" data-del-expense="${e.id}">Hapus</button></td>
      </tr>
    `
    )
    .join("");
}

function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error("Gagal membaca file gambar nota."));
    reader.readAsDataURL(file);
  });
}

function openDeleteModal(seminarId) {
  const s = adminState.seminars.find((item) => item.id === seminarId);
  if (!s) return;
  adminState.deleteTargetId = seminarId;
  document.getElementById("delete-modal-desc").textContent = `Apakah Anda yakin ingin menghapus seminar "${s.title}"? Data tiket terkait akan ikut dihapus.`;
  openAnimatedModal(document.getElementById("delete-modal"), { focusSelector: "#btn-cancel-delete" });
}

function openFinishModal(seminarId) {
  const s = adminState.seminars.find((item) => item.id === seminarId);
  if (!s) return;
  adminState.finishTargetId = seminarId;
  const descEl = document.getElementById("finish-modal-desc");
  const modeNote =
    s.certificate_release_mode === "AFTER_FINISH_AND_SURVEY"
      ? "Peserta yang hadir akan diminta mengisi Kuesioner Akhir terlebih dahulu sebelum mengunduh E-Sertifikat."
      : "Seluruh peserta yang telah tercatat hadir dapat langsung mengunduh E-Sertifikat mereka.";
  if (descEl) {
    descEl.textContent = `Tutup seminar "${s.title}" sekarang? ${modeNote}`;
  }
  openAnimatedModal(document.getElementById("finish-seminar-modal"), { focusSelector: "#btn-confirm-finish" });
}

async function toggleFinishSeminar(seminarId, reopen = false) {
  const res = await apiFetch(`/api/admin/seminars/${seminarId}/finish`, {
    method: "POST",
    body: JSON.stringify(reopen ? { reopen: true } : {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    showToast(data.error || "Gagal memperbarui status selesai seminar.");
    return;
  }
  await loadOverview();
  if (!views.participants.hidden && Number(adminState.selectedSeminarId) === Number(seminarId)) {
    await loadParticipantsData(seminarId, { keepView: true });
  }
  showToast(data.message || (reopen ? "Seminar dibuka kembali." : "Seminar ditandai selesai."));
}

async function openQuestionnaireModal(seminarId) {
  const s = adminState.seminars.find((item) => item.id === seminarId);
  const modal = document.getElementById("questionnaire-modal");
  const titleEl = document.getElementById("questionnaire-modal-title");
  const subEl = document.getElementById("questionnaire-modal-sub");
  const summaryEl = document.getElementById("questionnaire-summary-row");
  const listEl = document.getElementById("questionnaire-responses-list");
  if (!modal || !summaryEl || !listEl) return;

  if (titleEl) titleEl.textContent = s ? `Hasil Kuesioner — ${s.title}` : "Hasil Kuesioner Akhir Seminar";
  if (subEl) subEl.textContent = s?.questionnaire_prompt || "Ringkasan penilaian bintang dan refleksi peserta.";
  summaryEl.innerHTML = `<div class="questionnaire-metric"><div class="questionnaire-metric-label">Memuat data kuesioner…</div></div>`;
  listEl.innerHTML = "";
  openAnimatedModal(modal, { focusSelector: "#btn-close-questionnaire-modal" });

  try {
    const res = await apiFetch(`/api/admin/seminars/${seminarId}/questionnaire-responses`);
    const data = await res.json();
    if (!res.ok) {
      summaryEl.innerHTML = `<div class="alert alert-error" style="grid-column:1/-1;">${escapeHtml(data.error || "Gagal memuat hasil kuesioner.")}</div>`;
      return;
    }
    const total = Number(data.total_responses || 0);
    const avg = Number(data.avg_rating || 0);
    const responses = Array.isArray(data.responses) ? data.responses : [];
    summaryEl.innerHTML = `
      <div class="questionnaire-metric">
        <div class="questionnaire-metric-label">Total Responden</div>
        <div class="questionnaire-metric-val mono">${total} peserta</div>
      </div>
      <div class="questionnaire-metric">
        <div class="questionnaire-metric-label">Rata-Rata Penilaian</div>
        <div class="questionnaire-metric-val mono">${total > 0 ? `${avg.toFixed(2)} / 5.00 ★` : "-"}</div>
      </div>
    `;
    if (!responses.length) {
      listEl.innerHTML = `<p class="feed-empty">Belum ada peserta yang mengisi kuesioner akhir untuk seminar ini.</p>`;
      return;
    }
    listEl.innerHTML = responses
      .map((item) => {
        const ratingVal = Math.max(1, Math.min(5, Number(item.rating || 5)));
        const stars = "★".repeat(ratingVal) + "☆".repeat(5 - ratingVal);
        const name = item.full_name || item.participant_name || item.ticket_code || "Peserta";
        const timeStr = item.submitted_at || item.created_at ? new Date(item.submitted_at || item.created_at).toLocaleString("id-ID") : "";
        return `
          <article class="questionnaire-response-item">
            <div class="questionnaire-response-head">
              <div>
                <strong>${escapeHtml(name)}</strong>
                ${item.ticket_code ? `<span class="status-tag mono">${escapeHtml(item.ticket_code)}</span>` : ""}
              </div>
              <span class="questionnaire-stars" aria-label="Rating ${ratingVal} dari 5">${stars} ${ratingVal}/5</span>
            </div>
            ${item.question_answer ? `<p class="questionnaire-answer">${escapeHtml(item.question_answer)}</p>` : ""}
            ${item.feedback ? `<p class="questionnaire-feedback">Masukan: ${escapeHtml(item.feedback)}</p>` : ""}
            ${timeStr ? `<div class="cell-sub mono" style="margin-top:var(--space-2xs);">${escapeHtml(timeStr)}</div>` : ""}
          </article>
        `;
      })
      .join("");
  } catch (err) {
    if (err?.message !== "UNAUTHORIZED") {
      summaryEl.innerHTML = `<div class="alert alert-error" style="grid-column:1/-1;">Gagal terhubung ke server untuk memuat kuesioner.</div>`;
    }
  }
}

// --- EVENT LISTENERS ---
document.getElementById("admin-login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const errEl = document.getElementById("login-error");
  errEl.hidden = true;

  const username = document.getElementById("login-username").value.trim();
  const password = document.getElementById("login-password").value;

  const res = await fetch("/api/admin/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "same-origin",
    body: JSON.stringify({ username, password }),
  });
  const data = await res.json();
  if (!res.ok) {
    errEl.textContent = data.error || "Login gagal.";
    errEl.hidden = false;
    return;
  }

  document.getElementById("admin-login-form").reset();
  showApp();
  await loadOverview();
  showAdminView("dashboard");
  startLiveQrLoop();
  showToast("Selamat datang! Proyektor QR dinamis 10 detik aktif.");
});

document.getElementById("btn-toggle-live-pause")?.addEventListener("click", (e) => {
  adminState.livePaused = !adminState.livePaused;
  const btn = e.currentTarget;
  btn.textContent = adminState.livePaused ? "Lanjutkan Rotasi" : "Jeda Rotasi";
  btn.setAttribute("aria-pressed", String(adminState.livePaused));
  const syncPill = document.getElementById("realtime-sync-pill");
  if (syncPill) {
    syncPill.textContent = adminState.livePaused ? "Rotasi dijeda" : `Real-Time (${new Date().toLocaleTimeString("id-ID")})`;
    syncPill.className = `status-tag ${adminState.livePaused ? "pill-terdaftar" : "is-open"}`;
  }
  if (!adminState.livePaused) {
    fetchLiveQrForSelected().catch(() => {});
    refreshDashboardMetricsOnly().catch(() => {});
  }
});

document.getElementById("btn-admin-logout").addEventListener("click", async () => {
  panitiaCamera.stop();
  syncPanitiaCamButton();
  stopLiveQrLoop();
  await apiFetch("/api/admin/logout", { method: "POST" }).catch(() => {});
  clearSensitiveAdminDom();
  showLogin();
});

document.getElementById("wa-test-form")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const alertEl = document.getElementById("wa-test-alert");
  const btn = document.getElementById("btn-wa-test-send");
  alertEl.hidden = true;
  btn.disabled = true;
  btn.textContent = "Mengirim uji...";

  try {
    const res = await apiFetch("/api/admin/whatsapp/test", {
      method: "POST",
      body: JSON.stringify({
        seminar_id: adminState.selectedSeminarId,
        recipient_wa: document.getElementById("wa-test-phone").value.trim(),
        message_text: document.getElementById("wa-test-message").value.trim(),
      }),
    });
    const data = await res.json();
    alertEl.className = `alert ${res.ok ? "alert-success" : "alert-error"}`;
    alertEl.textContent = data.message || data.error || "Selesai.";
    alertEl.hidden = false;
    if (data.readiness) renderWhatsAppReadiness(data.readiness);
    else await loadWhatsAppReadiness();
  } catch (err) {
    if (err?.message !== "UNAUTHORIZED") {
      alertEl.className = "alert alert-error";
      alertEl.textContent = "Gagal menjalankan uji WhatsApp Gateway API.";
      alertEl.hidden = false;
    }
  } finally {
    btn.disabled = false;
    btn.textContent = "Uji Kirim WA";
  }
});

// Delegated handlers for US-05 Preview E-Sertifikat, Kirim Ulang WA & US-07 Copy OTP/Link + Selfie Modal
document.addEventListener("click", async (e) => {
  const prevBtn = e.target.closest("[data-preview-cert]");
  if (prevBtn) {
    openCertPreviewModal(prevBtn.dataset.previewCert, prevBtn.dataset.certName || "");
    return;
  }
  const selfieBtn = e.target.closest("[data-view-selfie]");
  if (selfieBtn) {
    const code = selfieBtn.dataset.viewSelfie;
    const p = adminState.currentParticipantsMap?.get(code);
    if (p?.selfie_image) {
      document.getElementById("selfie-modal-title").textContent = `Selfie Check-In — ${p.full_name}`;
      document.getElementById("selfie-modal-sub").textContent = `Tiket: ${p.ticket_code} · ${p.email}`;
      document.getElementById("selfie-preview-img").src = p.selfie_image;
      const distStr = p.scan_distance_m !== null && p.scan_distance_m !== undefined ? `${Math.round(p.scan_distance_m)}m dari lokasi` : "-";
      document.getElementById("selfie-modal-meta").textContent = `GPS: ${distStr} · Device: ${p.device_id || "-"} · Scan: ${p.attended_at ? new Date(p.attended_at).toLocaleString("id-ID") : "-"}`;
      openAnimatedModal(document.getElementById("selfie-preview-modal"), { focusSelector: "#btn-close-selfie-modal" });
    }
    return;
  }
  const copyBtn = e.target.closest("[data-copy-text]");
  if (copyBtn) {
    const text = copyBtn.dataset.copyText || "";
    const label = copyBtn.dataset.copyLabel || "Teks";
    if (text) {
      await navigator.clipboard.writeText(text).catch(() => {});
      flashCopyButton(copyBtn, "Tersalin ✓");
      showToast(`${label} berhasil disalin ke clipboard!`);
    }
    return;
  }
  const resendBtn = e.target.closest("[data-resend-wa], [data-resend-ticket]");
  if (resendBtn) {
    triggerWaResend({
      logId: resendBtn.dataset.resendWa || null,
      ticketCode: resendBtn.dataset.resendTicket || "",
      triggerBtn: resendBtn,
    });
  }
});

document.getElementById("btn-close-selfie-modal")?.addEventListener("click", () => {
  closeAnimatedModal(document.getElementById("selfie-preview-modal"));
});

document.getElementById("selfie-preview-modal")?.addEventListener("click", (e) => {
  if (e.target.id === "selfie-preview-modal") closeAnimatedModal(e.currentTarget);
});

document.getElementById("btn-refresh-otp-logs")?.addEventListener("click", async () => {
  await loadOtpLogs();
  showToast("Daftar simulasi OTP & tautan undangan diperbarui.");
});

// US-07: Unduh Template & Upload Import Excel/CSV Peserta Undangan
async function downloadImportTemplate(format) {
  const res = await apiFetch(`/api/admin/import-template?format=${format}`);
  if (!res.ok) return;
  const blob = await res.blob();
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = format === "xls" ? "template_undangan_presensio.xls" : "template_undangan_presensio.csv";
  a.click();
  URL.revokeObjectURL(a.href);
  showToast(`Template undangan (${format.toUpperCase()}) berhasil diunduh!`);
}

document.getElementById("btn-dl-template-csv")?.addEventListener("click", () => downloadImportTemplate("csv"));
document.getElementById("btn-dl-template-xls")?.addEventListener("click", () => downloadImportTemplate("xls"));
document.getElementById("btn-upload-invite-file")?.addEventListener("click", () => {
  document.getElementById("invite-import-file")?.click();
});

document.getElementById("invite-import-file")?.addEventListener("change", async (e) => {
  const file = e.target.files?.[0];
  e.target.value = "";
  if (!file || !adminState.selectedSeminarId) return;

  const alertEl = document.getElementById("invite-import-alert");
  const btn = document.getElementById("btn-upload-invite-file");
  btn.disabled = true;
  btn.textContent = "Mengimpor…";
  if (alertEl) {
    alertEl.hidden = false;
    alertEl.className = "alert alert-warning";
    alertEl.textContent = `Memproses file undangan "${file.name}"…`;
  }

  try {
    const content = await file.text();
    const switchMode = Boolean(document.getElementById("chk-auto-invite-mode")?.checked);
    const res = await apiFetch(`/api/admin/seminars/${adminState.selectedSeminarId}/import-participants`, {
      method: "POST",
      body: JSON.stringify({
        filename: file.name,
        content,
        switch_to_invite_only: switchMode,
      }),
    });
    const data = await res.json();
    if (!res.ok) {
      if (alertEl) {
        alertEl.className = "alert alert-error";
        alertEl.textContent = data.error || "Gagal mengimpor file undangan.";
      }
      return;
    }

    if (alertEl) {
      const skippedDetails = (data.skipped || [])
        .slice(0, 4)
        .map((s) => `Baris ${s.row} (${s.email || s.name}): ${s.reason}`)
        .join(" | ");
      alertEl.className = "alert alert-success";
      alertEl.textContent = data.message + (skippedDetails ? ` — Catatan: ${skippedDetails}` : "");
    }
    await Promise.all([
      loadParticipantsData(adminState.selectedSeminarId, { keepView: true }),
      loadOverview(),
      loadOtpLogs(),
    ]);
    showToast(data.message);
  } catch {
    if (alertEl) {
      alertEl.className = "alert alert-error";
      alertEl.textContent = "Terjadi kesalahan saat membaca atau mengimpor file undangan.";
    }
  } finally {
    btn.disabled = false;
    btn.textContent = "Upload Excel / CSV Undangan";
  }
});

document.getElementById("btn-close-cert-modal")?.addEventListener("click", () => {
  closeAnimatedModal(document.getElementById("cert-preview-modal"));
});

document.getElementById("cert-preview-modal")?.addEventListener("click", (e) => {
  if (e.target.id === "cert-preview-modal") {
    closeAnimatedModal(e.currentTarget);
  }
});

document.querySelectorAll("[data-admin-view]").forEach((btn) => {
  btn.addEventListener("click", async () => {
    const view = btn.dataset.adminView;
    if (view === "participants") {
      await openParticipants(adminState.selectedSeminarId);
    } else if (view === "scanner") {
      await switchAdminTabInstant(
        "scanner",
        () => loadOverview(),
        () => document.getElementById("panitia-ticket-input")?.focus()
      );
    } else if (view === "inquiries") {
      await switchAdminTabInstant("inquiries", () => loadInquiriesView());
    } else if (view === "settings") {
      await switchAdminTabInstant("settings", () => loadSettingsView());
    } else if (view === "billing") {
      await switchAdminTabInstant("billing", () => loadBillingView());
    } else {
      await switchAdminTabInstant("dashboard", () => loadOverview());
    }
  });
});

// --- US-03: REAL-TIME PANITIA CHECK-IN SCANNER CONTROLLER ---
const panitiaViewport = document.getElementById("panitia-cam-viewport");
const panitiaStatusEl = document.getElementById("panitia-cam-status");
const panitiaCamBtn = document.getElementById("btn-panitia-cam-toggle");

function syncPanitiaCamButton() {
  if (!panitiaCamBtn) return;
  panitiaCamBtn.textContent = panitiaCamera.isActive() ? "Matikan Kamera" : "Nyalakan Kamera Real-Time";
}

function flashViewport(cls) {
  if (!panitiaViewport) return;
  panitiaViewport.classList.remove("flash-success", "flash-duplicate", "flash-error");
  void panitiaViewport.offsetWidth;
  panitiaViewport.classList.add(cls);
  setTimeout(() => panitiaViewport.classList.remove(cls), 1400);
}

function renderScanFeed() {
  const ul = document.getElementById("panitia-scan-feed");
  const badge = document.getElementById("panitia-feed-count");
  if (badge) badge.textContent = `${adminState.scanFeed.length} scan`;
  if (!ul) return;
  if (!adminState.scanFeed.length) {
    ul.innerHTML = `<li class="feed-empty">Belum ada pemindaian pada sesi ini.</li>`;
    return;
  }
  ul.innerHTML = adminState.scanFeed
    .slice(0, 15)
    .map((entry) => {
      const pillCls =
        entry.kind === "valid" ? "pill-hadir" : entry.kind === "duplicate" ? "pill-terdaftar" : "pill-danger";
      const label = entry.kind === "valid" ? "CHECK-IN VALID" : entry.kind === "duplicate" ? "DUPLIKAT" : "INVALID";
      return `
        <li>
          <div>
            <strong class="mono">${escapeHtml(entry.code)}</strong>
            <div class="cell-sub">${escapeHtml(entry.summary)}</div>
          </div>
          <div style="text-align:right;">
            <span class="status-tag ${pillCls}">${label}</span>
            <div class="cell-sub mono">${entry.elapsedMs} ms</div>
          </div>
        </li>
      `;
    })
    .join("");
}

async function processPanitiaCheckin(rawCode) {
  const ticketCode = String(rawCode || "").trim().toUpperCase();
  if (!ticketCode) return;

  const t0 = performance.now();
  const seminarId = document.getElementById("scanner-seminar-filter")?.value || "";
  const resultBox = document.getElementById("panitia-scan-result");

  try {
    const res = await apiFetch("/api/admin/checkin", {
      method: "POST",
      body: JSON.stringify({
        ticket_code: ticketCode,
        seminar_id: seminarId ? Number(seminarId) : null,
      }),
    });
    const data = await res.json();
    const elapsedMs = Math.max(1, Math.round(performance.now() - t0));

    if (res.status === 200) {
      playFeedbackTone("success", adminState.soundEnabled);
      flashViewport("flash-success");
      const r = data.registration;
      resultBox.innerHTML = `
        <div class="result-banner is-valid">
          <div class="result-head">
            <h3>Check-In Berhasil!</h3>
            <span class="latency-chip">${elapsedMs} ms (&lt; 2 detik)</span>
          </div>
          <div class="result-meta">
            <div><strong>${escapeHtml(r.full_name)}</strong> (${escapeHtml(r.nim_instansi)})</div>
            <div class="mono">Tiket: ${escapeHtml(r.ticket_code)} &middot; Status: <strong>HADIR</strong></div>
            <div>Seminar: ${escapeHtml(r.seminar_title)}</div>
          </div>
        </div>
      `;
      adminState.scanFeed.unshift({
        code: r.ticket_code,
        summary: `${r.full_name} (${r.nim_instansi})`,
        kind: "valid",
        elapsedMs,
      });
      renderScanFeed();
      loadOverview().catch(() => {});
      return;
    }

    if (res.status === 409 && data.code === "DUPLICATE_CHECKIN") {
      playFeedbackTone("duplicate", adminState.soundEnabled);
      flashViewport("flash-duplicate");
      const r = data.registration;
      resultBox.innerHTML = `
        <div class="result-banner is-duplicate">
          <div class="result-head">
            <h3>Peringatan: QR Duplikat Ditolak!</h3>
            <span class="latency-chip">${elapsedMs} ms</span>
          </div>
          <div class="result-meta">
            <div>${escapeHtml(data.error)}</div>
            ${r ? `<div class="mono" style="margin-top:6px;">Peserta: ${escapeHtml(r.full_name)} (${escapeHtml(r.nim_instansi)})</div>` : ""}
          </div>
        </div>
      `;
      adminState.scanFeed.unshift({
        code: ticketCode,
        summary: `Ditolak (Sudah check-in sebelumnya)`,
        kind: "duplicate",
        elapsedMs,
      });
      renderScanFeed();
      return;
    }

    playFeedbackTone("error", adminState.soundEnabled);
    flashViewport("flash-error");
    resultBox.innerHTML = `
      <div class="result-banner is-error">
        <div class="result-head">
          <h3>QR Tidak Valid</h3>
          <span class="latency-chip">${elapsedMs} ms</span>
        </div>
        <div class="result-meta">${escapeHtml(data.error || "Check-in gagal.")}</div>
      </div>
    `;
    adminState.scanFeed.unshift({
      code: ticketCode,
      summary: data.error || "QR tidak valid",
      kind: "error",
      elapsedMs,
    });
    renderScanFeed();
  } catch (err) {
    if (err?.message !== "UNAUTHORIZED") {
      playFeedbackTone("error", adminState.soundEnabled);
      flashViewport("flash-error");
    }
  }
}

const panitiaCamera = createQrCameraController({
  videoEl: document.getElementById("panitia-camera-video"),
  onDecode: (text) => {
    const inp = document.getElementById("panitia-ticket-input");
    if (inp) inp.value = text;
    processPanitiaCheckin(text);
  },
  onStatus: (_state, msg) => {
    if (panitiaStatusEl) panitiaStatusEl.textContent = msg;
    syncPanitiaCamButton();
  },
});

panitiaCamBtn?.addEventListener("click", async () => {
  if (panitiaCamera.isActive()) {
    panitiaCamera.stop();
  } else {
    await panitiaCamera.start();
  }
  syncPanitiaCamButton();
});

document.getElementById("btn-panitia-sound")?.addEventListener("click", (e) => {
  adminState.soundEnabled = !adminState.soundEnabled;
  e.currentTarget.textContent = adminState.soundEnabled ? "Suara: Aktif" : "Suara: Bisu";
  e.currentTarget.setAttribute("aria-pressed", String(adminState.soundEnabled));
  if (adminState.soundEnabled) playFeedbackTone("success", true);
});

document.getElementById("btn-panitia-upload-qr")?.addEventListener("click", () => {
  document.getElementById("panitia-qr-file")?.click();
});

document.getElementById("panitia-qr-file")?.addEventListener("change", async (e) => {
  const file = e.target.files?.[0];
  e.target.value = "";
  if (!file) return;
  try {
    const decoded = await decodeQrFromImageFile(file);
    document.getElementById("panitia-ticket-input").value = decoded;
    await processPanitiaCheckin(decoded);
  } catch (err) {
    playFeedbackTone("error", adminState.soundEnabled);
    showToast(err.message || "Gagal membaca gambar QR.");
  }
});

document.getElementById("panitia-checkin-form")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const inp = document.getElementById("panitia-ticket-input");
  const val = inp.value.trim();
  if (!val) return;
  await processPanitiaCheckin(val);
  inp.select();
});

document.getElementById("nav-open-projector").addEventListener("click", () => {
  const s = getSelectedSeminar();
  if (s) openFullscreenQr(s);
});

document.getElementById("btn-open-create").addEventListener("click", openCreateForm);
document.getElementById("btn-back-from-form").addEventListener("click", () => showAdminView("dashboard"));
document.getElementById("btn-cancel-seminar").addEventListener("click", () => showAdminView("dashboard"));
document.getElementById("btn-back-from-part").addEventListener("click", async () => {
  await loadOverview();
  showAdminView("dashboard");
});

document.getElementById("btn-use-my-gps").addEventListener("click", () => {
  if (!navigator.geolocation) {
    showToast("Browser tidak mendukung Geolocation.");
    return;
  }
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      document.getElementById("sem-lat").value = pos.coords.latitude.toFixed(6);
      document.getElementById("sem-lng").value = pos.coords.longitude.toFixed(6);
      showToast("Koordinat GPS lokasi acara berhasil diambil!");
    },
    () => showToast("Izin GPS ditolak. Gunakan koordinat manual.")
  );
});

document.getElementById("admin-seminar-list").addEventListener("click", async (e) => {
  const actionBtn = e.target.closest("[data-action]");
  if (actionBtn) {
    const id = Number(actionBtn.dataset.id);
    const action = actionBtn.dataset.action;
    if (action === "participants") openParticipants(id);
    else if (action === "finish-seminar") openFinishModal(id);
    else if (action === "reopen-seminar") await toggleFinishSeminar(id, true);
    else if (action === "view-questionnaire") await openQuestionnaireModal(id);
    else if (action === "edit") openEditForm(id);
    else if (action === "delete") openDeleteModal(id);
    else if (action === "copy-link") {
      const slug = actionBtn.dataset.slug || "";
      const shareUrl = `${window.location.origin}/e/${encodeURIComponent(slug)}`;
      try {
        await navigator.clipboard.writeText(shareUrl);
        showToast(`Tautan khusus acara disalin: /e/${slug}`);
      } catch {
        window.prompt("Salin tautan khusus acara berikut:", shareUrl);
      }
    }
    else if (action === "qr") {
      adminState.selectedSeminarId = id;
      adminState.liveQr = null;
      renderSeminarList();
      renderProjectorPanel();
      await fetchLiveQrForSelected();
    }
    return;
  }
  const card = e.target.closest("[data-select-seminar]");
  if (card) {
    adminState.selectedSeminarId = Number(card.dataset.selectSeminar);
    adminState.liveQr = null;
    renderSeminarList();
    renderProjectorPanel();
    await fetchLiveQrForSelected();
  }
});

["sem-date-picker", "sem-time-picker", "sem-tz-picker"].forEach((id) => {
  document.getElementById(id)?.addEventListener("change", updateDatePreview);
  document.getElementById(id)?.addEventListener("input", updateDatePreview);
});

document.getElementById("seminar-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const errEl = document.getElementById("seminar-form-error");
  errEl.hidden = true;

  const eventDate = formatPickerEventDate();
  if (!eventDate) {
    errEl.textContent = "Tanggal dan jam pelaksanaan seminar wajib dipilih.";
    errEl.hidden = false;
    return;
  }

  const id = document.getElementById("sem-id").value;
  const certReleaseMode = document.getElementById("sem-cert-release-mode")?.value || "AFTER_FINISH";
  const questionnairePrompt = document.getElementById("sem-questionnaire-prompt")?.value.trim() || "";
  const payload = {
    title: document.getElementById("sem-title").value.trim(),
    category: document.getElementById("sem-category").value.trim(),
    code: document.getElementById("sem-code").value.trim().toUpperCase(),
    event_date: eventDate,
    location: document.getElementById("sem-location").value.trim(),
    speaker: document.getElementById("sem-speaker").value.trim(),
    organizer: document.getElementById("sem-organizer").value.trim(),
    quota: Number(document.getElementById("sem-quota").value),
    status: document.getElementById("sem-status").value,
    latitude: Number(document.getElementById("sem-lat").value),
    longitude: Number(document.getElementById("sem-lng").value),
    radius_meters: Number(document.getElementById("sem-radius").value),
    registration_mode: document.getElementById("sem-registration-mode")?.value || "OPEN",
    identity_policy: document.getElementById("sem-identity-policy")?.value || "REQUIRED",
    require_otp: Boolean(document.getElementById("sem-require-otp")?.checked),
    require_selfie: Boolean(document.getElementById("sem-require-selfie")?.checked),
    certificate_release_mode: certReleaseMode,
    require_questionnaire: certReleaseMode === "AFTER_FINISH_AND_SURVEY" ? 1 : 0,
    questionnaire_prompt: questionnairePrompt,
    description: document.getElementById("sem-description").value.trim(),
  };

  const url = id ? `/api/admin/seminars/${id}` : "/api/admin/seminars";
  const method = id ? "PUT" : "POST";

  const res = await apiFetch(url, { method, body: JSON.stringify(payload) });
  const data = await res.json();
  if (!res.ok) {
    const detail = data.fields ? " — " + Object.values(data.fields).join(" ") : "";
    errEl.textContent = (data.error || "Gagal menyimpan seminar.") + detail;
    errEl.hidden = false;
    return;
  }

  adminState.selectedSeminarId = data.seminar?.id || adminState.selectedSeminarId;
  adminState.liveQr = null;
  await loadOverview();
  showAdminView("dashboard");
  showToast(data.message);
});

document.getElementById("btn-cancel-delete").addEventListener("click", () => {
  closeAnimatedModal(document.getElementById("delete-modal"));
});

document.getElementById("delete-modal")?.addEventListener("click", (e) => {
  if (e.target.id === "delete-modal") closeAnimatedModal(e.currentTarget);
});

document.getElementById("btn-confirm-delete").addEventListener("click", async () => {
  if (!adminState.deleteTargetId) return;
  const res = await apiFetch(`/api/admin/seminars/${adminState.deleteTargetId}`, { method: "DELETE" });
  const data = await res.json();
  closeAnimatedModal(document.getElementById("delete-modal"));
  if (res.ok) {
    adminState.liveQr = null;
    await loadOverview();
    showToast(data.message);
  }
});

document.getElementById("btn-cancel-finish")?.addEventListener("click", () => {
  closeAnimatedModal(document.getElementById("finish-seminar-modal"));
});

document.getElementById("finish-seminar-modal")?.addEventListener("click", (e) => {
  if (e.target.id === "finish-seminar-modal") closeAnimatedModal(e.currentTarget);
});

document.getElementById("btn-confirm-finish")?.addEventListener("click", async () => {
  if (!adminState.finishTargetId) return;
  const targetId = adminState.finishTargetId;
  closeAnimatedModal(document.getElementById("finish-seminar-modal"));
  await toggleFinishSeminar(targetId, false);
});

document.getElementById("btn-close-questionnaire-modal")?.addEventListener("click", () => {
  closeAnimatedModal(document.getElementById("questionnaire-modal"));
});

document.getElementById("btn-open-wa-logs")?.addEventListener("click", () => {
  const modal = document.getElementById("wa-logs-modal");
  if (modal) openAnimatedModal(modal, { focusSelector: "#btn-close-wa-logs-modal" });
});

document.getElementById("btn-close-wa-logs-modal")?.addEventListener("click", () => {
  closeAnimatedModal(document.getElementById("wa-logs-modal"));
});

document.getElementById("wa-logs-modal")?.addEventListener("click", (e) => {
  if (e.target === e.currentTarget) closeAnimatedModal(e.currentTarget);
});

document.getElementById("questionnaire-modal")?.addEventListener("click", (e) => {
  if (e.target.id === "questionnaire-modal") closeAnimatedModal(e.currentTarget);
});

document.getElementById("btn-part-finish-seminar")?.addEventListener("click", () => {
  if (adminState.selectedSeminarId) openFinishModal(adminState.selectedSeminarId);
});

document.getElementById("btn-part-reopen-seminar")?.addEventListener("click", async () => {
  if (adminState.selectedSeminarId) await toggleFinishSeminar(adminState.selectedSeminarId, true);
});

document.getElementById("btn-part-view-questionnaire")?.addEventListener("click", async () => {
  if (adminState.selectedSeminarId) await openQuestionnaireModal(adminState.selectedSeminarId);
});

document.getElementById("part-seminar-select").addEventListener("change", (e) => {
  openParticipants(Number(e.target.value));
});

let partSearchTimer = null;
document.getElementById("part-search-input")?.addEventListener("input", (e) => {
  adminState.partFilter.q = e.target.value;
  clearTimeout(partSearchTimer);
  partSearchTimer = setTimeout(() => {
    if (adminState.selectedSeminarId) {
      loadParticipantsData(adminState.selectedSeminarId, { keepView: true }).catch(() => {});
    }
  }, 160);
});

document.querySelectorAll("[data-status-filter]").forEach((btn) => {
  btn.addEventListener("click", () => {
    adminState.partFilter.status = btn.dataset.statusFilter || "ALL";
    syncFilterButtonsUi();
    if (adminState.selectedSeminarId) {
      loadParticipantsData(adminState.selectedSeminarId, { keepView: true }).catch(() => {});
    }
  });
});

document.getElementById("btn-part-reset-filter")?.addEventListener("click", () => {
  adminState.partFilter = { q: "", status: "ALL" };
  const inp = document.getElementById("part-search-input");
  if (inp) inp.value = "";
  syncFilterButtonsUi();
  if (adminState.selectedSeminarId) {
    loadParticipantsData(adminState.selectedSeminarId, { keepView: true }).catch(() => {});
  }
});

document.getElementById("btn-export-csv").addEventListener("click", async () => {
  const id = adminState.selectedSeminarId;
  if (!id) return;
  const qs = buildParticipantFilterQuery();
  const res = await apiFetch(`/api/admin/seminars/${id}/participants.csv${qs}`);
  if (!res.ok) return;
  const blob = await res.blob();
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `daftar_hadir_seminar_${id}.csv`;
  a.click();
  URL.revokeObjectURL(a.href);
  showToast("Daftar hadir format CSV berhasil diunduh!");
});

document.getElementById("btn-export-excel")?.addEventListener("click", async () => {
  const id = adminState.selectedSeminarId;
  if (!id) return;
  const qs = buildParticipantFilterQuery();
  const res = await apiFetch(`/api/admin/seminars/${id}/participants.xls${qs}`);
  if (!res.ok) return;
  const blob = await res.blob();
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `daftar_hadir_seminar_${id}.xls`;
  a.click();
  URL.revokeObjectURL(a.href);
  showToast("Daftar hadir format Excel (.xls) berhasil diunduh!");
});

document.getElementById("btn-toggle-lpj").addEventListener("click", async () => {
  const drawer = document.getElementById("lpj-drawer");
  if (drawer.hidden && adminState.selectedSeminarId) {
    const res = await apiFetch(`/api/admin/seminars/${adminState.selectedSeminarId}/generate-lpj`, { method: "POST" });
    if (res.ok) {
      const data = await res.json();
      adminState.lastLpjDraft = data.lpj_draft || "";
      document.getElementById("lpj-content").textContent = adminState.lastLpjDraft;
    }
  }
  drawer.hidden = !drawer.hidden;
});

document.getElementById("btn-regen-lpj")?.addEventListener("click", async () => {
  if (!adminState.selectedSeminarId) return;
  const res = await apiFetch(`/api/admin/seminars/${adminState.selectedSeminarId}/generate-lpj`, { method: "POST" });
  const data = await res.json();
  if (res.ok) {
    adminState.lastLpjDraft = data.lpj_draft || "";
    document.getElementById("lpj-content").textContent = adminState.lastLpjDraft;
    showToast(data.message);
  }
});

document.getElementById("btn-copy-lpj").addEventListener("click", async (e) => {
  if (!adminState.lastLpjDraft) return;
  await navigator.clipboard.writeText(adminState.lastLpjDraft).catch(() => {});
  flashCopyButton(e.currentTarget, "LPJ Tersalin ✓");
  showToast("Draft AI LPJ disalin ke clipboard!");
});

document.getElementById("btn-download-lpj")?.addEventListener("click", () => {
  if (!adminState.lastLpjDraft) return;
  const blob = new Blob([adminState.lastLpjDraft], { type: "text/plain;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `AI_LPJ_Seminar_${adminState.selectedSeminarId || "Presensio"}.txt`;
  a.click();
  URL.revokeObjectURL(a.href);
  showToast("Draft AI LPJ (.txt) berhasil diunduh!");
});

// --- US-06: SMART OCR NOTA PENGELUARAN ---
document.getElementById("btn-ocr-receipt")?.addEventListener("click", () => {
  document.getElementById("ocr-receipt-file")?.click();
});

document.getElementById("ocr-receipt-file")?.addEventListener("change", async (e) => {
  const file = e.target.files?.[0];
  e.target.value = "";
  if (!file) return;
  const statusEl = document.getElementById("ocr-receipt-status");
  const btn = document.getElementById("btn-ocr-receipt");
  btn.disabled = true;
  btn.textContent = "Memindai Nota OCR...";
  statusEl.className = "alert alert-warning";
  statusEl.textContent = "Smart OCR AI sedang membaca teks & total biaya dari foto nota...";
  statusEl.hidden = false;

  try {
    const imageBase64 = await fileToBase64(file);
    const res = await apiFetch("/api/ocr/extract", {
      method: "POST",
      body: JSON.stringify({ mode: "receipt", image_base64: imageBase64 }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "OCR nota gagal.");

    const ex = data.extracted || {};
    if (ex.vendor_name) document.getElementById("exp-vendor").value = ex.vendor_name;
    if (ex.expense_date) document.getElementById("exp-date").value = ex.expense_date;
    if (ex.amount_idr) document.getElementById("exp-amount").value = ex.amount_idr;
    if (ex.item_summary) document.getElementById("exp-summary").value = ex.item_summary;
    document.getElementById("exp-raw-ocr").value = data.raw_text || "";

    statusEl.className = "alert alert-success";
    statusEl.textContent = `Smart OCR Nota berhasil (${data.confidence}% confidence · ${data.engine}). Periksa lalu klik Simpan Nota ke LPJ.`;
  } catch (err) {
    statusEl.className = "alert alert-error";
    statusEl.textContent = err.message || "Gagal membaca foto nota.";
  } finally {
    btn.disabled = false;
    btn.textContent = "Scan Foto Nota (Smart OCR)";
  }
});

document.getElementById("expense-form")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!adminState.selectedSeminarId) return;
  const payload = {
    vendor_name: document.getElementById("exp-vendor").value.trim(),
    expense_date: document.getElementById("exp-date").value.trim(),
    amount_idr: Number(document.getElementById("exp-amount").value),
    item_summary: document.getElementById("exp-summary").value.trim(),
    ocr_raw_text: document.getElementById("exp-raw-ocr").value || "",
  };
  const res = await apiFetch(`/api/admin/seminars/${adminState.selectedSeminarId}/expenses`, {
    method: "POST",
    body: JSON.stringify(payload),
  });
  const data = await res.json();
  if (!res.ok) {
    showToast(data.error || "Gagal menyimpan nota.");
    return;
  }
  document.getElementById("expense-form").reset();
  adminState.lastLpjDraft = data.lpj_draft || adminState.lastLpjDraft;
  document.getElementById("lpj-content").textContent = adminState.lastLpjDraft;
  await openParticipants(adminState.selectedSeminarId);
  showToast(data.message);
});

document.getElementById("expenses-tbody")?.addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-del-expense]");
  if (!btn) return;
  const expId = Number(btn.dataset.delExpense);
  const res = await apiFetch(`/api/admin/expenses/${expId}`, { method: "DELETE" });
  if (res.ok) {
    await openParticipants(adminState.selectedSeminarId);
    showToast("Nota pengeluaran dihapus.");
  }
});

document.getElementById("btn-fs-close").addEventListener("click", () => {
  closeAnimatedModal(document.getElementById("fullscreen-qr-modal"));
});

document.getElementById("btn-fs-regen").addEventListener("click", () => {
  const s = getSelectedSeminar();
  if (s) regenerateQr(s.id);
});

// --- MULTI-TENANT ORG SETTINGS, TEAM RBAC, BILLING & UU PDP PURGE ---
function syncOrgRoleHeaderUi() {
  const org = adminState.organization;
  const admin = adminState.admin;
  const pill = document.getElementById("admin-org-pill");
  if (pill && org) {
    const planLabel = org.plan === "PREMIUM" ? "Premium" : "Gratis";
    const roleLabel = admin?.role === "PANITIA" ? "Panitia" : "Owner";
    pill.textContent = `${org.name} (${planLabel}, ${roleLabel})`;
    pill.className = `status-tag admin-org-link ${org.plan === "PREMIUM" ? "is-open" : "pill-terdaftar"}`;
    if (pill.tagName === "A") {
      pill.href = org.slug ? `/org/${encodeURIComponent(org.slug)}` : "/events";
    }
  }
}

function showInlineStatus(id, kind, msg) {
  const el = document.getElementById(id);
  if (!el) return;
  el.className = `alert ${kind === "success" ? "alert-success" : "alert-error"}`;
  el.textContent = msg;
  el.hidden = false;
}

function formatRupiah(num) {
  return `Rp ${Number(num || 0).toLocaleString("id-ID")}`;
}

async function loadSettingsView() {
  const [orgRes, teamRes] = await Promise.all([apiFetch("/api/admin/organization"), apiFetch("/api/admin/team")]);
  if (orgRes.ok) {
    const data = await orgRes.json();
    adminState.organization = data.organization;
    adminState.planConfig = data.plan_config;
    adminState.usage = data.usage;
    syncOrgRoleHeaderUi();
    renderOrgSettings(data);
  }
  if (teamRes.ok) {
    const tData = await teamRes.json();
    renderTeamTable(tData);
  }
}

function renderOrgSettings(data) {
  const org = data.organization;
  const isOwner = (data.role || adminState.admin?.role) === "OWNER";
  const isPremium = org?.plan === "PREMIUM";

  const roleBadge = document.getElementById("settings-role-badge");
  if (roleBadge) {
    roleBadge.textContent = isOwner ? "Peran: Owner (Akses Penuh)" : "Peran: Panitia (Hanya Baca)";
    roleBadge.className = `status-tag ${isOwner ? "is-open" : "pill-terdaftar"}`;
  }

  const copyOrgBtn = document.getElementById("btn-copy-org-portal");
  if (copyOrgBtn && org?.slug) {
    copyOrgBtn.dataset.orgSlug = org.slug;
    copyOrgBtn.onclick = async () => {
      const shareUrl = `${window.location.origin}/org/${encodeURIComponent(org.slug)}`;
      try {
        await navigator.clipboard.writeText(shareUrl);
        showToast(`Portal organisasi disalin: /org/${org.slug}`);
      } catch {
        window.prompt("Salin tautan portal organisasi:", shareUrl);
      }
    };
  }

  const brandBadge = document.getElementById("branding-plan-badge");
  if (brandBadge) {
    brandBadge.textContent = isPremium ? "Aktif (Premium)" : "Terkunci (Paket Gratis)";
    brandBadge.className = `status-tag ${isPremium ? "is-open" : "pill-terdaftar"}`;
  }

  const nameInp = document.getElementById("org-name-input");
  const retInp = document.getElementById("org-retention-days");
  const dpoInp = document.getElementById("org-dpo-email");
  const sigNameInp = document.getElementById("org-signer-name");
  const sigTitleInp = document.getElementById("org-signer-title");
  if (nameInp) nameInp.value = org.name || "";
  if (retInp) retInp.value = String(org.retention_days || 90);
  if (dpoInp) dpoInp.value = org.dpo_email || "";
  if (sigNameInp) sigNameInp.value = org.cert_signer_name || "";
  if (sigTitleInp) sigTitleInp.value = org.cert_signer_title || "";

  adminState.pendingLogoData = undefined;
  adminState.pendingSigData = undefined;
  adminState.clearLogoFlag = false;
  adminState.clearSigFlag = false;

  const logoWrap = document.getElementById("org-logo-preview-wrap");
  const logoImg = document.getElementById("org-logo-preview");
  if (logoWrap && logoImg) {
    if (org.cert_logo_data) {
      logoImg.src = org.cert_logo_data;
      logoWrap.hidden = false;
    } else {
      logoWrap.hidden = true;
    }
  }

  const sigWrap = document.getElementById("org-sig-preview-wrap");
  const sigImg = document.getElementById("org-sig-preview");
  if (sigWrap && sigImg) {
    if (org.cert_signature_data) {
      sigImg.src = org.cert_signature_data;
      sigWrap.hidden = false;
    } else {
      sigWrap.hidden = true;
    }
  }

  const form = document.getElementById("org-settings-form");
  if (form) {
    form.querySelectorAll("input, button").forEach((el) => {
      el.disabled = !isOwner;
    });
  }
}

function renderTeamTable(data) {
  const isOwner = (data.role || adminState.admin?.role) === "OWNER";
  const members = data.members || [];
  const badge = document.getElementById("team-count-badge");
  if (badge) {
    badge.textContent = `${Math.max(1, members.length)} / ${data.max_team_members} akun`;
  }
  const addForm = document.getElementById("team-add-form");
  if (addForm) {
    addForm.hidden = !isOwner;
  }

  const tbody = document.getElementById("team-tbody");
  if (!tbody) return;
  if (!members.length) {
    tbody.innerHTML = `<tr><td colspan="3" class="cell-sub">Akun Owner default aktif. Tambahkan akun Panitia untuk delegasi check-in.</td></tr>`;
    return;
  }
  tbody.innerHTML = members
    .map((m) => {
      const isSelf = adminState.admin?.id && m.id === adminState.admin.id;
      const delBtn =
        isOwner && !isSelf
          ? `<button type="button" class="btn btn-stock btn-compact" data-del-member="${m.id}">Cabut</button>`
          : `<span class="cell-sub">${isSelf ? "Anda" : "Aktif"}</span>`;
      return `
        <tr>
          <td>
            <strong>${escapeHtml(m.full_name)}</strong>
            <div class="cell-sub mono">${escapeHtml(m.email)}</div>
          </td>
          <td><span class="status-tag ${m.role === "OWNER" ? "is-open" : "pill-terdaftar"}">${escapeHtml(m.role)}</span></td>
          <td>${delBtn}</td>
        </tr>
      `;
    })
    .join("");
}

document.getElementById("org-logo-file")?.addEventListener("change", async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  const dataUrl = await fileToBase64(file);
  adminState.pendingLogoData = dataUrl;
  adminState.clearLogoFlag = false;
  const img = document.getElementById("org-logo-preview");
  const wrap = document.getElementById("org-logo-preview-wrap");
  if (img) img.src = dataUrl;
  if (wrap) wrap.hidden = false;
});

document.getElementById("org-sig-file")?.addEventListener("change", async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  const dataUrl = await fileToBase64(file);
  adminState.pendingSigData = dataUrl;
  adminState.clearSigFlag = false;
  const img = document.getElementById("org-sig-preview");
  const wrap = document.getElementById("org-sig-preview-wrap");
  if (img) img.src = dataUrl;
  if (wrap) wrap.hidden = false;
});

document.getElementById("btn-clear-org-logo")?.addEventListener("click", () => {
  adminState.pendingLogoData = undefined;
  adminState.clearLogoFlag = true;
  const wrap = document.getElementById("org-logo-preview-wrap");
  if (wrap) wrap.hidden = true;
});

document.getElementById("btn-clear-org-sig")?.addEventListener("click", () => {
  adminState.pendingSigData = undefined;
  adminState.clearSigFlag = true;
  const wrap = document.getElementById("org-sig-preview-wrap");
  if (wrap) wrap.hidden = true;
});

document.getElementById("org-settings-form")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const payload = {
    name: document.getElementById("org-name-input")?.value.trim() || "",
    retention_days: Number(document.getElementById("org-retention-days")?.value || 90),
    dpo_email: document.getElementById("org-dpo-email")?.value.trim() || "",
    cert_signer_name: document.getElementById("org-signer-name")?.value.trim() || "",
    cert_signer_title: document.getElementById("org-signer-title")?.value.trim() || "",
  };
  if (adminState.clearLogoFlag) payload.clear_cert_logo = true;
  else if (adminState.pendingLogoData) payload.cert_logo_data = adminState.pendingLogoData;
  if (adminState.clearSigFlag) payload.clear_cert_signature = true;
  else if (adminState.pendingSigData) payload.cert_signature_data = adminState.pendingSigData;

  const res = await apiFetch("/api/admin/organization", {
    method: "PUT",
    body: JSON.stringify(payload),
  });
  const data = await res.json();
  if (!res.ok) {
    showInlineStatus("org-settings-alert", "error", data.error || "Gagal menyimpan pengaturan organisasi.");
    return;
  }
  adminState.organization = data.organization;
  syncOrgRoleHeaderUi();
  renderOrgSettings({ ...data, role: adminState.admin?.role });
  showInlineStatus("org-settings-alert", "success", data.message);
  showToast(data.message);
});

document.getElementById("team-add-form")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const payload = {
    full_name: document.getElementById("team-full-name")?.value.trim() || "",
    email: document.getElementById("team-email")?.value.trim() || "",
    password: document.getElementById("team-password")?.value || "",
    role: document.getElementById("team-role")?.value || "PANITIA",
  };
  const res = await apiFetch("/api/admin/team", {
    method: "POST",
    body: JSON.stringify(payload),
  });
  const data = await res.json();
  if (!res.ok) {
    showInlineStatus("team-alert", "error", data.error || "Gagal menambah anggota tim.");
    return;
  }
  document.getElementById("team-add-form")?.reset();
  showInlineStatus("team-alert", "success", data.message);
  await loadSettingsView();
  showToast(data.message);
});

document.getElementById("team-tbody")?.addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-del-member]");
  if (!btn) return;
  const userId = Number(btn.dataset.delMember);
  const res = await apiFetch(`/api/admin/team/${userId}`, { method: "DELETE" });
  const data = await res.json();
  if (!res.ok) {
    showInlineStatus("team-alert", "error", data.error || "Gagal mencabut anggota tim.");
    return;
  }
  showInlineStatus("team-alert", "success", data.message);
  await loadSettingsView();
  showToast(data.message);
});

async function loadBillingView() {
  const res = await apiFetch("/api/admin/billing");
  if (!res.ok) return;
  const data = await res.json();
  adminState.organization = data.organization;
  adminState.planConfig = data.plan_config;
  adminState.usage = data.usage;
  syncOrgRoleHeaderUi();
  renderBillingView(data);
}

function renderBillingView(data) {
  const org = data.organization;
  const cfg = data.plan_config;
  const usage = data.usage;
  const isPremium = org.plan === "PREMIUM";
  const isOwner = (data.role || adminState.admin?.role) === "OWNER";

  const pill = document.getElementById("billing-current-plan-pill");
  if (pill) {
    pill.textContent = isPremium ? `Paket Aktif: Premium (${org.billing_cycle})` : "Paket Aktif: Gratis";
    pill.className = `status-tag ${isPremium ? "is-open" : "pill-terdaftar"}`;
  }

  const ledger = document.getElementById("billing-usage-ledger");
  if (ledger) {
    const semLimit = cfg.max_active_seminars === null ? "Tanpa batas" : `${cfg.max_active_seminars} aktif`;
    const quotaLimit = cfg.max_quota_per_seminar === null ? "Tanpa batas" : `${cfg.max_quota_per_seminar} peserta`;
    ledger.innerHTML = `
      <div class="kpi-cell">
        <div class="kpi-label">Paket organisasi</div>
        <div class="kpi-value ${isPremium ? "is-paid" : ""}">${escapeHtml(cfg.name)}</div>
        <div class="kpi-subnote">${isPremium ? "Semua fitur anti-joki aktif" : "Upgrade untuk fitur penuh"}</div>
      </div>
      <div class="kpi-cell">
        <div class="kpi-label">Seminar aktif</div>
        <div class="kpi-value mono">${usage.active_seminars}</div>
        <div class="kpi-subnote">Batas paket: ${semLimit}</div>
      </div>
      <div class="kpi-cell">
        <div class="kpi-label">Batas kuota seminar</div>
        <div class="kpi-value">${quotaLimit}</div>
        <div class="kpi-subnote">Total terdaftar: ${usage.total_participants}</div>
      </div>
      <div class="kpi-cell">
        <div class="kpi-label">Akun tim aktif</div>
        <div class="kpi-value mono">${usage.team_members} / ${cfg.max_team_members}</div>
        <div class="kpi-subnote">Owner dan Panitia</div>
      </div>
    `;
  }

  const upBtn = document.getElementById("btn-upgrade-premium");
  const downBtn = document.getElementById("btn-downgrade-free");
  if (upBtn) {
    upBtn.disabled = !isOwner;
    upBtn.textContent = isPremium ? "Perpanjang / Ubah Siklus Premium" : "Aktifkan Presensio Premium";
  }
  if (downBtn) {
    downBtn.disabled = !isOwner || !isPremium;
    downBtn.textContent = !isPremium ? "Paket Sedang Aktif" : "Kembali ke Paket Gratis";
  }

  const tbody = document.getElementById("billing-invoices-tbody");
  if (tbody) {
    const invs = data.invoices || [];
    if (!invs.length) {
      tbody.innerHTML = `<tr><td colspan="6" class="cell-sub">Belum ada transaksi invoice berbayar.</td></tr>`;
    } else {
      tbody.innerHTML = invs
        .map(
          (inv) => `
          <tr>
            <td class="mono">${escapeHtml(inv.invoice_no)}</td>
            <td><strong>${escapeHtml(inv.plan)}</strong></td>
            <td>${inv.billing_cycle === "ANNUAL" ? "Tahunan" : "Bulanan"}</td>
            <td class="mono">${formatRupiah(inv.amount_idr)}</td>
            <td><span class="status-tag is-open">${escapeHtml(inv.status)}</span></td>
            <td class="cell-sub mono">${escapeHtml(inv.created_at || "")}</td>
          </tr>
        `
        )
        .join("");
    }
  }
}

document.getElementById("billing-cycle-select")?.addEventListener("change", (e) => {
  const tag = document.getElementById("billing-premium-price-tag");
  if (tag) {
    tag.textContent = e.target.value === "ANNUAL" ? "Rp 1.490.000/thn" : "Rp 149.000/bln";
  }
});

document.getElementById("btn-upgrade-premium")?.addEventListener("click", async () => {
  const cycle = document.getElementById("billing-cycle-select")?.value || "MONTHLY";
  const res = await apiFetch("/api/admin/billing/upgrade", {
    method: "POST",
    body: JSON.stringify({ billing_cycle: cycle, payment_method: "QRIS_INSTAN" }),
  });
  const data = await res.json();
  if (!res.ok) {
    showInlineStatus("billing-alert", "error", data.error || "Gagal memproses upgrade.");
    return;
  }
  showInlineStatus("billing-alert", "success", data.message);
  await loadBillingView();
  showToast(data.message);
});

document.getElementById("btn-downgrade-free")?.addEventListener("click", async () => {
  const res = await apiFetch("/api/admin/billing/downgrade", { method: "POST" });
  const data = await res.json();
  if (!res.ok) {
    showInlineStatus("billing-alert", "error", data.error || "Gagal mengubah paket.");
    return;
  }
  showInlineStatus("billing-alert", "success", data.message);
  await loadBillingView();
  showToast(data.message);
});

// UU PDP Purge Modal handlers
document.getElementById("btn-open-pdp-purge")?.addEventListener("click", () => {
  const modal = document.getElementById("pdp-purge-modal");
  if (modal) openAnimatedModal(modal, { focusSelector: "#pdp-purge-mode" });
});

document.getElementById("btn-cancel-pdp-purge")?.addEventListener("click", () => {
  closeAnimatedModal(document.getElementById("pdp-purge-modal"));
});

document.getElementById("pdp-purge-modal")?.addEventListener("click", (e) => {
  if (e.target.id === "pdp-purge-modal") closeAnimatedModal(e.currentTarget);
});

document.getElementById("btn-confirm-pdp-purge")?.addEventListener("click", async () => {
  const id = adminState.selectedSeminarId;
  if (!id) return;
  const mode = document.getElementById("pdp-purge-mode")?.value || "ANONYMIZE";
  const res = await apiFetch(`/api/admin/seminars/${id}/purge-pdp`, {
    method: "POST",
    body: JSON.stringify({ mode }),
  });
  const data = await res.json();
  closeAnimatedModal(document.getElementById("pdp-purge-modal"));
  if (!res.ok) {
    showToast(data.error || "Gagal membersihkan data UU PDP.");
    return;
  }
  await Promise.all([loadParticipantsData(id, { keepView: true }), loadOverview()]);
  showToast(data.message);
});

// --- KOTAK MASUK KONTAK & PENAWARAN KAMPUS (/contact -> /admin) ---
const INQUIRY_TOPIC_LABEL = {
  KAMPUS_INSTANSI: "Paket Kampus / Instansi",
  DEMO_PRODUK: "Jadwal Demo Produk",
  BANTUAN_TEKNIS: "Bantuan Teknis",
  KEMITRAAN: "Kemitraan & Media",
};

const INQUIRY_STATUS_META = {
  NEW: { label: "Baru", cls: "pill-terdaftar" },
  IN_PROGRESS: { label: "Diproses", cls: "" },
  RESOLVED: { label: "Selesai", cls: "is-open" },
};

function syncInquiriesBadgeUi() {
  const badge = document.getElementById("nav-inquiries-badge");
  if (!badge) return;
  const cnt = Number(adminState.inquiriesSummary?.new_count || 0);
  if (cnt > 0) {
    badge.textContent = String(cnt);
    badge.hidden = false;
  } else {
    badge.hidden = true;
  }
  requestAnimationFrame(() => adminNavSlider.sync(true));
}

async function loadInquiriesView() {
  const params = new URLSearchParams();
  if (adminState.inqFilter.status && adminState.inqFilter.status !== "ALL") {
    params.set("status", adminState.inqFilter.status);
  }
  if (adminState.inqFilter.q) {
    params.set("q", adminState.inqFilter.q);
  }
  const qs = params.toString() ? `?${params.toString()}` : "";
  const res = await apiFetch(`/api/admin/inquiries${qs}`);
  if (!res.ok) return;
  const data = await res.json();
  if (data.scope === "PLATFORM") {
    adminState.inquiriesSummary = {
      is_platform_inbox: true,
      new_count: Number(data.counts?.new_count || 0),
    };
    syncInquiriesBadgeUi();
  }
  renderInquiriesView(data);
}

function renderInquiriesView(data) {
  const isPlatform = data.scope === "PLATFORM";
  const canManage = Boolean(data.can_manage);
  const isOwner = adminState.admin?.role === "OWNER";
  const counts = data.counts || { total: 0, new_count: 0, in_progress_count: 0, resolved_count: 0 };

  const scopeBadge = document.getElementById("inquiries-scope-badge");
  if (scopeBadge) {
    scopeBadge.textContent = isPlatform ? "Inbox Resmi Platform" : "Tiket Bantuan Organisasi";
    scopeBadge.className = `status-tag ${isPlatform ? "is-open" : "pill-terdaftar"}`;
  }

  const subEl = document.getElementById("inquiries-sub");
  if (subEl) {
    subEl.textContent = isPlatform
      ? "Kelola tiket bantuan teknis, jadwal demo, dan pengajuan paket lisensi kampus dari halaman Kontak resmi."
      : "Riwayat permintaan dukungan atau penawaran paket kampus yang dikirim atas nama organisasi Anda.";
  }

  const kpiEl = document.getElementById("inquiries-kpi-grid");
  if (kpiEl) {
    kpiEl.innerHTML = `
      <div class="kpi-cell">
        <div class="kpi-label">Total permintaan</div>
        <div class="kpi-value mono">${counts.total}</div>
        <div class="kpi-note">Tercatat di sistem</div>
      </div>
      <div class="kpi-cell">
        <div class="kpi-label">Baru masuk</div>
        <div class="kpi-value val-warning mono">${counts.new_count}</div>
        <div class="kpi-note">Menunggu tindak lanjut</div>
      </div>
      <div class="kpi-cell">
        <div class="kpi-label">Sedang diproses</div>
        <div class="kpi-value val-paid mono">${counts.in_progress_count}</div>
        <div class="kpi-note">Dalam komunikasi tim</div>
      </div>
      <div class="kpi-cell">
        <div class="kpi-label">Selesai ditangani</div>
        <div class="kpi-value val-success mono">${counts.resolved_count}</div>
        <div class="kpi-note">Tiket ditutup rapi</div>
      </div>
    `;
  }

  const listEl = document.getElementById("inquiries-list");
  if (!listEl) return;
  const rows = data.inquiries || [];
  if (!rows.length) {
    listEl.innerHTML = `<p class="page-sub" style="padding:var(--space-md) 0;">Belum ada tiket kontak yang cocok dengan filter saat ini.</p>`;
    return;
  }

  listEl.innerHTML = rows
    .map((r) => {
      const st = INQUIRY_STATUS_META[r.status] || INQUIRY_STATUS_META.NEW;
      const topicLbl = INQUIRY_TOPIC_LABEL[r.inquiry_type] || r.inquiry_type;
      const waDigits = String(r.whatsapp || "").replace(/\D/g, "");
      const waNorm = waDigits.startsWith("0") ? `62${waDigits.slice(1)}` : waDigits;
      const waHref = waNorm
        ? `https://wa.me/${encodeURIComponent(waNorm)}?text=${encodeURIComponent(`Halo ${r.full_name}, menindaklanjuti tiket Presensio ${r.inquiry_code}: `)}`
        : "";
      const mailHref = `mailto:${encodeURIComponent(r.email)}?subject=${encodeURIComponent(`[Presensio ${r.inquiry_code}] Tindak Lanjut ${topicLbl}`)}`;

      return `
        <article class="inquiry-item" data-inquiry-id="${r.id}">
          <div class="inquiry-top">
            <div class="inquiry-badges">
              <span class="status-tag mono">${escapeHtml(r.inquiry_code)}</span>
              <span class="status-tag ${st.cls}">${st.label}</span>
              <span class="status-tag">${escapeHtml(topicLbl)}</span>
              ${r.estimated_participants ? `<span class="status-tag">${escapeHtml(r.estimated_participants)}</span>` : ""}
            </div>
            <span class="cell-sub mono">${escapeHtml(r.created_at || "")}</span>
          </div>

          <div class="inquiry-sender">
            ${escapeHtml(r.full_name)}${r.organization_name ? ` (${escapeHtml(r.organization_name)})` : ""}
          </div>

          <div class="inquiry-meta">
            <span>Email: <span class="mono">${escapeHtml(r.email)}</span></span>
            ${r.whatsapp ? `<span>WhatsApp: <span class="mono">${escapeHtml(r.whatsapp)}</span></span>` : ""}
          </div>

          <p class="inquiry-message">${escapeHtml(r.message)}</p>

          <div class="inquiry-actions">
            <a class="btn btn-stock btn-compact" href="${mailHref}">Balas Email</a>
            ${waHref ? `<a class="btn btn-stock btn-compact" href="${waHref}" target="_blank" rel="noopener noreferrer">Chat WhatsApp</a>` : ""}
            ${
              canManage
                ? `
              ${r.status !== "IN_PROGRESS" ? `<button type="button" class="btn btn-stock btn-compact" data-inq-action="status" data-id="${r.id}" data-status="IN_PROGRESS">Tandai Diproses</button>` : ""}
              ${r.status !== "RESOLVED" ? `<button type="button" class="btn btn-primary btn-compact" data-inq-action="status" data-id="${r.id}" data-status="RESOLVED">Tandai Selesai</button>` : ""}
              ${r.status === "RESOLVED" ? `<button type="button" class="btn btn-stock btn-compact" data-inq-action="status" data-id="${r.id}" data-status="NEW">Buka Kembali</button>` : ""}
              ${isOwner ? `<button type="button" class="btn btn-danger-ghost btn-compact" data-inq-action="delete" data-id="${r.id}">Hapus</button>` : ""}
            `
                : ""
            }
          </div>
        </article>
      `;
    })
    .join("");
}

document.getElementById("btn-refresh-inquiries")?.addEventListener("click", () => {
  loadInquiriesView().then(() => showToast("Kotak masuk diperbarui."));
});

let inqSearchTimer = null;
document.getElementById("inq-search-input")?.addEventListener("input", (e) => {
  clearTimeout(inqSearchTimer);
  inqSearchTimer = setTimeout(() => {
    adminState.inqFilter.q = e.target.value.trim();
    loadInquiriesView().catch(() => {});
  }, 200);
});

document.getElementById("inq-filter-group")?.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-inq-filter]");
  if (!btn) return;
  adminState.inqFilter.status = btn.dataset.inqFilter;
  document.querySelectorAll("[data-inq-filter]").forEach((b) => {
    b.classList.toggle("active", b === btn);
  });
  inqFilterSlider.sync();
  loadInquiriesView().catch(() => {});
});

document.getElementById("inquiries-list")?.addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-inq-action]");
  if (!btn) return;
  const id = Number(btn.dataset.id);
  const action = btn.dataset.inqAction;
  if (action === "status") {
    const nextStatus = btn.dataset.status;
    const res = await apiFetch(`/api/admin/inquiries/${id}`, {
      method: "PUT",
      body: JSON.stringify({ status: nextStatus }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      showToast(data.error || "Gagal memperbarui status tiket.");
      return;
    }
    showToast(data.message || "Status tiket diperbarui.");
    await loadInquiriesView();
  } else if (action === "delete") {
    const res = await apiFetch(`/api/admin/inquiries/${id}`, { method: "DELETE" });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      showToast(data.error || "Gagal menghapus tiket.");
      return;
    }
    showToast(data.message || "Tiket kontak dihapus.");
    await loadInquiriesView();
  }
});

// Change password inside Admin Pengaturan
document.getElementById("change-password-form")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const alertEl = document.getElementById("change-pass-alert");
  if (alertEl) alertEl.hidden = true;
  const current_password = document.getElementById("chg-current-pass")?.value || "";
  const new_password = document.getElementById("chg-new-pass")?.value || "";

  const btn = document.getElementById("btn-change-pass");
  if (btn) {
    btn.disabled = true;
    btn.textContent = "Menyimpan…";
  }
  try {
    const res = await apiFetch("/api/admin/change-password", {
      method: "POST",
      body: JSON.stringify({ current_password, new_password }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      showInlineStatus("change-pass-alert", "error", data.error || "Gagal mengubah kata sandi.");
      return;
    }
    showInlineStatus("change-pass-alert", "success", data.message || "Kata sandi berhasil diperbarui.");
    e.target.reset();
    showToast(data.message || "Kata sandi berhasil diperbarui.");
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = "Perbarui Kata Sandi";
    }
  }
});

// Boot session check
(async function boot() {
  try {
    const res = await apiFetch("/api/admin/me");
    if (res.ok) {
      const meData = await res.json();
      adminState.admin = meData.admin || null;
      adminState.organization = meData.organization || null;
      adminState.planConfig = meData.plan_config || null;
      adminState.usage = meData.usage || null;
      showApp();
      await loadOverview();
      const hash = window.location.hash.replace("#", "").toLowerCase();
      if (hash === "billing") {
        await switchAdminTabInstant("billing", () => loadBillingView());
      } else if (hash === "settings") {
        await switchAdminTabInstant("settings", () => loadSettingsView());
      } else if (hash === "inquiries") {
        await switchAdminTabInstant("inquiries", () => loadInquiriesView());
      } else {
        showAdminView("dashboard");
      }
      startLiveQrLoop();
      return;
    }
  } catch {
    // not logged in
  }
  showLogin();
})();
