# SharmaERP — Cross-Project Architecture Audit

**Scope:** Read-only architecture audit across:
1. **Android Application:** `E:\sharmaerp` (React Native, Expo, TypeScript, AsyncStorage)
2. **Dashboard & Backend:** `E:\sharmaerp dashoboard` (Node.js, `node:sqlite`, Admin Dashboard, Render deployment)

---

## 1. Executive Summary

The backend (`E:\sharmaerp dashoboard\backend`) and Android app (`E:\sharmaerp`) currently share **only one live integration point**: `POST /api/registrations` via `src/services/registrationSync.ts`. All other user-facing features—coin balance, transaction history, account deletion, and backup/restore—are **purely local** in the Android app (`AsyncStorage`) and **not synchronized** with the SQLite backend or Admin Dashboard.

---

## 2. Cross-Project Feature Audit

### 2.1 Android Registration & Login vs. Backend Registration APIs
- **Android (`src/services/authStorage.ts`, `src/services/registrationSync.ts`):**
  - `loginWithMobile({ businessName, mobile })` normalizes Indian mobile numbers (strips `91` prefix on 12-digit numbers and leading `0` on 11-digit numbers) and validates `/^[6-9]\d{9}$/`.
  - Stores user and business profile locally in `AsyncStorage` (`@sharmaerp_user_<mobile>`, `@sharmaerp_business_<mobile>`, `@sharmaerp_active_mobile`).
  - Enqueues `{ fullName, mobile, queuedAt }` into `@sharmaerp_pending_registrations` and calls `POST ${EXPO_PUBLIC_SHARMAERP_API_URL}/api/registrations`.
- **Backend (`backend/server.js`, `backend/db.js`):**
  - `POST /api/registrations` is public and accepts `{ fullName, businessName, mobile }`.
  - `normalizeIndianMobile` in `db.js` strips `91` (12 digits) but **does not strip leading `0`** (11 digits), unlike Android's `normalizeMobileNumber`.
  - Duplicate mobile numbers update `last_login_iso` and increment `login_count` without creating a new user (`isNewUser: false`, HTTP `200`).
  - New users receive `DEFAULT_WELCOME_COINS` (`100`) and an initial `coin_transactions` ledger entry (`isNewUser: true`, HTTP `201`).

### 2.2 Dashboard User Listing
- **Backend (`GET /api/users`):**
  - Protected by `X-Admin-Token` (`authorizeAdmin`).
  - Returns `{ users, stats }` where `stats` includes `totalUsers`, `totalCoins`, and `todayNewUsers` (computed in local server timezone).
  - Supports `?q=` search by `fullName` or `mobile` (including `+91` formatted strings).

### 2.3 Coin Balance & Transaction History (Incomplete Integration)
- **Backend:**
  - Stores `users.coins` and `coin_transactions` in SQLite.
  - Exposes `PATCH /api/users/:id/coins` (admin-only), `GET /api/transactions` (admin-only), and `GET /api/users/:id/transactions` (admin-only).
- **Android (`src/services/coinService.ts`):**
  - **100% local `AsyncStorage`** via `scopedAsyncStorage`.
  - `getCoinBalance()`, `spendInvoiceCoin()`, and `creditCoins(amount)` never call the backend.
  - **Impact:** Admin coin adjustments made in the Dashboard are never reflected in the Android app, and invoice coin spends on Android are never recorded in the backend `coin_transactions` ledger.

### 2.4 Offline Synchronization
- **Android (`src/services/registrationSync.ts`):**
  - Implements an offline queue (`@sharmaerp_pending_registrations`) with `AbortController` (6s timeout) and `429 Retry-After` backoff.
  - Deduplicates by `mobile` key and removes items only after `response.ok`.
  - **Gap:** Only registration/login events are queued. No offline sync queue exists for coins, business profile updates, or backups.

### 2.5 Account Deletion & Mobile Reuse Approval (Missing)
- **Backend (`DELETE /api/users/:id`):**
  - Admin-only hard delete: permanently deletes `coin_transactions` and `users` rows for `userId`.
  - **Gap:** No soft-delete status, no mobile reuse approval workflow, and no user-initiated account deletion endpoint.
- **Android (`src/services/authStorage.ts`):**
  - Only `logoutSession()` exists, which clears `SESSION_STORAGE_KEYS` (`@sharmaerp_active_mobile`, etc.) while leaving `@sharmaerp_user_<mobile>` and `@sharmaerp_business_<mobile>` intact in `AsyncStorage`.

### 2.6 Backup & Restore
- **Android (`src/services/backupService.js`):**
  - Local device backup/restore only; no backend backup/restore endpoints exist in `backend/server.js`.

---

## 3. API Contracts & Error Handling Mismatches

| Area | Android Expectation / Behavior | Backend Behavior | Status / Gap |
| :--- | :--- | :--- | :--- |
| **Registration** | Sends `{ fullName, mobile }`; strips leading `0` on 11-digit numbers | Expects `{ fullName \| full_name \| name, businessName, mobile }`; only strips `91` on 12-digit numbers | Minor normalization mismatch for direct API callers |
| **Coin Sync** | Local `AsyncStorage` only | `PATCH /api/users/:id/coins`, `GET /api/users/:id/transactions` (admin-only) | **Not integrated** |
| **Account Deletion** | Local `logoutSession()` only | Hard `DELETE /api/users/:id` (admin-only) | **Not integrated**; no reuse approval |
| **Error Format** | `registrationSync.ts` checks `response.ok` and `429 Retry-After` | Returns `{ error: string }` with `400`, `401`, `404`, `413`, `429`, `500`, `503` | Compatible for registration |

---

## 4. Security Gaps

1. **Unverified Phone Ownership:** `POST /api/registrations` sets `phone_verified = 0` without OTP or device verification; anyone can register or increment `login_count` for any 10-digit Indian mobile number.
2. **Rate-Limiting Behind Reverse Proxy (Render):** `allowRegistration` in `backend/server.js` keys by `req.socket.remoteAddress || 'unknown'`. Behind Render's reverse proxy, all clients may share the proxy IP, causing legitimate users to hit `429` together.
3. **Permissive CORS:** `setCorsHeaders` sets `Access-Control-Allow-Origin: *` for all endpoints, including admin endpoints.
4. **No User-Scoped Auth Token:** The backend has `ADMIN_API_TOKEN` for admin routes, but no per-user session/JWT mechanism for future Android-to-backend coin or profile sync.

---

## 5. Test Coverage & Verification Status

- **Backend (`E:\sharmaerp dashoboard\backend\test\api.test.js`):**
  - Executed `node --no-warnings --test test/api.test.js`: **10/10 tests passed** (health, seeding, registration, validation, coin adjustment, user deletion, admin auth, fail-closed token, rate-limiting).
- **Android (`E:\sharmaerp\__tests__`):**
  - Contains 20+ unit/integration test files (e.g., `registrationSync.test.ts`, `loginFlow.test.tsx`, `backupRestore.test.ts`) plus Detox E2E tests (`e2e/`).
  - **Unverified in this audit:** Android Jest/TypeScript/Detox suites were not executed during this read-only audit.
