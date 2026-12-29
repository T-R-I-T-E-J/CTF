import { createPublicKey, type KeyObject } from 'node:crypto';
import { statSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import {
  createServer, type IncomingMessage, type OutgoingHttpHeaders, type Server, type ServerResponse,
} from 'node:http';
import { isAbsolute, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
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
  publicKey: KeyObject | CryptoKey;
  /** Where the nexus-sockets volume is mounted here. */
  socketsDir: string;
  /** Where the gateway's own pages lead back to. Only its origin may send entry passes. */
  platformUrl: string;
  /** Uses a cookie that works without HTTPS. */
  insecureDev: boolean;
  log: (entry: LogEntry) => void;
  limits?: Limits;
}

export function createGateway(options: GatewayOptions): Server {
  const { publicKey, socketsDir, insecureDev, log, limits = DEFAULT_LIMITS } = options;
  const platformUrl = new URL(options.platformUrl);
  const cookieName = insecureDev ? DEV_COOKIE_NAME : COOKIE_NAME;
  const cookieAttributes = `Path=/; HttpOnly; ${insecureDev ? '' : 'Secure; '}SameSite=Strict`;
  const passes = new PassChecker(publicKey);
  const sessions = new Sessions();
  const failedEntries = new RateLimit(limits.failedEntry);
  const teamRate = new RateLimit(limits.team);
  const playerRate = new RateLimit(limits.player);
  const activity = new TeamActivity();
  const copySlots = new Slots(limits.copyAtOnce);
  const playerSlots = new Slots(limits.playerAtOnce);

  /** `use` reports which copy the request belongs to, for the log. */
  async function answer(request: IncomingMessage, response: ServerResponse, use: (copyId: string) => void) {
    const { method, url } = request as { method: string; url: string };
    checkForm(request);
    if (url === '/__gate/ready') return ready(method, response);
    if (url === '/__gate/enter') return enter(request, response, use);
    checkAddress(url);
    // A service worker would stay in the browser and could act on another team's pages later.
    if (request.headers['service-worker'] !== undefined) throw new Refused(403);
    const session = sessions.find(readGateCookie(request.headers.cookie, cookieName) ?? '');
    if (!session) throw new Refused(401);
    use(session.copyId);
    await withinLimits(session, () =>
      forward(request, response, join(socketsDir, session.copyId), session.ended, limits));
  }

  async function ready(method: string, response: ServerResponse) {
    if (method !== 'GET' && method !== 'HEAD') throw new Refused(405);
    const usable = await stat(socketsDir).then((folder) => folder.isDirectory(), () => false);
    response.writeHead(usable ? 200 : 503, { 'Content-Length': 0, 'Cache-Control': 'no-store' }).end();
  }

  async function enter(request: IncomingMessage, response: ServerResponse, use: (copyId: string) => void) {
    const { state, pass } = await checkEntry(request);
    const current = readGateCookie(request.headers.cookie, cookieName) ?? '';
    const headers: OutgoingHttpHeaders = { Location: '/', 'Content-Length': 0, 'Cache-Control': 'no-store' };
    if (state === 'fresh') {
      sessions.remove(current);
      headers['Set-Cookie'] = `${cookieName}=${sessions.create(pass)}; ${cookieAttributes}`;
    } else {
      // Somebody went back to the entry form and sent it again. Without the cookie, nobody knows which copy the
      // browser would open, so then the player must enter again.
      const session = sessions.find(current);
      if (session?.copyId !== pass.copyId || session.userId !== pass.userId) throw new Refused(401);
    }
    use(pass.copyId);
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
      const retryAfter = failedEntries.take(request.socket.remoteAddress ?? '');
      throw retryAfter ? new Refused(429, { retryAfter }) : error;
    }
  }

  async function withinLimits({ copyId, teamId, userId }: Session, task: () => Promise<void>) {
    // Noted also when refused: a player who used everything must not keep a teammate unseen.
    const teammateActive = activity.note(teamId, userId);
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
      let copyId: string | null = null;
      let reason: string | undefined;
      const closed = new Promise((resolve) => response.once('close', resolve));
      // An error of a connection that is already lost must not end the process. 'close' always follows.
      request.on('error', () => {});
      response.on('error', () => {});
      try {
        await answer(request, response, (id) => (copyId = id));
      } catch (error) {
        const refused = error instanceof Refused ? error : new Refused(500, { reason: reasonFor(error) });
        reason = refused.reason;
        await refuse(request, response, refused);
      }
      await closed;
      const status = response.headersSent ? response.statusCode : 499;
      const durationMs = Math.round(performance.now() - started);
      const entry = { time: new Date().toISOString(), copyId, method: request.method!, status, durationMs };
      log(reason === undefined ? entry : { ...entry, reason });
    },
  );
  server.maxConnections = MAX_CONNECTIONS;
  return server;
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
  const [pass, ...more] = new URLSearchParams(await readBody(request)).getAll('pass');
  if (!pass || more.length > 0) throw new Refused(400);
  return pass;
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_FORM) chunks.push(chunk);
      else reject(new Refused(413));
    });
    request.on('end', () => resolve(Buffer.concat(chunks).toString()));
    request.on('close', () => reject(new Refused(400)));
  });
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
  return { publicKey: readPublicKey(env.GATE_PUBLIC_KEY ?? ''), socketsDir, platformUrl, host, port, insecureDev };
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
  const { host, port, ...options } = readConfig(process.env);
  const server = createGateway({ ...options, log: (entry) => console.log(JSON.stringify(entry)) });
  server.listen(port, host);
  // Lets running requests finish. Sessions are in memory only, so players enter again afterwards.
  process.on('SIGTERM', () => server.close(() => process.exit(0)));
}
