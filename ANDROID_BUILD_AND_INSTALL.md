# VISCANER Android — Build, Release Signing & Play Store Guide

Dokumen ini menjelaskan cara membangun, menandatangani, dan menguji aplikasi Android **VISCANER** (`com.viciramadhan.viscaner`) untuk Debug APK, Signed Release APK, dan Google Play Android App Bundle (`.aab`).

## 1. Identitas & Konfigurasi Android (WP-08.3)

- **App Name**: `VISCANER`
- **Application ID**: `com.viciramadhan.viscaner`
- **Default Version**: `1.0.0` (`versionCode: 1`) — dapat di-override via `ANDROID_VERSION_NAME` & `ANDROID_VERSION_CODE`
- **Capacitor**: `v7.4.3`
- **Android SDK**: `minSdkVersion 23` (Android 6.0+), `compileSdkVersion 36`, `targetSdkVersion 36` (Android 16 — sesuai syarat target API Google Play 2026)
- **Toolchain**: AGP `8.9.1`, Gradle `8.11.1`, Kotlin `2.0.21`, Java `21`
- **Release Hardening**: `debuggable false`, R8 `minifyEnabled true` + `shrinkResources true` (`proguard-rules.pro`), `useLegacyPackaging = false`, `usesCleartextTraffic="false"`, `network_security_config.xml` (HTTPS-only + system CAs), dan tanpa izin galeri/penyimpanan luas (`READ_MEDIA_IMAGES`, `READ_EXTERNAL_STORAGE`, `WRITE_EXTERNAL_STORAGE` dihapus eksplisit).

## 2. Arsitektur Keamanan Backend AI OCR

- `GEMINI_API_KEY` **tidak pernah dimasukkan** ke dalam APK/AAB maupun variabel `VITE_*`.
- Pada build **Release APK / AAB**, variabel `VITE_API_BASE_URL` **wajib terisi URL HTTPS publik** (`REQUIRE_PRODUCTION_API_URL=true`); build Release akan **gagal otomatis** jika kosong, menggunakan HTTP, atau mengarah ke localhost.
- Seluruh fitur **CameraX / ML Kit Scanner, ML Kit Offline OCR, Dewarping, Perspective Correction, Smart Cropping, 6 Mode Filter, PDF Toolkit, IndexedDB, serta Backup/Restore** tetap berfungsi **100% offline**.

## 3. Build Otomatis via GitHub Actions (`.github/workflows/android-build.yml`)

1. Set **Repository Variable** di GitHub (`Settings → Secrets and variables → Actions → Variables`):
   - `VITE_API_BASE_URL` = `https://<domain-backend-produksi-anda>`
2. Set **Repository Secrets** di GitHub (`Settings → Secrets and variables → Actions → Secrets`):
   - `ANDROID_KEYSTORE_BASE64`
   - `ANDROID_KEYSTORE_PASSWORD`
   - `ANDROID_KEY_ALIAS`
   - `ANDROID_KEY_PASSWORD`
3. Buka tab **Actions** → pilih **Build Android APK & AAB** → klik **Run workflow**.
4. Artefak yang dihasilkan dan diverifikasi (`aapt2`, `apksigner`, `jarsigner`):
   - `VISCANER_V1.0.0_DEBUG.apk` (Debug APK)
   - `VISCANER_V1.0.0_RELEASE.apk` (Signed Release APK)
   - `VISCANER_V1.0.0.aab` (Signed Android App Bundle untuk Google Play Console)
   - `VISCANER_V1.0.0_mapping.txt` (R8 mapping file untuk deobfuscation di Play Console)

## 4. Build Lokal (Android Studio / CLI)

### Prasyarat
- Bun 1.2+ / 1.4+, Node.js 22 LTS, JDK 21 (Temurin), Android SDK Platform 36 + Build-Tools 36.0.0.

### Debug APK
```bash
bun install --frozen-lockfile
bun run android:apk:debug
```

### Signed Release APK & AAB
```bash
export VITE_API_BASE_URL="https://<domain-backend-produksi-anda>"
export ANDROID_KEYSTORE_PATH="/path/aman/di/luar/repo/viscaner-upload.jks"
export ANDROID_KEYSTORE_PASSWORD="..."
export ANDROID_KEY_ALIAS="viscaner-upload"
export ANDROID_KEY_PASSWORD="..."

bun run android:apk:release
bun run android:aab:release
```

Untuk panduan lengkap pembuatan upload keystore, Data Safety Play Console, kebijakan privasi HTML (`public/privacy-policy.html`), dan aktivasi `PLAY_INTEGRITY_POLICY=strict`, lihat `docs/PLAY_CONSOLE_DATA_SAFETY_AND_RELEASE.md`.
