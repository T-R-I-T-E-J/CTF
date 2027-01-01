import { randomUUID } from 'node:crypto';
import { generateKeyPair, SignJWT, UnsecuredJWT } from 'jose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntryPass } from '@nexus/core';
import { PassChecker, readGateCookie, Sessions } from '../src/sessions.ts';
import { makePlayer, privateKey, publicKey } from './fixtures.ts';

const start = new Date('2026-12-29T10:00:00Z');
const seconds = Math.floor(start.getTime() / 1000);
const player = makePlayer();
const later = (ms: number) => vi.setSystemTime(start.getTime() + ms);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: start });
});
afterEach(() => {
  vi.useRealTimers();
});

interface Changes {
  claims?: Record<string, unknown>;
  issuer?: string;
  audience?: string;
  lifetime?: number;
  key?: CryptoKey;
}
const sign = ({ claims = {}, issuer = 'platform', audience = 'gateway', lifetime = 60, key = privateKey }: Changes) =>
  new SignJWT({ ...player, jti: randomUUID(), ...claims })
    .setProtectedHeader({ alg: 'EdDSA' })
    .setIssuer(issuer)
    .setAudience(audience)
    .setIssuedAt(seconds)
    .setExpirationTime(seconds + lifetime)
    .sign(key);

describe('PassChecker', () => {
  it('returns the content of a good pass', async () => {
    const result = await new PassChecker(publicKey).check(await createEntryPass(privateKey, player));
    expect(result).toEqual({ state: 'fresh', pass: { ...player, jti: expect.any(String), iat: seconds, exp: seconds + 60 } });
  });

  it('accepts each pass once, also when it arrives many times at the same moment', async () => {
    const checker = new PassChecker(publicKey);
    const token = await createEntryPass(privateKey, player);
    const results = await Promise.all(Array.from({ length: 20 }, () => checker.check(token)));
    expect(results.filter((result) => result?.state === 'fresh')).toHaveLength(1);
    expect(results.filter((result) => result?.state === 'spent')).toHaveLength(19);
  });

  it('remembers a used pass until it has expired, and not longer', async () => {
    const checker = new PassChecker(publicKey);
    const token = await createEntryPass(privateKey, player);
    await checker.check(token);
    later(59_999);
    expect(await checker.check(token)).toMatchObject({ state: 'spent' });
    expect(checker.remembered).toBe(1);
    later(60_000);
    expect(await checker.check(token)).toMatchObject({ state: 'spent' });
    await checker.check(await createEntryPass(privateKey, player));
    expect(checker.remembered).toBe(1);
  });

  it.each([
    ['another key', async () => sign({ key: (await generateKeyPair('EdDSA', { crv: 'Ed25519' })).privateKey })],
    ['another issuer', () => sign({ issuer: 'gateway' })],
    ['another audience', () => sign({ audience: 'platform' })],
    ['a life of over 60 seconds', () => sign({ lifetime: 61 })],
    ['an extra claim', () => sign({ claims: { admin: true } })],
    ['a missing claim', () => sign({ claims: { teamId: undefined } })],
    ['a copy ID that is a path', () => sign({ claims: { copyId: '../other' } })],
    ['a copy ID in capitals', () => sign({ claims: { copyId: 'ABCDEF00-0000-4000-8000-000000000001' } })],
    ['an event ID in capitals', () => sign({ claims: { eventId: 'ABCDEF00-0000-4000-8000-000000000001' } })],
    ['a user ID in capitals', () => sign({ claims: { userId: 'ABCDEF00-0000-4000-8000-000000000001' } })],
    ['no signature', () => new UnsecuredJWT({ ...player, jti: randomUUID() })
      .setIssuer('platform').setAudience('gateway').setIssuedAt(seconds).setExpirationTime(seconds + 60).encode()],
    ['a symmetric signature made with the public key', async () =>
      new SignJWT({ ...player, jti: randomUUID() }).setProtectedHeader({ alg: 'HS256' })
        .setIssuer('platform').setAudience('gateway').setIssuedAt(seconds).setExpirationTime(seconds + 60)
        .sign(new Uint8Array(await crypto.subtle.exportKey('raw', publicKey)))],
    ['no sense', () => 'not.a.pass'],
    ['nothing', () => ''],
  ])('refuses a pass with %s', async (_name, make) => {
    expect(await new PassChecker(publicKey).check(await make())).toBeUndefined();
  });
});

describe('Sessions', () => {
  it('gives random 256-bit IDs that lead to their own copy', () => {
    const sessions = new Sessions();
    const [first, second] = [makePlayer(), makePlayer()];
    const ids = [sessions.create(first), sessions.create(second)];
    for (const id of ids) expect(Buffer.from(id, 'base64url')).toHaveLength(32);
    expect(ids.map((id) => sessions.find(id)?.copyId)).toEqual([first.copyId, second.copyId]);
    expect(sessions.find('')).toBeUndefined();
    expect(sessions.find('__proto__')).toBeUndefined();
  });

  it('ends a session after 12 hours and forgets it', () => {
    const sessions = new Sessions();
    const id = sessions.create(player);
    later(12 * 3_600_000 - 1);
    expect(sessions.find(id)).toBeDefined();
    later(12 * 3_600_000);
    expect(sessions.find(id)).toBeUndefined();
    sessions.create(player);
    sessions.create(makePlayer());
    later(24 * 3_600_000);
    sessions.create(makePlayer());
    expect(sessions.size).toBe(1);
  });

  it('tells running requests when their session ends in any way', () => {
    vi.useFakeTimers({ now: start });
    const sessions = new Sessions({ total: 2, perPlayer: 1 });
    const begin = (from = makePlayer()) => {
      const id = sessions.create(from);
      return { id, ended: sessions.find(id)!.ended };
    };
    const [removed, replaced] = [begin(), begin(player)];
    sessions.remove(removed.id);
    const moved = begin(makePlayer({ userId: player.userId }));
    const next = begin(makePlayer({ userId: player.userId }));
    expect([removed, replaced, moved, next].map(({ ended }) => ended.aborted)).toEqual([true, true, true, false]);
    begin();
    begin(); // no room for the oldest
    expect(next.ended.aborted).toBe(true);
    const last = begin();
    vi.advanceTimersByTime(12 * 3_600_000);
    expect(last.ended.aborted).toBe(true);
    expect(sessions.size).toBe(0);
  });

  it('ends the sessions of a player in every other copy', () => {
    const sessions = new Sessions();
    const teammate = sessions.create(makePlayer({ ...player, userId: randomUUID() }));
    const old = sessions.create(player);
    const secondBrowser = sessions.create(player);
    expect(sessions.find(old)).toBeDefined();
    const moved = sessions.create(makePlayer({ userId: player.userId }));
    expect([old, secondBrowser].map((id) => sessions.find(id))).toEqual([undefined, undefined]);
    expect(sessions.find(moved)).toBeDefined();
    expect(sessions.find(teammate)).toBeDefined();
  });

  it('removes the sessions that match, tells their requests and counts them', () => {
    const sessions = new Sessions();
    const others = { eventId: randomUUID() };
    const ids = [player, player, makePlayer(), makePlayer(others)].map((from) => sessions.create(from));
    const signals = ids.map((id) => sessions.find(id)!.ended);
    expect(sessions.removeWhere((session) => session.eventId === others.eventId)).toBe(1);
    expect(sessions.removeWhere((session) => session.userId === player.userId)).toBe(2);
    expect(sessions.removeWhere((session) => session.userId === player.userId)).toBe(0);
    expect(signals.map((signal) => signal.aborted)).toEqual([true, true, false, true]);
    expect(ids.map((id) => sessions.find(id) !== undefined)).toEqual([false, false, true, false]);
  });

  it('keeps a limited number for each player and in all, dropping the oldest', () => {
    const sessions = new Sessions({ total: 4, perPlayer: 2 });
    const other = sessions.create(makePlayer());
    const own = [1, 2, 3].map(() => sessions.create(player));
    expect(own.map((id) => sessions.find(id) !== undefined)).toEqual([false, true, true]);
    expect(sessions.find(other)).toBeDefined();
    sessions.create(makePlayer());
    sessions.create(makePlayer());
    expect(sessions.size).toBe(4);
    expect(sessions.find(other)).toBeUndefined();
  });
});

describe('readGateCookie', () => {
  it.each([
    ['__Host-gate=abc', 'abc'],
    ['a=1; __Host-gate=abc; b=2', 'abc'],
    ['__Host-gate=abc; __Host-gate=abc', 'abc'],
    ['__Host-gate=abc; __Host-gate=def', undefined], // one of them was planted
    ['__host-gate=abc', undefined],
    ['x__Host-gate=abc', undefined],
    ['', undefined],
    [undefined, undefined],
  ])('reads %j as %j', (header, value) => expect(readGateCookie(header, '__Host-gate')).toBe(value));
});
