import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { appReleaseSchema, challengeTextSchema, hintSchema, manifestSchema } from '../src/index.ts';

const hints = [
  { body: 'Look around.', cost_percent: 10 },
  { body: 'Look closer.', cost_percent: 15 },
  { body: 'Look here.', cost_percent: 25 },
] as const;
const text = { code: 'C05', brief: 'Find it.', hints, explanation: 'What went wrong.', fix: 'The fix.' };

const challenge = {
  code: 'C05',
  title: 'Lost and found',
  category: 'injection',
  rating: { finding: 1, knowledge: 2, steps: 1, obstacles: 0, tooling: 1 },
  flag_mode: 'per_team',
  needs: [] as string[],
};
const manifest = { name: 'nexus', version: '0.1.0', memory_mb: 384, health_path: '/healthz', challenges: [challenge] };

const release = {
  name: 'nexus',
  version: '0.1.0',
  image: `sha256:${'a'.repeat(64)}`,
  commit: '7a28dce',
  testsPassedAt: '2026-12-31T10:00:00.000Z',
};

describe('every challenge format', () => {
  it.each([
    ['Manifest', manifestSchema, manifest],
    ['ChallengeText', challengeTextSchema, text],
    ['Hint', hintSchema, hints[0]],
    ['AppRelease', appReleaseSchema, release],
  ] as const)('accepts %s and refuses an extra field in it', (_name, schema, value) => {
    expect(schema.safeParse(value).success).toBe(true);
    expect(schema.safeParse({ ...value, admin: true }).success).toBe(false);
  });
});

describe('challengeTextSchema', () => {
  const [first, second, third] = hints;

  it.each([
    ['two hints', [first, second]],
    ['four hints', [first, second, third, third]],
    ['other costs', [first, second, { ...third, cost_percent: 30 }]],
    ['costs in another order', [second, first, third]],
    ['an empty hint', [{ ...first, body: '' }, second, third]],
    ['an extra field in a hint', [{ ...first, free: true }, second, third]],
  ])('needs exactly three hints, of 10, 15 and 25 percent: refuses %s', (_name, value) =>
    expect(challengeTextSchema.safeParse({ ...text, hints: value }).success).toBe(false),
  );
});

describe('manifestSchema', () => {
  const accepts = (changes: object) => manifestSchema.safeParse({ ...manifest, ...changes }).success;
  const chain = { ...challenge, code: 'C12', needs: ['C05'] };

  it('accepts a challenge that needs another one of the manifest', () =>
    expect(accepts({ challenges: [challenge, chain] })).toBe(true));

  it('refuses a "needs" that names an unknown challenge', () => {
    const { error } = manifestSchema.safeParse({ ...manifest, challenges: [chain] });
    expect(error?.issues).toEqual([
      expect.objectContaining({ path: ['challenges', 0, 'needs', 0], message: 'needs an unknown challenge' }),
    ]);
  });

  it('refuses two challenges with one code', () => {
    const { error } = manifestSchema.safeParse({ ...manifest, challenges: [challenge, challenge] });
    expect(error?.issues).toEqual([
      expect.objectContaining({ path: ['challenges', 1, 'code'], message: 'two challenges with one code' }),
    ]);
  });

  it.each([
    { memory_mb: 0 },
    { health_path: 'healthz' },
    { challenges: [{ ...challenge, flag_mode: 'shared' }] },
    { challenges: [{ ...challenge, rating: { ...challenge.rating, steps: 4 } }] },
    { challenges: [{ ...challenge, rating: { ...challenge.rating, luck: 1 } }] },
    { challenges: [{ ...challenge, points: 100 }] },
  ])('refuses %j', (changes) => expect(accepts(changes)).toBe(false));

  it('accepts targets/nexus/manifest.yaml', () => {
    const file = new URL('../../../targets/nexus/manifest.yaml', import.meta.url);
    expect(manifestSchema.parse(parse(readFileSync(file, 'utf8'))).name).toBe('nexus');
  });
});

describe('appReleaseSchema', () => {
  it('accepts a release with failed tests', () =>
    expect(appReleaseSchema.safeParse({ ...release, testsPassedAt: null }).success).toBe(true));

  it.each([{ testsPassedAt: 'yesterday' }, { image: '' }, { commit: '' }])('refuses %j', (change) =>
    expect(appReleaseSchema.safeParse({ ...release, ...change }).success).toBe(false),
  );
});
