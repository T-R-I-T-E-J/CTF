import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Socket } from 'node:net';
import { createServer as createHttpServer, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CopyDocker } from '../src/docker.ts';

const container = {
  id: 'abc', copyId: 'copy', settings: 'hash', users: 2_000_000_000, running: false, asleep: false, startedAt: undefined,
};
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

describe('memory', () => {
  async function memoryFrom(answer: (response: ServerResponse) => void) {
    const urls: string[] = [];
    const server = createHttpServer((request, response) => {
      urls.push(request.url!);
      answer(response);
    });
    const socketPath = join(folder, 'docker.sock');
    server.listen(socketPath);
    await once(server, 'listening');
    try {
      return { memory: await new CopyDocker(socketPath).memory(container), urls };
    } finally {
      server.closeAllConnections();
      server.close();
    }
  }
  const json = (body: unknown, status = 200) => (response: ServerResponse) =>
    response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));

  it('leaves out the file cache, but not files in memory-only folders', async () => {
    const { memory, urls } = await memoryFrom(json({ memory_stats: { usage: 1_000, stats: { file: 700, shmem: 100 } } }));
    expect(memory).toBe(400);
    expect(urls).toEqual([expect.stringMatching(/^\/containers\/abc\/stats\?/)]);
    expect(urls[0]).toContain('one-shot=true'); // otherwise Docker waits for a second sample
  });

  it.each<[string, (response: ServerResponse) => void]>([
    ['the container has stopped', json({ memory_stats: {} })],
    ['the container is gone', json({ message: 'secret' }, 404)],
    ['Docker fails', json({ message: 'secret' }, 500)],
    ['the answer is not JSON', (response) => response.end('secret')],
    ['Docker hangs', () => {}],
    ['Docker hangs halfway', (response) => response.write('{')],
  ])('is unknown when %s', async (_name, answer) => {
    const started = performance.now();
    expect((await memoryFrom(answer)).memory).toBeNull();
    expect(performance.now() - started).toBeLessThan(1_500);
  });
});

describe('requests to Docker', () => {
  const COPY = '00000000-0000-4000-8000-000000000001';
  const OTHER = '00000000-0000-4000-8000-000000000002';
  const own = (copyId: string) => ({ app: 'nexus-ctf', 'nexus.copy': copyId });
  type Answers = Record<string, unknown>;

  /** Answers each "METHOD /path" with the given JSON, or 500 with a secret text. Returns the bodies it received. */
  async function withDocker(answers: Answers, work: (socketPath: string) => Promise<void>) {
    const received: Record<string, unknown> = {};
    const server = createHttpServer(async (request, response) => {
      const path = `${request.method} ${request.url!.split('?')[0]}`;
      const body = await text(request);
      received[path] = body ? JSON.parse(body) : request.url;
      response.writeHead(path in answers ? 200 : 500, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(answers[path] ?? { message: 'secret' }));
    });
    const socketPath = join(folder, 'docker.sock');
    server.listen(socketPath);
    await once(server, 'listening');
    try {
      await work(socketPath);
      return received;
    } finally {
      server.closeAllConnections();
      server.close();
    }
  }

  const settingsLabels = { ...own(COPY), 'nexus.settings': 'hash', 'nexus.users': '2000000000' };
  const forVolume = {
    'POST /volumes/create': {},
    [`GET /volumes/nexus-data-${COPY}`]: { Name: `nexus-data-${COPY}`, Labels: settingsLabels },
    [`GET /containers/nexus-copy-${COPY}/json`]: {
      Id: 'abc', Config: { Labels: settingsLabels }, State: { Running: false, Status: 'created', ExitCode: 0, StartedAt: '' },
    },
  };

  it('pass on the size of the data volume and the disk speed only when they are set', async () => {
    const make = (...options: ConstructorParameters<typeof CopyDocker> extends [unknown?, ...infer Rest] ? Rest : never) =>
      withDocker({ ...forVolume, 'POST /containers/create': { Id: 'abc' } }, async (socketPath) => {
        const docker = new CopyDocker(socketPath, ...options);
        await docker.createVolume(COPY, 'hash', 2_000_000_000);
        await docker.createContainer(COPY, 'nexus-target:dev', 'hash', 2_000_000_000);
      });
    const plain = await make();
    expect(plain['POST /volumes/create']).not.toHaveProperty('DriverOpts');
    const { HostConfig } = plain['POST /containers/create'] as { HostConfig: object };
    expect(Object.keys(HostConfig).filter((name) => name.startsWith('Blkio'))).toEqual([]);
    const limited = await make({ volumeSize: '256m', disk: { device: '/dev/sda', bytesPerSecond: 1_000_000 } });
    expect(limited['POST /volumes/create']).toMatchObject({ DriverOpts: { size: '256m' } });
    const speed = [{ Path: '/dev/sda', Rate: 1_000_000 }];
    expect(limited['POST /containers/create']).toMatchObject({
      HostConfig: { BlkioDeviceReadBps: speed, BlkioDeviceWriteBps: speed },
    });
  });

  it('that fail give the status, and no text', async () => {
    await withDocker({}, async (socketPath) => {
      const error = await new CopyDocker(socketPath).createVolume(COPY, 'hash', 2_000_000_000).catch((error) => error);
      expect(error).toMatchObject({ code: 'docker_error', message: 'docker_error', dockerStatus: 500 });
      expect(JSON.stringify(error)).not.toContain('secret');
    });
  });

  it('that get no answer give no status', async () => {
    const error = await new CopyDocker(join(folder, 'none.sock')).survey().catch((error) => error);
    expect(error).toMatchObject({ code: 'docker_error', dockerStatus: undefined });
  });

  const volumes = [
    { Name: `nexus-data-${COPY}`, Labels: own(COPY), UsageData: { Size: 5, RefCount: 1 } },
    { Name: `nexus-data-${OTHER}`, Labels: own(OTHER), UsageData: { Size: -1, RefCount: 1 } }, // not known
    { Name: 'nexus-users-2000000000', Labels: { ...own(COPY), 'nexus.users': '2000000000' }, UsageData: { Size: 7, RefCount: 0 } },
    { Name: `nexus-data-${OTHER}x`, Labels: own(OTHER), UsageData: { Size: 9, RefCount: 0 } },
    { Name: 'somebody', Labels: null, UsageData: { Size: 9, RefCount: 0 } },
  ];

  it.each<[string, Answers]>([
    ['before 29', { Volumes: volumes }],
    ['from 29', { VolumeUsage: { Items: volumes } }],
  ])('measure only data volumes of copies, with Docker %s', async (_name, usage) => {
    const received = await withDocker({ 'GET /system/df': usage }, async (socketPath) =>
      expect(await new CopyDocker(socketPath).dataSizes()).toEqual(new Map([[COPY, 5]])));
    expect(received['GET /system/df']).toContain('type=volume'); // images and containers take long
  });

  it('do not take an unknown form of the sizes for "no copies"', async () => {
    await withDocker({ 'GET /system/df': { Other: [] } }, async (socketPath) =>
      expect(new CopyDocker(socketPath).dataSizes()).rejects.toMatchObject({ code: 'docker_error' }));
  });

  it.each<[string, Answers]>([
    ['before 29', { Volumes: null }],
    ['from 29', { VolumeUsage: {} }], // Docker leaves out what is empty or 0
    ['from 29, with zeros', { VolumeUsage: { Items: null, TotalCount: 0, TotalSize: 0 } }],
  ])('measure nothing when there are no volumes, with Docker %s', async (_name, usage) => {
    await withDocker({ 'GET /system/df': usage }, async (socketPath) =>
      expect(await new CopyDocker(socketPath).dataSizes()).toEqual(new Map()));
  });

  it.each([{ TotalCount: 2 }, { TotalSize: 5 }, { Items: null, TotalCount: 2 }, { Items: [], TotalCount: 2 }])(
    'do not take sums without volumes for "no copies": %j', async (VolumeUsage) => {
      await withDocker({ 'GET /system/df': { VolumeUsage } }, async (socketPath) =>
        expect(new CopyDocker(socketPath).dataSizes()).rejects.toMatchObject({ code: 'docker_error' }));
    });

  it('name every copy with data, also those that Docker does not measure', async () => {
    const answers = { 'GET /volumes': { Volumes: volumes.filter(({ Labels }) => Labels) } };
    const received = await withDocker(answers, async (socketPath) =>
      expect(await new CopyDocker(socketPath).withData()).toEqual([COPY, OTHER]));
    expect(decodeURIComponent(received['GET /volumes'] as string)).toContain('app=nexus-ctf');
    await withDocker({ 'GET /volumes': { Volumes: null } }, async (socketPath) =>
      expect(await new CopyDocker(socketPath).withData()).toEqual([]));
  });

  it('find data and user numbers without a container', async () => {
    const answers = {
      'GET /volumes': { Volumes: volumes.filter(({ Labels }) => Labels) }, // Docker itself applies the filter
      'GET /containers/json': [{ Id: 'x', Names: [`/nexus-copy-${OTHER}`], Labels: own(OTHER), State: 'running' }],
    };
    const received = await withDocker(answers, async (socketPath) =>
      expect(await new CopyDocker(socketPath).survey()).toEqual({
        running: 1,
        loose: [{ copyId: COPY, name: `nexus-data-${COPY}` }, { copyId: COPY, name: 'nexus-users-2000000000' }],
      }));
    for (const path of Object.keys(answers)) expect(decodeURIComponent(received[path] as string)).toContain('app=nexus-ctf');
  });

  describe('for an image by ID', () => {
    const ID = `sha256:${'a'.repeat(64)}`;
    const image = (Labels: object | null, Id = ID) => ({ [`GET /images/${ID}/json`]: { Id, Config: { Labels } } });

    it('return the ID that was checked', async () => {
      const checked = `sha256:${'b'.repeat(64)}`;
      await withDocker(image({ app: 'nexus-ctf', 'nexus.role': 'target' }, checked), async (socketPath) =>
        expect(await new CopyDocker(socketPath).requireImage(ID)).toBe(checked));
    });

    it.each([[null], [{}], [{ app: 'nexus-ctf' }], [{ 'nexus.role': 'target' }], [{ app: 'nexus-ctf', 'nexus.role': 'gateway' }]])(
      'refuse the labels %j', async (labels) => {
        await withDocker(image(labels), async (socketPath) =>
          expect(new CopyDocker(socketPath).requireImage(ID)).rejects.toMatchObject({ code: 'image_not_allowed' }));
      });

    it.each([ID.slice(0, -1), `${ID}0`, ID.toUpperCase(), ID.slice(7), ` ${ID}`])('refuse %j', (text) =>
      expect(new CopyDocker(join(folder, 'none.sock')).requireImage(text)).rejects.toMatchObject({ code: 'image_not_allowed' }));
  });
});
