import type { Flow, SuiteReport } from '../types.ts';

// Every flow in a folder, run one after another: while it runs, and then each
// flow's verdict. Clicking a flow opens it with that run's report on it.
interface SuiteRunModalProps {
  folderName: string;
  flows: Flow[];
  report: SuiteReport | null;
  error: string | null;
  onOpenFlow: (flow: Flow) => void;
  onStop: () => void;
  onClose: () => void;
}

export default function SuiteRunModal({
  folderName, flows, report, error, onOpenFlow, onStop, onClose,
}: SuiteRunModalProps) {
  const running = !report && !error;
  const failed = report ? report.flows.filter((r) => !r.ok).length : 0;
  return (
    <div
      className="modal-backdrop"
      onClick={(e) => { if (e.target === e.currentTarget && !running) onClose(); }}
    >
      <div className="modal run-history">
        <h3>Run all — {folderName}</h3>
        {running && <div className="hint-inline">Running {flows.length} flow{flows.length === 1 ? '' : 's'}…</div>}
        {error && <div className="err">{error}</div>}
        {report && (
          <>
            <div className={`flow-summary ${report.ok ? 'ok' : 'err'}`}>
              {report.ok ? '✓ All flows passed' : `✗ ${failed} of ${report.flows.length} flows failed`}
              <span className="hint-inline"> · {report.durationMs} ms</span>
            </div>
            <table className="run-history-table">
              <tbody>
                {report.flows.map((r) => {
                  const f = flows.find((x) => x.id === r.flowId);
                  const bad = r.steps.filter((s) => !s.ok && !s.skipped).length;
                  return (
                    <tr key={r.flowId} onClick={() => f && onOpenFlow(f)}>
                      <td className={r.ok ? 'ok' : 'err'}>{r.ok ? '✓' : '✗'}</td>
                      <td>{r.name}</td>
                      <td>{bad ? `${bad} of ${r.steps.length} failed` : `${r.steps.length} steps`}</td>
                      <td className="num">{r.durationMs} ms</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </>
        )}
        <div className="modal-actions">
          <span className="spacer" />
          {running
            ? <button className="btn-cancel" onClick={onStop}>Stop</button>
            : <button className="btn-send" onClick={onClose}>Close</button>}
        </div>
      </div>
    </div>
  );
}
