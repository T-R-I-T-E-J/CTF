import { describe, expect, it } from 'vitest';
import {
  challengeCodeSchema,
  copySettingsSchema,
  copyStateSchema,
  copyStatusSchema,
  entryPassSchema,
  switchStateSchema,
} from '../src/index.ts';

const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const goodFlag = `NEXUS{${'abcdefghijklmnopqrstuvwx27'}}`;

const valid = {
  copyId: id(1),
  eventId: id(2),
  teamId: id(3),
  image: 'nexus-target:dev',
  switches: { C02: 'vulnerable', C05: 'vulnerable', C09: 'fixed' },
  seed: 'seed-1',
  flags: { C02: goodFlag, C05: goodFlag },
  flagVersions: { C02: 1, C05: 3 },
};

describe('copySettingsSchema', () => {
  it('accepts valid copy settings', () => expect(copySettingsSchema.safeParse(valid).success).toBe(true));

  it.each([
    ['path in copyId', { ...valid, copyId: '../other' }],
    ['eventId that is not a UUID', { ...valid, eventId: 'event-1' }],
    ['teamId that is not a UUID', { ...valid, teamId: '' }],
    ['unknown switch', { ...valid, switches: { C05: 'maybe' }, flags: {} }],
    ['bad challenge code', { ...valid, switches: { C5: 'fixed' }, flags: {} }],
    ['bad flag shape', { ...valid, switches: { C05: 'vulnerable' }, flags: { C05: 'hello' } }],
    ['flag with capital letters', { ...valid, switches: { C05: 'vulnerable' }, flags: { C05: goodFlag.toUpperCase() } }],
    ['short flag', { ...valid, switches: { C05: 'vulnerable' }, flags: { C05: 'NEXUS{abc}' } }],
    ['flag for a fixed challenge', { ...valid, switches: { C05: 'fixed' }, flags: { C05: goodFlag } }],
    ['flag for a challenge without a switch', { ...valid, switches: {}, flags: { C05: goodFlag } }],
    ['vulnerable challenge without a flag', { ...valid, switches: { C05: 'vulnerable' }, flags: {} }],
    ['extra field', { ...valid, admin: true }],
  ])('rejects %s', (_name, value) => expect(copySettingsSchema.safeParse(value).success).toBe(false));

  it.each([
    ['a missing version', { C02: 1 }, 'C05', 'flag needs a version'],
    ['a version without a flag', { C02: 1, C05: 1, C09: 1 }, 'C09', 'version without a flag'],
  ])('needs one version for each flag, and names %s', (_name, flagVersions, code, message) => {
    const { error } = copySettingsSchema.safeParse({ ...valid, flagVersions });
    expect(error?.issues).toEqual([expect.objectContaining({ path: ['flagVersions', code], message })]);
  });

  it.each([0, -1, 1.5, '1'])('refuses %j as a flag version', (version) =>
    expect(copySettingsSchema.safeParse({ ...valid, flagVersions: { C02: version, C05: 1 } }).success).toBe(false),
  );
});

describe('entryPassSchema', () => {
  const pass = { jti: id(1), eventId: id(2), teamId: id(3), userId: id(4), copyId: id(5), iat: 1000, exp: 1060 };

  it('accepts a valid entry pass', () => expect(entryPassSchema.safeParse(pass).success).toBe(true));

  it.each(['jti', 'eventId', 'teamId', 'userId', 'copyId'])('rejects %s that is not a UUID', (field) =>
    expect(entryPassSchema.safeParse({ ...pass, [field]: '../other' }).success).toBe(false),
  );

  it.each([
    ['a text time', { ...pass, exp: '1060' }],
    ['a fractional time', { ...pass, iat: 1.5 }],
    ['an extra field', { ...pass, admin: true }],
  ])('rejects %s', (_name, value) => expect(entryPassSchema.safeParse(value).success).toBe(false));
});

describe('copyStatusSchema', () => {
  const status = { copyId: id(1), state: 'ready', lastActiveAt: '2026-12-29T10:00:00.000Z', memoryBytes: 1024 };

  it('accepts a status with and without a last activity time and a memory use', () => {
    expect(copyStatusSchema.safeParse(status).success).toBe(true);
    expect(copyStatusSchema.safeParse({ ...status, lastActiveAt: null, memoryBytes: null }).success).toBe(true);
  });

  it.each([
    ['copyId that is not a UUID', { ...status, copyId: 'one' }],
    ['unknown state', { ...status, state: 'running' }],
    ['a time that is not a timestamp', { ...status, lastActiveAt: 'yesterday' }],
    ['a missing last activity time', { copyId: id(1), state: 'ready', memoryBytes: null }],
    ['a missing memory use', { copyId: id(1), state: 'ready', lastActiveAt: null }],
    ['a memory use below zero', { ...status, memoryBytes: -1 }],
    ['an extra field', { ...status, admin: true }],
  ])('rejects %s', (_name, value) => expect(copyStatusSchema.safeParse(value).success).toBe(false));
});

describe('value lists', () => {
  it('lists every copy state', () =>
    expect(copyStateSchema.options).toEqual(['creating', 'ready', 'asleep', 'resetting', 'failed', 'deleted']));

  it('lists both switch states', () => expect(switchStateSchema.options).toEqual(['vulnerable', 'fixed']));

  it('limits challenge codes to C and two digits', () => {
    expect(challengeCodeSchema.safeParse('C09').success).toBe(true);
    expect(challengeCodeSchema.safeParse('C009').success).toBe(false);
  });
});
