import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { activityPageSchema } from '@nexus/contracts';
import { createEntryPass } from '@nexus/core';
import { Access } from '../src/access.ts';
import { Activity } from '../src/activity.ts';
import { createControl, listenPrivately } from '../src/control.ts';
import { Sessions } from '../src/sessions.ts';
import { BOOT, EVENT, makePlayer, OK, privateKey, startGateway, type Player, type TestGateway } from './fixtures.ts';

let gateway: TestGateway;
let player: Player;

beforeEach(async () => {
  gateway = await startGateway();
  player = makePlayer();
});
afterEach(async () => {
  vi.useRealTimers();
  await gateway.close();
});

const open = { open: true, alwaysTeams: [] as string[] };
const closed = { open: false, alwaysTeams: [] as string[] };
const newPass = (from = player) => createEntryPass(privateKey, from);
const visit = async (cookie: string) => (await gateway.get('/', cookie)).status;
async function setAccess(access: typeof open, eventId: string = EVENT) {
  expect((await gateway.control('PUT', `/access/${eventId}`, access)).status).toBe(204);
}
async function revoke(userId: string) {
  expect((await gateway.control('POST', '/revoke', { userId })).status).toBe(204);
}
const nextSecond = () => vi.setSystemTime(Date.now() + 1_000);

const sleeper = randomUUID();

/** Leaves the socket file of a server that was killed, as a stopped copy does. */
async function leaveSocketFile(folder: string, name = 'web.sock') {
  await mkdir(folder, { recursive: true });
  const path = JSON.stringify(join(folder, name));
  spawnSync(process.execPath, ['-e', `require('node:net').createServer().listen(${path}, () => process.kill(process.pid, 'SIGKILL'))`]);
}

/** Enters and begins a download that never ends by itself. */
async function startDownload(from: Player) {
  await gateway.hostile(from, (socket) => socket.write(`${OK}\r\nfirst part`));
  const cookie = await gateway.enter(from);
  const reader = (await gateway.get('/', cookie)).body!.getReader();
  expect(Buffer.from((await reader.read()).value!).toString()).toBe('first part');
  return { cookie, rest: reader.read().then(() => 'more', () => 'cut off') };
}

describe('access', () => {
  it('closing an event ends its sessions, also during a download, and leaves other events alone', async () => {
    const other = makePlayer({ eventId: randomUUID() });
    await gateway.copy(other);
    await setAccess(open, other.eventId);
    const outsider = await gateway.enter(other);
    const { cookie, rest } = await startDownload(player);
    const mate = await gateway.enter(makePlayer({ ...player, userId: randomUUID() }));

    await setAccess(closed);
    expect(await rest).toBe('cut off');
    await vi.waitFor(() => expect(gateway.open.size).toBe(0)); // the copy's side too
    expect([await visit(cookie), await visit(mate), await visit(outsider)]).toEqual([401, 401, 200]);
    await setAccess(open);
    expect(await visit(cookie)).toBe(401); // ended, not only paused
  });

  it('refuses a pass made before the event was closed, after it is opened again', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const before = await newPass();
    nextSecond();
    const sameSecond = await newPass();
    await setAccess(closed);
    await setAccess(open);
    expect((await gateway.submit(before)).status).toBe(401);
    expect((await gateway.submit(sameSecond)).status).toBe(401);
    nextSecond();
    expect((await gateway.submit(await newPass())).status).toBe(303);
  });

  it('lets a test team play while the event is closed', async () => {
    const tester = makePlayer();
    await gateway.copy(tester);
    const playing = await gateway.enter(tester);
    const outside = await gateway.enter(player);
    vi.useFakeTimers({ toFake: ['Date'] });
    await setAccess({ open: false, alwaysTeams: [tester.teamId] });
    expect([await visit(playing), await visit(outside)]).toEqual([200, 401]);
    nextSecond();
    expect(await visit(await gateway.enter(tester))).toBe(200);
    expect((await gateway.submit(await newPass())).status).toBe(403);
    await setAccess(closed);
    expect(await visit(playing)).toBe(401);
  });

  it('keeps sessions when the same access is set again', async () => {
    const { cookie, rest } = await startDownload(player);
    const unused = await newPass();
    await setAccess(open);
    await setAccess(open);
    expect(await Promise.race([rest, new Promise((done) => setTimeout(done, 50, 'still running'))])).toBe('still running');
    expect((await gateway.submit(unused, { cookie })).status).toBe(303);
  });

  it('treats an ID in capitals as the same event, team or player', async () => {
    const cookies = [await gateway.enter(player), await gateway.enter(makePlayer())];
    await setAccess({ open: false, alwaysTeams: [player.teamId.toUpperCase()] }, EVENT.toUpperCase());
    expect([await visit(cookies[0]!), await visit(cookies[1]!)]).toEqual([503, 401]); // 503: it has no copy
    await revoke(player.userId.toUpperCase());
    expect(await visit(cookies[0]!)).toBe(401);
  });
});

it('ends every session of a revoked player and refuses their older passes, but not newer ones', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const mate = makePlayer({ ...player, userId: randomUUID() });
  const { cookie, rest } = await startDownload(player);
  const cookies = [cookie, await gateway.enter(player)];
  const teammate = await gateway.enter(mate);
  const [older, ofMate] = [await newPass(), await newPass(mate)];

  await revoke(player.userId);
  expect(await rest).toBe('cut off');
  expect(await Promise.all(cookies.map(visit))).toEqual([401, 401]);
  expect((await gateway.submit(older)).status).toBe(401);
  expect((await gateway.submit(ofMate, { cookie: teammate })).status).toBe(303);
  nextSecond();
  expect((await gateway.submit(await newPass())).status).toBe(303);
});

describe('activity and state', () => {
  it('tells activity by area and never by full address', async () => {
    const flagBody = 'abcdefghijklmnopqrstuvwxyz';
    await gateway.copy(player);
    const cookie = await gateway.enter(player);
    await gateway.get(`/track?q=NEXUS{${flagBody}}`, cookie);
    await gateway.get(`/${flagBody}`, cookie, { method: 'POST' });
    await gateway.get('/', cookie);
    await vi.waitFor(() => expect(gateway.activity.after(0).items).toHaveLength(3));

    const { status, body } = await gateway.control('GET', '/activity?after=0');
    expect(status).toBe(200);
    expect(activityPageSchema.parse(body)).toEqual(body);
    const entry = { at: expect.any(String), copyId: player.copyId, userId: player.userId, method: 'GET', status: 200 };
    expect(body).toEqual({
      boot: BOOT,
      next: 3,
      items: [
        { ...entry, seq: 1, area: 'track' },
        { ...entry, seq: 2, area: 'other', method: 'POST' },
        { ...entry, seq: 3, area: 'home' },
      ],
    });
    expect((await gateway.control('GET', '/activity?after=3')).body).toEqual({ boot: BOOT, next: 3, items: [] });
    expect((await gateway.control('GET', '/state')).body).toEqual({
      boot: BOOT, lastActive: { [player.copyId]: (body as { items: { at: string }[] }).items[2]!.at },
    });
  });

  it('leaves out requests that never went to a copy', async () => {
    await gateway.copy(player);
    const cookie = await gateway.enter(player);
    await gateway.get('/');
    await gateway.get('/__gate/other', cookie);
    await gateway.get('/', cookie, { headers: { 'service-worker': 'script' } });
    await vi.waitFor(() => expect(gateway.log).toHaveLength(4));
    expect(gateway.activity.after(0).items).toEqual([]);
  });

  it('leaves out requests that found the copy asleep', async () => {
    const [removed, asleep] = [await gateway.enter(player), await gateway.enter(makePlayer({ copyId: sleeper }))];
    await leaveSocketFile(join(gateway.socketsDir, sleeper));
    expect([await visit(removed), await visit(asleep)]).toEqual([503, 503]);
    await vi.waitFor(() => expect(gateway.log).toHaveLength(4));
    expect(gateway.activity.after(0).items).toEqual([]);
    expect(gateway.activity.lastActive()).toEqual({});
  });

  it('counts a request that the copy received but did not answer', async () => {
    await gateway.hostile(player, (socket) => socket.destroy());
    expect(await visit(await gateway.enter(player))).toBe(502);
    await vi.waitFor(() => expect(gateway.activity.after(0).items).toMatchObject([{ copyId: player.copyId, status: 502 }]));
  });
});

describe('what it refuses', () => {
  it('never answers control calls on the public port', async () => {
    const cookie = await gateway.enter(player);
    for (const [method, path, body] of [
      ['PUT', `/access/${EVENT}`, closed],
      ['POST', '/revoke', { userId: player.userId }],
      ['GET', '/activity?after=0', undefined],
      ['GET', '/state', undefined],
    ] as const) {
      const init = { method, ...(body && { body: JSON.stringify(body) }) };
      expect((await gateway.get(path, '', init)).status, path).toBe(401);
      expect((await gateway.get(path, cookie, init)).status, path).toBe(503); // treated as an address of the copy
      expect((await gateway.get(`/__gate${path}`, '', init)).status, path).toBeOneOf([400, 404]);
    }
    expect((await gateway.submit(await newPass())).status).toBe(303);
  });

  it.each([
    ['GET', '/', undefined, 404],
    ['GET', '/other', undefined, 404],
    ['GET', '/state/', undefined, 404],
    ['PUT', '/access', closed, 404],
    ['PUT', `/access/${EVENT}/x`, closed, 404],
    ['GET', '/__gate/ready', undefined, 404],
    ['GET', `/access/${EVENT}`, undefined, 405],
    ['GET', '/revoke', undefined, 405],
    ['POST', '/activity?after=0', {}, 405],
    ['POST', '/state', {}, 405],
    ['PUT', '/access/one', closed, 400],
    ['PUT', `/access/${EVENT}`, undefined, 400],
    ['PUT', `/access/${EVENT}`, 'no JSON', 400],
    ['PUT', `/access/${EVENT}`, { open: false }, 400],
    ['PUT', `/access/${EVENT}`, { ...closed, maxCopies: 30 }, 400],
    ['PUT', `/access/${EVENT}`, { ...closed, alwaysTeams: ['staff'] }, 400],
    ['POST', '/revoke', {}, 400],
    ['POST', '/revoke', { userId: 'one' }, 400],
    ['POST', '/revoke', { userId: EVENT, all: true }, 400],
    ['GET', '/activity', undefined, 400],
    ['GET', '/activity?after=', undefined, 400],
    ['GET', '/activity?after=-1', undefined, 400],
    ['GET', '/activity?after=1&after=2', undefined, 400],
  ])('answers %s %s with %j by %i', async (method, path, body, status) => {
    const cookie = await gateway.enter(player);
    expect(await gateway.control(method, path, body)).toEqual({ status, body: '' });
    expect(await visit(cookie)).toBe(503); // nothing was closed or revoked
  });

  it('refuses a body over 64 KB', async () => {
    const padded = JSON.stringify(closed).padEnd(64 * 1024 + 1);
    expect(await gateway.control('PUT', `/access/${EVENT}`, padded)).toEqual({ status: 413, body: '' });
    expect((await gateway.control('PUT', `/access/${EVENT}`, padded.slice(0, -1))).status).toBe(204);
  });
});

describe('the socket', () => {
  let folder: string;
  let path: string;
  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), 'nexus-'));
    path = join(folder, 'control.sock');
  });
  afterEach(() => rm(folder, { recursive: true }));
  const makeControl = () =>
    createControl({ access: new Access(new Date()), activity: new Activity(), sessions: new Sessions(), boot: BOOT });

  it('is only for its owner', async () => {
    const before = process.umask();
    const control = makeControl();
    listenPrivately(control, path);
    await once(control, 'listening');
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(process.umask()).toBe(before);
    control.close();
  });

  it('replaces a socket file that an earlier run left behind', async () => {
    await leaveSocketFile(folder, 'control.sock');
    expect((await stat(path)).isSocket()).toBe(true);
    const control = makeControl();
    listenPrivately(control, path);
    await once(control, 'listening');
    control.close();
  });

  it('never replaces a file that is not a socket', async () => {
    await writeFile(path, 'kept');
    const control = createServer();
    listenPrivately(control, path);
    expect(await once(control, 'error')).toMatchObject([{ code: 'EADDRINUSE' }]);
    expect((await stat(path)).isFile()).toBe(true);
  });
});
