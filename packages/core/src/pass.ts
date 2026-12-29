import { randomUUID } from 'node:crypto';
import { SignJWT } from 'jose';
import type { EntryPass } from '@nexus/contracts';

/** A signed pass that lets one user into one team's copy, once, within 60 seconds. */
export function createEntryPass(
  privateKey: CryptoKey,
  { eventId, teamId, userId, copyId }: Omit<EntryPass, 'jti' | 'iat' | 'exp'>,
  now = new Date(),
): Promise<string> {
  const issuedAt = Math.floor(now.getTime() / 1000);
  return new SignJWT({ eventId, teamId, userId, copyId })
    .setProtectedHeader({ alg: 'EdDSA' })
    .setIssuer('platform')
    .setAudience('gateway')
    .setJti(randomUUID())
    .setIssuedAt(issuedAt)
    .setExpirationTime(issuedAt + 60)
    .sign(privateKey);
}
