import { describe, expect, it } from 'vitest';
import {
  activityItemSchema,
  activityPageSchema,
  copySettingsSchema,
  copyStatusSchema,
  eventAccessSchema,
  gateAccessSchema,
  gateStateSchema,
  labErrorCodeSchema,
  labErrorSchema,
  labFaultSchema,
  labHealthSchema,
} from '../src/index.ts';

const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const at = '2026-12-31T10:00:00.000Z';

const access = { open: true, alwaysTeams: [id(1)], maxCopies: 30, idleSleepMinutes: 30 };
const item = { seq: 1, at, copyId: id(1), userId: id(2), method: 'GET', area: 'track', status: 200 };
const page = { boot: 'boot-1', next: 2, items: [item] };
const fault = { kind: 'copy_full', copyId: id(1), at };
const health = {
  status: 'ok',
  gateBoot: 'boot-1',
  running: 2,
  maxCopies: 30,
  freeMemoryBytes: 1_000_000,
  faults: [fault],
  orphans: ['nexus-data-x'],
};

describe('every lab format', () => {
  const formats = [
    ['CopySettings', copySettingsSchema, {
      copyId: id(1), eventId: id(2), teamId: id(3), image: 'nexus-target:dev',
      switches: {}, seed: 'seed', flags: {}, flagVersions: {},
    }],
    ['CopyStatus', copyStatusSchema, { copyId: id(1), state: 'ready', lastActiveAt: null, memoryBytes: null }],
    ['EventAccess', eventAccessSchema, access],
    ['GateAccess', gateAccessSchema, { open: false, alwaysTeams: [] }],
    ['ActivityItem', activityItemSchema, item],
    ['ActivityPage', activityPageSchema, page],
    ['GateState', gateStateSchema, { boot: 'boot-1', lastActive: { [id(1)]: at } }],
    ['LabFault', labFaultSchema, fault],
    ['LabHealth', labHealthSchema, health],
    ['LabError', labErrorSchema, { error: 'start_paused', retryAfter: 5 }],
  ] as const;

  it.each(formats)('accepts %s and refuses an extra field in it', (_name, schema, value) => {
    expect(schema.safeParse(value).success).toBe(true);
    expect(schema.safeParse({ ...value, admin: true }).success).toBe(false);
  });
});

describe('eventAccessSchema', () => {
  it.each([
    { maxCopies: 1 },
    { maxCopies: 100 },
    { idleSleepMinutes: 5 },
    { idleSleepMinutes: 1440 },
    { alwaysTeams: [] },
  ])('accepts %j', (change) => expect(eventAccessSchema.safeParse({ ...access, ...change }).success).toBe(true));

  it.each([
    { maxCopies: 0 },
    { maxCopies: 101 },
    { maxCopies: 1.5 },
    { idleSleepMinutes: 4 },
    { idleSleepMinutes: 1441 },
    { idleSleepMinutes: 7.5 },
    { alwaysTeams: ['staff'] },
    { open: 'yes' },
  ])('refuses %j', (change) => expect(eventAccessSchema.safeParse({ ...access, ...change }).success).toBe(false));

  it('gives the gateway only who may play', () => expect(gateAccessSchema.safeParse(access).success).toBe(false));
});

describe('activity', () => {
  it.each(['home', 'other', 'track', 'api-v2', 'a'.repeat(30)])('accepts the area %s', (area) =>
    expect(activityItemSchema.safeParse({ ...item, area }).success).toBe(true),
  );

  it.each(['', '/track', 'track?q=1', 'a/b', 'NEXUS{abc}', 'a'.repeat(31)])('refuses the area "%s"', (area) =>
    expect(activityItemSchema.safeParse({ ...item, area }).success).toBe(false),
  );

  it.each([
    { copyId: 'one' },
    { userId: 'one' },
    { at: 'now' },
    { seq: -1 },
    { seq: 1.5 },
  ])('refuses an item with %j', (change) =>
    expect(activityItemSchema.safeParse({ ...item, ...change }).success).toBe(false),
  );

  it('refuses a page with a bad item', () =>
    expect(activityPageSchema.safeParse({ ...page, items: [{ ...item, admin: true }] }).success).toBe(false));
});

describe('faults and health', () => {
  it('lists every kind of fault', () =>
    expect(labFaultSchema.shape.kind.options).toEqual([
      'copy_failed', 'copy_full', 'size_unknown', 'bot_failed', 'gate_unreachable',
    ]));

  it('accepts a fault of no single copy', () =>
    expect(labFaultSchema.safeParse({ ...fault, copyId: null }).success).toBe(true));

  it('accepts a degraded lab that cannot reach the gateway', () =>
    expect(labHealthSchema.safeParse({ ...health, status: 'degraded', gateBoot: null }).success).toBe(true));

  it.each([{ status: 'down' }, { running: -1 }, { freeMemoryBytes: 1.5 }, { faults: [{ ...fault, kind: 'other' }] }])(
    'refuses health with %j',
    (change) => expect(labHealthSchema.safeParse({ ...health, ...change }).success).toBe(false),
  );
});

describe('errors', () => {
  it('lists every error code of the lab', () =>
    expect(labErrorCodeSchema.options).toEqual([
      'conflict', 'docker_error', 'image_missing', 'image_not_allowed', 'no_users_left', 'not_found',
      'no_places', 'start_paused', 'copy_full', 'gate_unreachable',
    ]));

  it('accepts an error without a time to wait, also one the lab has no code for', () =>
    expect(labErrorSchema.safeParse({ error: 'unauthorized' }).success).toBe(true));
});
