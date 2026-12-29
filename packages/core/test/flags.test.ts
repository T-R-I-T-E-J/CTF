import { describe, expect, it } from 'vitest';
import { deriveEventKey, fingerprint, makeFlag, normaliseFlag } from '@nexus/core';

const master = Buffer.alloc(32, 7);
const k = deriveEventKey(master, 'event-1');
const p = { eventId: 'event-1', teamId: 'team-1', code: 'C02', version: 1 };
const other = { eventId: 'event-2', teamId: 'team-2', code: 'C05', version: 2 };
const f = makeFlag(k, p);

describe('deriveEventKey', () => {
  it('gives each event its own 32-byte key', () => {
    expect(k).toHaveLength(32);
    expect(deriveEventKey(master, 'event-1')).toEqual(k);
    expect(deriveEventKey(master, 'event-2')).not.toEqual(k);
  });
  it('depends on the master key', () =>
    expect(deriveEventKey(Buffer.alloc(32, 8), 'event-1')).not.toEqual(k));
  it('refuses a master key shorter than 32 bytes, without repeating it', () => {
    expect(() => deriveEventKey(Buffer.alloc(31, 'x'), 'event-1')).toThrow(/^the flag key must have at least 32 bytes$/);
    expect(() => deriveEventKey(Buffer.alloc(0), 'event-1')).toThrow(RangeError);
  });
});

describe('makeFlag', () => {
  it('refuses a key shorter than 32 bytes', () => expect(() => makeFlag(Buffer.alloc(31, 7), p)).toThrow(RangeError));
  // A fixed value: if it changes, copies and platforms of different versions no longer agree on any flag.
  it('gives the same flag in every version', () => expect(f).toBe('NEXUS{zymx55y2iuj3owmlwudsfpzyc4}'));
  it('is repeatable', () => expect(makeFlag(k, p)).toBe(makeFlag(k, p)));
  it('has the agreed shape', () => expect(f).toMatch(/^NEXUS\{[a-z2-7]{26}\}$/));
  it.each(['eventId', 'teamId', 'code', 'version'] as const)('changes with %s', (field) =>
    expect(makeFlag(k, { ...p, [field]: other[field] })).not.toBe(f));
  it('changes with the key', () =>
    expect(makeFlag(deriveEventKey(master, 'event-2'), p)).not.toBe(f));
  it('cannot be confused by shifting text between fields', () =>
    expect(makeFlag(k, { ...p, eventId: 'ab', teamId: 'c' })).not.toBe(
      makeFlag(k, { ...p, eventId: 'a', teamId: 'bc' }),
    ));
});

describe('normaliseFlag', () => {
  it.each([f, ` ${f} `, `${f}\r\n`, `\t${f}\n`, f.toUpperCase(), f.toLowerCase()])('normalises %j', (v) =>
    expect(normaliseFlag(v)).toBe(f));
  it.each([
    '',
    'NEXUS{}',
    'x'.repeat(10_000),
    f.slice(0, -1),
    `${f}x`,
    `${f} ${f}`,
    `NEXUS{${'a'.repeat(25)}}`,
    `NEXUS{${'a'.repeat(27)}}`,
    `NEXUS{${'1'.repeat(26)}}`,
    `OTHER{${'a'.repeat(26)}}`,
    undefined as unknown as string,
  ])('rejects %j', (v) => expect(normaliseFlag(v)).toBeNull());
});

describe('fingerprint', () => {
  // The published SHA-256 test vector for "abc".
  it('is the SHA-256 of the flag', () =>
    expect(fingerprint('abc').toString('hex')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    ));
  it('differs between flags', () =>
    expect(fingerprint(f)).not.toEqual(fingerprint(makeFlag(k, { ...p, version: 2 }))));
});
