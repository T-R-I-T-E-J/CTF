import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { copySettingsSchema, type CopySettings, type CopyStatus } from '@nexus/contracts';
import { copyIdSchema, CopyManager } from './copies.ts';
import { ControllerError, type ErrorCode } from './docker.ts';

const MAX_BODY = 64 * 1024;
const MIN_TOKEN = 32;
const COPY_ROUTE = /^\/copies\/([^/?]+)(?:\/(reset|sleep))?$/;
const ACTIONS: Record<string, Action> = {
  'PUT ': 'ensure',
  'POST reset': 'reset',
  'POST sleep': 'sleep',
  'DELETE ': 'remove',
};
const STATUS_OF_ERROR: Record<ErrorCode, number> = {
  conflict: 409,
  docker_error: 502,
  image_missing: 422,
  image_not_allowed: 400,
  no_users_left: 503,
  not_found: 404,
};

type Action = 'ensure' | 'reset' | 'sleep' | 'remove';

/** Everything a log line may hold. `state` is a copy state or a short error code. */
export interface LogEntry {
  time: string;
  copyId: string;
  action: Action;
  state: string;
}

export interface ControllerOptions {
  copies: Pick<CopyManager, Action | 'list' | 'ping'>;
  token: string;
  log: (entry: LogEntry) => void;
}

/** A request that is refused with a short code. */
class Refused extends Error {
  readonly status: number;

  constructor(status: number, code: string) {
    super(code);
    this.status = status;
  }
}

export function createController({ copies, token, log }: ControllerOptions): Server {
  const expected = digest(`Bearer ${token}`);

  async function answer(request: IncomingMessage): Promise<unknown> {
    if (!timingSafeEqual(digest(request.headers.authorization ?? ''), expected)) throw new Refused(401, 'unauthorized');
    const { method, url = '' } = request;
    if (method === 'GET' && url === '/copies') return copies.list();
    if (method === 'GET' && url === '/health') {
      await copies.ping();
      return { status: 'ok' };
    }
    const [, copyId, subpath = ''] = COPY_ROUTE.exec(url) ?? [];
    const action = ACTIONS[`${method} ${subpath}`];
    if (!action || !copyIdSchema.safeParse(copyId).success) throw new Refused(404, 'not_found');
    return logged(copyId!, action, async () => {
      if (action === 'sleep' || action === 'remove') return copies[action](copyId!);
      return copies[action](await readSettings(request, copyId!));
    });
  }

  async function logged(copyId: string, action: Action, task: () => Promise<CopyStatus>): Promise<CopyStatus> {
    const write = (state: string) => log({ time: new Date().toISOString(), copyId, action, state });
    try {
      const status = await task();
      write(status.state);
      return status;
    } catch (error) {
      write(describe(error).code);
      throw error;
    }
  }

  return createServer({ requestTimeout: 10_000 }, async (request, response) => {
    let status = 200;
    let body: unknown;
    try {
      body = await answer(request);
    } catch (error) {
      const { code, ...rest } = describe(error);
      status = rest.status;
      body = { error: code };
      // The rest of a refused body is not worth reading.
      if (!request.complete) response.setHeader('Connection', 'close');
    }
    response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
  });
}

/** Turns any error into a status and a short code, so that no other text can get out. */
function describe(error: unknown): { status: number; code: string } {
  if (error instanceof Refused) return { status: error.status, code: error.message };
  if (error instanceof ControllerError) return { status: STATUS_OF_ERROR[error.code], code: error.code };
  return { status: 500, code: 'internal_error' };
}

/** Equal lengths, so that the comparison takes the same time for every wrong token. */
function digest(text: string): Buffer {
  return createHash('sha256').update(text).digest();
}

async function readSettings(request: IncomingMessage, copyId: string): Promise<CopySettings> {
  const text = await readBody(request);
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Refused(400, 'invalid_json');
  }
  const { success, data } = copySettingsSchema.safeParse(value);
  if (!success) throw new Refused(400, 'invalid_settings');
  if (data.copyId !== copyId) throw new Refused(400, 'copy_id_mismatch');
  return data;
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_BODY) chunks.push(chunk);
      else reject(new Refused(413, 'body_too_large'));
    });
    request.on('end', () => resolve(Buffer.concat(chunks).toString()));
    request.on('error', () => reject(new Refused(400, 'body_incomplete')));
  });
}

export function readConfig(env: NodeJS.ProcessEnv) {
  // A file keeps the token out of the settings that `docker inspect` shows.
  const file = env.CONTROLLER_TOKEN_FILE;
  const token = file ? readFileSync(file, 'utf8').trim() : (env.CONTROLLER_TOKEN ?? '');
  if (token.length < MIN_TOKEN) throw new Error(`CONTROLLER_TOKEN must have at least ${MIN_TOKEN} characters`);
  const port = Number(env.CONTROLLER_PORT ?? 7001);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('CONTROLLER_PORT must be a port number');
  return { token, host: env.CONTROLLER_HOST ?? '127.0.0.1', port, socketsDir: env.SOCKETS_DIR ?? '/sockets' };
}

if (import.meta.main) {
  const { token, host, port, socketsDir } = readConfig(process.env);
  const log = (entry: LogEntry) => console.log(JSON.stringify(entry));
  const server = createController({ copies: new CopyManager({ socketsDir }), token, log });
  server.listen(port, host);
  // Lets running calls finish. Docker keeps all state, so a hard stop is safe too.
  process.on('SIGTERM', () => server.close(() => process.exit(0)));
}
