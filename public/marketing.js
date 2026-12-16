import { animateCountUp, createGrooveIndicator, prefersReducedMotion, pulseQrSwap } from "./motion.js?v=prem6";

// Pressed-groove topbar sliding cotton pill (identical to Portal Peserta & Dashboard)
const topNavTrack = document.getElementById("mkt-top-nav");
const topNavSlider = createGrooveIndicator(topNavTrack, ".mkt-link.active");
if (topNavTrack) {
  topNavTrack.classList.add("has-slider");
  requestAnimationFrame(() => topNavSlider.sync(true));

  const sectionLinks = [...topNavTrack.querySelectorAll(".mkt-link[data-section]")];
  const setActiveNavSection = (key) => {
    sectionLinks.forEach((a) => {
      const match = a.dataset.section === key;
      a.classList.toggle("active", match);
      if (match) a.setAttribute("aria-current", "page");
      else a.removeAttribute("aria-current");
    });
    topNavSlider.sync();
  };

  sectionLinks.forEach((a) => {
    a.addEventListener("click", () => {
      if (a.dataset.section) setActiveNavSection(a.dataset.section);
    });
  });

  const fiturEl = document.getElementById("fitur");
  const hargaEl = document.getElementById("paket-harga");
  if (fiturEl && hargaEl) {
    let scrollTick = false;
    window.addEventListener(
      "scroll",
      () => {
        if (scrollTick) return;
        scrollTick = true;
        requestAnimationFrame(() => {
          scrollTick = false;
          const y = window.scrollY + 180;
          if (y >= hargaEl.offsetTop) setActiveNavSection("paket-harga");
          else if (y >= fiturEl.offsetTop) setActiveNavSection("fitur");
          else setActiveNavSection("top");
        });
      },
      { passive: true }
    );
  }
}

const priceEl = document.getElementById("premium-price-display");
if (priceEl && priceEl.dataset.numVal === undefined) {
  priceEl.dataset.numVal = "149000";
}
const periodEl = document.getElementById("premium-period-display");
const noteEl = document.getElementById("premium-saving-note");
const ctaEl = document.getElementById("btn-choose-premium");
const toggleWrap = document.getElementById("landing-billing-toggle");
const toggleBtns = document.querySelectorAll("[data-cycle]");

const billingSlider = createGrooveIndicator(toggleWrap, ".toggle-btn.active");
if (toggleWrap) {
  toggleWrap.classList.add("has-slider");
  requestAnimationFrame(() => billingSlider.sync(true));
}

function flashElement(el) {
  if (!el) return;
  el.classList.remove("price-swap-flash");
  void el.offsetWidth;
  el.classList.add("price-swap-flash");
}

function formatRp(n) {
  return `Rp ${Math.round(n).toLocaleString("id-ID")}`;
}

let currentCycle = "MONTHLY";

function setBillingCycle(cycle, { animate = true } = {}) {
  const isAnnual = cycle === "ANNUAL";
  const changed = cycle !== currentCycle;
  currentCycle = cycle;

  toggleBtns.forEach((btn) => {
    const active = btn.dataset.cycle === cycle;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-pressed", String(active));
  });
  billingSlider.sync(!animate);

  const targetPrice = isAnnual ? 1490000 : 149000;
  if (priceEl) {
    if (animate && changed && !prefersReducedMotion()) {
      animateCountUp(priceEl, targetPrice, {
        duration: 280,
        format: (v) => formatRp(v),
      });
    } else {
      priceEl.textContent = formatRp(targetPrice);
      if (changed) flashElement(priceEl);
    }
  }
  if (periodEl) {
    periodEl.textContent = isAnnual ? "/ tahun" : "/ bulan";
    if (changed) flashElement(periodEl);
  }
  if (noteEl) {
    noteEl.textContent = isAnnual
      ? "Setara Rp 124.167/bulan (hemat Rp 298.000 dibanding penagihan bulanan)."
      : "Fleksibel bulanan, atau Rp 1.490.000/tahun (hemat 17%).";
    if (changed) flashElement(noteEl);
  }
  if (ctaEl) {
    ctaEl.href = `/organizer/register?plan=PREMIUM&cycle=${cycle}`;
  }
}

toggleBtns.forEach((btn) => {
  btn.addEventListener("click", () => setBillingCycle(btn.dataset.cycle, { animate: true }));
});

// Live 10-second QR specimen pulse + GPU scaleX countdown bar on the hero projector (Gate 18 pause-safe)
const heroStage = document.getElementById("hero-projector-stage");
const heroQrImg = document.getElementById("hero-qr-img");
const heroTimer = document.getElementById("hero-slot-timer");
const heroBar = document.getElementById("hero-timer-bar");
const heroPauseBtn = document.getElementById("btn-hero-qr-pause");

let heroManualPaused = prefersReducedMotion();
let heroHoverPaused = false;

function syncHeroPauseButton() {
  if (!heroPauseBtn) return;
  heroPauseBtn.setAttribute("aria-pressed", String(heroManualPaused));
  heroPauseBtn.textContent = heroManualPaused ? "Lanjutkan Rotasi" : "Jeda Rotasi";
}

if (heroStage && heroQrImg && heroTimer) {
  syncHeroPauseButton();

  heroPauseBtn?.addEventListener("click", () => {
    heroManualPaused = !heroManualPaused;
    syncHeroPauseButton();
    if (heroManualPaused) {
      heroTimer.textContent = "Rotasi dijeda";
    } else {
      updateDemoQr();
    }
  });

  heroStage.addEventListener("mouseenter", () => {
    heroHoverPaused = true;
  });
  heroStage.addEventListener("mouseleave", () => {
    heroHoverPaused = false;
  });
  heroStage.addEventListener("focusin", () => {
    heroHoverPaused = true;
  });
  heroStage.addEventListener("focusout", (e) => {
    if (!heroStage.contains(e.relatedTarget)) {
      heroHoverPaused = false;
    }
  });
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && !heroManualPaused) updateDemoQr();
  });

  function updateDemoQr() {
    if (document.hidden || heroManualPaused || heroHoverPaused) {
      if (heroManualPaused) {
        heroTimer.textContent = "Rotasi dijeda";
      }
      return;
    }
    const now = Date.now();
    const slot = Math.floor(now / 10000);
    const msIntoSlot = now % 10000;
    const remSec = Math.max(1, Math.ceil((10000 - msIntoSlot) / 1000));
    const ratio = Math.max(0.04, (10000 - msIntoSlot) / 10000);

    heroTimer.textContent = `Rotasi dalam ${remSec} dtk`;
    if (heroBar) {
      heroBar.style.transform = `scaleX(${ratio.toFixed(3)})`;
    }
    if (heroQrImg.dataset.slot !== String(slot)) {
      const hadPrev = Boolean(heroQrImg.dataset.slot);
      heroQrImg.dataset.slot = String(slot);
      heroQrImg.src = `/api/qr?text=${encodeURIComponent(`PRESENSIO.${slot}`)}`;
      if (hadPrev) pulseQrSwap(heroQrImg);
    }
  }
  updateDemoQr();
  setInterval(updateDemoQr, 250);
}

// Interactive Hero Anti-Joki Geofence & Token Simulator
const simInBtn = document.getElementById("btn-sim-in-area");
const simOutBtn = document.getElementById("btn-sim-out-area");
const simResultEl = document.getElementById("hero-sim-result");

function runHeroSimulator(mode) {
  if (!simResultEl) return;
  const isInside = mode === "in";
  simInBtn?.classList.toggle("is-active-ok", isInside);
  simOutBtn?.classList.toggle("is-active-err", !isInside);

  simResultEl.className = `stage-sim-result ${isInside ? "is-ok" : "is-err"}`;
  simResultEl.textContent = isInside
    ? "200 HADIR: QR slot aktif valid, jarak GPS 42m di dalam radius 100m, perangkat dikunci, e-sertifikat terkirim."
    : "403 OUT_OF_RANGE: Jarak 1.840m melampaui radius 100m. Check-in ditolak dan dicatat ke audit log panitia.";
}

simInBtn?.addEventListener("click", () => runHeroSimulator("in"));
simOutBtn?.addEventListener("click", () => runHeroSimulator("out"));

// Restrained one-shot scroll reveal (visible by default when scripting is off!)
const revealEls = [...document.querySelectorAll("[data-reveal]")];
if (revealEls.length && "IntersectionObserver" in window) {
  revealEls.forEach((el) => {
    const rect = el.getBoundingClientRect();
    if (rect.top > window.innerHeight * 0.96) {
      el.classList.add("js-reveal-pending");
      const order = Number(el.dataset.reveal || 0);
      el.style.setProperty("--reveal-delay", `${Math.min(order, 4) * 52}ms`);
    }
  });

  const io = new IntersectionObserver(
    (entries) => {
      entries.forEach((entry) => {
        if (!entry.isIntersecting) return;
        const el = entry.target;
        el.classList.remove("js-reveal-pending");
        el.classList.add("js-reveal-in");
        io.unobserve(el);
      });
    },
    { threshold: 0.12, rootMargin: "0px 0px -24px 0px" }
  );

  revealEls.forEach((el) => {
    if (el.classList.contains("js-reveal-pending")) io.observe(el);
  });
}
