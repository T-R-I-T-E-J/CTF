import { constants } from 'node:fs';
import { lstat, open, type FileHandle } from 'node:fs/promises';
import { request } from 'node:http';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { agentKey, copyIdSchema } from './copies.ts';
import type { CopyDocker } from './docker.ts';
import type { Faults } from './faults.ts';

/** Each bot may use 512 MB, so more would not fit beside the copies. */
const BOTS_AT_ONCE = 2;
/** From the start of a bot's container. A bot ends by itself before this, unless it hangs. */
const BOT_TIMEOUT_MS = 20_000;
const FAILURES_UNTIL_FAULT = 3;
const QUEUE_TIMEOUT_MS = 2_000;
const MAX_QUEUE_ANSWER = 64 * 1024;
const MAX_TICKETS = 20;
/** The largest number that the website takes as a ticket's. */
const MAX_TICKET = 2 ** 31 - 1;
/** Opens a file without reading it, so that it works for sockets. Linux only, as the controller. */
const O_PATH = 0o10000000;

export interface BotsOptions {
  docker: Pick<CopyDocker, 'list' | 'startBot' | 'removeBot'>;
  /** The controller's token, from which the agent keys are derived. */
  token: string;
  faults: Faults;
  image: string;
  /** Where the nexus-sockets volume is mounted here. */
  socketsDir?: string;
  timeoutMs?: number;
}

/**
 * Plays the support agent: asks each running copy for waiting tickets and lets a short-lived browser read them. The
 * copies are asked through their sockets, not through the gateway, so this counts as nobody's activity.
 */
export class Bots {
  #docker: BotsOptions['docker'];
  #token: string;
  #faults: Faults;
  #image: string;
  #socketsDir: string;
  #timeoutMs: number;
  /** The copies that have had a bot since the latest call of run(). */
  #sinceCall = new Set<string>();
  /** The copies that have a bot now. */
  #busy = new Set<string>();
  /** When each copy last had one, as a number that only grows. */
  #served = new Map<string, number>();
  #turn = 0;
  /** The failed bots of each copy since its last good one. */
  #failures = new Map<string, number>();

  constructor({ docker, token, faults, image, socketsDir = '/sockets', timeoutMs = BOT_TIMEOUT_MS }: BotsOptions) {
    this.#docker = docker;
    this.#token = token;
    this.#faults = faults;
    this.#image = image;
    this.#socketsDir = socketsDir;
    this.#timeoutMs = timeoutMs;
  }

  /**
   * Starts a bot for each running copy with waiting tickets, as far as places are free, those served longest ago
   * first. Each time a bot ends, the next one starts, until every waiting copy has had one since the latest call. So a
   * copy gets one bot for each call at most, and a bot that fails at once cannot be started without end. Waits for the
   * bots that it started and for those that followed them.
   */
  run(): Promise<void> {
    this.#sinceCall.clear();
    return this.#fill();
  }

  async #fill(): Promise<void> {
    if (this.#busy.size >= BOTS_AT_ONCE) return;
    const isFree = (copyId: string) => !this.#busy.has(copyId) && !this.#sinceCall.has(copyId);
    const running = (await this.#docker.list()).flatMap(({ copyId, users, running }) =>
      // Without numbers of its own, a copy is from an older version of the controller. It gets them on the next entry.
      running && users !== undefined && isFree(copyId) && copyIdSchema.safeParse(copyId).success
        ? [{ copyId, users }]
        : [],
    );
    const asked = await Promise.all(
      running.map(async ({ copyId, users }) => ({ copyId, users, tickets: await this.#waitingIn(copyId) })),
    );
    const since = (copyId: string) => this.#served.get(copyId) ?? 0;
    const next = asked
      .filter(({ copyId, tickets }) => tickets.length > 0 && isFree(copyId)) // another call may have begun one
      .sort((a, b) => since(a.copyId) - since(b.copyId))
      .slice(0, BOTS_AT_ONCE - this.#busy.size);
    // Nothing is awaited between choosing and reserving, so another call cannot take the same place.
    await Promise.all(next.map(async ({ copyId, users, tickets }) => {
      await this.#visit(copyId, users, tickets);
      await this.#fill();
    }));
  }

  async #visit(copyId: string, users: number, tickets: number[]): Promise<void> {
    this.#busy.add(copyId);
    this.#sinceCall.add(copyId);
    this.#served.set(copyId, ++this.#turn);
    const ended = new AbortController();
    let succeeded = false;
    try {
      const timeout = sleep(this.#timeoutMs, undefined, { signal: ended.signal });
      timeout.catch(() => {}); // aborted once the bot has ended
      const input = JSON.stringify({ agentKey: agentKey(this.#token, copyId), tickets });
      const { exitCode } = await this.#docker.startBot(copyId, users, this.#image, input);
      succeeded = (await Promise.race([exitCode, timeout])) === 0;
    } catch {
      // Docker's text can hold details that must not leave the controller. The fault says enough.
    } finally {
      ended.abort();
      await this.#docker.removeBot(copyId).catch(() => {}); // stops it, if it still runs
      this.#count(copyId, succeeded);
      this.#busy.delete(copyId);
    }
  }

  #count(copyId: string, succeeded: boolean): void {
    const failures = succeeded ? 0 : (this.#failures.get(copyId) ?? 0) + 1;
    this.#failures.set(copyId, failures);
    if (failures === FAILURES_UNTIL_FAULT) this.#faults.add('bot_failed', copyId);
  }

  /**
   * The copy's waiting tickets. The copy may be hacked, so its answer is limited in size and time, and only whole
   * numbers are taken from it. None when it does not answer as it should.
   */
  async #waitingIn(copyId: string): Promise<number[]> {
    const socket = await openSocket(join(this.#socketsDir, copyId, 'web.sock'));
    if (!socket) return [];
    try {
      // This path leads to the file that was checked, even if the copy has replaced it since.
      return await ask(`/proc/self/fd/${socket.fd}`, agentKey(this.#token, copyId));
    } finally {
      await socket.close();
    }
  }
}

/**
 * Accepts only a real socket, as the gateway does: a link could lead the question, with its key, into another copy. The
 * folder itself is the controller's own, and a copy cannot replace it.
 */
async function openSocket(path: string): Promise<FileHandle | undefined> {
  let file: FileHandle | undefined;
  try {
    if (!(await lstat(path)).isSocket()) return undefined;
    file = await open(path, O_PATH | constants.O_NOFOLLOW);
    if ((await file.stat()).isSocket()) return file;
  } catch {
    // Gone, or not to be opened.
  }
  await file?.close();
  return undefined;
}

function ask(socketPath: string, key: string): Promise<number[]> {
  return new Promise((resolve) => {
    const question = request({ socketPath, path: '/staff/queue', headers: { 'x-agent-key': key }, agent: false });
    const finish = (tickets: number[]) => {
      clearTimeout(timer);
      question.destroy();
      resolve(tickets);
    };
    const timer = setTimeout(finish, QUEUE_TIMEOUT_MS, []);
    question.on('response', (response) => {
      const chunks: Buffer[] = [];
      let size = 0;
      response.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_QUEUE_ANSWER) finish([]);
        else chunks.push(chunk);
      });
      response.on('end', () => finish(response.statusCode === 200 ? ticketsIn(Buffer.concat(chunks)) : []));
      response.on('error', () => finish([]));
    });
    question.on('upgrade', (_response, socket) => {
      socket.destroy(); // no longer belongs to the request
      finish([]);
    });
    question.on('error', () => finish([]));
    question.on('close', () => finish([]));
    question.end();
  });
}

function ticketsIn(answer: Buffer): number[] {
  let waiting: unknown;
  try {
    waiting = (JSON.parse(answer.toString()) as { waiting?: unknown } | null)?.waiting;
  } catch {
    return [];
  }
  if (!Array.isArray(waiting)) return [];
  const isTicket = (value: unknown): value is number =>
    Number.isInteger(value) && (value as number) > 0 && (value as number) <= MAX_TICKET;
  return waiting.filter(isTicket).slice(0, MAX_TICKETS);
}
