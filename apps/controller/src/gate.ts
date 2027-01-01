import { once } from 'node:events';
import { request, type IncomingMessage } from 'node:http';
import {
  activityPageSchema, gateStateSchema, type ActivityPage, type GateAccess, type GateState,
} from '@nexus/contracts';
import { ControllerError } from './docker.ts';

/** For the whole call, so that a gateway which stalls halfway cannot hold up anything. */
const LIMIT_MS = 3_000;
/** A full page of 5,000 requests takes about 1.2 MB. */
const MAX_ANSWER = 2 * 1024 * 1024;

/**
 * Commands the gateway through its private socket. Players' requests also reach the gateway, so its answers are checked,
 * and every failure becomes the same code: gate_unreachable.
 */
export class GateClient {
  #socketPath: string;

  constructor(socketPath: string) {
    this.#socketPath = socketPath;
  }

  async setAccess(eventId: string, access: GateAccess): Promise<void> {
    await this.#call('PUT', `/access/${eventId}`, 204, access);
  }

  /** Ends every visit of the player. */
  async revoke(userId: string): Promise<void> {
    await this.#call('POST', '/revoke', 204, { userId });
  }

  /** The requests after that number. */
  async activity(after: number): Promise<ActivityPage> {
    return parse(activityPageSchema, await this.#call('GET', `/activity?after=${after}`, 200));
  }

  async state(): Promise<GateState> {
    return parse(gateStateSchema, await this.#call('GET', '/state', 200));
  }

  async #call(method: string, path: string, wanted: number, body?: object): Promise<string> {
    const signal = AbortSignal.timeout(LIMIT_MS);
    const call = request({ socketPath: this.#socketPath, method, path, agent: false, signal });
    call.on('error', () => {}); // once() reports the first error; a later one must not end the process
    try {
      call.end(body && JSON.stringify(body));
      const [answer] = (await once(call, 'response', { signal })) as [IncomingMessage];
      if (answer.statusCode !== wanted) throw unreachable();
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of answer) {
        size += chunk.length;
        if (size > MAX_ANSWER) throw unreachable();
        chunks.push(chunk);
      }
      return Buffer.concat(chunks).toString();
    } catch {
      throw unreachable();
    } finally {
      call.destroy();
    }
  }
}

const unreachable = () => new ControllerError('gate_unreachable');

function parse<T>(schema: { parse(value: unknown): T }, text: string): T {
  try {
    return schema.parse(JSON.parse(text));
  } catch {
    throw unreachable();
  }
}
