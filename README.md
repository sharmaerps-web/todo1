# SharmaERP — Admin Dashboard & Coin Wallet System

Full-stack admin dashboard for user onboarding and coin wallet management, backed by a Node.js REST API and SQLite (`node:sqlite`).

## Requirements

- Node.js `>= 22.0.0` (uses built-in `node:sqlite` and `node:http` — no `npm install` needed)

## Run the Application

```powershell
cd backend
npm start
```

Then open **http://localhost:3000** in your browser.

Set a private `ADMIN_API_TOKEN` environment variable before starting the server. The dashboard asks for this token and stores it only for the current browser tab. Admin APIs fail closed when the token is missing; keep the token secret and use HTTPS when the dashboard is hosted.

## Run Tests

```powershell
cd backend
npm test
```

## API Endpoints

- `GET /api/health` — Public server and database status
- `POST /api/registrations` — Public, rate-limited no-OTP registration (`{ fullName, mobile }`); phone verification is always false
- `GET /api/users?q=` — **Admin token required.** List users and KPI totals
- `PATCH /api/users/:id/coins` — **Admin token required.** Credit or deduct coins (`{ delta, reason }`)
- `GET /api/users/:id/transactions` — **Admin token required.** User coin ledger
- `GET /api/transactions` — **Admin token required.** Recent global transactions
- `DELETE /api/users/:id` — **Admin token required.** Permanently delete user and ledger
- `POST /api/demo/reset` — **Admin token required.** Restore sample Indian users

The app calls `POST /api/registrations` at registration time, sending `{ fullName, mobile }`. Mobile numbers are normalized and unique, so a repeated registration reuses the existing user row. The server records registration and last-login timestamps, keeps phone verification false, and applies a per-IP rate limit. The admin dashboard refreshes its list every five seconds while open.

For local development, run the backend with a private token, for example in PowerShell: `$env:ADMIN_API_TOKEN = 'choose-a-long-private-token'; npm start`. The mobile app uses `EXPO_PUBLIC_SHARMAERP_API_URL` to reach this server; set it to a reachable HTTPS URL for deployed builds or a LAN URL for a physical-device development build. The admin token must never be included in the mobile app.
