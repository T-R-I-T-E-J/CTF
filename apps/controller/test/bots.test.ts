import { mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { Bots } from '../src/bots.ts';
import { agentKey, CopyManager } from '../src/copies.ts';
import { Faults } from '../src/faults.ts';
import { FakeDocker } from './fake-docker.ts';
import { makeSettings, TOKEN } from './fixtures.ts';

const IMAGE = 'nexus-bot:dev';

let socketsDir: string;
let docker: FakeDocker;
let copies: CopyManager;
let faults: Faults;
/** The waiting tickets of each copy, which its website tells and its bot reads. */
let waiting: Map<string, number[]>;
/** The key that came with each question for the queue, by copy. */
let asked: Map<string, string | undefined>;

beforeEach(async () => {
  socketsDir = await mkdtemp(join(tmpdir(), 'bots-'));
  docker = new FakeDocker(socketsDir, Date.now);
  copies = new CopyManager({ token: TOKEN, socketsDir, docker });
  faults = new Faults();
  waiting = new Map();
  asked = new Map();
  docker.site = (copyId, request, response) => {
    if (request.url !== '/staff/queue') return false;
    asked.set(copyId, request.headers['x-agent-key'] as string | undefined);
    response.end(JSON.stringify({ waiting: waiting.get(copyId) ?? [] }));
    return true;
  };
  docker.bot = async (copyId) => {
    waiting.delete(copyId);
    return 0;
  };
});

afterEach(async () => {
  await docker.close();
  await rm(socketsDir, { recursive: true, force: true });
});

const bots = (changes: object = {}) => new Bots({ docker, token: TOKEN, faults, image: IMAGE, socketsDir, ...changes });

/** A running copy with these tickets waiting. */
async function makeCopy(...tickets: number[]): Promise<string> {
  const settings = makeSettings();
  await copies.ensure(settings);
  waiting.set(settings.copyId, tickets);
  docker.botsRemoved = []; // building the copy removes any bot of an earlier one
  return settings.copyId;
}

it('reads waiting tickets and leaves none', async () => {
  const [first, second, quiet] = [await makeCopy(3, 4), await makeCopy(7), await makeCopy()];
  await bots().run();
  expect(waiting.get(first)).toBeUndefined();
  expect(waiting.get(second)).toBeUndefined();
  expect(docker.botsStarted).toEqual(expect.arrayContaining([
    { copyId: first, users: 2_000_000_000, image: IMAGE, input: { agentKey: agentKey(TOKEN, first), tickets: [3, 4] } },
    { copyId: second, users: 2_000_000_000, image: IMAGE, input: { agentKey: agentKey(TOKEN, second), tickets: [7] } },
  ]));
  expect(docker.botsStarted).toHaveLength(2);
  expect(asked.get(quiet)).toBe(agentKey(TOKEN, quiet));
  expect(docker.botsRemoved.sort()).toEqual([first, second].sort());
});

it('stops after 20 seconds when a page never ends, and the next ticket is read', async () => {
  const copyId = await makeCopy(1, 2);
  docker.bot = () => {
    waiting.set(copyId, [2]); // the first ticket is read the moment it is opened
    return new Promise(() => {}); // and its page never ends
  };
  const all = bots({ timeoutMs: 300 });
  const begun = performance.now();
  await all.run();
  expect(performance.now() - begun).toBeGreaterThanOrEqual(290);
  expect(docker.botsRemoved).toEqual([copyId]);
  docker.bot = async () => (waiting.delete(copyId), 0);
  await all.run();
  expect(waiting.get(copyId)).toBeUndefined();
  expect(docker.botsStarted.at(-1)!.input.tickets).toEqual([2]);
});

it('runs one bot per copy and two in all, and starts the next as soon as a place is free', async () => {
  const ids = [await makeCopy(1), await makeCopy(1), await makeCopy(1), await makeCopy(1)];
  const ends: (() => void)[] = [];
  let [running, most] = [0, 0];
  docker.bot = () => new Promise((resolve) => {
    most = Math.max(most, ++running);
    ends.push(() => (running--, resolve(0))); // the tickets stay waiting, so every copy wants a bot again
  });
  const all = bots();
  const served = () => docker.botsStarted.map(({ copyId }) => copyId);
  async function round(): Promise<string[]> {
    const begun = served().length;
    let done = false;
    const run = all.run().then(() => (done = true));
    await sleep(100);
    expect(served()).toHaveLength(begun + 2);
    for (let count = 1; !done; count++) {
      ends.shift()!();
      await sleep(100);
      // Each place that comes free is taken at once, until every copy had its turn.
      expect(served()).toHaveLength(begun + Math.min(2 + count, 4));
    }
    await run;
    return served().slice(begun);
  }
  const [first, second] = [await round(), await round()];
  expect(most).toBe(2);
  expect([...first].sort()).toEqual([...ids].sort()); // nobody twice before everybody once
  expect(second).toEqual(first); // the one served longest ago first
});

it('serves a copy that still has tickets again, once another turn has come', async () => {
  const copyId = await makeCopy(1);
  const ends: (() => void)[] = [];
  docker.bot = () => new Promise((resolve) => ends.push(() => resolve(0)));
  const all = bots();
  const first = all.run();
  await sleep(100);
  const second = all.run(); // the next turn comes while the bot still runs
  ends.shift()!();
  await sleep(100);
  expect(docker.botsStarted.map((bot) => bot.copyId)).toEqual([copyId, copyId]);
  ends.shift()!();
  await Promise.all([first, second]);
  expect(docker.botsStarted).toHaveLength(2); // and not without end
});

it('starts no second bot for a copy whose bot still runs', async () => {
  await makeCopy(1);
  let end = () => {};
  docker.bot = () => new Promise((resolve) => (end = () => resolve(0)));
  const all = bots();
  const first = all.run();
  await sleep(100);
  await all.run();
  expect(docker.botsStarted).toHaveLength(1);
  docker.bot = async () => 0; // for the one that follows, as the second call has come since
  end();
  await first;
});

it('keeps no place for a copy without numbers of its own, which gets no bot', async () => {
  const [old, older, current] = [await makeCopy(1), await makeCopy(1), await makeCopy(1)];
  // As a controller of an earlier version left them: running, but with no block of user numbers.
  for (const copyId of [old, older]) docker.containers.set(copyId, { ...docker.containers.get(copyId)!, users: undefined });
  await bots().run();
  expect(docker.botsStarted.map(({ copyId }) => copyId)).toEqual([current]);
  expect(asked.has(old) || asked.has(older)).toBe(false); // and they are not asked at all
});

it('starts no bot for a sleeping copy, and does not count as activity', async () => {
  const [sleeping, awake] = [await makeCopy(1), await makeCopy(1)];
  await copies.sleep(sleeping);
  await bots().run();
  expect(docker.botsStarted.map(({ copyId }) => copyId)).toEqual([awake]);
  expect(asked.has(sleeping)).toBe(false);
  expect(docker.running).toEqual([awake]);
  for (const { lastActiveAt } of await copies.list()) expect(lastActiveAt).toBeNull();
});

it('reports bot_failed after three failures in a row, and goes on', async () => {
  const copyId = await makeCopy(1);
  const all = bots();
  const results = [1, 1, 0, 1, 'error', 137, 1, 1, 0];
  const reported: number[] = [];
  docker.bot = async () => {
    const result = results.shift();
    if (result === 'error') throw new Error('Docker says no');
    return result as number;
  };
  while (results.length) {
    await all.run();
    reported.push(faults.recent().length);
  }
  // Not after two and a success. Once after the three in the middle, and not again after two more.
  expect(reported).toEqual([0, 0, 0, 0, 0, 1, 1, 1, 1]);
  expect(faults.recent()).toMatchObject([{ kind: 'bot_failed', copyId }]);
});

it.each([
  ['more than 20 numbers', JSON.stringify({ waiting: Array.from({ length: 30 }, (_, n) => n + 1) }), 20],
  ['other things than whole numbers', JSON.stringify({ waiting: [1, '2', 2.5, -3, 0, null, {}, 1e99, 2 ** 31, 4] }), 2],
  ['more than 64 KB', JSON.stringify({ waiting: [1], padding: 'x'.repeat(70_000) }), 0],
  ['no JSON', 'nonsense', 0],
  ['null', 'null', 0],
  ['no list', '{"waiting": "1"}', 0],
])('trusts nothing that a copy answers: %s', async (_name, answer, count) => {
  await makeCopy();
  docker.site = (_copyId, _request, response) => (response.end(answer), true);
  await bots().run();
  expect(docker.botsStarted[0]?.input.tickets.length ?? 0).toBe(count);
});

it('does not wait for a copy that never ends its answer', async () => {
  await makeCopy();
  const other = await makeCopy(5);
  const answer = docker.site;
  docker.site = (copyId, request, response) => {
    if (copyId === other) return answer(copyId, request, response);
    response.writeHead(200);
    response.write('{"waiting": [');
    return true;
  };
  const begun = performance.now();
  await bots().run(); // asks twice: at the start, and again when the other copy's bot has ended
  expect(performance.now() - begun).toBeLessThan(4_500);
  expect(docker.botsStarted.map(({ copyId }) => copyId)).toEqual([other]);
});

it('sends nothing to a link that a copy puts in place of its socket', async () => {
  const [hacked, other] = [await makeCopy(1), await makeCopy()];
  const socket = join(socketsDir, hacked, 'web.sock');
  await rm(socket);
  await symlink(join(socketsDir, other, 'web.sock'), socket);
  const keys: unknown[] = [];
  const answer = docker.site;
  docker.site = (copyId, request, response) => (keys.push(request.headers['x-agent-key']), answer(copyId, request, response));
  await bots().run();
  expect(keys).toEqual([agentKey(TOKEN, other)]);
  expect(docker.botsStarted).toEqual([]);
});

it('a copy takes its bot with it when it is removed', async () => {
  const copyId = await makeCopy(1);
  expect(docker.botsRemoved).toEqual([]);
  await copies.remove(copyId);
  expect(docker.botsRemoved).toContain(copyId);
});
