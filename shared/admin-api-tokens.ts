export const ADMIN_API_SCOPES = ['read', 'monitors:write', 'agents:write'] as const;
export type AdminApiScope = typeof ADMIN_API_SCOPES[number];

export interface AdminApiTokenInput {
  name: string;
  scopes: AdminApiScope[];
  expires_at: number;
}

export interface AdminApiToken extends AdminApiTokenInput {
  id: string;
  created_at: number;
  last_used_at: number | null;
}
