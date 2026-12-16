// Presensio Motion Engine · Hallmark v2.0 + UI/UX Pro Max compliant
// Cancellable GPU-only transitions (transform + opacity), reduced-motion safe (160ms opacity crossfade via .keep-motion).

const MODAL_EXIT_MS = 195;
const MODAL_EXIT_REDUCED_MS = 125;
const modalTimers = new WeakMap();
const modalReturnFocus = new WeakMap();
const countAnimFrames = new WeakMap();
const copyTimers = new WeakMap();
const openModalsStack = [];

export function prefersReducedMotion() {
  return typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
}

/**
 * Hallmark Coral Groove Indicator:
 * Glides a cotton card inside a pressed groove using transform (translate3d + scaleX) only.
 * Never animates width or left; cancels cleanly on rapid clicks.
 */
export function createGrooveIndicator(containerEl, activeSelector = ".active") {
  if (!containerEl) return { sync: () => {} };

  containerEl.classList.add("has-groove-slider", "is-slider-instant");
  let slider = containerEl.querySelector(":scope > .groove-slider");
  if (!slider) {
    slider = document.createElement("span");
    slider.className = "groove-slider";
    slider.setAttribute("aria-hidden", "true");
    containerEl.prepend(slider);
  }

  let initialized = false;

  function sync(immediate = false) {
    const activeEl = containerEl.querySelector(activeSelector);
    if (!activeEl || activeEl.offsetWidth === 0 || containerEl.offsetParent === null) {
      slider.classList.add("is-inactive");
      return;
    }

    const baseWidth = 100;
    const x = activeEl.offsetLeft;
    const scaleX = Math.max(0.1, activeEl.offsetWidth / baseWidth);

    if (immediate || !initialized || prefersReducedMotion()) {
      containerEl.classList.add("is-slider-instant");
      slider.style.transform = `translate3d(${x}px, 0, 0) scaleX(${scaleX.toFixed(4)})`;
      slider.classList.remove("is-inactive");
      void slider.offsetWidth;
      containerEl.classList.remove("is-slider-instant");
      initialized = true;
      return;
    }

    slider.style.transform = `translate3d(${x}px, 0, 0) scaleX(${scaleX.toFixed(4)})`;
    slider.classList.remove("is-inactive");
  }

  if (typeof ResizeObserver === "function") {
    const ro = new ResizeObserver(() => sync(true));
    ro.observe(containerEl);
  }
  window.addEventListener("resize", () => sync(true), { passive: true });
  requestAnimationFrame(() => sync(true));

  return { sync };
}

/**
 * Cancellable View Entrance Transition:
 * Under normal motion: crisp directional slide + opacity (320ms --ease-out).
 * Under prefers-reduced-motion: calm 160ms opacity crossfade (.keep-motion) per Hallmark microinteractions.md.
 */
export function triggerViewTransition(el, direction = "up") {
  if (!el) return;
  const cls =
    direction === "forward" ? "view-enter-forward" : direction === "back" ? "view-enter-back" : "view-enter-up";
  el.classList.add("keep-motion");
  el.classList.remove("view-enter-up", "view-enter-forward", "view-enter-back");
  void el.offsetWidth;
  el.classList.add(cls);
}

/**
 * Once-per-render staggered card settle (42ms step, capped at 6 cards).
 */
export function staggerChildren(containerEl, selector = ":scope > *", maxStagger = 6) {
  if (!containerEl || prefersReducedMotion()) return;
  const items = containerEl.querySelectorAll(selector);
  items.forEach((item, idx) => {
    item.style.setProperty("--stagger-i", String(Math.min(idx, maxStagger)));
    item.classList.remove("stagger-item");
    void item.offsetWidth;
    item.classList.add("stagger-item");
  });
}

/**
 * Cancellable Modal Open / Close with faster exit (~63% of enter) & Escape key support.
 * Under reduced motion: collapses cleanly to 160ms in / 120ms out opacity crossfade (.keep-motion).
 */
export function openAnimatedModal(modalEl, { focusSelector = "" } = {}) {
  if (!modalEl) return;
  const prevTimer = modalTimers.get(modalEl);
  if (prevTimer) {
    clearTimeout(prevTimer);
    modalTimers.delete(modalEl);
  }

  if (document.activeElement instanceof HTMLElement && !modalEl.contains(document.activeElement)) {
    modalReturnFocus.set(modalEl, document.activeElement);
  }

  modalEl.classList.add("keep-motion");
  modalEl.classList.remove("is-closing");
  modalEl.hidden = false;

  modalEl.classList.remove("is-opening");
  void modalEl.offsetWidth;
  modalEl.classList.add("is-opening");

  const stackIdx = openModalsStack.indexOf(modalEl);
  if (stackIdx >= 0) openModalsStack.splice(stackIdx, 1);
  openModalsStack.push(modalEl);

  requestAnimationFrame(() => {
    const target =
      (focusSelector && modalEl.querySelector(focusSelector)) ||
      modalEl.querySelector('button:not([disabled]):not([aria-label="Tutup"]), a[href], input:not([disabled])') ||
      modalEl.querySelector("button:not([disabled])");
    if (target instanceof HTMLElement) {
      target.focus({ preventScroll: true });
    }
  });
}

export function closeAnimatedModal(modalEl) {
  if (!modalEl || modalEl.hidden) return;
  const prevTimer = modalTimers.get(modalEl);
  if (prevTimer) {
    clearTimeout(prevTimer);
    modalTimers.delete(modalEl);
  }

  const stackIdx = openModalsStack.indexOf(modalEl);
  if (stackIdx >= 0) openModalsStack.splice(stackIdx, 1);

  const restoreFocus = () => {
    const opener = modalReturnFocus.get(modalEl);
    modalReturnFocus.delete(modalEl);
    if (opener instanceof HTMLElement && opener.isConnected) {
      opener.focus({ preventScroll: true });
    }
  };

  modalEl.classList.add("keep-motion");
  modalEl.classList.remove("is-opening");
  modalEl.classList.add("is-closing");

  const exitDelay = prefersReducedMotion() ? MODAL_EXIT_REDUCED_MS : MODAL_EXIT_MS;
  const timer = setTimeout(() => {
    modalEl.hidden = true;
    modalEl.classList.remove("is-closing");
    modalTimers.delete(modalEl);
    restoreFocus();
  }, exitDelay);
  modalTimers.set(modalEl, timer);
}

// Single global Escape listener to close topmost animated modal
if (typeof document !== "undefined") {
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || !openModalsStack.length) return;
    const topModal = openModalsStack[openModalsStack.length - 1];
    if (topModal && !topModal.hidden) {
      e.preventDefault();
      closeAnimatedModal(topModal);
    }
  });
}

/**
 * Real-figure KPI Number Tick (Hallmark microinteractions.md § Number tick).
 */
const numberFormatter = new Intl.NumberFormat("id-ID");

export function animateCountUp(el, targetValue, { prefix = "", suffix = "", duration = 420, format = null } = {}) {
  if (!el) return;
  const nextVal = Number(targetValue) || 0;
  const renderValue =
    typeof format === "function"
      ? (val) => String(format(val))
      : (val) => `${prefix}${numberFormatter.format(val)}${suffix}`;

  const prevRaf = countAnimFrames.get(el);
  if (prevRaf) {
    cancelAnimationFrame(prevRaf);
    countAnimFrames.delete(el);
  }

  const prevVal = el.dataset.numVal !== undefined ? Number(el.dataset.numVal) : 0;
  el.dataset.numVal = String(nextVal);

  if (prefersReducedMotion() || prevVal === nextVal) {
    el.textContent = renderValue(nextVal);
    return;
  }

  const startTime = performance.now();
  const delta = nextVal - prevVal;

  function step(now) {
    const t = Math.min(1, (now - startTime) / duration);
    const eased = 1 - Math.pow(1 - t, 3);
    const current = Math.round(prevVal + delta * eased);
    el.textContent = renderValue(current);
    if (t < 1) {
      countAnimFrames.set(el, requestAnimationFrame(step));
    } else {
      el.textContent = renderValue(nextVal);
      countAnimFrames.delete(el);
    }
  }

  countAnimFrames.set(el, requestAnimationFrame(step));
}

/**
 * Copy-to-Clipboard inline button feedback (Hallmark microinteractions.md).
 */
export function flashCopyButton(btn, copiedLabel = "Tersalin ✓", durationMs = 2200) {
  if (!btn) return;
  const prev = copyTimers.get(btn);
  if (prev) clearTimeout(prev);

  if (!btn.dataset.origLabel) {
    btn.dataset.origLabel = btn.textContent.trim();
  }
  btn.textContent = copiedLabel;
  btn.dataset.state = "copied";

  const timer = setTimeout(() => {
    btn.textContent = btn.dataset.origLabel || "Salin";
    delete btn.dataset.state;
    copyTimers.delete(btn);
  }, durationMs);
  copyTimers.set(btn, timer);
}

/**
 * Crisp 10-second QR Rotation visual pulse.
 */
export function pulseQrSwap(...elements) {
  if (prefersReducedMotion()) return;
  for (const el of elements) {
    if (!el) continue;
    el.classList.remove("is-qr-rotating");
    void el.offsetWidth;
    el.classList.add("is-qr-rotating");
  }
}
