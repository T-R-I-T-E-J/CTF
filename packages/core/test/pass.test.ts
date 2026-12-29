import { generateKeyPair, jwtVerify } from 'jose';
import { describe, expect, it } from 'vitest';
import { entryPassSchema } from '@nexus/contracts';
import { createEntryPass } from '@nexus/core';

const claims = {
  eventId: '00000000-0000-4000-8000-000000000001',
  teamId: '00000000-0000-4000-8000-000000000002',
  userId: '00000000-0000-4000-8000-000000000003',
  copyId: '00000000-0000-4000-8000-000000000004',
};
const now = new Date('2026-12-29T10:00:00.500Z');
const iat = Date.parse('2026-12-29T10:00:00Z') / 1000;

const { privateKey, publicKey } = await generateKeyPair('EdDSA', { crv: 'Ed25519' });
const verify = (token: string, currentDate = now) =>
  jwtVerify(token, publicKey, {
    algorithms: ['EdDSA'],
    issuer: 'platform',
    audience: 'gateway',
    currentDate,
  });

describe('createEntryPass', () => {
  it('signs the claims with Ed25519 for the gateway', async () => {
    const { payload, protectedHeader } = await verify(await createEntryPass(privateKey, claims, now));
    expect(protectedHeader.alg).toBe('EdDSA');
    const { iss, aud, ...pass } = payload;
    expect([iss, aud]).toEqual(['platform', 'gateway']);
    expect(entryPassSchema.parse(pass)).toMatchObject(claims);
  });

  it('creates a pass that expires after 60 seconds with a new jti each time', async () => {
    const first = await createEntryPass(privateKey, claims, now);
    const { payload } = await verify(first);
    expect(payload.iat).toBe(iat);
    expect(payload.exp).toBe(iat + 60);
    const second = await verify(await createEntryPass(privateKey, claims, now));
    expect(second.payload.jti).not.toBe(payload.jti);
    await expect(verify(first, new Date((iat + 59) * 1000))).resolves.toBeDefined();
    await expect(verify(first, new Date((iat + 60) * 1000))).rejects.toMatchObject({ code: 'ERR_JWT_EXPIRED' });
  });

  it('uses the current time when none is given', async () => {
    const before = Math.floor(Date.now() / 1000);
    const { payload } = await verify(await createEntryPass(privateKey, claims), new Date());
    expect(payload.iat).toBeGreaterThanOrEqual(before);
    expect(payload.iat).toBeLessThanOrEqual(Math.floor(Date.now() / 1000));
  });

  it('signs only the agreed claims', async () => {
    const extra = { ...claims, admin: true, jti: 'chosen', exp: iat + 9999 };
    const { payload } = await verify(await createEntryPass(privateKey, extra, now));
    expect(Object.keys(payload).sort()).toEqual(
      ['aud', 'copyId', 'eventId', 'exp', 'iat', 'iss', 'jti', 'teamId', 'userId'],
    );
    expect(payload.jti).not.toBe('chosen');
    expect(payload.exp).toBe(iat + 60);
  });
});
