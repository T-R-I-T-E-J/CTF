// `./dev npm run measure -- --copies 5`: what one copy of Nexus costs in memory and time. Runs in the toolbox, with
// the Docker socket. Starts copies of its own behind a gateway of its own, and removes everything afterwards.
import { execFile, spawn } from 'node:child_process';
import { randomBytes, webcrypto } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { request, type IncomingHttpHeaders, type RequestOptions } from 'node:http';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { createEntryPass } from '@nexus/core';
import type { CopySettings } from '@nexus/contracts';
import Docker from 'dockerode';
import { CopyManager } from '../apps/controller/src/copies.ts';
import { GateClient } from '../apps/controller/src/gate.ts';
import { CHALLENGES, EVENT_ACCESS, makeEvent, type Team } from '../apps/dev-platform/src/event.ts';
import { docker, isRunning } from './docker-checks.ts';
import { buildImage } from './images.ts';
import {
  isMeasureCopy, judge, LIMIT_MB, MB, measureCopyId, memoryWithoutCache, parseHighest, parseOptions, PER_SECOND,
  refusal, summarise, tooLittle, verdict, within,
} from './measure-stats.ts';

const ROOT = new URL('..', import.meta.url).pathname;
const SOCKETS = '/sockets';
/** Fixed, like the copy IDs, so that every run gives the same teams. */
const EVENT_ID = 'b7d1c2a4-6e0f-4a3b-9c58-2f4e7a1d9b36';
const LOAD_SECONDS = 30;
const MIN_SAMPLES = 5;
const LOGINS = 8;
const LOGIN_ROUNDS = 3;
const run = promisify(execFile);

interface Answer {
  status: number;
  headers: IncomingHttpHeaders;
  text: string;
  ms: number;
}

/** One request on a new connection, with the time until the whole answer has arrived. */
function send(options: RequestOptions, body?: string): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const started = performance.now();
    const outgoing = request({ ...options, agent: false, timeout: 30_000 }, (incoming) => {
      let text = '';
      incoming.setEncoding('utf8');
      incoming.on('data', (chunk) => (text += chunk));
      incoming.on('error', reject);
      incoming.on('end', () => resolve({
        status: incoming.statusCode!, headers: incoming.headers, text, ms: performance.now() - started,
      }));
    });
    outgoing.on('timeout', () => outgoing.destroy(new Error('no answer within 30 s')));
    outgoing.on('error', reject);
    outgoing.end(body);
  });
}

/** A browser reduced to cookies and two ways to Nexus: through the gateway, and straight to the copy. */
class Visitor {
  cookies = new Map<string, string>();
  #port: number;
  #copyId: string;

  constructor(port: number, copyId: string) {
    this.#port = port;
    this.#copyId = copyId;
  }

  /** Another browser behind the same gateway session: the gateway ends the oldest when one player has more than 5. */
  sameSession(): Visitor {
    const other = new Visitor(this.#port, this.#copyId);
    other.cookies = new Map(this.cookies);
    return other;
  }

  async send(path: string, { form, direct = false }: { form?: Record<string, string>; direct?: boolean } = {}) {
    const body = form && new URLSearchParams(form).toString();
    const headers: Record<string, string> = {
      cookie: [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; '),
    };
    if (body !== undefined) {
      headers['content-type'] = 'application/x-www-form-urlencoded';
      headers['content-length'] = String(Buffer.byteLength(body));
    }
    const to = direct
      ? { socketPath: join(SOCKETS, this.#copyId, 'web.sock') }
      : { host: '127.0.0.1', port: this.#port };
    const answer = await send({ ...to, method: form ? 'POST' : 'GET', path, headers }, body);
    for (const cookie of answer.headers['set-cookie'] ?? []) {
      const [name, ...value] = cookie.split(';')[0]!.split('=');
      this.cookies.set(name!, value.join('='));
    }
    return answer;
  }

  /** The sign-in form of the demo account, ready to send. */
  async loginForm(): Promise<Record<string, string>> {
    const { text } = await this.send('/login');
    const find = (pattern: RegExp) => pattern.exec(text)?.[1];
    const email = find(/id="demo-email">([^<]+)</);
    const password = find(/id="demo-password">([^<]+)</);
    const csrf = find(/name="csrf" value="([^"]+)"/);
    if (!email || !password || !csrf) throw new Error('the sign-in page of Nexus has changed');
    return { email, password, csrf };
  }

  async signIn(): Promise<void> {
    const { status } = await this.send('/login', { form: await this.loginForm() });
    if (status !== 302) throw new Error(`signing in answered ${status}`);
  }

  /** A mix of the pages of Nexus, as a signed-in merchant sees them. */
  async pages(): Promise<string[]> {
    const list = (await this.send('/consignments')).text;
    const references = [...list.matchAll(/href="\/consignments\/(NX-[0-9A-Z]{8})"/g)].map((match) => match[1]!);
    if (references.length < 2) throw new Error('the consignment list of Nexus has changed');
    const [first, second] = references;
    return [
      '/', '/track', `/track?q=${first}`, '/login', '/consignments', `/consignments/${first}`,
      `/consignments/${second}`, '/returns', `/settlements/${first}`, `/track?q=${second}`,
    ];
  }
}

const options = parseOptions(process.argv.slice(2));
const available = () => Number(/MemAvailable:\s+(\d+)/.exec(readFileSync('/proc/meminfo', 'utf8'))![1]) * 1024;

if (isRunning('nexus-dev')) fail('A game is running. Stop it with ./dev down before measuring.');
const availableAtStart = available();
const refused = refusal(options.copies, availableAtStart, options.force);
if (refused) fail(refused);
// Also with --force: the computer has other work.
if (tooLittle(availableAtStart, options.stopBelow)) {
  fail(`Not started: less than ${options.stopBelow} MB is available.`);
}

const dockerApi = new Docker();
const event = makeEvent(EVENT_ID, randomBytes(32));
const teamNumber = (number: number): Team => {
  const id = (kind: string) => `${String(number).padStart(8, '0')}-${kind}-4000-8000-${EVENT_ID.slice(-12)}`;
  return { slug: `m${number}`, name: `M${number}`, teamId: id('0001'), userId: id('0002'), copyId: measureCopyId(number) };
};
const teams = Array.from({ length: options.copies }, (_, number) => teamNumber(number));
const settings = teams.map((team) => event.settingsFor(team));
const manager = new CopyManager({ token: randomBytes(32).toString('hex'), socketsDir: SOCKETS });
// This tool may start more copies than an event, and other copies may run too.
manager.places.setRules({ maxCopies: 1_000, idleSleepMinutes: 1_440 });
/** Holds the control socket of the gateway. */
const folder = mkdtempSync(join(tmpdir(), 'nexus-measure-'));
const stop = new AbortController();
const children = new Set<ReturnType<typeof spawn>>();
let lowestAvailable = availableAtStart;

/** Every change of a copy goes through here, so that nothing new starts once the run is being stopped. */
const copies = {
  async ensure(wanted: CopySettings) {
    stop.signal.throwIfAborted();
    await ready(manager.ensure(wanted));
  },
  async reset(wanted: CopySettings) {
    stop.signal.throwIfAborted();
    await ready(manager.reset(wanted));
  },
  async sleep(copyId: string) {
    stop.signal.throwIfAborted();
    const { state } = await manager.sleep(copyId);
    if (state !== 'asleep') throw new Error(`a copy did not fall asleep: ${state}`);
  },
  async remove(copyId: string) {
    stop.signal.throwIfAborted();
    await manager.remove(copyId);
  },
};

async function ready(change: ReturnType<CopyManager['ensure']>): Promise<void> {
  const { state } = await change;
  if (state !== 'ready') throw new Error(`a copy did not become ready: ${state}`);
}

/** The copies of this tool that Docker has anything of: a container, its data or its user numbers. */
function leftovers(): string[] {
  const filter = ['--filter', 'label=app=nexus-ctf', '--filter', 'label=nexus.copy', '--format', '{{.Label "nexus.copy"}}'];
  return [['ps', '--all', ...filter], ['volume', 'ls', ...filter]].flatMap((args) => {
    const { ok, stdout } = docker(args);
    if (!ok) throw new Error('Docker could not list the copies');
    return stdout.split('\n').filter(isMeasureCopy);
  });
}

/** Stops the children and removes the copies, also those of an earlier run that was killed. */
async function cleanUp(): Promise<void> {
  for (const child of children) child.kill('SIGKILL');
  // This run's own copies also when Docker shows nothing of them yet: the removal waits for a build under way.
  const ids = new Set([...teams.map(({ copyId }) => copyId), ...leftovers()]);
  await Promise.all([...ids].map((copyId) => manager.remove(copyId)));
}

const watch = setInterval(() => {
  const now = available();
  lowestAvailable = Math.min(lowestAvailable, now);
  const reason = tooLittle(now, options.stopBelow);
  if (reason && !stop.signal.aborted) stop.abort(new Error(reason));
}, 250);
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => stop.abort(new Error(`stopped by ${signal}`)));
}

/** Starts the real gateway as its own process, with a new key that only this run holds, and opens the event there. */
async function startGateway() {
  const keys = await webcrypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']) as webcrypto.CryptoKeyPair;
  const publicKey = Buffer.from(await webcrypto.subtle.exportKey('spki', keys.publicKey)).toString('base64');
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  await new Promise((done) => server.close(done));

  const controlSocket = join(folder, 'gate.sock');
  const gateway = spawn(process.execPath, [join(ROOT, 'apps/gateway/src/server.ts')], {
    env: {
      PATH: process.env.PATH, GATE_PUBLIC_KEY: publicKey, GATE_PORT: String(port), GATE_INSECURE_DEV: '1',
      SOCKETS_DIR: SOCKETS, PLATFORM_URL: 'http://localhost', GATE_CONTROL_SOCKET: controlSocket,
    },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  children.add(gateway);
  for (let attempt = 0; attempt < 100; attempt++) {
    const answer = await send({ host: '127.0.0.1', port, path: '/__gate/ready' }).catch(() => undefined);
    if (answer?.status === 200) {
      const { open, alwaysTeams } = EVENT_ACCESS;
      await new GateClient(controlSocket).setAccess(EVENT_ID, { open, alwaysTeams });
      await sleep(1_010 - (Date.now() % 1_000)); // the gateway refuses passes made in the second of its start
      return {
        port,
        async enter({ teamId, userId, copyId }: Team): Promise<Visitor> {
          const pass = await createEntryPass(keys.privateKey as Parameters<typeof createEntryPass>[0], { eventId: EVENT_ID, teamId, userId, copyId });
          const visitor = new Visitor(port, copyId);
          const { status } = await visitor.send('/__gate/enter', { form: { pass } });
          if (status !== 303) throw new Error(`the gateway answered ${status} to an entry pass`);
          return visitor;
        },
      };
    }
    await sleep(100);
  }
  throw new Error('the gateway did not start');
}

const containerOf = ({ copyId }: Team) => dockerApi.getContainer(`nexus-copy-${copyId}`);

async function statsOf(team: Team) {
  const stats = await containerOf(team).stats({ stream: false, 'one-shot': true });
  const memory = stats.memory_stats as { usage: number; stats: Record<string, number> };
  return {
    memory: memoryWithoutCache(memory),
    dockerFigure: memory.usage - (memory.stats.inactive_file ?? 0), // what `docker stats` shows
    fileCache: (memory.stats.file ?? 0) - (memory.stats.shmem ?? 0),
    processorNs: stats.cpu_stats.cpu_usage.total_usage,
    heldBack: stats.cpu_stats.throttling_data.throttled_periods,
  };
}

/** The highest the container ever reached, file cache included, and how often it met its limit. */
async function highestOf(team: Team) {
  // One file at a time: a kernel without memory.peak must not hide the counts.
  const read = (file: string) =>
    run('docker', ['exec', `nexus-copy-${team.copyId}`, 'cat', `/sys/fs/cgroup/${file}`])
      .then(({ stdout }) => stdout, () => undefined);
  return parseHighest(await read('memory.peak'), await read('memory.events'));
}

/** Samples the memory of these copies until the signal, or for the given number of seconds. */
async function sample(which: Team[], until: AbortSignal | number, pauseMs = 1_000) {
  const samples: Awaited<ReturnType<typeof statsOf>>[] = [];
  const end = typeof until === 'number' ? performance.now() + until * 1_000 : Infinity;
  while (performance.now() < end && !(typeof until !== 'number' && until.aborted)) {
    stop.signal.throwIfAborted();
    samples.push(...await Promise.all(which.map(statsOf)));
    await sleep(pauseMs);
  }
  return samples;
}

/** Each request is sent on time, whether or not the one before it has been answered. Gives the rate really reached. */
async function browse(visitor: Visitor, pages: string[]) {
  const started = performance.now();
  const sent: Promise<{ ms: number; problem?: string }>[] = [];
  for (let number = 0; number < LOAD_SECONDS * PER_SECOND; number++) {
    await sleep(Math.max(0, started + (number * 1_000) / PER_SECOND - performance.now()), undefined, stop);
    const path = pages[number % pages.length]!;
    sent.push(visitor.send(path).then(
      ({ status, ms }) => (status === 200 ? { ms } : { ms, problem: `${status}` }),
      (error: Error) => ({ ms: 30_000, problem: error.message }),
    ));
  }
  const answers = await Promise.all(sent);
  const seconds = Math.max(LOAD_SECONDS, (performance.now() - started) / 1_000);
  return { answers, seconds, rate: answers.length / seconds };
}

async function solve(visitor: Visitor, port: number, code: string): Promise<boolean> {
  stop.signal.throwIfAborted();
  const solver = run('python3', [
    join(ROOT, `targets/nexus/challenges/${code}/solve.py`), `http://127.0.0.1:${port}`, '--cookie-stdin',
  ], { timeout: 60_000 });
  children.add(solver.child);
  const gate = [...visitor.cookies].find(([name]) => name.includes('gate'))!;
  solver.child.stdin!.end(`${gate[0]}=${gate[1]}\n`);
  try {
    return (await solver).stdout.startsWith('NEXUS{');
  } catch {
    return false;
  } finally {
    children.delete(solver.child);
  }
}

async function timed(task: () => Promise<void>): Promise<number> {
  const started = performance.now();
  await task();
  return performance.now() - started;
}

async function measure() {
  const build = buildImage('nexus');
  if (!build.ok) throw new Error(`the Nexus image could not be built: ${build.stderr}`);
  await cleanUp();
  const others = (await manager.list()).length;
  const gateway = await startGateway();

  say(`Starting the copies (${options.copies}), one at a time …`);
  const startTimes: number[] = [];
  for (const wanted of settings) startTimes.push(await timed(() => copies.ensure(wanted)));
  for (let number = 0; startTimes.length < MIN_SAMPLES; number++) {
    const wanted = settings[number % settings.length]!;
    await copies.remove(wanted.copyId);
    startTimes.push(await timed(() => copies.ensure(wanted)));
  }

  say('Measuring idle memory …');
  await sleep(10_000, undefined, stop);
  const idle = await sample(teams, 10);

  say(`Under use: ${PER_SECOND} requests a second for ${LOAD_SECONDS} s in every copy, while the solvers run …`);
  const visitors = await Promise.all(teams.map((team) => gateway.enter(team)));
  const sessions = await Promise.all(teams.map(async (team) => {
    const visitor = await gateway.enter(team);
    await visitor.signIn();
    return { visitor, pages: await visitor.pages() };
  }));
  const before = await Promise.all(teams.map(statsOf));
  const loadStarted = performance.now();
  const loadEnded = new AbortController();
  const sampling = sample(teams, loadEnded.signal);
  const [loads, solved] = await Promise.all([
    Promise.all(sessions.map(({ visitor, pages }) => browse(visitor, pages))).finally(() => loadEnded.abort()),
    Promise.all(visitors.map(async (visitor) => {
      const results: boolean[] = [];
      for (const { code } of CHALLENGES) results.push(await solve(visitor, gateway.port, code));
      return results;
    })),
  ]);
  const used = await sampling;
  const loadMs = performance.now() - loadStarted;
  const after = await Promise.all(teams.map(statsOf));
  const highest = await Promise.all(teams.map(highestOf));
  const states = await manager.list();
  const failed = teams.filter(({ copyId }) => !states.some((s) => s.copyId === copyId && s.state === 'ready'));

  say('Measuring memory after use, and the share of the gateway …');
  await sleep(10_000, undefined, stop);
  const idleAfter = await sample(teams, 10);
  const viaGateway: number[] = [];
  const direct: number[] = [];
  for (let number = 0; number < 100; number++) {
    stop.signal.throwIfAborted();
    const { visitor, pages } = sessions[number % sessions.length]!;
    const path = pages[number % pages.length]!;
    // One after the other and taking turns to be first, so that both ways meet the same conditions.
    for (const way of number % 2 ? [true, false] : [false, true]) {
      const answer = await visitor.send(path, { direct: way });
      if (answer.status !== 200) throw new Error(`${path} answered ${answer.status}`);
      (way ? direct : viaGateway).push(answer.ms);
      await sleep(60);
    }
  }

  say(`Hardest case: ${LOGINS} sign-ins at once in one new copy, ${LOGIN_ROUNDS} times …`);
  for (const { copyId } of teams) await copies.sleep(copyId);
  await copies.reset(settings[0]!); // a new container, so that its highest value and counts start from nothing
  const [first] = teams as [Team];
  const beforeLogins = await highestOf(first);
  const loginTimes: number[] = [];
  const loginStatuses: (number | string)[] = [];
  let duringLogins: Awaited<ReturnType<typeof sample>> = [];
  for (let round = 0; round < LOGIN_ROUNDS; round++) {
    const session = await gateway.enter(first);
    const prepared = [];
    for (let number = 0; number < LOGINS; number++) {
      const visitor = session.sameSession();
      prepared.push({ visitor, form: await visitor.loginForm() });
      await sleep(200); // within the gateway's limits
    }
    await sleep(2_000, undefined, stop);
    const done = new AbortController();
    const watching = sample([first], done.signal, 20);
    const results = await Promise.all(prepared.map(({ visitor, form }) => visitor.send('/login', { form }).then(
      ({ status, ms }) => ({ status, ms }),
      (error: Error) => ({ status: error.message, ms: 30_000 }),
    )));
    done.abort();
    duringLogins = duringLogins.concat(await watching);
    for (const { status, ms } of results) {
      loginStatuses.push(status);
      loginTimes.push(ms);
    }
  }
  const afterLogins = await highestOf(first);
  const stateAfterLogins = (await manager.list()).find(({ copyId }) => copyId === first.copyId)?.state;

  say('Measuring wake and reset times …');
  const wakeTimes: number[] = [];
  const resetTimes: number[] = [];
  const samples = Math.max(MIN_SAMPLES, options.copies);
  for (let number = 0; number < samples; number++) {
    const wanted = settings[number % settings.length]!;
    await copies.sleep(wanted.copyId);
    wakeTimes.push(await timed(() => copies.ensure(wanted)));
  }
  for (let number = 0; number < samples; number++) {
    resetTimes.push(await timed(() => copies.reset(settings[number % settings.length]!)));
  }

  return {
    others, startTimes, wakeTimes, resetTimes, idle, used, idleAfter, highest, failed: failed.length,
    answers: loads.flatMap((load) => load.answers), solved: solved.flat(), viaGateway, direct,
    loadSeconds: Math.max(...loads.map((load) => load.seconds)), rate: Math.min(...loads.map((load) => load.rate)),
    processor: after.map((stats, number) => (stats.processorNs - before[number]!.processorNs) / 1e6 / loadMs),
    heldBack: after.map((stats, number) => stats.heldBack - before[number]!.heldBack),
    beforeLogins, afterLogins, duringLogins, loginTimes, loginStatuses, stateAfterLogins,
  };
}

function report(result: Awaited<ReturnType<typeof measure>>): void {
  const mb = (bytes: number) => (bytes / MB).toFixed(0);
  const info = docker(['info', '--format', '{{.ServerVersion}}|{{.OperatingSystem}}|{{.KernelVersion}}|{{.NCPU}}|{{.MemTotal}}']);
  const [version, system, kernel, processors, total] = info.stdout.trim().split('|');
  const model = /model name\s*:\s*(.+)/.exec(readFileSync('/proc/cpuinfo', 'utf8'))?.[1] ?? 'unknown processor';

  console.log(`\nDate      ${new Date().toISOString().slice(0, 16)} UTC`);
  console.log(`Commit    ${process.env.COMMIT || 'unknown'}`);
  console.log(`Machine   ${model}; Docker has ${processors} processors and ${mb(Number(total))} MB`);
  console.log(`Docker    ${version} on ${system}, kernel ${kernel}`);
  console.log(`Copies    ${options.copies}, limit ${LIMIT_MB} MB each${result.others ? `; ${result.others} other copies exist` : ''}`);
  console.log(`Available ${mb(availableAtStart)} MB at the start, ${mb(lowestAvailable)} MB at the lowest`);

  const table = (title: string, heads: string[], rows: string[][]) => {
    const widths = heads.map((head, column) => Math.max(head.length, ...rows.map((row) => row[column]!.length)));
    const line = (row: string[]) =>
      row.map((cell, column) => (column ? cell.padStart(widths[column]!) : cell.padEnd(widths[column]!))).join('  ');
    console.log(`\n${title}\n${line(heads)}\n${rows.map(line).join('\n')}`);
  };
  const memoryRow = (name: string, samples: typeof result.idle) => {
    const own = summarise(samples.map((s) => s.memory));
    const shown = summarise(samples.map((s) => s.dockerFigure));
    const cache = summarise(samples.map((s) => s.fileCache));
    return [name, `${own.count}`, mb(own.median), mb(own.highest), mb(shown.median), mb(shown.highest), mb(cache.highest)];
  };
  table('Memory per copy, MB',
    ['', 'samples', 'typical', 'highest', 'docker stats typical', 'docker stats highest', 'file cache highest'],
    [memoryRow('Idle, never used', result.idle), memoryRow('Under use', result.used),
      memoryRow('Idle after use', result.idleAfter), memoryRow(`${LOGINS} sign-ins at once`, result.duringLogins)]);
  const peaks = result.highest.flatMap(({ peak }) => (peak === undefined ? [] : [peak]));
  const count = (key: 'limitHits' | 'killed') => result.highest.some((one) => one[key] === undefined)
    ? 'not known'
    : `${result.highest.reduce((sum, one) => sum + one[key]!, 0)}`;
  console.log(`Highest ever reached under use, with file cache: ${
    peaks.length === result.highest.length
      ? `${mb(summarise(peaks).median)} MB typical, ${mb(summarise(peaks).highest)} MB highest` : 'not known'}`);
  console.log(`Stopped for lack of memory: ${count('killed')}; limit met (times): ${count('limitHits')}`);

  const seconds = (name: string, times: number[]) => {
    const { count: n, median, highest } = summarise(times);
    return [name, `${n}`, (median / 1000).toFixed(2), (highest / 1000).toFixed(2)];
  };
  table('Times, seconds', ['', 'samples', 'typical', 'slowest'], [
    seconds('Start of a new copy', result.startTimes), seconds('Wake from sleep', result.wakeTimes),
    seconds('Reset', result.resetTimes), seconds(`Sign-in, ${LOGINS} at once`, result.loginTimes),
  ]);

  const milliseconds = (name: string, times: number[], errors: number) => {
    const { count: n, median, p95, highest } = summarise(times);
    return [name, `${n}`, `${errors}`, median.toFixed(1), p95.toFixed(1), highest.toFixed(1)];
  };
  const problems = result.answers.flatMap(({ problem }) => (problem ? [problem] : []));
  table('Response time, milliseconds', ['', 'requests', 'errors', 'typical', '95th', 'slowest'], [
    milliseconds('Through the gateway, under use', result.answers.map((a) => a.ms), problems.length),
    milliseconds('Through the gateway, one at a time', result.viaGateway, 0),
    milliseconds('Straight to the copy, one at a time', result.direct, 0),
  ]);
  if (problems.length) console.log(`Errors: ${[...new Set(problems)].join(', ')}`);
  console.log(`Load: ${result.loadSeconds.toFixed(1)} s; ${result.rate.toFixed(2)} requests a second reached in the slowest copy, of ${PER_SECOND}`);

  const processor = summarise(result.processor);
  console.log(`\nProcessor under use: ${processor.median.toFixed(2)} of a core typical, ${
    processor.highest.toFixed(2)} highest (limit 0.50); held back ${result.heldBack.reduce((a, b) => a + b, 0)} times`);
  console.log(`Solvers: ${result.solved.filter(Boolean).length} of ${result.solved.length} found their flag`);
  console.log(`Failed copies after use: ${result.failed}`);

  const { beforeLogins: was, afterLogins: is } = result;
  const good = result.loginStatuses.filter((status) => status === 302).length;
  console.log(`\nSign-ins at once: ${good} of ${result.loginStatuses.length} succeeded${
    good === result.loginStatuses.length ? '' : ` (${[...new Set(result.loginStatuses)].join(', ')})`}`);
  const known = (value: number | undefined, show: (value: number) => string = String) => (value === undefined ? 'not known' : show(value));
  console.log(`Highest ever reached, with file cache, MB: ${known(was.peak, mb)} before, ${known(is.peak, mb)} after`);
  console.log(`Stopped for lack of memory: ${known(is.killed)}; limit met (times): ${known(is.limitHits)}`);
  const sampledAtLogins = summarise(result.duringLogins.map((s) => s.memory)).highest;
  console.log(`Stayed within ${LIMIT_MB} MB: ${within([is], sampledAtLogins)}; copy afterwards: ${
    result.stateAfterLogins ?? 'not known'}`);

  const reasons = judge({
    failedCopies: result.failed,
    solversFailed: result.solved.filter((found) => !found).length,
    requestErrors: problems.length,
    signIns: result.loginStatuses.length,
    signInsFailed: result.loginStatuses.length - good,
    copyAfterSignIns: result.stateAfterLogins,
    highest: [...result.highest, was, is],
    highestSampled: Math.max(summarise(result.used.map((s) => s.memory)).highest, sampledAtLogins),
    rate: result.rate,
  });
  conclude(reasons, summarise(result.used.map((s) => s.memory)).highest / MB, summarise(result.wakeTimes).highest);
}

function conclude(reasons: string[], underUseMb?: number, wakeSlowestMs?: number): void {
  const { line, exitCode } = verdict(reasons, underUseMb, wakeSlowestMs);
  console.log(`\n${line}`);
  process.exitCode = exitCode;
}

function say(text: string): void {
  console.log(text);
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

try {
  // A stop by the memory watch or by a signal ends the wait at once; the run itself then fails at its next step.
  const stopped = new Promise<never>((_, reject) => stop.signal.addEventListener('abort', () => reject(stop.signal.reason)));
  report(await Promise.race([measure(), stopped]));
} catch (error) {
  stop.abort(error); // whatever still runs beside the failed step must not start anything new
  conclude([`the run did not finish (${(error as Error).message})`]);
} finally {
  clearInterval(watch);
  try {
    await cleanUp();
    rmSync(folder, { recursive: true });
    say('The measured copies are removed.');
  } catch (error) {
    console.error(`Not everything could be removed (${(error as Error).message}). Run the measurement again.`);
    process.exitCode = 1;
  }
  process.exit();
}
