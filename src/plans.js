// Presensio Subscription Plans & Feature Entitlements (Gratis vs Premium)

export const PLANS = {
  FREE: {
    code: "FREE",
    name: "Gratis",
    tagline: "Cocok untuk 1 acara komunitas atau uji coba panitia kecil.",
    price_monthly_idr: 0,
    price_annual_idr: 0,
    max_active_seminars: 1,
    max_quota_per_seminar: 100,
    max_team_members: 1,
    whatsapp_live: false,
    smtp_otp_live: false,
    allow_selfie_checkin: false,
    allow_invite_import: false,
    allow_ai_lpj: false,
    allow_custom_cert_branding: false,
    certificate_watermark: true,
  },
  PREMIUM: {
    code: "PREMIUM",
    name: "Premium",
    tagline: "Untuk kampus, UKM, instansi, dan event organizer profesional tanpa batas.",
    price_monthly_idr: 149000,
    price_annual_idr: 1490000,
    max_active_seminars: null,
    max_quota_per_seminar: null,
    max_team_members: 25,
    whatsapp_live: true,
    smtp_otp_live: true,
    allow_selfie_checkin: true,
    allow_invite_import: true,
    allow_ai_lpj: true,
    allow_custom_cert_branding: true,
    certificate_watermark: false,
  },
};

export function getPlanConfig(planCode) {
  const key = String(planCode || "FREE").trim().toUpperCase();
  return PLANS[key] || PLANS.FREE;
}

export function isPremiumPlan(planCode) {
  return getPlanConfig(planCode).code === "PREMIUM";
}

export function getPublicPlansCatalog() {
  return [PLANS.FREE, PLANS.PREMIUM];
}
