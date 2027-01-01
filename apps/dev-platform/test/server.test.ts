import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { text } from 'node:stream/consumers';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { entryPassSchema } from '@nexus/contracts';
import { ControllerClient, ControllerError } from '../src/copies.ts';
import { readConfig } from '../src/server.ts';
import { event, falcon, FakeController, GATEWAY, otter, startPage } from './fixtures.ts';

let controller: FakeController;
let page: Awaited<ReturnType<typeof startPage>>;
beforeEach(async () => {
  controller = new FakeController();
  page = await startPage(controller);
});
afterEach(() => page.close());

const passIn = (text: string) => /name="pass" value="([^"]+)"/.exec(text)?.[1];
const flagOf = (team: typeof falcon, code: string) => event.settingsFor(team).flags[code]!;

describe('the page', () => {
  it('shows both teams, their state, the leaderboard and that it is for development', async () => {
    const { status, text, headers } = await page.get();
    expect(status).toBe(200);
    for (const part of ['Falcon', 'Otter', 'Ready', 'Not started', 'Leaderboard', 'Alerts', 'no sign-in']) expect(text).toContain(part);
    expect(headers['set-cookie']).toBeUndefined();
    expect(headers['content-security-policy']).toContain("default-src 'none'");
  });
  it('escapes text', async () => expect((await page.get()).text).toContain('Someone else&#39;s parcel'));
  it('still opens when the controller does not answer', async () => {
    controller.error = new TypeError('fetch failed');
    const { status, text } = await page.get();
    expect(status).toBe(200);
    expect(text).toContain('Unknown');
    expect((await page.get('/health')).status).toBe(503);
  });
  it('says when a copy is being reset', async () => {
    controller.state = 'resetting';
    expect((await page.get()).text).toContain('Being reset');
  });
});

describe('its event', () => {
  const access = { open: true, alwaysTeams: [], maxCopies: 30, idleSleepMinutes: 30 };
  /** Another page, whose 10 seconds pass when the test says so. */
  async function startWithTimer(prepare = () => {}) {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    await page.close();
    controller = new FakeController();
    prepare();
    page = await startPage(controller);
  }
  afterEach(() => {
    vi.useRealTimers();
  });

  it('is opened at the start and every 10 seconds', async () => {
    await startWithTimer();
    expect(controller.accesses).toEqual([[event.eventId, access]]);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(controller.accesses).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(10_001);
    expect(controller.accesses).toEqual(Array(3).fill([event.eventId, access]));
    expect(page.log).toEqual([]);
    expect((await page.get('/health')).status).toBe(200);
  });

  it('is tried again after a failure, which is logged and does not stop the page', async () => {
    await startWithTimer(() => (controller.error = new ControllerError('gate_unreachable')));
    const entry = { time: expect.any(String), action: 'open_event', team: null };
    expect(page.log).toEqual([{ ...entry, result: 'gate_unreachable' }]);
    controller.error = new TypeError('fetch failed with secret-text');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(page.log.slice(1)).toEqual([{ ...entry, result: 'unavailable: TypeError' }]);
    controller.error = undefined;
    expect((await page.get()).status).toBe(200);
    expect((await page.get('/health')).status).toBe(503); // nobody could play yet
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await page.get('/health')).status).toBe(200);
    expect(page.log).toHaveLength(2);
  });

  it('is no longer opened after the page has stopped', async () => {
    await startWithTimer();
    await page.close();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(controller.accesses).toHaveLength(1);
    page = await startPage(controller); // for the shared close
  });

  it('needs a lab that is not degraded', async () => {
    const health = { status: 'ok', gateBoot: 'one', running: 0, maxCopies: 30, freeMemoryBytes: 1, faults: [], orphans: [] };
    let answer: object = health;
    const server = createServer((_request, response) => response.end(JSON.stringify(answer))).listen(0, '127.0.0.1');
    await once(server, 'listening');
    const client = new ControllerClient(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, 'token');
    try {
      await client.check();
      answer = { ...health, status: 'degraded' };
      await expect(client.check()).rejects.toMatchObject({ code: 'lab_degraded' });
    } finally {
      server.close();
    }
  });

  it('is opened through PUT /events/{id}/access', async () => {
    const received: unknown[] = [];
    let status = 204;
    const server = createServer(async (request, response) => {
      const { method, url, headers } = request;
      received.push([method, url, headers.authorization, JSON.parse(await text(request))]);
      response.writeHead(status).end(status === 204 ? undefined : '{"error":"gate_unreachable"}');
    }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    const client = new ControllerClient(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, 'token');
    try {
      await client.setAccess(event.eventId, access);
      expect(received).toEqual([['PUT', `/events/${event.eventId}/access`, 'Bearer token', access]]);
      status = 502;
      await expect(client.setAccess(event.eventId, access)).rejects.toMatchObject({ code: 'gate_unreachable' });
    } finally {
      server.close();
    }
  });
});

describe('forms', () => {
  it.each([{ origin: GATEWAY }, { origin: 'null' }, { origin: 'http://localhost:9' }])('refuses %j', async (headers) => {
    for (const path of ['/enter', '/submit', '/reset']) {
      expect((await page.post(path, { team: 'falcon', flag: 'x', sure: 'yes' }, headers)).status).toBe(403);
    }
    expect(controller.calls).toEqual([]);
  });
  it('refuses a post without an origin', async () => {
    const headers = { 'content-type': 'application/x-www-form-urlencoded' };
    expect((await page.send('POST', '/enter', headers, 'team=falcon')).status).toBe(403);
  });
  it('refuses another host name', async () => expect((await page.get('/', { host: 'evil.example' })).status).toBe(403));
  it('refuses an unknown team, a large form and a wrong type', async () => {
    expect((await page.post('/enter', { team: 'nobody' })).status).toBe(400);
    expect((await page.post('/submit', { team: 'falcon', flag: 'x'.repeat(5_000) })).status).toBe(413);
    expect((await page.post('/enter', { team: 'falcon' }, { 'content-type': 'text/plain' })).status).toBe(400);
  });
  it('knows no other address or method', async () => {
    expect((await page.get('/nothing')).status).toBe(404);
    expect((await page.get('/enter?team=falcon')).status).toBe(404);
    expect((await page.send('PUT', '/enter', {})).status).toBe(405);
  });
  it('leads home when the address of a form is opened', async () => {
    const { status, headers } = await page.get('/submit');
    expect([status, headers.location]).toEqual([303, '/']);
    expect(controller.calls).toEqual([]);
  });
});

describe('entering', () => {
  it('posts a pass for the right copy to the gateway and logs nothing of it', async () => {
    const { status, text, headers } = await page.post('/enter', { team: 'otter' });
    expect(status).toBe(200);
    expect(text).toContain(`<form method="post" action="${GATEWAY}/__gate/enter"`);
    const pass = passIn(text)!;
    const claims = JSON.parse(Buffer.from(pass.split('.')[1]!, 'base64url').toString());
    const { copyId, teamId } = entryPassSchema.parse((({ iss: _i, aud: _a, ...rest }) => rest)(claims));
    expect([copyId, teamId]).toEqual([otter.copyId, otter.teamId]);
    expect(headers['cache-control']).toBe('no-store');
    // With no-referrer or same-origin the browser would send "Origin: null", which the gateway refuses.
    expect(headers['referrer-policy']).toBe('strict-origin');
    expect(JSON.stringify(page.log)).not.toContain(pass.split('.')[2]);
    expect(page.log).toEqual([{ time: expect.any(String), action: 'enter', team: 'otter', result: 'ready' }]);
  });
  it('gives no pass when the controller says "failed" with a good HTTP answer', async () => {
    controller.state = 'failed';
    const { status, text } = await page.post('/enter', { team: 'falcon' });
    expect(status).toBe(503);
    expect(text).toContain('Your Nexus site could not start. Try again. If that does not help, press Reset or ask an organiser.');
    expect(passIn(text)).toBeUndefined();
  });
  it('gives no pass when the controller refuses, and logs only its code', async () => {
    controller.error = new ControllerError('image_missing');
    expect((await page.post('/enter', { team: 'falcon' })).status).toBe(503);
    expect(page.log[0]).toMatchObject({ result: 'image_missing' });
  });
  it('asks to try again when every place is in use', async () => {
    controller.error = new ControllerError('no_places');
    const { status, text } = await page.post('/enter', { team: 'falcon' });
    expect(status).toBe(503);
    expect(text).toContain('Try again.');
    expect(page.log[0]).toMatchObject({ result: 'no_places' });
  });
  it('builds a new copy at the first entry after a start, and wakes it later', async () => {
    controller.state = 'failed';
    await page.post('/enter', { team: 'falcon' });
    page.clock.now += 2_000;
    controller.state = 'ready';
    await page.post('/enter', { team: 'falcon' });
    page.clock.now += 2_000;
    await page.post('/enter', { team: 'falcon' });
    expect(controller.calls).toEqual(['reset falcon', 'reset falcon', 'ensure falcon']);
  });
  it('lets two teammates in at the same moment with one request to the controller', async () => {
    const answers = await Promise.all([1, 2].map(() => page.post('/enter', { team: 'falcon' })));
    const passes = answers.map(({ text }) => passIn(text));
    expect(new Set(passes).size).toBe(2);
    expect(controller.calls).toHaveLength(1);
  });
});

describe('resetting', () => {
  const sure = { team: 'falcon', sure: 'yes' };

  it('needs a confirmation', async () => {
    const { status, text } = await page.post('/reset', { team: 'falcon' });
    expect(status).toBe(400);
    expect(text).toContain('Tick the box');
    expect(controller.calls).toEqual([]);
  });
  it('happens once for a double click, and then once in five minutes', async () => {
    controller.delay = sleep(100);
    const answers = await Promise.all([page.post('/reset', sure), page.post('/reset', sure)]);
    expect(answers.map(({ status }) => status)).toEqual([200, 200]);
    page.clock.now += 60_000;
    const { status, text, headers } = await page.post('/reset', sure);
    expect(status).toBe(429);
    expect(headers['retry-after']).toBe('240');
    expect(text).toContain('Try again in 240 seconds');
    expect(controller.calls).toEqual(['reset falcon']);
    page.clock.now += 240_000;
    expect((await page.post('/reset', sure)).status).toBe(200);
  });
  it('may be repeated at once after a failure', async () => {
    controller.state = 'failed';
    expect((await page.post('/reset', sure)).status).toBe(503);
    controller.state = 'ready';
    expect((await page.post('/reset', sure)).status).toBe(200);
  });
  it('makes an entry wait for it', async () => {
    let finish = () => {};
    controller.delay = new Promise<void>((done) => (finish = done));
    const reset = page.post('/reset', sure);
    await expect.poll(() => controller.calls).toEqual(['reset falcon']);
    const entry = page.post('/enter', { team: 'falcon' });
    await sleep(50);
    expect(controller.calls).toEqual(['reset falcon']);
    finish();
    expect((await reset).status).toBe(200);
    expect(passIn((await entry).text)).toBeDefined();
    expect(controller.calls).toEqual(['reset falcon', 'ensure falcon']);
  });
});

describe('submitting', () => {
  const submit = (flag: string) => page.post('/submit', { team: 'falcon', flag });

  it('uses the agreed messages', async () => {
    expect((await submit(flagOf(falcon, 'C05'))).text).toContain('Correct. +200 points for Lost and found.');
    expect((await submit(flagOf(falcon, 'C05'))).text).toContain('Your team already solved Lost and found.');
    expect((await submit('hello')).text).toContain('Flags look like NEXUS{…}. Check that you copied all of it.');
  });
  it('tells a player nothing about another team\'s flag, but tells the organiser', async () => {
    const wrong = await submit(`NEXUS{${'a'.repeat(26)}}`);
    const other = await submit(flagOf(otter, 'C02'));
    const message = (text: string) => /<p role="status".*?<\/p>/.exec(text)?.[0];
    expect(message(other.text)).toContain('That flag is not correct.');
    expect([other.status, message(other.text)]).toEqual([wrong.status, message(wrong.text)]);
    expect(other.text).toContain('data-kind="other_team_flag"');
  });
  it('awards once for 50 simultaneous submissions', async () => {
    const answers = await Promise.all(Array.from({ length: 50 }, () => submit(flagOf(falcon, 'C05'))));
    const count = (part: string) => answers.filter(({ text }) => text.includes(part)).length;
    expect([count('Correct. +200'), count('already solved'), count('Too many attempts')]).toEqual([1, 9, 40]);
  });
  it('never shows or logs a submitted flag', async () => {
    const flag = flagOf(otter, 'C02');
    expect((await submit(flag)).text).not.toContain(flag);
    expect(JSON.stringify(page.log)).not.toContain(flag);
  });
});

describe('readConfig', () => {
  const env = { PAGE_URL: 'http://localhost:3000', GATEWAY_URL: GATEWAY, CONTROLLER_URL: 'http://c:7001', KEYS_FILE: '/none' };
  it('refuses one host name for page and gateway, because they would share cookies', () =>
    expect(() => readConfig({ ...env, GATEWAY_URL: 'http://localhost:8089' })).toThrow(/different host names/));
  it('refuses production, because there is no sign-in', () =>
    expect(() => readConfig({ ...env, NODE_ENV: 'production' })).toThrow(/production/));
});
