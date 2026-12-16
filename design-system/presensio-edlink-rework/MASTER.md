# Design System Master File — Presensio Official SaaS

> **SOURCE OF TRUTH:** Synchronized with `design.md` (`Presensio Brand Blue` × `Hallmark v2.0 Stationery Craft` × `UI/UX Pro Max`).
> Check `design-system/presensio-edlink-rework/pages/[page-name].md` for page-specific overrides; otherwise strictly follow these locked system rules.

---

**Project:** Presensio (`presensio_edlink_rework`)
**Updated:** 2026-12-12
**Category:** B2B / Campus Multi-Tenant Event Attendance, Anti-Joki Verification & E-Certificate SaaS
**Design Dials:** Variance `5/10` (Structured Editorial / Stationery) | Motion `5/10` (GPU-Only Tactile Micro-Interactions) | Density `6/10` (Marketing Spacious, App Operations Balanced)
**Hallmark Target:** `0 FAIL · 0 REFLEX · 0 WARN` on `sloplint` across all public & app screens.

---

## 1. Brand Color System (OKLCH Token-Driven)

Never hardcode literal hex/RGB/OKLCH outside `public/tokens.css`. Every surface, border, and text pair passes WCAG AA (`>= 4.5:1` normal text, `>= 3:1` UI boundaries/icons).

| Role | Token | Visual Value | Usage |
|------|-------|--------------|-------|
| **Felt Desk Surface** | `--color-desk` / `--color-paper` | `oklch(95.2% 0.011 255)` | App & page ambient canvas (`felt.svg`) |
| **Pressed Groove Track** | `--color-paper-2` | `oklch(94.6% 0.012 254)` | Recessed navigation & filter tracks (`--press-groove`) |
| **Cotton Sheet** | `--color-cotton` | `oklch(99.2% 0.004 252)` | Cards, sticky navbars, active groove pills (`cotton.svg`) |
| **Primary Ink** | `--color-ink` / `--color-print` | `oklch(18.5% 0.032 260)` | Headings, primary copy |
| **Secondary Ink** | `--color-ink-2` | `oklch(34% 0.026 256)` | Supporting body copy, table rows |
| **Muted Ink** | `--color-muted` | `oklch(46% 0.024 254)` | Captions, metadata labels, input borders |
| **Royal Blue Action** | `--color-board` / `--color-board-2` | `oklch(36.5% 0.135 264)` (`#1E3A8A`) | Primary CTA buttons, active focus accents |
| **Midnight Navy Stage** | `--color-board-deep` / `--color-board-deep-2` | `oklch(19% 0.04 262)` (`#0B1324`) | QR Projector stage, scanner viewport, auth/contact aside, closing CTA band |
| **On-Board Light Ink** | `--color-board-type` / `--color-board-muted` | `oklch(98% 0.005 250)` | High-contrast text on Midnight Navy panels |
| **Sky Pulse Accent** | `--color-accent` | `oklch(68% 0.148 236)` (`#0EA5E9`) | Kinetic Ribbon logo pulse, countdown bar, scanner reticle |
| **Stamp Blue** | `--color-paid` / `--color-paid-soft` | `oklch(39% 0.142 262)` | Official serial numbers, verified organization pills |
| **Semantic Verified** | `--color-success-*` | Emerald (`156` hue) | `HADIR`, `Sertifikat Terverifikasi Asli`, live SSE |
| **Semantic Warning** | `--color-warning-*` | Amber (`78` hue) | `SCHEDULED`, `Sertifikat Belum Terbit`, sandbox notice |
| **Semantic Error** | `--color-error-*` | Crimson (`26` hue) | Geofence rejection, expired QR, destructive actions |

---

## 2. Typography & Copy Discipline

- **Display & Body Face (`--font-display`, `--font-body`):** `General Sans` (weights `400`, `500`, `600`) for all headlines, navigation, buttons, form labels, prose, and table headers.
- **Outlier Monospace (`--font-outlier` / `.mono`):** `Geist Mono` (`400`, `font-variant-numeric: tabular-nums`) **strictly reserved** for QR tokens, ticket/certificate serials (`CERT-PRS-...`), SHA-256 hashes, numeric GPS coordinates, prices, KPI counters, and countdown timers — never on prose sentences (Hallmark Gate 64).
- **House Rules (Hallmark Floor):**
  - No eyebrows or tracked uppercase labels (`<= 15px` stays sentence case, untracked — Gates 54 & 67).
  - No em/en dashes (`—` / `–`), middle-dot chains, or glued link arrows (`→`) in copy (Gates 19 & 63).
  - No emojis used as structural UI icons; use crisp inline SVGs with `aria-hidden="true"` (Gate 30a / UI/UX Pro Max).

---

## 3. Chrome, Surfaces & Component Recipes

- **Top Navigation Bar:** Unified sticky cotton header with a recessed pressed-groove pill track (`--press-groove`, `--radius-groove`) and a GPU-gliding active cotton pill (`createGrooveIndicator` via `translate3d` + `scaleX`). On `< 960px` (`72rem` in Admin), wraps cleanly to row 2 with horizontal touch scroll (`overflow-x: auto; scroll-snap-type: x proximity`).
- **Containment Discipline:** Never nest a bordered card inside another `.sheet` card (Hallmark Gate 4). Separate sub-sections inside a `.sheet` using `border-top: var(--rule-hair) solid var(--color-rule)`.
- **Touch Targets (UI/UX Pro Max):** All interactive buttons, mobile tabs, brand links, and footer links maintain `min-height: 44px`.
- **Print Readiness (`@media print`):** Force `.js-reveal-pending` visible (`opacity: 1 !important; transform: none !important;`), hide sticky action chrome/toasts, and preserve pricing & comparison table borders for campus RAB PDF exports.

---

## 4. Motion & Accessibility Architecture (`motion.css` & `motion.js`)

- **GPU-Only Properties:** Animate `transform` and `opacity` exclusively (never `transition: all`, never `width`, `height`, `top`, or `left` — Gate 10a).
- **Timing Asymmetry:** Entrances use `--ease-out` (`220ms–320ms`); exits use `--ease-in` at `~63%` duration (`150ms–190ms`).
- **Instant Tab Switching (`0ms`):** Switch view panels immediately on click and surface non-shifting cotton shimmer skeletons / progress hairlines only if data hydration exceeds `80ms`.
- **Auto-Rotating Content (Gate 18 & UI/UX Pro Max):** Any continuous rotation (Projector QR demo & live session QR) must provide a visible **Jeda / Lanjutkan** toggle, pause on pointer hover / keyboard focus, pause when `document.hidden`, and rest under `prefers-reduced-motion: reduce`.

---

## 5. Official Route Map

| Route | File | Purpose |
|-------|------|---------|
| `/` (`/pricing`, `/harga`) | `public/landing.html` | Brand Landing Page, Interactive Anti-Joki Simulator, Pricing, Comparison, FAQ & Closing CTA |
| `/events` (`/e/:slug`, `/org/:slug`) | `public/index.html` | Participant Portal, Dedicated Event Link & Isolated Organization Portal |
| `/verify` (`/verify/:code`) | `public/verify.html` | Zero-PII Public E-Certificate Verification, Stamp Reveal & LinkedIn Certification Share |
| `/panduan` (`/docs`, `/guide`) | `public/guide.html` | 4-Step Official Organizer Playbook (H-7 Prep to Post-Event UU PDP Purge) |
| `/contact` (`/kontak`, `/bantuan`) | `public/contact.html` | Official Support Channels (`@presensio.id`) & Campus Enterprise Inquiry Form |
| `/organizer/register`, `/organizer/login` | `public/auth.html` | Multi-Tenant Organization Registration, Login & Password Reset |
| `/admin` | `public/admin.html` | Multi-Tenant Dashboard, SVG Analytics, Projector QR, Scanner, Inbox, Settings & Billing |
| `/privacy`, `/terms`, `404` | `privacy.html`, `terms.html`, `404.html` | UU PDP No. 27/2022 Legal Documents & Real HTTP 404 |
