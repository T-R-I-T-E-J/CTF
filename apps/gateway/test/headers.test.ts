import { describe, expect, it } from 'vitest';
import { checkAddress, isCookieAllowed, withoutGateCookies } from '../src/headers.ts';

describe('checkAddress', () => {
  it.each([
    '/', '/track?q=a%27b', '/a//b/../c', '/%2e%2e/etc/passwd', '/x%zz', '/gate', '/__gateway', '/a?next=/__gate/enter',
    '/\\x', '/100%25', '/caf%C3%A9',
  ])('allows %s', (url) => expect(() => checkAddress(url)).not.toThrow());

  it.each(['/__gate', '/__gate/', '/__gate/other', '/__gate/enter/'])('does not know %s', (url) =>
    expect(() => checkAddress(url)).toThrow(expect.objectContaining({ status: 404 })));

  it.each([
    '//__gate/enter', '/%5f%5fgate/enter', '/%255f_gate/enter', '/%25255f_gate/enter', '/__GATE/enter', '/./__gate/enter',
    '/x/../__gate/enter', '/x/%2e%2e/__gate/enter', '/x/..%2f__gate/enter', '/%2f__gate/enter', '\\__gate/enter',
    '/\\__gate\\enter', '/%5c__gate/enter', '/__gate%2fenter', '/__gate;x/enter', '/__gate%00/enter', '/__gate%20/enter',
    '/%c0%af__gate/enter', '/__gate?pass=x', '/__gate/enter?pass=x', '/__gate/ready?x', '/__gate#x', '/a#b',
    'http://gateway/__gate/enter', 'http://gateway/', '*', '', '/%25252525252541',
  ])('refuses %s', (url) => expect(() => checkAddress(url)).toThrow(expect.objectContaining({ status: 400 })));
});

describe('withoutGateCookies', () => {
  it.each([
    ['__Host-gate=a', ''],
    ['a=1; __Host-gate=s; b=2', 'a=1; b=2'],
    ['__Host-gate=s; a=1; __Host-gate=t', 'a=1'],
    ['a="x; __Host-gate=s; y"', 'a="x; y"'],
    ['__HOST-GATE = s;a=1', 'a=1'],
    ['gate-dev=s; __Host-gate; a=1', 'a=1'],
    ['a=1;b="q=r"; __Host-gateway=2', 'a=1;b="q=r"; __Host-gateway=2'],
  ])('turns %j into %j', (header, rest) => expect(withoutGateCookies(header)).toBe(rest));
});

describe('isCookieAllowed', () => {
  it.each(['session=abc; HttpOnly; Path=/; SameSite=Lax', 'a=', '__Host-gateway=1; Secure; Path=/', 'a=domain'])(
    'allows %j', (value) => expect(isCookieAllowed(value)).toBe(true));

  it.each([
    '__Host-gate=x; Secure; Path=/', '  __Host-gate =x', '\t__host-GATE=x', 'gate-dev=x', 'Gate-Dev=x; Path=/track',
    '=__Host-gate=x', '=gate-dev=x', 'gate-dev', '', ';', 'a=1; Domain=example.com', 'a=1;\tdomain = x', 'a=1; DOMAIN',
    'a\u0000=1', '\u0001__Host-gate=x',
  ])('refuses %j', (value) => expect(isCookieAllowed(value)).toBe(false));
});
