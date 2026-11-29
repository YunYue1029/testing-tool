import { useEffect, useState } from 'react';
import { api } from '../api.ts';
import type { FlowReport, RunSummary } from '../types.ts';

// A flow's last runs, newest first. Picking one puts its report back on the
// flow, marked as a past run — "it passed yesterday" becomes something to look
// at rather than remember.
interface RunHistoryModalProps {
  flowId: string;
  onPick: (report: FlowReport) => void;
  onClose: () => void;
}

function when(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
}

export default function RunHistoryModal({ flowId, onPick, onClose }: RunHistoryModalProps) {
  const [runs, setRuns] = useState<RunSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [opening, setOpening] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    api.listFlowRuns(flowId)
      .then((list) => { if (live) setRuns(list); })
      .catch((e: Error) => { if (live) setError(e.message); });
    return () => { live = false; };
  }, [flowId]);

  async function open(runId: string) {
    setOpening(runId);
    try {
      onPick(await api.getFlowRun(flowId, runId));
    } catch (e) {
      setError((e as Error).message);
      setOpening(null);
    }
  }

  return (
    <div
      className="modal-backdrop"
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
      onKeyDown={(e) => { if (e.key === 'Escape') onClose(); }}
    >
      <div className="modal run-history">
        <h3>Run history</h3>
        {error && <div className="err">{error}</div>}
        {!runs && !error && <div className="hint-inline">Loading…</div>}
        {runs && runs.length === 0 && <div className="hint-inline">No runs yet</div>}
        {runs && runs.length > 0 && (
          <table className="run-history-table">
            <tbody>
              {runs.map((r) => (
                <tr
                  key={r.runId}
                  className={opening === r.runId ? 'opening' : ''}
                  onClick={() => open(r.runId)}
                >
                  <td className={r.ok ? 'ok' : 'err'}>{r.ok ? '✓' : '✗'}</td>
                  <td>{when(r.startedAt)}</td>
                  <td>{r.failed ? `${r.failed} of ${r.steps} failed` : `${r.steps} steps`}</td>
                  <td className="num">{r.durationMs} ms</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <div className="modal-actions">
          <span className="spacer" />
          <button className="btn-send" onClick={onClose}>Close</button>
        </div>
      </div>
    </div>
  );
}
