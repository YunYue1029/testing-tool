// Who may reach /api: this machine by name, and pages served from it — never a
// page elsewhere that pointed its own DNS name at 127.0.0.1.
import test from 'node:test';
import assert from 'node:assert/strict';

import { allowedRequest } from './guard.ts';

const ok = (host: string | undefined, origin?: string, bind = '127.0.0.1') =>
  allowedRequest(host, origin, bind).ok;

test('allowedRequest', async (t) => {
  await t.test('lets in loopback names, with or without a port', () => {
    assert.equal(ok('localhost:7620'), true);
    assert.equal(ok('127.0.0.1:7620'), true);
    assert.equal(ok('[::1]:7620'), true);
    assert.equal(ok('app.localhost:7621'), true);
  });

  await t.test('refuses a rebound DNS name, the whole point', () => {
    assert.equal(ok('evil.com:7620'), false);
    assert.equal(ok('evil.com:7620', 'http://evil.com:7620'), false);
    assert.equal(ok(undefined), false);
  });

  await t.test('lets the app itself call in, from the dev server or the build', () => {
    assert.equal(ok('localhost:7621', 'http://localhost:7621'), true);
    assert.equal(ok('127.0.0.1:7620', 'http://127.0.0.1:7620'), true);
  });

  await t.test('refuses a page elsewhere, and a sandboxed one', () => {
    assert.equal(ok('localhost:7620', 'https://evil.com'), false);
    assert.equal(ok('localhost:7620', 'null'), false);
  });

  await t.test('takes the address it was deliberately bound to', () => {
    assert.equal(ok('192.168.1.5:7620', 'http://192.168.1.5:7620', '192.168.1.5'), true);
    assert.equal(ok('192.168.1.6:7620', undefined, '192.168.1.5'), false);
  });

  await t.test('on a wildcard bind takes an IP or a .local name, never a DNS name', () => {
    assert.equal(ok('192.168.1.6:7620', undefined, '0.0.0.0'), true);
    assert.equal(ok('mymac.local:7620', 'http://mymac.local:7620', '0.0.0.0'), true);
    assert.equal(ok('evil.com:7620', 'http://evil.com:7620', '0.0.0.0'), false);
  });
});
