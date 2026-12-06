# Email-Verified Authentication & Legacy Account Migration Contract

Status: Backend contract for `feat/email-verified-auth` (supersedes phone/unverified login in `dev-53-auth-session.md` while keeping session cookie, CSRF, `/api/me`, `/api/auth/sessions`, `/api/auth/change-password`, and `/internal/introspect` semantics).

Same-origin browser adapter under `/api/*` with `Content-Type: application/json`, strict exact-field JSON objects (`400 INVALID_REQUEST` on missing/unknown/malformed fields, `400 INVALID_JSON`, `413 PAYLOAD_TOO_LARGE` > 64 KiB, `403 CROSS_ORIGIN_REQUEST`), `Cache-Control: no-store`, and `204` empty responses.

---

## 1. Identifiers, Credentials, and User DTO

- **`username`**: required on registration and legacy binding. Normalized by `trim().toLowerCase()`, must match `^[a-z0-9_]{3,30}$` (ASCII lowercase letters, digits, underscore; case-insensitive uniqueness in PostgreSQL). **Not** accepted as a login identifier.
- **`email`**: required on registration, verification, resend, login, forgot-password, and legacy binding. Normalized by `trim().toLowerCase()`, length `<= 254`, matches `^[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}$`.
- **`phone`**: required contact field on registration (and on legacy start/link if the legacy user has `phone = null`). Accepts Vietnamese mobile `0XXXXXXXXX`, `+84`, or `84` with spaces/dots/dashes (`<= 32` raw chars), stored normalized as `0[35789][0-9]{8}`. **Contact only**: not accepted for normal login or forgot-password, and duplicate `phone` values are permitted across new verified accounts (`email_verified_at IS NOT NULL`) and pending registrations. Legacy unverified accounts (`email_verified_at IS NULL`) retain uniqueness via partial unique index `users_legacy_unverified_phone_key` (`WHERE email_verified_at IS NULL AND phone IS NOT NULL`), and `POST /api/auth/legacy-email/start` filters `email_verified_at IS NULL` so new verified accounts cannot squat legacy phone lookups.
- **`name`**: optional display name on registration (`1..120` Unicode code points after `trim()`, no control characters). If omitted from the request body, defaults to the normalized `username`.
- **`password` / `newPassword`**: `12..128` UTF-8 bytes (not trimmed). Login `password`, `currentPassword`, and legacy `password` are `1..128` UTF-8 bytes.

```ts
type User = {
  id: string; // UUID
  username: string | null; // null only on un-migrated legacy accounts
  email: string | null; // null only on un-migrated phone-only legacy accounts
  emailVerified: boolean;
  phone: string | null; // null only on pre-018 legacy accounts until bound
  name: string;
  roles: Array<'farmer' | 'provider' | 'operator' | 'coop' | 'admin'>;
};
```

---

## 2. Public Registration & Email OTP Verification

### `POST /api/auth/register`

Creates an **independent** pending registration identified by a fresh 128-bit UUID `pendingId` (expires in 15 minutes) and enqueues a 6-digit email verification OTP (`600s` TTL) off the response path. **Never overwrites another pending registration for the same email (prevents pending pre-hijack overwrite), and never creates `account.users`, roles, or sessions before email verification.**

- Request: `{ "username": string, "email": string, "phone": string, "password": string, "name"?: string }`
- Behavior:
  - If global email delivery is not configured -> `503 SERVICE_UNAVAILABLE` uniformly for all addresses (checked before any DB account lookup).
  - Admission cap per caller IP (`register-ip`, `10 / 900s`) -> `429 RATE_LIMITED`.
  - Always runs constant-time `hashPassword(password)` so response latency does not leak existing emails.
  - If `username` already exists in `account.users` -> `409 CONFLICT` (username is public; checked independently of `email`).
  - If `email` already exists in `account.users`, OR global outbound in-flight deliveries (`16`) are saturated, OR delivery caps (`register-email` `5 / 900s` for that address / `email-outbound-global` `200 / 900s`) are exceeded -> returns neutral `202 { "status": "pending", "pendingId": "<synthetic-uuid>", "expiresInSeconds": 600 }` with identical headers/field types and **sends no OTP** (zero existence or throttle leakage, and never blocks a victim's already-issued `pendingId`). Duplicate `phone` on a new registration is allowed (phone is contact-only).
  - Otherwise inserts a new `account.pending_registrations` row (`15m` TTL, `send_count = 1`, `total_attempts = 0`) + active `email_verify` OTP challenge (`600s` TTL, 5 attempts per code, keyed HMAC over `purpose + pendingId + email + nonce + otp`), responds `202` immediately, and delivers via `setImmediate` within the global in-flight cap (`16`). If async outbound delivery fails, deletes the pending row asynchronously. **`202` means request accepted, not email delivered.**
- Responses:
  - `202`: `{ "status": "pending", "pendingId": string, "expiresInSeconds": 600 }` (request accepted; no `Set-Cookie`)
  - `400 INVALID_REQUEST`: malformed fields or extra keys (including `role`/`roles`)
  - `409 CONFLICT`: `username` already taken
  - `429 RATE_LIMITED` (`Retry-After`): exceeds caller admission cap `register-ip` (`10 / 900s`)
  - `503 SERVICE_UNAVAILABLE`: global email delivery unconfigured

### `POST /api/auth/verify-email`

Verifies a registration OTP bound to `(pendingId, email, purpose = email_verify)`, atomically creates `account.users` with `email_verified_at` set and role `farmer` only (no automatic privileged roles), and deletes all pending registrations for that email. **Issues no session/cookie** (user explicitly signs in via `POST /api/auth/login`).

- Request: `{ "pendingId": string, "email": string, "otp": string }` (`pendingId` UUID, `otp` `^\d{6}$`)
- Responses:
  - `204`: email verified; user can now sign in via `POST /api/auth/login`
  - `400 INVALID_REQUEST`: malformed `pendingId`, `email`, or non-6-digit `otp`
  - `400 INVALID_OTP`: missing, wrong, expired (> 600s OTP or > 900s pending), already used, `>= 5` challenge attempts, `>= 10` total pending attempts, or `email` already claimed concurrently
  - `409 CONFLICT`: concurrent verified account claimed `username` (pending remains valid or user can re-register with a new username)
  - `429 RATE_LIMITED` (`Retry-After`): exceeds `verify-email-ip` (`30 / 900s`) or `verify-email-pending` (`pendingId`, `15 / 900s`) — never keyed by `email`

### `POST /api/auth/verify-email/resend`

Neutral, atomic resend endpoint bound to `(pendingId, email)`. Enforces a `30s` cooldown and max `4` total sends (`1` initial + `3` resends) per `pendingId`, invalidates the previous OTP for that `pendingId`, and preserves the cumulative `10`-attempt cap on the pending registration. Delivery caps (`verify-resend-email` `5 / 900s`, `email-outbound-global` `200 / 900s`) are evaluated only after matching an eligible `(pendingId, email)` so bogus `pendingId` callers cannot exhaust the address's resend budget.

- Request: `{ "pendingId": string, "email": string }`
- Responses:
  - `202`: `{ "status": "pending", "expiresInSeconds": 600 }` returned neutrally whether or not the pending registration exists (request accepted; suppresses sending without leaking state on cooldown/max-sends/delivery caps; async delivery failure deletes the un-delivered challenge)
  - `400 INVALID_REQUEST`: malformed `pendingId` or `email`
  - `429 RATE_LIMITED` (`Retry-After`): exceeds caller `verify-resend-ip` (`15 / 900s`)
  - `503 SERVICE_UNAVAILABLE`: global email delivery is not configured (uniform across all addresses)

---

## 3. Primary Login (`email + password`, Verified Only)

### `POST /api/auth/login`

- Request: `{ "email": string, "password": string }` (`phone` and `username` are rejected with `400 INVALID_REQUEST`)
- Behavior:
  - Rate-limited by `login-email` (`[email, ip]`, `5 / 900s`) and `login-ip` (`30 / 900s`).
  - Always runs constant-time scrypt verification (`missingUserHash()` when absent).
  - Never queries `account.pending_registrations`.
  - Absent email, pending-only email, or wrong password -> `401 INVALID_CREDENTIALS` (no chosen-pending oracle).
  - Valid password on an unverified `account.users` row (`email_verified_at IS NULL`) -> `403 EMAIL_NOT_VERIFIED` (no session issued; permits password proof for legacy migration only).
  - Valid password on a verified `account.users` row (`email_verified_at IS NOT NULL`) -> clears `login-email` failure bucket, decrements `login-ip`, re-checks `password_hash` and `email_verified_at` under `FOR UPDATE`, issues `agri_session` cookie + JSON.
- Success (`200`): `{ "token"?: string, "expiresAt": string, "user": User }` (`token` omitted when `Prefer: session-cookie` is sent) + `Set-Cookie: agri_session=...`.

---

## 4. Password Reset (Email-Only, 32-Byte URL Fragment Link)

### `POST /api/auth/forgot-password`

- Request: `{ "email": string }` (`phone` and `identifier` are rejected with `400 INVALID_REQUEST`)
- Behavior:
  - If global delivery OR `PUBLIC_APP_ORIGIN` is not validly configured -> **`503 SERVICE_UNAVAILABLE` for all addresses** (never returns fake acceptance).
  - When delivery and `PUBLIC_APP_ORIGIN` ARE configured: always returns **`202 { "status": "accepted" }`** neutrally for all valid emails (verified, unverified, nonexistent, throttled, or inflight-saturated). `202` means request accepted, not delivered.
  - Rate limits (`forgot-password-ip`: `15 / 900s`, `forgot-password-id`: `3 / 900s`, `email-outbound-global`: `200 / 900s`) and global outbound in-flight saturation (`16`) suppress outbound generation silently.
  - Only generates/sends a reset link when `account.users` has `email = $1 AND email_verified_at IS NOT NULL` (unverified legacy emails cannot reset via email). Delivery runs off the response path via `setImmediate`, and async delivery failure deletes the un-delivered token row.
  - Generates 32 CSPRNG bytes (`base64url`, 43 chars `[A-Za-z0-9_-]{43}`), stores `SHA-256` hex digest in `account.password_reset_tokens` (TTL `900s`, single-use, replaces prior token for that user).
  - Constructs reset link strictly from configured `PUBLIC_APP_ORIGIN` (never `Host` header):
    `${PUBLIC_APP_ORIGIN}/v2/#/chung/C-01?buoc=dat-lai-mat-khau&token=${resetToken}`
    Token stays in the URL fragment (`#/...`) so `GET /v2/` never exposes the token in HTTP queries or access logs.

### `POST /api/auth/reset-password/validate`

Non-mutating token check so UI/tests can validate a link token without consuming it or putting it in a `GET` query string. `GET` requests to `/v2/` or `/api/auth/reset-password` never consume tokens.

- Request: `{ "token": string }` (`^[A-Za-z0-9_-]{43}$`)
- Responses:
  - `200`: `{ "valid": true }` (read-only; does not increment attempts or mark `used_at`)
  - `400 INVALID_REQUEST`: malformed token format
  - `400 INVALID_RESET_TOKEN`: missing, used, expired, exhausted, or user email unverified
  - `429 RATE_LIMITED`: exceeds `reset-validate-ip` (`30 / 900s`)

### `POST /api/auth/reset-password`

Atomically verifies and consumes the 32-byte reset token, updates `password_hash`, and revokes all active sessions for that account.

- Request: `{ "token": string, "newPassword": string }`
- Responses:
  - `204`: password updated and all sessions revoked in one transaction; only 1 concurrent replay succeeds
  - `400 INVALID_REQUEST`: malformed token or invalid password (`12..128` UTF-8 bytes)
  - `400 INVALID_RESET_TOKEN`: missing, used, expired, exhausted, or unverified account
  - `429 RATE_LIMITED`: exceeds `reset-password-ip` (`30 / 900s`)

---

## 5. Legacy Account Email & Username Binding (One-Time Migration)

Applies **only** to pre-existing `account.users` rows with `email_verified_at IS NULL` (both legacy phone-only AND legacy email-only accounts). Preserves existing `user.id`, `account.user_roles`, and business data (`fields`, `bookings`, `machines`, etc.). Never auto-verifies legacy emails or issues sessions before OTP proof. Non-legacy accounts (`email_verified_at IS NOT NULL`) cannot use these endpoints.

Challenge (`purpose = legacy_email_bind`) is identified by a 128-bit UUID `challengeId` and cryptographically bound to `(user_id, password_hash_snapshot, target_email, target_username, target_phone)` inside `account.email_verification_challenges` (6-digit OTP, HMAC-SHA256 with `purpose + userId + email + nonce + otp`, TTL `600s`, max 5 attempts per code, max 10 cumulative attempts and max 4 sends per `900s` window persisted on `account.users`).

### `POST /api/auth/legacy-email/start` (Public, Unauthenticated Proof)

One-time proof for both legacy email-only and legacy phone-only accounts using `legacyIdentifier` (email OR phone) + current `password`.

- Request: `{ "legacyIdentifier": string, "password": string, "email": string, "username": string, "phone"?: string }`
  - `legacyIdentifier`: valid email OR valid Vietnamese mobile phone (lookup strictly filters `email_verified_at IS NULL`).
  - `email`: target email to bind/verify. If the legacy account already has a stored unverified `user.email`, `email` **must** match `user.email` (prevents redirecting an unverified account to a different inbox).
  - `username`: target username (`^[a-z0-9_]{3,30}$`).
  - `phone`: required contact phone if `user.phone` is currently `null`; optional (must match `user.phone` if provided) when `user.phone` is already set.
- Behavior:
  - If global delivery is not configured -> `503 SERVICE_UNAVAILABLE` uniformly.
  - Rate limits `login-email` (`[accountKey, clientIp]`, `5 / 900s`) and `login-ip` (`30 / 900s`) run **before** `verifyPassword`; `login-email` is **never** cleared on legacy proof.
  - Always runs constant-time `verifyPassword` (`missingUserHash()` if not found).
  - If unverified legacy user missing or password wrong -> `401 INVALID_CREDENTIALS`.
  - If `user.email !== null && email !== user.email` or `(user.phone === null && !phone)` or `(user.phone !== null && phone && phone !== user.phone)` -> `400 INVALID_REQUEST`.
  - If `username` is already used by another user (`id <> user.id`) -> `409 CONFLICT`.
  - Enforces persistent per-user budget (`30s` cooldown, max `4` sends, cumulative `10` attempts within `900s` window) -> `429 RATE_LIMITED` (`Retry-After`).
  - If `email` is already used by another user (`id <> user.id`), or global outbound cap/inflight (`16`) is saturated -> returns neutral `202 { "status": "pending", "challengeId": "<synthetic-uuid>", "expiresInSeconds": 600 }` without sending an OTP.
  - Otherwise replaces any previous active `legacy_email_bind` challenge for `user.id`, preserves cumulative `legacy_bind_total_attempts` across resends within the active window, responds `202` immediately, and delivers off the response path via `setImmediate` (async failure deletes the un-delivered challenge).
- Response: `202 { "status": "pending", "challengeId": string, "expiresInSeconds": 600 }` (request accepted; no session issued).

### `POST /api/auth/legacy-email/link` (Protected, Existing Valid Session)

Allows a signed-in legacy user (`email_verified_at IS NULL`) to initiate email+username(+phone) verification.

- Auth: Cookie or Bearer session (`401 UNAUTHORIZED` if missing/invalid).
- Request: `{ "email": string, "username": string, "phone"?: string }`
  - Same rules: if `user.email !== null`, `email` must match `user.email`; if `user.phone === null`, `phone` is required; if `user.phone !== null`, `phone` is optional (must match `user.phone` if provided).
- Behavior:
  - Checks global delivery config -> `503 SERVICE_UNAVAILABLE`.
  - Rate limits: `legacy-link-user` (`5 / 900s`), plus the same persistent per-user cooldown (`30s`), max sends (`4`), and cumulative attempts (`10`) on `account.users` -> `429 RATE_LIMITED`.
  - If `user.emailVerifiedAt !== null` -> `409 ALREADY_VERIFIED`.
  - If `username` conflicts with another user -> `409 CONFLICT`. If `email` conflicts with another user or global outbound cap/inflight (`16`) is saturated -> neutral `202` with synthetic `challengeId` without sending OTP.
  - Replaces previous active `legacy_email_bind` challenge for `user.id`, responds `202` immediately, and delivers off the response path via `setImmediate`.
- Response: `202 { "status": "pending", "challengeId": string, "expiresInSeconds": 600 }`.

### `POST /api/auth/legacy-email/verify` (Public OTP Completion)

- Request: `{ "challengeId": string, "email": string, "otp": string }` (`challengeId` UUID, `otp` `^\d{6}$`)
- Rate limits: `verify-email-ip` (`30 / 900s`), `legacy-verify-challenge` (`challengeId`, `15 / 900s`) — never keyed by `email`.
- Behavior:
  - Atomically looks up ONLY the single challenge row matching `(id = challengeId, purpose = 'legacy_email_bind', email, used_at IS NULL)` (`attempts < 5`, `expires_at > clock_timestamp()`). Never iterates all challenges by email.
  - Locks `account.users` row `FOR UPDATE`, verifies `email_verified_at IS NULL`, `password_hash === password_hash_snapshot`, and cumulative `legacy_bind_total_attempts < 10` within the active window. Increments both challenge `attempts` and user `legacy_bind_total_attempts`.
  - Updates `email`, `username`, `phone = COALESCE(target_phone, phone)`, `email_verified_at = clock_timestamp()`, deletes all pending registrations for `email`, **and revokes all existing sessions for `user.id`** (`UPDATE account.sessions SET revoked_at = clock_timestamp() WHERE user_id = $1 AND revoked_at IS NULL`) so no pre-hijacker retains a session.
  - Preserves `user.id`, `account.user_roles`, and all business records; issues **no** automatic session (user signs in with `{ email, password }`).
- Responses:
  - `204`: legacy account migrated; existing sessions revoked; user can now sign in with `{ email, password }`
  - `400 INVALID_REQUEST`: missing/malformed `challengeId`, `email`, or non-6-digit `otp`
  - `400 INVALID_OTP`: missing, wrong, expired, exhausted (5 per code or 10 cumulative), used, snapshot-mismatched, or email-conflicted challenge
  - `409 CONFLICT`: concurrent claim of `username`

---

## 6. Configuration & Delivery Payloads (For Test Lane `email-auth-fixture.js` & SMTP)

### Environment Variables

| Variable | Rule |
| --- | --- |
| `PUBLIC_APP_ORIGIN` | Required for `forgot-password`. Origin-only URL (`https://...` in `NODE_ENV=production`; `http://` allowed only for loopback outside production). Never read from `Host` header. |
| `OTP_DELIVERY_MODE` | `smtp` or `webhook` (webhook HTTP allowed only for loopback outside production). Missing/invalid mode causes `register`, `verify-email/resend`, `forgot-password`, `legacy-email/start`, and `legacy-email/link` to fail closed with `503 SERVICE_UNAVAILABLE`. |
| `OTP_WEBHOOK_URL` | `POST` endpoint; `redirect: 'error'`, timeout `5000ms`. |
| `OTP_WEBHOOK_SECRET` | Optional HMAC secret; sets `X-OTP-Signature: sha256=<hex HMAC-SHA256(rawBody)>`. |
| `AUTH_CHALLENGE_SECRET` | Optional >=32 char secret for OTP challenge HMAC; defaults to domain-separated HMAC key derived from `INTERNAL_SERVICE_TOKEN`. |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_FROM`, `SMTP_USER`, `SMTP_PASS`, `SMTP_TLS_MODE` | Strict TLS SMTP transport; emits RFC 5322 `Date` and `Message-ID` headers and sends purpose-specific subject and body text (6-digit OTP for verification/legacy binding; `PUBLIC_APP_ORIGIN` fragment reset URL for password reset). |

### Typed Webhook Payloads (Expected by Test Lane Capture Fixture)

All webhook deliveries send `POST` with `Content-Type: application/json`, optional `X-OTP-Signature`, and never log secrets/OTPs/reset tokens.

1. Registration verification (`POST /api/auth/register`, `POST /api/auth/verify-email/resend`):
```json
{
  "purpose": "email_verify",
  "channel": "email",
  "email": "user@example.com",
  "otp": "123456",
  "expiresInSeconds": 600
}
```

2. Legacy email binding (`POST /api/auth/legacy-email/start`, `POST /api/auth/legacy-email/link`):
```json
{
  "purpose": "legacy_email_bind",
  "channel": "email",
  "email": "user@example.com",
  "otp": "123456",
  "expiresInSeconds": 600
}
```

3. Password reset (`POST /api/auth/forgot-password`):
```json
{
  "purpose": "password_reset",
  "channel": "email",
  "email": "user@example.com",
  "resetToken": "<43-char base64url token>",
  "resetUrl": "https://app.example.com/v2/#/chung/C-01?buoc=dat-lai-mat-khau&token=<43-char base64url token>",
  "expiresInSeconds": 900
}
```

---

## 7. Gateway Allowlist (`server/src/account-gateway.js`) & Migrations

Gateway allowlists exact methods/paths (in addition to existing `/api/me`, `/api/auth/logout`, `/api/auth/sessions*`, `/api/auth/change-password`, `/api/role-requests*`, `/api/admin/role-requests*`):
- `POST /api/auth/register`
- `POST /api/auth/verify-email`
- `POST /api/auth/verify-email/resend`
- `POST /api/auth/login`
- `POST /api/auth/forgot-password`
- `POST /api/auth/reset-password`
- `POST /api/auth/reset-password/validate`
- `POST /api/auth/legacy-email/start`
- `POST /api/auth/legacy-email/link`
- `POST /api/auth/legacy-email/verify`

All public auth POST paths above enforce `crossOriginWrite` even when an `Authorization` header is attached; `crossOriginWrite` supports an optional `allowedOrigin` parameter (default server wiring derives origin from request `Host`/`X-Forwarded-Proto` unless `allowedOrigin` is passed).

Migration `033_email_verified_auth.sql` + `server/scripts/bootstrap-db.js`:
- Drops `users_phone_key`, adds `users_legacy_unverified_phone_key` (`UNIQUE (phone) WHERE email_verified_at IS NULL AND phone IS NOT NULL`), and adds `username`, `email_verified_at`, and persistent `legacy_bind_*` budget columns to `account.users`.
- Adds `account.pending_registrations` and `account.email_verification_challenges` (legacy challenges indexed by primary key `id` and unique active `user_id`, without `email` scan index).
- Adds unique constraint `password_reset_tokens_hash_key` on `account.password_reset_tokens(token_hash)`.
- Grants `SELECT, INSERT, UPDATE, DELETE` on the new tables to `account_runtime` only; `booking_runtime` retains `SELECT (id, name)` on `account.users` and `SELECT` on `account.user_roles`, with zero access to `username`, `email`, `phone`, `email_verified_at`, `password_hash`, `pending_registrations`, `email_verification_challenges`, or `password_reset_tokens`.
