import { createHash, timingSafeEqual } from 'node:crypto';

export type Scope = 'read' | 'cancel' | 'admin';
export interface TokenGrant {
  /** SHA-256 (hex) of the bearer token. The token itself is never stored in configuration. */
  tokenSha256: string;
  workspaceId: string;
  scopes: readonly Scope[];
}
export interface Principal {
  workspaceId: string;
  scopes: readonly Scope[];
}

export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

/** Constant-time check against every grant so timing does not reveal which prefix matched. */
export function authenticate(
  header: string | undefined,
  grants: readonly TokenGrant[],
): Principal | null {
  const match = /^Bearer ([A-Za-z0-9._~+/=-]{16,512})$/.exec(header ?? '');
  if (!match) return null;
  const presented = Buffer.from(hashToken(match[1]!), 'hex');
  let found: TokenGrant | null = null;
  for (const grant of grants) {
    const expected = Buffer.from(grant.tokenSha256, 'hex');
    if (expected.length === presented.length && timingSafeEqual(expected, presented)) found = grant;
  }
  return found ? { workspaceId: found.workspaceId, scopes: found.scopes } : null;
}
