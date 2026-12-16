import { createGrooveIndicator, flashCopyButton } from "/motion.js?v=prem6";

(() => {
  const form = document.getElementById("verify-form");
  const input = document.getElementById("verify-code-input");
  const submitBtn = document.getElementById("verify-submit-btn");
  const resultCard = document.getElementById("verify-result-card");
  const topNav = document.getElementById("mkt-top-nav");

  if (topNav) {
    const activeLink = topNav.querySelector(".mkt-link.active");
    activeLink?.scrollIntoView?.({ inline: "nearest", block: "nearest" });
    const topNavSlider = createGrooveIndicator(topNav, ".mkt-link.active");
    topNav.classList.add("has-slider");
    requestAnimationFrame(() => topNavSlider.sync(true));
  }

  function escapeHtml(val) {
    return String(val ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function formatDateTime(iso) {
    if (!iso) return "-";
    try {
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return String(iso);
      return d.toLocaleString("id-ID", {
        day: "numeric",
        month: "long",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      }) + " WIB";
    } catch {
      return String(iso);
    }
  }

  function renderVerified(data) {
    const eventLink = data.seminar_slug ? `/e/${encodeURIComponent(data.seminar_slug)}` : "/events";
    const orgLink = data.org_slug ? `/org/${encodeURIComponent(data.org_slug)}` : "/events";
    const verifyUrl = `${window.location.origin}/verify/${encodeURIComponent(data.certificate_no)}`;
    const attendedDate = data.attended_at ? new Date(data.attended_at) : new Date();
    const issueYear = Number.isNaN(attendedDate.getTime()) ? new Date().getFullYear() : attendedDate.getFullYear();
    const issueMonth = Number.isNaN(attendedDate.getTime()) ? new Date().getMonth() + 1 : attendedDate.getMonth() + 1;
    const linkedinUrl =
      `https://www.linkedin.com/profile/add?startTask=CERTIFICATION_NAME` +
      `&name=${encodeURIComponent(data.seminar_title || "E-Sertifikat Seminar Presensio")}` +
      `&organizationName=${encodeURIComponent(data.seminar_organizer || data.org_name || "Presensio")}` +
      `&issueYear=${issueYear}&issueMonth=${issueMonth}` +
      `&certUrl=${encodeURIComponent(verifyUrl)}` +
      `&certId=${encodeURIComponent(data.certificate_no)}`;

    resultCard.innerHTML = `
      <div class="verify-seal-row">
        <span class="verify-seal is-valid is-stamp-reveal">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" aria-hidden="true">
            <path d="M20 6L9 17l-5-5" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
          <span>Sertifikat Terverifikasi Asli</span>
        </span>
        <span class="verify-cert-no">${escapeHtml(data.certificate_no)}</span>
      </div>

      <div class="verify-holder">
        <span class="verify-holder-label">Nama Pemegang Sertifikat (${escapeHtml(data.role || "Peserta")})</span>
        <h2 class="verify-holder-name">${escapeHtml(data.holder_name)}</h2>
      </div>

      <div class="verify-kv-grid">
        <div class="verify-kv-item">
          <span class="verify-kv-k">Judul Kegiatan</span>
          <span class="verify-kv-v">${escapeHtml(data.seminar_title)}</span>
        </div>
        <div class="verify-kv-item">
          <span class="verify-kv-k">Penyelenggara</span>
          <span class="verify-kv-v">${escapeHtml(data.seminar_organizer)}</span>
        </div>
        <div class="verify-kv-item">
          <span class="verify-kv-k">Jadwal Acara</span>
          <span class="verify-kv-v">${escapeHtml(data.seminar_date)}</span>
        </div>
        <div class="verify-kv-item">
          <span class="verify-kv-k">Lokasi Pelaksanaan</span>
          <span class="verify-kv-v">${escapeHtml(data.seminar_location)}</span>
        </div>
        <div class="verify-kv-item">
          <span class="verify-kv-k">Waktu Check-In Terverifikasi</span>
          <span class="verify-kv-v">${escapeHtml(formatDateTime(data.attended_at))}</span>
        </div>
        <div class="verify-kv-item">
          <span class="verify-kv-k">Hash Integritas</span>
          <span class="verify-kv-v mono">${escapeHtml(data.verification_hash || "-")}</span>
        </div>
      </div>

      <div class="verify-actions">
        <a class="btn btn-primary btn-compact" href="${linkedinUrl}" target="_blank" rel="noopener noreferrer">Tambahkan ke LinkedIn</a>
        <button type="button" class="btn btn-stock btn-compact" id="btn-copy-verify-link">Salin Tautan Verifikasi</button>
        <a class="btn btn-stock btn-compact" href="${eventLink}">Lihat Halaman Acara</a>
        <a class="btn btn-stock btn-compact" href="${orgLink}">Portal ${escapeHtml(data.org_name || "Penyelenggara")}</a>
      </div>

      <div class="verify-privacy-note">
        <span>${escapeHtml(data.privacy_notice || "Data pribadi sensitif dilindungi sesuai UU PDP No. 27/2022.")}</span>
      </div>
    `;
    resultCard.hidden = false;

    const copyBtn = document.getElementById("btn-copy-verify-link");
    copyBtn?.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(verifyUrl);
        flashCopyButton(copyBtn, "Tautan Tersalin ✓");
      } catch {
        window.prompt("Salin tautan verifikasi sertifikat:", verifyUrl);
      }
    });
  }

  function renderPending(data) {
    resultCard.innerHTML = `
      <div class="verify-seal-row">
        <span class="verify-seal is-pending">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
            <circle cx="12" cy="12" r="9" />
            <path d="M12 7v5l3 2" stroke-linecap="round" />
          </svg>
          <span>Sertifikat Belum Terbit</span>
        </span>
        <span class="verify-cert-no">${escapeHtml(data.certificate_no || "")}</span>
      </div>
      <p class="verify-lead">${escapeHtml(data.message || "Peserta belum tercatat hadir di sesi seminar.")}</p>
      <div class="verify-kv-grid">
        <div class="verify-kv-item">
          <span class="verify-kv-k">Kegiatan</span>
          <span class="verify-kv-v">${escapeHtml(data.seminar_title || "-")}</span>
        </div>
        <div class="verify-kv-item">
          <span class="verify-kv-k">Penyelenggara</span>
          <span class="verify-kv-v">${escapeHtml(data.seminar_organizer || "-")}</span>
        </div>
      </div>
    `;
    resultCard.hidden = false;
  }

  function renderNotFound(code, message) {
    resultCard.innerHTML = `
      <div class="verify-seal-row">
        <span class="verify-seal is-invalid">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" aria-hidden="true">
            <path d="M18 6L6 18M6 6l12 12" stroke-linecap="round" />
          </svg>
          <span>Sertifikat Tidak Ditemukan</span>
        </span>
        <span class="verify-cert-no">${escapeHtml(code)}</span>
      </div>
      <p class="verify-lead">${escapeHtml(message || "Nomor sertifikat tidak terdaftar dalam catatan resmi Presensio.")}</p>
      <p class="verify-privacy-note">Pastikan nomor yang dimasukkan sesuai dengan kode di pojok kanan atas dokumen sertifikat, atau hubungi panitia penyelenggara.</p>
    `;
    resultCard.hidden = false;
  }

  async function verifyCode(rawCode, { pushUrl = true } = {}) {
    const code = String(rawCode || "").trim().toUpperCase();
    if (!code) {
      input.focus();
      return;
    }
    input.value = code;
    submitBtn.disabled = true;
    submitBtn.textContent = "Memeriksa...";
    try {
      const resp = await fetch(`/api/certificates/verify/${encodeURIComponent(code)}`, {
        headers: { Accept: "application/json" },
      });
      const data = await resp.json().catch(() => ({}));
      if (resp.ok && data.valid && data.status === "VERIFIED") {
        renderVerified(data);
        if (pushUrl && window.history?.replaceState) {
          window.history.replaceState({}, "", `/verify/${encodeURIComponent(data.certificate_no)}`);
        }
      } else if (resp.ok && data.status === "NOT_ATTENDED") {
        renderPending(data);
      } else {
        renderNotFound(code, data.error);
      }
    } catch {
      renderNotFound(code, "Gagal menghubungi server verifikasi. Coba beberapa saat lagi.");
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = "Periksa Keaslian";
    }
  }

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    verifyCode(input.value, { pushUrl: true });
  });

  // Auto-verify if opened via /verify/:code or /verify?code=...
  const pathMatch = window.location.pathname.match(/^\/(?:verify|verifikasi)\/([^/]+)\/?$/i);
  const queryCode = new URLSearchParams(window.location.search).get("code");
  const initialCode = pathMatch ? decodeURIComponent(pathMatch[1]) : queryCode;
  if (initialCode) {
    verifyCode(initialCode, { pushUrl: false });
  }
})();
