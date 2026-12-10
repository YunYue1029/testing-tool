// What the tools read and write, between the backend's records and a tool
// call's flat shape: rows as objects, vars by environment name, a flow as
// save_flow takes it, a response cut to what a result has room for — and the
// lookups that throw naming what was asked for.
import { z } from 'zod';
import { api } from './api.ts';
import { newId } from '../server/ids.ts';
import type {
  Auth, Collection, CollectionAuth, Environment, Flow, Folder, FormRow, HttpRequest, HttpResponse,
  InlineRequest, RequestBody, Row, SavedRequest, ShellResponse, Step, StepInput,
} from '../server/types.ts';

// ---- multipart/form-data fields ----
// One field as a tool call writes it: a text value, a file on this machine to
// upload, or file_id to keep an upload already stored (as get_request reports
// it), so a request can be re-saved without reading its files again.
export const formFieldIn = z.object({
  key: z.string(),
  value: z.string().optional(),
  file: z.string().optional(),
  file_id: z.string().optional(),
  enabled: z.boolean().optional(),
});
export type FormFieldIn = z.infer<typeof formFieldIn>;

// The stored rows, files uploaded first. `prev` is the request's current form,
// where a file_id's name and size are found.
export async function formFromMcp(
  fields: FormFieldIn[],
  prev: FormRow[] | undefined,
  { trailingBlank = false }: { trailingBlank?: boolean } = {},
): Promise<FormRow[]> {
  const rows: FormRow[] = [];
  for (const f of fields) {
    const given = [f.value !== undefined, f.file !== undefined, f.file_id !== undefined]
      .filter(Boolean).length;
    if (given > 1) {
      throw new Error(`Form field "${f.key}": pass one of value, file or file_id, not several.`);
    }
    const enabled = f.enabled !== false;
    if (f.file !== undefined) {
      const meta = await api.uploadFile(f.file);
      rows.push({
        key: f.key, type: 'file', enabled, fileId: meta.id, fileName: meta.name, fileSize: meta.size,
      });
    } else if (f.file_id !== undefined) {
      const was = (prev || []).find((r) => r.type === 'file' && r.fileId === f.file_id);
      rows.push({
        key: f.key, type: 'file', enabled, fileId: f.file_id,
        ...(was && was.type === 'file' ? { fileName: was.fileName, fileSize: was.fileSize } : {}),
      });
    } else {
      rows.push({ key: f.key, type: 'text', value: f.value || '', enabled });
    }
  }
  if (trailingBlank) rows.push({ key: '', type: 'text', value: '', enabled: true });
  return rows;
}

// The stored rows the way formFromMcp takes them, plus what a file row names,
// so get_request's output can be edited and passed back.
export function formOut(rows: FormRow[] | undefined) {
  return (rows || []).filter((r) => r.key).map((r) => (r.type === 'file'
    ? {
      key: r.key,
      ...(r.fileId ? { file_id: r.fileId } : {}),
      ...(r.fileName ? { file_name: r.fileName, file_size: r.fileSize } : {}),
      ...(!r.fileId ? { missing_file: r.fileHint ? `was ${r.fileHint} — pass file to attach it` : true } : {}),
      ...(r.enabled === false ? { enabled: false } : {}),
    }
    : { key: r.key, value: r.value, ...(r.enabled === false ? { enabled: false } : {}) }));
}

// ---- display helpers ----
// Nothing here decides what gets sent. Every tool that sends something posts to
// the backend's /api/run, so server/resolve.ts is the only place {{vars}},
// {{dy_url}} and auth are worked out. This code used to carry a copy of those
// rules, which is exactly how it ended up sending something different from the
// app; the tools import folderPath and requestAuthType from there for the same
// reason, being the two they still need in order to describe a request.

// Stored rows as {key: value}, {{vars}} left as they are — this reports what is
// saved, not what would be sent.
export function rowsToPlainObject(rows: Row[] | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const r of rows || []) {
    if (r.enabled === false || !r.key) continue;
    out[r.key] = r.value;
  }
  return out;
}

// The row shape the app stores. `trailingBlank` adds the empty row the UI keeps
// at the bottom of an editable list — wanted for a request being saved,
// pointless for a one-off send.
export function toRows(
  obj: Record<string, string> | undefined,
  { trailingBlank = false }: { trailingBlank?: boolean } = {},
): Row[] {
  const rows = Object.entries(obj || {}).map(([key, value]) => ({ key, value, enabled: true }));
  if (trailingBlank) rows.push({ key: '', value: '', enabled: true });
  return rows;
}

// A request's auth as a tool call writes it: flat, every field optional, since
// a schema cannot say "token when bearer, header and value when apikey". The
// backend normalises it; here it is only carried.
export const authIn = z.object({
  type: z.enum(['inherit', 'none', 'bearer', 'apikey', 'basic']),
  prefix: z.string().optional(),
  token: z.string().optional(),
  header: z.string().optional(),
  value: z.string().optional(),
  username: z.string().optional(),
  password: z.string().optional(),
});
export type McpAuth = z.infer<typeof authIn>;

// Only the fields the chosen type uses, so a stored auth never carries the
// token of a type it no longer is.
export function authFromMcp(a: McpAuth): Auth {
  switch (a.type) {
    case 'bearer':
      return { type: 'bearer', token: a.token || '', ...(a.prefix !== undefined ? { prefix: a.prefix } : {}) };
    case 'apikey': return { type: 'apikey', header: a.header || '', value: a.value || '' };
    case 'basic': return { type: 'basic', username: a.username || '', password: a.password || '' };
    default: return { type: a.type };
  }
}

// A collection's default auth as a tool call writes it. A collection has
// nothing to inherit from, so inherit and none both mean off — stored as ''.
export function collectionAuthFromMcp(a: McpAuth): CollectionAuth {
  return a.type === 'inherit' || a.type === 'none' ? '' : authFromMcp(a);
}

// The other way. The legacy raw-string form is an Authorization header with
// that value, which is what an apikey on Authorization sends.
export function collectionAuthOut(auth: CollectionAuth | null | undefined): McpAuth | null {
  if (!auth) return null;
  if (typeof auth === 'string') {
    return auth.trim() ? { type: 'apikey', header: 'Authorization', value: auth } : null;
  }
  return auth.type === 'none' || auth.type === 'inherit' ? null : auth as McpAuth;
}

// The operators an assertion or a step's `when` may use.
export const opIn = z.enum([
  'eq', 'neq', 'exists', 'missing', 'contains', 'not_contains', 'matches',
  'lt', 'gt', 'lte', 'gte', 'type',
]);

// A flow step's own request, in the flat shape a tool call gives. Headers and
// params arrive as objects here — a caller writing {"Authorization": "Bearer
// {{token}}"} shouldn't have to spell out rows.
export const inlineIn = z.object({
  method: z.string().optional(),
  url: z.string(),
  headers: z.record(z.string(), z.string()).optional(),
  params: z.record(z.string(), z.string()).optional(),
  body_type: z.enum(['none', 'json', 'text']).optional(),
  body: z.string().optional(),
  auth: authIn.optional(),
  follow_redirects: z.boolean().optional(),
});
export type McpInline = z.infer<typeof inlineIn>;

// The body type a body implies when the caller named none: the same test the
// Postman import uses to tell a JSON body from a text one. No body means none —
// a request stored as 'none' never sends what it carries.
export function guessBodyType(body: string | undefined): 'none' | 'json' | 'text' {
  if (!body) return 'none';
  return /^\s*[[{]/.test(body) ? 'json' : 'text';
}

export function inlineFromMcp(inline: McpInline): InlineRequest {
  return {
    method: (inline.method || 'GET').toUpperCase(),
    url: inline.url,
    headers: toRows(inline.headers),
    params: toRows(inline.params),
    bodyType: inline.body_type || guessBodyType(inline.body),
    body: inline.body || '',
    auth: inline.auth ? authFromMcp(inline.auth) : { type: 'inherit' },
    ...(inline.follow_redirects === false ? { followRedirects: false } : {}),
  };
}

// The other way, for get_flow: a stored inline request as save_flow takes it,
// so the caller edits what it read and passes it back untranslated.
function inlineToMcp(r: InlineRequest): McpInline {
  return {
    method: r.method,
    url: r.url,
    headers: rowsToPlainObject(r.headers),
    params: rowsToPlainObject(r.params),
    body_type: r.bodyType || 'none',
    body: r.body || '',
    ...(r.auth && r.auth.type !== 'inherit' ? { auth: r.auth } : {}),
    ...(r.followRedirects === false ? { follow_redirects: false } : {}),
  };
}

// ---- flow steps ----
// One step as save_flow takes it and get_flow gives it back.
export const stepIn = z.object({
  // The id get_flow reported, so a step stays the same step across a save.
  // Left out, the store mints a fresh one, stranding whatever still points
  // at the old id — a single-step run, or a step opened in the UI.
  id: z.string().optional(),
  name: z.string().optional(),
  mode: z.enum(['saved', 'inline', 'shell']).optional(),
  collection_id: z.string().optional(),
  request_id: z.string().optional(),
  // Saved mode: the request's body variant this step sends, by name. Left
  // out, the step keeps the one it already sends, or — new to this request —
  // takes the one active right now. Either way it is pinned, so switching the
  // active variant later does not change what the flow sends.
  body_variant: z.string().optional(),
  // Same auth a saved request has. A login typed into a flow needs
  // {"type":"none"} for exactly the reason one saved does.
  inline: inlineIn.optional(),
  // Shell mode. {{vars}} in the command are resolved at run time, so a
  // command can go looking for what an earlier step captured. `cwd` is a
  // cd in the shell the flow shares, so the steps after this one carry on
  // from there unless they name a directory of their own.
  command: z.string().optional(),
  cwd: z.string().optional(),
  // How long the command, or the request, may take.
  timeout_ms: z.number().optional(),
  enabled: z.boolean().optional(),
  always: z.boolean().optional(),
  // Try a failing step again, `times` more attempts `interval_ms` apart.
  retry: z.object({
    times: z.number().int().positive(),
    interval_ms: z.number().int().nonnegative().optional(),
  }).optional(),
  when: z.array(z.object({
    var: z.string(),
    op: opIn.optional(),
    value: z.string().optional(),
  })).optional(),
  extract: z.array(z.object({
    var: z.string(),
    from: z.enum([
      'body', 'header', 'cookie', 'status', 'time',
      'stdout', 'stderr', 'exit_code',
    ]).optional(),
    path: z.string().optional(),
  })).optional(),
  assert: z.array(z.object({
    source: z.enum([
      'status', 'body', 'header', 'cookie', 'time',
      'stdout', 'stderr', 'exit_code',
    ]),
    path: z.string().optional(),
    op: opIn.optional(),
    value: z.union([z.string(), z.number(), z.boolean()]).optional(),
  })).optional(),
  script: z.string().optional(),
  overrides: z.object({
    url: z.string().optional(),
    headers: z.record(z.string(), z.string()).optional(),
    body: z.string().optional(),
  }).optional(),
});
export type McpStep = z.infer<typeof stepIn>;

// The stored steps from what save_flow was given, refusing a step that cannot
// run in the mode it names — saying which step, by number and name.
export function stepsFromMcp(steps: McpStep[]): StepInput[] {
  return steps.map((s, i) => {
    // The step says which it is, but a step carrying only an inline request
    // clearly means inline — making callers state it twice is a trap.
    const mode = s.mode
      || (s.command ? 'shell' : (s.inline && !s.request_id ? 'inline' : 'saved'));
    const where = `Step ${i + 1}${s.name ? ` ("${s.name}")` : ''}`;
    if (mode === 'inline' && !s.inline) {
      throw new Error(`${where} is inline but has no inline request — give it inline:{url:…}`);
    }
    if (mode === 'shell' && !(s.command || '').trim()) {
      throw new Error(`${where} is a shell step but has no command — give it command:"…"`);
    }
    if (mode === 'saved' && !(s.collection_id && s.request_id)) {
      throw new Error(
        `${where} needs collection_id and request_id, mode:"inline" with an inline request, `
        + 'or mode:"shell" with a command',
      );
    }
    return {
      id: s.id || undefined,
      name: s.name || '',
      mode,
      collectionId: s.collection_id || null,
      requestId: s.request_id || null,
      request: s.inline && inlineFromMcp(s.inline),
      command: s.command || '',
      cwd: s.cwd || '',
      timeout: s.timeout_ms,
      enabled: s.enabled !== false,
      always: s.always === true,
      ...(s.retry ? { retry: { times: s.retry.times, intervalMs: s.retry.interval_ms ?? 1000 } } : {}),
      when: s.when || [],
      extract: s.extract || [],
      assert: s.assert || [],
      script: s.script || '',
      overrides: s.overrides,
    };
  });
}


// How much of a response body a tool result carries unless the caller asks
// for more (max_body_chars). Enough to read an error or a record, not the
// whole listing a happy path returns.
const DEFAULT_MAX_BODY_CHARS = 4000;

// A body cut to what the result has room for, marked when cut so a missing
// tail is not mistaken for the whole. `key` names the field, and the marks sit
// beside it: body / body_truncated / body_length.
export function clipped(key: string, text: string, max = DEFAULT_MAX_BODY_CHARS): Record<string, unknown> {
  if (text.length <= max) return { [key]: text };
  return { [key]: text.slice(0, max), [`${key}_truncated`]: true, [`${key}_length`]: text.length };
}

// ---- environment helpers ----
// A var as a tool call writes it: one value, which is the default
// environment's, or {default, <environment name>: value} where environments
// really differ.
export const varValue = z.union([z.string(), z.record(z.string(), z.string())]);
export type VarValue = z.infer<typeof varValue>;

// Stored rows from what a tool call gave. Environments are named the way a
// caller knows them and stored by id, so a rename does not strand the value.
export async function varsToRows(
  obj: Record<string, VarValue> | undefined,
  { trailingBlank = false } = {},
): Promise<Row[]> {
  // The listing is only needed to turn a name into an id, so a call whose
  // values are all plain strings does not pay for it.
  const perEnv = Object.values(obj || {}).some((v) => typeof v !== 'string');
  const envs = perEnv ? await api.listEnvironments() : [];
  const out: Row[] = Object.entries(obj || {}).map(([key, v]) => {
    if (typeof v === 'string') return { key, value: v, enabled: true };
    const byEnv: Record<string, string> = {};
    for (const [name, value] of Object.entries(v)) {
      if (name === 'default' || value === '') continue;
      const env = envs.find((e) => e.id === name || e.name === name);
      if (!env) {
        throw new Error(`vars.${key}: no environment "${name}" — have: `
          + `${envs.map((e) => e.name).join(', ') || 'none'} (or "default")`);
      }
      byEnv[env.id] = value;
    }
    return {
      key, value: v.default || '', enabled: true,
      ...(Object.keys(byEnv).length ? { byEnv } : {}),
    };
  });
  if (trailingBlank) out.push({ key: '', value: '', enabled: true });
  return out;
}

// The other way: a plain value where a var has one, {default, <name>: value}
// where it also varies by environment — the shape varsToRows takes back.
export async function varsOut(
  rows: Row[] | undefined,
  envs?: Environment[],
): Promise<Record<string, VarValue>> {
  const withEnv = (rows || []).some((r) => r.byEnv && Object.keys(r.byEnv).length);
  if (!withEnv) return rowsToPlainObject(rows);
  const names = new Map((envs || await api.listEnvironments()).map((e) => [e.id, e.name]));
  const out: Record<string, VarValue> = {};
  for (const r of rows || []) {
    if (r.enabled === false || !r.key) continue;
    const own = Object.entries(r.byEnv || {}).filter(([id]) => names.has(id));
    out[r.key] = own.length
      ? { default: r.value, ...Object.fromEntries(own.map(([id, v]) => [names.get(id)!, v])) }
      : r.value;
  }
  return out;
}

// An environment by name or id, from one listing. The backend resolves the
// same reference itself, but its "not found" carries no list of what does
// exist, which is the only thing that helps from here.
export async function requireEnv(ref: string): Promise<Environment> {
  const envs = await api.listEnvironments();
  const env = envs.find((e) => e.id === ref || e.name === ref);
  if (env) return env;
  const names = envs.map((e) => e.name).join(', ') || '(none)';
  throw new Error(`Environment "${ref}" not found. Available: ${names}`);
}

// The collections a set of saved steps point at, each fetched once.
function collectionCache() {
  const seen = new Map<string, Promise<Collection | null>>();
  return (id: string) => {
    if (!seen.has(id)) seen.set(id, api.getCollection(id).catch(() => null));
    return seen.get(id)!;
  };
}

// Each pinned step's variant by name, keyed by step id — the name being what
// save_flow takes back. A pin whose variant is gone is left out, so the next
// save re-pins that step to the active variant rather than keeping a dead id.
async function pinnedVariantNames(steps: Step[]): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  const pinned = steps.filter((s) => s.mode === 'saved' && s.bodyId && s.collectionId && s.requestId);
  if (!pinned.length) return names;
  const getCollection = collectionCache();
  for (const s of pinned) {
    const c = await getCollection(s.collectionId!);
    const r = c && c.requests.find((q) => q.id === s.requestId);
    const b = r && r.kind !== 'shell' && (r.bodies || []).find((x) => x.id === s.bodyId);
    if (b) names.set(s.id, b.name);
  }
  return names;
}

// Pin every saved step to a body variant: the one named, or failing that the
// one it already sent (same step id, same request), or the request's active one.
// Mutates `steps`, which stepsFromMcp built from `given` in the same order.
export async function pinStepBodies(given: McpStep[], steps: StepInput[], prev: Flow | null) {
  const getCollection = collectionCache();
  const before = new Map((prev ? prev.steps : []).map((s) => [s.id, s]));
  for (const [i, step] of steps.entries()) {
    if (step.mode !== 'saved' || !step.collectionId || !step.requestId) continue;
    const name = given[i]!.body_variant;
    const c = await getCollection(step.collectionId);
    const r = c && c.requests.find((q) => q.id === step.requestId);
    if (!r || r.kind === 'shell') {
      if (name) throw new Error(`Step ${i + 1}: body_variant needs a saved HTTP request to pick from.`);
      continue;
    }
    const { bodies, activeId } = bodyVariants(r);
    if (name) {
      step.bodyId = requireVariant(r, bodies, name).id;
      continue;
    }
    const old = step.id ? before.get(step.id) : undefined;
    const kept = old && old.requestId === step.requestId && old.bodyId
      && bodies.some((b) => b.id === old.bodyId) ? old.bodyId : undefined;
    step.bodyId = kept || activeId;
  }
}

// A flow as save_flow takes it, so get -> edit -> save needs no translation:
// snake_case, headers and params as objects, the environment by name, and
// every step carrying the id that keeps it the same step across the save.
// Fields at their default (enabled, always, empty lists) are left out — they
// come back the same through save_flow, and every step would repeat them.
export async function flowOut(f: Flow, envs?: Environment[]) {
  const env = f.environmentId && envs ? envs.find((e) => e.id === f.environmentId) : undefined;
  const variantNames = await pinnedVariantNames(f.steps || []);
  return {
    flow_id: f.id,
    name: f.name,
    description: f.description || '',
    folder_id: f.folderId || null,
    environment: env ? env.name : null,
    vars: await varsOut(f.vars, envs),
    shell_session: !f.shell || f.shell.session !== false,
    shell_cwd: (f.shell && f.shell.cwd) || '',
    ...(f.cookieJar ? { cookie_jar: true } : {}),
    steps: (f.steps || []).map((s): McpStep => ({
      id: s.id,
      name: s.name || '',
      mode: s.mode,
      ...(s.collectionId ? { collection_id: s.collectionId } : {}),
      ...(s.requestId ? { request_id: s.requestId } : {}),
      ...(variantNames.has(s.id) ? { body_variant: variantNames.get(s.id)! } : {}),
      ...(s.request ? { inline: inlineToMcp(s.request) } : {}),
      ...(s.command ? { command: s.command } : {}),
      ...(s.cwd ? { cwd: s.cwd } : {}),
      ...(s.timeout ? { timeout_ms: s.timeout } : {}),
      ...(s.enabled === false ? { enabled: false } : {}),
      ...(s.always ? { always: true } : {}),
      ...(s.retry ? { retry: { times: s.retry.times, interval_ms: s.retry.intervalMs } } : {}),
      ...(s.when && s.when.length ? { when: s.when as McpStep['when'] } : {}),
      ...(s.extract && s.extract.length ? { extract: s.extract as McpStep['extract'] } : {}),
      ...(s.assert && s.assert.length ? { assert: s.assert as McpStep['assert'] } : {}),
      ...(s.script ? { script: s.script } : {}),
      ...(s.overrides ? { overrides: s.overrides } : {}),
    })),
    updated_at: f.updatedAt,
  };
}

// ---- body variants ----
// A request keeps several named bodies and sends one of them: the payloads a
// route is tested with ("valid", "missing field") sitting side by side instead
// of being edited over each other.

// ---- lookups ----
// Each answers with the thing or throws naming what was asked for. The backend
// would answer some of these with success (a request id that was never there
// deletes nothing) and others with a bare "Not found", so the check is here.
export async function requireCollection(id: string): Promise<Collection> {
  const c = await api.getCollection(id);
  if (!c) throw new Error(`Collection "${id}" not found`);
  return c;
}

export function requireFolder(c: Collection, folderId: string): Folder {
  const f = (c.folders || []).find((x) => x.id === folderId);
  if (!f) throw new Error(`Folder "${folderId}" not found in collection "${c.name}"`);
  return f;
}

export function requireRequest(c: Collection, requestId: string): SavedRequest {
  const r = (c.requests || []).find((x) => x.id === requestId);
  if (!r) throw new Error(`Request "${requestId}" not found in collection "${c.name}"`);
  return r;
}

// Only a request that can have a body at all — a shell test has none.
export async function httpRequestIn(collectionId: string, requestId: string) {
  const collection = await requireCollection(collectionId);
  const r = requireRequest(collection, requestId);
  if (r.kind === 'shell') {
    throw new Error(`"${r.name}" is a shell test — it runs a command and has no body.`);
  }
  return { collection, request: r };
}

// The stored variants, with the one that actually gets sent settled. A request
// saved before variants existed, or with a dangling activeBodyId, still has to
// answer both questions.
export function bodyVariants(r: HttpRequest): { bodies: RequestBody[]; activeId: string } {
  const bodies = Array.isArray(r.bodies) && r.bodies.length
    ? r.bodies
    : [{ id: newId(), name: 'Default', content: '' }];
  const activeId = bodies.some((b) => b.id === r.activeBodyId) ? r.activeBodyId! : bodies[0]!.id;
  return { bodies, activeId };
}

// Variants are addressed by name — which is the whole point of naming them.
// A repeated name resolves to the first, and the listing shows the clash.
export function findVariant(bodies: RequestBody[], name: string): RequestBody | undefined {
  return bodies.find((b) => b.name === name);
}

export function requireVariant(r: HttpRequest, bodies: RequestBody[], name: string): RequestBody {
  const b = findVariant(bodies, name);
  if (!b) {
    throw new Error(`Body "${name}" not found on "${r.name}". Stored: ${bodies.map((x) => x.name).join(', ')}`);
  }
  return b;
}

// What every body-variant tool answers with: the list as it now stands, so the
// caller never has to re-read the request to see what it did. Content is left
// out — it is what was just sent in, and the others can be large.
export function variantReport(collection: Collection, requestId: string, extra: Record<string, unknown>) {
  const r = (collection.requests || []).find((x) => x.id === requestId) as HttpRequest | undefined;
  const { bodies, activeId } = r
    ? bodyVariants(r)
    : { bodies: [] as RequestBody[], activeId: '' };
  const active = bodies.find((b) => b.id === activeId);
  return {
    collection_id: collection.id,
    request_id: requestId,
    ...extra,
    // A body is only sent when the type says there is one, however many
    // variants are stored — worth saying, or an added variant looks live.
    body_type: r ? r.bodyType || 'none' : 'none',
    active_body: active ? active.name : null,
    bodies: bodies.map((b) => ({
      name: b.name,
      active: b.id === activeId,
      chars: (b.content || '').length,
    })),
  };
}

function isShellResponse(r: HttpResponse | ShellResponse): r is ShellResponse {
  return 'kind' in r && r.kind === 'shell';
}

// Shape a backend response for tool output. `maxBodyChars` is the caller's
// own cap on the body (and a command's streams), over the default.
export function shapeResponse(r: HttpResponse | ShellResponse, maxBodyChars?: number) {
  // A shell test ran a command instead of sending anything: its verdict is the
  // exit code, and what it has to say is on the two streams. Reporting it in a
  // response's shape would mean calling an exit code a status.
  if (isShellResponse(r)) {
    return {
      exit_code: r.exitCode,
      time_ms: r.time,
      ...clipped('stdout', r.stdout || '', maxBodyChars),
      ...clipped('stderr', r.stderr || '', maxBodyChars),
    };
  }
  return {
    status: r.status,
    status_text: r.statusText,
    time_ms: r.time,
    size_bytes: r.size,
    headers: r.headers,
    // {name: value} parsed from Set-Cookie — store needed ones (e.g. an
    // HttpOnly refresh token) with set_env_var for later requests.
    cookies: r.cookies || {},
    // Binary responses (images, PDFs, zips) arrive base64-encoded rather than
    // as mangled UTF-8; say so instead of letting it look like garbled text.
    ...(r.bodyEncoding === 'base64' ? { body_encoding: 'base64' } : {}),
    ...clipped('body', r.body || '', maxBodyChars),
  };
}
