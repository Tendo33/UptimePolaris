/** Shared two-factor authentication (TOTP + recovery codes) constants and API contracts. / 双因素认证（TOTP + 恢复码）共享常量与 API 契约。 */

export const TOTP_DIGITS = 6;
export const TOTP_PERIOD_SEC = 30;
export const TOTP_WINDOW = 1;
export const TOTP_ISSUER = 'Uptime Polaris';
export const RECOVERY_CODE_COUNT = 8;
export const TWO_FACTOR_CHALLENGE_TTL_SEC = 300;
export const TWO_FACTOR_MAX_ATTEMPTS = 5;

export interface TwoFactorStatus {
  enabled: boolean;
  remainingRecoveryCodes: number;
  enabledAt: number | null;
}

export interface TwoFactorSetupPayload {
  secret: string;
  otpauthUri: string;
  issuer: string;
  accountName: string;
  period: number;
  digits: number;
}

export interface TwoFactorEnableResponse {
  ok: true;
  enabled: true;
  recoveryCodes: string[];
  remainingRecoveryCodes: number;
}

export interface TwoFactorDisableResponse {
  ok: true;
  enabled: false;
}

export interface TwoFactorRegenerateRecoveryResponse {
  ok: true;
  recoveryCodes: string[];
  remainingRecoveryCodes: number;
}

export interface LoginSessionResponse {
  ok: true;
  requiresTwoFactor?: false;
  user: { id: string; username: string };
  expiresAt: number;
}

export interface LoginTwoFactorChallengeResponse {
  ok: true;
  requiresTwoFactor: true;
  challengeToken: string;
  expiresAt: number;
}

export type LoginResponse = LoginSessionResponse | LoginTwoFactorChallengeResponse;
