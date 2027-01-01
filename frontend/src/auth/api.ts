import type { AdminApiToken, AdminApiTokenInput } from '../../../shared/admin-api-tokens';
import { requestJson as request } from '../api/client';
import type { AccountAvatarInfo, SessionInfo } from './types';
import type { SetupDatabaseSelection } from '../../../shared/setup';
import type {
  LoginResponse,
  LoginSessionResponse,
  TwoFactorDisableResponse,
  TwoFactorEnableResponse,
  TwoFactorRegenerateRecoveryResponse,
  TwoFactorSetupPayload,
  TwoFactorStatus,
} from '../../../shared/two-factor';

/** Requires the current password; omitted next/username fields are unchanged, but omitting both is rejected. / 需要当前密码；省略的 next 或 username 保持不变，但不能同时省略。 */
function changeAccount(current: string, fields: { next?: string; username?: string }) {
  return request<{ ok: true; username: string }>('/api/auth/account', {
    method: 'POST',
    body: JSON.stringify({ current, ...fields }),
  });
}

export const authApi = {
  session: () => request<SessionInfo>('/api/auth/session'),

  externalLogin: () => request<{ ok: true }>('/api/auth/external', { method: 'POST' }),

  setup: (credential: string, username: string, password: string, database?: SetupDatabaseSelection) =>
    request<{ ok: true; user: { id: string; username: string } }>(
      '/api/auth/setup',
      { method: 'POST', body: JSON.stringify({ credential, username, password, database }) },
    ),

  configureDatabase: (credential: string, database: SetupDatabaseSelection) =>
    request<{ ok: true; type: SetupDatabaseSelection['type']; configurationId?: string }>('/api/auth/setup/database', {
      method: 'POST', body: JSON.stringify({ credential, database }),
    }),

  login: (username: string, password: string) =>
    request<LoginResponse>(
      '/api/auth/login',
      {
        method: 'POST',
        body: JSON.stringify({ username, password }),
      },
    ),

  verifyTwoFactor: (challengeToken: string, code: string) =>
    request<LoginSessionResponse>(
      '/api/auth/2fa/verify',
      {
        method: 'POST',
        body: JSON.stringify({ challengeToken, code }),
      },
    ),

  logout: () => request<{ ok: true }>('/api/auth/logout', { method: 'POST' }),

  changeAccount,

  /** Change the password only. The route is the same one, without a username. / 仅修改密码；使用相同路由但不传用户名。 */
  changePassword: (current: string, next: string) => changeAccount(current, { next }),
};

export const accountAvatarApi = {
  read: () => request<AccountAvatarInfo>('/api/auth/avatar'),
  upload: (image: Blob) => request<AccountAvatarInfo>('/api/auth/avatar', {
    method: 'POST', headers: { 'content-type': 'image/png' }, body: image,
  }),
  remove: () => request<AccountAvatarInfo>('/api/auth/avatar', { method: 'DELETE' }),
};

export const twoFactorApi = {
  status: () => request<TwoFactorStatus>('/api/admin/auth/2fa/status'),
  setup: () => request<TwoFactorSetupPayload>('/api/admin/auth/2fa/setup', { method: 'POST' }),
  enable: (code: string) =>
    request<TwoFactorEnableResponse>('/api/admin/auth/2fa/enable', {
      method: 'POST',
      body: JSON.stringify({ code }),
    }),
  disable: (currentPassword: string, code: string) =>
    request<TwoFactorDisableResponse>('/api/admin/auth/2fa/disable', {
      method: 'POST',
      body: JSON.stringify({ currentPassword, code }),
    }),
  regenerateRecoveryCodes: (currentPassword: string, code: string) =>
    request<TwoFactorRegenerateRecoveryResponse>('/api/admin/auth/2fa/recovery-codes/regenerate', {
      method: 'POST',
      body: JSON.stringify({ currentPassword, code }),
    }),
};

const apiTokenPath = '/api/admin/auth/tokens';
export const adminTokenApi = {
  list: () => request<{ tokens: AdminApiToken[] }>(apiTokenPath),
  create: (input: AdminApiTokenInput) => request<{ item: AdminApiToken; token: string }>(apiTokenPath, {
    method: 'POST', body: JSON.stringify(input),
  }),
  revoke: (id: string) => request<{ ok: true }>(`${apiTokenPath}/${encodeURIComponent(id)}`, { method: 'DELETE' }),
};
