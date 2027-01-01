// THROWAWAY: replaced by apps/platform in Phase 1
import { type KeyObject, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type OutgoingHttpHeaders, type Server } from 'node:http';
import { createEntryPass } from '@nexus/core';
import { type Controller, ControllerClient, ControllerError, TeamCopies } from './copies.ts';
import { DEV_EVENT_ID, type DevEvent, EVENT_ACCESS, makeEvent, type Team } from './event.ts';
import { Game } from './game.ts';
import { parseKeys } from './keys.ts';
import { describeSubmission, homePage, messagePage, type Notice, passPage } from './pages.ts';

const MAX_FORM = 4 * 1024;
const OPEN_EVENT_EVERY_MS = 10_000;
const COPY_FAILED = 'Your Nexus site could not start. Try again. If that does not help, press Reset or ask an organiser.';

/** Everything a log line may hold. `result` is a state, a result or a short error code. */
export interface LogEntry {
  time: string;
  action: string;
  team: string | null;
  result: string;
}

export interface PlatformOptions {
  event: DevEvent;
  controller: Controller;
  entryKey: KeyObject;
  gatewayUrl: string;
  /** The address in the player's browser. */
  pageUrl: string;
  log: (entry: LogEntry) => void;
  now?: () => number;
}

interface Answer {
  status: number;
  body: string;
  headers?: OutgoingHttpHeaders;
}

/** A request that is refused with a message. */
class Refused extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function createPlatform(options: PlatformOptions): Server {
  const { event, controller, entryKey, gatewayUrl, log, now = Date.now } = options;
  const page = new URL(options.pageUrl);
  const gatewayOrigin = new URL(gatewayUrl).origin;
  const signingKey = entryKey.toCryptoKey('Ed25519', false, ['sign']) as CryptoKey;
  const game = new Game(event, now);
  const copies = new TeamCopies(controller, event.settingsFor, now);
  let eventOpen = false;
  const actions: Record<string, (team: Team, form: URLSearchParams) => Promise<Answer>> = {
    '/enter': enter, '/submit': submit, '/reset': reset,
  };

  async function answer(request: IncomingMessage): Promise<Answer> {
    const { method, url = '' } = request;
    if (url === '/health') {
      // Nobody can play before the event is open.
      return copies.check().then(() => ({ status: eventOpen ? 200 : 503, body: '' }), () => ({ status: 503, body: '' }));
    }
    // Another host name means that some website points its own name at this computer.
    if (request.headers.host !== page.host) throw new Refused(403, `Open this page at ${page.origin}.`);
    const action = Object.hasOwn(actions, url) ? actions[url] : undefined;
    if (!action && url !== '/') throw new Refused(404, 'There is no such page.');
    // The address bar shows /submit after a form, so opening that address again leads home.
    if (action && method === 'GET') return { status: 303, body: '', headers: { Location: '/' } };
    if (method !== (action ? 'POST' : 'GET')) throw new Refused(405, 'This page cannot be used in this way.');
    if (!action) return home(200);
    // Browsers always send an origin with a form, so other websites, Nexus included, cannot press these buttons.
    if (request.headers.origin !== page.origin) throw new Refused(403, 'This form was sent from another website.');
    const form = await readForm(request);
    const team = event.teams.find(({ slug }) => slug === form.get('team'));
    if (!team) throw new Refused(400, 'There is no such team.');
    return action(team, form);
  }

  async function home(status: number, notice?: Notice, headers?: OutgoingHttpHeaders): Promise<Answer> {
    return { status, body: homePage(event, game, await copies.states(), notice), headers };
  }

  /** Repeated all the time, because a gateway that has started anew keeps every event closed. */
  async function openEvent() {
    try {
      await controller.setAccess(event.eventId, EVENT_ACCESS);
      eventOpen = true;
    } catch (error) {
      eventOpen = false;
      write('open_event', null, codeOf(error));
    }
  }

  function write(action: string, team: Team | null, result: string) {
    log({ time: new Date(now()).toISOString(), action, team: team && team.slug, result });
  }

  /** Whether the copy can be used. The controller may report a failure in a good HTTP answer or in an error. */
  async function isReady(action: string, team: Team, work: Promise<string>): Promise<boolean> {
    const result = await work.catch(codeOf);
    write(action, team, result);
    return result === 'ready';
  }

  async function enter(team: Team): Promise<Answer> {
    if (!(await isReady('enter', team, copies.enter(team)))) return { status: 503, body: messagePage(COPY_FAILED) };
    const { teamId, userId, copyId } = team;
    const pass = await createEntryPass(signingKey, { eventId: event.eventId, teamId, userId, copyId });
    const nonce = randomBytes(16).toString('base64');
    const policy = contentPolicy(gatewayOrigin, `; script-src 'nonce-${nonce}'`);
    return { status: 200, body: passPage(gatewayOrigin, pass, nonce), headers: { 'Content-Security-Policy': policy } };
  }

  async function submit(team: Team, form: URLSearchParams): Promise<Answer> {
    const alerts = game.alerts.at(-1);
    const submission = game.submit(team, form.get('flag') ?? '');
    write('submit', team, game.alerts.at(-1) === alerts ? submission.result : 'other_team');
    const notice = describeSubmission(submission);
    return submission.result === 'too_many'
      ? home(429, notice, { 'Retry-After': submission.retryAfter })
      : home(200, notice);
  }

  async function reset(team: Team, form: URLSearchParams): Promise<Answer> {
    const refuse = (message: string) => ({ result: 'reset_refused', message });
    if (form.get('sure') !== 'yes') return home(400, refuse('Tick the box next to Reset first.'));
    const pause = copies.resetPause(team);
    if (pause > 0) {
      const notice = refuse(`A team can reset once every 5 minutes. Try again in ${pause} seconds.`);
      return home(429, notice, { 'Retry-After': pause });
    }
    return (await isReady('reset', team, copies.reset(team)))
      ? home(200, { result: 'reset', message: `The Nexus site of ${team.name} is new again. Sign in there again. Its flags are the same as before.` })
      : home(503, { result: 'reset_failed', message: COPY_FAILED });
  }

  const server = createServer({ requestTimeout: 10_000 }, async (request, response) => {
    let result: Answer;
    try {
      result = await answer(request);
    } catch (error) {
      const known = error instanceof Refused;
      if (!known) console.error(`unexpected ${(error as Error).name}`); // its message could hold a secret
      result = {
        status: known ? error.status : 500,
        body: messagePage(known ? error.message : 'Something went wrong. Please try again.'),
      };
      // The rest of a refused form is not worth reading.
      if (!request.complete) result.headers = { Connection: 'close' };
    }
    response.writeHead(result.status, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': contentPolicy("'self'"),
      'X-Content-Type-Options': 'nosniff',
      'Cross-Origin-Opener-Policy': 'same-origin',
      // Not no-referrer or same-origin: the browser would then hide the origin from the gateway, which refuses that.
      'Referrer-Policy': 'strict-origin',
      'Cache-Control': 'no-store',
      ...result.headers,
    }).end(result.body);
  });
  let timer: NodeJS.Timeout | undefined;
  server.on('listening', () => {
    void openEvent();
    timer = setInterval(openEvent, OPEN_EVENT_EVERY_MS);
  });
  server.on('close', () => clearInterval(timer));
  return server;
}

/** Never the message, which could hold more than a code. */
function codeOf(error: unknown): string {
  return error instanceof ControllerError ? error.code : `unavailable: ${(error as Error).name}`;
}

function contentPolicy(formAction: string, more = ''): string {
  return `default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action ${formAction}${more}`;
}

async function readForm(request: IncomingMessage): Promise<URLSearchParams> {
  const type = request.headers['content-type']?.split(';', 1)[0]!.trim().toLowerCase();
  if (type !== 'application/x-www-form-urlencoded') throw new Refused(400, 'This form cannot be read.');
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_FORM) chunks.push(chunk);
      else reject(new Refused(413, 'That form is too large.'));
    });
    request.on('end', () => resolve(new URLSearchParams(Buffer.concat(chunks).toString())));
    request.on('error', () => reject(new Refused(400, 'This form cannot be read.')));
  });
}

export function readConfig(env: NodeJS.ProcessEnv) {
  if (env.NODE_ENV === 'production') throw new Error('this page has no sign-in and must not run in production');
  const { PAGE_URL: pageUrl = '', GATEWAY_URL: gatewayUrl = '', CONTROLLER_URL: controllerUrl = '' } = env;
  for (const url of [pageUrl, gatewayUrl, controllerUrl]) {
    if (!URL.canParse(url)) throw new Error('PAGE_URL, GATEWAY_URL and CONTROLLER_URL must be web addresses');
  }
  if (new URL(pageUrl).hostname === new URL(gatewayUrl).hostname) {
    throw new Error('PAGE_URL and GATEWAY_URL need different host names, because cookies ignore ports');
  }
  const port = Number(env.PAGE_PORT ?? 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('PAGE_PORT must be a port number');
  const keys = parseKeys(readFileSync(env.KEYS_FILE ?? '', 'utf8'));
  const event = makeEvent(env.EVENT_ID ?? DEV_EVENT_ID, keys.flagMasterKey);
  const controller = new ControllerClient(controllerUrl, keys.controllerToken);
  const { entryKey } = keys;
  return { event, controller, entryKey, gatewayUrl, pageUrl, host: env.PAGE_HOST ?? '127.0.0.1', port };
}

if (import.meta.main) {
  const { host, port, ...options } = readConfig(process.env);
  const server = createPlatform({ ...options, log: (entry) => console.log(JSON.stringify(entry)) });
  server.listen(port, host);
  process.on('SIGTERM', () => {
    server.close(() => process.exit(0));
    server.closeIdleConnections();
  });
}
