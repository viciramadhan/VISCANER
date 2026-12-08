# VISCANER — Panduan Rilis Uji Tertutup & Google Play Console

Dokumen ini disusun berdasarkan audit langsung kode sumber VISCANER (`com.viciramadhan.viscaner`) untuk persiapan **Google Play Console (Internal Testing & Closed Testing)**.

---

## 1. Draf Jawaban Keamanan Data (Data Safety) Google Play Console

> **Prinsip Kejujuran Google Play:** Karena VISCANER menyediakan fitur AI cloud opsional yang mengirim gambar/teks dokumen ke backend proxy VISCANER lalu ke **Google Gemini API** saat pengguna menekan tombol AI, **JANGAN** menjawab *"Tidak, aplikasi tidak mengumpulkan atau membagikan data pengguna"*. Gunakan jawaban akurat di bawah ini:

### A. Ringkasan Umum Data Safety
1. **Apakah aplikasi Anda mengumpulkan atau membagikan jenis data pengguna yang diperlukan?**
   - **Ya** (khusus ketika pengguna secara opsional memilih fitur AI berbasis cloud; fitur scan, filter, PDF, dan ML Kit OCR lokal berjalan 100% offline tanpa pengiriman data).
2. **Apakah semua data pengguna yang dikumpulkan oleh aplikasi Anda dienkripsi saat dikirim?**
   - **Ya** — seluruh komunikasi API menggunakan **HTTPS/TLS** (cleartext HTTP diblokir di `AndroidManifest.xml` dan `network_security_config.xml`).
3. **Apakah Anda menyediakan cara agar pengguna dapat meminta penghapusan data mereka?**
   - **Tidak memiliki akun pengguna (No account creation).** Seluruh dokumen disimpan lokal di perangkat (pengguna dapat menghapus kapan saja di aplikasi atau uninstall). Data gambar/teks yang dikirim ke AI cloud diproses sementara (*ephemeral*) dan tidak disimpan permanen di server; metadata kuota anonim otomatis kedaluwarsa maksimal 7 hari.

### B. Rincian Jenis Data yang Dikumpulkan / Diproses Server (Saat Fitur AI Cloud Dipakai)

| Kategori Google Play | Sub-Tipe Data | Dikumpulkan? | Dibagikan ke Pihak Ketiga? | Diproses Sementara (Ephemeral)? | Opsional bagi Pengguna? | Tujuan Penggunaan |
| :--- | :--- | :---: | :---: | :---: | :---: | :--- |
| **Foto dan video** | **Foto** (halaman dokumen yang dipilih untuk AI OCR / Ekstraksi Tabel / Restorasi / Terjemahan Gambar) | Ya | Ya (diteruskan ke Google Gemini API melalui backend proxy VISCANER) | Ya (tidak disimpan permanen di server VISCANER) | **Ya** (hanya jika pengguna menyetujui & menekan fitur AI cloud) | Fungsionalitas aplikasi |
| **File dan dokumen** | **File dan dokumen** (teks OCR dokumen yang dikirim untuk Ringkasan AI / Perapian Teks / Terjemahan Teks) | Ya | Ya (diteruskan ke Google Gemini API melalui backend proxy VISCANER) | Ya (tidak disimpan permanen di server VISCANER) | **Ya** (hanya jika pengguna menekan fitur AI cloud) | Fungsionalitas aplikasi |
| **ID Perangkat atau ID lainnya** | **ID Perangkat atau ID lainnya** (ID instalasi acak anonim `X-VISCANER-Install-Id` untuk batas kuota harian; bukan IMEI/AAID) | Ya | Tidak | Tidak (disimpan maks 7 hari untuk pencatatan kuota harian) | **Ya** (hanya terkirim saat memanggil fitur AI cloud) | Pencegahan penipuan, keamanan, dan kepatuhan |
| **Info dan performa aplikasi** | **Diagnostik keamanan** (token Google Play Integrity & hash SHA-256 IP untuk rate limit / anti-penyalahgunaan) | Ya | Tidak (diverifikasi langsung ke Google Play Integrity API oleh server) | Ya (nonce replay & ringkasan kuota kedaluwarsa otomatis) | **Ya** (hanya saat memanggil fitur AI cloud) | Pencegahan penipuan, keamanan, dan kepatuhan |
| **Info keuangan** | **Riwayat pembelian** (verifikasi token langganan Google Play `viscaner_pro` di server; **tanpa** nomor kartu/bank) | Ya (hanya jika berlangganan Pro) | Tidak (diverifikasi langsung ke Google Play Developer API) | Tidak (hash SHA-256 token & masa berlaku disimpan untuk status entitlement) | **Ya** (hanya untuk pengguna yang membeli/memulihkan VISCANER Pro) | Fungsionalitas aplikasi, Manajemen akun/langganan |
| **ID Perangkat atau ID lainnya** | **Advertising ID (AAID) & sinyal iklan Google AdMob** (khusus pengguna **Free** di Android setelah persetujuan UMP) | Ya (via Google AdMob SDK pada paket Free) | Ya (Google AdMob untuk penayangan iklan pada paket Free; **dinonaktifkan total** untuk VISCANER Pro) | Tidak | Tidak (untuk paket Free di wilayah yang berlaku; **bebas iklan** pada VISCANER Pro) | Iklan atau pemasaran, Pencegahan penipuan |

- **Data yang TIDAK dikumpulkan:** Lokasi presisi, Kontak, Pesan/Email pribadi, Nomor Kartu Kredit/Debit (diproses penuh oleh Google Play), Riwayat Penjelajahan, Audio, Data Kesehatan.
- **Deklarasi Play Console Tambahan (WAJIB):**
  - **App Content → Ads:** Pilih **"Ya, aplikasi saya berisi iklan"** (*Yes, my app contains ads*) karena paket Free Android menggunakan Google AdMob.
  - **App Content → Advertising ID:** Pilih **"Ya"** dengan tujuan *Advertising or marketing* & *Fraud prevention, security, and compliance* (sesuai Google Mobile Ads SDK).

---

## 2. Langkah Membuat Upload Keystore & GitHub Secrets (Release Signing)

Google Play menggunakan **Play App Signing**: Anda membuat **Upload Keystore** satu kali, lalu Google Play mengelola App Signing Key produksi dengan aman.

### Langkah 1 — Buat Upload Keystore di Komputer Lokal yang Aman (JANGAN di repository!)
Pastikan JDK 17/21 terpasang, lalu jalankan di folder pribadi di luar folder repo (misalnya `~/viscaner-keys/`):

```bash
mkdir -p ~/viscaner-keys
keytool -genkeypair -v \
  -keystore ~/viscaner-keys/viscaner-upload.jks \
  -alias viscaner-upload \
  -keyalg RSA \
  -keysize 2048 \
  -validity 10000 \
  -storetype PKCS12
```

> **KRITIS:**
> - **JANGAN PERNAH** menyalin file `.jks` / `.keystore` atau sandi ke dalam repository Git.
> - Simpan cadangan terenkripsi file `viscaner-upload.jks` dan kedua password di Password Manager / penyimpanan offline aman. Jika aplikasi sudah dipublikasikan, jangan mengganti keystore kecuali melalui proses reset resmi Play Console.

### Langkah 2 — Encode Keystore ke Base64 (satu baris)
- **Linux / macOS:**
  ```bash
  base64 -w 0 ~/viscaner-keys/viscaner-upload.jks > ~/viscaner-keys/keystore.b64
  # (di macOS gunakan: base64 -i ~/viscaner-keys/viscaner-upload.jks | tr -d '\n' > ~/viscaner-keys/keystore.b64)
  ```
- **Windows PowerShell:**
  ```powershell
  [Convert]::ToBase64String([IO.File]::ReadAllBytes("$HOME\viscaner-keys\viscaner-upload.jks")) | Set-Clipboard
  ```

### Langkah 3 — Tambahkan 4 GitHub Repository Secrets & 1 Repository Variable
Buka GitHub Repository → **Settings → Secrets and variables → Actions**:

**Tab Secrets (Wajib untuk Release APK & AAB bertanda tangan):**
1. `ANDROID_KEYSTORE_BASE64` = isi string Base64 satu baris dari `viscaner-upload.jks`
2. `ANDROID_KEYSTORE_PASSWORD` = sandi keystore (`storePassword`)
3. `ANDROID_KEY_ALIAS` = `viscaner-upload`
4. `ANDROID_KEY_PASSWORD` = sandi key (`keyPassword`)

**Tab Variables (Wajib untuk Build Release agar tidak gagal pada gerbang validasi HTTPS):**
1. `VITE_API_BASE_URL` = `https://<domain-backend-produksi-anda>` *(WAJIB HTTPS publik; build Release akan GAGAL otomatis jika kosong, HTTP, atau localhost)*
2. *(Opsional saat naik versi Play Console)* `ANDROID_VERSION_CODE` = `1`, `ANDROID_VERSION_NAME` = `1.0.0`

### Langkah 4 — Jalankan Workflow Release di GitHub Actions
1. Buka tab **Actions** → **Build Android APK & AAB** → klik **Run workflow**.
2. Centang **`require_release_build = true`** agar CI gagal keras jika ada secret signing atau `VITE_API_BASE_URL` HTTPS yang belum siap.
3. Unduh 3 artefak dari hasil run:
   - `VISCANER_V1.0.0_AAB` (`VISCANER_V1.0.0.aab`) → **unggah ke Google Play Console (Internal / Closed Testing)**
   - `VISCANER_V1.0.0_MAPPING` (`VISCANER_V1.0.0_mapping.txt`) → **unggah ke Play Console → App Bundle Explorer → Re-trace / Deobfuscation file**
   - `VISCANER_V1.0.0_RELEASE` (`VISCANER_V1.0.0_RELEASE.apk`) → untuk verifikasi instalasi langsung sebelum/selama uji tertutup

---

## 3. Panduan Mengubah `PLAY_INTEGRITY_POLICY` ke `strict`

Saat ini `.env.example` memakai default `PLAY_INTEGRITY_POLICY="optional"` agar preview web & build Debug sideload tetap dapat diuji. Untuk **produksi Google Play Store**, aktifkan `strict` dengan langkah berurutan berikut:

1. **Aktifkan Play Integrity API di Google Cloud Console:**
   - Buka Google Cloud Project yang terhubung dengan aplikasi Anda → aktifkan **Google Play Integrity API**.
   - Catat **Project Number** (hanya angka, bukan Project ID).
2. **Tautkan di Google Play Console:**
   - Buka **Google Play Console → VISCANER → Setup → App integrity → Integrity API**.
   - Klik **Link a Cloud project** → pilih Google Cloud Project di atas.
3. **Buat Service Account Khusus Verifikasi Server:**
   - Di Google Cloud IAM → buat Service Account (mis. `viscaner-play-integrity-verifier`) dan buat kunci JSON.
   - Berikan akses verifikasi Play Integrity di Play Console / Cloud project.
   - Simpan isi JSON **hanya** di secret environment server (`PLAY_INTEGRITY_SERVICE_ACCOUNT_JSON`). **Jangan pernah masukkan ke frontend/APK/Git!**
4. **Ambil SHA-256 App Signing Certificate Digest dari Play Console:**
   - Buka **Google Play Console → Setup → App integrity → App signing**.
   - Salin **SHA-256 certificate fingerprint** (format base64url digest sesuai respons Play Integrity API atau digest yang tampil saat uji token di Internal Testing) ke `PLAY_INTEGRITY_CERT_SHA256_DIGESTS`.
5. **Uji Terlebih Dahulu di Internal Testing dengan Mode `optional`:**
   - Pasang aplikasi VISCANER melalui **tautan opt-in Google Play Internal Testing** (bukan sideload APK mentah).
   - Jalankan 1 kali AI OCR dan pastikan `GET /api/health` melaporkan `"playIntegrityConfigured": true` serta log tidak menampilkan error verifikasi token.
6. **Aktifkan Mode `strict` di Server Produksi:**
   Set environment variable server berikut lalu restart/redeploy backend:
   ```env
   NODE_ENV=production
   PLAY_INTEGRITY_POLICY=strict
   EXPECTED_ANDROID_PACKAGE_ID=com.viciramadhan.viscaner
   GOOGLE_CLOUD_PROJECT_NUMBER=<PROJECT_NUMBER_ANGKA>
   PLAY_INTEGRITY_SERVICE_ACCOUNT_JSON=<JSON_SERVICE_ACCOUNT_SATU_BARIS>
   PLAY_INTEGRITY_CERT_SHA256_DIGESTS=<SHA256_DIGEST_PLAY_APP_SIGNING>
   ALLOWED_CORS_ORIGINS=https://<domain-web-resmi-jika-ada>
   ```
   > **Catatan Penting:** Setelah `PLAY_INTEGRITY_POLICY=strict` aktif, hanya build VISCANER yang terinstal resmi melalui Google Play (Internal/Closed Testing/Production) dengan verdict `PLAY_RECOGNIZED` dan integritas perangkat valid yang diizinkan mengakses endpoint AI server. Fitur scan, edit, PDF, dan **OCR ML Kit lokal** tetap berfungsi 100% offline.

---

## 4. Analisis Penyimpanan Kuota Harian Saat Server Restart & Estimasi Biaya

- **Perilaku kode saat ini (`src/server/quotaStore.ts`):**
  - `PersistentQuotaStore` menyimpan hitungan kuota harian dan nonce replay secara atomik ke file lokal `QUOTA_STORE_PATH` (default `.viscaner-data/viscaner-quota.json`).
  - **Pada VPS / VM / Docker dengan volume disk permanen:** Kuota **TIDAK hilang** saat proses Node.js restart (sudah teruji otomatis di `wp01SecurityAndModernization.test.ts`).
  - **Pada Cloud Run / container serverless stateless (ephemeral filesystem) atau multi-instance:** File lokal **AKAN HILANG** setiap kali container redeploy / cold-start / scale-to-zero, dan antar-instance tidak berbagi kuota yang sama.
- **Opsi Penyimpanan Permanen Eksternal (Jika Backend Dipasang di Cloud Run / Multi-Instance) & Perkiraan Biaya:**
  1. **Google Cloud Firestore (Native Mode):** Gratis hingga **50.000 reads/hari & 20.000 writes/hari** (Free Tier) — untuk trafik uji tertutup & awal rilis, biaya **$0/bulan**. Di atas free tier: ~$0,06 / 100K reads dan ~$0,18 / 100K writes.
  2. **Upstash Redis (Serverless REST):** Free Tier hingga **10.000 commands/hari** (**$0/bulan**); paket Pay-as-you-go ~$0,20 per 100K commands.
  3. **VPS / Compute Engine + Persistent Disk (atau Cloud Run + Cloud Storage/SQLite tidak disarankan untuk concurrent writes):** VM `e2-micro` Free Tier atau VPS kecil ~$4–$6/bulan dengan disk permanen sehingga `PersistentQuotaStore` file JSON langsung persisten tanpa ubah kode.
  - **Rekomendasi:** Konfirmasikan dulu di mana backend produksi akan di-hosting (VPS vs Cloud Run) dan pilih opsi penyimpanan permanen di atas jika memakai Cloud Run sebelum dilakukan migrasi kode.

---

## 5. Materi Listing Google Play Store & Bagian yang Harus Dilengkapi Pemilik

### Materi Siap Pakai
- **Nama Aplikasi:** `VISCANER`
- **Package ID:** `com.viciramadhan.viscaner`
- **Kategori:** `Produktivitas` (*Productivity*)
- **Deskripsi Singkat (≤ 80 karakter):**
  - **ID (76 karakter):** `Scan dokumen, luruskan halaman melengkung, OCR offline & ekspor PDF rapi.`
  - **EN (77 karakter):** `Document scanner with dewarping, smart crop, offline OCR & clean PDF export.`
- **Deskripsi Lengkap (ID):**
  > **VISCANER** adalah aplikasi pemindai dokumen profesional yang cepat, rapi, dan mengutamakan privasi dengan penyimpanan lokal langsung di perangkat Anda.
  >
  > **Fitur Utama:**
  > - **Pemindaian Cerdas:** Mendukung Google ML Kit Document Scanner dan CameraX dengan deteksi 4 sudut otomatis serta penyesuaian manual presisi.
  > - **Koreksi Perspektif & Halaman Melengkung:** Meratakan halaman buku melengkung/terlipat, koreksi perspektif homography, dan pelurusan kemiringan otomatis.
  > - **Smart Cropping Aman Konten:** Memotong tepi gelap secara otomatis tanpa memotong teks, angka, tabel, tanda tangan, atau stempel.
  > - **6 Mode Pemindaian Profesional:** Magic Color, Enhance, Grayscale, Hitam-Putih, Struk/Receipt, dan Original — dengan pratinjau Before/After non-destruktif.
  > - **OCR Offline + AI Opsional:** Ekstraksi teks langsung di perangkat tanpa internet (ML Kit Latin), dilengkapi opsi AI OCR, ringkasan, terjemahan, dan Scan ke Excel atas persetujuan Anda.
  > - **PDF & Alat Lengkap:** Ekspor PDF multi-halaman, JPG, Multi-JPG, Long Image, Tanda Tangan Digital, QR Scanner, Merge/Split PDF, serta Backup & Restore arsip lokal.
- **Persiapan Content Rating (IARC):**
  - Kategori: *Utility, Productivity, Communication, or Other*.
  - Kekerasan / Seksual / Kata Kasar / Zat Terlarang / Perjudian: **Tidak**.
  - Interaksi pengguna / Berbagi lokasi: **Tidak**.
  - **Pembelian digital (In-App Purchases / Subscriptions):** **Ya** (Langganan `VISCANER Pro` bulanan & tahunan melalui Google Play Billing).
  - Target perkiraan rating: **Semua Umur / Everyone (3+ / IARC 3+)**.

### Daftar Kebutuhan yang Wajib Dilengkapi Pemilik Aplikasi di Play Console
1. **URL Kebijakan Privasi & Ketentuan Layanan Publik (HTTPS):** Host file `public/privacy-policy.html` dan `public/terms-of-service.html` setelah mengisi semua kotak `[WAJIB DIISI PEMILIK APLIKASI]`.
2. **Email Dukungan Developer Resmi** (dan nomor telepon/situs web opsional).
3. **Aset Grafis Play Store:**
   - **App Icon Hi-Res:** PNG `512 × 512 px` (32-bit PNG, maks 1024 KB). *(Ikon adaptive Android di `android/app/src/main/res/mipmap-*` sudah terpasang.)*
   - **Feature Graphic:** PNG/JPEG `1024 × 500 px` (tanpa sudut melengkung/teks terpotong).
   - **Screenshot Ponsel:** Minimal 2–8 tangkapan layar asli dari HP Android (`16:9` / `9:16`, min 320px, maks 3840px) menampilkan layar Beranda, Kamera/Scan, Editor Crop/Dewarp, OCR Review, Ekspor PDF, dan layar VISCANER Pro.
4. **URL Backend Produksi HTTPS (`VITE_API_BASE_URL`)** yang sudah aktif + terisi `GEMINI_API_KEY`, `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON`, dan `ENTITLEMENT_SIGNING_SECRET` di server.
5. **Upload Keystore** + 4 GitHub Secrets signing (`ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD`).
6. **Daftar 12+ Penguji (Testers)** selama minimal 14 hari berturut-turut untuk persyaratan akun personal Google Play Closed Testing sebelum mengajukan akses Produksi.

---

## 6. Panduan Konfigurasi Manual Monetisasi WP-08 (Google Play Billing, AdMob, UMP & RTDN)

### A. Membuat Produk Langganan di Google Play Console
1. Buka **Google Play Console → VISCANER → Monetize with Play → Subscriptions → Create subscription**.
2. Isi **Product ID** persis: `viscaner_pro`, Nama: `VISCANER Pro`.
3. Tambahkan 2 **Base Plans** (auto-renewing, **tanpa free trial**):
   - **Base Plan 1:** ID = `monthly` | Periode = `1 bulan (Monthly)` | Harga rekomendasi Indonesia = `Rp19.000` (atau sesuaikan pajak/wilayah). Klik **Activate**.
   - **Base Plan 2:** ID = `yearly` | Periode = `1 tahun (Yearly)` | Harga rekomendasi Indonesia = `Rp149.000` (hemat ~35% dari 12× bulanan). Klik **Activate**.
4. Tambahkan akun Google tester di **Play Console → Setup → License testing** agar dapat menguji langganan tanpa biaya nyata (*Test card, always approves* / *Slow test card* untuk simulasi Pending).

### B. Menghubungkan Google Play Developer API di Backend Server
1. Di **Google Cloud Console**, aktifkan **Google Play Android Developer API** (`androidpublisher.googleapis.com`).
2. Buat Service Account (mis. `viscaner-billing-verifier`) dan buat kunci JSON.
3. Di **Google Play Console → Users and permissions → Invite new users**, tambahkan email Service Account tersebut dan beri izin **View financial data, orders, and cancellation survey responses** + **Manage orders and subscriptions** untuk aplikasi `com.viciramadhan.viscaner`.
4. Simpan isi JSON satu baris di secret environment server backend:
   - `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON=<JSON_SERVICE_ACCOUNT>`
   - `GOOGLE_PLAY_PACKAGE_NAME=com.viciramadhan.viscaner`
   - `ENTITLEMENT_SIGNING_SECRET=<STRING_ACAK_MIN_32_KARAKTER>`
5. Verifikasi `GET /api/health` menampilkan `"monetization": { "billingConfigured": true, ... }`.

### C. Konfigurasi Google AdMob & UMP untuk Build Release
1. Buat aplikasi Android di **Google AdMob Console** (paket `com.viciramadhan.viscaner`) dan dapatkan **AdMob App ID** (`ca-app-pub-XXXXXXXXXXXXXXXX~YYYYYYYYYY`).
2. Buat 3 Ad Units produksi di AdMob:
   - **Banner** (untuk layar Beranda & Dokumen) → `ADMOB_BANNER_UNIT_ID`
   - **Rewarded** (untuk +1 kuota sukarela) → `ADMOB_REWARDED_UNIT_ID`
   - **Interstitial** (untuk jeda pasca-ekspor terbatas frekuensi) → `ADMOB_INTERSTITIAL_UNIT_ID`
3. Di **AdMob → Privacy & messaging**, aktifkan pesan persetujuan **European regulations (GDPR/UMP)** agar SDK UMP dapat menampilkan formulir privasi otomatis untuk pengguna di EEA/UK.
4. Tambahkan 4 GitHub Actions Variables/Secrets untuk Release Build (`android-build.yml` meneruskannya hanya ke Release; Debug selalu memakai Google Test Ad Unit IDs):
   - `ADMOB_APP_ID`
   - `ADMOB_BANNER_UNIT_ID`
   - `ADMOB_REWARDED_UNIT_ID`
   - `ADMOB_INTERSTITIAL_UNIT_ID`

### D. (Opsional namun Disarankan) Google Play Real-Time Developer Notifications (RTDN)
Endpoint webhook `POST /api/billing/rtdn` sudah tersedia dan diamankan dengan token verifikasi konstan (`PLAY_RTDN_VERIFICATION_TOKEN`). Untuk mengaktifkannya secara live:
1. Buat topik **Google Cloud Pub/Sub** (mis. `viscaner-play-rtdn`) dan beri role `Pub/Sub Publisher` ke `google-play-developer-notifications@system.gserviceaccount.com`.
2. Buat **Push Subscription** pada topik tersebut mengarah ke `https://<domain-backend-anda>/api/billing/rtdn` dengan header/token autentikasi sesuai `PLAY_RTDN_VERIFICATION_TOKEN`.
3. Masukkan nama topik Pub/Sub di **Google Play Console → Monetization setup → Real-time developer notifications** lalu klik **Send test notification**.

