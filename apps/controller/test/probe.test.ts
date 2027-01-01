import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { CopySettings } from '@nexus/contracts';
import { CopyManager } from '../src/copies.ts';
import { CopyDocker } from '../src/docker.ts';
import { makeSettings, TOKEN } from './fixtures.ts';

const OK = 'HTTP/1.1 200 OK\r\n';
let socketsDir: string;
let servers: Server[];
let connections: Set<Socket>;

beforeEach(async () => {
  socketsDir = await mkdtemp(join(tmpdir(), 'nexus-'));
  servers = [];
  connections = new Set();
});
afterEach(async () => {
  for (const socket of connections) socket.destroy();
  for (const server of servers) server.close();
  await rm(socketsDir, { recursive: true });
});

/** A stand-in for the web server of a hacked copy. */
async function standIn({ copyId }: CopySettings, answer: (socket: Socket) => void) {
  await mkdir(join(socketsDir, copyId), { recursive: true });
  const server = createServer((socket) => {
    connections.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => connections.delete(socket));
    socket.once('data', () => answer(socket));
  });
  servers.push(server);
  server.listen(join(socketsDir, copyId, 'web.sock'));
  await once(server, 'listening');
}

function repeat(socket: Socket, text: string, pauseMs = 20) {
  const timer = setInterval(() => socket.write(text), pauseMs);
  socket.on('close', () => clearInterval(timer));
}

const hostile: [string, string, (socket: Socket) => void][] = [
  ['switches protocols', 'failed', (socket) => socket.write('HTTP/1.1 101 X\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n')],
  ['switches protocols without naming one', 'failed', (socket) => socket.write('HTTP/1.1 101 X\r\n\r\n')],
  ['never answers', 'failed', () => {}],
  ['closes without an answer', 'failed', (socket) => socket.end()],
  ['sends headers slowly without an end', 'failed', (socket) => {
    socket.write(OK);
    repeat(socket, 'a: b\r\n');
  }],
  ['floods with headers', 'failed', (socket) => socket.write(OK + 'a: b\r\n'.repeat(100_000))],
  ['repeats 100', 'failed', (socket) => repeat(socket, 'HTTP/1.1 100 Continue\r\n\r\n')],
  ['repeats 103', 'failed', (socket) => repeat(socket, 'HTTP/1.1 103 Early Hints\r\n\r\n')],
  // The status is all that counts, so these are healthy at once.
  ['sends a body without an end', 'ready', (socket) => {
    socket.write(`${OK}Transfer-Encoding: chunked\r\n\r\n`);
    repeat(socket, '5\r\nhello\r\n');
  }],
  ['announces a body that never comes', 'ready', (socket) => socket.write(`${OK}Content-Length: 9\r\n\r\n`)],
];

it.each(hostile)('list finishes when one copy %s', async (_name, state, answer) => {
  const [bad, good] = [makeSettings(), makeSettings()];
  await standIn(bad, answer);
  await standIn(good, (socket) => socket.end(`${OK}Content-Length: 2\r\n\r\nok`));
  const docker = new CopyDocker();
  vi.spyOn(docker, 'list').mockResolvedValue(
    [bad, good].map(({ copyId }) => (
      { id: copyId, copyId, settings: 'x', users: 2_000_000_000, running: true, asleep: false, startedAt: undefined })),
  );
  vi.spyOn(docker, 'memory').mockResolvedValue(null);
  const started = performance.now();
  const copies = await new CopyManager({ token: TOKEN, socketsDir, docker }).list();
  expect(performance.now() - started).toBeLessThan(3_000);
  expect(copies.map((copy) => copy.state)).toEqual([state, 'ready']);
  await vi.waitFor(() => expect(connections.size).toBe(0)); // nothing stays open
});

it.each(hostile.filter(([, state]) => state === 'failed'))(
  'a start finishes when the copy %s',
  async (_name, _state, answer) => {
    const settings = makeSettings();
    const docker = new CopyDocker();
    const container = {
      id: 'x', copyId: settings.copyId, settings: 'x', users: 2_000_000_000, running: true, asleep: false, startedAt: undefined,
    };
    vi.spyOn(docker, 'list').mockResolvedValue([]);
    vi.spyOn(docker, 'find').mockResolvedValue({ container: undefined, volume: undefined });
    vi.spyOn(docker, 'requireImage').mockResolvedValue('nexus-target:dev');
    vi.spyOn(docker, 'claimUsers').mockResolvedValue(2_000_000_000);
    vi.spyOn(docker, 'releaseUsers').mockResolvedValue();
    vi.spyOn(docker, 'createVolume').mockResolvedValue();
    vi.spyOn(docker, 'createContainer').mockResolvedValue(container);
    vi.spyOn(docker, 'start').mockImplementation(() => standIn(settings, answer));
    vi.spyOn(docker, 'isRunning').mockResolvedValue(true);
    const kill = vi.spyOn(docker, 'kill').mockResolvedValue();
    const started = performance.now();
    const result = await new CopyManager({ token: TOKEN, socketsDir, docker, healthTimeoutMs: 500 }).ensure(settings);
    expect(result.state).toBe('failed');
    expect(performance.now() - started).toBeLessThan(1_500);
    expect(kill).toHaveBeenCalledOnce();
  },
);

it('accepts only lower-case copy IDs, so that one ID cannot name two copies', async () => {
  const docker = new CopyDocker();
  const find = vi.spyOn(docker, 'find');
  const manager = new CopyManager({ token: TOKEN, socketsDir, docker });
  const copyId = 'ABCDEF00-0000-4000-8000-000000000001';
  const settings = makeSettings({ copyId });
  for (const action of [
    () => manager.ensure(settings),
    () => manager.reset(settings),
    () => manager.sleep(copyId),
    () => manager.remove(copyId),
  ]) {
    await expect(action()).rejects.toThrow();
  }
  expect(find).not.toHaveBeenCalled();
});
