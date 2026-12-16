# Bukti Implementasi & Pengujian — [US-05] Integrasi WhatsApp Gateway: E-Sertifikat Instan Otomatis

**Proyek:** Presensio (`presensio_edlink_rework`) — Kelompok 7 (D4 Rekayasa Perangkat Lunak, Politeknik Negeri Bengkalis)  
**Sprint:** Sprint 4 · **Referensi WBS:** 2.2 (Integrasi WhatsApp Gateway) · **Story Points:** 8 SP

---

## Ringkasan Pemenuhan Acceptance Criteria (US-05)

| No | Acceptance Criteria (Trello) | Status | Implementasi Nyata |
| :---: | :--- | :---: | :--- |
| **AC-1** | Template e-sertifikat dinamis (nama peserta & judul acara otomatis tercetak rapi) | **PASS** | `src/certificate_service.js` + `GET /api/certificates/:ticketCode` (SVG pratinjau + QR verifikasi & `?format=pdf` biner PDF A4 Landscape resmi; ditolak `403 CERT_NOT_READY` bila belum `HADIR`). |
| **AC-2** | Trigger pengiriman PDF/gambar e-sertifikat otomatis via WhatsApp API pasca check-in | **PASS** | Auto-trigger `dispatchCertificateWhatsApp()` pada `POST /api/attendance/scan` (peserta) dan `POST /api/admin/checkin` (panitia), mendukung mode **Live API (Fonnte/Wablas)** maupun **Sandbox** + broadcast Live SSE. |
| **AC-3** | Log status pengiriman (terkirim/gagal) beserta tombol kirim ulang di dashboard panitia | **PASS** | Tabel `whatsapp_dispatch_logs` diperluas (`recipient_name`, `attachment_url`, `attachment_filename`, `retry_count`), endpoint `POST /api/admin/whatsapp/resend` & `/send-certificate`, panel Dashboard + Data Peserta menampilkan status **Terkirim / Gagal**, tombol **Lihat Sertifikat** (modal pratinjau + unduh PDF), dan tombol **Kirim Ulang**. |

---

## Hasil Automated Test Suite (`npm test`)

```text
ℹ tests 39
ℹ pass  39
ℹ fail  0
```

Test khusus `[US-05]` pada `tests/us05_whatsapp_ecertificate.test.js`:
- `✔ [US-05 AC1]` Sertifikat ditolak sebelum check-in (`403`) dan otomatis tercetak rapi (`image/svg+xml` & `%PDF-1.4` `application/pdf`) setelah `HADIR`.
- `✔ [US-05 AC2]` Auto-trigger pengiriman E-Sertifikat via WhatsApp API pasca check-in (peserta & panitia) dan tercatat pada `whatsapp_dispatch_logs`.
- `✔ [US-05 AC3]` Pencatatan status `FAILED` & eksekusi tombol **Kirim Ulang** (`POST /api/admin/whatsapp/resend`) berhasil menaikkan `retry_count` dan mengubah status terbaru menjadi terkirim.

---

## Lampiran Screenshot Bukti Trello (`bukti_us05_whatsapp_ecert/`)

1. **`01_us05_ecertificate_svg_dinamis.png`** — E-Sertifikat dinamis SVG dengan nama peserta, judul seminar, nomor sertifikat `CERT-PRS-...`, pembicara, penyelenggara, dan QR verifikasi.
2. **`02_us05_ecertificate_pdf_download.png`** — Hasil render file PDF unduhan nyata (`Sample_E-Sertifikat_PRS-SEM26-774C.pdf`).
3. **`03_us05_dashboard_wa_log_resend.png`** — Panel **WhatsApp Gateway & E-Sertifikat Otomatis (US-05)** di Dashboard Panitia menampilkan metrik kuota RAB, log status **Terkirim** & **Gagal**, tombol **Lihat Sertifikat**, dan tombol **Kirim Ulang**.
4. **`04_us05_modal_preview_ecertificate.png`** — Modal pratinjau e-sertifikat langsung di dalam Dashboard Panitia dilengkapi tombol **Buka Tab Baru** dan **Unduh PDF (.pdf)**.
5. **`05_us05_data_peserta_ecert_actions.png`** — Tabel **Data Peserta** menampilkan status pengiriman WA per peserta beserta tombol aksi cepat **Lihat** & **Kirim Ulang**.

---

## Cara Mengaktifkan Mode Live WhatsApp (Fonnte / Wablas)
Secara bawaan aplikasi berjalan pada mode **Sandbox** (aman untuk demo/QA tanpa biaya & tanpa risiko blokir WA). Untuk pengiriman nyata ke nomor WhatsApp peserta:
```powershell
$env:WA_GATEWAY_URL="https://api.fonnte.com/send"
$env:WA_GATEWAY_TOKEN="TOKEN_API_FONNTE_ANDA"
npm start
```
