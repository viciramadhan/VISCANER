# AI Document Scanner Android V1.0 — Build & Installation Guide

Dokumen ini menjelaskan cara membangun dan menginstal aplikasi Android **AI Document Scanner** (`com.aidocumentscanner.app`) dari source code Capacitor yang sudah dikonfigurasi.

## 1. Identitas & Konfigurasi Android

- **App Name**: `AI Document Scanner`
- **Application ID**: `com.aidocumentscanner.app`
- **Version**: `1.0` (`versionCode: 1`)
- **Capacitor**: `v7.4.x` (`@capacitor/core`, `@capacitor/android`, `@capacitor/app`, `@capacitor/camera`, `@capacitor/filesystem`, `@capacitor/keyboard`, `@capacitor/share`, `@capacitor/splash-screen`, `@capacitor/status-bar`)
- **Android SDK**: `minSdkVersion 23` (Android 6.0+), `compileSdkVersion 35`, `targetSdkVersion 35` (Android 15)
- **Web Dir**: `dist` (`androidScheme: 'https'`)

## 2. Arsitektur Keamanan Gemini AI OCR di APK

- `GEMINI_API_KEY` **tidak pernah ditanam** di dalam APK maupun variabel `VITE_*`.
- APK terhubung ke backend proxy Express (`/api/ocr`, `/api/ai/summarize`, `/api/ai/cleanup`, `/api/health`) melalui URL HTTPS yang dikonfigurasi lewat:
  1. Variabel build `VITE_API_BASE_URL` (saat menjalankan `npm run build` atau di GitHub Actions `vars.VITE_API_BASE_URL`), **atau**
  2. Menu **Settings > Server Proxy AI OCR (Mode APK Android)** langsung di dalam aplikasi.
- Seluruh fitur **Camera Scan, OpenCV/Canvas Perspective Crop, Enhancement Filter, Multi-page PDF, IndexedDB, serta Backup/Restore** tetap berfungsi **100% offline** tanpa koneksi internet.

---

## 3. Cara Build APK Otomatis via GitHub Actions (Tanpa Install Android Studio)

Repository ini sudah dilengkapi workflow `.github/workflows/android-build.yml`.

1. Push repository ini ke GitHub.
2. *(Opsional untuk AI OCR)* Tambahkan Repository Variable `VITE_API_BASE_URL` berisi URL HTTPS server backend Anda (mis. `https://your-service.run.app`).
3. *(Opsional untuk Release APK & AAB Play Store)* Tambahkan Repository Secrets:
   - `ANDROID_KEYSTORE_BASE64` (hasil `base64 -w 0 release.keystore`)
   - `ANDROID_KEYSTORE_PASSWORD`
   - `ANDROID_KEY_ALIAS`
   - `ANDROID_KEY_PASSWORD`
4. Buka tab **Actions** di GitHub → pilih workflow **Build Android APK & AAB** → klik **Run workflow**.
5. Setelah workflow selesai, unduh file dari bagian **Artifacts**:
   - `AI_DOCUMENT_SCANNER_V1.0_DEBUG.apk` (selalu dibangun otomatis)
   - `AI_DOCUMENT_SCANNER_V1.0_RELEASE.apk` (dibangun otomatis jika signing secrets tersedia)
   - `AI_DOCUMENT_SCANNER_V1.0.aab` (Android App Bundle untuk Google Play Store)

---

## 4. Cara Build APK Secara Lokal (Android Studio / CLI)

### Prasyarat Lokal
- Bun 1.2+ / 1.4+ (repository menggunakan `bun.lock`)
- Node.js 22 LTS (untuk kompatibilitas Capacitor CLI)
- JDK 21 (Temurin / Android Studio embedded JBR)
- Android Studio (Android SDK Platform 35 + Build-Tools 35.0.0)

### Langkah Build Debug APK
```bash
bun install --frozen-lockfile
# Opsional: set URL proxy backend HTTPS sebelum build web
# export VITE_API_BASE_URL="https://backend-anda.run.app"
bun run android:apk:debug
```
Hasil APK berada di:
`android/app/build/outputs/apk/debug/AI_DOCUMENT_SCANNER_V1.0_DEBUG.apk`

### Langkah Membuka di Android Studio
```bash
bun run android:sync
bun run cap:open:android
```
Di Android Studio: **Build > Build Bundle(s) / APK(s) > Build APK(s)**.

### Langkah Build Signed Release APK & AAB
Buat keystore lokal (jangan pernah commit ke Git!):
```bash
keytool -genkey -v -keystore release.keystore -alias aidocscanner -keyalg RSA -keysize 2048 -validity 10000
```
Buat file `android/keystore.properties` (sudah masuk `.gitignore`):
```properties
storeFile=/absolute/path/to/release.keystore
storePassword=YOUR_STORE_PASSWORD
keyAlias=aidocscanner
keyPassword=YOUR_KEY_PASSWORD
```
Jalankan build:
```bash
bun run android:apk:release
bun run android:aab:release
```
Hasil output:
- `android/app/build/outputs/apk/release/AI_DOCUMENT_SCANNER_V1.0_RELEASE.apk`
- `android/app/build/outputs/bundle/release/app-release.aab` (rename ke `AI_DOCUMENT_SCANNER_V1.0.aab` saat upload ke Play Console)

---

## 5. Langkah Instalasi APK di HP Android

1. Salin `AI_DOCUMENT_SCANNER_V1.0_DEBUG.apk` (atau `AI_DOCUMENT_SCANNER_V1.0_RELEASE.apk`) ke HP Android melalui USB, Google Drive, atau unduh langsung dari GitHub Actions Artifacts.
2. Ketuk file `.apk` di aplikasi **Files / Pengelola File** Android.
3. Jika muncul peringatan instalasi dari sumber tidak dikenal, ketuk **Pengaturan (Settings)** → aktifkan **Izinkan dari sumber ini (Allow from this source)**.
4. Ketuk **Instal (Install)** dan tunggu selesai.
5. Buka aplikasi **AI Document Scanner** dari layar utama. Saat menekan tombol kamera pertama kali, pilih **Izinkan saat aplikasi digunakan** agar kamera dapat langsung memindai dokumen.
