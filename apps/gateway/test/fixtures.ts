import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import {
  createServer as createHttpServer, request as httpRequest, type IncomingMessage, type RequestListener,
} from 'node:http';
import { connect, createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { generateKeyPair } from 'jose';
import { createEntryPass } from '@nexus/core';
import { Access } from '../src/access.ts';
import { Activity } from '../src/activity.ts';
import { createControl, listenPrivately } from '../src/control.ts';
import { createGateway, type GatewayOptions, type LogEntry } from '../src/server.ts';
import { Sessions } from '../src/sessions.ts';

export const PLATFORM = 'https://platform.example';
export const COOKIE = '__Host-gate';
/** The event of every player, unless a test says otherwise. startGateway opens it. */
export const EVENT = randomUUID();
export const BOOT = 'boot-1';
export const OK = 'HTTP/1.1 200 OK\r\n';
export const { privateKey, publicKey } = await generateKeyPair('EdDSA', { crv: 'Ed25519' });

export interface Player {
  eventId: string;
  teamId: string;
  userId: string;
  copyId: string;
}
export const makePlayer = (changes: Partial<Player> = {}): Player => ({
  eventId: EVENT,
  teamId: randomUUID(),
  userId: randomUUID(),
  copyId: randomUUID(),
  ...changes,
});

/** What a copy received. */
export interface Received {
  method: string;
  url: string;
  headers: IncomingMessage['headers'];
  rawHeaders: string[];
  body: string;
}

/** One event is open, for a gateway that started long before the passes of a test. */
function openEvent(): Access {
  const access = new Access(new Date(Date.now() - 3_600_000));
  access.set(EVENT, { open: true, alwaysTeams: [] });
  return access;
}

/** A gateway with stand-ins for the copies. Call close() after each test. */
export async function startGateway(options: Partial<Omit<GatewayOptions, 'access' | 'activity' | 'sessions'>> = {}) {
  const socketsDir = await mkdtemp(join(tmpdir(), 'nexus-'));
  const controlDir = await mkdtemp(join(tmpdir(), 'nexus-'));
  const servers: Server[] = [];
  const open = new Set<Socket>();
  const log: LogEntry[] = [];

  async function listen(server: Server, copyId: string) {
    await mkdir(join(socketsDir, copyId), { recursive: true });
    server.on('connection', (socket) => {
      open.add(socket);
      socket.on('error', () => {});
      socket.on('close', () => open.delete(socket));
    });
    servers.push(server);
    server.listen(join(socketsDir, copyId, 'web.sock'));
    await once(server, 'listening');
  }

  const parts = { access: openEvent(), activity: new Activity(), sessions: new Sessions() };
  const control = createControl({ ...parts, boot: BOOT });
  const controlPath = join(controlDir, 'control.sock');
  listenPrivately(control, controlPath);
  await once(control, 'listening');

  const gateway = createGateway({
    ...parts,
    publicKey,
    socketsDir,
    platformUrl: PLATFORM,
    insecureDev: false,
    log: (entry) => log.push(entry),
    ...options,
  });
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  const { port } = gateway.address() as AddressInfo;
  const address = `http://127.0.0.1:${port}`;

  const get = (path: string, cookie = '', init: RequestInit = {}) =>
    fetch(address + path, { redirect: 'manual', ...init, headers: { cookie, ...init.headers } });

  const post = (body: string, headers: Record<string, string> = {}) =>
    fetch(`${address}/__gate/enter`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
      body,
    });

  return {
    address,
    socketsDir,
    log,
    access: parts.access,
    activity: parts.activity,
    /** Connections that copies hold open. */
    open,
    get,
    post,
    submit: (pass: string, headers?: Record<string, string>) => post(new URLSearchParams({ pass }).toString(), headers),

    /** Returns the cookie of a new session. */
    async enter(player: Player, headers?: Record<string, string>): Promise<string> {
      const response = await this.submit(await createEntryPass(privateKey, player), headers);
      if (response.status !== 303) throw new Error(`entry refused with ${response.status}`);
      return response.headers.getSetCookie()[0]!.split(';')[0]!;
    },

    /** Sends a call to the private listener. Text goes as it is, everything else as JSON. */
    async control(method: string, path: string, body?: unknown): Promise<{ status: number; body: unknown }> {
      const call = httpRequest({ socketPath: controlPath, method, path, agent: false });
      call.end(typeof body === 'string' || body === undefined ? body : JSON.stringify(body));
      const [answer] = (await once(call, 'response')) as [IncomingMessage];
      const content = await text(answer);
      return { status: answer.statusCode!, body: content && JSON.parse(content) };
    },

    /** A copy that answers with its ID, and the requests it received. */
    async copy({ copyId }: Player, answer?: RequestListener): Promise<Received[]> {
      const received: Received[] = [];
      const server = createHttpServer(async (request, response) => {
        const { method, url, headers, rawHeaders } = request;
        let body = '';
        try {
          for await (const chunk of request) body += chunk;
        } catch {
          return; // cut off by the gateway
        }
        received.push({ method: method!, url: url!, headers, rawHeaders, body });
        if (answer) answer(request, response);
        else response.end(copyId);
      });
      await listen(server, copyId);
      return received;
    },

    /** A hacked copy, which answers with whatever it likes. */
    hostile: ({ copyId }: Player, answer: (socket: Socket) => void) =>
      listen(createServer((socket) => socket.once('data', () => answer(socket))), copyId),

    /** Sends exact bytes and returns everything that comes back. */
    async raw(text: string, waitMs = 2_000): Promise<string> {
      const socket = connect(port, '127.0.0.1');
      let answer = '';
      socket.on('data', (chunk) => (answer += chunk.toString('latin1')));
      socket.on('error', () => {});
      const timer = setTimeout(() => socket.destroy(), waitMs);
      socket.write(text, 'latin1');
      await once(socket, 'close');
      clearTimeout(timer);
      return answer;
    },

    async close() {
      for (const socket of open) socket.destroy();
      for (const server of [gateway, control, ...servers]) server.close();
      gateway.closeAllConnections();
      for (const folder of [socketsDir, controlDir]) await rm(folder, { recursive: true });
    },
  };
}
export type TestGateway = Awaited<ReturnType<typeof startGateway>>;
