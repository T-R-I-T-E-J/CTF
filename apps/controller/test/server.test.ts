import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ControllerError } from '../src/docker.ts';
import { createController, readConfig, type LogEntry } from '../src/server.ts';
import { FLAGS, makeSettings, TOKEN } from './fixtures.ts';

const settings = makeSettings();
const id = settings.copyId;
const status = (state: string) => ({ copyId: id, state, lastActiveAt: null });
const copies = { ensure: vi.fn(), reset: vi.fn(), sleep: vi.fn(), remove: vi.fn(), list: vi.fn(), ping: vi.fn() };
const log: LogEntry[] = [];
const server = createController({ copies, token: TOKEN, log: (entry) => log.push(entry) });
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
  return { code: response.status, text, json: JSON.parse(text) };
}

const routes = [
  ['PUT', `/copies/${id}`],
  ['POST', `/copies/${id}/reset`],
  ['POST', `/copies/${id}/sleep`],
  ['DELETE', `/copies/${id}`],
  ['GET', '/copies'],
  ['GET', '/health'],
] as const;

describe('token', () => {
  it.each(routes)('refuses %s %s without the token', async (method, path) => {
    const body = method === 'PUT' ? settings : undefined;
    for (const wrong of [null, '', 'Bearer ', TOKEN, `Basic ${TOKEN}`, `Bearer ${TOKEN}x`, `Bearer ${TOKEN.slice(1)}`]) {
      expect(await call(method, path, body, wrong)).toMatchObject({ code: 401, json: { error: 'unauthorized' } });
    }
    for (const method of Object.values(copies)) expect(method).not.toHaveBeenCalled();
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

  it('reports health from Docker', async () => {
    copies.ping.mockResolvedValue(undefined);
    expect(await call('GET', '/health')).toMatchObject({ code: 200, json: { status: 'ok' } });
    copies.ping.mockRejectedValue(new ControllerError('docker_error'));
    expect(await call('GET', '/health')).toMatchObject({ code: 502, json: { error: 'docker_error' } });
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
  ])('does not know %s %s', async (method, path) => {
    expect(await call(method, path)).toMatchObject({ code: 404, json: { error: 'not_found' } });
    expect(copies.remove).not.toHaveBeenCalled();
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
  ] as const)('answers %s with %i', async (error, code) => {
    copies.ensure.mockRejectedValue(new ControllerError(error));
    expect(await call('PUT', `/copies/${id}`, settings)).toMatchObject({ code, json: { error } });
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

describe('readConfig', () => {
  it('has safe defaults', () =>
    expect(readConfig({ CONTROLLER_TOKEN: TOKEN })).toEqual({
      token: TOKEN,
      host: '127.0.0.1',
      port: 7001,
      socketsDir: '/sockets',
    }));

  it('reads every setting', () =>
    expect(
      readConfig({
        CONTROLLER_TOKEN: TOKEN,
        CONTROLLER_HOST: '0.0.0.0',
        CONTROLLER_PORT: '7100',
        SOCKETS_DIR: '/other',
      }),
    ).toEqual({ token: TOKEN, host: '0.0.0.0', port: 7100, socketsDir: '/other' }));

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

  it.each([undefined, '', 'x'.repeat(31)])('refuses the token %j', (token) =>
    expect(() => readConfig({ CONTROLLER_TOKEN: token })).toThrow('CONTROLLER_TOKEN must have at least 32 characters'));

  it.each(['0', '65536', '70x', '-1'])('refuses the port %j', (port) =>
    expect(() => readConfig({ CONTROLLER_TOKEN: TOKEN, CONTROLLER_PORT: port })).toThrow('CONTROLLER_PORT'));
});
