import { useEffect } from 'react';
import { RequestOptions } from './AddStepModal.tsx';
import RequestAuthEditor from './RequestAuthEditor.tsx';
import KeyValueEditor from './KeyValueEditor.tsx';
import CodeEditor from './CodeEditor.tsx';
import HelpTip from './HelpTip.tsx';
import useRowList from '../useRowList.ts';
import {
  emptyInlineRequest, METHODS, fitToContent, isShellTest, withBodyOverride,
} from '../util.ts';
import type {
  Assertion, AssertOp, Collection, Condition, Extraction, InlineBodyType, InlineRequest, Step,
  StepMode, ValueSource,
} from '../types.ts';

// The three things a step can be, with the reason you would pick each. The
// choice decides what the rest of this dialog asks for, so it reads as a row of
// three rather than a dropdown that hides two of them.
const MODES = [
  ['saved', 'Saved', 'A request already in a collection.'],
  ['inline', 'Direct', 'Type the request here. A step that exists to exercise a case is a test — saving it would file a test case among the collection’s real endpoints.'],
  ['shell', 'Shell', 'A command, for the part of a feature no response shows: that the row really landed, the file was written, the queue drained.'],
];

const SOURCES = ['status', 'body', 'header', 'cookie', 'time'];
// What a shell step has instead: its verdict and the two streams it wrote.
const SHELL_SOURCES = ['exit_code', 'stdout', 'stderr', 'time'];
// Sources that are a single value rather than a document, so there is nothing
// for a path to dig into.
const PATHLESS = ['status', 'time', 'exit_code'];
const OPS = [
  'eq', 'neq', 'exists', 'missing', 'contains', 'not_contains', 'matches',
  'lt', 'gt', 'lte', 'gte', 'type',
];
const NO_VALUE = ['exists', 'missing'];
const BODY_TYPES = ['none', 'json', 'text'];

// Everything about one step that isn't visible on the flow: what it runs, and
// the extractions, assertions and script hung off it. A dialog rather than an
// panel opening in place, because a step's settings are long enough to push the
// rest of the flow off screen — and reading the flow is what the list is for.
interface StepEditModalProps {
  step: Step;
  index: number;
  label: string;
  collections: Collection[];
  onChange: (step: Step) => void;
  onClose: () => void;
}

export default function StepEditModal(
  { step, index, label, collections, onChange, onClose }: StepEditModalProps,
) {
  const inline = step.mode === 'inline';
  // The saved test this step points at, when it points at one: a saved shell
  // test runs a command, so the rows below have to offer a command's sources
  // rather than a response's — otherwise a step asserting on stdout could only
  // be written by picking `body` and hoping.
  const picked = (step.mode || 'saved') === 'saved' && step.requestId
    ? ((collections.find((c) => c.id === step.collectionId) || {}).requests || [])
      .find((r) => r.id === step.requestId)
    : null;
  const shell = step.mode === 'shell';
  const savedShell = !!(picked && picked.kind === 'shell');
  // The saved request this step points at, when that request is an HTTP one:
  // the body below is copied off it, and a shell test has no body to copy.
  const savedHttp = picked && !isShellTest(picked) ? picked : null;
  // Whether this step ends up with a command's result to read, whichever way it
  // got there — that is what the extract and assert rows below ask about.
  const readsShell = shell || savedShell;
  const sources = readsShell ? SHELL_SOURCES : SOURCES;
  const req = step.request || emptyInlineRequest();

  const set = (patch: Partial<Step>) => onChange({ ...step, ...patch });

  // The body variants of the saved request this step points at, and the one
  // the step is pinned to. Only a json or text body sends a variant; 'none'
  // sends nothing and a form sends its fields as they stand under Tests.
  const sendsVariant = !!savedHttp && (savedHttp.bodyType === 'json' || savedHttp.bodyType === 'text');
  const variants = (savedHttp && savedHttp.bodies) || [];
  const pinned = variants.find((b) => b.id === step.bodyId);

  // Pin a step that has no variant yet to the one active under Tests — when a
  // request is picked, and for a step saved before steps pinned one. From then
  // on the step keeps it, so switching the active body under Tests to try
  // something leaves the flow alone. Such an older step may carry a copy of
  // the body taken back then; the variant that copy matches is the one it
  // meant, and the copy is dropped for it.
  useEffect(() => {
    if (!savedHttp || step.bodyId || !variants.length) return;
    const legacy = step.overrides?.body;
    const match = legacy != null ? variants.find((b) => b.content === legacy) : undefined;
    const active = variants.find((b) => b.id === savedHttp.activeBodyId) || variants[0]!;
    set({
      bodyId: (match || active).id,
      ...(match ? { overrides: withBodyOverride(step.overrides, undefined) } : {}),
    });
    // Deliberately not `savedHttp`: the collections refetch on every save, and
    // a new object each time would re-run this for nothing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step.mode, step.collectionId, step.requestId, step.bodyId, !!savedHttp]);
  // Patch the request typed into a step, filling in the defaults for a step
  // saved before inline requests existed.
  const setInline = (patch: Partial<InlineRequest>) =>
    set({ request: { ...emptyInlineRequest(), ...(step.request || {}), ...patch } });

  // The three lists hung off a step, each edited with a trailing blank so
  // there is nothing to click to add a row. Every field of an assert row
  // carries a default, so the blanks say what a pristine row looks like.
  const wh = useRowList<Condition>(step.when, (when) => set({ when }), { var: '', op: 'missing', value: '' });
  const ex = useRowList<Extraction>(
    step.extract, (extract) => set({ extract }), { var: '', from: readsShell ? 'stdout' : 'body', path: '' },
  );
  const as = useRowList<Assertion>(
    step.assert, (assert) => set({ assert }),
    { source: readsShell ? 'exit_code' : 'status', path: '', op: 'eq', value: '' },
  );

  return (
    // Every edit lands on the flow as it is typed, so there is nothing to
    // cancel — clicking away is a perfectly good way to be finished.
    <div
      className="modal-backdrop"
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div className="modal modal-wide">
        {/* Says which step this is, no more: the name is edited on the row,
            and one field in two places is one field too many. */}
        <h3>Step {index + 1}{label ? ` — ${label}` : ''}</h3>

        {/* First, because it decides whether anything below happens at all. */}
        <div className="field-label">
          Run only if — every row must hold, or the step is skipped (not failed). An empty
          value counts as <code>missing</code>, so a lookup that found nothing can gate a create.
        </div>
        <table className="kv">
          <tbody>
            {wh.shown.map((c, k) => {
                const update = (patch: Partial<Condition>) => wh.update(k, patch);
                return (
                  <tr key={wh.keyOf(c)}>
                    <td><input
                      value={c.var || ''}
                      placeholder="customer_id"
                      onChange={(e) => update({ var: e.target.value })}
                    /></td>
                    <td className="narrow"><select
                      value={c.op || 'eq'}
                      onChange={(e) => update({ op: e.target.value as AssertOp })}
                    >{OPS.map((o) => <option key={o} value={o}>{o}</option>)}</select></td>
                    <td><input
                      value={c.value || ''}
                      placeholder={NO_VALUE.includes(c.op || '') ? '—' : 'value or {{var}}'}
                      disabled={NO_VALUE.includes(c.op || '')}
                      onChange={(e) => update({ value: e.target.value })}
                    /></td>
                    <td className="kv-del">
                      {!wh.untouched(c) && <button title="Remove" onClick={() => wh.remove(k)}>×</button>}
                    </td>
                  </tr>
                );
              })}
          </tbody>
        </table>

        <div className="field-label">What it runs</div>
        {/* Three ways to say what a step does; each one's settings are kept
            whichever is active, so switching back costs nothing. Each carries
            its own reason as a tooltip: the button is the thing you are already
            pointing at when you want to know. */}
        <div className="modal-modes">
          {MODES.map(([value, label, why]) => (
            <button
              key={value}
              type="button"
              title={why}
              className={(step.mode || 'saved') === value ? 'active' : ''}
              onClick={() => set({ mode: value as StepMode })}
            >{label}</button>
          ))}
        </div>
        <div className="step-what">
          {!shell && (
            <select
              value={step.collectionId || ''}
              title={inline
                ? 'Optional — only lends this step its base URL and default auth'
                : 'Which collection the request lives in'}
              onChange={(e) => set({ collectionId: e.target.value || null, requestId: null, bodyId: undefined })}
            >
              <option value="">{inline ? 'No collection' : 'Collection…'}</option>
              {collections.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          )}
          {!inline && !shell && (
            <select
              value={step.requestId || ''}
              disabled={!step.collectionId}
              onChange={(e) => set({ requestId: e.target.value || null, bodyId: undefined })}
            >
              <option value="">Request…</option>
              <RequestOptions collections={collections} collectionId={step.collectionId} />
            </select>
          )}
        </div>

        {/* A saved shell test: the command lives on the test, so it is shown
            here rather than offered for editing — one command in two places is
            one too many, and the other flows pointing at it would not see the
            edit anyway. */}
        {savedShell && (
          <div className="step-shell-cmd" title="Edit it where it is saved, under Tests">
            <code>{picked.command || '(no command yet)'}</code>
          </div>
        )}

        {/* Which of the request's bodies this step sends. The text is shown,
            not edited: it is written under Tests, and one body in two places
            is one too many. */}
        {sendsVariant && (
          <>
            <label className="field-label step-body-pick">
              Body
              <select
                value={pinned ? pinned.id : ''}
                onChange={(e) => set({ bodyId: e.target.value })}
              >
                {!pinned && <option value="">{step.bodyId ? '(deleted — pick another)' : '—'}</option>}
                {variants.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
              </select>
              <HelpTip>
                This step always sends the body picked here. Switching the active body under
                Tests does not change it; editing this body's text there does.
              </HelpTip>
            </label>
            {pinned && (
              <div className="step-shell-cmd step-body-copy">
                <code>{pinned.content || '(empty body)'}</code>
              </div>
            )}
          </>
        )}

        {/* A body set on the step itself (save_flow overrides.body) wins over
            the variant — worth showing, since it is what actually goes out. */}
        {savedHttp && step.overrides?.body != null && (
          <>
            <div className="field-label">
              Step’s own body
              <HelpTip>Sent instead of the body picked above.</HelpTip>
              <button
                type="button"
                className="btn-secondary step-body-remove"
                onClick={() => set({ overrides: withBodyOverride(step.overrides, undefined) })}
              >Remove</button>
            </div>
            <div className="step-shell-cmd step-body-copy">
              <code>{step.overrides.body || '(empty body)'}</code>
            </div>
          </>
        )}

        {/* A multipart form has no single string to copy, so it stays the
            request's — worth saying, since every other saved step here does
            carry a copy. */}
        {savedHttp && savedHttp.bodyType === 'form' && (
          <div className="step-body-follows">
            Sends the request’s form fields as they stand under Tests.
          </div>
        )}

        {inline && (
          <div className="step-request">
            <select
              className="step-method"
              value={req.method || 'GET'}
              onChange={(e) => setInline({ method: e.target.value })}
            >{METHODS.map((m) => <option key={m} value={m}>{m}</option>)}</select>
            <input
              className="step-url"
              value={req.url || ''}
              placeholder="{{base_url}}/widgets/{{widget_id}}"
              onChange={(e) => setInline({ url: e.target.value })}
            />
          </div>
        )}

        {/* No per-step working directory: the flow runs in one shell, and where
            that shell starts is a property of the flow, set once on its bar. A
            step that quietly cd'd somewhere would change the ground under every
            step after it — a scenario no flow here has ever wanted. */}
        {shell && (
          <div className="step-request step-request-shell">
            <textarea
              className="step-url step-command"
              value={step.command || ''}
              placeholder='docker exec db psql -tAc "select count(*) from users where id={{user_id}}"'
              spellCheck={false}
              rows={2}
              ref={fitToContent}
              onChange={(e) => { fitToContent(e.target); set({ command: e.target.value }); }}
            />
            <input
              className="step-timeout"
              type="number"
              min="0"
              value={step.timeout || ''}
              placeholder="30000"
              title="Timeout in ms — the command is killed past it (default 30000)"
              onChange={(e) => set({ timeout: Number(e.target.value) || undefined })}
            />
          </div>
        )}

        <div className="flow-step-flags">
          <label title="Unchecked steps are skipped">
            <input
              type="checkbox"
              checked={step.enabled !== false}
              onChange={(e) => set({ enabled: e.target.checked })}
            /> enabled
          </label>
          <label title="Runs even after an earlier step failed — use it for cleanup">
            <input
              type="checkbox"
              checked={!!step.always}
              onChange={(e) => set({ always: e.target.checked })}
            /> always run (teardown)
          </label>
          <label className="step-retry">
            retry
            <input
              type="number"
              min="0"
              max="100"
              value={step.retry ? step.retry.times : ''}
              placeholder="0"
              onChange={(e) => {
                const times = Math.floor(Number(e.target.value));
                set({
                  retry: times > 0
                    ? { times, intervalMs: step.retry ? step.retry.intervalMs : 1000 }
                    : undefined,
                });
              }}
            />
            × every
            <input
              type="number"
              min="0"
              step="100"
              value={step.retry ? step.retry.intervalMs : ''}
              placeholder="1000"
              disabled={!step.retry}
              onChange={(e) => step.retry && set({
                retry: { ...step.retry, intervalMs: Math.max(0, Number(e.target.value) || 0) },
              })}
            />
            ms
            <HelpTip>
              A failing step is tried again this many more times before it counts as failed —
              for what only becomes true after a while, like a job finishing.
            </HelpTip>
          </label>
          {!shell && (
            <label className="step-retry">
              timeout
              <input
                type="number"
                min="0"
                value={step.timeout || ''}
                placeholder="30000"
                onChange={(e) => set({ timeout: Number(e.target.value) || undefined })}
              />
              ms
            </label>
          )}
        </div>

        {inline && (
          <>
            {/* The reason a step needs its own say: a login typed into a flow
                must go out unauthenticated, and until now an inline step could
                only inherit. */}
            <RequestAuthEditor
              key={step.id}
              label="Auth"
              auth={req.auth}
              collectionName={(collections.find((c) => c.id === step.collectionId) || {}).name}
              onChange={(auth) => setInline({ auth })}
            />

            <label className="check-row">
              <input
                type="checkbox"
                checked={req.followRedirects !== false}
                onChange={(e) => setInline({ followRedirects: e.target.checked ? undefined : false })}
              />
              Follow redirects
              <HelpTip>
                Unchecked, a 3xx is the answer itself — assert on its status and{' '}
                <code>location</code> header.
              </HelpTip>
            </label>

            <div className="field-label">Headers</div>
            <KeyValueEditor
              rows={req.headers}
              onChange={(headers) => setInline({ headers })}
              keyPlaceholder="Authorization"
              valuePlaceholder="Bearer {{token}}"
            />

            <div className="field-label">Query params</div>
            <KeyValueEditor
              rows={req.params}
              onChange={(params) => setInline({ params })}
              keyPlaceholder="page"
              valuePlaceholder="1"
            />

            <div className="field-label">
              Body
              <span className="body-type inline-body-type">
                {BODY_TYPES.map((t) => (
                  <label key={t}>
                    <input
                      type="radio"
                      name={`bodyType-${step.id}`}
                      checked={(req.bodyType || 'none') === t}
                      onChange={() => setInline({ bodyType: t as InlineBodyType })}
                    />
                    {t.toUpperCase()}
                  </label>
                ))}
              </span>
            </div>
            {(req.bodyType || 'none') !== 'none' && (
              <CodeEditor
                className="step-body-code"
                lang={req.bodyType === 'json' ? 'json' : 'text'}
                value={req.body || ''}
                placeholder={req.bodyType === 'json' ? '{\n  "key": "value"\n}' : 'Request body'}
                onChange={(body) => setInline({ body })}
              />
            )}
          </>
        )}

        <div className="field-label">
          Extract — capture a value for later steps to use as <code>{'{{var}}'}</code>
        </div>
        <table className="kv">
          <tbody>
            {ex.shown.map((e, k) => (
                <tr key={ex.keyOf(e)}>
                  <td><input
                    value={e.var || ''} placeholder="variable"
                    onChange={(ev) => ex.update(k, { var: ev.target.value })}
                  /></td>
                  <td className="narrow"><select
                    value={e.from || (readsShell ? 'stdout' : 'body')}
                    onChange={(ev) => ex.update(k, { from: ev.target.value as ValueSource })}
                  >{sources.map((s) => <option key={s} value={s}>{s}</option>)}</select></td>
                  <td><input
                    value={e.path || ''}
                    placeholder={PATHLESS.includes(e.from || '') ? '—' : 'data.id'}
                    disabled={PATHLESS.includes(e.from || '')}
                    onChange={(ev) => ex.update(k, { path: ev.target.value })}
                  /></td>
                  <td className="kv-del">
                    {!ex.untouched(e) && <button title="Remove" onClick={() => ex.remove(k)}>×</button>}
                  </td>
                </tr>
              ))}
          </tbody>
        </table>

        <div className="field-label">
          {readsShell
            ? 'Assert — what the command must have done. Without a row here a non-zero exit fails the step on its own.'
            : 'Assert — what the response must look like'}
        </div>
        <table className="kv">
          <tbody>
            {as.shown.map((a, k) => {
                const update = (patch: Partial<Assertion>) => as.update(k, patch);
                return (
                  <tr key={as.keyOf(a)}>
                    <td className="narrow"><select
                      value={a.source || (readsShell ? 'exit_code' : 'status')}
                      onChange={(e) => update({ source: e.target.value as ValueSource })}
                    >{sources.map((s) => <option key={s} value={s}>{s}</option>)}</select></td>
                    <td><input
                      value={a.path || ''}
                      placeholder={PATHLESS.includes(a.source || '') ? '—' : 'data.id'}
                      disabled={PATHLESS.includes(a.source || '')}
                      onChange={(e) => update({ path: e.target.value })}
                    /></td>
                    <td className="narrow"><select
                      value={a.op || 'eq'}
                      onChange={(e) => update({ op: e.target.value as AssertOp })}
                    >{OPS.map((o) => <option key={o} value={o}>{o}</option>)}</select></td>
                    <td><input
                      value={a.value == null ? '' : String(a.value)}
                      placeholder={NO_VALUE.includes(a.op || '') ? '—' : (readsShell ? '0' : '200')}
                      disabled={NO_VALUE.includes(a.op || '')}
                      onChange={(e) => update({ value: e.target.value })}
                    /></td>
                    <td className="kv-del">
                      {!as.untouched(a) && <button title="Remove" onClick={() => as.remove(k)}>×</button>}
                    </td>
                  </tr>
                );
              })}
          </tbody>
        </table>

        <div className="field-label">
          Script — for checks the rows above can&apos;t express. <code>expect(cond, message)</code>,
          plus <code>res</code> and <code>env</code> (run-scoped here).
        </div>
        <CodeEditor
          className="step-body-code"
          lang="javascript"
          value={step.script || ''}
          placeholder={"expect(res.json().data.items.length > 0, 'list is not empty')"}
          onChange={(script) => set({ script })}
        />

        <div className="modal-actions">
          <span className="spacer" />
          <button className="btn-send" onClick={onClose}>Done</button>
        </div>
      </div>
    </div>
  );
}
