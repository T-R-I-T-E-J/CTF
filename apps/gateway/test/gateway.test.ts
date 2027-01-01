import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmod, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { BlockList, type Socket } from 'node:net';
import { join } from 'node:path';
import { generateKeyPair, SignJWT, UnsecuredJWT } from 'jose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntryPass } from '@nexus/core';
import { DEFAULT_LIMITS } from '../src/limits.ts';
import { readConfig } from '../src/server.ts';
import {
  COOKIE, EVENT, makePlayer, OK, PLATFORM, privateKey, publicKey, startGateway, type Player, type TestGateway,
} from './fixtures.ts';

let gateway: TestGateway;
let player: Player;

beforeEach(async () => {
  gateway = await startGateway();
  player = makePlayer();
});
afterEach(async () => {
  vi.useRealTimers();
  await gateway.close();
});

/** Replaces the gateway by one with other options. */
async function restart(options: Parameters<typeof startGateway>[0]) {
  await gateway.close();
  gateway = await startGateway(options);
}
const limits = (changes: Partial<typeof DEFAULT_LIMITS>) => restart({ limits: { ...DEFAULT_LIMITS, ...changes } });
const newPass = (from = player) => createEntryPass(privateKey, from);

describe('entering', () => {
  it('routes two sessions to two different copies', async () => {
    const other = makePlayer();
    await gateway.copy(player);
    await gateway.copy(other);
    const cookies = [await gateway.enter(player), await gateway.enter(other)];
    const answers = await Promise.all([0, 1, 0, 1].map((n) => gateway.get('/', cookies[n]).then((r) => r.text())));
    expect(answers).toEqual([player.copyId, other.copyId, player.copyId, other.copyId]);
  });

  it('sets the cookie with every agreed attribute and goes to the start page', async () => {
    const response = await gateway.submit(await newPass());
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('/');
    expect(response.headers.get('cache-control')).toBe('no-store');
    const [cookie, ...others] = response.headers.getSetCookie();
    expect(others).toEqual([]);
    expect(cookie).toMatch(/^__Host-gate=[\w-]{43}; Path=\/; HttpOnly; Secure; SameSite=Strict$/);
  });

  it.each(['reused', 'expired', 'wrong audience', 'wrong key', 'alg none'])('refuses a pass that is %s', async (kind) => {
    const now = Math.floor(Date.now() / 1000);
    const claims = { ...player, jti: randomUUID(), iat: now, exp: now + 60, iss: 'platform', aud: 'gateway' };
    const sign = (changes: object, key = privateKey) =>
      new SignJWT({ ...claims, ...changes }).setProtectedHeader({ alg: 'EdDSA' }).sign(key);
    const makers: Record<string, () => Promise<string> | string> = {
      reused: async () => {
        const pass = await newPass();
        await gateway.submit(pass);
        return pass;
      },
      expired: () => createEntryPass(privateKey, player, new Date(Date.now() - 61_000)),
      'wrong audience': () => sign({ aud: 'platform' }),
      'wrong key': async () => sign({}, (await generateKeyPair('EdDSA', { crv: 'Ed25519' })).privateKey),
      'alg none': () => new UnsecuredJWT(claims).encode(),
    };
    const response = await gateway.submit(await makers[kind]!());
    expect(response.status).toBe(401);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(await response.text()).toContain('Please enter again');
  });

  it('accepts one of two identical passes that arrive together', async () => {
    const pass = await newPass();
    const responses = await Promise.all([gateway.submit(pass), gateway.submit(pass)]);
    expect(responses.map((response) => response.status).sort()).toEqual([303, 401]);
  });

  it('continues when a used pass is resubmitted with a valid session for the same copy', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const pass = await newPass();
    const cookie = (await gateway.submit(pass)).headers.getSetCookie()[0]!.split(';')[0]!;
    vi.setSystemTime(Date.now() + 300_000); // long after it expired
    const again = await gateway.submit(pass, { cookie });
    expect(again.status).toBe(303);
    expect(again.headers.get('location')).toBe('/');
    expect(again.headers.getSetCookie()).toEqual([]);
    const elsewhere = await gateway.enter(makePlayer());
    expect((await gateway.submit(pass, { cookie: elsewhere })).status).toBe(401);
  });

  it('replaces the old session, so that a player who changes team loses the old copy', async () => {
    const moved = makePlayer({ userId: player.userId });
    await gateway.copy(player);
    await gateway.copy(moved);
    const old = await gateway.enter(player);
    // Browsers do not send a SameSite=Strict cookie here, because the form is on the platform's site.
    const cookie = await gateway.enter(moved);
    expect(await (await gateway.get('/', cookie)).text()).toBe(moved.copyId);
    expect((await gateway.get('/', old)).status).toBe(401);
    // The browser changes hands, so that the cookie belongs to somebody else.
    const next = await gateway.enter(makePlayer(), { cookie });
    expect((await gateway.get('/', cookie)).status).toBe(401);
    expect((await gateway.get('/', next)).status).toBe(503);
  });

  it('refuses a pass in the address, and every method but POST', async () => {
    const pass = await newPass();
    expect((await gateway.get(`/__gate/enter?pass=${pass}`)).status).toBe(400);
    const both = await fetch(`${gateway.address}/__gate/enter?pass=${pass}`, { method: 'POST', body: `pass=${pass}` });
    expect(both.status).toBe(400);
    expect((await gateway.get('/__gate/enter')).status).toBe(405);
    expect((await gateway.submit(pass)).status).toBe(303); // still unused
  });

  it('refuses a form that did not come from the platform', async () => {
    const pass = await newPass();
    for (const origin of [gateway.address, 'null', 'http://platform.example', `${PLATFORM}.evil.example`]) {
      expect((await gateway.submit(pass, { origin })).status).toBe(403);
    }
    expect((await gateway.submit(pass, { origin: PLATFORM })).status).toBe(303);
  });

  it('refuses a body that is not one small form field', async () => {
    const pass = await newPass();
    expect((await gateway.post('')).status).toBe(400);
    expect((await gateway.post(`pass=${pass}&pass=${pass}`)).status).toBe(400);
    expect((await gateway.post(JSON.stringify({ pass }), { 'content-type': 'application/json' })).status).toBe(400);
    expect((await gateway.post(`pass=${pass}&fill=${'x'.repeat(4096)}`)).status).toBe(413);
    expect((await gateway.submit(pass)).status).toBe(303);
  });

  it('refuses entry to an event that nobody opened', async () => {
    const response = await gateway.submit(await newPass(makePlayer({ eventId: randomUUID() })));
    expect(response.status).toBe(403);
    expect(response.headers.getSetCookie()).toEqual([]);
    const page = await response.text();
    expect(page).toContain('Nexus is closed at the moment. Your work is saved.');
    expect(page).toContain(`href="${PLATFORM}"`);
  });

  it('refuses a pass issued before the gateway started', async () => {
    const started = Date.now() - 3_600_000;
    vi.useFakeTimers({ toFake: ['Date'], now: started });
    const [before, sameSecond] = [
      await createEntryPass(privateKey, player, new Date(started - 1_000)),
      await createEntryPass(privateKey, player, new Date(started)),
    ];
    for (const pass of [before, sameSecond]) {
      for (let n = 0; n < 2; n++) expect((await gateway.submit(pass)).status).toBe(401);
    }
    vi.setSystemTime(started + 1_000);
    expect((await gateway.submit(await newPass())).status).toBe(303);
  });

  it('does not forward for a session whose event is closed', async () => {
    const received = await gateway.copy(player);
    const cookie = await gateway.enter(player);
    gateway.access.set(EVENT, { open: false, alwaysTeams: [] });
    const response = await gateway.get('/', cookie);
    expect(response.status).toBe(403);
    expect(await response.text()).toContain('Nexus is closed');
    expect(received).toEqual([]);
  });

  const proxyAt = (address: string) => {
    const proxies = new BlockList();
    proxies.addAddress(address);
    return proxies;
  };
  /** The status of a failed entry that claims to come from there. */
  const failFrom = async (forwarded: string) =>
    (await gateway.submit('wrong', { 'x-forwarded-for': forwarded })).status;

  it('counts failed entries per visitor behind the proxy', async () => {
    await restart({ limits: { ...DEFAULT_LIMITS, failedEntry: { perSecond: 0.1, burst: 1 } }, proxies: proxyAt('127.0.0.1') });
    expect([await failFrom('192.0.2.1'), await failFrom('192.0.2.1'), await failFrom('192.0.2.2')]).toEqual([401, 429, 401]);
    // Only the last entry is the proxy's own. The visitor may have sent the others.
    expect([await failFrom('192.0.2.9, 192.0.2.1'), await failFrom('192.0.2.1, 2001:db8::1')]).toEqual([429, 401]);
    // Without a usable entry, the proxy itself counts.
    expect([await failFrom('nonsense'), await failFrom('192.0.2.7, other')]).toEqual([401, 429]);
  });

  it('ignores X-Forwarded-For from anybody but the proxy', async () => {
    for (const proxies of [undefined, proxyAt('192.0.2.50')]) {
      const failedEntry = { perSecond: 0.1, burst: 1 };
      await restart({ limits: { ...DEFAULT_LIMITS, failedEntry }, ...(proxies && { proxies }) });
      expect([await failFrom('192.0.2.1'), await failFrom('192.0.2.2')]).toEqual([401, 429]);
    }
  });

  it('lets 60 people behind one address enter, although each sends one used pass first', async () => {
    const people = Array.from({ length: 60 }, () => makePlayer());
    const statuses = await Promise.all(people.map(async (person) => {
      const used = await newPass(person);
      await gateway.submit(used);
      const again = await gateway.submit(used);
      const wrong = await gateway.submit('wrong');
      return [again.status, wrong.status, (await gateway.submit(await newPass(person))).status];
    }));
    expect(statuses).toEqual(people.map(() => [401, 401, 303]));
  });

  it('limits failed attempts without stopping a good pass from the same address', async () => {
    await limits({ failedEntry: { perSecond: 0.1, burst: 2 } });
    const answers = [];
    for (let n = 0; n < 3; n++) answers.push(await gateway.submit('wrong'));
    expect(answers.map((answer) => answer.status)).toEqual([401, 401, 429]);
    expect(Number(answers[2]!.headers.get('retry-after'))).toBeGreaterThan(0);
    expect((await gateway.submit(await newPass())).status).toBe(303);
  });

  /** Sends what a browser sends when a page of another site leads to the gateway: without the Strict cookie. */
  const fromOtherSite = (start: string, body = '') => gateway.raw([
    `${start} HTTP/1.1`, 'Host: x', 'Connection: close', 'Sec-Fetch-Site: cross-site', 'Sec-Fetch-Mode: navigate',
    'Content-Type: application/x-www-form-urlencoded', `Content-Length: ${body.length}`, '', body,
  ].join('\r\n'));
  const REFRESH = '<meta http-equiv="refresh" content="0; url=/">';

  it('lets the browser come back by itself after the redirect from another site', async () => {
    const answer = await fromOtherSite('GET /');
    expect(answer).toMatch(/^HTTP\/1\.1 401 /);
    expect(answer).toContain(REFRESH);
    // So that it cannot go round in circles.
    const second = await gateway.raw('GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\nSec-Fetch-Site: same-origin\r\nSec-Fetch-Mode: navigate\r\n\r\n');
    expect(second).toMatch(/^HTTP\/1\.1 401 /);
    expect(second).not.toContain(REFRESH);
  });

  it('never leads from a failed entry to the copy that the browser happens to hold', async () => {
    const moved = makePlayer({ userId: player.userId });
    const usedPass = await newPass(moved);
    await gateway.submit(usedPass);
    await gateway.enter(player); // now a live session for A, whose cookie the browser holds back
    const expired = await createEntryPass(privateKey, moved, new Date(Date.now() - 61_000));
    for (const pass of [usedPass, expired, 'invalid']) {
      const answer = await fromOtherSite('POST /__gate/enter', `pass=${pass}`);
      expect(answer).toMatch(/^HTTP\/1\.1 401 /);
      expect(answer).toContain('Please enter again');
      expect(answer).toContain(`href="${PLATFORM}"`);
      expect(answer).not.toContain('refresh');
    }
  });

  it('continues with a used pass only for the same player', async () => {
    const pass = await newPass();
    await gateway.submit(pass);
    const cookie = await gateway.enter(makePlayer({ ...player, userId: randomUUID() }));
    expect((await gateway.submit(pass, { cookie })).status).toBe(401);
  });

  it('does not count a genuine pass that is spent as a failed attempt', async () => {
    await limits({ failedEntry: { perSecond: 0.1, burst: 1 } });
    const pass = await newPass();
    await gateway.submit(pass);
    for (let n = 0; n < 3; n++) expect((await gateway.submit(pass)).status).toBe(401);
    expect((await gateway.submit('wrong')).status).toBe(401);
    expect((await gateway.submit('wrong')).status).toBe(429);
  });

  it('uses a separate cookie name for insecure development', async () => {
    await restart({ insecureDev: true });
    const response = await gateway.submit(await newPass());
    expect(response.headers.getSetCookie()[0]).toMatch(/^gate-dev=[\w-]{43}; Path=\/; HttpOnly; SameSite=Strict$/);
  });
});

describe('what a copy receives', () => {
  it('gets the method, exact address, form and its own cookies', async () => {
    const received = await gateway.copy(player);
    const cookie = await gateway.enter(player);
    const answer = await gateway.raw([
      'POST /a//b/%2e%2e/../c?q=%27+OR&next=/__gate/ HTTP/1.1', 'Host: x', 'Connection: close',
      `Cookie: session=abc; ${cookie}; theme="d"`, 'Content-Type: application/x-www-form-urlencoded',
      'Content-Length: 13', '', 'name=O%27Neil',
    ].join('\r\n'));
    expect(answer).toMatch(/^HTTP\/1\.1 200 OK/);
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      method: 'POST',
      url: '/a//b/%2e%2e/../c?q=%27+OR&next=/__gate/',
      body: 'name=O%27Neil',
      headers: { cookie: 'session=abc; theme="d"', 'content-type': 'application/x-www-form-urlencoded' },
    });
  });

  it('removes its own cookie but forwards Nexus cookies, also when it is sent twice', async () => {
    const received = await gateway.copy(player);
    const cookie = await gateway.enter(player);
    const send = (lines: string) =>
      gateway.raw(`GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n${lines}\r\n\r\n`);
    await send(`Cookie: ${cookie}; a=1; ${cookie}\r\nCookie: ${cookie}\r\nCookie: b=2`);
    await send(`Cookie: ${cookie}`);
    expect(received[0]!.headers.cookie).toBe('a=1; b=2');
    expect(received[1]!.headers).not.toHaveProperty('cookie');
    expect(JSON.stringify(received)).not.toContain(cookie.split('=')[1]);
  });

  it('ignores X-Team, X-Copy-Id, X-Forwarded-* and Host sent by the browser', async () => {
    const other = makePlayer();
    const received = await gateway.copy(player);
    const elsewhere = await gateway.copy(other);
    const cookie = await gateway.enter(player);
    const answer = await gateway.raw([
      'GET / HTTP/1.1', `Host: ${other.copyId}`, `Cookie: ${cookie}`, `X-Team: ${other.teamId}`,
      `X-Copy-Id: ${other.copyId}`, 'X-Forwarded-For: 1.2.3.4', 'X-Forwarded-Proto: https', 'X-Forwarded-Host: evil',
      'Forwarded: for=1.2.3.4', 'X-Real-IP: 1.2.3.4', 'X-Original-URL: /admin', 'Via: 1.1 x', 'X_Forwarded_For: 1.2.3.4',
      'SCRIPT_NAME: /admin', 'Proxy-Authorization: x', 'Keep-Alive: 5', 'TE: trailers', 'Connection: close, X-Secret',
      'X-Secret: 1', 'X-Custom: kept', '', '',
    ].join('\r\n'));
    expect(answer).toContain(player.copyId);
    expect(elsewhere).toEqual([]);
    expect(received[0]!.rawHeaders).toEqual(['Host', 'nexus', 'Connection', 'close', 'X-Custom', 'kept']);
  });

  it('never forwards /__gate paths, including encoded and doubled-slash forms', async () => {
    const received = await gateway.copy(player);
    const cookie = await gateway.enter(player);
    for (const url of [
      '/__gate/other', '/__gate', '//__gate/enter', '/%5F%5fgate/enter', '/%255f_gate/ready', '/x/../__gate/enter',
      '/./__gate/ready', '/__GATE/enter', '/\\__gate\\enter', '/%2f__gate/enter', '/__gate%2Fenter',
      'http://127.0.0.1/__gate/enter', 'http://127.0.0.1/', 'x',
    ]) {
      const answer = await gateway.raw(`GET ${url} HTTP/1.1\r\nHost: x\r\nConnection: close\r\nCookie: ${cookie}\r\n\r\n`);
      expect(answer, url).toMatch(/^HTTP\/1\.1 40[04] /);
    }
    expect(received).toEqual([]);
  });

  it('forwards only ordinary methods', async () => {
    const received = await gateway.copy(player);
    const cookie = await gateway.enter(player);
    const methods = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];
    for (const method of methods) expect((await gateway.get('/', cookie, { method })).status).toBe(200);
    for (const method of ['TRACE', 'PROPFIND', 'PURGE', 'CONNECT', 'QUERY']) {
      const answer = await gateway.raw(`${method} / HTTP/1.1\r\nHost: x\r\nConnection: close\r\nCookie: ${cookie}\r\n\r\n`);
      expect(answer, method).not.toMatch(/^HTTP\/1\.1 2/);
    }
    expect(received.map(({ method }) => method)).toEqual(methods);
  });

  it.each([
    ['both lengths', 'Content-Length: 4\r\nTransfer-Encoding: chunked', '0\r\n\r\n'],
    ['both lengths, turned round', 'Transfer-Encoding: chunked\r\nContent-Length: 4', '0\r\n\r\n'],
    ['two content lengths', 'Content-Length: 0\r\nContent-Length: 4', 'abcd'],
    ['another encoding', 'Transfer-Encoding: gzip, chunked', '0\r\n\r\n'],
    ['a disguised encoding', 'Transfer-Encoding: xchunked', '0\r\n\r\n'],
    ['a space before the colon', 'Transfer-Encoding : chunked', '0\r\n\r\n'],
    ['a continued line', 'X: a\r\n Transfer-Encoding: chunked', '0\r\n\r\n'],
    ['a bare line feed', 'X: a\nTransfer-Encoding: chunked', '0\r\n\r\n'],
  ])('refuses smuggling with %s', async (_name, lines, body) => {
    const received = await gateway.copy(player);
    const cookie = await gateway.enter(player);
    const answer = await gateway.raw(
      `POST / HTTP/1.1\r\nHost: x\r\nCookie: ${cookie}\r\n${lines}\r\n\r\n${body}GET /smuggled HTTP/1.1\r\nHost: x\r\n\r\n`,
    );
    expect(answer).toMatch(/^HTTP\/1\.1 400 /);
    expect(received.map(({ url }) => url)).not.toContain('/smuggled');
  });

  it('keeps the length of a body clear for every method', async () => {
    const received = await gateway.copy(player);
    const cookie = await gateway.enter(player);
    const inner = 'GET /smuggled HTTP/1.1\r\nHost: x\r\n\r\n';
    for (const method of ['GET', 'DELETE', 'POST']) {
      const head = `${method} / HTTP/1.1\r\nHost: x\r\nConnection: close\r\nCookie: ${cookie}\r\n`;
      await gateway.raw(`${head}Content-Length: ${inner.length}\r\n\r\n${inner}`);
      await gateway.raw(`${head}Transfer-Encoding: chunked\r\n\r\n${inner.length.toString(16)}\r\n${inner}\r\n0\r\n\r\n`);
      await gateway.raw(`${head}Connection: content-length, transfer-encoding\r\nContent-Length: ${inner.length}\r\n\r\n${inner}`);
    }
    expect(received).toHaveLength(9);
    expect(received.every(({ url, body }) => url === '/' && body === inner)).toBe(true);
  });

  it('refuses bodies over 2 MB and connection upgrades', async () => {
    const received = await gateway.copy(player);
    const cookie = await gateway.enter(player);
    const largest = 'x'.repeat(2 * 1024 * 1024);
    const send = (body: BodyInit) => gateway.get('/', cookie, { method: 'POST', body, duplex: 'half' } as RequestInit);
    expect((await send(largest)).status).toBe(200);
    expect((await send(`${largest}x`)).status).toBe(413);
    expect((await send(new Blob([largest, 'x']).stream())).status).toBe(413); // announces no size
    expect(received).toHaveLength(1);
    expect(received[0]!.body).toHaveLength(largest.length);
    const answer = await gateway.raw(
      `GET / HTTP/1.1\r\nHost: x\r\nCookie: ${cookie}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`,
    );
    expect(answer).toMatch(/^HTTP\/1\.1 400 /);
    expect(received).toHaveLength(1);
  });

  it('refuses service workers', async () => {
    const received = await gateway.copy(player);
    const cookie = await gateway.enter(player);
    expect((await gateway.get('/sw.js', cookie, { headers: { 'service-worker': 'script' } })).status).toBe(403);
    expect(received).toEqual([]);
  });

  it('stops the request to the copy when the browser disconnects', async () => {
    await gateway.hostile(player, () => {});
    const cookie = await gateway.enter(player);
    const browser = request(`${gateway.address}/`, { headers: { cookie } });
    browser.on('error', () => {});
    browser.end();
    await vi.waitFor(() => expect(gateway.open.size).toBe(1));
    browser.destroy();
    await vi.waitFor(() => expect(gateway.open.size).toBe(0));
    await vi.waitFor(() => expect(gateway.log.at(-1)).toMatchObject({ copyId: player.copyId, status: 499 }));
  });
});

it('survives browsers that disconnect in the middle of an upload', async () => {
  await limits({ requestBytes: 1_000 });
  await gateway.copy(player);
  const cookie = await gateway.enter(player);
  const head = `POST / HTTP/1.1\r\nHost: x\r\nCookie: ${cookie}\r\n`;
  await Promise.all([
    gateway.raw(`${head}Content-Length: 900\r\n\r\nabc`, 50), // while the copy waits for the rest
    gateway.raw(`${head}Content-Length: 9000\r\n\r\nabc`, 50), // after a refusal
    gateway.raw(`${head}Transfer-Encoding: chunked\r\n\r\n7d0\r\n${'x'.repeat(2_000)}\r\n`, 50),
    gateway.raw('POST /__gate/enter HTTP/1.1\r\nHost: x\r\nContent-Type: application/x-www-form-urlencoded\r\nContent-Length: 9\r\n\r\nx', 50),
  ]);
  await vi.waitFor(() => expect(gateway.open.size).toBe(0));
  expect((await gateway.get('/', cookie)).status).toBe(200);
});

it('stops running requests when their session is replaced', async () => {
  const moved = makePlayer({ userId: player.userId });
  await gateway.hostile(player, () => {});
  const cookie = await gateway.enter(player);
  const running = gateway.get('/', cookie);
  await vi.waitFor(() => expect(gateway.open.size).toBe(1));
  await gateway.enter(moved);
  expect((await running).status).toBe(401);
  await vi.waitFor(() => expect(gateway.open.size).toBe(0));
});

describe('what a browser receives', () => {
  it('drops a __Host-gate cookie set by the copy, and cookies for other hosts', async () => {
    await gateway.copy(player, (_request, response) => {
      response.setHeader('Set-Cookie', [
        `${COOKIE}=evil; Secure; Path=/`, ` ${COOKIE.toUpperCase()} =evil`, `=${COOKIE}=evil`, 'gate-dev=evil',
        'session=ok; Path=/; HttpOnly', 'wide=1; Domain=example.com', 'second=ok',
      ]);
      response.end();
    });
    const response = await gateway.get('/', await gateway.enter(player));
    expect(response.headers.getSetCookie()).toEqual(['session=ok; Path=/; HttpOnly', 'second=ok']);
  });

  it('removes headers that reach beyond one page', async () => {
    const removed = [
      'Strict-Transport-Security', 'Clear-Site-Data', 'Alt-Svc', 'Service-Worker-Allowed', 'Access-Control-Allow-Origin',
      'NEL', 'Report-To', 'Accept-CH', 'Origin-Agent-Cluster', 'X-Accel-Redirect', 'Keep-Alive', 'Expires', 'X-Hop',
      'Proxy-Authenticate', 'Use-As-Dictionary',
    ];
    await gateway.copy(player, (_request, response) => {
      for (const name of removed) response.setHeader(name, 'x');
      response.setHeader('Connection', 'close, X-Hop');
      response.setHeader('Cache-Control', 'public, max-age=9999');
      response.setHeader('X-Debug', 'kept');
      response.writeHead(302, 'Chosen by the copy', { Location: '/login', 'Content-Type': 'text/plain' }).end('body');
    });
    const response = await gateway.get('/', await gateway.enter(player));
    for (const name of removed) expect(response.headers.get(name), name).not.toBe('x');
    expect(Object.fromEntries(response.headers)).toMatchObject({
      'cache-control': 'no-store', 'x-debug': 'kept', location: '/login', 'content-type': 'text/plain',
    });
    expect([response.status, response.statusText, await response.text()]).toEqual([302, 'Found', 'body']);
  });

  it('gets answers without a body', async () => {
    await gateway.copy(player, (request, response) => {
      if (request.method === 'HEAD') response.writeHead(200, { 'Content-Length': 5 }).end();
      else response.writeHead(204).end();
    });
    const cookie = await gateway.enter(player);
    const head = await gateway.get('/', cookie, { method: 'HEAD' });
    expect([head.status, head.headers.get('content-length')]).toEqual([200, '5']);
    expect((await gateway.get('/', cookie)).status).toBe(204);
  });
});

describe('friendly pages', () => {
  const expectPage = async (response: Response, status: number, text: string) => {
    expect(response.status).toBe(status);
    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(response.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(response.headers.get('cache-control')).toBe('no-store');
    const html = await response.text();
    expect(html).toContain(text);
    expect(html).toContain(`href="${PLATFORM}"`);
    for (const id of Object.values(player)) expect(html).not.toContain(id);
  };

  it('asks for sign-in without a session', async () => {
    await expectPage(await gateway.get('/'), 401, 'Please enter again');
    await expectPage(await gateway.get('/', `${COOKIE}=${'a'.repeat(43)}`), 401, 'Please enter again');
  });

  it('shows a friendly page when the copy is asleep or missing', async () => {
    const cookie = await gateway.enter(player);
    await expectPage(await gateway.get('/track', cookie), 503, 'asleep');
    // A copy that was stopped leaves its socket file behind.
    await gateway.hostile(player, () => {});
    await gateway.close();
    gateway = await startGateway();
    await mkdir(join(gateway.socketsDir, player.copyId));
    await expectPage(await gateway.get('/track', await gateway.enter(player)), 503, 'asleep');
  });

  it('refuses a socket path that is not a real socket', async () => {
    const [victim, linkedFolder, plainFile] = [makePlayer(), makePlayer(), makePlayer()];
    const received = await gateway.copy(victim);
    const folder = (from: Player) => join(gateway.socketsDir, from.copyId);
    await mkdir(folder(player));
    await symlink(join(folder(victim), 'web.sock'), join(folder(player), 'web.sock'));
    await symlink(folder(victim), folder(linkedFolder));
    await mkdir(folder(plainFile));
    await writeFile(join(folder(plainFile), 'web.sock'), '');
    for (const from of [player, linkedFolder, plainFile]) {
      expect((await gateway.get('/', await gateway.enter(from))).status).toBe(502);
    }
    expect(received).toEqual([]);
  });

  it('escapes the platform address', async () => {
    await restart({ platformUrl: 'https://platform.example/?a="><script>&b=1' });
    expect(await (await gateway.get('/')).text()).toContain('href="https://platform.example/?a=&#34;&#62;&#60;script&#62;&#38;b=1"');
  });
});

describe('unexpected errors', () => {
  /** Without the rights of root, which may open everything. */
  async function asNobody(task: () => Promise<void>) {
    process.seteuid!(65_534);
    try {
      await task();
    } finally {
      process.seteuid!(0);
    }
  }
  const lastEntry = () => vi.waitFor(() => {
    expect(gateway.log.at(-1)).toMatchObject({ method: 'GET' });
    return gateway.log.at(-1)!;
  });

  it.each([
    ['folder', 500],
    ['socket', 502],
  ])('does not call a copy asleep when the gateway may not use its %s', async (kind, status) => {
    await gateway.copy(player);
    const cookie = await gateway.enter(player);
    const folder = join(gateway.socketsDir, player.copyId);
    await chmod(gateway.socketsDir, 0o755);
    await chmod(folder, kind === 'folder' ? 0o700 : 0o755);
    await chmod(join(folder, 'web.sock'), 0o600);
    await asNobody(async () => {
      const response = await gateway.get('/secret', cookie);
      expect(response.status).toBe(status);
      expect(await response.text()).not.toMatch(/asleep|EACCES|web\.sock/);
    });
    expect(await lastEntry()).toEqual({
      time: expect.any(String), copyId: player.copyId, method: 'GET', status, durationMs: expect.any(Number), reason: 'EACCES',
    });
  });

  it.each<[string, (socket: Socket) => void, string]>([
    ['headers without an end', (s) => s.write(OK + 'a: b\r\n'.repeat(100_000)), 'HPE_HEADER_OVERFLOW'],
    ['a 1xx answer', (s) => s.write('HTTP/1.1 103 X\r\n\r\n'), 'UNEXPECTED_1XX'],
    ['half an answer', (s) => s.end(`${OK}Content-Length: 9\r\n\r\nabc`), 'ECONNRESET'],
  ])('logs a safe reason for %s', async (_name, answer, reason) => {
    await gateway.hostile(player, answer);
    await gateway.get('/secret', await gateway.enter(player)).then((response) => response.text()).catch(() => {});
    expect(await lastEntry()).toMatchObject({ reason });
  });

  it('logs why a path without a real socket was refused', async () => {
    await mkdir(join(gateway.socketsDir, player.copyId));
    await symlink('/etc/passwd', join(gateway.socketsDir, player.copyId, 'web.sock'));
    expect((await gateway.get('/', await gateway.enter(player))).status).toBe(502);
    expect(await lastEntry()).toMatchObject({ reason: 'NOT_A_SOCKET' });
  });
});

describe('limits', () => {
  /** How many of the requests, sent one after another, are served. */
  const served = async (cookies: string[], times: number) => {
    let count = 0;
    for (let n = 0; n < times; n++) {
      if ((await gateway.get('/', cookies[n % cookies.length])).status === 200) count++;
    }
    return count;
  };

  it('limits a team to 20 a second without slowing another team', async () => {
    const other = makePlayer();
    await gateway.copy(player);
    await gateway.copy(other);
    const own = [await gateway.enter(player), await gateway.enter(player)]; // a second session gains nothing
    const outsider = await gateway.enter(other);
    vi.useFakeTimers({ toFake: ['performance'] });
    expect(await served(own, 70)).toBe(60); // also when the player is alone in the team
    const refused = await gateway.get('/', own[0]);
    expect(refused.status).toBe(429);
    expect(refused.headers.get('retry-after')).toBe('1');
    expect(await refused.text()).toContain('Too many requests');
    expect(await served([outsider], 10)).toBe(10);
    vi.advanceTimersByTime(1_000);
    expect(await served(own, 30)).toBe(20);
  });

  it('leaves a part for teammates who are active, and gives it back when they go quiet', async () => {
    const mate = makePlayer({ ...player, userId: randomUUID() });
    await gateway.copy(player);
    const own = [await gateway.enter(player), await gateway.enter(player)];
    const others = [await gateway.enter(mate)];
    vi.useFakeTimers({ toFake: ['performance'] });
    expect(await served(others, 1)).toBe(1);
    expect(await served(own, 70)).toBe(45);
    expect(await served(others, 70)).toBe(14); // the rest of the team's 60
    vi.advanceTimersByTime(1_000);
    expect(await served(own, 30)).toBe(15);
    expect(await served(others, 30)).toBe(5);
    vi.advanceTimersByTime(10_000);
    expect(await served(own, 70)).toBe(60);
  });

  it('does not let a player who was alone shut out a teammate who arrives', async () => {
    const mate = makePlayer({ ...player, userId: randomUUID() });
    await gateway.copy(player);
    const [own, others] = [[await gateway.enter(player)], [await gateway.enter(mate)]];
    vi.useFakeTimers({ toFake: ['performance'] });
    expect(await served(own, 70)).toBe(60);
    expect(await served(others, 1)).toBe(0); // refused, but known to be there
    vi.advanceTimersByTime(1_000);
    expect(await served(own, 30)).toBe(15);
    expect(await served(others, 30)).toBe(5);
  });

  it('keeps stuck requests of one team from holding up others', async () => {
    await limits({ playerAtOnce: 2, copyAtOnce: 3, stallMs: 400 });
    const [mate, other] = [makePlayer({ ...player, userId: randomUUID() }), makePlayer()];
    await gateway.hostile(player, () => {});
    await gateway.copy(other);
    const cookies = [await gateway.enter(player), await gateway.enter(mate)];
    const outsider = await gateway.enter(other);
    const ask = (cookie: string) => gateway.get('/', cookie).then((response) => response.status);
    const stuck = [0, 0, 0, 1, 1].map((n) => ask(cookies[n]!));
    expect(await ask(outsider)).toBe(200);
    expect((await Promise.all(stuck)).sort()).toEqual([429, 429, 504, 504, 504]);
    expect(await ask(cookies[0]!)).toBe(504); // the places are free again
  });

  it('gives up after 10 seconds when a copy hangs', async () => {
    expect(DEFAULT_LIMITS).toMatchObject({ stallMs: 10_000, totalMs: 60_000 });
    await limits({ stallMs: 300 });
    await gateway.hostile(player, () => {});
    const cookie = await gateway.enter(player);
    const started = performance.now();
    const response = await gateway.get('/', cookie);
    expect(response.status).toBe(504);
    expect(await response.text()).toContain('too long');
    expect(performance.now() - started).toBeGreaterThan(290);
    expect(performance.now() - started).toBeLessThan(1_500);
    await vi.waitFor(() => expect(gateway.open.size).toBe(0));
  });

  it('lets a slow answer finish while it makes progress', async () => {
    await limits({ stallMs: 300 });
    await gateway.copy(player, (_request, response) => {
      let part = 0;
      const timer = setInterval(() => {
        response.write(`${++part}`);
        if (part === 6) response.end(() => clearInterval(timer));
      }, 100);
    });
    expect(await (await gateway.get('/', await gateway.enter(player))).text()).toBe('123456');
  });

  it('closes connections that never finish a request', async () => {
    await limits({ requestHeadersMs: 300, requestMs: 600 });
    const cookie = await gateway.enter(player);
    await gateway.copy(player);
    const started = performance.now();
    await Promise.all([
      gateway.raw('', 5_000),
      gateway.raw('GET / HTTP/1.1\r\nHost: x\r\n', 5_000),
      gateway.raw(`POST / HTTP/1.1\r\nHost: x\r\nCookie: ${cookie}\r\nContent-Length: 9\r\n\r\nx`, 5_000),
      gateway.raw('POST /__gate/enter HTTP/1.1\r\nHost: x\r\nContent-Length: 9\r\n\r\nx', 5_000),
    ]);
    expect(performance.now() - started).toBeLessThan(3_000);
  });
});

describe('a hacked copy', () => {
  const repeat = (socket: Socket, text: string) => {
    const timer = setInterval(() => socket.write(text), 20);
    socket.on('close', () => clearInterval(timer));
  };

  it.each<[string, number, (socket: Socket) => void]>([
    ['switches protocols', 502, (s) => s.write('HTTP/1.1 101 X\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n')],
    ['switches protocols without naming one', 502, (s) => s.write('HTTP/1.1 101 X\r\n\r\n')],
    ['closes without an answer', 502, (s) => s.end()],
    ['sends headers slowly without an end', 504, (s) => { s.write(OK); repeat(s, 'a: b\r\n'); }],
    ['floods with headers', 502, (s) => s.write(OK + 'a: b\r\n'.repeat(100_000))],
    ['repeats 100', 502, (s) => repeat(s, 'HTTP/1.1 100 Continue\r\n\r\n')],
    ['repeats 103', 502, (s) => repeat(s, 'HTTP/1.1 103 Early Hints\r\nSet-Cookie: a=b\r\n\r\n')],
    ['sends a broken status line', 502, (s) => s.write('HTTP/1.1 abc\r\n\r\n')],
    ['sends status 999', 502, (s) => s.write('HTTP/1.1 999 X\r\nContent-Length: 0\r\n\r\n')],
    ['sends no HTTP', 502, (s) => s.write('hello\r\n\r\n')],
    ['sends a control character', 502, (s) => s.write(`${OK}X-A: a\u0001b\r\nContent-Length: 0\r\n\r\n`)],
    ['sends both lengths', 502, (s) => s.write(`${OK}Content-Length: 3\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n`)],
    ['announces too large a body', 502, (s) => s.write(`${OK}Content-Length: 99999999999\r\n\r\n`)],
  ])('gets a friendly page shown when it %s', async (_name, status, answer) => {
    await limits({ stallMs: 300 });
    await gateway.hostile(player, answer);
    const response = await gateway.get('/', await gateway.enter(player));
    expect(response.status).toBe(status);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(await response.text()).toContain(`href="${PLATFORM}"`);
    await vi.waitFor(() => expect(gateway.open.size).toBe(0));
  });

  it.each<[string, (socket: Socket) => void]>([
    ['stalls in the body', (s) => s.write(`${OK}Content-Length: 9\r\n\r\nabc`)],
    ['closes early', (s) => s.end(`${OK}Content-Length: 9\r\n\r\nabc`)],
    ['closes in the middle of a chunk', (s) => s.end(`${OK}Transfer-Encoding: chunked\r\n\r\n9\r\nabc`)],
    ['sends a slow body without an end', (s) => { s.write(`${OK}\r\n`); repeat(s, 'x'); }],
    ['sends a fast body without an end', (s) => {
      s.write(`${OK}\r\n`);
      const more = () => { while (!s.destroyed && s.write('x'.repeat(64 * 1024))); };
      s.on('drain', more);
      more();
    }],
  ])('has its answer cut off when it %s', async (_name, answer) => {
    await limits({ stallMs: 300, totalMs: 700, responseBytes: 1024 * 1024 });
    await gateway.hostile(player, answer);
    const started = performance.now();
    const response = await gateway.get('/', await gateway.enter(player));
    await expect(response.text()).rejects.toThrow(); // visibly incomplete, not a shorter page
    expect(performance.now() - started).toBeLessThan(2_000);
    await vi.waitFor(() => expect(gateway.open.size).toBe(0));
  });

  it('cannot answer the next request of the same browser', async () => {
    const other = makePlayer();
    await gateway.hostile(player, (s) => s.write(`${OK}Content-Length: 2\r\n\r\nok${OK}Content-Length: 4\r\n\r\nevil`));
    await gateway.copy(other);
    const cookies = [await gateway.enter(player), await gateway.enter(other)];
    const line = (cookie: string, end = '') => `GET / HTTP/1.1\r\nHost: x\r\n${end}Cookie: ${cookie}\r\n\r\n`;
    const answer = await gateway.raw(line(cookies[0]!) + line(cookies[1]!, 'Connection: close\r\n'));
    expect(answer).not.toContain('evil');
    expect(answer).toContain(other.copyId);
  });
});

describe('ready and logs', () => {
  it('logs why it is not ready', async () => {
    await rm(gateway.socketsDir, { recursive: true });
    await gateway.get('/__gate/ready');
    await writeFile(gateway.socketsDir, '');
    const response = await gateway.get('/__gate/ready');
    expect([response.status, await response.text()]).toEqual([503, '']);
    await vi.waitFor(() => expect(gateway.log.map(({ reason }) => reason)).toEqual(['ENOENT', 'NOT_A_FOLDER']));
  });

  it('logs an unexpected fault in the pass check, but not a wrong pass', async () => {
    await restart({ publicKey: generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey });
    const pass = await newPass();
    expect((await gateway.submit(pass)).status).toBe(500);
    expect((await gateway.submit('wrong')).status).toBe(401);
    await vi.waitFor(() => expect(gateway.log).toHaveLength(2));
    expect(gateway.log.map(({ status, reason }) => [status, reason])).toEqual([[500, 'DOMException'], [401, undefined]]);
  });

  it('says that it is ready, and nothing else', async () => {
    const response = await gateway.get('/__gate/ready');
    expect([response.status, await response.text()]).toEqual([200, '']);
    expect((await gateway.get('/__gate/ready', '', { method: 'POST' })).status).toBe(405);
    await rm(gateway.socketsDir, { recursive: true });
    expect((await gateway.get('/__gate/ready')).status).toBe(503);
    await mkdir(gateway.socketsDir);
  });

  it('logs only the time, copy ID, method, status and duration', async () => {
    await gateway.copy(player);
    const pass = await newPass();
    const cookie = (await gateway.submit(pass)).headers.getSetCookie()[0]!.split(';')[0]!;
    await gateway.submit(pass);
    await gateway.get('/secret?q=secret', `${cookie}; s=secret`, { method: 'PUT', body: 'secret' });
    await vi.waitFor(() => expect(gateway.log).toHaveLength(3));
    const entry = { time: expect.stringMatching(/^\d{4}-.*Z$/), durationMs: expect.any(Number) };
    expect(gateway.log).toEqual([
      { ...entry, copyId: player.copyId, method: 'POST', status: 303 },
      { ...entry, copyId: null, method: 'POST', status: 401 },
      { ...entry, copyId: player.copyId, method: 'PUT', status: 200 },
    ]);
  });
});

describe('readConfig', async () => {
  const der = await crypto.subtle.exportKey('spki', publicKey);
  const key = Buffer.from(der).toString('base64');
  const good = { GATE_PUBLIC_KEY: key, SOCKETS_DIR: '/tmp', PLATFORM_URL: PLATFORM };

  it('has safe defaults', () =>
    expect(readConfig(good)).toEqual({
      publicKey: expect.objectContaining({ type: 'public', asymmetricKeyType: 'ed25519' }),
      socketsDir: '/tmp', platformUrl: PLATFORM, host: '127.0.0.1', port: 7002, insecureDev: false,
      proxies: expect.any(BlockList), controlSocket: undefined,
    }));

  it('reads the addresses of the proxy and the control socket', () => {
    const { proxies, controlSocket } = readConfig({
      ...good, GATE_PROXY_ADDRESSES: '192.0.2.1, 10.1.0.0/16,2001:db8::/32', GATE_CONTROL_SOCKET: '/control/gate.sock',
    });
    expect(controlSocket).toBe('/control/gate.sock');
    const known = (address: string) => proxies.check(address, address.includes(':') ? 'ipv6' : 'ipv4');
    expect(['192.0.2.1', '192.0.2.2', '10.1.2.3', '10.2.0.1', '2001:db8::7', '2001:db9::1'].map(known))
      .toEqual([true, false, true, false, true, false]);
  });

  it('refuses a control socket among the sockets of the copies', () => {
    for (const path of ['/tmp/gate.sock', '/tmp/one/gate.sock', '/other/../tmp/gate.sock', '/tmp/..gate.sock']) {
      expect(() => readConfig({ ...good, GATE_CONTROL_SOCKET: path }), path).toThrow('GATE_CONTROL_SOCKET');
    }
    expect(readConfig({ ...good, GATE_CONTROL_SOCKET: '/tmp-control/gate.sock' }).controlSocket).toBeDefined();
  });

  it('trusts no proxy and opens no control socket when the settings are empty', () => {
    const { proxies, controlSocket } = readConfig({ ...good, GATE_PROXY_ADDRESSES: '', GATE_CONTROL_SOCKET: '' });
    expect([proxies.rules, controlSocket]).toEqual([[], undefined]);
  });

  it('reads every setting', () =>
    expect(readConfig({
      ...good, GATE_HOST: '0.0.0.0', GATE_PORT: '8080', GATE_INSECURE_DEV: '1', PLATFORM_URL: 'http://127.0.0.1:3000',
    })).toMatchObject({ host: '0.0.0.0', port: 8080, insecureDev: true, platformUrl: 'http://127.0.0.1:3000' }));

  it.each([
    ['GATE_PUBLIC_KEY', undefined], ['GATE_PUBLIC_KEY', ''], ['GATE_PUBLIC_KEY', 'abc'], ['GATE_PUBLIC_KEY', `${key}AAAA`],
    ['SOCKETS_DIR', undefined], ['SOCKETS_DIR', 'relative'], ['SOCKETS_DIR', '/does/not/exist'], ['SOCKETS_DIR', '/etc/passwd'],
    ['PLATFORM_URL', undefined], ['PLATFORM_URL', 'platform.example'], ['PLATFORM_URL', 'javascript:alert(1)'],
    ['PLATFORM_URL', 'http://platform.example'], ['PLATFORM_URL', 'https://user:pw@platform.example'],
    ['GATE_PORT', '0'], ['GATE_PORT', '70x'], ['GATE_PORT', '65536'], ['GATE_HOST', ''],
    ['GATE_INSECURE_DEV', 'yes'], ['GATE_CONTROL_SOCKET', 'gate.sock'],
    ['GATE_PROXY_ADDRESSES', 'proxy'], ['GATE_PROXY_ADDRESSES', '10.0.0.0/33'], ['GATE_PROXY_ADDRESSES', '10.0.0.0/'],
    ['GATE_PROXY_ADDRESSES', '10.0.0.0/8/8'], ['GATE_PROXY_ADDRESSES', '10.0.0.1,'],
  ])('refuses %s=%j', (name, value) => expect(() => readConfig({ ...good, [name]: value })).toThrow(name));

  it('refuses a private key and insecure development in production', async () => {
    const pair = await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true });
    const secret = Buffer.from(await crypto.subtle.exportKey('pkcs8', pair.privateKey)).toString('base64');
    expect(() => readConfig({ ...good, GATE_PUBLIC_KEY: secret })).toThrow('GATE_PUBLIC_KEY');
    expect(() => readConfig({ ...good, GATE_INSECURE_DEV: '1', NODE_ENV: 'production' })).toThrow('GATE_INSECURE_DEV');
  });
});

it('answers on a connection that stays open', async () => {
  await gateway.copy(player);
  const cookie = await gateway.enter(player);
  const line = `GET / HTTP/1.1\r\nHost: x\r\nCookie: ${cookie}\r\n\r\n`;
  const browser = request(`${gateway.address}/`, { headers: { cookie } }).end();
  await once(browser, 'response');
  const answer = await gateway.raw(line + line, 300);
  expect(answer.match(/HTTP\/1\.1 200 OK/g)).toHaveLength(2);
});
