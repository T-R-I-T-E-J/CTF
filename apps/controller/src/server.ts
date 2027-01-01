import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { isAbsolute } from 'node:path';
import {
  copySettingsSchema, entryPassSchema, eventAccessSchema, type CopySettings, type CopyStatus, type LabError,
  type LabErrorCode,
} from '@nexus/contracts';
import { Bots } from './bots.ts';
import { copyIdSchema, CopyManager } from './copies.ts';
import { ControllerError, CopyDocker, type DiskLimits, type ErrorDetails } from './docker.ts';
import { GateClient } from './gate.ts';
import type { Places } from './places.ts';

const MAX_BODY = 64 * 1024;
const MIN_TOKEN = 32;
const PLACES_EVERY_MS = 30_000;
const SIZES_EVERY_MS = 5 * 60_000;
const BOTS_EVERY_MS = 10_000;
const BOT_IMAGE = 'nexus-bot:dev';
const COPY_ROUTE = /^\/copies\/([^/?]+)(?:\/(reset|sleep))?$/;
const EVENT_ROUTE = /^\/events\/([^/?]+)\/access$/;
/** Lower case only, as for copies. */
const eventIdSchema = entryPassSchema.shape.eventId.lowercase();
const revokeSchema = entryPassSchema.pick({ userId: true });
const ACTIONS: Record<string, Action> = {
  'PUT ': 'ensure',
  'POST reset': 'reset',
  'POST sleep': 'sleep',
  'DELETE ': 'remove',
};
const STATUS_OF_ERROR: Record<LabErrorCode, number> = {
  conflict: 409,
  copy_full: 409,
  docker_error: 502,
  gate_unreachable: 502,
  image_missing: 422,
  image_not_allowed: 400,
  no_places: 503,
  no_users_left: 503,
  not_found: 404,
  start_paused: 429,
};

type Action = 'ensure' | 'reset' | 'sleep' | 'remove';

/** What a log line is about. */
interface Subject {
  copyId?: string;
  eventId?: string;
  /** Null when the request had none that can be read. */
  userId?: string | null;
}

/**
 * Everything a log line may hold. `state` is a copy state, 'ok' or a short error code. After a failure, `step` names the
 * part of the start that failed, and `dockerStatus` is the number of Docker's answer.
 */
export interface LogEntry extends Subject, Pick<ErrorDetails, 'step' | 'dockerStatus'> {
  time: string;
  action: Action | 'access' | 'revoke' | 'idle_sleep' | 'size_check' | 'bots';
  state: string;
}

export interface ControllerOptions {
  copies: Pick<CopyManager, Action | 'list' | 'health'>;
  gate: Pick<GateClient, 'setAccess' | 'revoke' | 'activity'>;
  places: Pick<Places, 'setRules'>;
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

export function createController({ copies, gate, places, token, log }: ControllerOptions): Server {
  const expected = digest(`Bearer ${token}`);

  /** Returns the content of the answer, or nothing for 204. */
  async function answer(request: IncomingMessage): Promise<unknown> {
    if (!timingSafeEqual(digest(request.headers.authorization ?? ''), expected)) throw new Refused(401, 'unauthorized');
    const { method, url = '' } = request;
    if (method === 'GET' && url === '/copies') return copies.list();
    if (method === 'GET' && url === '/health') return copies.health();
    const [, eventId] = EVENT_ROUTE.exec(url) ?? [];
    if (method === 'PUT' && eventIdSchema.safeParse(eventId).success) {
      return logged({ eventId: eventId! }, 'access', async () => {
        const { open, alwaysTeams, ...rules } = await readJson(request, eventAccessSchema, 'invalid_access');
        await gate.setAccess(eventId!, { open, alwaysTeams }); // it needs only who may play
        places.setRules(rules);
      });
    }
    if (method === 'POST' && url === '/sessions/revoke') {
      const subject: Subject = { userId: null };
      return logged(subject, 'revoke', async () => {
        const { userId } = await readJson(request, revokeSchema, 'invalid_user');
        subject.userId = userId;
        await gate.revoke(userId);
      });
    }
    if (method === 'GET' && url.split('?', 1)[0] === '/activity') return gate.activity(readAfter(url));
    const [, copyId, subpath = ''] = COPY_ROUTE.exec(url) ?? [];
    const action = ACTIONS[`${method} ${subpath}`];
    if (!action || !copyIdSchema.safeParse(copyId).success) throw new Refused(404, 'not_found');
    return logged({ copyId: copyId! }, action, async () => {
      if (action === 'sleep' || action === 'remove') return copies[action](copyId!);
      return copies[action](await readSettings(request, copyId!));
    });
  }

  async function logged<T extends CopyStatus | void>(
    subject: Subject, action: LogEntry['action'], task: () => Promise<T>,
  ): Promise<T> {
    const line = () => ({ time: new Date().toISOString(), ...subject, action });
    try {
      const status = await task();
      const state = status ? status.state : 'ok';
      // A start that ends as failed, without an error, never became healthy.
      const isFailedStart = state === 'failed' && (action === 'ensure' || action === 'reset');
      log({ ...line(), state, ...(isFailedStart && { step: 'health' }) });
      return status;
    } catch (error) {
      log({ ...line(), ...failureOf(error) });
      throw error;
    }
  }

  return createServer({ requestTimeout: 10_000 }, async (request, response) => {
    let status = 200;
    let body: unknown;
    try {
      body = await answer(request);
      if (body === undefined) status = 204;
    } catch (error) {
      const { code, retryAfter, ...rest } = describe(error);
      status = rest.status;
      body = { error: code, ...(retryAfter !== undefined && { retryAfter }) } satisfies LabError;
      // The rest of a refused body is not worth reading.
      if (!request.complete) response.setHeader('Connection', 'close');
    }
    if (status !== 204) response.setHeader('Content-Type', 'application/json');
    response.writeHead(status).end(JSON.stringify(body));
  });
}

/** Puts idle copies to sleep from time to time. Returns a function that ends this. */
export function startPlacesTimer(places: Pick<Places, 'run'>, log: ControllerOptions['log']): () => void {
  return repeat(PLACES_EVERY_MS, loggingFailure('idle_sleep', log, () => places.run()));
}

/** Lets the support agent read waiting tickets from time to time. Returns as above. */
export function startBotsTimer(bots: Pick<Bots, 'run'>, log: ControllerOptions['log']): () => void {
  return repeat(BOTS_EVERY_MS, loggingFailure('bots', log, () => bots.run()));
}

/** Looks for full copies now, because a new controller knows of none, and then from time to time. Returns as above. */
export function startSizeTimer(copies: Pick<CopyManager, 'checkSizes'>, log: ControllerOptions['log']): () => void {
  const check = loggingFailure('size_check', log, () => copies.checkSizes());
  check();
  return repeat(SIZES_EVERY_MS, check);
}

function loggingFailure(action: LogEntry['action'], log: ControllerOptions['log'], task: () => Promise<void>): () => void {
  return () => void task().catch((error: unknown) => log({ time: new Date().toISOString(), action, ...failureOf(error) }));
}

/** Does not keep the process alive. */
function repeat(everyMs: number, task: () => void): () => void {
  const timer = setInterval(task, everyMs);
  timer.unref();
  return () => clearInterval(timer);
}

interface Description extends ErrorDetails {
  status: number;
  code: string;
}

/** Turns any error into a status, a short code and numbers, so that no other text can get out. */
function describe(error: unknown): Description {
  if (error instanceof Refused) return { status: error.status, code: error.message };
  if (!(error instanceof ControllerError)) return { status: 500, code: 'internal_error' };
  const { code, step, dockerStatus, retryAfter } = error;
  return { status: STATUS_OF_ERROR[code], code, step, dockerStatus, retryAfter };
}

/** The part of a log line that tells what failed. */
function failureOf(error: unknown): Pick<LogEntry, 'state' | 'step' | 'dockerStatus'> {
  const { code, step, dockerStatus } = describe(error);
  return { state: code, ...(step && { step }), ...(dockerStatus !== undefined && { dockerStatus }) };
}

/** Equal lengths, so that the comparison takes the same time for every wrong token. */
function digest(text: string): Buffer {
  return createHash('sha256').update(text).digest();
}

function readAfter(url: string): number {
  const [, after] = /^\/activity\?after=(\d{1,15})$/.exec(url) ?? [];
  if (after === undefined) throw new Refused(400, 'invalid_after');
  return Number(after);
}

async function readSettings(request: IncomingMessage, copyId: string): Promise<CopySettings> {
  const settings = await readJson(request, copySettingsSchema, 'invalid_settings');
  if (settings.copyId !== copyId) throw new Refused(400, 'copy_id_mismatch');
  return settings;
}

interface Schema<T> {
  safeParse(value: unknown): { success: true; data: T } | { success: false };
}
/** Refuses a body of another form with the code. */
async function readJson<T>(request: IncomingMessage, schema: Schema<T>, code: string): Promise<T> {
  const text = await readBody(request);
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Refused(400, 'invalid_json');
  }
  const result = schema.safeParse(value);
  if (!result.success) throw new Refused(400, code);
  return result.data;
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
  const controlSocket = env.GATE_CONTROL_SOCKET ?? '/control/gate.sock';
  if (!isAbsolute(controlSocket)) throw new Error('GATE_CONTROL_SOCKET must be the full path of a socket file');
  const { CONTROLLER_HOST: host = '127.0.0.1', SOCKETS_DIR: socketsDir = '/sockets' } = env;
  return { token, host, port, socketsDir, controlSocket, ...readDiskLimits(env) };
}

/** Both limits are optional, because not every server can apply them. */
function readDiskLimits(env: NodeJS.ProcessEnv): DiskLimits {
  const { DATA_VOLUME_SIZE: volumeSize, DISK_DEVICE: device, DISK_BYTES_PER_SECOND: speed } = env;
  if (volumeSize && !/^[1-9]\d{0,5}[kmg]$/.test(volumeSize)) throw new Error('DATA_VOLUME_SIZE must be a size such as 256m');
  if (!device && !speed) return { volumeSize };
  if (!device || !/^\/dev\/[\w./-]+$/.test(device)) throw new Error('DISK_DEVICE must be a disk such as /dev/sda');
  if (!speed || !/^[1-9]\d{0,14}$/.test(speed)) throw new Error('DISK_BYTES_PER_SECOND must be a whole number above 0');
  return { volumeSize, disk: { device, bytesPerSecond: Number(speed) } };
}

if (import.meta.main) {
  const { token, host, port, socketsDir, controlSocket, volumeSize, disk } = readConfig(process.env);
  const log = (entry: LogEntry) => console.log(JSON.stringify(entry));
  const gate = new GateClient(controlSocket);
  const docker = new CopyDocker(undefined, { volumeSize, disk });
  const copies = new CopyManager({ token, socketsDir, docker, gate });
  const server = createController({ copies, gate, places: copies.places, token, log });
  const bots = new Bots({ docker, token, faults: copies.faults, image: BOT_IMAGE, socketsDir });
  // Those of a controller before this one, which nobody else would stop.
  loggingFailure('bots', log, () => docker.removeBots())();
  const stopTimers = [startPlacesTimer(copies.places, log), startSizeTimer(copies, log), startBotsTimer(bots, log)];
  server.listen(port, host);
  // Lets running calls finish. Docker keeps all state, so a hard stop is safe too.
  process.on('SIGTERM', () => {
    for (const stop of stopTimers) stop();
    server.close(() => process.exit(0));
  });
}
