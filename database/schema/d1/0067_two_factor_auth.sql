-- Two-factor authentication (RFC 6238 TOTP + hashed one-time recovery codes)
-- and short-lived login challenge tokens.
-- 双因素认证（RFC 6238 TOTP + 哈希一次性恢复码）与短时登录挑战令牌。

CREATE TABLE IF NOT EXISTS user_totp (
  user_id             TEXT    PRIMARY KEY,
  enabled             INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  secret_ciphertext   TEXT    NOT NULL,
  recovery_codes_json TEXT    NOT NULL DEFAULT '[]',
  last_used_step      INTEGER NOT NULL DEFAULT -1,
  enabled_at          INTEGER,
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS auth_two_factor_challenges (
  token_hash TEXT    PRIMARY KEY,
  user_id    TEXT    NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  attempts   INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_auth_2fa_challenges_user ON auth_two_factor_challenges(user_id);
CREATE INDEX IF NOT EXISTS idx_auth_2fa_challenges_expires ON auth_two_factor_challenges(expires_at);
