import { createPublicKey, randomUUID, type KeyObject } from 'node:crypto';
import { statSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import {
  createServer, type IncomingMessage, type OutgoingHttpHeaders, type Server, type ServerResponse,
} from 'node:http';
import { BlockList, isIP } from 'node:net';
import { isAbsolute, join, relative } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Access } from './access.ts';
import { Activity, areaOf } from './activity.ts';
import { readBody } from './body.ts';
import { createControl, listenPrivately } from './control.ts';
import { forward } from './forward.ts';
import { checkAddress, COOKIE_NAME, DEV_COOKIE_NAME } from './headers.ts';
import { DEFAULT_LIMITS, RateLimit, Slots, TeamActivity, type Limits } from './limits.ts';
import { reasonFor, Refused, writePage } from './pages.ts';
import { PassChecker, readGateCookie, Sessions, type CheckedPass, type Session } from './sessions.ts';

const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
const MAX_HEADER = 16 * 1024;
const MAX_FORM = 4 * 1024;
const MAX_CONNECTIONS = 4_096;
/** How long to go on reading a refused request, because closing at once could destroy the page on its way. */
const LINGER_MS = 1_000;

/** Everything a log line may hold. Status 499 means that the browser left before an answer. */
export interface LogEntry {
  time: string;
  copyId: string | null;
  method: string;
  status: number;
  durationMs: number;
  /** Only after an unexpected error: its code or class name. */
  reason?: string;
}

export interface GatewayOptions {
  /** Shared with the private listener, which opens and closes events and ends sessions. */
  access: Access;
  activity: Activity;
  sessions: Sessions;
  publicKey: KeyObject | CryptoKey;
  /** Where the nexus-sockets volume is mounted here. */
  socketsDir: string;
  /** Where the gateway's own pages lead back to. Only its origin may send entry passes. */
  platformUrl: string;
  /** Uses a cookie that works without HTTPS. */
  insecureDev: boolean;
  /** The HTTPS proxy in front. Only it may say for whom it asks. */
  proxies?: BlockList;
  log: (entry: LogEntry) => void;
  limits?: Limits;
}

/** What is found out about a request on its way, for the log and the activity. */
interface Notes {
  copyId: string | null;
  reason?: string;
  /** Set when the request has reached the copy. */
  forwardedFor?: Session;
}

export function createGateway(options: GatewayOptions): Server {
  const { access, activity, sessions, publicKey, socketsDir, insecureDev, proxies, log, limits = DEFAULT_LIMITS } = options;
  const platformUrl = new URL(options.platformUrl);
  const cookieName = insecureDev ? DEV_COOKIE_NAME : COOKIE_NAME;
  const cookieAttributes = `Path=/; HttpOnly; ${insecureDev ? '' : 'Secure; '}SameSite=Strict`;
  const passes = new PassChecker(publicKey);
  const failedEntries = new RateLimit(limits.failedEntry);
  const teamRate = new RateLimit(limits.team);
  const playerRate = new RateLimit(limits.player);
  const teamActivity = new TeamActivity();
  const copySlots = new Slots(limits.copyAtOnce);
  const playerSlots = new Slots(limits.playerAtOnce);

  async function answer(request: IncomingMessage, response: ServerResponse, notes: Notes) {
    const { method, url } = request as { method: string; url: string };
    checkForm(request);
    if (url === '/__gate/ready') return ready(method, response, notes);
    if (url === '/__gate/enter') return enter(request, response, notes);
    checkAddress(url);
    // A service worker would stay in the browser and could act on another team's pages later.
    if (request.headers['service-worker'] !== undefined) throw new Refused(403);
    const session = sessions.find(readGateCookie(request.headers.cookie, cookieName) ?? '');
    if (!session) throw new Refused(401);
    notes.copyId = session.copyId;
    if (!access.allows(session)) throw eventClosed();
    await withinLimits(session, () => {
      const reached = () => void (notes.forwardedFor = session);
      return forward(request, response, join(socketsDir, session.copyId), session.ended, limits, reached);
    });
  }

  async function ready(method: string, response: ServerResponse, notes: Notes) {
    if (method !== 'GET' && method !== 'HEAD') throw new Refused(405);
    try {
      if (!(await stat(socketsDir)).isDirectory()) notes.reason = 'NOT_A_FOLDER';
    } catch (error) {
      notes.reason = reasonFor(error);
    }
    response.writeHead(notes.reason === undefined ? 200 : 503, { 'Content-Length': 0, 'Cache-Control': 'no-store' }).end();
  }

  async function enter(request: IncomingMessage, response: ServerResponse, notes: Notes) {
    const { state, pass } = await checkEntry(request);
    // Nothing waits from here on, so the event cannot close before the session exists.
    if (!access.allows(pass)) throw eventClosed();
    const current = readGateCookie(request.headers.cookie, cookieName) ?? '';
    const headers: OutgoingHttpHeaders = { Location: '/', 'Content-Length': 0, 'Cache-Control': 'no-store' };
    if (state === 'fresh' && !access.isStale(pass)) {
      sessions.remove(current);
      headers['Set-Cookie'] = `${cookieName}=${sessions.create(pass)}; ${cookieAttributes}`;
    } else {
      // Somebody went back to the entry form and sent it again, or the pass is too old. Without the cookie, nobody
      // knows which copy the browser would open, so then the player must enter again.
      const session = sessions.find(current);
      if (session?.copyId !== pass.copyId || session.userId !== pass.userId) throw new Refused(401);
    }
    notes.copyId = pass.copyId;
    response.writeHead(303, headers).end();
  }

  /** Counts whatever is not a genuine pass as a failed attempt. */
  async function checkEntry(request: IncomingMessage): Promise<CheckedPass> {
    try {
      if (request.method !== 'POST') throw new Refused(405);
      const { origin } = request.headers;
      if (origin !== undefined && origin !== platformUrl.origin) throw new Refused(403);
      const checked = await passes.check(await readPass(request));
      if (!checked) throw new Refused(401);
      return checked;
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      const retryAfter = failedEntries.take(visitorAddress(request, proxies));
      throw retryAfter ? new Refused(429, { retryAfter }) : error;
    }
  }

  async function withinLimits({ copyId, teamId, userId }: Session, task: () => Promise<void>) {
    // Noted also when refused: a player who used everything must not keep a teammate unseen.
    const teammateActive = teamActivity.note(teamId, userId);
    // The player first, so that a refused request takes nothing from the team.
    const retryAfter = (teammateActive && playerRate.take(userId)) || teamRate.take(teamId);
    if (retryAfter) throw new Refused(429, { retryAfter });
    if (!teammateActive) playerRate.record(userId);
    if (!playerSlots.take(userId)) throw new Refused(429, { retryAfter: 1 });
    try {
      if (!copySlots.take(copyId)) throw new Refused(429, { retryAfter: 1 });
      try {
        await task();
      } finally {
        copySlots.release(copyId);
      }
    } finally {
      playerSlots.release(userId);
    }
  }

  async function refuse(request: IncomingMessage, response: ServerResponse, refused: Refused) {
    if (response.headersSent || response.destroyed) return void response.destroy();
    // After entering from the platform's site, the browser holds back the new SameSite=Strict cookie. It sends it when
    // this page leads to the start page. Never after a failed entry: the browser may hold a session for another copy.
    const { 'sec-fetch-site': site, 'sec-fetch-mode': mode } = request.headers;
    const redirected = request.method === 'GET' && request.url === '/' && site === 'cross-site' && mode === 'navigate';
    writePage(response, refused, { platformUrl: options.platformUrl, goHome: redirected && refused.status === 401 });
    if (!request.complete) {
      request.resume();
      await Promise.race([new Promise((done) => request.once('close', done).once('end', done)), sleep(LINGER_MS)]);
    }
    response.end();
  }

  const server = createServer(
    {
      maxHeaderSize: MAX_HEADER,
      insecureHTTPParser: false,
      headersTimeout: limits.requestHeadersMs,
      requestTimeout: limits.requestMs,
      connectionsCheckingInterval: Math.min(1_000, limits.requestHeadersMs),
    },
    async (request, response) => {
      const started = performance.now();
      const notes: Notes = { copyId: null };
      const closed = new Promise((resolve) => response.once('close', resolve));
      // An error of a connection that is already lost must not end the process. 'close' always follows.
      request.on('error', () => {});
      response.on('error', () => {});
      try {
        await answer(request, response, notes);
      } catch (error) {
        const refused = error instanceof Refused ? error : new Refused(500, { reason: reasonFor(error) });
        if (refused.reason !== undefined) notes.reason = refused.reason;
        await refuse(request, response, refused);
      }
      await closed;
      const status = response.headersSent ? response.statusCode : 499;
      const durationMs = Math.round(performance.now() - started);
      const time = new Date().toISOString();
      const { copyId, reason, forwardedFor } = notes;
      const method = request.method!;
      if (forwardedFor) {
        const { userId } = forwardedFor;
        activity.add({ at: time, copyId: forwardedFor.copyId, userId, method, area: areaOf(request.url!), status });
      }
      const entry = { time, copyId, method, status, durationMs };
      log(reason === undefined ? entry : { ...entry, reason });
    },
  );
  server.maxConnections = MAX_CONNECTIONS;
  return server;
}

function eventClosed(): Refused {
  return new Refused(403, { page: 'closed' });
}

/** Who sent the request. Behind the proxy, that is the last entry of the header: anything before it may be invented. */
function visitorAddress({ socket, headers }: IncomingMessage, proxies?: BlockList): string {
  const sender = socket.remoteAddress ?? '';
  const family = isIP(sender);
  if (!proxies || family === 0 || !proxies.check(sender, family === 6 ? 'ipv6' : 'ipv4')) return sender;
  const last = String(headers['x-forwarded-for'] ?? '').split(',').at(-1)!.trim();
  return isIP(last) === 0 ? sender : last;
}

/** Node's parser already refuses a request with both a Content-Length and a Transfer-Encoding. */
function checkForm({ method, headers }: IncomingMessage): void {
  if (!METHODS.has(method!)) throw new Refused(405);
  const encoding = headers['transfer-encoding']?.toLowerCase();
  if (headers.upgrade !== undefined || (encoding !== undefined && encoding !== 'chunked')) throw new Refused(400);
}

async function readPass(request: IncomingMessage): Promise<string> {
  const type = request.headers['content-type']?.split(';', 1)[0]!.trim().toLowerCase();
  if (type !== 'application/x-www-form-urlencoded') throw new Refused(400);
  const [pass, ...more] = new URLSearchParams(await readBody(request, MAX_FORM)).getAll('pass');
  if (!pass || more.length > 0) throw new Refused(400);
  return pass;
}

export function readConfig(env: NodeJS.ProcessEnv) {
  const insecureDev = env.GATE_INSECURE_DEV === '1';
  if (!insecureDev && (env.GATE_INSECURE_DEV ?? '') !== '') throw new Error('GATE_INSECURE_DEV must be 1 or empty');
  if (insecureDev && env.NODE_ENV === 'production') throw new Error('GATE_INSECURE_DEV is not allowed in production');
  const port = Number(env.GATE_PORT ?? 7002);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('GATE_PORT must be a port number');
  const host = env.GATE_HOST ?? '127.0.0.1';
  if (host === '') throw new Error('GATE_HOST must not be empty'); // Node would listen everywhere
  const socketsDir = env.SOCKETS_DIR ?? '';
  if (!isAbsolute(socketsDir) || !statSync(socketsDir, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error('SOCKETS_DIR must be the full path of a folder');
  }
  const platformUrl = env.PLATFORM_URL ?? '';
  const { protocol, username, password } = URL.parse(platformUrl) ?? {};
  if (username || password || (protocol !== 'https:' && !(insecureDev && protocol === 'http:'))) {
    throw new Error('PLATFORM_URL must be an https address without a password');
  }
  const controlSocket = env.GATE_CONTROL_SOCKET || undefined;
  if (controlSocket !== undefined && !isAbsolute(controlSocket)) {
    throw new Error('GATE_CONTROL_SOCKET must be the full path of a socket file');
  }
  // The folders in there belong to the copies.
  if (controlSocket !== undefined && relative(socketsDir, controlSocket).split('/', 1)[0] !== '..') {
    throw new Error('GATE_CONTROL_SOCKET must not be inside SOCKETS_DIR');
  }
  return {
    publicKey: readPublicKey(env.GATE_PUBLIC_KEY ?? ''),
    socketsDir,
    platformUrl,
    host,
    port,
    insecureDev,
    proxies: readProxies(env.GATE_PROXY_ADDRESSES ?? ''),
    controlSocket,
  };
}

/** Reads addresses and ranges, such as `10.0.0.2, 10.1.0.0/16`. */
function readProxies(text: string): BlockList {
  const proxies = new BlockList();
  if (text === '') return proxies;
  for (const entry of text.split(',')) {
    const [address, bits, ...more] = entry.trim().split('/') as [string, ...string[]];
    const family = isIP(address);
    const longest = family === 6 ? 128 : 32;
    const prefix = bits === undefined ? longest : /^\d{1,3}$/.test(bits) ? Number(bits) : Infinity;
    if (family === 0 || prefix > longest || more.length > 0) {
      throw new Error('GATE_PROXY_ADDRESSES must be addresses or ranges with commas between them');
    }
    proxies.addSubnet(address, prefix, family === 6 ? 'ipv6' : 'ipv4');
  }
  return proxies;
}

/** The error never repeats the value, which might be a private key by mistake. */
function readPublicKey(text: string): KeyObject {
  try {
    const key = createPublicKey({ key: Buffer.from(text, 'base64'), format: 'der', type: 'spki' });
    const same = key.export({ format: 'der', type: 'spki' }).toString('base64') === text;
    if (key.asymmetricKeyType === 'ed25519' && same) return key;
  } catch {
    // Refused below.
  }
  throw new Error('GATE_PUBLIC_KEY must be an Ed25519 public key (SPKI, DER, base64 on one line)');
}

if (import.meta.main) {
  const { host, port, controlSocket, ...options } = readConfig(process.env);
  const parts = { access: new Access(new Date()), activity: new Activity(), sessions: new Sessions() };
  const server = createGateway({ ...options, ...parts, log: (entry) => console.log(JSON.stringify(entry)) });
  server.listen(port, host, () => {
    // Only now, because it replaces the socket file. A second gateway fails at the port, before it could take the file
    // away from the first. Without this listener nobody can open an event, so every event stays closed.
    if (controlSocket !== undefined) listenPrivately(createControl({ ...parts, boot: randomUUID() }), controlSocket);
  });
  // Lets running requests finish. Sessions are in memory only, so players enter again afterwards.
  process.on('SIGTERM', () => server.close(() => process.exit(0)));
}
