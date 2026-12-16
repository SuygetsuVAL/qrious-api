import { createGrooveIndicator, triggerViewTransition } from "./motion.js?v=prem6";

const tabRegister = document.getElementById("tab-register");
const tabLogin = document.getElementById("tab-login");
const tabsWrap = document.querySelector(".auth-tabs");
const regForm = document.getElementById("org-register-form");
const loginForm = document.getElementById("org-login-form");
const forgotPanel = document.getElementById("forgot-reset-panel");
const btnToggleForgot = document.getElementById("btn-toggle-forgot");
const heading = document.getElementById("auth-form-heading");
const alertBox = document.getElementById("auth-alert");

const authSlider = createGrooveIndicator(tabsWrap, ".auth-tab.active");
if (tabsWrap) {
  tabsWrap.classList.add("has-slider");
}

function showAlert(kind, msg) {
  if (!alertBox) return;
  alertBox.className = `alert ${kind === "success" ? "alert-success" : "alert-error"}`;
  alertBox.textContent = msg;
  alertBox.hidden = false;
}

function clearAlert() {
  if (alertBox) alertBox.hidden = true;
}

function clearFieldErrors() {
  document.querySelectorAll(".field-error").forEach((el) => {
    el.textContent = "";
  });
}

let currentAuthMode = null;

function setMode(mode, { animate = true } = {}) {
  clearAlert();
  clearFieldErrors();
  const isLogin = mode === "login";
  const dir = currentAuthMode && currentAuthMode !== mode ? (isLogin ? "forward" : "back") : "neutral";
  currentAuthMode = mode;

  tabRegister?.classList.toggle("active", !isLogin);
  tabRegister?.setAttribute("aria-selected", String(!isLogin));
  tabLogin?.classList.toggle("active", isLogin);
  tabLogin?.setAttribute("aria-selected", String(isLogin));
  authSlider.sync(!animate);

  if (regForm) regForm.hidden = isLogin;
  if (loginForm) loginForm.hidden = !isLogin;
  if (!isLogin && forgotPanel) forgotPanel.hidden = true;
  const activeForm = isLogin ? loginForm : regForm;
  if (animate && activeForm) {
    triggerViewTransition(activeForm, dir);
  }
  if (heading) {
    heading.textContent = isLogin ? "Masuk ke panel organisasi" : "Buat akun organisasi baru";
  }
}

tabRegister?.addEventListener("click", () => setMode("register", { animate: true }));
tabLogin?.addEventListener("click", () => setMode("login", { animate: true }));

// Inline blur validation per UI/UX Pro Max forms guidance
document.getElementById("reg-email")?.addEventListener("blur", (e) => {
  const val = e.target.value.trim();
  const errEl = document.getElementById("err-email");
  if (errEl) {
    errEl.textContent = val && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(val) ? "Format email organisasi tidak valid." : "";
  }
});

document.getElementById("reg-password")?.addEventListener("blur", (e) => {
  const val = e.target.value;
  const errEl = document.getElementById("err-password");
  if (errEl) {
    errEl.textContent = val && val.length < 8 ? "Kata sandi minimal 8 karakter." : "";
  }
});

regForm?.addEventListener("submit", async (e) => {
  e.preventDefault();
  clearAlert();
  clearFieldErrors();

  const payload = {
    org_name: document.getElementById("reg-org-name")?.value.trim() || "",
    full_name: document.getElementById("reg-full-name")?.value.trim() || "",
    email: document.getElementById("reg-email")?.value.trim() || "",
    password: document.getElementById("reg-password")?.value || "",
    plan: document.getElementById("reg-plan")?.value || "FREE",
    pdp_consent: Boolean(document.getElementById("reg-pdp-consent")?.checked),
  };

  if (!payload.pdp_consent) {
    const errEl = document.getElementById("err-pdp_consent");
    if (errEl) errEl.textContent = "Centang persetujuan Kebijakan Privasi & Syarat Layanan terlebih dahulu.";
    showAlert("error", "Anda wajib menyetujui Kebijakan Privasi (UU PDP) dan Syarat Layanan.");
    return;
  }

  const btn = document.getElementById("btn-org-register");
  if (btn) {
    btn.disabled = true;
    btn.textContent = "Membuat organisasi…";
  }
  try {
    const res = await fetch("/api/auth/register-org", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok) {
      if (data.fields) {
        Object.entries(data.fields).forEach(([k, v]) => {
          const el = document.getElementById(`err-${k}`);
          if (el) el.textContent = v;
        });
      }
      showAlert("error", data.error || "Pendaftaran organisasi gagal.");
      return;
    }

    showAlert("success", data.message || "Organisasi berhasil dibuat! Mengarahkan ke dashboard…");
    const targetHash = data.next_tab === "billing" ? "#billing" : "";
    setTimeout(() => {
      window.location.href = `/admin${targetHash}`;
    }, 450);
  } catch {
    showAlert("error", "Tidak dapat menghubungi server. Periksa koneksi Anda.");
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = "Buat Akun Organisasi";
    }
  }
});

loginForm?.addEventListener("submit", async (e) => {
  e.preventDefault();
  clearAlert();

  const email = document.getElementById("login-identifier")?.value.trim() || "";
  const password = document.getElementById("login-password")?.value || "";
  if (!email || !password) {
    showAlert("error", "Masukkan email/username dan kata sandi penyelenggara.");
    return;
  }

  const btn = document.getElementById("btn-org-login");
  if (btn) {
    btn.disabled = true;
    btn.textContent = "Memverifikasi…";
  }
  try {
    const res = await fetch("/api/admin/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({ email, password }),
    });
    const data = await res.json();
    if (!res.ok) {
      showAlert("error", data.error || "Login gagal.");
      return;
    }
    showAlert("success", data.message || "Berhasil masuk! Membuka dashboard…");
    setTimeout(() => {
      window.location.href = "/admin";
    }, 300);
  } catch {
    showAlert("error", "Gagal menghubungi server.");
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = "Masuk ke Dashboard";
    }
  }
});

// Auto-select mode, plan & forgot/reset query params from URL
const params = new URLSearchParams(window.location.search);
const wantsForgot = params.get("forgot") === "1" || Boolean(params.get("reset"));
const isLoginRoute = window.location.pathname.includes("login") || window.location.pathname.includes("masuk") || wantsForgot;
setMode(isLoginRoute ? "login" : "register", { animate: false });
requestAnimationFrame(() => authSlider.sync(true));

if (wantsForgot && forgotPanel) {
  forgotPanel.hidden = false;
  const tok = params.get("reset");
  if (tok) {
    const inp = document.getElementById("reset-token-input");
    if (inp) inp.value = tok;
  }
}

btnToggleForgot?.addEventListener("click", () => {
  if (!forgotPanel) return;
  forgotPanel.hidden = !forgotPanel.hidden;
  if (!forgotPanel.hidden) {
    document.getElementById("forgot-email")?.focus();
  }
});

document.getElementById("forgot-request-form")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  clearAlert();
  const email = document.getElementById("forgot-email")?.value.trim() || "";
  const btn = document.getElementById("btn-req-reset");
  if (btn) {
    btn.disabled = true;
    btn.textContent = "Memproses…";
  }
  try {
    const res = await fetch("/api/auth/forgot-password", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      showAlert("error", data.error || "Permintaan reset kata sandi gagal.");
      return;
    }
    if (data.demo_reset_token) {
      const inp = document.getElementById("reset-token-input");
      if (inp) inp.value = data.demo_reset_token;
      showAlert("success", `${data.message} (Token Demo: ${data.demo_reset_token})`);
    } else {
      showAlert("success", data.message);
    }
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = "Kirim Token Reset";
    }
  }
});

document.getElementById("reset-confirm-form")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  clearAlert();
  const token = document.getElementById("reset-token-input")?.value.trim() || "";
  const new_password = document.getElementById("reset-new-password")?.value || "";
  const btn = document.getElementById("btn-confirm-reset");
  if (btn) {
    btn.disabled = true;
    btn.textContent = "Menyimpan…";
  }
  try {
    const res = await fetch("/api/auth/reset-password", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token, new_password }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      showAlert("error", data.error || "Reset kata sandi gagal.");
      return;
    }
    showAlert("success", data.message);
    if (forgotPanel) forgotPanel.hidden = true;
    document.getElementById("login-password")?.focus();
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = "Simpan Kata Sandi Baru";
    }
  }
});

const planParam = String(params.get("plan") || "").toUpperCase();
const planSelect = document.getElementById("reg-plan");
if (planSelect && (planParam === "FREE" || planParam === "PREMIUM")) {
  planSelect.value = planParam;
}
