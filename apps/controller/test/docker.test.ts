import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Socket } from 'node:net';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { CopyDocker } from '../src/docker.ts';

const container = { id: 'abc', copyId: 'copy', settings: 'hash', users: 2_000_000_000, running: false, asleep: false };
let folder: string;
beforeEach(async () => void (folder = await mkdtemp(join(tmpdir(), 'nexus-'))));
afterEach(() => rm(folder, { recursive: true }));

/** Stands in for Docker, because real Docker mixes up a request body and standard input only now and then. */
async function fakeDocker(answerAttach: (socket: Socket) => void) {
  const attach = { request: '', input: '', closed: false };
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    let received = '';
    let answered = false;
    socket.on('data', async (data) => {
      if (answered) return void (attach.input += data);
      received += data;
      if (!received.startsWith('POST /containers/abc/attach')) {
        return void socket.end('HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n');
      }
      if (!received.includes('\r\n\r\n')) return;
      await sleep(50); // time for a body to arrive
      attach.request = received;
      answered = true;
      answerAttach(socket);
    });
    socket.on('end', () => {
      attach.closed = answered;
      socket.end();
    });
  });
  const socketPath = join(folder, 'docker.sock');
  server.listen(socketPath);
  await once(server, 'listening');
  return { attach, socketPath, [Symbol.asyncDispose]: async () => void server.close() };
}

it('sends nothing but the input to the container, then closes it', async () => {
  await using docker = await fakeDocker((socket) =>
    socket.write('HTTP/1.1 101 UPGRADED\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n'),
  );
  await new CopyDocker(docker.socketPath).start(container, 'the settings');
  await sleep(50);
  expect(docker.attach.request.split('\r\n\r\n')[1]).toBe('');
  expect(docker.attach).toMatchObject({ input: 'the settings', closed: true });
});

it('hides the message when Docker refuses to attach', async () => {
  await using docker = await fakeDocker((socket) =>
    socket.end('HTTP/1.1 404 Not Found\r\nContent-Length: 6\r\nConnection: close\r\n\r\nsecret'),
  );
  await expect(new CopyDocker(docker.socketPath).start(container, 'the settings')).rejects.toMatchObject({
    code: 'docker_error',
    message: 'docker_error',
  });
});
