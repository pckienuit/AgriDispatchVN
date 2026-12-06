-- Email-verified registration, case-insensitive ASCII usernames, purpose-bound OTP challenges,
-- and unique password reset token hashes. Preserves existing users, roles, and active sessions.

ALTER TABLE account.users
  DROP CONSTRAINT users_phone_key,
  ADD COLUMN username text,
  ADD CONSTRAINT users_username_key UNIQUE (username),
  ADD CONSTRAINT users_username_format CHECK (username ~ '^[a-z0-9_]{3,30}$'),
  ADD COLUMN email_verified_at timestamptz,
  ADD COLUMN legacy_bind_send_count smallint NOT NULL DEFAULT 0 CHECK (legacy_bind_send_count BETWEEN 0 AND 4),
  ADD COLUMN legacy_bind_last_sent_at timestamptz,
  ADD COLUMN legacy_bind_total_attempts smallint NOT NULL DEFAULT 0 CHECK (legacy_bind_total_attempts BETWEEN 0 AND 10),
  ADD COLUMN legacy_bind_window_ends_at timestamptz;

CREATE UNIQUE INDEX users_legacy_unverified_phone_key
  ON account.users (phone)
  WHERE email_verified_at IS NULL AND phone IS NOT NULL;

CREATE TABLE account.pending_registrations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL
    CONSTRAINT pending_registrations_email_normalized CHECK (email = lower(email) AND char_length(email) BETWEEN 3 AND 254),
  username text NOT NULL
    CONSTRAINT pending_registrations_username_format CHECK (username ~ '^[a-z0-9_]{3,30}$'),
  phone text NOT NULL
    CONSTRAINT pending_registrations_phone_format CHECK (phone ~ '^0[35789][0-9]{8}$'),
  name text NOT NULL
    CONSTRAINT pending_registrations_name_length CHECK (char_length(name) BETWEEN 1 AND 120),
  password_hash text NOT NULL
    CONSTRAINT pending_registrations_password_format CHECK (
      password_hash ~ '^scrypt:v1:N=16384:r=8:p=1:[A-Za-z0-9_-]{22}:[A-Za-z0-9_-]{86}$'
    ),
  send_count smallint NOT NULL DEFAULT 1 CHECK (send_count BETWEEN 1 AND 4),
  last_sent_at timestamptz NOT NULL DEFAULT now(),
  total_attempts smallint NOT NULL DEFAULT 0 CHECK (total_attempts BETWEEN 0 AND 10),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '15 minutes')
);
CREATE INDEX pending_registrations_email_idx ON account.pending_registrations (email);
CREATE INDEX pending_registrations_expires_idx ON account.pending_registrations (expires_at);

CREATE TABLE account.email_verification_challenges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  purpose text NOT NULL
    CONSTRAINT email_challenges_purpose_check CHECK (purpose IN ('email_verify', 'legacy_email_bind')),
  email text NOT NULL
    CONSTRAINT email_challenges_email_normalized CHECK (email = lower(email) AND char_length(email) BETWEEN 3 AND 254),
  pending_registration_id uuid REFERENCES account.pending_registrations (id) ON DELETE CASCADE,
  user_id uuid REFERENCES account.users (id) ON DELETE CASCADE,
  target_username text
    CONSTRAINT email_challenges_username_format CHECK (target_username ~ '^[a-z0-9_]{3,30}$'),
  target_phone text
    CONSTRAINT email_challenges_phone_format CHECK (target_phone ~ '^0[35789][0-9]{8}$'),
  password_hash_snapshot text
    CONSTRAINT email_challenges_password_format CHECK (
      password_hash_snapshot ~ '^scrypt:v1:N=16384:r=8:p=1:[A-Za-z0-9_-]{22}:[A-Za-z0-9_-]{86}$'
    ),
  nonce text NOT NULL
    CONSTRAINT email_challenges_nonce_hex CHECK (nonce ~ '^[0-9a-f]{32}$'),
  otp_hmac text NOT NULL
    CONSTRAINT email_challenges_hmac_hex CHECK (otp_hmac ~ '^[0-9a-f]{64}$'),
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '10 minutes'),
  used_at timestamptz,
  attempts smallint NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 5),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT email_challenges_purpose_binding CHECK (
    (
      purpose = 'email_verify'
      AND pending_registration_id IS NOT NULL
      AND user_id IS NULL
      AND target_username IS NULL
      AND target_phone IS NULL
      AND password_hash_snapshot IS NULL
    )
    OR (
      purpose = 'legacy_email_bind'
      AND pending_registration_id IS NULL
      AND user_id IS NOT NULL
      AND target_username IS NOT NULL
      AND password_hash_snapshot IS NOT NULL
    )
  )
);
CREATE UNIQUE INDEX email_challenges_active_verify_idx
  ON account.email_verification_challenges (pending_registration_id)
  WHERE purpose = 'email_verify' AND used_at IS NULL;
CREATE UNIQUE INDEX email_challenges_active_legacy_user_idx
  ON account.email_verification_challenges (user_id)
  WHERE purpose = 'legacy_email_bind' AND used_at IS NULL;
CREATE INDEX email_challenges_expires_idx
  ON account.email_verification_challenges (expires_at);

ALTER TABLE account.password_reset_tokens
  ADD CONSTRAINT password_reset_tokens_hash_key UNIQUE (token_hash);

REVOKE ALL ON TABLE account.pending_registrations, account.email_verification_challenges FROM PUBLIC;

-- On upgrades where runtime roles already exist. New installs bootstrap after migration.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'account_runtime') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE
      ON account.pending_registrations, account.email_verification_challenges
      TO account_runtime;
  END IF;
END
$$;
