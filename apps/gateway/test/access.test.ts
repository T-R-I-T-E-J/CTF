import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Access } from '../src/access.ts';
import { makePlayer } from './fixtures.ts';

const start = new Date('2026-12-31T10:00:00.700Z');
const startSecond = Math.floor(start.getTime() / 1000);
const player = makePlayer();
const { eventId, teamId, userId } = player;
const open = { open: true, alwaysTeams: [] };
const closed = { open: false, alwaysTeams: [] };

let access: Access;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: start });
  access = new Access(start);
});
afterEach(() => {
  vi.useRealTimers();
});

const at = (second: number) => vi.setSystemTime((startSecond + second) * 1000 + 700);
/** Whether a pass from that second after the start is too old. */
const isStale = (second: number, from = player) => {
  const iat = startSecond + second;
  return access.isStale({ ...from, jti: randomUUID(), iat, exp: iat + 60 });
};

describe('allows', () => {
  it('keeps every event closed until it is set', () => {
    expect(access.allows(player)).toBe(false);
    access.set(eventId, open);
    expect(access.allows(player)).toBe(true);
    expect(access.allows(makePlayer({ eventId: randomUUID() }))).toBe(false);
    access.set(eventId, closed);
    expect(access.allows(player)).toBe(false);
  });

  it('lets only the test teams into a closed event', () => {
    access.set(eventId, { open: false, alwaysTeams: [teamId] });
    expect(access.allows(player)).toBe(true);
    expect(access.allows(makePlayer({ eventId }))).toBe(false);
    expect(access.allows({ eventId: randomUUID(), teamId })).toBe(false);
  });
});

describe('isStale', () => {
  it('refuses passes up to the second of the start', () => {
    expect([-1, 0, 1].map((second) => isStale(second))).toEqual([true, true, false]);
  });

  it('refuses passes up to the second of the closing, in that event only', () => {
    access.set(eventId, open);
    at(10);
    access.set(eventId, closed);
    at(20);
    access.set(eventId, open);
    expect([9, 10, 11].map((second) => isStale(second))).toEqual([true, true, false]);
    expect(isStale(9, makePlayer({ eventId: randomUUID() }))).toBe(false);
  });

  it('keeps passes when the same access is set again, open or closed', () => {
    access.set(eventId, open);
    at(10);
    access.set(eventId, open);
    expect(isStale(5)).toBe(false);
    access.set(eventId, { open: false, alwaysTeams: [teamId] });
    at(20);
    access.set(eventId, { open: false, alwaysTeams: [teamId] });
    expect(isStale(15)).toBe(false);
  });

  it('refuses older passes when a test team loses its place in a closed event', () => {
    access.set(eventId, { open: false, alwaysTeams: [teamId] });
    at(10);
    access.set(eventId, closed);
    at(20);
    access.set(eventId, open);
    expect([10, 11].map((second) => isStale(second))).toEqual([true, false]);
  });

  it('counts closing an event that nobody had set as a closing', () => {
    at(10);
    access.set(eventId, closed);
    at(20);
    access.set(eventId, open);
    expect([10, 11].map((second) => isStale(second))).toEqual([true, false]);
  });

  it('refuses passes of a revoked player up to that second', () => {
    at(10);
    access.revoke(userId);
    expect([9, 10, 11].map((second) => isStale(second))).toEqual([true, true, false]);
    expect(isStale(9, makePlayer({ eventId, teamId }))).toBe(false);
  });
});
