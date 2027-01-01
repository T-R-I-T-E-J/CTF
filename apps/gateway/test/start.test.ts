// The gateway as a real process, because the order of its start is part of what it promises.
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { request, type IncomingMessage } from 'node:http';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { publicKey } from './fixtures.ts';

const SERVER = new URL('../src/server.ts', import.meta.url).pathname;
const spki = Buffer.from(await crypto.subtle.exportKey('spki', publicKey as CryptoKey)).toString('base64');

let folder: string;
let controlPath: string;
let port: number;
const children: ChildProcess[] = [];

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'nexus-'));
  await mkdir(join(folder, 'sockets'));
  controlPath = join(folder, 'gate.sock');
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  ({ port } = server.address() as AddressInfo);
  await new Promise((done) => server.close(done));
});
afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    child.kill('SIGKILL');
    await once(child, 'exit');
  }
  await rm(folder, { recursive: true });
});

function start() {
  const child = spawn(process.execPath, [SERVER], {
    env: {
      GATE_PUBLIC_KEY: spki, GATE_PORT: String(port), GATE_INSECURE_DEV: '1', PLATFORM_URL: 'http://localhost',
      SOCKETS_DIR: join(folder, 'sockets'), GATE_CONTROL_SOCKET: controlPath,
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  children.push(child);
  let errors = '';
  child.stderr.on('data', (chunk) => (errors += chunk));
  return { ended: once(child, 'close').then(([code]) => ({ code, errors })) };
}

async function readBoot(): Promise<string> {
  const call = request({ socketPath: controlPath, path: '/state', agent: false }).end();
  const [answer] = (await once(call, 'response')) as [IncomingMessage];
  let text = '';
  for await (const chunk of answer) text += chunk;
  return JSON.parse(text).boot;
}

it('leaves the control socket of a running gateway alone when its own port is taken', async () => {
  start();
  const boot = await vi.waitFor(readBoot, 10_000);
  const { code, errors } = await start().ended;
  expect(code).not.toBe(0);
  expect(errors).toContain('EADDRINUSE');
  expect(await readBoot()).toBe(boot);
}, 20_000);

it('does not run without its control socket', async () => {
  await writeFile(controlPath, 'kept');
  const { code, errors } = await start().ended;
  expect(code).not.toBe(0);
  expect(errors).toContain('EADDRINUSE');
  expect((await stat(controlPath)).isFile()).toBe(true);
}, 20_000);
