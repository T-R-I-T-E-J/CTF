import { lstatSync, unlinkSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server as HttpServer } from 'node:http';
import type { Server } from 'node:net';
import { entryPassSchema, gateAccessSchema } from '@nexus/contracts';
import type { Access } from './access.ts';
import type { Activity } from './activity.ts';
import { readBody } from './body.ts';
import { Refused } from './pages.ts';
import type { Sessions } from './sessions.ts';

const MAX_BODY = 64 * 1024;

/** In lower case, as in every pass. Otherwise an ID in capitals would close or revoke nothing. */
const id = entryPassSchema.shape.userId.toLowerCase();
const accessSchema = gateAccessSchema.extend({ alwaysTeams: id.array() });
const revokeSchema = entryPassSchema.pick({ userId: true }).extend({ userId: id });

export interface ControlParts {
  access: Access;
  activity: Activity;
  sessions: Sessions;
  /** Differs after each start, because activity and sessions begin again. */
  boot: string;
}

/** The private listener for the controller. It asks for no password: only the controller can reach its socket. */
export function createControl({ access, activity, sessions, boot }: ControlParts): HttpServer {
  /** Returns the content of the answer, or nothing for 204. */
  async function answer(request: IncomingMessage): Promise<object | undefined> {
    const [path, query = ''] = request.url!.split('?', 2) as [string, string?];
    const eventId = /^\/access\/([^/]+)$/.exec(path)?.[1];
    if (eventId !== undefined) {
      expectMethod(request, 'PUT');
      return setAccess(parse(id, eventId), parse(accessSchema, await readJson(request)));
    }
    switch (path) {
      case '/revoke':
        expectMethod(request, 'POST');
        return revoke(parse(revokeSchema, await readJson(request)).userId);
      case '/activity':
        expectMethod(request, 'GET');
        return { boot, ...activity.after(readAfter(query)) };
      case '/state':
        expectMethod(request, 'GET');
        return { boot, lastActive: activity.lastActive() };
      default:
        throw new Refused(404);
    }
  }

  function setAccess(eventId: string, wanted: Parameters<Access['set']>[1]): undefined {
    access.set(eventId, wanted);
    sessions.removeWhere((session) => session.eventId === eventId && !access.allows(session));
  }

  function revoke(userId: string): undefined {
    access.revoke(userId);
    sessions.removeWhere((session) => session.userId === userId);
  }

  return createServer(async (request, response) => {
    // An error of a connection that is already lost must not end the process.
    request.on('error', () => {});
    response.on('error', () => {});
    let status: number;
    let content: string | undefined;
    try {
      const result = await answer(request);
      status = result ? 200 : 204;
      content = result && JSON.stringify(result);
    } catch (error) {
      status = error instanceof Refused ? error.status : 500;
    }
    if (content !== undefined) response.setHeader('Content-Type', 'application/json');
    if (!request.complete) response.setHeader('Connection', 'close');
    response.writeHead(status).end(content);
  });
}

/** Listens on a socket file that only its owner can use, and replaces one that an earlier run left behind. */
export function listenPrivately(server: Server, path: string): void {
  if (lstatSync(path, { throwIfNoEntry: false })?.isSocket()) unlinkSync(path);
  // Node makes the file within listen(), so nobody else can connect at any moment.
  const before = process.umask(0o177);
  try {
    server.listen(path);
  } finally {
    process.umask(before);
  }
}

function expectMethod(request: IncomingMessage, method: string): void {
  if (request.method !== method) throw new Refused(405);
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const text = await readBody(request, MAX_BODY);
  try {
    return JSON.parse(text);
  } catch {
    throw new Refused(400);
  }
}

interface Schema<T> {
  safeParse(value: unknown): { success: true; data: T } | { success: false };
}
function parse<T>(schema: Schema<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new Refused(400);
  return result.data;
}

function readAfter(query: string): number {
  const [after, ...more] = new URLSearchParams(query).getAll('after');
  if (more.length > 0 || !/^\d{1,15}$/.test(after ?? '')) throw new Refused(400);
  return Number(after);
}
