import type { ActivityItem, ActivityPage } from '@nexus/contracts';

const PAGE_ITEMS = 5_000;
const AREA = /^[a-z0-9-]{1,30}$/;
/** Could be the inside of a flag. */
const FLAG_BODY = /^[a-z2-7]{26}$/;

/** Remembers the latest requests to copies, numbered from 1. */
export class Activity {
  #size: number;
  /** A ring: item number n is at n % size. */
  #items: ActivityItem[] = [];
  #lastSeq = 0;
  #lastActive = new Map<string, string>();

  constructor(size = 50_000) {
    this.#size = size;
  }

  add(item: Omit<ActivityItem, 'seq'>): void {
    const seq = ++this.#lastSeq;
    this.#items[seq % this.#size] = { seq, ...item };
    this.#lastActive.set(item.copyId, item.at);
  }

  /** The oldest items after that number, and the number to ask with next. Only the control knows the `boot`. */
  after(seq: number): Omit<ActivityPage, 'boot'> {
    const first = Math.max(seq, this.#lastSeq - this.#size) + 1;
    const last = Math.min(first + PAGE_ITEMS - 1, this.#lastSeq);
    const items: ActivityItem[] = [];
    for (let n = first; n <= last; n++) items.push(this.#items[n % this.#size]!);
    return { next: last, items };
  }

  /** When each copy was last used. */
  lastActive(): Record<string, string> {
    return Object.fromEntries(this.#lastActive);
  }
}

/** The first part of the path, `home` or `other`. Never more of the address, which could hold a flag. */
export function areaOf(url: string): string {
  const [path] = url.split('?', 1) as [string];
  if (path === '/') return 'home';
  const first = path.split('/', 2)[1] ?? '';
  return AREA.test(first) && !FLAG_BODY.test(first) ? first : 'other';
}
