import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Access } from '../../gateway/src/access.ts';
import { Activity } from '../../gateway/src/activity.ts';
import { createControl } from '../../gateway/src/control.ts';
import { Sessions } from '../../gateway/src/sessions.ts';
import { GateClient } from '../src/gate.ts';

const [eventId, teamId, userId, copyId] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
const boot = randomUUID();
const at = '2026-12-31T10:00:00.000Z';
const open = { open: true, alwaysTeams: [] };
const unreachable = { code: 'gate_unreachable', message: 'gate_unreachable' };

let folder: string;
let gate: GateClient;
const servers: Server[] = [];
const connections = new Set<Socket>();

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'nexus-'));
  gate = new GateClient(join(folder, 'gate.sock'));
});
afterEach(async () => {
  for (const connection of connections) connection.destroy();
  for (const server of servers.splice(0)) server.close();
  await rm(folder, { recursive: true });
});

async function listen(server: Server, name = 'gate.sock') {
  servers.push(server);
  server.on('connection', (connection: Socket) => {
    connections.add(connection);
    connection.on('error', () => {}).on('close', () => connections.delete(connection));
  });
  server.listen(join(folder, name));
  await once(server, 'listening');
}

/** A gateway that answers each request with exactly this. */
const answerWith = (answer: (connection: Socket) => void) =>
  listen(createServer((connection) => connection.once('data', () => answer(connection))));
const http = (body: string, status = '200 OK') => `HTTP/1.1 ${status}\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;

describe('with the real control of the gateway', () => {
  const started = new Date(Date.now() - 3_600_000);
  let access: Access;
  let activity: Activity;
  let sessions: Sessions;
  beforeEach(async () => {
    [access, activity, sessions] = [new Access(started), new Activity(), new Sessions()];
    await listen(createControl({ access, activity, sessions, boot }));
  });

  it('opens and closes an event, and revokes a player', async () => {
    const pass = { jti: randomUUID(), eventId, teamId, userId, copyId, iat: Math.floor(Date.now() / 1000) - 60, exp: 0 };
    await gate.setAccess(eventId, open);
    expect([access.allows(pass), access.isStale(pass)]).toEqual([true, false]);
    await gate.revoke(userId);
    expect(access.isStale(pass)).toBe(true);
    await gate.setAccess(eventId, { open: false, alwaysTeams: [] });
    expect(access.allows(pass)).toBe(false);
  });

  it('reads activity and state', async () => {
    const item = { at, copyId, userId, method: 'GET', area: 'home', status: 200 };
    activity.add(item);
    activity.add(item);
    expect(await gate.activity(1)).toEqual({ boot, next: 2, items: [{ seq: 2, ...item }] });
    expect(await gate.state()).toEqual({ boot, lastActive: { [copyId]: at } });
  });

  it('reads the largest page that a gateway gives', async () => {
    const item = { at, copyId, userId, method: 'OPTIONS', area: 'a'.repeat(30), status: 200 };
    for (let number = 0; number < 6_000; number++) activity.add(item);
    const { next, items } = await gate.activity(0);
    expect([next, items.length]).toEqual([5_000, 5_000]);
  });
});

describe('gate_unreachable', () => {
  it('when there is no gateway', async () => {
    for (const call of [gate.setAccess(eventId, open), gate.revoke(userId), gate.activity(0), gate.state()]) {
      await expect(call).rejects.toMatchObject(unreachable);
    }
  });

  it('within 3 seconds when the gateway hangs', async () => {
    const ways: Record<string, (connection: Socket) => void> = {
      silent: () => {},
      'stuck in the headers': (connection) => connection.write('HTTP/1.1 200 OK\r\n'),
      'stuck in the body': (connection) => connection.write(http('{"boot":"one"}').slice(0, -3)),
      // Always some progress, so a limit for silence alone would never end it.
      'a byte now and then': (connection) => {
        connection.write('HTTP/1.1 200 OK\r\nContent-Length: 1000\r\n\r\n');
        const timer = setInterval(() => connection.write(' '), 200);
        connection.once('close', () => clearInterval(timer));
      },
    };
    await Promise.all(Object.entries(ways).map(async ([name, answer], number) => {
      await listen(createServer((connection) => connection.once('data', () => answer(connection))), `${number}.sock`);
      const started = performance.now();
      await expect(new GateClient(join(folder, `${number}.sock`)).state(), name).rejects.toMatchObject(unreachable);
      const took = performance.now() - started;
      expect(took, name).toBeGreaterThan(2_900);
      expect(took, name).toBeLessThan(3_500);
    }));
    await vi.waitFor(() => expect(connections.size).toBe(0)); // the client has closed them
  }, 10_000);

  it.each([
    ['an error', http('', '500 Internal Server Error')],
    ['another good status', http('{}', '201 Created')],
    ['no JSON', http('secret-text')],
    ['JSON of another form', http(JSON.stringify({ boot, next: 0, items: [], lastActive: {}, more: 'secret-text' }))],
    ['a cut answer', 'HTTP/1.1 200 OK\r\nContent-Length: 99\r\n\r\n{'],
    ['another protocol', 'secret-text\r\n\r\n'],
    ['an upgrade', 'HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n'],
  ])('when the gateway sends %s', async (_name, answer) => {
    await answerWith((connection) => connection.end(answer));
    const calls = [gate.setAccess(eventId, open), gate.revoke(userId), gate.activity(0), gate.state()];
    await Promise.all(calls.map((call) => expect(call).rejects.toMatchObject(unreachable)));
  });

  it('when the answer never ends, without reading all of it', async () => {
    let sent = 0;
    await answerWith((connection) => {
      connection.write('HTTP/1.1 200 OK\r\n\r\n');
      const part = Buffer.alloc(64 * 1024, ' ');
      const more = () => {
        while (!connection.destroyed && connection.write(part)) sent += part.length;
      };
      connection.on('drain', more);
      more();
    });
    const started = performance.now();
    await expect(gate.activity(0)).rejects.toMatchObject(unreachable);
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(sent).toBeLessThan(8 * 1024 * 1024);
  });
});
