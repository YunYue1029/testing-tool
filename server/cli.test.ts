// The CI runner's two pure parts: reading its command line and writing JUnit.
import test from 'node:test';
import assert from 'node:assert/strict';

import { junit, parseArgs } from './cli.ts';
import type { SuiteReport } from './types.ts';

test('parseArgs', async (t) => {
  await t.test('reads repeated flows and the rest', () => {
    assert.deepEqual(
      parseArgs(['--flow', 'a', '--flow', 'b', '--env', 'local', '--junit', 'out.xml']),
      { flows: ['a', 'b'], env: 'local', junit: 'out.xml' },
    );
  });

  await t.test('refuses a flag without its value, and an unknown one', () => {
    assert.throws(() => parseArgs(['--env']), /--env needs a value/);
    assert.throws(() => parseArgs(['--env', '--flow', 'x']), /--env needs a value/);
    assert.throws(() => parseArgs(['--nope']), /unknown argument/);
  });
});

test('junit', async (t) => {
  const suite: SuiteReport = {
    ok: false,
    startedAt: '2026-11-29T00:00:00.000Z',
    durationMs: 1500,
    flows: [{
      flowId: 'f1',
      name: 'Users <CRUD>',
      ok: false,
      startedAt: '2026-11-29T00:00:00.000Z',
      durationMs: 1500,
      vars: {},
      steps: [
        { id: 's1', name: 'create', always: false, ok: true, timeMs: 120 },
        {
          id: 's2', name: 'read', always: false, ok: false, timeMs: 30,
          assertions: [{ ok: false, detail: 'status expected eq "200", got 404' }],
        },
        { id: 's3', name: 'update', always: false, ok: true, skipped: 'an earlier step failed' },
      ],
    }],
  };
  const out = junit(suite);

  await t.test('writes one suite per flow with its counts', () => {
    assert.match(out, /<testsuite name="Users &lt;CRUD&gt;" tests="3" failures="1" skipped="1" time="1.500"/);
  });

  await t.test('carries why a step failed, escaped', () => {
    assert.match(out, /<failure message="status expected eq &quot;200&quot;, got 404">/);
  });

  await t.test('marks a skipped step as skipped, not passed', () => {
    assert.match(out, /name="update" time="0.000">\n\s+<skipped message="an earlier step failed"\/>/);
  });
});
