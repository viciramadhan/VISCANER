# VISCANER — Professional Document Scanner & OCR

**Professional Document Scanning, OCR & Management System.**

[![Android Build](https://github.com/viciramadhan/VISCANER/actions/workflows/android-build.yml/badge.svg?branch=main)](https://github.com/viciramadhan/VISCANER/actions/workflows/android-build.yml)
![Platform](https://img.shields.io/badge/Platform-Web%20PWA%20%26%20Android-287FF5)
![React](https://img.shields.io/badge/React-19.0-149ECA)
![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6)
![Capacitor](https://img.shields.io/badge/Capacitor-7.4-119EFF)
![Bun](https://img.shields.io/badge/Package%20Manager-Bun-000000)

---

## Overview

VISCANER is a local-first web (PWA) and Android document scanning application built with React, TypeScript, Vite, Express, and Capacitor 7. It enables users to capture documents via camera or gallery import, correct page perspective, enhance legibility with image filters, assemble and manipulate multi-page PDFs, organize archives in local browser/WebView storage (IndexedDB), and optionally extract or summarize document text using Gemini AI through a server-side Express proxy.

Core scanning, perspective editing, filtering, PDF processing, and archive management run locally without an internet connection. Network access is only required for Gemini AI features (OCR, summarization, text cleanup) and optional remote OpenCV.js loading when not bundled locally.

---

## Key Features

### Offline-First Capabilities (No Internet Required)

- **Camera Document Scanning:** Single-page, multi-page, and batch auto-capture modes via HTML5 `MediaDevices` with front/rear camera switching, resolution presets (`SD`, `HD`, `Full`), hardware zoom, tap-to-focus, and flash/torch control where supported by the device.
- **Gallery & PDF Import:** Import existing JPEG, PNG, and WebP images or existing PDF files directly into the local library.
- **Document Edge Detection & Perspective Correction:** Live edge detection and manual 4-corner perspective warp powered by OpenCV.js (when bundled locally or cached) with a built-in Canvas 2D computer vision fallback that operates fully offline.
- **Non-Destructive Image Editing & Enhancement Filters:** 90° and fine-angle rotation, horizontal flip, brightness/contrast/sharpness/shadow adjustments, and six document filters (`Magic Color`, `Document Enhance`, `Original`, `Grayscale`, `Black & White`, `Photo Mode`) while preserving original captured pages.
- **Multi-Page PDF Generation & Validation:** Export scanned pages to PDF (`A4`, `A5`, `Letter`, `Legal`, or `Original` aspect ratio) with orientation, margin, compression quality presets, optional page numbers/date footers, and `%PDF-` binary integrity verification.
- **PDF Utility Tools:** Merge multiple PDFs, split/extract page ranges, rotate PDF pages, optimize PDF streams (`pdf-lib`), and export pages as JPG/PNG or extracted text as `.txt` and `.doc`.
- **Native Android Sharing & Saving:** Share scanned or imported PDFs through the Android Share Sheet (`@capacitor/share`) and save exports through `@capacitor/filesystem`.
- **Document & Folder Management:** Folders, default and custom categories, tags, favorites, duplicate detection via image fingerprinting, full-text local search, and Trash with restore/permanent delete.
- **Local IndexedDB Persistence & Backup/Restore:** Permanent local storage in `viscaner-local-db` (IndexedDB via `idb`), storage quota monitoring, and full JSON Backup & Restore with schema validation and duplicate handling (`keep-both` or `overwrite`).

### Online AI Capabilities (Internet & Backend Proxy Required)

> Gemini AI OCR and text intelligence do **not** run offline. They require an active internet connection and a reachable HTTPS VISCANER Express backend configured with `GEMINI_API_KEY`.

- **Multimodal Gemini AI OCR (`/api/ocr`):** Extracts both verbatim `rawText` and formatted `structuredText` (headings, tables, key fields, and `smartFields` such as dates, names, reference numbers, and totals), classifies document type, and marks unclear segments as `[TIDAK TERBACA]` without fabricating accuracy scores.
- **Non-Destructive OCR Editing:** Edit extracted structured text manually with debounced IndexedDB persistence while keeping `rawOcrText` and original page images intact.
- **AI Document Summarization (`/api/ai/summarize`):** Generates concise factual summaries, key points, action items, and detected dates from OCR text.
- **AI OCR Formatting Cleanup (`/api/ai/cleanup`):** Cleans line breaks and scan whitespace artifacts while preserving exact numbers, dates, and `[TIDAK TERBACA]` markers.
- **Runtime Diagnostics (`/api/health`):** Verifies backend proxy reachability with an 8-second timeout alongside local IndexedDB, PDF, and Canvas 2D self-tests in Settings.

---

## Screenshots

Screenshots from Web and physical Android test sessions will be added here once physical device verification is completed.

| Screen | Preview |
| --- | --- |
| Home & Document Library | *To be added* |
| Live Camera Scanner & Edge Detection | *To be added* |
| Perspective Crop & Filter Editor | *To be added* |
| Document Preview, OCR & PDF Export | *To be added* |
| PDF Tools & Storage Settings | *To be added* |

---

## Technology Stack

Verified directly against [`package.json`](./package.json), [`capacitor.config.ts`](./capacitor.config.ts), [`server.ts`](./server.ts), and [`android/variables.gradle`](./android/variables.gradle):

| Layer | Technologies |
| --- | --- |
| Frontend UI | React `19.0.1`, TypeScript `5.8.3`, Vite `8.3.0`, Tailwind CSS `4.3.3` (`@tailwindcss/vite`), `lucide-react`, `motion` |
| PWA Support | `vite-plugin-pwa` `2.0.0` (Workbox service worker & manifest) |
| Android Container | Capacitor `7.4.3` (`@capacitor/android`, `core`, `cli`, `app`, `camera`, `filesystem`, `keyboard`, `share`, `splash-screen`, `status-bar`), Java 21, Android SDK `minSdk 23` / `compileSdk 35` / `targetSdk 35` |
| Vision & Imaging | HTML5 Canvas 2D CV fallback + optional OpenCV.js `4.10.0` (local `/vendor/opencv.js` or cached CDN) |
| PDF Processing | `jspdf` `4.2.1`, `pdf-lib` `1.17.1` |
| Local Persistence | IndexedDB via `idb` `8.0.4` |
| Backend Proxy & AI | Express `4.21.2`, `@google/genai` `3.7.0`, `dotenv`, `tsx` |
| Package Manager & Testing | Bun (`bun.lock`), Node.js 22 LTS (Capacitor CLI compatibility), Vitest `5.1.2` |

---

## Architecture

1. **Frontend Application (`src/`):** Single-page React 19 application managing camera capture, document editing, preview, OCR editing, PDF tools, library organization, and settings.
2. **Android Runtime (`android/`, `capacitor.config.ts`):** Wraps the compiled `dist/` bundle inside a Capacitor 7 Android WebView (`https://localhost`, `com.aidocumentscanner.app`) and bridges Android Back navigation, Status Bar, Splash Screen, Keyboard resizing, Filesystem writes, and native Share Sheet.
3. **Local Document Storage (`src/services/dbService.ts`):** Stores documents, page images, OCR results, folders, backup metadata, and user preferences locally in IndexedDB (`viscaner-local-db`, schema v2).
4. **Vision & PDF Processing (`src/services/visionService.ts`, `imageProcessor.ts`, `pdfService.ts`):** Executes corner detection, perspective warps, filters, and PDF generation/merge/split/rotate/optimize directly on the client device.
5. **Backend API Proxy (`server.ts`):** Express server serving the web app and exposing `/api/health`, `/api/ocr`, `/api/ai/summarize`, and `/api/ai/cleanup` with payload validation and CORS origin checks.
6. **Gemini AI Integration (`@google/genai`):** Invoked strictly from `server.ts` using server-side credentials to return schema-validated JSON responses for OCR and summarization.

```mermaid
flowchart LR
  subgraph Device["User Device (Web PWA / Android APK)"]
    UI["React 19 + Vite UI"]
    CV["Vision & Image Processor\n(Canvas 2D CV / OpenCV.js)"]
    PDF["PDF Engine\n(jsPDF + pdf-lib)"]
    IDB[("IndexedDB\nviscaner-local-db")]
    CAP["Capacitor 7 Native Bridge\n(Share, Filesystem, Back, Keyboard)"]

    UI --> CV
    UI --> PDF
    UI <--> IDB
    UI <--> CAP
  end

  subgraph Server["VISCANER Backend (Express server.ts)"]
    PROXY["/api/health\n/api/ocr\n/api/ai/summarize\n/api/ai/cleanup"]
    KEY["GEMINI_API_KEY\n(Server Environment Only)"]
    PROXY --> KEY
  end

  GEMINI["Google Gemini API\n(@google/genai)"]

  UI -- "HTTPS JSON (User-Initiated OCR/AI Only)" --> PROXY
  PROXY -- "Authenticated Request" --> GEMINI
```

---

## Security & Privacy

- **Server-Side API Key Isolation:** `GEMINI_API_KEY` is read exclusively by `server.ts` (`process.env.GEMINI_API_KEY`). Never embed `GEMINI_API_KEY` in frontend code, Android APK assets, or any `VITE_*` variable (do **not** define `VITE_GEMINI_API_KEY`).
- **HTTPS Backend Proxy Enforcement:** On Android APK, remote proxy URLs configured via `VITE_API_BASE_URL` or **Settings > Server Proxy AI OCR** must use `https://` (`src/services/apiConfig.ts` rejects public `http://`, `javascript:`, and `file://` URLs; loopback `localhost`, `127.0.0.1`, and Android emulator `10.0.2.2` are permitted for local development only).
- **Explicit CORS Allowlist (`server.ts`):** `/api/*` responds with `Access-Control-Allow-Origin` only for Capacitor origins (`https://localhost`, `capacitor://localhost`), local development origins (`http://localhost`, `http://localhost:3000`, `http://127.0.0.1:3000`), the configured `APP_URL` origin, and any comma-separated origins in `ALLOWED_CORS_ORIGINS`.
- **Proxy Request Validation:** `server.ts` disables `x-powered-by`, enforces a `25 MB` JSON body limit, restricts OCR uploads to `image/jpeg`, `image/jpg`, `image/png`, and `image/webp`, caps base64 payloads at `24 MB`, and caps text inputs at `150,000` characters.
- **Android Container Hardening:** Configured with `android:allowBackup="false"`, `settings.setAllowFileAccess(false)`, `cleartext: false`, `allowMixedContent: false`, `webContentsDebuggingEnabled: false`, non-exported `FileProvider`, and minimal scoped permissions (`CAMERA`, `READ_MEDIA_IMAGES`, and `maxSdkVersion`-scoped legacy storage permissions).
- **Local-First Document Privacy:** Scanned images and documents remain stored locally in IndexedDB. VISCANER does not upload documents silently in the background; document images or OCR text are transmitted to `/api/*` only when the user explicitly triggers OCR, summarization, or text cleanup.
- **Scope Note:** VISCANER does not claim third-party security certifications or formal regulatory compliance.

---

## Installation & Development

### Prerequisites

- **Bun** (1.2+ / 1.4+, matching `bun.lock`)
- **Node.js 22 LTS** (required for Capacitor CLI compatibility)
- **JDK 21** and **Android SDK 35** *(only required for local Android APK/AAB builds)*

### Setup & Run Locally

```bash
# 1. Install dependencies using the frozen Bun lockfile
bun install --frozen-lockfile

# 2. Create your local environment file from the template
cp .env.example .env
# Edit .env and set GEMINI_API_KEY for server-side AI OCR features

# 3. Start the Express + Vite development server on port 3000
bun run dev
```

### Available npm / Bun Scripts

| Script | Command | Purpose |
| --- | --- | --- |
| `dev` | `bun run dev` | Starts `tsx server.ts` with Vite middleware on port `3000` |
| `start` | `bun run start` | Runs production Express server (`node server.ts`, serving `dist/`) |
| `lint` | `bun run lint` | Runs TypeScript strict check (`tsc --noEmit`) |
| `test` | `bun run test` | Executes Vitest unit test suite (`vitest run`) |
| `build` | `bun run build` | Builds production web & PWA assets into `dist/` |
| `cap:sync` | `bun run cap:sync` | Syncs `dist/` and Capacitor plugins into `android/` |
| `android:sync` | `bun run android:sync` | Runs `bun run build` followed by `bunx cap sync android` |
| `android:apk:debug` | `bun run android:apk:debug` | Builds web assets, syncs Capacitor, and compiles Debug APK |
| `android:apk:release` | `bun run android:apk:release` | Builds signed Release APK (requires signing config) |
| `android:aab:release` | `bun run android:aab:release` | Builds signed Android App Bundle for Google Play (requires signing config) |

---

## Environment Configuration

Template file: [`.env.example`](./.env.example). Never commit `.env` or real secrets to version control.

| Variable | Scope | Required | Description |
| --- | --- | --- | --- |
| `GEMINI_API_KEY` | **Server only** (`server.ts`) | Required for AI OCR, summary, and cleanup | Google Gemini API key. Never expose to the browser or APK. |
| `APP_URL` | **Server only** (`server.ts`) | Optional | Public origin URL of the hosted service; automatically added to the `/api/*` CORS allowlist. |
| `ALLOWED_CORS_ORIGINS` | **Server only** (`server.ts`) | Optional | Comma-separated additional HTTPS origins allowed to call `/api/*`. Capacitor Android origins are allowed automatically. |
| `VITE_API_BASE_URL` | **Frontend build-time** (`vite build`) | Optional (for Android APK) | Public HTTPS URL of the VISCANER backend proxy (for example `https://your-backend.example.com`). Leave empty for same-origin web deployments. Can also be configured at runtime in **Settings > Server Proxy AI OCR**. |

---

## Android Build

Detailed Android build, signing, and sideloading instructions are also documented in [`ANDROID_BUILD_AND_INSTALL.md`](./ANDROID_BUILD_AND_INSTALL.md).

### Option 1: GitHub Actions (Automated Build)

Workflow file: [`.github/workflows/android-build.yml`](./.github/workflows/android-build.yml)  
GitHub Actions page: https://github.com/viciramadhan/VISCANER/actions/workflows/android-build.yml

1. Open the **Actions** tab in the GitHub repository.
2. Select the **Build Android APK & AAB** workflow.
3. Click **Run workflow** (or push commits to `main`). Optional workflow inputs allow specifying `api_base_url` and whether to bundle local OpenCV.js (`bundle_offline_opencv`, default `true`).
4. Wait for all build, test, Gradle `assembleDebug`, and APK verification steps to finish.
5. Download the `AI_DOCUMENT_SCANNER_V1.0_DEBUG` artifact from the completed workflow run.

### Option 2: Local Android Build

```bash
bun install --frozen-lockfile
# Optional: point the APK at your HTTPS backend proxy before building
# export VITE_API_BASE_URL="https://your-backend.example.com"
bun run android:apk:debug
```

Verified output path (defined in [`android/app/build.gradle`](./android/app/build.gradle)):

```text
android/app/build/outputs/apk/debug/AI_DOCUMENT_SCANNER_V1.0_DEBUG.apk
```

To inspect or build inside Android Studio:

```bash
bun run android:sync
bun run cap:open:android
```

---

## QA & Build Verification

Latest verified automated build & QA baseline:

| Verification Item | Result |
| --- | --- |
| Commit | `a6a4d893062f8216342ae068ffcd51927ae535e3` |
| Branch | `main` |
| GitHub Actions Run | Run #5 — **SUCCESS** ([View Run](https://github.com/viciramadhan/VISCANER/actions/runs/47304892416)) |
| Unit Tests (`bun run test`) | **30/30 PASS** (6 Vitest suites) |
| TypeScript Lint (`bun run lint`) | **PASS** (0 errors) |
| Production Build (`bun run build`) | **PASS** |
| Capacitor Sync (`bunx cap sync android`) | **PASS** (7 Android plugins) |
| Gradle Debug Build (`./gradlew assembleDebug`) | **PASS** |
| APK Integrity Verification (`unzip -t`, manifest, web assets) | **PASS** |
| Package ID (`aapt2 dump badging`) | `com.aidocumentscanner.app` |

### Physical Device Testing Still Required

The results above confirm automated compilation, unit tests, static checks, and APK packaging only. They do **not** verify full real-world behavior on physical Android hardware. The following areas still require testing on a physical Android smartphone:

- Camera initialization, runtime permissions (allow/deny/permanently denied), and rapid Back press during camera startup.
- Front/rear camera switching, hardware zoom, tap-to-focus, and flash/torch controls.
- Live Gemini AI OCR quality on real photographed documents (printed text, receipts, tables, angled/low-light pages). No OCR accuracy percentage is claimed prior to real-document benchmarking.
- Android Share Sheet handoff for both scanned documents and imported PDFs.
- Android hardware/gesture Back navigation across all screens, modals, and double-back exit from Home.
- Behavior when device storage is nearly full (`QuotaExceededError` recovery flow).
- IndexedDB persistence across force-close and app relaunch.

---

## Download & Installation

### Installing the Debug APK on Android

1. Open the latest successful workflow run on GitHub Actions (for example, [Run #5](https://github.com/viciramadhan/VISCANER/actions/runs/47304892416)).
2. Under **Artifacts**, download **`AI_DOCUMENT_SCANNER_V1.0_DEBUG`** and extract `AI_DOCUMENT_SCANNER_V1.0_DEBUG.apk`.
3. Transfer the `.apk` file to your Android phone (or download it directly on the device) and tap it in the **Files** app.
4. When prompted for unknown app installation, open **Settings** and enable **Allow from this source**.
5. Tap **Install**, open **VISCANER**, and grant camera permission when prompted.

### Build Artifact Types

| Artifact | Filename | Purpose | Requirements |
| --- | --- | --- | --- |
| Debug APK | `AI_DOCUMENT_SCANNER_V1.0_DEBUG.apk` | Internal QA and device testing | Built automatically on every CI run |
| Signed Release APK | `AI_DOCUMENT_SCANNER_V1.0_RELEASE.apk` | Direct sideload distribution outside Play Store | Requires configured signing keystore & secrets |
| Android App Bundle (AAB) | `AI_DOCUMENT_SCANNER_V1.0.aab` | Google Play Store submission | Requires configured signing keystore & secrets |

To enable automated Signed Release APK and AAB generation in GitHub Actions, configure all four repository secrets (`ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD`). Local release builds read `android/keystore.properties` (excluded via `.gitignore`).

---

## Project Structure

```text
VISCANER/
├── .github/
│   └── workflows/
│       └── android-build.yml          # Automated Bun + Capacitor + Gradle APK/AAB pipeline
├── android/                           # Capacitor 7 Android native project (com.aidocumentscanner.app)
│   ├── app/
│   │   ├── build.gradle
│   │   └── src/main/
│   │       ├── AndroidManifest.xml
│   │       └── java/com/aidocumentscanner/app/MainActivity.java
│   ├── gradle/
│   └── variables.gradle               # Android SDK 23..35 & AndroidX versions
├── public/                            # Static PWA icons and optional vendor/opencv.js
├── src/
│   ├── __tests__/                     # Vitest test suites (30 tests across 6 files)
│   ├── components/                    # Views (Camera, Editor, Preview, Library, Tools, Settings) & ui/
│   ├── hooks/                         # Online status & PWA install hooks
│   ├── services/                      # Camera, Vision/CV, Image Processor, OCR, PDF, IndexedDB, Native Bridge
│   ├── types/                         # Shared TypeScript document & settings models
│   ├── utils/                         # Formatting helpers
│   ├── App.tsx
│   ├── index.css
│   └── main.tsx
├── .env.example                       # Server & frontend environment variable template
├── ANDROID_BUILD_AND_INSTALL.md       # Detailed Android build & sideload guide
├── bun.lock                           # Locked Bun dependency graph
├── capacitor.config.ts                # Capacitor 7 Android configuration
├── index.html                         # Web/PWA entry point
├── package.json                       # Scripts & dependencies
├── server.ts                          # Express static host & Gemini AI proxy (/api/*)
├── tsconfig.json
└── vite.config.ts                     # Vite 8 + Tailwind CSS + VitePWA configuration
```

---

## Future Improvements

The following items are **potential future enhancements** (not currently implemented):

- Real-world Android device QA benchmark across multiple Android versions and camera hardware profiles, plus screenshots added to this README.
- Automated Playwright/Appium end-to-end UI tests and real-document OCR benchmark datasets.
- Optional code-splitting for large Vite bundles (such as PDF libraries) to further reduce initial web load time.
- Encrypted backup archives or optional user-controlled cloud synchronization.

---

## License & Contribution

- **License:** No `LICENSE` file is currently defined in this repository. All rights remain unspecified until a formal license is added by the repository maintainer.
- **Contribution:** Public contribution guidelines have not yet been established for this repository.
