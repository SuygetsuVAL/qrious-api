import { createGrooveIndicator } from "/motion.js?v=prem4";

(() => {
  const form = document.getElementById("contact-form");
  const submitBtn = document.getElementById("contact-submit-btn");
  const feedback = document.getElementById("contact-feedback");
  const topNav = document.getElementById("mkt-top-nav");

  if (topNav) {
    const activeLink = topNav.querySelector(".mkt-link.active");
    activeLink?.scrollIntoView?.({ inline: "nearest", block: "nearest" });
    const topNavSlider = createGrooveIndicator(topNav, ".mkt-link.active");
    topNav.classList.add("has-slider");
    requestAnimationFrame(() => topNavSlider.sync(true));
  }

  function showError(msg) {
    feedback.className = "form-feedback is-error";
    feedback.textContent = msg;
    feedback.hidden = false;
  }

  function showSuccess(code, msg) {
    feedback.className = "contact-ticket-box";
    feedback.innerHTML = "";
    const strong = document.createElement("span");
    strong.className = "contact-ticket-code";
    strong.textContent = `Nomor Tiket: ${code}`;
    const desc = document.createElement("span");
    desc.textContent = msg;
    feedback.appendChild(strong);
    feedback.appendChild(desc);
    feedback.hidden = false;
  }

  // Pre-select topic from query param ?topic=KAMPUS_INSTANSI
  const topicParam = new URLSearchParams(window.location.search).get("topic");
  if (topicParam) {
    const sel = document.getElementById("contact-type");
    if (sel && Array.from(sel.options).some((o) => o.value === topicParam.toUpperCase())) {
      sel.value = topicParam.toUpperCase();
    }
  }

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    feedback.hidden = true;

    const payload = {
      inquiry_type: document.getElementById("contact-type").value,
      full_name: document.getElementById("contact-name").value.trim(),
      organization_name: document.getElementById("contact-org").value.trim(),
      email: document.getElementById("contact-email").value.trim(),
      whatsapp: document.getElementById("contact-wa").value.trim(),
      estimated_participants: document.getElementById("contact-scale").value,
      message: document.getElementById("contact-message").value.trim(),
      contact_consent: document.getElementById("contact-consent").checked,
    };

    submitBtn.disabled = true;
    submitBtn.textContent = "Mengirim...";
    try {
      const resp = await fetch("/api/contact", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        const firstField = data.fields ? Object.values(data.fields)[0] : "";
        showError(firstField || data.error || "Gagal mengirim permintaan kontak.");
        return;
      }
      showSuccess(data.inquiry_code, data.message);
      form.reset();
    } catch {
      showError("Tidak dapat terhubung ke server. Coba beberapa saat lagi.");
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = "Kirim Permintaan";
    }
  });
})();
