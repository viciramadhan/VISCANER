# VISCANER — Panduan Deployment Google Cloud Run (WP-09)

Panduan ini menjelaskan langkah manual untuk mendeploy backend VISCANER (`com.viciramadhan.viscaner`) ke **Google Cloud Run** dengan penyimpanan persisten **Google Cloud Firestore** dan manajemen rahasia menggunakan **Google Cloud Secret Manager**.

> **Catatan Keamanan:** Jangan pernah menyimpan file JSON Service Account, API key, atau signing secret di repository Git atau di dalam image Docker.

---

## 1. Prasyarat

- Akun Google Cloud dengan Billing aktif.
- `gcloud` CLI terpasang (`gcloud --version`).
- Akun Google Play Console yang sudah terhubung dengan aplikasi `com.viciramadhan.viscaner`.
- Service Account Google Play Developer API yang sudah diberi izin **View financial data, orders, and cancellation survey responses** serta **Manage orders and subscriptions** di Play Console.

---

## 2. Buat Google Cloud Project & Aktifkan API

```bash
export PROJECT_ID="viscaner-prod"          # Ganti dengan Project ID unik milik Anda
export REGION="asia-southeast2"            # Jakarta (atau asia-southeast1 untuk Singapura)
export SERVICE_NAME="viscaner-backend"
export REPO_NAME="viscaner"

gcloud projects create "$PROJECT_ID" --name="VISCANER Production"
gcloud config set project "$PROJECT_ID"

# Aktifkan API yang dibutuhkan
gcloud services enable \
  run.googleapis.com \
  cloudbuild.googleapis.com \
  artifactregistry.googleapis.com \
  secretmanager.googleapis.com \
  firestore.googleapis.com \
  pubsub.googleapis.com \
  androidpublisher.googleapis.com \
  playintegrity.googleapis.com
```

---

## 3. Siapkan Database Google Cloud Firestore (Mode Native)

Firestore digunakan untuk menyimpan entitlement Pro, kuota harian per perangkat/fitur, reservasi refund sekali pakai, nonce reward iklan, dan nonce anti-replay Play Integrity secara konsisten antar-instance Cloud Run.

```bash
gcloud firestore databases create \
  --database="(default)" \
  --location="$REGION" \
  --type=firestore-native
```

> Catatan: Dokumen hasil scan milik pengguna tetap tersimpan lokal di perangkat pengguna (IndexedDB). Firestore hanya menyimpan metadata entitlement, kuota, dan nonce keamanan backend.

---

## 4. Buat Service Account Runtime untuk Cloud Run (Least Privilege)

```bash
export RUNTIME_SA_NAME="viscaner-cloudrun-sa"
export RUNTIME_SA="${RUNTIME_SA_NAME}@${PROJECT_ID}.iam.gserviceaccount.com"

gcloud iam service-accounts create "$RUNTIME_SA_NAME" \
  --display-name="VISCANER Cloud Run Runtime SA"

# Izin membaca/menulis Firestore (entitlements, quotas, nonces)
gcloud projects add-iam-policy-binding "$PROJECT_ID" \
  --member="serviceAccount:${RUNTIME_SA}" \
  --role="roles/datastore.user"

# Izin membaca secret dari Secret Manager
gcloud projects add-iam-policy-binding "$PROJECT_ID" \
  --member="serviceAccount:${RUNTIME_SA}" \
  --role="roles/secretmanager.secretAccessor"
```

---

## 5. Simpan Secret di Google Cloud Secret Manager

Buat seluruh secret di bawah ini (ganti placeholder nilai dengan nilai asli Anda, **jangan simpan nilai di file repo**):

```bash
# 1. Gemini API Key (wajib untuk fitur AI: OCR cloud, terjemahan, ringkasan, restorasi, excel)
printf '%s' 'ISI_GEMINI_API_KEY_ANDA' | gcloud secrets create GEMINI_API_KEY --data-file=-

# 2. HMAC Signing Secret untuk token sesi entitlement (buat minimal 64 karakter acak)
openssl rand -hex 32 | tr -d '\n' | gcloud secrets create ENTITLEMENT_SIGNING_SECRET --data-file=-

# 3. Token verifikasi webhook Google Play RTDN (buat minimal 48 karakter acak)
openssl rand -hex 24 | tr -d '\n' | gcloud secrets create PLAY_RTDN_VERIFICATION_TOKEN --data-file=-

# 4. JSON Service Account Google Play Developer API (untuk verifikasi pembelian & acknowledge)
gcloud secrets create GOOGLE_PLAY_SERVICE_ACCOUNT_JSON --data-file=/path/lokal/ke/play-service-account.json

# 5. JSON Service Account Play Integrity API (opsional di tahap uji tertutup, wajib saat PLAY_INTEGRITY_POLICY=strict)
gcloud secrets create PLAY_INTEGRITY_SERVICE_ACCOUNT_JSON --data-file=/path/lokal/ke/play-integrity-sa.json
```

---

## 6. Buat Artifact Registry & Build Image Container

```bash
gcloud artifacts repositories create "$REPO_NAME" \
  --repository-format=docker \
  --location="$REGION" \
  --description="VISCANER Cloud Run container images"

export IMAGE_URI="${REGION}-docker.pkg.dev/${PROJECT_ID}/${REPO_NAME}/${SERVICE_NAME}:$(git rev-parse --short HEAD)"

gcloud builds submit --tag "$IMAGE_URI" .
```

---

## 7. Deploy ke Google Cloud Run

```bash
export PROJECT_NUMBER=$(gcloud projects describe "$PROJECT_ID" --format='value(projectNumber)')

gcloud run deploy "$SERVICE_NAME" \
  --image="$IMAGE_URI" \
  --region="$REGION" \
  --platform=managed \
  --service-account="$RUNTIME_SA" \
  --allow-unauthenticated \
  --port=8080 \
  --cpu=1 \
  --memory=512Mi \
  --concurrency=80 \
  --timeout=60 \
  --min-instances=0 \
  --max-instances=10 \
  --set-env-vars="NODE_ENV=production,STORAGE_BACKEND=firestore,REQUIRE_PERSISTENT_STORAGE=true,FIRESTORE_PROJECT_ID=${PROJECT_ID},FIRESTORE_DATABASE_ID=(default),FIRESTORE_COLLECTION_PREFIX=viscaner,GOOGLE_PLAY_PACKAGE_NAME=com.viciramadhan.viscaner,GOOGLE_PLAY_APPLICATION_ID=com.viciramadhan.viscaner,EXPECTED_ANDROID_PACKAGE_ID=com.viciramadhan.viscaner,GOOGLE_CLOUD_PROJECT_NUMBER=${PROJECT_NUMBER},PLAY_INTEGRITY_POLICY=optional,CORS_ALLOWED_ORIGINS=https://localhost,capacitor://localhost,http://localhost" \
  --set-secrets="GEMINI_API_KEY=GEMINI_API_KEY:latest,ENTITLEMENT_SIGNING_SECRET=ENTITLEMENT_SIGNING_SECRET:latest,PLAY_RTDN_VERIFICATION_TOKEN=PLAY_RTDN_VERIFICATION_TOKEN:latest,GOOGLE_PLAY_SERVICE_ACCOUNT_JSON=GOOGLE_PLAY_SERVICE_ACCOUNT_JSON:latest,PLAY_INTEGRITY_SERVICE_ACCOUNT_JSON=PLAY_INTEGRITY_SERVICE_ACCOUNT_JSON:latest"
```

> **Penting:**
> - Jika Anda memiliki domain web kustom (misalnya `https://viscaner.example.com`), tambahkan ke `CORS_ALLOWED_ORIGINS` (dipisah koma, **tanpa `*`**).
> - Setelah pengujian Google Play Closed Testing berjalan stabil dan sertifikat signing Play App Signing (SHA-256) terkonfirmasi, ubah `PLAY_INTEGRITY_POLICY=strict` dan tambahkan `PLAY_INTEGRITY_CERT_SHA256_DIGESTS=<SHA256_PLAY_APP_SIGNING>`.

---

## 8. Verifikasi Health Check Setelah Deployment

```bash
export SERVICE_URL=$(gcloud run services describe "$SERVICE_NAME" --region="$REGION" --format='value(status.url)')
echo "Cloud Run URL: $SERVICE_URL"

# 1. Probe ringan Cloud Run
curl -i "${SERVICE_URL}/health"

# 2. Status diagnostik backend (tanpa membocorkan secret)
curl -s "${SERVICE_URL}/api/health" | jq .
```

Pastikan pada output `/api/health`:
- `storage.backend` bernilai `"firestore"`
- `storage.persistentMultiInstance` bernilai `true`
- `storage.signingSecretConfigured` bernilai `true`
- `monetization.billingConfigured` bernilai `true`
- `monetization.rtdnConfigured` bernilai `true`

---

## 9. Hubungkan Webhook RTDN (Google Play Real-Time Developer Notifications)

1. Buat topik Pub/Sub (mis. `viscaner-play-rtdn`) dan beri role `roles/pubsub.publisher` ke `google-play-developer-notifications@system.gserviceaccount.com`.
2. Masukkan nama topik `projects/${PROJECT_ID}/topics/viscaner-play-rtdn` di **Google Play Console -> Monetize -> Monetization setup**.
3. Buat Push Subscription atau layanan relay yang mengirim HTTP `POST` ke `${SERVICE_URL}/api/billing/rtdn` dengan header `Authorization: Bearer <PLAY_RTDN_VERIFICATION_TOKEN>` (atau header `x-viscaner-rtdn-token`).

---

## 10. Hubungkan Build Android Release ke Cloud Run

Setelah `${SERVICE_URL}` aktif (HTTPS), setel GitHub Secret `VITE_API_BASE_URL` pada repository ke `${SERVICE_URL}` (tanpa trailing slash), lalu jalankan workflow build Android release (`android-build.yml`).
