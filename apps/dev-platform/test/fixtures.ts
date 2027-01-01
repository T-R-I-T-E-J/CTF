import { once } from 'node:events';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { CopyState, EventAccess } from '@nexus/contracts';
import type { Controller } from '../src/copies.ts';
import { makeEvent } from '../src/event.ts';
import { createKeys, parseKeys } from '../src/keys.ts';
import { createPlatform, type LogEntry } from '../src/server.ts';

export const GATEWAY = 'http://127.0.0.1:8089';
export const keys = parseKeys(createKeys());
export const event = makeEvent('0f7b7b0a-6f0e-4c5e-9b1d-2f1f6c1f0a11', keys.flagMasterKey);
export const [falcon, otter] = event.teams as [(typeof event.teams)[0], (typeof event.teams)[0]];

/** Stands in for the controller. `state` is its next answer, and `calls` what it was asked. */
export class FakeController {
  state: CopyState = 'ready';
  error: Error | undefined;
  calls: string[] = [];
  delay: Promise<unknown> | undefined;
  /** What it was asked to open or close. */
  accesses: [eventId: string, access: EventAccess][] = [];

  async ensure({ copyId }: { copyId: string }) {
    return this.#answer('ensure', copyId);
  }
  async reset({ copyId }: { copyId: string }) {
    return this.#answer('reset', copyId);
  }
  async list() {
    if (this.error) throw this.error;
    return [{ copyId: falcon.copyId, state: this.state, lastActiveAt: null, memoryBytes: null }];
  }
  async check() {
    if (this.error) throw this.error;
  }
  async setAccess(eventId: string, access: EventAccess) {
    this.accesses.push([eventId, access]);
    if (this.error) throw this.error;
  }
  async #answer(action: string, copyId: string) {
    this.calls.push(`${action} ${event.teams.find((team) => team.copyId === copyId)?.slug}`);
    await this.delay;
    if (this.error) throw this.error;
    return this.state;
  }
}

/** The page on a free port. Requests carry the right Host and Origin unless changed. */
export async function startPage(controller: Controller) {
  const log: LogEntry[] = [];
  const clock = { now: Date.parse('2026-12-29T12:00:00Z') };
  const options = { event, controller, entryKey: keys.entryKey, gatewayUrl: GATEWAY, pageUrl: 'http://localhost' };
  const server = createPlatform({ ...options, now: () => clock.now, log: (entry) => log.push(entry) });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;

  async function send(method: string, path: string, headers: Record<string, string>, body?: string) {
    return new Promise<{ status: number; headers: Record<string, unknown>; text: string }>((resolve, reject) => {
      const sent = request({ host: '127.0.0.1', port, method, path, headers: { host: 'localhost', ...headers } });
      sent.on('error', reject);
      sent.on('response', async (response) => {
        const chunks: Buffer[] = [];
        for await (const chunk of response) chunks.push(chunk as Buffer);
        resolve({ status: response.statusCode!, headers: response.headers, text: Buffer.concat(chunks).toString() });
      });
      sent.end(body);
    });
  }
  return {
    log,
    clock,
    send,
    get: (path = '/', headers = {}) => send('GET', path, headers),
    post: (path: string, form: Record<string, string>, headers = {}) =>
      send(
        'POST',
        path,
        { origin: 'http://localhost', 'content-type': 'application/x-www-form-urlencoded', ...headers },
        new URLSearchParams(form).toString(),
      ),
    close: () => new Promise((done) => server.close(done)),
  };
}
