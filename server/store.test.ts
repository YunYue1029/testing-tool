// The file store's own rules: which ids it will turn into a path, that only
// one environment is the default at a time, and that one bad file does not
// take a whole listing down.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// store.ts resolves DATA_DIR when it is first loaded, so point it at a scratch
// directory first. node:test runs each file in its own process, so this cannot
// leak into another test file.
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'testing-tool-store-'));
process.env.DATA_DIR = DATA_DIR;

// ESM hoists every static import above this file's own statements, so the
// scratch DATA_DIR set above would otherwise be assigned *after* store.ts had
// already resolved it. Importing dynamically keeps the ordering: env var
// first, store second.
const { ensureDirs, collections, environments, flows, runs, InvalidId } = await import('./store.ts');

test.before(async () => {
  await ensureDirs();
});

test.after(() => {
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
});

test('an id that could name a file outside its directory', async (t) => {
  const escaped = path.join(DATA_DIR, 'escaped.json');

  await t.test('reads as not found', async () => {
    assert.equal(await collections.get('../escaped'), null);
    assert.equal(await environments.get('a/b'), null);
    assert.equal(await flows.get('..'), null);
    assert.equal(await collections.update('../escaped', (c) => c), null);
  });

  await t.test('removes as not found', async () => {
    assert.equal(await collections.remove('../escaped'), false);
    assert.equal(await environments.remove('../escaped'), false);
    assert.equal(await flows.remove('../escaped'), false);
  });

  await t.test('is refused on save, with the status the API answers with', async () => {
    // An async wrapper, because the refusal is raised before any file work
    // starts and assert.rejects wants a promise either way.
    const refused = (err: unknown): boolean => {
      assert.ok(err instanceof InvalidId);
      assert.equal(err.status, 400);
      return true;
    };
    await assert.rejects(async () => collections.save({ id: '../escaped', name: 'x' }), refused);
    await assert.rejects(async () => environments.save({ id: '../escaped', name: 'x' }), refused);
    await assert.rejects(async () => flows.save({ id: '../escaped', name: 'x' }), refused);
    assert.equal(fs.existsSync(escaped), false);
  });

  await t.test('while the ids this tool makes, hyphens and underscores included, pass', async () => {
    await collections.save({ id: 'col-test_1', name: 'kept' });
    assert.equal((await collections.get('col-test_1'))!.name, 'kept');
    assert.equal(await collections.remove('col-test_1'), true);
  });
});

test('environments.save keeps one default at a time', async (t) => {
  const a = await environments.save({ id: 'env-a', name: 'a', isDefault: true });
  assert.equal(a.isDefault, true);

  await t.test('marking another unmarks the one that was', async () => {
    const b = await environments.save({ id: 'env-b', name: 'b', isDefault: true });
    assert.equal(b.isDefault, true);
    assert.equal((await environments.get('env-a'))!.isDefault, undefined);
    assert.equal((await environments.get('env-b'))!.isDefault, true);
  });

  await t.test('a save that says nothing about the flag keeps it', async () => {
    // The editor saves name and variables as they are typed and never
    // mentions the default.
    await environments.save({ id: 'env-b', name: 'b, renamed' });
    assert.equal((await environments.get('env-b'))!.isDefault, true);
    assert.equal((await environments.get('env-a'))!.isDefault, undefined);
  });
});

test('a corrupt file is skipped by the listing, and named', async (t) => {
  await flows.save({ id: 'flow-good', name: 'good' });
  fs.writeFileSync(path.join(DATA_DIR, 'flows', 'broken.json'), '{ "id": "broken", ');
  // Reported rather than silently dropped — but not to this test's output.
  const logged = t.mock.method(console, 'error', () => {});

  const list = await flows.list();
  assert.deepEqual(list.map((f) => f.id), ['flow-good']);
  assert.equal(logged.mock.callCount(), 1);
  assert.match(String(logged.mock.calls[0]!.arguments[0]), /broken\.json/);
});

test('a hand-edited file is read in the stored shape', async (t) => {
  const write = (dir: string, id: string, data: unknown) =>
    fs.writeFileSync(path.join(DATA_DIR, dir, `${id}.json`), JSON.stringify(data));

  await t.test('a collection missing its lists comes back with empty ones', async () => {
    write('collections', 'hand-col', { name: 'Hand', requests: [{ id: 'r1', name: 'x' }, 'junk', { name: 'no id' }] });
    const c = (await collections.get('hand-col'))!;
    assert.equal(c.id, 'hand-col');
    assert.deepEqual(c.folders, []);
    assert.deepEqual(c.requests.map((r) => r.id), ['r1']);
    assert.equal(c.baseUrl, '');
  });

  await t.test('environment values are read as strings, objects dropped', async () => {
    write('environments', 'hand-env', { name: 'Hand', variables: { port: 8000, on: true, nested: { a: 1 } } });
    const e = (await environments.get('hand-env'))!;
    assert.deepEqual(e.variables, { port: '8000', on: 'true' });
    assert.deepEqual(e.disabled, []);
  });

  await t.test('a step without an id gets one that holds still across reads', async () => {
    write('flows', 'hand-flow', { name: 'Hand', steps: [{ name: 'a' }, { id: 'kept', name: 'b' }] });
    const first = (await flows.get('hand-flow'))!;
    const second = (await flows.get('hand-flow'))!;
    assert.deepEqual(first.steps.map((s) => s.id), ['hand-flow-step1', 'kept']);
    assert.deepEqual(second.steps.map((s) => s.id), first.steps.map((s) => s.id));
    assert.equal(first.steps[0]!.mode, 'saved');
    assert.deepEqual(first.steps[0]!.assert, []);
  });

  await t.test('something that is not a record is left out of a listing', async () => {
    write('flows', 'not-a-flow', ['an', 'array']);
    assert.equal(await flows.get('not-a-flow'), null);
    const ids = (await flows.list()).map((f) => f.id);
    assert.ok(ids.includes('hand-flow'));
    assert.ok(!ids.includes('not-a-flow'));
  });

  await t.test('the legacy group label survives a read, for the migration to see', async () => {
    write('flows', 'grouped', { name: 'Old', group: 'Auth', steps: [] });
    assert.equal(((await flows.get('grouped')) as unknown as { group?: string }).group, 'Auth');
  });
});

test('a step retry is bounded on the way in', async () => {
  const f = await flows.save({
    name: 'retry',
    steps: [
      { name: 'a', retry: { times: 500, intervalMs: 999999 } },
      { name: 'b', retry: { times: 0, intervalMs: 10 } },
      { name: 'c', retry: { times: 2 } as never },
    ],
  });
  assert.deepEqual(f.steps.map((s) => s.retry), [
    { times: 100, intervalMs: 60000 }, undefined, { times: 2, intervalMs: 1000 },
  ]);
});

test('run history', async (t) => {
  const report = (n: number) => ({
    flowId: 'hist', name: 'h', ok: n % 2 === 0, startedAt: new Date(n * 1000).toISOString(),
    durationMs: n, vars: {}, steps: [{ id: 's', name: 's', always: false, ok: n % 2 === 0 }],
  });

  await t.test('keeps the last 20, newest first', async () => {
    let last;
    for (let n = 0; n < 22; n += 1) {
      last = await runs.save(report(n));
      // Run ids are time-based: two in the same millisecond would still sort,
      // but a pause keeps the order the test reads from unambiguous.
      await new Promise((r) => setTimeout(r, 2));
    }
    const list = await runs.list('hist');
    assert.equal(list.length, 20);
    assert.equal(list[0]!.runId, last!.runId);
    assert.equal(list[0]!.durationMs, 21);
    assert.equal(list[19]!.durationMs, 2);
    assert.equal(list[1]!.failed, 0);
    assert.equal(list[0]!.failed, 1);
  });

  await t.test('reads one back by id, and forgets all of them with the flow', async () => {
    const [first] = await runs.list('hist');
    assert.equal((await runs.get('hist', first!.runId))!.durationMs, 21);
    await runs.removeFor('hist');
    assert.deepEqual(await runs.list('hist'), []);
  });
});
