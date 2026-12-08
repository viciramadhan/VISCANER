# Security Summary

**Reviewed Files**: 22
**Issues Resolved**: 6

### Issues Resolved
| Area | File | Line | What Was Happening | Impact | Status | How It Was Fixed |
|---|---|---|---|---|---|---|
| Cleartext Network Enforcement | `android/app/src/main/AndroidManifest.xml`, `android/app/src/main/res/xml/network_security_config.xml` | 41 | The Android manifest did not explicitly declare `usesCleartextTraffic="false"` or a system-CA-only Network Security Configuration. | Medium | Fixed | Added `network_security_config.xml` disabling cleartext HTTP and trusting only system CAs, and linked it in `AndroidManifest.xml` with `android:usesCleartextTraffic="false"`. |
| Overly Broad FileProvider Scope | `android/app/src/main/res/xml/file_paths.xml` | 3 | FileProvider exposed `<external-path path="." />` (root shared external storage) even though exports only write to `Documents/VISCANER/` and app-private cache/files. | Medium | Fixed | Scoped `<external-path>` strictly to `Documents/VISCANER/` while keeping app-private `external-files-path`, `external-cache-path`, `cache-path`, and `files-path`. |
| Missing HTTP Security & No-Store Headers | `server.ts` | 183 | Sensitive document OCR API responses did not emit `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `Referrer-Policy`, or `Strict-Transport-Security`. | Medium | Fixed | Added Express security-header middleware enforcing `nosniff`, `no-referrer`, HTTPS HSTS, and strict `Cache-Control: no-store` on all `/api/*` routes. |
| Production CORS Localhost Exposure | `src/server/cors.ts` | 14 | Plain HTTP localhost origins (`http://localhost`, `http://localhost:3000`, `http://127.0.0.1:3000`) remained allowlisted even when `NODE_ENV=production`. | Low | Fixed | Restricted plain HTTP localhost origins to non-production mode while keeping Capacitor native origins (`https://localhost`, `capacitor://localhost`) explicitly allowed. |
| Sensitive Log Leakage & Internal URL Guard | `server.ts` | 89 | Catch blocks logged raw upstream error messages without redacting key/token patterns, and `RESTORATION_MODEL_URL` did not explicitly reject internal metadata/private IP ranges. | Medium | Fixed | Added `sanitizeLogError` (redacting API keys, bearer tokens, and inline base64 data) across all API error handlers and `isBlockedInternalHostname` blocking cloud metadata and private IP ranges. |
| Unvalidated Release Backend URL & Temporary Assets | `vite.config.ts`, `.github/workflows/android-build.yml`, `android/app/build.gradle` | 11 | Release builds could proceed without a valid HTTPS `VITE_API_BASE_URL`, without R8 minification/signing verification, or if temporary chat assets lingered in `public/assets/aistudio`. | Medium | Fixed | Enforced fail-fast HTTPS `VITE_API_BASE_URL` validation on Release builds (`REQUIRE_PRODUCTION_API_URL=true`), enabled R8 + `apksigner`/`jarsigner` verification + always-run keystore cleanup, and stripped `assets/aistudio` automatically. |

### Safeguards Verified
| Area | File | How It's Protected |
|---|---|---|
| API Keys & Credentials | `server.ts`, `src/services/apiConfig.ts`, `.gitignore` | `GEMINI_API_KEY` and Play Integrity service account credentials live exclusively in server `process.env` and never appear in frontend code, APK/AAB assets, or logs. Signing keystores and `.p12`/`.jks`/`.pem` files are blocked in `.gitignore`. |
| Android Permissions | `android/app/src/main/AndroidManifest.xml`, `PhotoPickerPlugin.kt` | Uses Android System Photo Picker (`PickVisualMedia`) and explicitly removes `READ_MEDIA_IMAGES`, `READ_EXTERNAL_STORAGE`, and `WRITE_EXTERNAL_STORAGE` via `tools:node="remove"`. |
| Native OCR File Confinement | `android/app/src/main/java/com/viciramadhan/viscaner/ocr/MlKitTextRecognitionPlugin.kt` | Canonicalizes paths and verifies files stay strictly inside app-private `cacheDir`, `filesDir`, or `externalCacheDir` and app-owned `content://` authorities. |
| Anti-Abuse & Quota Controls | `src/server/playIntegrity.ts`, `src/server/rateLimit.ts`, `src/server/quotaStore.ts` | Enforces sliding-window rate limits, canonical SHA-256 requestHash binding, persistent single-use replay nonce rejection, and daily per-install/IP/global quotas. |
| Dependency Audit | `bun.lock` (`bun audit`) | Audited lockfile; flagged advisories (`tar`, `glob`, `minimatch`) exist solely in build-time CLI tooling (`@capacitor/cli`, `vite-plugin-pwa`) and are not bundled into the Android WebView runtime or Express API server. |

## PoC Verification

### 1. Cloud Metadata URL Guard on External Restoration Endpoint
#### Summary
| Field | Value |
|---|---|
| Issue Type | Internal / Cloud Metadata URL Access Guard |
| Impact | Medium |
| Affected File | `server.ts:98`, `server.ts:366` |
| Test Scenario | `RESTORATION_MODEL_URL=https://169.254.169.254/latest/meta-data/` or `https://metadata.google.internal/` |

#### How It Was Fixed
Added `isBlockedInternalHostname()` inside `getValidatedRestorationModelUrl()` to reject cloud metadata hostnames and private/link-local IP ranges before any outbound `fetch` occurs.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | `getValidatedRestorationModelUrl()` parses `process.env.RESTORATION_MODEL_URL` via `new URL(raw)`. | URL parsed into hostname `169.254.169.254` |
| 2 | Calls `isBlockedInternalHostname(parsed.hostname)` at `server.ts:369`. | Returns `true` immediately |
| 3 | Function returns `null`; outbound `fetch` is never executed. | **Handled Safely** |

#### Conclusion
**Fix Verified** — Internal metadata and private network hosts can no longer be contacted via `RESTORATION_MODEL_URL`.

### 2. Sensitive API Key & Bearer Token Log Redaction
#### Summary
| Field | Value |
|---|---|
| Issue Type | Sensitive Credential Exposure in Server Error Logs |
| Impact | Medium |
| Affected File | `server.ts:89` |
| Test Scenario | Upstream error message containing `AIzaSyDummySecretKey1234567890abcdef` and `Bearer eyJhbGci...` |

#### How It Was Fixed
Routed all API route `catch` loggers through `sanitizeLogError()`, replacing Google API key patterns, bearer tokens, and inline base64 image blobs with redaction placeholders and truncating output to 320 characters.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Upstream error enters catch block in `/api/ocr` (or any `/api/ai/*` route). | Passed to `sanitizeLogError(err)` |
| 2 | Regex replacements at `server.ts:91-94` scrub `AIza...`, `Bearer ...`, and `data:image/...;base64,...`. | Sensitive strings replaced with `[REDACTED_*]` |
| 3 | Only the scrubbed short summary is written to `console.error`. | **Handled Safely** |

#### Conclusion
**Fix Verified** — Credentials and raw document image payloads cannot leak into production server error logs.

### 3. Production Release Build Enforcement for `VITE_API_BASE_URL`
#### Summary
| Field | Value |
|---|---|
| Issue Type | Missing / Insecure Backend URL in Play Store Release Build |
| Impact | Medium |
| Affected File | `vite.config.ts:11`, `.github/workflows/android-build.yml:275` |
| Test Scenario | Running release build with `REQUIRE_PRODUCTION_API_URL=true` and `VITE_API_BASE_URL=""` or `http://example.com` or `https://localhost:3000` |

#### How It Was Fixed
Added a compile-time release guard in `vite.config.ts` and a dedicated CI gate step in `.github/workflows/android-build.yml` that abort Release APK/AAB builds unless `VITE_API_BASE_URL` is a non-empty public `https://` origin.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Release script or CI sets `REQUIRE_PRODUCTION_API_URL=true` and invokes Vite build. | Enters guard at `vite.config.ts:13` |
| 2 | Empty, non-HTTPS, or loopback URL fails validation at `vite.config.ts:15-41`. | Throws explicit build error |
| 3 | Build halts before producing any Release APK or AAB. | **Handled Safely** |

#### Conclusion
**Fix Verified** — Play Store Release AAB/APK builds cannot silently ship without a valid HTTPS backend endpoint.
