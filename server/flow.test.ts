// The pure parts of a flow run: reading a value out of a response and deciding
// whether an assertion passed. runFlow itself is covered in flow.run.test.js.
import test from 'node:test';
import assert from 'node:assert/strict';

import { valueAt, readFrom, evalAssertion, pristineAssertion } from './flow.ts';
import type { Assertion, HttpResponse, Vars } from './types.ts';

const response = {
  status: 201,
  statusText: 'Created',
  time: 12,
  headers: { 'content-type': 'application/json', location: '/widgets/7' },
  cookies: { session: 'abc' },
  body: JSON.stringify({ data: { id: 7, items: [{ id: 'first' }] }, ok: true, note: null }),
  // Only what these tests read; size and bodyEncoding play no part.
} as unknown as HttpResponse;

test('valueAt', async (t) => {
  await t.test('walks a dotted path, array indexes included', () => {
    const obj = { data: { items: [{ id: 'first' }] } };
    assert.equal(valueAt(obj, 'data.items.0.id'), 'first');
  });

  await t.test('returns the whole object for an empty path', () => {
    const obj = { a: 1 };
    assert.equal(valueAt(obj, ''), obj);
  });

  await t.test('gives undefined rather than throwing on a dead end', () => {
    assert.equal(valueAt({ a: null }, 'a.b.c'), undefined);
    assert.equal(valueAt(undefined, 'a'), undefined);
  });
});

test('readFrom', async (t) => {
  await t.test('reads the status and elapsed time', () => {
    assert.equal(readFrom(response, 'status'), 201);
    assert.equal(readFrom(response, 'time'), 12);
  });

  await t.test('looks headers up case-insensitively', () => {
    // Header names arrive lowercased; an assertion typed as "Location" must
    // still find it.
    assert.equal(readFrom(response, 'header', 'Location'), '/widgets/7');
  });

  await t.test('reads a cookie by name', () => {
    assert.equal(readFrom(response, 'cookie', 'session'), 'abc');
  });

  await t.test('reads a path out of a JSON body, defaulting to body', () => {
    assert.equal(readFrom(response, 'body', 'data.id'), 7);
    assert.equal(readFrom(response, undefined, 'data.items.0.id'), 'first');
  });

  await t.test('hands back the raw text when the body is not JSON', () => {
    // So `contains` and `matches` still mean something against an HTML error page.
    const plain = { ...response, body: 'not json at all' };
    assert.equal(readFrom(plain, 'body', ''), 'not json at all');
    assert.equal(readFrom(plain, 'body', 'data.id'), undefined);
  });
});

test('evalAssertion', async (t) => {
  const check = (a: Assertion, vars: Vars = {}) => evalAssertion(response, a, vars);

  await t.test('compares loosely, so "201" matches 201', () => {
    // The body gives a number, a form gives a string.
    assert.equal(check({ source: 'status', op: 'eq', value: '201' }).ok, true);
    assert.equal(check({ source: 'body', path: 'data.id', op: 'eq', value: '7' }).ok, true);
  });

  await t.test('resolves {{vars}} in the expected value', () => {
    const r = check({ source: 'body', path: 'data.id', op: 'eq', value: '{{wanted}}' }, { wanted: '7' });
    assert.equal(r.ok, true);
  });

  await t.test('defaults to eq when no operator is given', () => {
    assert.equal(check({ source: 'status', value: 201 }).ok, true);
  });

  await t.test('exists / missing treat null as absent', () => {
    assert.equal(check({ source: 'body', path: 'data.id', op: 'exists' }).ok, true);
    assert.equal(check({ source: 'body', path: 'note', op: 'exists' }).ok, false);
    assert.equal(check({ source: 'body', path: 'nope', op: 'missing' }).ok, true);
  });

  await t.test('supports neq, contains, lt and gt', () => {
    assert.equal(check({ source: 'status', op: 'neq', value: '404' }).ok, true);
    assert.equal(check({ source: 'header', path: 'content-type', op: 'contains', value: 'json' }).ok, true);
    assert.equal(check({ source: 'time', op: 'lt', value: '1000' }).ok, true);
    assert.equal(check({ source: 'time', op: 'gt', value: '1000' }).ok, false);
  });

  await t.test('matches applies a regex', () => {
    assert.equal(check({ source: 'header', path: 'location', op: 'matches', value: '^/widgets/\\d+$' }).ok, true);
  });

  await t.test('reports an unparseable regex instead of throwing', () => {
    const r = check({ source: 'header', path: 'location', op: 'matches', value: '[' });
    assert.equal(r.ok, false);
    assert.match(r.detail, /invalid regex/);
  });

  await t.test('says what it wanted and what it got when it fails', () => {
    const r = check({ source: 'body', path: 'data.id', op: 'eq', value: '9' });
    assert.equal(r.ok, false);
    assert.equal(r.detail, 'body data.id expected eq "9", got 7');
  });

  await t.test('names the missing field when exists fails', () => {
    const r = check({ source: 'body', path: 'nope', op: 'exists' });
    assert.equal(r.detail, 'body nope expected to exists, got undefined');
  });
});

test('pristineAssertion', async (t) => {
  await t.test('spots the blank row the editor used to save', () => {
    // No path, no value, and an operator that needs one — it can only ever
    // fail, so it must not count as a check.
    assert.equal(pristineAssertion({ source: 'status', op: 'eq', value: '' }), true);
    assert.equal(pristineAssertion({ source: 'body' }), true);
  });

  await t.test('keeps a row that names a field, even with an empty expectation', () => {
    // `body data.name eq ""` is a real check: the field must be empty.
    assert.equal(pristineAssertion({ source: 'body', path: 'data.name', op: 'eq', value: '' }), false);
  });

  await t.test('keeps exists / missing, which need no value', () => {
    assert.equal(pristineAssertion({ source: 'body', op: 'exists' }), false);
    assert.equal(pristineAssertion({ source: 'body', op: 'missing' }), false);
  });

  await t.test('keeps a row with a value, including a falsy one', () => {
    assert.equal(pristineAssertion({ source: 'status', op: 'eq', value: '200' }), false);
    assert.equal(pristineAssertion({ source: 'status', op: 'eq', value: 0 }), false);
  });
});

test('valueAt — brackets, negative indexes, filters', async (t) => {
  const obj = { data: { items: [{ id: 7, name: 'a' }, { id: 9, name: 'b', user: { id: 'u1' } }] } };

  await t.test('takes an index in brackets the same as after a dot', () => {
    assert.equal(valueAt(obj, 'data.items[1].name'), 'b');
    assert.equal(valueAt(obj, 'data.items.1.name'), 'b');
  });

  await t.test('counts a negative index from the end', () => {
    assert.equal(valueAt(obj, 'data.items[-1].name'), 'b');
    assert.equal(valueAt(obj, 'data.items.-2.id'), 7);
  });

  await t.test('finds the element whose field holds a value, loosely', () => {
    // "7" typed into a path matches the number 7 in the body.
    assert.equal(valueAt(obj, 'data.items[id=7].name'), 'a');
    assert.equal(valueAt(obj, 'data.items[user.id="u1"].name'), 'b');
    assert.equal(valueAt(obj, 'data.items[id=8].name'), undefined);
  });

  await t.test('reads an array length', () => {
    assert.equal(valueAt(obj, 'data.items.length'), 2);
  });
});

test('evalAssertion — objects, arrays and the newer operators', async (t) => {
  const list = {
    ...response,
    body: JSON.stringify({ items: [{ id: 7, name: 'a' }, { id: 9, name: 'b' }], tags: ['x', 'y'], n: 5 }),
  } as HttpResponse;
  const check = (a: Assertion, vars: Vars = {}) => evalAssertion(list, a, vars);

  await t.test('contains on an array of records matches an element by subset', () => {
    assert.equal(check({ source: 'body', path: 'items', op: 'contains', value: '{"id":7}' }).ok, true);
    assert.equal(check({ source: 'body', path: 'items', op: 'contains', value: '{"id":"{{id}}"}' }, { id: '9' }).ok, true);
    assert.equal(check({ source: 'body', path: 'items', op: 'contains', value: '{"id":8}' }).ok, false);
  });

  await t.test('contains on an array of plain values means an element, not a substring', () => {
    assert.equal(check({ source: 'body', path: 'tags', op: 'contains', value: 'x' }).ok, true);
    // "x," is a substring of the old "x,y" text, and no element.
    assert.equal(check({ source: 'body', path: 'tags', op: 'contains', value: 'x,' }).ok, false);
  });

  await t.test('not_contains is its opposite', () => {
    assert.equal(check({ source: 'body', path: 'items', op: 'not_contains', value: '{"id":8}' }).ok, true);
    assert.equal(check({ source: 'body', path: 'tags', op: 'not_contains', value: 'y' }).ok, false);
  });

  await t.test('eq against an object compares the structure, leaves loosely', () => {
    assert.equal(check({ source: 'body', path: 'items.0', op: 'eq', value: '{"name":"a","id":"7"}' }).ok, true);
    assert.equal(check({ source: 'body', path: 'items.0', op: 'eq', value: '{"id":7}' }).ok, false);
    assert.equal(check({ source: 'body', path: 'tags', op: 'eq', value: '["x","y"]' }).ok, true);
    assert.equal(check({ source: 'body', path: 'items.0', op: 'neq', value: '{"id":7}' }).ok, true);
  });

  await t.test('an object never equals the text "[object Object]"', () => {
    assert.equal(check({ source: 'body', path: 'items.0', op: 'eq', value: '[object Object]' }).ok, false);
  });

  await t.test('lte, gte and the numeric ops refuse what is not a number', () => {
    assert.equal(check({ source: 'body', path: 'n', op: 'gte', value: '5' }).ok, true);
    assert.equal(check({ source: 'body', path: 'n', op: 'lte', value: '4' }).ok, false);
    assert.equal(check({ source: 'body', path: 'tags', op: 'lt', value: '9' }).ok, false);
    assert.equal(check({ source: 'body', path: 'missing', op: 'gt', value: '-1' }).ok, false);
  });

  await t.test('type names what a value is', () => {
    assert.equal(check({ source: 'body', path: 'items', op: 'type', value: 'array' }).ok, true);
    assert.equal(check({ source: 'body', path: 'items.0', op: 'type', value: 'object' }).ok, true);
    assert.equal(check({ source: 'body', path: 'n', op: 'type', value: 'number' }).ok, true);
    assert.equal(check({ source: 'body', path: 'n', op: 'type', value: 'string' }).ok, false);
  });

  await t.test('matches reads an array as its JSON', () => {
    assert.equal(check({ source: 'body', path: 'tags', op: 'matches', value: '"y"\\]$' }).ok, true);
  });
});
