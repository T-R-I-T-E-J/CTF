import { constants } from 'node:fs';
import { lstat, open, type FileHandle } from 'node:fs/promises';
import { request as httpRequest, type ClientRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { requestHeaders, responseHeaders } from './headers.ts';
import type { Limits } from './limits.ts';
import { reasonFor, Refused } from './pages.ts';

/** Names a file without opening it for use. Linux only; Node has no name for it. */
const O_PATH = 0o10000000;
const MAX_HEADER = 16 * 1024;
/** The copy has never run, or was removed. */
const MISSING = ['ENOENT', 'ENOTDIR', 'ELOOP'];

/**
 * Sends a request to the copy whose socket is in the folder, and its answer to the browser. The copy may be hacked, so
 * its answer is trusted in nothing. Throws Refused when there is no usable answer; if the answer had already begun,
 * the browser's connection is closed instead, so that it cannot take a part for the whole. Calls `reached` once the
 * copy's socket has accepted the connection, which a sleeping copy never does.
 */
export async function forward(
  request: IncomingMessage,
  response: ServerResponse,
  folder: string,
  sessionEnded: AbortSignal,
  limits: Limits,
  reached: () => void,
): Promise<void> {
  if (Number(request.headers['content-length'] ?? 0) > limits.requestBytes) throw new Refused(413);
  const headers = requestHeaders(request);
  const socket = await openSocket(folder);
  const stop = new AbortController();
  const { signal } = stop;
  const tooSlow = () => stop.abort(new Refused(504));
  const total = setTimeout(tooSlow, limits.totalMs);
  const stall = setTimeout(tooSlow, limits.stallMs);
  const progress = () => void stall.refresh();
  const disconnected = () => stop.abort(new Refused(499));
  const signedOut = () => stop.abort(new Refused(401));
  response.once('close', disconnected);
  sessionEnded.addEventListener('abort', signedOut);
  let toCopy: ClientRequest | undefined;
  try {
    if (response.destroyed) throw new Refused(499);
    if (sessionEnded.aborted) throw new Refused(401);
    // This path leads to the file that was checked, even if the copy has replaced it since.
    const socketPath = `/proc/self/fd/${socket.fd}`;
    const { method, url: path } = request;
    // A new connection each time: whatever else the copy sends can never answer a later request.
    toCopy = httpRequest({ socketPath, method, path, headers, agent: false, maxHeaderSize: MAX_HEADER, signal });
    toCopy.once('socket', (connection) => connection.once('connect', reached));
    const answered = waitForAnswer(toCopy);
    upload(request, toCopy, limits.requestBytes, progress, () => stop.abort(new Refused(413)));
    const answer = await answered;
    progress();
    startAnswer(request, response, answer, limits.responseBytes);
    await pipeline(answer, (source) => limitSize(source, limits.responseBytes, progress), response, { signal });
  } catch (error) {
    throw signal.aborted ? signal.reason : refusalFor(error);
  } finally {
    clearTimeout(total);
    clearTimeout(stall);
    response.off('close', disconnected);
    sessionEnded.removeEventListener('abort', signedOut);
    toCopy?.destroy();
    await socket.close();
  }
}

/** Accepts only a real socket in a real folder. A link could lead into another team's copy. */
async function openSocket(folder: string): Promise<FileHandle> {
  let file: FileHandle | undefined;
  try {
    if (!(await lstat(folder)).isDirectory()) throw new Refused(502, { reason: 'NOT_A_FOLDER' });
    file = await open(join(folder, 'web.sock'), O_PATH | constants.O_NOFOLLOW);
    if (!(await file.stat()).isSocket()) throw new Refused(502, { reason: 'NOT_A_SOCKET' });
    return file;
  } catch (error) {
    await file?.close();
    if (error instanceof Refused) throw error;
    const reason = reasonFor(error);
    throw MISSING.includes(reason) ? new Refused(503) : new Refused(500, { reason });
  }
}

/** Resolves with the final headers. Copies are never asked for anything that needs a 1xx answer, so none is accepted. */
function waitForAnswer(toCopy: ClientRequest): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const unusable = (reason: string) => reject(new Refused(502, { reason }));
    toCopy.on('response', resolve);
    toCopy.on('information', () => unusable('UNEXPECTED_1XX'));
    toCopy.on('upgrade', (_answer, socket) => {
      socket.destroy(); // no longer belongs to the request
      unusable('UNEXPECTED_UPGRADE');
    });
    toCopy.on('error', reject); // also keeps later errors from ending the process
    toCopy.on('close', () => unusable('NO_ANSWER'));
  });
}

/** Not a pipeline: that would close the browser's connection on failure, and with it the friendly page. */
function upload(
  request: IncomingMessage,
  toCopy: ClientRequest,
  maxBytes: number,
  progress: () => void,
  tooLarge: () => void,
): void {
  let size = 0;
  request.on('data', (chunk: Buffer) => {
    if (toCopy.destroyed) return;
    progress();
    size += chunk.length;
    if (size > maxBytes) tooLarge();
    else if (!toCopy.write(chunk)) request.pause();
  });
  toCopy.on('drain', () => request.resume());
  request.on('end', () => {
    if (!toCopy.destroyed) toCopy.end();
  });
}

function startAnswer(request: IncomingMessage, response: ServerResponse, answer: IncomingMessage, maxBytes: number) {
  const status = answer.statusCode!;
  const tooLarge = request.method !== 'HEAD' && Number(answer.headers['content-length'] ?? 0) > maxBytes;
  if (status < 200 || status > 599) throw new Refused(502, { reason: 'BAD_STATUS' });
  if (tooLarge) throw new Refused(502, { reason: 'ANSWER_TOO_LARGE' });
  const close = request.complete ? [] : ['Connection', 'close'];
  response.writeHead(status, [...responseHeaders(answer), ...close]);
}

async function* limitSize(source: AsyncIterable<Buffer>, maxBytes: number, progress: () => void) {
  let size = 0;
  for await (const chunk of source) {
    progress();
    size += chunk.length;
    if (size > maxBytes) throw new Refused(502, { reason: 'ANSWER_TOO_LARGE' });
    yield chunk;
  }
}

function refusalFor(error: unknown): Refused {
  if (error instanceof Refused) return error;
  const reason = reasonFor(error);
  return reason === 'ECONNREFUSED' ? new Refused(503) : new Refused(502, { reason }); // refused: nothing listens
}
