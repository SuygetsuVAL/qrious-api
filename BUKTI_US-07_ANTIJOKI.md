# Bukti Implementasi & Pengujian [US-07] Penguatan Anti-Joki

**User Story:** `[US-07] Penguatan Anti-Joki: Mode Undangan (Import Excel/CSV), Verifikasi OTP, Device Binding & Identitas Fleksibel`
**Status:** ✅ **SELESAI & TERVERIFIKASI (`44 / 44 PASS` Automated Tests · `0` JS Errors)**

---

## Ringkasan Pemenuhan 7 Acceptance Criteria

| No | Acceptance Criteria | Implementasi & File Terkait | Bukti Visual |
|---|---|---|---|
| **1** | Panitia memilih mode seminar (**Tertutup/Undangan** atau **Terbuka/Publik**) saat buat/edit seminar | Kolom `seminars.registration_mode` (`OPEN` / `INVITE_ONLY`), `identity_policy`, `require_otp`, `require_selfie` di `src/db.js`, `src/validators.js`, `src/server.js`, dan form seminar `public/admin.html` / `public/admin.js`. | `bukti_us07_antijoki/01_us07_admin_form_kebijakan_antijoki.png` |
| **2** | Unduh template & upload **Excel/CSV** di Mode Tertutup untuk membuat tiket unik otomatis & menutup pendaftaran publik | `src/import_service.js`, endpoint `GET /api/admin/import-template?format=csv|xls` & `POST /api/admin/seminars/:id/import-participants`, blokir `403 INVITE_ONLY` pada pendaftaran publik. | `bukti_us07_antijoki/02_us07_admin_import_undangan_selfie_table.png`, `template_undangan_presensio.csv`, `template_undangan_presensio.xls` |
| **3** | Pendaftaran Mode Terbuka & akses tiket Mode Tertutup wajib melewati **verifikasi OTP / link sekali pakai** (SMTP Email + Mode Simulasi Admin) | `src/otp_service.js` (SMTP native + Mode Simulasi), endpoint `POST /api/otp/request`, `POST /api/otp/verify`, `POST /api/invitations/claim` (`410 INVITE_LINK_USED` pada pemakaian ke-2), `GET /api/admin/otp-logs`, dan Panel Simulasi OTP real-time SSE di Dashboard Admin. | `bukti_us07_antijoki/04_us07_admin_panel_simulasi_otp_link.png`, `05_us07_peserta_mode_terbuka_otp_identitas.png`, `06_us07_peserta_mode_tertutup_klaim.png` |
| **4** | **Device Binding** saat scan (1 perangkat = 1 peserta per seminar, percobaan ke-2 ditolak & masuk audit log) | Cek atomik `device_id` per `seminar_id` pada `POST /api/attendance/scan` → tolak `403 DEVICE_LOCKED`, catat ke `attendance_audit_logs`, dan tampilkan di tabel audit panitia. | `bukti_us07_antijoki/02_us07_admin_import_undangan_selfie_table.png` (baris `DEVICE_LOCKED`) |
| **5** | Pengaturan opsional **Selfie saat check-in** per seminar & foto tampil di tabel Data Peserta untuk pengecekan acak | Toggle `require_selfie` per seminar, capture kamera depan / upload terkompresi di halaman Scan peserta (`400 SELFIE_REQUIRED` bila wajib), kolom thumbnail Selfie + Modal Zoom Verifikasi di tabel Data Peserta admin. | `bukti_us07_antijoki/02_us07_admin_import_undangan_selfie_table.png`, `03_us07_admin_modal_verifikasi_selfie.png`, `07_us07_peserta_scan_selfie_gps.png` |
| **6** | Field NIM diganti **Nomor Identitas** (`NIM/NIP/NIK/Nomor Anggota/Lainnya`) yang dapat diatur **Wajib, Opsional, atau Disembunyikan** per seminar | `seminars.identity_policy` (`REQUIRED` / `OPTIONAL` / `HIDDEN`), migrasi aman relaksasi `UNIQUE(seminar_id, nim_instansi)` agar beberapa peserta tanpa ID tidak bentrok, serta adaptasi dinamis UI form pendaftaran. | `bukti_us07_antijoki/01_us07_admin_form_kebijakan_antijoki.png`, `05_us07_peserta_mode_terbuka_otp_identitas.png` |
| **7** | Validasi duplikat utama beralih ke **Email & No. WhatsApp terverifikasi** + GPS tetap tercatat | Normalisasi `whatsapp_norm` (`08...` ≡ `+628...` ≡ `628...`), validasi duplikat `409 DUPLICATE_CONTACT` untuk Email & WA, pencatatan `contact_verified_at`, serta pencatatan `scan_lat`, `scan_lng`, `scan_distance_m` pada setiap check-in. | `tests/us07_antijoki_invite_otp_selfie.test.js` & `02_us07_admin_import_undangan_selfie_table.png` |

---

## Hasil Uji Otomatis (`npm test`)

```text
tests 44 | pass 44 | fail 0
```

Termasuk 5 skenario khusus `[US-07]` pada `tests/us07_antijoki_invite_otp_selfie.test.js`:
1. `[US-07 AC1]` Buat & edit seminar dengan mode `OPEN`/`INVITE_ONLY`, kebijakan identitas, OTP & selfie.
2. `[US-07 AC2]` Unduh template CSV/Excel, impor Excel XML & CSV, cek skip duplikat WA (`+62` vs `08`), dan blokir publik `403 INVITE_ONLY`.
3. `[US-07 AC3]` Verifikasi OTP Mode Terbuka (`403 OTP_REQUIRED` → request → simulasi admin → verify → `201`) serta klaim Link Sekali Pakai (`200` → reuse `410 INVITE_LINK_USED`) dan OTP Undangan.
4. `[US-07 AC4 & AC5]` Selfie Check-In (`400 SELFIE_REQUIRED` → `200` dengan selfie tampil di Data Peserta) + Kunci Perangkat (`403 DEVICE_LOCKED` masuk audit log).
5. `[US-07 AC6 & AC7]` Identitas `HIDDEN`/`OPTIONAL` (`LAINNYA`/`ANGGOTA`) tanpa kolisi, duplikat WA `409 DUPLICATE_CONTACT`, dan verifikasi koordinat GPS tercatat.
