// Running a flow: a sequence of steps that together exercise one feature —
// typically create, read, update, delete — passing values from each result to
// the next and checking what came back. A step either points at a saved
// request, carries one typed straight into it, or runs a shell command, for the
// part of a feature that never shows up in an HTTP response.
import { collections, environments } from './store.ts';
import {
  runRequest, runScript, baseVars, findEnvironment, SendError, cancelledSend, shellScriptBindings,
  CookieJar,
} from './runner.ts';
import { runCommand, CommandError, ShellSession, SESSIONS_SUPPORTED } from './shell.ts';
import { substitute, requestVars } from './resolve.ts';
import type {
  Assertion, AssertionResult, Collection, CommandResult, Condition, Environment, Flow,
  FlowReport, HttpResponse, HttpRunResult, InlineRequest, ResponseSnapshot,
  RunnableHttpRequest, RunnableRequest, ScriptResponse, SentRequest, SentSnapshot, ScriptReport,
  ShellRequest, Step, StepReport, SuiteReport, ValueSource, Vars,
} from './types.ts';

// One step of a path: a key (an array index when it is a number, counted from
// the end when negative), or a filter picking the first array element whose
// field holds a value.
type PathToken = { key: string } | { where: string; is: string };

function unquote(s: string): string {
  const m = /^(['"])(.*)\1$/.exec(s);
  return m ? m[2]! : s;
}

// "data.items[0].id", "data.items.-1", "data.items[id=7].name" — dots between
// keys, brackets for an index or a filter. A bracket with no closing one is
// read as part of the key, which is what it was before brackets meant anything.
function pathTokens(path: string): PathToken[] {
  const out: PathToken[] = [];
  let buf = '';
  const flush = () => { if (buf) out.push({ key: buf }); buf = ''; };
  for (let i = 0; i < path.length; i += 1) {
    const c = path[i]!;
    if (c === '.') { flush(); continue; }
    if (c === '[') {
      const end = path.indexOf(']', i);
      if (end < 0) { buf += path.slice(i); break; }
      flush();
      const inner = path.slice(i + 1, end).trim();
      const eq = inner.indexOf('=');
      out.push(eq >= 0
        ? { where: inner.slice(0, eq).trim(), is: unquote(inner.slice(eq + 1).trim()) }
        : { key: unquote(inner) });
      i = end;
      continue;
    }
    buf += c;
  }
  flush();
  return out;
}

// Read a value out of a path. Deliberately not full JSONPath — this covers
// what REST responses actually need: a field, an element by position, and the
// element a test just created, found by its id rather than by where it landed.
function valueAt(obj: unknown, path: string | undefined): unknown {
  if (!path) return obj;
  let cur: unknown = obj;
  for (const t of pathTokens(String(path))) {
    if (cur == null) return undefined;
    if ('where' in t) {
      if (!Array.isArray(cur)) return undefined;
      cur = cur.find((el) => looseEq(valueAt(el, t.where), t.is));
      continue;
    }
    if (Array.isArray(cur) && /^-\d+$/.test(t.key)) {
      cur = cur[cur.length + Number(t.key)];
      continue;
    }
    cur = (cur as Record<string, unknown>)[t.key];
  }
  return cur;
}

function parsedBody(response: HttpResponse): unknown {
  try {
    return JSON.parse(response.body);
  } catch {
    return undefined;
  }
}

// Where a value comes from in a response — shared by extractions and assertions.
function readFrom(
  response: HttpResponse,
  source: ValueSource | undefined,
  path?: string,
): unknown {
  switch (source) {
    case 'status': return response.status;
    case 'header': return response.headers[String(path || '').toLowerCase()];
    case 'cookie': return (response.cookies || {})[path as string];
    case 'time': return response.time;
    case 'body':
    default: {
      const body = parsedBody(response);
      // A non-JSON body has no paths; hand back the raw text so `contains`
      // and `matches` still mean something.
      if (body === undefined) return path ? undefined : response.body;
      return valueAt(body, path);
    }
  }
}

// The operators that ask about presence and so take no expected value.
const NO_VALUE_OPS: string[] = ['exists', 'missing'];

function describe(v: unknown): string {
  return v === undefined ? 'undefined' : JSON.stringify(v);
}

// Compare loosely on purpose: a JSON body gives numbers, an assertion typed in
// a form gives strings, and "201" should match 201. An object or array never
// equals a plain value — its text is "[object Object]", which is nobody's
// expected value.
function looseEq(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a == null || b == null) return false;
  if (typeof a === 'object' || typeof b === 'object') return false;
  return String(a) === String(b);
}

const isObj = (v: unknown): v is object => v !== null && typeof v === 'object';

// A value as text: an object or array as its JSON, anything else as itself.
function asText(v: unknown): string {
  if (v == null) return '';
  return isObj(v) ? JSON.stringify(v) : String(v);
}

// The expected value as the JSON it was typed as — `{"id": 7}`, `[1, 2]` — or
// undefined when it is not JSON. Only an object or array counts: "7" stays the
// string a form gave, which looseEq already matches against 7.
function asJson(v: unknown): unknown {
  if (isObj(v)) return v;
  if (typeof v !== 'string' || !/^\s*[[{]/.test(v)) return undefined;
  try { return JSON.parse(v); } catch { return undefined; }
}

// Same structure, leaves compared loosely.
function deepEq(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length
      && a.every((x, i) => deepEq(x, b[i]));
  }
  if (isObj(a) || isObj(b)) {
    if (!isObj(a) || !isObj(b)) return false;
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    return ka.length === kb.length
      && ka.every((k) => deepEq((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
  }
  return looseEq(a, b);
}

// Every field `part` names holds in `whole` — the shape "contains" means for a
// record: {"id": 7} is in any item whose id is 7, whatever else it carries.
function subset(part: unknown, whole: unknown): boolean {
  if (isObj(part) && !Array.isArray(part)) {
    return isObj(whole) && !Array.isArray(whole)
      && Object.entries(part).every(([k, v]) => subset(v, (whole as Record<string, unknown>)[k]));
  }
  return deepEq(part, whole);
}

// An array contains an element (a record matching by subset); an object
// contains a sub-record; text contains text.
function contains(actual: unknown, expected: unknown): boolean {
  const json = asJson(expected);
  if (Array.isArray(actual)) {
    return actual.some((el) => (json !== undefined ? subset(json, el) : looseEq(el, expected)));
  }
  if (isObj(actual) && json !== undefined) return subset(json, actual);
  return asText(actual).includes(asText(expected));
}

function typeName(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}

// Numbers on both sides, or no verdict at all — NaN compares false either way,
// and saying so beats reading "abc" lt 5 as a pass.
function numeric(a: unknown, b: unknown, test: (x: number, y: number) => boolean): boolean {
  const x = Number(a);
  const y = Number(b);
  return asText(a) !== '' && asText(b) !== '' && !Number.isNaN(x) && !Number.isNaN(y) && test(x, y);
}

// An assertion row nobody filled in: no path, no expected value, and an
// operator that needs one. Editing a step used to save these, and they can
// never pass, so they turn a working flow into a run failing on "status
// expected eq """. Deliberately narrow — `body data.name eq ""` names a field
// and is a real check, as is `exists`, which needs no value.
function pristineAssertion(a: Assertion): boolean {
  const NEEDS_VALUE = !NO_VALUE_OPS.includes(a.op || 'eq');
  return !a.path && !String(a.value ?? '') && NEEDS_VALUE;
}

// Why a step's `when` stops it, or null when every condition holds. Read
// against the environment and the run so far. An empty value counts as
// missing: an extraction that found nothing binds '' rather than leaving the
// name unset, and "found nothing" is exactly what a get-or-create asks about.
function unmetCondition(when: Condition[] | undefined, vars: Vars): string | null {
  for (const c of when || []) {
    if (!c || !c.var) continue;
    const raw = vars[c.var];
    const actual = raw === '' ? undefined : raw;
    if (compare(actual, { op: c.op || 'eq', value: c.value }, vars, c.var).ok) continue;
    const op = c.op || 'eq';
    const wanted = NO_VALUE_OPS.includes(op) ? '' : ` ${describe(substitute(c.value || '', vars))}`;
    const is = actual === undefined ? 'it is unset' : `it is ${describe(actual)}`;
    return `only runs when ${c.var} ${op}${wanted}, and ${is}`;
  }
  return null;
}

// Compare one actual value against an assertion row. Split out from
// evalAssertion so an HTTP response and a command's output are checked by the
// same operators — only where the value is read from differs.
function compare(actual: unknown, a: Assertion, vars: Vars, where: string): AssertionResult {
  const expected = typeof a.value === 'string' ? substitute(a.value, vars) : a.value;

  // An object or array is compared as the JSON it is: against a typed-in
  // `{"id": 7}` structurally, against anything else as its text.
  const equal = (): boolean => {
    if (!isObj(actual)) return looseEq(actual, expected);
    const json = asJson(expected);
    return json !== undefined ? deepEq(actual, json) : asText(actual) === asText(expected);
  };

  let ok: boolean;
  switch (a.op) {
    case 'exists': ok = actual !== undefined && actual !== null; break;
    case 'missing': ok = actual === undefined || actual === null; break;
    case 'neq': ok = !equal(); break;
    case 'contains': ok = contains(actual, expected); break;
    case 'not_contains': ok = !contains(actual, expected); break;
    case 'matches':
      try { ok = new RegExp(String(expected)).test(asText(actual)); }
      catch { return { ok: false, detail: `${where}: invalid regex ${describe(expected)}` }; }
      break;
    case 'lt': ok = numeric(actual, expected, (x, y) => x < y); break;
    case 'gt': ok = numeric(actual, expected, (x, y) => x > y); break;
    case 'lte': ok = numeric(actual, expected, (x, y) => x <= y); break;
    case 'gte': ok = numeric(actual, expected, (x, y) => x >= y); break;
    case 'type': ok = typeName(actual) === String(expected ?? '').trim().toLowerCase(); break;
    case 'eq':
    default: ok = equal(); break;
  }

  const op = a.op || 'eq';
  const detail = ok
    ? `${where} ${op}${NO_VALUE_OPS.includes(op) ? '' : ` ${describe(expected)}`}`
    : NO_VALUE_OPS.includes(op)
      ? `${where} expected to ${op}, got ${describe(actual)}`
      : `${where} expected ${op} ${describe(expected)}, got ${describe(actual)}`;
  return { ok, detail };
}

function evalAssertion(response: HttpResponse, a: Assertion, vars: Vars): AssertionResult {
  const where = a.source === 'status' ? 'status'
    : `${a.source || 'body'}${a.path ? ` ${a.path}` : ''}`;
  return compare(readFrom(response, a.source, a.path), a, vars, where);
}

// Where a value comes from in a command's result — the shell counterpart of
// readFrom. stdout that happens to be JSON can be dug into with a path exactly
// like a response body, which is what makes `psql -tAc "select json_agg(…)"`
// a way to assert on what actually landed in the table.
function readFromShell(
  result: CommandResult,
  source: ValueSource | undefined,
  path?: string,
): unknown {
  const text = (s: string): unknown => {
    if (!path) return s;
    try {
      return valueAt(JSON.parse(s), path);
    } catch {
      // Not JSON, so it has no paths — hand back nothing rather than the whole
      // blob, which would make `stdout data.id eq 7` pass on any output at all.
      return undefined;
    }
  };
  switch (source) {
    case 'exit_code': return result.exitCode;
    case 'stderr': return text(result.stderr);
    case 'time': return result.timeMs;
    case 'stdout':
    default: return text(result.stdout);
  }
}

function evalShellAssertion(result: CommandResult, a: Assertion, vars: Vars): AssertionResult {
  const source = a.source || 'stdout';
  const where = ['exit_code', 'time'].includes(source)
    ? source
    : `${source}${a.path ? ` ${a.path}` : ''}`;
  return compare(readFromShell(result, source, a.path), a, vars, where);
}

// How a step's checks read what its run produced — the one thing that differs
// between a step that sent a request and one that ran a command.
interface Reads {
  read: (source: ValueSource | undefined, path?: string) => unknown;
  evaluate: (a: Assertion, vars: Vars) => AssertionResult;
  // A verdict the result carries on its own, beyond what the step asked for.
  implied?: (step: Step) => AssertionResult | null;
}

function responseReads(response: HttpResponse): Reads {
  return {
    read: (source, path) => readFrom(response, source, path),
    evaluate: (a, vars) => evalAssertion(response, a, vars),
  };
}

function commandReads(result: CommandResult): Reads {
  return {
    read: (source, path) => readFromShell(result, source, path),
    evaluate: (a, vars) => evalShellAssertion(result, a, vars),
    // A command's exit code is its own verdict — that is what exit codes are
    // for — so a non-zero one fails the step without anyone having to say so.
    // A step that asserts on exit_code takes that judgement over, which is how
    // a check meant to prove a failure (exit_code eq 1) says it expected one.
    implied: (step) => {
      const judgesExit = (step.assert || []).some((a) => a && a.source === 'exit_code');
      return !judgesExit && result.exitCode !== 0
        ? { ok: false, detail: `exit code ${result.exitCode}, expected 0` }
        : null;
    },
  };
}

interface CheckStepArgs {
  step: Step;
  runVars: Vars;
  // What the run reads beneath its own values — the environment, a saved
  // test's own vars — so `{{admin_email}}` in an assertion resolves the way it
  // does in the request it checks. Never written to.
  baseVars: Vars;
  reads: Reads;
  // Scripts in the order they run; the first failure is the one reported,
  // since after it what the next one was checking is anyone's guess.
  scripts: Array<string | undefined>;
  // What the scripts see as `res`, plus any further bindings (a shell step's `sh`).
  response: ScriptResponse;
  extra?: Record<string, unknown>;
}

interface StepChecks {
  extracted: Vars;
  assertions: AssertionResult[];
  script?: ScriptReport;
}

// What a script report says, or nothing when it has nothing to say.
function scriptReport(error: string | undefined, logs: string[]): ScriptReport | undefined {
  if (!error && !logs.length) return undefined;
  return { ...(error ? { error } : {}), ...(logs.length ? { logs } : {}) };
}

// What a step does with what its run produced, whichever kind of run it was:
// extractions first, so the assertions and scripts both see them; then the
// declarative checks; then each script, for what those cannot express.
function checkStep({
  step, runVars, baseVars: under, reads, scripts, response, extra,
}: CheckStepArgs): StepChecks {
  const all = (): Vars => ({ ...under, ...runVars });
  const extracted: Vars = {};
  for (const e of step.extract || []) {
    if (!e || !e.var) continue;
    const v = reads.read(e.from, e.path && substitute(e.path, all()));
    // An object or array is captured as its JSON, so it can be sent on as a
    // body or matched against later — its String() is "[object Object]".
    runVars[e.var] = asText(v);
    extracted[e.var] = runVars[e.var];
  }

  const vars = all();
  const assertions = (step.assert || [])
    .filter((a) => a && a.source && !pristineAssertion(a))
    .map((a) => reads.evaluate({ ...a, path: a.path && substitute(a.path, vars) }, vars));
  const implied = reads.implied ? reads.implied(step) : null;
  if (implied) assertions.push(implied);

  let error: string | undefined;
  const logs: string[] = [];
  for (const src of scripts) {
    if (!(src || '').trim()) continue;
    const checks: AssertionResult[] = [];
    const r = runScript(src, response, {
      getVar: (k) => (k in runVars ? runVars[k] : under[k]),
      setVar: (k, v) => { runVars[k] = v; },
      checks,
      extra,
    });
    assertions.push(...checks);
    logs.push(...(r.logs || []));
    if (r.error) { error = r.error; break; }
  }

  return { extracted, assertions, script: scriptReport(error, logs) };
}

// How much of a response body travels back in the report. Generous enough to
// read a list endpoint's answer, small enough that nine steps don't add up to a
// download.
const BODY_LIMIT = 20000;

// What a step's response looked like, kept with the step so a run can be
// inspected afterwards without sending everything a second time — the point of
// a flow is that the calls happened in one particular order, and re-running one
// of them alone no longer reproduces it.
function snapshot(response: HttpResponse): ResponseSnapshot {
  const binary = response.bodyEncoding === 'base64';
  // Base64 of an export file is neither readable nor worth the bytes; the
  // reader gets its type and size and can fetch it from the request panel.
  const body = binary ? '' : String(response.body || '');
  return {
    headers: response.headers || {},
    cookies: response.cookies || {},
    size: response.size,
    bodyEncoding: response.bodyEncoding,
    body: body.slice(0, BODY_LIMIT),
    truncated: body.length > BODY_LIMIT,
  };
}

// What the step sent, kept for the same reason the response is: the values were
// resolved from this run's variables, so the saved request no longer says what
// went out — a step that posted {"name":"{{name}}"} is only readable as the
// body it actually built. Trimmed like a response body, so a step that uploads
// something large doesn't double the report.
function sentSnapshot(sent: SentRequest): SentSnapshot {
  const body = typeof sent.body === 'string' ? sent.body : '';
  return {
    method: sent.method,
    url: sent.url,
    headers: sent.headers || {},
    ...(body ? {
      body: body.slice(0, BODY_LIMIT),
      ...(body.length > BODY_LIMIT ? { bodyTruncated: true } : {}),
    } : {}),
    // Field names and text values; a file field's bytes never travelled here,
    // so it is reported as the field it filled.
    ...(sent.form ? {
      form: sent.form.map((f) => (f.type === 'file'
        ? { key: f.key, file: true as const }
        : { key: f.key, value: String(f.value ?? '').slice(0, 2000) })),
    } : {}),
  };
}

// Turn a step's inline request into the shape runRequest expects. The stored
// form keeps one plain `body` string because a step has a single body; a saved
// request carries named variants, which is what `bodies`/`activeBodyId` are for.
function inlineToRequest(r: InlineRequest): RunnableHttpRequest {
  return {
    method: r.method || 'GET',
    url: r.url || '',
    params: r.params || [],
    headers: r.headers || [],
    folderId: null,
    bodyType: r.bodyType || 'none',
    bodies: [{ id: 'inline', name: 'Body', content: r.body || '' }],
    activeBodyId: 'inline',
    // Absent on steps saved before a step could say — and absent means the
    // collection's, which is what they did.
    auth: r.auth,
    followRedirects: r.followRedirects,
    script: '',
  };
}

// What a step actually runs, or why it cannot.
type StepTarget =
  | { collection: Collection | null; request: RunnableRequest; error?: undefined }
  | { collection?: undefined; request?: undefined; error: string };

// A collection by id, as this run sees it. The run reads each one once
// however many steps point at it.
type GetCollection = (id: string) => Promise<Collection | null>;

// What a step actually runs: the saved request it points at, or the one typed
// into it. Returns { collection, request } or { error } — the two failures a
// half-filled step and a deleted target produce read very differently, and
// saying "no longer exists" to someone who simply hasn't picked anything sends
// them looking for a deletion that never happened.
async function resolveStepRequest(step: Step, getCollection: GetCollection): Promise<StepTarget> {
  if (step.mode === 'inline') {
    const inline = step.request || ({} as Partial<InlineRequest>);
    if (!inline.url) return { error: 'This step has no URL yet' };
    // Optional here: only for the collection's base_url and default auth.
    const collection = step.collectionId ? await getCollection(step.collectionId) : null;
    if (step.collectionId && !collection) {
      return { error: 'The collection this step borrows its base URL from no longer exists' };
    }
    return { collection, request: inlineToRequest(inline as InlineRequest) };
  }

  if (!step.collectionId || !step.requestId) {
    return { error: 'This step has no request selected yet' };
  }
  const collection = await getCollection(step.collectionId);
  const request = collection
    ? (collection.requests || []).find((r) => r.id === step.requestId)
    : null;
  if (!request) {
    return {
      error: collection
        ? 'The request this step points at no longer exists in that collection'
        : 'The collection this step points at no longer exists',
    };
  }
  return { collection, request };
}

// What a shell step runs, once the saved test it may point at has been folded in.
interface ShellSpec {
  command: string;
  cwd: string;
  timeout: number | undefined;
  vars: Vars;
  scripts: Array<string | undefined>;
}

// What a shell step actually runs: the command typed into the step, or the one
// carried by the saved shell test it points at. A saved test brings its own
// directory, timeout, variable values and script; the step may override the
// first two and adds its own checks on top, exactly as it does for a saved
// request.
function shellSpec(step: Step, saved: ShellRequest | null, envKey?: string): ShellSpec {
  if (!saved) {
    return {
      command: step.command || '',
      cwd: step.cwd || '',
      timeout: step.timeout,
      vars: {},
      scripts: [step.script],
    };
  }
  return {
    command: saved.command || '',
    cwd: step.cwd || saved.cwd || '',
    timeout: step.timeout || saved.timeout,
    vars: requestVars(saved, envKey),
    scripts: [saved.script, step.script],
  };
}

interface RunShellStepArgs {
  step: Step;
  spec: ShellSpec;
  base: Pick<StepReport, 'id' | 'name' | 'always'>;
  runVars: Vars;
  vars: Vars;
  // `vars` without what the run captured: what a check reads beneath it.
  baseVars: Vars;
  abortSignal?: AbortSignal;
  session: ShellSession | null;
  baseCwd?: string;
}

// A step that runs a command instead of sending a request. Extractions,
// assertions and the step's own script all work the way they do for a request —
// only what they read changes — so a flow still reads as one sequence whether a
// given step proves its point over HTTP or at a shell.
async function runShellStep({
  step, spec, base, runVars, vars, baseVars: under, abortSignal, session, baseCwd,
}: RunShellStepArgs): Promise<StepReport> {
  // The command is substituted like any other field, which is the whole point:
  // the id the previous step's response gave up is what this one goes looking
  // for in the database.
  const command = substitute(spec.command, vars);
  const stepStarted = Date.now();

  const cwd = substitute(spec.cwd, vars).trim();
  const args = {
    command,
    // A session was already started in the flow's directory and may since have
    // been cd'd somewhere on purpose, so only a step naming its own says
    // anything here. A one-off shell remembers nothing, so it is told every
    // time.
    cwd: cwd || (session ? undefined : baseCwd) || undefined,
    timeout: spec.timeout,
    abortSignal,
  };
  // What this step ran, reported whether or not it produced anything: the
  // resolved command line, the template it came from when a {{var}} made the
  // two differ — that is what you go back and edit — and the directory, since
  // the same command means different things in two checkouts.
  const sent = {
    command,
    ...(spec.command !== command ? { commandRaw: spec.command } : {}),
    ...(args.cwd ? { cwd: args.cwd } : {}),
  };

  let result: CommandResult;
  try {
    // The session, when the flow keeps one, so a step can build on the shell
    // the step before it left behind.
    result = session ? await session.run(args) : await runCommand(args);
  } catch (err) {
    if (err instanceof CommandError && err.cancelled) throw cancelledSend();
    const e = err as CommandError;
    return {
      ...base,
      ok: false,
      mode: 'shell',
      ...sent,
      timeMs: Date.now() - stepStarted,
      error: e.message || String(err),
      ...(e.hint ? { hint: e.hint } : {}),
    };
  }

  // The saved test's own script first, then the step's — the same order an
  // HTTP step runs them in, where the request's script has already run by the
  // time the step's does.
  const bindings = shellScriptBindings(result);
  const { extracted, assertions, script } = checkStep({
    step,
    runVars,
    baseVars: under,
    reads: commandReads(result),
    scripts: spec.scripts,
    response: bindings.response,
    extra: bindings.extra,
  });

  const ok = assertions.every((a) => a.ok) && !(script && script.error);
  return {
    ...base,
    ok,
    mode: 'shell',
    ...sent,
    exitCode: result.exitCode,
    timeMs: result.timeMs,
    // Said out loud because it changes what this step could possibly have seen:
    // something killed the session's shell, so whatever the steps before it had
    // cd'd into or exported is gone and this one started from nothing.
    ...(result.freshShell ? { freshShell: true } : {}),
    ...(Object.keys(extracted).length ? { extracted } : {}),
    ...(assertions.length ? { assertions } : {}),
    ...(script ? { script } : {}),
    shell: {
      stdout: result.stdout.slice(0, BODY_LIMIT),
      stderr: result.stderr.slice(0, BODY_LIMIT),
      truncated: result.stdout.length > BODY_LIMIT || result.stderr.length > BODY_LIMIT,
    },
  };
}

// The saved request as this step sends it: with the body variant the step
// pinned, whichever one is active under Tests. A pinned variant that has since
// been deleted is an error rather than a quiet fall back to another body — the
// step would pass or fail on a payload nobody chose for it. A request whose
// body type sends no variant (none, form) has nothing to pin.
function withStepBody(step: Step, request: RunnableHttpRequest): RunnableHttpRequest | string {
  if (step.mode !== 'saved' || !step.bodyId) return request;
  if ((request.bodies || []).some((b) => b.id === step.bodyId)) {
    return { ...request, activeBodyId: step.bodyId };
  }
  if (request.bodyType === 'json' || request.bodyType === 'text') {
    return 'The body variant this step sends was deleted from the request — pick another one in the step.';
  }
  return request;
}

interface RunHttpStepArgs {
  step: Step;
  collection: Collection | null;
  request: RunnableHttpRequest;
  base: Pick<StepReport, 'id' | 'name' | 'always'>;
  runVars: Vars;
  env: Environment | null;
  abortSignal?: AbortSignal;
  cookieJar?: CookieJar;
}

// A step that sends a request — the saved one it points at, or the one typed
// into it — and checks what came back.
async function runHttpStep({
  step, collection, request, base, runVars, env, abortSignal, cookieJar,
}: RunHttpStepArgs): Promise<StepReport> {
  let out: HttpRunResult;
  const stepStarted = Date.now();
  try {
    out = await runRequest({
      collection,
      request,
      environment: env,
      vars: runVars,
      overrides: step.overrides,
      timeout: step.timeout,
      abortSignal,
      cookieJar,
      // Keep env.set() from the request's own script inside the run. Reused
      // login requests already call it, and a flow wants the token without
      // the environment acquiring one.
      onSetVar: (k, v) => { runVars[k] = v; },
    });
  } catch (err) {
    if (err instanceof SendError && err.cancelled) throw err;
    const e = err as SendError;
    return {
      ...base,
      ok: false,
      timeMs: Date.now() - stepStarted,
      error: err instanceof SendError ? e.message : (e.message || String(err)),
      // Nothing came back, so the call itself is all there is to read — and
      // a url that resolved to something unexpected is half the reason a
      // send fails at all. Only runRequest reaches here, so what it
      // attached is the HTTP call it was about to make.
      ...(e.sent ? { request: sentSnapshot(e.sent as SentRequest) } : {}),
    };
  }

  const { response } = out;
  const checks = checkStep({
    step,
    runVars,
    baseVars: { ...baseVars(env, collection), ...requestVars(request, env && env.id) },
    reads: responseReads(response),
    // The step's own script, for checks the declarative rules can't express.
    scripts: [step.script],
    response,
  });
  // The request's own script failing is a step failure too, and what either
  // script logged is read in the order the two ran.
  const script = scriptReport(
    (out.script && out.script.error) || (checks.script && checks.script.error),
    [...((out.script && out.script.logs) || []), ...((checks.script && checks.script.logs) || [])],
  );

  const ok = checks.assertions.every((a) => a.ok) && !(script && script.error);
  return {
    ...base,
    ok,
    request: sentSnapshot(out.request),
    status: response.status,
    statusText: response.statusText,
    timeMs: response.time,
    ...(Object.keys(checks.extracted).length ? { extracted: checks.extracted } : {}),
    ...(checks.assertions.length ? { assertions: checks.assertions } : {}),
    ...(script ? { script } : {}),
    response: snapshot(response),
  };
}

// One shell for the whole run, unless the flow asked for the old behaviour of a
// fresh one per command. A run is a sequence, and its shell steps are usually a
// sequence too — cd into the checkout, source the env, migrate, then look at
// what landed — which only works if the shell is still the same one. The
// session is built here and not started until a shell step actually wants it,
// so a flow of pure HTTP never spawns anything.
function shellSessionFor(flow: Flow): ShellSession | null {
  if (!SESSIONS_SUPPORTED) return null;
  const settings = flow.shell || ({} as Partial<Flow['shell']>);
  if (settings.session === false) return null;
  return new ShellSession({ cwd: settings.cwd || undefined });
}

export interface RunFlowOptions {
  environmentId?: string;
  abortSignal?: AbortSignal;
  // Values the run starts with over the flow's own — what an earlier run
  // captured, so one step can be tried again on its own with the ids the steps
  // before it created.
  vars?: Vars;
}

// Wait between a step's attempts, giving up the moment the run is stopped.
function pause(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) { reject(cancelledSend()); return; }
    const onAbort = () => { clearTimeout(timer); reject(cancelledSend()); };
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

// One try at a step, and whether trying again could change anything — a step
// with no URL yet will have none on the next attempt either.
interface Attempt {
  entry: StepReport;
  retryable: boolean;
}

// Run every step in order. Values captured by one step are visible to the next
// through a run-scoped variable map, which starts from the flow's own vars and
// is never written back to the stored environment, so a CRUD flow doesn't
// leave an id behind and two runs can't tread on each other.
async function runFlow(
  flow: Flow,
  { environmentId, abortSignal, vars: seed }: RunFlowOptions = {},
): Promise<FlowReport> {
  // The caller's environment, else the one the flow is pinned to, else the
  // default — a run with none at all would resolve against nothing, and there
  // is always an environment meant. Looked up once, by id or name, for every
  // step to share.
  const envId = environmentId || flow.environmentId || undefined;
  const env: Environment | null = envId
    ? await findEnvironment(envId)
    : (await environments.list()).find((e) => e.isDefault) || null;
  // An unknown name is reported by the first step that would have used it,
  // as a request has always reported it — a step failure, not a refusal to
  // start, so the report still shows which flow and where.
  const envError = envId && !env ? `Environment "${envId}" not found` : null;
  // Seeded with the flow's own values, so they win over the environment and a
  // saved request's defaults, and a step that captures the same name wins
  // over them. A var's per-environment values are keyed by the environment's
  // id, whichever way it was named.
  const runVars: Vars = { ...requestVars(flow, env && env.id), ...(seed || {}) };
  const started = Date.now();
  const steps: StepReport[] = [];
  const session = shellSessionFor(flow);
  // Off unless the flow asks: a flow written before there was a jar may well
  // check that a request without the session cookie is turned away.
  const cookieJar = flow.cookieJar ? new CookieJar() : undefined;
  let failed = false;

  // The environment as a run reads it outside a request: under a command's
  // {{vars}} (the saved test's own values over it, whatever this run has
  // captured on top — the same order a request resolves in) and under a step's
  // `when`.
  const envRunVars = baseVars(env, null);
  const shellStepVars = (spec: ShellSpec): Vars => ({ ...envRunVars, ...spec.vars, ...runVars });

  // Each collection a step points at, read once for the whole run.
  const collectionCache = new Map<string, Promise<Collection | null>>();
  const getCollection: GetCollection = (id) => {
    let hit = collectionCache.get(id);
    if (!hit) {
      hit = collections.get(id);
      collectionCache.set(id, hit);
    }
    return hit;
  };

  try {
    for (const step of flow.steps || []) {
      // Stopped between steps: nothing in flight saw the signal, so the loop
      // has to. Teardown doesn't run either — stopping means stop.
      if (abortSignal && abortSignal.aborted) throw cancelledSend();
      const base = { id: step.id, name: step.name || '', always: !!step.always };

      if (step.enabled === false) {
        steps.push({ ...base, ok: true, skipped: 'disabled' });
        continue;
      }
      // Once something has failed the rest of the chain is meaningless — it was
      // going to act on an id that never got created. Teardown still runs, or a
      // failed run would leave its rows behind.
      if (failed && !step.always) {
        steps.push({ ...base, ok: true, skipped: 'an earlier step failed' });
        continue;
      }
      if (envError) {
        steps.push({ ...base, ok: false, error: envError });
        failed = true;
        continue;
      }
      // Its own condition, asked only once the step would otherwise run. Not
      // a failure: a step that only creates what is missing did its job by
      // standing aside.
      if (step.when && step.when.length) {
        const unmet = unmetCondition(step.when, { ...envRunVars, ...runVars });
        if (unmet) {
          steps.push({ ...base, ok: true, skipped: unmet });
          continue;
        }
      }

      // Either the command is typed into the step, or the step points at a
      // saved shell test — a command filed in a collection because more than
      // one flow needs it. Both run here, through the shell this run shares.
      const runCommandStep = async (spec: ShellSpec): Promise<Attempt> => ({
        entry: await runShellStep({
          step,
          spec,
          base,
          runVars,
          vars: shellStepVars(spec),
          baseVars: { ...envRunVars, ...spec.vars },
          abortSignal,
          session,
          baseCwd: (flow.shell || {}).cwd,
        }),
        retryable: true,
      });

      const runOnce = async (): Promise<Attempt> => {
        if (step.mode === 'shell') return runCommandStep(shellSpec(step, null, env?.id));
        const target = await resolveStepRequest(step, getCollection);
        if (target.error !== undefined) {
          return { entry: { ...base, ok: false, error: target.error }, retryable: false };
        }
        const { collection, request } = target;
        if (request.kind === 'shell') return runCommandStep(shellSpec(step, request, env?.id));
        const sent = withStepBody(step, request);
        if (typeof sent === 'string') {
          return { entry: { ...base, ok: false, error: sent }, retryable: false };
        }
        return {
          entry: await runHttpStep({
            step, collection, request: sent, base, runVars, env, abortSignal, cookieJar,
          }),
          retryable: true,
        };
      };

      // A failing step is tried again while its retry allows — a job that
      // has not finished yet passes on the attempt after it does. Only the
      // last attempt is reported, with how many it took.
      let tries = 1;
      let { entry, retryable } = await runOnce();
      while (!entry.ok && retryable && step.retry && tries <= step.retry.times) {
        await pause(step.retry.intervalMs, abortSignal);
        tries += 1;
        ({ entry, retryable } = await runOnce());
      }
      if (tries > 1) entry.attempts = tries;
      steps.push(entry);
      if (!entry.ok) failed = true;
    }
  } finally {
    // Including after a cancel, which throws straight out of the loop: a
    // session left open is a shell process nobody is ever going to talk to
    // again, still holding whatever its last command started.
    if (session) await session.dispose();
  }

  return {
    flowId: flow.id,
    name: flow.name,
    ok: !failed,
    startedAt: new Date(started).toISOString(),
    durationMs: Date.now() - started,
    steps,
    vars: runVars,
  };
}

// Several flows, one after another — a folder's worth for a regression pass.
// Each runs as it would alone (its own variables, its own shell); a stop ends
// the whole pass, and the flows after a failing one still run, since unlike
// steps they do not build on each other.
async function runSuite(
  list: Flow[],
  { environmentId, abortSignal, onReport }: RunFlowOptions & {
    // Each report as it is made, so a caller can keep it (the run history)
    // before the next flow starts.
    onReport?: (report: FlowReport) => Promise<FlowReport | void> | FlowReport | void;
  } = {},
): Promise<SuiteReport> {
  const started = Date.now();
  const reports: FlowReport[] = [];
  for (const flow of list) {
    if (abortSignal && abortSignal.aborted) throw cancelledSend();
    // A flow pinned to an environment keeps it — it only makes sense against
    // that one deployment; the pass's environment is for every other flow.
    const report = await runFlow(flow, { environmentId: flow.environmentId || environmentId, abortSignal });
    reports.push((onReport && await onReport(report)) || report);
  }
  return {
    ok: reports.every((r) => r.ok),
    startedAt: new Date(started).toISOString(),
    durationMs: Date.now() - started,
    flows: reports,
  };
}

export {
  runFlow, runSuite, valueAt, readFrom, evalAssertion, pristineAssertion,
};
