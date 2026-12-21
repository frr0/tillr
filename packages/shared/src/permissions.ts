export type PermissionEffect = 'allow' | 'ask' | 'deny' | 'allow_session';

export type PermissionPreset = 'standard' | 'strict' | 'bypass';

export interface PermissionRule {
  effect: PermissionEffect;
  tool?: string;
  path?: string;
  command?: string;
  network?: string;
  reason?: string;
}

export interface PermissionPolicy {
  preset: PermissionPreset;
  rules?: PermissionRule[];
}

export const DEFAULT_PERMISSION_POLICY: PermissionPolicy = { preset: 'standard' };
