// The translation between a tool call's flat shape and the stored records. What
// matters is that get -> edit -> save needs no translation by the caller: a
// flow read with get_flow and passed straight back to save_flow is the same flow.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  authFromMcp, collectionAuthFromMcp, collectionAuthOut, flowOut, inlineFromMcp, stepsFromMcp,
} from './shape.ts';
import type { Flow, StepInput } from '../server/types.ts';

const stored: Flow = {
  id: 'f1',
  name: 'Users',
  description: '',
  folderId: null,
  environmentId: null,
  vars: [],
  shell: { session: true, cwd: '' },
  cookieJar: true,
  updatedAt: '',
  steps: [
    {
      id: 's1', name: 'login', mode: 'inline', collectionId: null, requestId: null,
      request: {
        method: 'POST', url: '{{base_url}}/login', headers: [{ key: 'X-A', value: '1', enabled: true }],
        params: [], bodyType: 'json', body: '{"u":"me"}', auth: { type: 'none' }, followRedirects: false,
      },
      command: '', cwd: '', enabled: true, always: false,
      retry: { times: 3, intervalMs: 500 },
      timeout: 5000,
      when: [{ var: 'token', op: 'missing', value: '' }],
      extract: [{ var: 'token', from: 'body', path: 'data.token' }],
      assert: [{ source: 'body', path: 'data.items', op: 'contains', value: '{"id":7}' }],
      script: '',
    },
    {
      id: 's2', name: 'check row', mode: 'shell', collectionId: null, requestId: null,
      command: 'psql -c "select 1"', cwd: '', enabled: false, always: true,
      when: [], extract: [], assert: [{ source: 'exit_code', op: 'eq', value: '0' }], script: 'x()',
    },
    {
      id: 's3', name: 'saved', mode: 'saved', collectionId: 'c1', requestId: 'r1',
      command: '', cwd: '', enabled: true, always: false,
      when: [], extract: [], assert: [], script: '', overrides: { body: '{}' },
    },
  ],
};

// What the store keeps of a step: the fields both sides agree on.
const essentials = (s: StepInput) => ({
  id: s.id, name: s.name, mode: s.mode, collectionId: s.collectionId, requestId: s.requestId,
  request: s.request, command: s.command, enabled: s.enabled, always: s.always,
  retry: s.retry, timeout: s.timeout, when: s.when, extract: s.extract, assert: s.assert,
  script: s.script, overrides: s.overrides,
});

test('a flow read with get_flow saves back unchanged', async (t) => {
  const out = await flowOut(stored);

  await t.test('says the flow keeps cookies, and each step its retry', () => {
    assert.equal(out.cookie_jar, true);
    assert.deepEqual(out.steps[0]!.retry, { times: 3, interval_ms: 500 });
    assert.equal(out.steps[0]!.inline!.follow_redirects, false);
  });

  await t.test('every step round-trips', () => {
    const back = stepsFromMcp(out.steps);
    assert.deepEqual(back.map(essentials), stored.steps.map(essentials));
  });
});

test('stepsFromMcp', async (t) => {
  await t.test('infers the mode from what the step carries', () => {
    const [a, b] = stepsFromMcp([{ inline: { url: '/x' } }, { command: 'ls' }]);
    assert.equal(a!.mode, 'inline');
    assert.equal(b!.mode, 'shell');
  });

  await t.test('defaults a retry interval to a second', () => {
    const [a] = stepsFromMcp([{ command: 'ls', retry: { times: 2 } }]);
    assert.deepEqual(a!.retry, { times: 2, intervalMs: 1000 });
  });

  await t.test('names the step that cannot run in the mode it gives', () => {
    assert.throws(() => stepsFromMcp([{ name: 'x', mode: 'saved' }]), /Step 1 \("x"\) needs collection_id/);
    assert.throws(() => stepsFromMcp([{ command: 'ls' }, { mode: 'shell' }]), /Step 2 is a shell step/);
  });
});

test('auth', async (t) => {
  await t.test('keeps only the fields of the chosen type', () => {
    assert.deepEqual(authFromMcp({ type: 'basic', username: 'u', password: 'p', token: 'stale' }),
      { type: 'basic', username: 'u', password: 'p' });
    assert.deepEqual(authFromMcp({ type: 'none', token: 'stale' }), { type: 'none' });
    assert.deepEqual(inlineFromMcp({ url: '/x', auth: { type: 'bearer', token: 't' } }).auth,
      { type: 'bearer', token: 't' });
  });

  await t.test('a collection default round-trips, and off is off', () => {
    const bearer = { type: 'bearer' as const, token: '{{token}}' };
    assert.deepEqual(collectionAuthOut(collectionAuthFromMcp(bearer)), bearer);
    assert.equal(collectionAuthFromMcp({ type: 'none' }), '');
    assert.equal(collectionAuthOut(''), null);
  });

  await t.test('reads the legacy raw header as the apikey it amounts to', () => {
    assert.deepEqual(collectionAuthOut('Bearer abc'), { type: 'apikey', header: 'Authorization', value: 'Bearer abc' });
  });
});
