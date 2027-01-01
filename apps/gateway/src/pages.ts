import type { ServerResponse } from 'node:http';

const PAGES: Record<number | 'closed', [title: string, text: string]> = {
  400: ['Request refused', 'The gateway could not accept this request.'],
  401: ['Please enter again', 'You are not signed in here, or your entry has expired. Open Nexus again from the platform.'],
  403: ['Request refused', 'This request is not allowed here.'],
  404: ['Page not found', 'There is no such page.'],
  405: ['Request refused', 'This page cannot be used in this way.'],
  413: ['Request too large', 'A request may hold at most 2 MB.'],
  429: ['Too many requests', 'You or your team sent too many requests. Wait a moment, then try again.'],
  500: ['Something went wrong', 'The gateway had a problem. Please try again.'],
  502: ['Unusable answer', 'Your copy of Nexus gave an answer that cannot be shown. If this continues, reset it on the platform.'],
  503: ['Nexus is asleep', 'Your copy of Nexus is asleep or not ready. Return to the platform and enter again to wake it.'],
  504: ['No answer', 'Your copy of Nexus took too long to answer. Try again, or return to the platform.'],
  closed: ['Nexus is closed', 'Nexus is closed at the moment. Your work is saved.'],
};

interface RefusedDetails {
  retryAfter?: number;
  /** For the log, when something unexpected happened. A short code, never a message. */
  reason?: string;
  /** Another page than the usual one for the status. */
  page?: 'closed';
}

/** Why the gateway does not serve a request. */
export class Refused extends Error {
  readonly status: number;
  readonly retryAfter: number | undefined;
  readonly reason: string | undefined;
  readonly page: 'closed' | undefined;

  constructor(status: number, { retryAfter, reason, page }: RefusedDetails = {}) {
    super(`refused with ${status}`);
    this.status = status;
    this.retryAfter = retryAfter;
    this.reason = reason;
    this.page = page;
  }
}

/** The code or class of an unexpected error. Its message could hold a path or a secret. */
export function reasonFor(error: unknown): string {
  const { code } = Object(error) as { code?: unknown };
  if (typeof code === 'string' && /^[A-Z][A-Z\d_]*$/.test(code)) return code;
  return error instanceof Error ? error.constructor.name : 'unknown';
}

export interface PageOptions {
  platformUrl: string;
  /** Makes the browser open the start page by itself. */
  goHome: boolean;
}

export function writePage(response: ServerResponse, { status, retryAfter, page }: Refused, options: PageOptions): void {
  const [title, text] = PAGES[page ?? status]!;
  const refresh = options.goHome ? '<meta http-equiv="refresh" content="0; url=/">\n' : '';
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width">
${refresh}<title>${title}</title>
</head>
<body>
<h1>${title}</h1>
<p>${text}</p>
<p><a href="${escapeHtml(options.platformUrl)}">Return to the platform</a></p>
</body>
</html>
`;
  response.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(html),
    'Content-Security-Policy': "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'no-store',
    ...(retryAfter === undefined ? {} : { 'Retry-After': retryAfter }),
    // After a malformed request, nobody knows where the next one begins.
    ...(response.req.complete && status !== 400 ? {} : { Connection: 'close' }),
  });
  response.write(html);
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`);
}
