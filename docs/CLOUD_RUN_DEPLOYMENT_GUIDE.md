# VISCANER — Panduan Infrastruktur & Deployment Google Cloud Run (WP-09.2)

Panduan resmi ini menyiapkan seluruh infrastruktur backend **VISCANER** (`com.viciramadhan.viscaner`) di **Google Cloud Run** dengan prinsip **least-privilege IAM**, **zero-secret in code/image**, **Firestore Native Mode + TTL**, **Pub/Sub Push OIDC JWT**, **validasi konfigurasi otomatis**, serta **prosedur rollback tanpa downtime**.

> **ATURAN KERAS KEAMANAN:**
> 1. Jangan pernah menaruh file JSON Service Account, API key, HMAC signing secret, atau keystore Android di repository Git, `deploy/cloudrun.env.yaml`, `deploy/cloudrun.prod.yaml`, frontend (`VITE_*`), maupun image Docker.
> 2. File `deploy/cloudrun.env.yaml` adalah **template** berisi placeholder `REPLACE_WITH_*` — selalu salin ke `deploy/cloudrun.prod.yaml` (sudah di-`.gitignore`) dan luluskan `bun run deploy:validate` sebelum menjalankan `gcloud run deploy`.

---

## 1. Prasyarat

- Akun Google Cloud dengan Billing aktif.
- `gcloud` CLI terpasang (`gcloud --version`) dan sudah login (`gcloud auth login`).
- Akun Google Play Console yang mengelola aplikasi **`com.viciramadhan.viscaner`**.
- Repository VISCANER terbaru di mesin lokal dengan `bun` / Node.js 22 tersedia untuk menjalankan `bun run deploy:validate`.

---

## 2. Matriks IAM Permission (Least Privilege)

Setiap identitas hanya diberikan hak akses minimum yang benar-benar diperlukan:

| Identitas / Principal | Scope Resource | Role / Permission Minimum | Tujuan |
| :--- | :--- | :--- | :--- |
| **Cloud Run Runtime SA**<br>`viscaner-cloudrun-sa@<PROJECT_ID>.iam.gserviceaccount.com` | Project `<PROJECT_ID>` | `roles/datastore.user` | Baca/tulis koleksi Firestore (entitlement, kuota, nonce, RTDN deduplikasi). |
| **Cloud Run Runtime SA** | **Per-Secret** (4 secret saja, bukan seluruh project) | `roles/secretmanager.secretAccessor` pada:<br>• `GEMINI_API_KEY`<br>• `ENTITLEMENT_SIGNING_SECRET`<br>• `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON`<br>• `PLAY_INTEGRITY_SERVICE_ACCOUNT_JSON` | Membaca 4 secret runtime saat container Cloud Run start. |
| **Cloud Run Runtime SA** | Project `<PROJECT_ID>` | `roles/logging.logWriter` | Menulis log terstruktur Cloud Run ke Cloud Logging. |
| **Pub/Sub Push OIDC SA**<br>`viscaner-pubsub-push@<PROJECT_ID>.iam.gserviceaccount.com` | Tidak ada role DB/Secret/Admin | *(Zero project role — hanya identitas OIDC)* | Identitas token OIDC JWT yang diverifikasi oleh endpoint `/api/billing/rtdn`. |
| **Pub/Sub Service Agent**<br>`service-<PROJECT_NUMBER>@gcp-sa-pubsub.iam.gserviceaccount.com` | Service Account `viscaner-pubsub-push` | `roles/iam.serviceAccountTokenCreator` | Mengizinkan Pub/Sub menandatangani OIDC JWT atas nama `viscaner-pubsub-push`. |
| **Google Play RTDN Publisher**<br>`google-play-developer-notifications@system.gserviceaccount.com` | Topic `viscaner-play-rtdn` | `roles/pubsub.publisher` | Mengizinkan Google Play mengirim event langganan (RTDN) ke topik Pub/Sub. |
| **Play Developer API SA**<br>*(disimpan di secret `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON`)* | Google Play Console (`com.viciramadhan.viscaner`) | Play Console:<br>• *View financial data, orders, and cancellation survey responses*<br>• *Manage orders and subscriptions* | Verifikasi & acknowledge pembelian Google Play Billing di backend. |
| **Play Integrity API SA**<br>*(disimpan di secret `PLAY_INTEGRITY_SERVICE_ACCOUNT_JSON`)* | Google Play Console + GCP Project | Play Console: *Link Cloud Project* untuk Play Integrity API (`playintegrity.googleapis.com`) | Dekripsi & verifikasi token Play Integrity dari perangkat Android. |
| **Operator / CI Deployer**<br>*(akun manusia / CI)* | Project `<PROJECT_ID>` | `roles/run.admin`, `roles/cloudbuild.builds.editor`, `roles/artifactregistry.writer`, `roles/iam.serviceAccountUser` (pada `viscaner-cloudrun-sa`) | Build container, push ke Artifact Registry, deploy & rollback revisi Cloud Run. |

---

## 3. Buat Project Google Cloud & Aktifkan API

```bash
export PROJECT_ID="viscaner-prod"          # Ganti dengan Project ID unik Anda
export REGION="asia-southeast2"            # Jakarta (atau asia-southeast1 Singapura)
export SERVICE_NAME="viscaner-backend"
export REPO_NAME="viscaner"

gcloud projects create "$PROJECT_ID" --name="VISCANER Production"
gcloud config set project "$PROJECT_ID"
export PROJECT_NUMBER=$(gcloud projects describe "$PROJECT_ID" --format='value(projectNumber)')
echo "PROJECT_NUMBER=$PROJECT_NUMBER"

gcloud services enable \
  run.googleapis.com \
  cloudbuild.googleapis.com \
  artifactregistry.googleapis.com \
  secretmanager.googleapis.com \
  firestore.googleapis.com \
  pubsub.googleapis.com \
  androidpublisher.googleapis.com \
  playintegrity.googleapis.com \
  logging.googleapis.com
```

---

## 4. Siapkan Firestore Native Mode & Kebijakan TTL (`expireAt`)

Firestore hanya menyimpan state backend (entitlement, kuota harian, reservasi refund sekali pakai, nonce reward/Play Integrity, dan deduplikasi RTDN). **Dokumen hasil scan milik pengguna tetap 100% lokal di IndexedDB perangkat.**

```bash
# 1. Buat database Firestore Native Mode (default database)
gcloud firestore databases create \
  --database="(default)" \
  --location="$REGION" \
  --type=firestore-native

# 2. Aktifkan TTL otomatis pada field Timestamp native `expireAt` untuk 8 koleksi sementara
# PENTING: Koleksi `viscaner_entitlements` SENGAJA TIDAK memakai TTL karena menyimpan
# status langganan Pro permanen pengguna.
for COL in \
  viscaner_feature_quotas \
  viscaner_quota_reservations \
  viscaner_reward_nonces \
  viscaner_rtdn_events \
  viscaner_ai_quota_global \
  viscaner_ai_quota_install \
  viscaner_ai_quota_ip \
  viscaner_play_integrity_nonces; do
  gcloud firestore fields ttls update expireAt \
    --collection-group="$COL" \
    --enable-ttl
done

# 3. Verifikasi seluruh 8 kebijakan TTL sudah berstatus ACTIVE/CREATING
gcloud firestore fields ttls list --database="(default)"
```

Ringkasan 9 koleksi Firestore VISCANER:
- **8 Koleksi dengan TTL (`expireAt`)**: `viscaner_feature_quotas`, `viscaner_quota_reservations`, `viscaner_reward_nonces`, `viscaner_rtdn_events`, `viscaner_ai_quota_global`, `viscaner_ai_quota_install`, `viscaner_ai_quota_ip`, `viscaner_play_integrity_nonces`.
- **1 Koleksi Permanen (TANPA TTL)**: `viscaner_entitlements`.

---

## 5. Buat Service Account & Secret Manager (4 Secret Wajib)

### 5.1 Buat Service Account Runtime & Pub/Sub Push

```bash
export RUNTIME_SA_NAME="viscaner-cloudrun-sa"
export RUNTIME_SA="${RUNTIME_SA_NAME}@${PROJECT_ID}.iam.gserviceaccount.com"
export PUBSUB_PUSH_SA_NAME="viscaner-pubsub-push"
export PUBSUB_PUSH_SA="${PUBSUB_PUSH_SA_NAME}@${PROJECT_ID}.iam.gserviceaccount.com"

# 1. Service Account Runtime Cloud Run (least privilege)
gcloud iam service-accounts create "$RUNTIME_SA_NAME" \
  --display-name="VISCANER Cloud Run Runtime SA"

gcloud projects add-iam-policy-binding "$PROJECT_ID" \
  --member="serviceAccount:${RUNTIME_SA}" \
  --role="roles/datastore.user"

gcloud projects add-iam-policy-binding "$PROJECT_ID" \
  --member="serviceAccount:${RUNTIME_SA}" \
  --role="roles/logging.logWriter"

# 2. Service Account Khusus Pub/Sub Push OIDC (zero DB/Secret access)
gcloud iam service-accounts create "$PUBSUB_PUSH_SA_NAME" \
  --display-name="VISCANER Pub/Sub RTDN Push OIDC SA"
```

### 5.2 Simpan 4 Secret di Google Cloud Secret Manager & Ikat IAM Per-Secret

```bash
# 1. GEMINI_API_KEY (server-side only — JANGAN pernah ditaruh di frontend)
printf '%s' 'ISI_GEMINI_API_KEY_ANDA' | \
  gcloud secrets create GEMINI_API_KEY --replication-policy="automatic" --data-file=-

# 2. ENTITLEMENT_SIGNING_SECRET (64 karakter hex acak untuk tanda tangan HMAC sesi Pro)
openssl rand -hex 32 | tr -d '\n' | \
  gcloud secrets create ENTITLEMENT_SIGNING_SECRET --replication-policy="automatic" --data-file=-

# 3. GOOGLE_PLAY_SERVICE_ACCOUNT_JSON (JSON SA Play Developer API dari mesin lokal aman)
gcloud secrets create GOOGLE_PLAY_SERVICE_ACCOUNT_JSON \
  --replication-policy="automatic" \
  --data-file=/path/lokal/aman/play-developer-sa.json

# 4. PLAY_INTEGRITY_SERVICE_ACCOUNT_JSON (JSON SA Play Integrity API dari mesin lokal aman)
gcloud secrets create PLAY_INTEGRITY_SERVICE_ACCOUNT_JSON \
  --replication-policy="automatic" \
  --data-file=/path/lokal/aman/play-integrity-sa.json

# Berikan izin `secretAccessor` HANYA pada 4 secret tersebut (least privilege)
for SECRET_NAME in \
  GEMINI_API_KEY \
  ENTITLEMENT_SIGNING_SECRET \
  GOOGLE_PLAY_SERVICE_ACCOUNT_JSON \
  PLAY_INTEGRITY_SERVICE_ACCOUNT_JSON; do
  gcloud secrets add-iam-policy-binding "$SECRET_NAME" \
    --member="serviceAccount:${RUNTIME_SA}" \
    --role="roles/secretmanager.secretAccessor"
done
```

> **Rotasi Secret (Jika Suatu Saat Diperlukan):** Tambah versi baru dengan `gcloud secrets versions add <NAMA_SECRET> --data-file=...`, lalu deploy revisi Cloud Run baru (atau pin versi eksplisit saat rollback). Jangan pernah menghapus versi lama sebelum revisi baru terverifikasi sehat.

---

## 6. Siapkan Konfigurasi Non-Secret & Validasi Otomatis Sebelum Deploy

Salin template ke file lokal yang tidak pernah ter-commit ke Git (`deploy/*.prod.yaml` sudah masuk `.gitignore`):

```bash
cp deploy/cloudrun.env.yaml deploy/cloudrun.prod.yaml
```

> **Perhatian:** Jangan meneruskan `--env-vars-file=deploy/cloudrun.env.yaml` mentah ke `gcloud run deploy` sebelum seluruh placeholder `REPLACE_WITH_*` diganti pada salinan lokal `deploy/cloudrun.prod.yaml` (validator `deploy:validate` juga otomatis memblokir template mentah).

### Prosedur First-Deploy 2 Tahap (Menyelaraskan `APP_URL` & `PLAY_RTDN_OIDC_AUDIENCE`)

Karena URL publik Cloud Run (`https://viscaner-backend-<hash>-<region>.a.run.app`) baru diketahui secara pasti setelah deployment pertama:

#### Tahap A — Build Image & Deploy Awal (Mendapatkan `SERVICE_URL`)

1. Buat Artifact Registry repository dan build image Docker (Dockerfile multi-stage, non-root `USER node`, tanpa secret):
   ```bash
   gcloud artifacts repositories create "$REPO_NAME" \
     --repository-format=docker \
     --location="$REGION" \
     --description="VISCANER Cloud Run container images"

   export IMAGE_URI="${REGION}-docker.pkg.dev/${PROJECT_ID}/${REPO_NAME}/${SERVICE_NAME}:$(git rev-parse --short HEAD)"
   gcloud builds submit --tag "$IMAGE_URI" .
   ```

2. Isi `FIRESTORE_PROJECT_ID`, `GOOGLE_CLOUD_PROJECT_NUMBER`, dan `PLAY_RTDN_OIDC_SERVICE_ACCOUNT_EMAIL` pada `deploy/cloudrun.prod.yaml`. Untuk deploy awal pertama kali, jalankan:
   ```bash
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
     --env-vars-file=deploy/cloudrun.prod.yaml \
     --set-secrets="GEMINI_API_KEY=GEMINI_API_KEY:latest,ENTITLEMENT_SIGNING_SECRET=ENTITLEMENT_SIGNING_SECRET:latest,GOOGLE_PLAY_SERVICE_ACCOUNT_JSON=GOOGLE_PLAY_SERVICE_ACCOUNT_JSON:latest,PLAY_INTEGRITY_SERVICE_ACCOUNT_JSON=PLAY_INTEGRITY_SERVICE_ACCOUNT_JSON:latest"

   export SERVICE_URL=$(gcloud run services describe "$SERVICE_NAME" --region="$REGION" --format='value(status.url)')
   echo "Cloud Run URL: $SERVICE_URL"
   ```

#### Tahap B — Kunci `APP_URL`, `PLAY_RTDN_OIDC_AUDIENCE`, Validasi Otomatis, & Finalisasi Revisi

1. Perbarui `deploy/cloudrun.prod.yaml` dengan URL Cloud Run asli:
   - `APP_URL: "${SERVICE_URL}"`
   - `PLAY_RTDN_OIDC_AUDIENCE: "${SERVICE_URL}/api/billing/rtdn"`
   - `ALLOWED_CORS_ORIGINS: "https://localhost,capacitor://localhost,${SERVICE_URL}"` (atau tambahkan domain web resmi Anda; **dilarang `*`** dan **dilarang `http://`**).
2. Jalankan **Pre-Deployment Validator otomatis** (memeriksa 0 placeholder, 0 secret bocor, format CORS, kesesuaian `APP_URL` vs `PLAY_RTDN_OIDC_AUDIENCE` vs Pub/Sub audience, ketersediaan 4 secret di Secret Manager, Dockerfile, `.dockerignore`, dan bundle `dist/`):
   ```bash
   export EXISTING_SECRETS=$(gcloud secrets list --format='value(name)' | paste -sd, -)

   bun run build
   bun run deploy:validate -- \
     --env-file=deploy/cloudrun.prod.yaml \
     --pubsub-audience="${SERVICE_URL}/api/billing/rtdn" \
     --available-secrets="${EXISTING_SECRETS}"
   ```
   > Perintah di atas **WAJIB menghasilkan `RESULT: PASS`** (exit code 0). Jika gagal, perbaiki setiap error yang ditampilkan sebelum melanjutkan.

3. Deploy ulang konfigurasi final agar revisi aktif memakai `APP_URL` dan `PLAY_RTDN_OIDC_AUDIENCE` yang sudah valid:
   ```bash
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
     --env-vars-file=deploy/cloudrun.prod.yaml \
     --set-secrets="GEMINI_API_KEY=GEMINI_API_KEY:latest,ENTITLEMENT_SIGNING_SECRET=ENTITLEMENT_SIGNING_SECRET:latest,GOOGLE_PLAY_SERVICE_ACCOUNT_JSON=GOOGLE_PLAY_SERVICE_ACCOUNT_JSON:latest,PLAY_INTEGRITY_SERVICE_ACCOUNT_JSON=PLAY_INTEGRITY_SERVICE_ACCOUNT_JSON:latest"
   ```

> **Catatan CLI CORS:** Jika suatu saat Anda terpaksa mengubah `ALLOWED_CORS_ORIGINS` langsung via CLI tanpa YAML, wajib gunakan custom delimiter `gcloud` (contoh: `--update-env-vars="^@^ALLOWED_CORS_ORIGINS=https://localhost,capacitor://localhost,https://domain-anda.com"`), **jangan** memakai koma standar pada `--set-env-vars`.

---

## 7. Hubungkan Google Play RTDN dengan Pub/Sub Push OIDC JWT

Pastikan `--push-auth-token-audience` **sama persis karakter-demi-karakter** dengan `PLAY_RTDN_OIDC_AUDIENCE` di `deploy/cloudrun.prod.yaml`, dan `--push-auth-service-account` sama persis dengan `PLAY_RTDN_OIDC_SERVICE_ACCOUNT_EMAIL`:

```bash
# 1. Buat topik Pub/Sub & beri izin publish kepada Google Play
gcloud pubsub topics create viscaner-play-rtdn
gcloud pubsub topics add-iam-policy-binding viscaner-play-rtdn \
  --member="serviceAccount:google-play-developer-notifications@system.gserviceaccount.com" \
  --role="roles/pubsub.publisher"

# 2. Izinkan service agent Pub/Sub menandatangani OIDC JWT atas nama PUBSUB_PUSH_SA
gcloud iam service-accounts add-iam-policy-binding "$PUBSUB_PUSH_SA" \
  --member="serviceAccount:service-${PROJECT_NUMBER}@gcp-sa-pubsub.iam.gserviceaccount.com" \
  --role="roles/iam.serviceAccountTokenCreator"

# 3. Buat Push Subscription langsung ke Cloud Run /api/billing/rtdn dengan OIDC JWT
gcloud pubsub subscriptions create viscaner-play-rtdn-push \
  --topic=viscaner-play-rtdn \
  --push-endpoint="${SERVICE_URL}/api/billing/rtdn" \
  --push-auth-service-account="$PUBSUB_PUSH_SA" \
  --push-auth-token-audience="${SERVICE_URL}/api/billing/rtdn" \
  --ack-deadline=30 \
  --min-retry-delay=10s \
  --max-retry-delay=300s
```

Kemudian di **Google Play Console -> Monetize -> Monetization setup**:
1. Masukkan topic name: `projects/${PROJECT_ID}/topics/viscaner-play-rtdn`.
2. Klik **Send test notification** dan cek Cloud Run Logs untuk memastikan respons HTTP `200` (OIDC JWT valid, bukan `401`).

---

## 8. Verifikasi Pasca-Deployment

```bash
curl -i "${SERVICE_URL}/health"
curl -s "${SERVICE_URL}/api/health" | jq .
```

Checklist wajib pada respons `/api/health`:
- `status`: `"ok"`
- `storage.backend`: `"firestore"`
- `storage.persistentMultiInstance`: `true`
- `storage.signingSecretConfigured`: `true`
- `monetization.billingConfigured`: `true`
- `monetization.rtdnConfigured`: `true`
- `monetization.rtdnAuthMode`: `"oidc"`

Verifikasi keamanan tambahan:
- Request `POST ${SERVICE_URL}/api/billing/rtdn` **tanpa** header `Authorization: Bearer <OIDC_JWT>` wajib mengembalikan HTTP `401`.
- Request dari origin tak dikenal wajib ditolak CORS (tidak mengembalikan `Access-Control-Allow-Origin: *`).

---

## 9. Prosedur Rollback Tanpa Downtime (Zero-Downtime Rollback)

Jika revisi Cloud Run terbaru mengalami error, peningkatan 5xx, atau anomali billing/OCR:

```bash
# 1. Lihat daftar revisi aktif & sebelumnya beserta status trafik
gcloud run revisions list \
  --service="$SERVICE_NAME" \
  --region="$REGION" \
  --format="table(metadata.name,status.conditions[0].status,metadata.creationTimestamp)"

# 2. Alihkan 100% trafik seketika ke revisi sehat sebelumnya (tanpa rebuild / tanpa downtime)
export PREVIOUS_GOOD_REVISION="viscaner-backend-00001-abc"   # Ganti sesuai daftar di atas
gcloud run services update-traffic "$SERVICE_NAME" \
  --region="$REGION" \
  --to-revisions="${PREVIOUS_GOOD_REVISION}=100"

# 3. Verifikasi kesehatan layanan pasca-rollback
curl -i "${SERVICE_URL}/health"
curl -s "${SERVICE_URL}/api/health" | jq .
```

**Jika masalah disebabkan oleh rotasi secret terbaru** (bukan kode container):
```bash
# Cek daftar versi secret yang aktif
gcloud secrets versions list ENTITLEMENT_SIGNING_SECRET

# Pin kembali Cloud Run ke versi secret sehat sebelumnya (misal versi 1)
gcloud run services update "$SERVICE_NAME" \
  --region="$REGION" \
  --update-secrets="ENTITLEMENT_SIGNING_SECRET=ENTITLEMENT_SIGNING_SECRET:1"
```

---

## 10. Hubungkan Build Android Release & Aktivasi Play Integrity Strict

1. Setel GitHub Secret `VITE_API_BASE_URL` ke `${SERVICE_URL}` (HTTPS, tanpa trailing slash).
2. Jalankan workflow build Android release (`.github/workflows/android-build.yml`) dan unggah AAB ke track **Internal Testing / Closed Testing** Google Play Console.
3. Setelah sertifikat **Play App Signing** muncul di Play Console (*Setup -> App integrity*), ambil SHA-256 fingerprint (format base64url atau hex sesuai dokumentasi Play Integrity), lalu ubah di `deploy/cloudrun.prod.yaml`:
   - `PLAY_INTEGRITY_POLICY: "strict"`
   - `PLAY_INTEGRITY_CERT_SHA256_DIGESTS: "<SHA256_PLAY_APP_SIGNING>"`
4. Jalankan ulang `bun run deploy:validate -- --env-file=deploy/cloudrun.prod.yaml` dan deploy revisi baru.
