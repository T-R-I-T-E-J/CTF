import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { labHealthSchema } from '@nexus/contracts';
import { ControllerError } from '../src/docker.ts';
import { createController, readConfig, startPlacesTimer, startSizeTimer, type LogEntry } from '../src/server.ts';
import { FLAGS, makeSettings, TOKEN } from './fixtures.ts';

const settings = makeSettings();
const id = settings.copyId;
const status = (state: string) => ({ copyId: id, state, lastActiveAt: null, memoryBytes: null });
const copies = { ensure: vi.fn(), reset: vi.fn(), sleep: vi.fn(), remove: vi.fn(), list: vi.fn(), health: vi.fn() };
const gate = { setAccess: vi.fn(), revoke: vi.fn(), activity: vi.fn() };
const places = { setRules: vi.fn() };
const log: LogEntry[] = [];
const server = createController({ copies, gate, places, token: TOKEN, log: (entry) => log.push(entry) });
let address: string;

beforeAll(async () => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());
beforeEach(() => {
  vi.resetAllMocks();
  log.length = 0;
});

async function call(method: string, path: string, body?: unknown, authorization: string | null = `Bearer ${TOKEN}`) {
  const response = await fetch(address + path, {
    method,
    headers: authorization === null ? {} : { authorization },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
  const text = await response.text();
  return { code: response.status, text, json: text && JSON.parse(text) };
}

const routes = [
  ['PUT', `/copies/${id}`],
  ['POST', `/copies/${id}/reset`],
  ['POST', `/copies/${id}/sleep`],
  ['DELETE', `/copies/${id}`],
  ['GET', '/copies'],
  ['GET', '/health'],
  ['PUT', `/events/${id}/access`],
  ['POST', '/sessions/revoke'],
  ['GET', '/activity?after=0'],
] as const;

describe('token', () => {
  it.each(routes)('refuses %s %s without the token', async (method, path) => {
    const body = method === 'PUT' ? settings : undefined;
    for (const wrong of [null, '', 'Bearer ', TOKEN, `Basic ${TOKEN}`, `Bearer ${TOKEN}x`, `Bearer ${TOKEN.slice(1)}`]) {
      expect(await call(method, path, body, wrong)).toMatchObject({ code: 401, json: { error: 'unauthorized' } });
    }
    for (const method of [...Object.values(copies), ...Object.values(gate)]) expect(method).not.toHaveBeenCalled();
  });
});

describe('routes', () => {
  it('passes each call to the copy manager and returns its status', async () => {
    copies.ensure.mockResolvedValue(status('ready'));
    copies.reset.mockResolvedValue(status('ready'));
    copies.sleep.mockResolvedValue(status('asleep'));
    copies.remove.mockResolvedValue(status('deleted'));
    copies.list.mockResolvedValue([status('asleep')]);
    expect(await call('PUT', `/copies/${id}`, settings)).toMatchObject({ code: 200, json: status('ready') });
    expect(await call('POST', `/copies/${id}/reset`, settings)).toMatchObject({ code: 200, json: status('ready') });
    expect(await call('POST', `/copies/${id}/sleep`)).toMatchObject({ code: 200, json: status('asleep') });
    expect(await call('DELETE', `/copies/${id}`)).toMatchObject({ code: 200, json: status('deleted') });
    expect(await call('GET', '/copies')).toMatchObject({ code: 200, json: [status('asleep')] });
    expect(copies.ensure).toHaveBeenCalledExactlyOnceWith(settings);
    expect(copies.reset).toHaveBeenCalledExactlyOnceWith(settings);
    expect(copies.sleep).toHaveBeenCalledExactlyOnceWith(id);
    expect(copies.remove).toHaveBeenCalledExactlyOnceWith(id);
  });

  it.each(['ok', 'degraded'])('reports health that is %s as LabHealth', async (status) => {
    const health = {
      status, gateBoot: null, running: 2, maxCopies: 30, freeMemoryBytes: 1_000, orphans: [`nexus-data-${id}`],
      faults: [{ kind: 'copy_failed', copyId: id, at: '2026-12-31T10:00:00.000Z' }],
    };
    copies.health.mockResolvedValue(health);
    const answer = await call('GET', '/health');
    expect(answer).toMatchObject({ code: 200, json: health });
    expect(labHealthSchema.parse(answer.json)).toEqual(health);
    expect(log).toEqual([]);
  });

  it.each([
    ['GET', '/'],
    ['GET', '/copies/'],
    ['GET', `/copies/${id}`],
    ['POST', '/copies'],
    ['POST', `/copies/${id}/start`],
    ['PUT', `/copies/${id}/reset`],
    ['DELETE', '/copies'],
    ['DELETE', '/copies/not-a-uuid'],
    ['DELETE', '/copies/ABCDEF00-0000-4000-8000-000000000001'],
    ['DELETE', '/copies/..%2Fother'],
    ['DELETE', `/copies/${id}%00`],
    ['DELETE', `/copies/${id}?x=1`],
    ['GET', `/events/${id}/access`],
    ['PUT', `/events/${id}`],
    ['PUT', '/events/not-a-uuid/access'],
    ['PUT', '/events/ABCDEF00-0000-4000-8000-000000000001/access'],
    ['PUT', `/events/${id}/access?x=1`],
    ['GET', '/sessions/revoke'],
    ['POST', '/activity?after=0'],
  ])('does not know %s %s', async (method, path) => {
    expect(await call(method, path)).toMatchObject({ code: 404, json: { error: 'not_found' } });
    expect(copies.remove).not.toHaveBeenCalled();
  });
});

describe('the gateway', () => {
  const access = { open: false, alwaysTeams: [settings.teamId], maxCopies: 30, idleSleepMinutes: 30 };

  it('passes access, revocation and activity on to the gateway', async () => {
    const page = { boot: 'one', next: 7, items: [] };
    gate.activity.mockResolvedValue(page);
    expect(await call('PUT', `/events/${id}/access`, access)).toMatchObject({ code: 204, text: '' });
    expect(await call('POST', '/sessions/revoke', { userId: id })).toMatchObject({ code: 204, text: '' });
    expect(await call('GET', '/activity?after=7')).toMatchObject({ code: 200, json: page });
    expect(gate.setAccess).toHaveBeenCalledExactlyOnceWith(id, { open: false, alwaysTeams: [settings.teamId] });
    expect(places.setRules).toHaveBeenCalledExactlyOnceWith({ maxCopies: 30, idleSleepMinutes: 30 });
    expect(gate.revoke).toHaveBeenCalledExactlyOnceWith(id);
    expect(gate.activity).toHaveBeenCalledExactlyOnceWith(7);
  });

  it('answers gate_unreachable with 502', async () => {
    for (const method of Object.values(gate)) method.mockRejectedValue(new ControllerError('gate_unreachable'));
    for (const [method, path, body] of [
      ['PUT', `/events/${id}/access`, access], ['POST', '/sessions/revoke', { userId: id }], ['GET', '/activity?after=0'],
    ] as const) {
      expect(await call(method, path, body)).toMatchObject({ code: 502, json: { error: 'gate_unreachable' } });
    }
    expect(places.setRules).not.toHaveBeenCalled();
  });

  it.each([
    ['nothing', '', 'invalid_json'],
    ['only the part for the gateway', { open: true, alwaysTeams: [] }, 'invalid_access'],
    ['no place for a copy', { ...access, maxCopies: 0 }, 'invalid_access'],
    ['a sleep after one minute', { ...access, idleSleepMinutes: 1 }, 'invalid_access'],
    ['a team that is no ID', { ...access, alwaysTeams: ['staff'] }, 'invalid_access'],
    ['an extra field', { ...access, eventId: id }, 'invalid_access'],
  ])('refuses access with %s', async (_name, body, error) => {
    expect(await call('PUT', `/events/${id}/access`, body)).toMatchObject({ code: 400, json: { error } });
    expect(gate.setAccess).not.toHaveBeenCalled();
  });

  it.each([[{}], [{ userId: 'one' }], [{ userId: id, all: true }]])('refuses to revoke %j', async (body) => {
    expect(await call('POST', '/sessions/revoke', body)).toMatchObject({ code: 400, json: { error: 'invalid_user' } });
    expect(gate.revoke).not.toHaveBeenCalled();
  });

  it.each(['', '?after=', '?after=-1', '?after=1e3', '?after=1&after=2', '?after=1&x=1', '?after=1234567890123456'])(
    'refuses activity%s', async (query) => {
      expect(await call('GET', `/activity${query}`)).toMatchObject({ code: 400, json: { error: 'invalid_after' } });
      expect(gate.activity).not.toHaveBeenCalled();
    });
});

describe('request body', () => {
  it.each([
    ['nothing', '', 'invalid_json'],
    ['broken JSON', '{"copyId":', 'invalid_json'],
    ['a list', [], 'invalid_settings'],
    ['an extra field', { ...settings, command: 'sh' }, 'invalid_settings'],
    ['a bad flag', { ...settings, flags: { ...FLAGS, C02: 'NEXUS{no}' } }, 'invalid_settings'],
    ['the ID of another copy', { ...settings, copyId: settings.teamId }, 'copy_id_mismatch'],
  ])('refuses %s', async (_name, body, error) => {
    for (const [method, path] of [['PUT', ''], ['POST', '/reset']] as const) {
      expect(await call(method, `/copies/${id}${path}`, body)).toMatchObject({ code: 400, json: { error } });
    }
    expect(copies.ensure).not.toHaveBeenCalled();
    expect(copies.reset).not.toHaveBeenCalled();
  });

  it('accepts 64 KB and refuses one byte more', async () => {
    copies.ensure.mockResolvedValue(status('ready'));
    const text = JSON.stringify(settings);
    const largest = text + ' '.repeat(64 * 1024 - text.length);
    expect(await call('PUT', `/copies/${id}`, largest)).toMatchObject({ code: 200 });
    expect(await call('PUT', `/copies/${id}`, `${largest} `)).toMatchObject({
      code: 413,
      json: { error: 'body_too_large' },
    });
    expect(copies.ensure).toHaveBeenCalledOnce();
  });

  it('refuses a large body that does not announce its size', async () => {
    const body = new ReadableStream({
      start(controller) {
        for (let part = 0; part < 3; part++) controller.enqueue(new Uint8Array(30 * 1024).fill(32));
        controller.close();
      },
    });
    const response = await fetch(`${address}/copies/${id}`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${TOKEN}` },
      body,
      duplex: 'half',
    } as RequestInit);
    expect(response.status).toBe(413);
  });
});

describe('errors and logs', () => {
  it.each([
    ['conflict', 409],
    ['image_not_allowed', 400],
    ['image_missing', 422],
    ['not_found', 404],
    ['docker_error', 502],
    ['no_users_left', 503],
    ['no_places', 503],
    ['copy_full', 409],
    ['start_paused', 429],
  ] as const)('answers %s with %i', async (error, code) => {
    copies.ensure.mockRejectedValue(new ControllerError(error));
    expect(await call('PUT', `/copies/${id}`, settings)).toMatchObject({ code, json: { error } });
  });

  it('says when to try again', async () => {
    copies.ensure.mockRejectedValue(new ControllerError('start_paused', { retryAfter: 40 }));
    const { code, json } = await call('PUT', `/copies/${id}`, settings);
    expect([code, json]).toEqual([429, { error: 'start_paused', retryAfter: 40 }]);
  });

  it('names the step only after a failed start', async () => {
    copies.reset.mockResolvedValue(status('failed'));
    copies.sleep.mockResolvedValue(status('failed')); // had crashed before
    await call('POST', `/copies/${id}/reset`, settings);
    await call('POST', `/copies/${id}/sleep`);
    const time = expect.any(String);
    expect(log).toStrictEqual([
      { time, copyId: id, action: 'reset', state: 'failed', step: 'health' },
      { time, copyId: id, action: 'sleep', state: 'failed' },
    ]);
  });

  it('hides the text of unexpected errors', async () => {
    copies.ensure.mockRejectedValue(new Error(`failed with ${FLAGS.C02} and ${TOKEN}`));
    const answer = await call('PUT', `/copies/${id}`, settings);
    expect(answer).toMatchObject({ code: 500, text: '{"error":"internal_error"}' });
    expect(JSON.stringify(log)).not.toMatch(/NEXUS\{|token-for-tests/);
  });

  it('logs only the time, copy ID, action and state', async () => {
    copies.ensure.mockResolvedValue(status('ready'));
    copies.remove.mockRejectedValue(new ControllerError('conflict'));
    await call('PUT', `/copies/${id}`, settings);
    await call('DELETE', `/copies/${id}`);
    const time = expect.stringMatching(/^\d{4}-.*Z$/);
    expect(log).toEqual([
      { time, copyId: id, action: 'ensure', state: 'ready' },
      { time, copyId: id, action: 'remove', state: 'conflict' },
    ]);
  });
});

describe('log of the gateway calls', () => {
  const access = { open: true, alwaysTeams: [settings.teamId], maxCopies: 20, idleSleepMinutes: 15 };
  const time = expect.any(String);

  it('has one line for each access and revocation, with the result', async () => {
    await call('PUT', `/events/${id}/access`, access);
    await call('POST', '/sessions/revoke', { userId: id });
    for (const method of [gate.setAccess, gate.revoke]) method.mockRejectedValue(new ControllerError('gate_unreachable'));
    await call('PUT', `/events/${id}/access`, access);
    await call('POST', '/sessions/revoke', { userId: id });
    await call('GET', '/activity?after=0');
    expect(log).toEqual([
      { time, eventId: id, action: 'access', state: 'ok' },
      { time, userId: id, action: 'revoke', state: 'ok' },
      { time, eventId: id, action: 'access', state: 'gate_unreachable' },
      { time, userId: id, action: 'revoke', state: 'gate_unreachable' },
    ]);
  });

  it('repeats nothing of a refused request', async () => {
    await call('PUT', `/events/${id}/access`, { ...access, note: FLAGS.C02 });
    await call('POST', '/sessions/revoke', { userId: FLAGS.C02 });
    expect(log).toEqual([
      { time, eventId: id, action: 'access', state: 'invalid_access' },
      { time, userId: null, action: 'revoke', state: 'invalid_user' },
    ]);
  });
});

describe('the timer', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());
  const run = vi.fn();
  const start = () => startPlacesTimer({ run }, (entry) => log.push(entry));

  it('looks every 30 seconds, goes on after an error, and stops', async () => {
    run.mockResolvedValue(undefined);
    run.mockRejectedValueOnce(new ControllerError('gate_unreachable'));
    run.mockRejectedValueOnce(new Error(`failed with ${FLAGS.C02}`));
    const stop = start();
    await vi.advanceTimersByTimeAsync(29_999);
    expect(run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_001);
    expect(run).toHaveBeenCalledTimes(3);
    const time = expect.any(String);
    expect(log).toEqual([
      { time, action: 'idle_sleep', state: 'gate_unreachable' }, { time, action: 'idle_sleep', state: 'internal_error' },
    ]);
    stop();
    await vi.advanceTimersByTimeAsync(90_000);
    expect(run).toHaveBeenCalledTimes(3);
  });

  it('does not keep the process alive', () => {
    vi.useRealTimers();
    const set = vi.spyOn(globalThis, 'setInterval');
    const stop = start();
    expect((set.mock.results[0]!.value as NodeJS.Timeout).hasRef()).toBe(false);
    stop();
    set.mockRestore();
  });
});

describe('the size check', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());
  const checkSizes = vi.fn();
  const start = () => startSizeTimer({ checkSizes }, (entry) => log.push(entry));

  it('runs at once and every 5 minutes, goes on after an error, and stops', async () => {
    checkSizes.mockResolvedValue(undefined);
    checkSizes.mockRejectedValueOnce(new ControllerError('docker_error', { dockerStatus: 500 }));
    checkSizes.mockRejectedValueOnce(new Error(`failed with ${FLAGS.C02}`));
    const stop = start();
    expect(checkSizes).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(299_999);
    expect(checkSizes).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(300_001);
    expect(checkSizes).toHaveBeenCalledTimes(3);
    const time = expect.any(String);
    expect(log).toStrictEqual([
      { time, action: 'size_check', state: 'docker_error', dockerStatus: 500 },
      { time, action: 'size_check', state: 'internal_error' },
    ]);
    stop();
    await vi.advanceTimersByTimeAsync(900_000);
    expect(checkSizes).toHaveBeenCalledTimes(3);
  });

  it('does not keep the process alive', () => {
    vi.useRealTimers();
    checkSizes.mockResolvedValue(undefined);
    const set = vi.spyOn(globalThis, 'setInterval');
    const stop = start();
    expect((set.mock.results[0]!.value as NodeJS.Timeout).hasRef()).toBe(false);
    stop();
    set.mockRestore();
  });
});

describe('readConfig', () => {
  it('has safe defaults', () =>
    expect(readConfig({ CONTROLLER_TOKEN: TOKEN })).toEqual({
      token: TOKEN,
      host: '127.0.0.1',
      port: 7001,
      socketsDir: '/sockets',
      controlSocket: '/control/gate.sock',
    }));

  it('reads every setting', () =>
    expect(
      readConfig({
        CONTROLLER_TOKEN: TOKEN,
        CONTROLLER_HOST: '0.0.0.0',
        CONTROLLER_PORT: '7100',
        SOCKETS_DIR: '/other',
        GATE_CONTROL_SOCKET: '/third/gate.sock',
      }),
    ).toEqual({
      token: TOKEN, host: '0.0.0.0', port: 7100, socketsDir: '/other', controlSocket: '/third/gate.sock',
    }));

  it('refuses a control socket without its full path', () =>
    expect(() => readConfig({ CONTROLLER_TOKEN: TOKEN, GATE_CONTROL_SOCKET: 'gate.sock' })).toThrow('GATE_CONTROL_SOCKET'));

  it('reads the token from a file, so that it is not an environment variable', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'nexus-'));
    try {
      const file = join(folder, 'token');
      await writeFile(file, `${TOKEN}\n`);
      expect(readConfig({ CONTROLLER_TOKEN_FILE: file }).token).toBe(TOKEN);
    } finally {
      await rm(folder, { recursive: true });
    }
  });

  it('reads the disk limits', () =>
    expect(readConfig({
      CONTROLLER_TOKEN: TOKEN, DATA_VOLUME_SIZE: '256m', DISK_DEVICE: '/dev/sda', DISK_BYTES_PER_SECOND: '20000000',
    })).toMatchObject({ volumeSize: '256m', disk: { device: '/dev/sda', bytesPerSecond: 20_000_000 } }));

  it.each([
    [{ DATA_VOLUME_SIZE: '256 MB' }, 'DATA_VOLUME_SIZE'],
    [{ DATA_VOLUME_SIZE: '0m' }, 'DATA_VOLUME_SIZE'],
    [{ DISK_DEVICE: 'sda', DISK_BYTES_PER_SECOND: '1000000' }, 'DISK_DEVICE'],
    [{ DISK_DEVICE: '/dev/sda' }, 'DISK_BYTES_PER_SECOND'],
    [{ DISK_BYTES_PER_SECOND: '1000000' }, 'DISK_DEVICE'],
    [{ DISK_DEVICE: '/dev/sda', DISK_BYTES_PER_SECOND: '0' }, 'DISK_BYTES_PER_SECOND'],
    [{ DISK_DEVICE: '/dev/sda', DISK_BYTES_PER_SECOND: '20m' }, 'DISK_BYTES_PER_SECOND'],
  ])('refuses the disk limits %j', (env, name) =>
    expect(() => readConfig({ CONTROLLER_TOKEN: TOKEN, ...env })).toThrow(name));

  it.each([undefined, '', 'x'.repeat(31)])('refuses the token %j', (token) =>
    expect(() => readConfig({ CONTROLLER_TOKEN: token })).toThrow('CONTROLLER_TOKEN must have at least 32 characters'));

  it.each(['0', '65536', '70x', '-1'])('refuses the port %j', (port) =>
    expect(() => readConfig({ CONTROLLER_TOKEN: TOKEN, CONTROLLER_PORT: port })).toThrow('CONTROLLER_PORT'));
});
