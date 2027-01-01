/**
 * The support agent: a browser that opens waiting tickets of one team's copy, and then ends. It reads
 * `{ agentKey, tickets }` from standard input. It ends with code 0 when it signed in and the copy answered for every
 * ticket that it opened.
 *
 * Whatever a ticket holds is the team's, so it is treated as hostile. The container has no network and only the copy's
 * socket. The key goes into one request of this program and never near the browser, which gets only the cookie.
 */
import { once } from 'node:events';
import { request } from 'node:http';
import { connect, createServer } from 'node:net';
import { text } from 'node:stream/consumers';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium, type Browser } from 'playwright-core';

const SOCKET = '/run/nexus/web.sock';
const PORT = 8080;
const SITE = `http://127.0.0.1:${PORT}`;
/** Not the file in /usr/bin, which is a shell script around this one. */
const BROWSER = '/usr/lib/chromium/chromium-headless-shell';
const SIGN_IN_MS = 4_000;
/** The longest that one ticket stays open. */
const VISIT_MS = 5_000;
/** The shortest, so that scripts which wait a moment get their turn. */
const DWELL_MS = 2_000;
const CLOSE_MS = 1_000;
/** For what a visit does besides waiting, so that a slow one is not taken for a stuck one. */
const SLACK_MS = 1_000;
/** No ticket is opened later than this, so that the program ends before the controller stops it at 20 seconds. */
const LAST_OPENING_MS = 10_000;
/** In case nobody is left to stop it. */
const HANG_MS = 25_000;

interface Input {
  agentKey: string;
  tickets: number[];
}

/** Chromium cannot open a Unix socket, so this passes its connections on to the copy's. */
async function listen(): Promise<void> {
  const server = createServer((browser) => {
    const copy = connect(SOCKET);
    const end = () => {
      browser.destroy();
      copy.destroy();
    };
    for (const side of [browser, copy]) side.on('error', end);
    browser.pipe(copy).pipe(browser);
  });
  // Fewer than the copy's 8 web threads, so that a ticket's script cannot take all of them at once. One page needs
  // no more: a browser opens at most 6 connections to one host.
  server.maxConnections = 6;
  server.listen(PORT, '127.0.0.1');
  await once(server, 'listening');
}

/** Signs in as the support account and returns its session cookie. */
function signIn(agentKey: string): Promise<{ name: string; value: string }> {
  return new Promise((resolve, reject) => {
    const call = request({
      socketPath: SOCKET, path: '/staff/session', method: 'POST', agent: false,
      headers: { 'x-agent-key': agentKey }, signal: AbortSignal.timeout(SIGN_IN_MS),
    });
    call.on('response', (response) => {
      const [, name, value] = /^([^=;]+)=([^;]*)/.exec(response.headers['set-cookie']?.[0] ?? '') ?? [];
      call.destroy();
      if (response.statusCode === 200 && name && value) resolve({ name, value });
      else reject(new Error('refused'));
    });
    call.on('error', reject);
    call.end();
  });
}

/** Opens one ticket in a browser of its own, with nothing left from the one before. */
async function visit(browser: Browser, cookie: { name: string; value: string }, ticket: number): Promise<void> {
  const begun = performance.now();
  const context = await browser.newContext({ acceptDownloads: false, serviceWorkers: 'block' });
  try {
    await context.addCookies([{ ...cookie, url: SITE, httpOnly: true, sameSite: 'Lax' }]);
    const page = await context.newPage();
    // More windows would only use up memory.
    context.on('page', (other) => void other.close().catch(() => {}));
    const remaining = () => Math.max(1, VISIT_MS - (performance.now() - begun));
    await page.goto(`${SITE}/support/tickets/${ticket}`, { waitUntil: 'commit', timeout: remaining() });
    const left = remaining();
    // A page that never settles, or whose script never ends, simply stays open until the time is up.
    await Promise.all([
      page.waitForLoadState('networkidle', { timeout: left }).catch(() => {}),
      sleep(Math.min(DWELL_MS, left)),
    ]);
  } finally {
    await Promise.race([context.close().catch(() => {}), sleep(CLOSE_MS)]);
  }
}

/** Fails when the work does not end in time, so that a stuck browser cannot hold up the next ticket. */
function within<T>(ms: number, work: Promise<T>): Promise<T> {
  const late = sleep(ms, undefined, { ref: false }).then(() => Promise.reject(new Error('too slow')));
  return Promise.race([work, late]);
}

async function main(): Promise<number> {
  const { agentKey, tickets } = JSON.parse(await text(process.stdin)) as Input;
  await listen();
  const cookie = await signIn(agentKey);
  // Chromium's own sandbox needs rights that the container must not have. The container is the boundary.
  const browser = await chromium.launch({
    executablePath: BROWSER, chromiumSandbox: false, args: ['--disable-dev-shm-usage'], timeout: VISIT_MS,
  });
  let failed = 0;
  for (const ticket of tickets) {
    if (performance.now() > LAST_OPENING_MS) break; // the next bot reads the rest
    const read = await within(VISIT_MS + CLOSE_MS + SLACK_MS, visit(browser, cookie, ticket)).then(() => true, () => false);
    if (!read) failed++;
    console.log(`ticket ${Number(ticket)}: ${read ? 'opened' : 'not opened'}`);
  }
  await Promise.race([browser.close().catch(() => {}), sleep(CLOSE_MS)]);
  return failed ? 1 : 0;
}

setTimeout(() => process.exit(1), HANG_MS).unref();
// An error's text could hold the cookie or what a page wrote, so only the fact is logged.
process.exit(await main().catch(() => (console.log('the tickets could not be read'), 1)));
