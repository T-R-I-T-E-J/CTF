import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it } from 'vitest';
import { copySettingsSchema } from '@nexus/contracts';
import { CHALLENGES, makeEvent } from '../src/event.ts';
import { Game } from '../src/game.ts';
import { createKeys, parseKeys, publicKeyOf } from '../src/keys.ts';
import { event, falcon, keys, otter } from './fixtures.ts';

describe('event', () => {
  it('gives the three challenges their agreed points', () =>
    expect(CHALLENGES.map(({ code, points }) => [code, points])).toEqual([['C02', 100], ['C05', 200], ['C09', 350]]));

  it('names and rates the challenges as the Nexus manifest does', () => {
    const manifest = readFileSync(new URL('../../../targets/nexus/manifest.yaml', import.meta.url), 'utf8');
    for (const { code, title, rating } of CHALLENGES) {
      const { finding, knowledge, steps, obstacles, tooling } = rating;
      const scores = `finding: ${finding}, knowledge: ${knowledge}, steps: ${steps}, obstacles: ${obstacles}, tooling: ${tooling}`;
      expect(manifest).toMatch(new RegExp(`code: ${code}\\s+title: ${title}\\s+category: .*\\s+rating: \\{ ${scores} \\}`));
    }
  });

  it('gives each team its own valid settings, the same every time', () => {
    const [a, b] = event.teams.map((team) => copySettingsSchema.parse(event.settingsFor(team)));
    for (const field of ['copyId', 'teamId', 'seed'] as const) expect(a![field]).not.toBe(b![field]);
    expect(Object.values(a!.flags).filter((flag) => Object.values(b!.flags).includes(flag))).toEqual([]);
    expect(a!.copyId).toBe(a!.copyId.toLowerCase());
    expect(makeEvent(event.eventId, keys.flagMasterKey).settingsFor(falcon)).toEqual(a);
  });
});

describe('keys', () => {
  it('are new every time and can be read back', () => {
    const text = createKeys();
    expect(text).not.toBe(createKeys());
    expect(parseKeys(text).flagMasterKey).toHaveLength(32);
    expect(publicKeyOf(parseKeys(text))).toMatch(/^[A-Za-z0-9+/]+=*$/);
  });
  it('never repeats the file in an error', () => {
    const shortKey = JSON.stringify({ ...JSON.parse(createKeys()), flagMasterKey: 'c2VjcmV0' });
    for (const text of ['secret text', '{"flagMasterKey":"secret"}', shortKey, 'null']) {
      expect(() => parseKeys(text)).toThrow(/^The key file is damaged/);
    }
  });
});

describe('Game', () => {
  let time: number;
  let game: Game;
  const flag = (team: typeof falcon, code: string) => event.settingsFor(team).flags[code]!;
  beforeEach(() => {
    time = Date.parse('2026-12-29T12:00:00Z');
    game = new Game(event, () => time);
  });

  it('awards points once', () => {
    expect(game.submit(falcon, flag(falcon, 'C05'))).toMatchObject({ result: 'correct', points: 200 });
    expect(game.submit(falcon, flag(falcon, 'C05'))).toMatchObject({ result: 'already_solved' });
    expect(game.leaderboard().map(({ name, score, rank }) => [name, score, rank])).toEqual([['Falcon', 200, 1], ['Otter', 0, 2]]);
  });
  it('accepts a flag with spaces, line breaks and capital letters', () =>
    expect(game.submit(falcon, ` ${flag(falcon, 'C02').toUpperCase()}\r\n`)).toMatchObject({ result: 'correct' }));

  it('answers another team\'s flag exactly like a wrong one, and raises an alert', () => {
    const wrong = game.submit(falcon, `NEXUS{${'a'.repeat(26)}}`);
    expect(game.alerts).toEqual([]);
    expect(game.submit(falcon, flag(otter, 'C02'))).toEqual(wrong);
    expect(game.alerts).toEqual([
      { kind: 'other_team_flag', at: new Date(time), team: 'Falcon', owner: 'Otter', title: "Someone else's parcel" },
    ]);
    expect(JSON.stringify(game.alerts)).not.toContain('NEXUS{');
  });
  it('gives the other team its own points for its flag', () => {
    game.submit(falcon, flag(otter, 'C02'));
    expect(game.submit(otter, flag(otter, 'C02'))).toMatchObject({ result: 'correct', points: 100 });
  });
  it('allows ten attempts a minute per team, of any kind', () => {
    for (const text of ['x', flag(otter, 'C02'), flag(falcon, 'C02'), flag(falcon, 'C02'), ...Array(6).fill('x')]) {
      expect(game.submit(falcon, text).result).not.toBe('too_many');
    }
    time += 36_000;
    expect(game.submit(falcon, flag(falcon, 'C05'))).toEqual({ result: 'too_many', retryAfter: 24 });
    expect(game.submit(otter, 'x').result).toBe('wrong_shape');
    time += 24_000;
    expect(game.submit(falcon, flag(falcon, 'C05'))).toMatchObject({ result: 'correct' });
  });
  it('ranks the earlier team first on equal points', () => {
    game.submit(otter, flag(otter, 'C02'));
    time += 1_000;
    game.submit(falcon, flag(falcon, 'C02'));
    expect(game.leaderboard().map(({ name, rank }) => [name, rank])).toEqual([['Otter', 1], ['Falcon', 2]]);
  });
});
