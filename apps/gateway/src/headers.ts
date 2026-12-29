import type { IncomingMessage } from 'node:http';
import { Refused } from './pages.ts';

export const COOKIE_NAME = '__Host-gate';
export const DEV_COOKIE_NAME = 'gate-dev';

const GATE_COOKIES = new Set([COOKIE_NAME.toLowerCase(), DEV_COOKIE_NAME]);
const MAX_DECODING = 4;
const ENCODED = /%([0-9a-f]{2})/gi;
/** Everything that some server might treat as the end of a folder name. */
const SEPARATORS = /[/\\;?#\x00-\x20\x7f-\xff]+/;

/** These describe one connection, or are set again by the gateway. */
const CONNECTION_HEADERS = new Set([
  'connection', 'content-length', 'expect', 'host', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade',
]);
/** What a server might believe about who is calling, or about what was asked for. */
const IDENTITY_HEADERS =
  /^(?:forwarded|via|remote-.*|true-client-ip|cf-.*|x-(?:auth|client|cluster|copy|event|forwarded|gate|host|http-host|nexus|original|real|remote|rewrite|session|team|url|user)(?:-.*)?)$/;

/**
 * What a copy may send. A list of the allowed headers, because many others reach beyond one page, to every team that
 * uses this address later (HSTS, Alt-Svc, NEL, Clear-Site-Data, CORS), and browsers keep adding new ones.
 */
const RESPONSE_HEADERS = new Set([
  'accept-ranges', 'allow', 'content-disposition', 'content-encoding', 'content-language', 'content-length',
  'content-range', 'content-security-policy', 'content-type', 'cross-origin-embedder-policy',
  'cross-origin-opener-policy', 'cross-origin-resource-policy', 'etag', 'last-modified', 'link', 'location',
  'permissions-policy', 'referrer-policy', 'refresh', 'retry-after', 'server', 'set-cookie', 'vary', 'www-authenticate',
]);
/** Challenges may use their own headers, except for those that command a proxy in front of the gateway. */
const CUSTOM_HEADER = /^x-(?!accel-|sendfile|lighttpd-|litespeed-)/;

/**
 * Refuses addresses that are not a plain path, or that any server could read as one of the gateway's own. Looks for
 * the reserved name in every place, so that it does not matter how a server treats dots and doubled slashes.
 */
export function checkAddress(url: string): void {
  if (!url.startsWith('/') || url.includes('#')) throw new Refused(400);
  const [path] = url.split('?', 1) as [string];
  let decoded = path;
  for (let round = 0; round < MAX_DECODING; round++) {
    decoded = decoded.replace(ENCODED, (_text, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
  }
  if (decoded.search(ENCODED) >= 0) throw new Refused(400);
  if (!decoded.toLowerCase().split(SEPARATORS).includes('__gate')) return;
  throw new Refused(/^\/__gate(?:\/|$)/.test(url) && url === decoded ? 404 : 400);
}

/** Headers for the copy, as names and values in turn. */
export function requestHeaders({ method, headers, rawHeaders }: IncomingMessage): string[] {
  const named = listedIn(headers.connection);
  const kept = pairs(rawHeaders).flatMap(([name, value]) => {
    const key = name.toLowerCase();
    // Python servers cannot tell X_Team from X-Team.
    if (CONNECTION_HEADERS.has(key) || IDENTITY_HEADERS.test(key) || key.includes('_') || named.has(key)) return [];
    if (key !== 'cookie') return [name, value];
    const cookies = withoutGateCookies(value);
    return cookies ? [name, cookies] : [];
  });
  return ['Host', 'nexus', 'Connection', 'close', ...bodyLength(method!, headers), ...kept];
}

/** States the length of the body in every case. Without it, the copy would read the body as a second request. */
function bodyLength(method: string, headers: IncomingMessage['headers']): string[] {
  if (headers['transfer-encoding'] !== undefined) return ['Transfer-Encoding', 'chunked'];
  if (headers['content-length'] !== undefined) return ['Content-Length', headers['content-length']];
  return ['POST', 'PUT', 'PATCH'].includes(method) ? ['Content-Length', '0'] : [];
}

/** Headers for the browser, as names and values in turn. */
export function responseHeaders({ headers, rawHeaders }: IncomingMessage): string[] {
  const named = listedIn(headers.connection);
  const kept = pairs(rawHeaders).filter(([name, value]) => {
    const key = name.toLowerCase();
    if (key === 'set-cookie') return isCookieAllowed(value);
    return (RESPONSE_HEADERS.has(key) || CUSTOM_HEADER.test(key)) && !named.has(key);
  });
  return ['Cache-Control', 'no-store', ...kept.flat()];
}

/** Changes nothing else, not even spaces. */
export function withoutGateCookies(header: string): string {
  return header.split(';').filter((cookie) => !GATE_COOKIES.has(nameIn(cookie))).join(';').trim();
}

/** Refuses the gateway's cookie in any spelling, cookies for other hosts, and whatever browsers read differently. */
export function isCookieAllowed(value: string): boolean {
  const [cookie, ...attributes] = value.split(';') as [string, ...string[]];
  const name = nameIn(cookie);
  // Browsers send "=__Host-gate=x" back as "__Host-gate=x".
  if (!cookie.includes('=') || name === '' || GATE_COOKIES.has(name)) return false;
  return !attributes.some((attribute) => nameIn(attribute) === 'domain') && !/[\x00-\x08\x0a-\x1f\x7f]/.test(value);
}

function nameIn(part: string): string {
  return part.split('=', 1)[0]!.trim().toLowerCase();
}

function listedIn(connection = ''): Set<string> {
  return new Set(connection.toLowerCase().split(',').map((name) => name.trim()));
}

function pairs(rawHeaders: string[]): [string, string][] {
  return Array.from({ length: rawHeaders.length / 2 }, (_, n) => [rawHeaders[2 * n]!, rawHeaders[2 * n + 1]!]);
}
