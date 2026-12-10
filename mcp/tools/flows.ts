// Flows: steps chained into a feature test, the folder tree they are filed
// in, and running one.
import { z } from 'zod';
import { api } from '../api.ts';
import { folderPath } from '../../server/resolve.ts';
import {
  clipped, flowOut, pinStepBodies, requireEnv, stepIn, stepsFromMcp, varsToRows, varValue,
} from '../shape.ts';
import type { FlowReport, StepReport } from '../../server/types.ts';
import type { Tool } from '../server.ts';

// One step of a report, compact on purpose: a passing step is one line, a
// failing one carries what broke, what was sent and the head of the body — a
// full report of every passing step's response would crowd out the reason the
// run actually failed.
function stepOut(s: StepReport, maxBody?: number): unknown {
  if (s.skipped) return `- ${s.name}: skipped (${s.skipped})`;
  // A shell step has no status to report; its exit code is the verdict.
  const verdict = s.mode === 'shell' ? `exit ${s.exitCode}` : s.status;
  const tries = s.attempts ? `, ${s.attempts} attempts` : '';
  if (s.ok) {
    const got = s.extracted && Object.keys(s.extracted).length
      ? ` -> ${Object.entries(s.extracted).map(([k, v]) => `${k}=${v.length > 60 ? `${v.slice(0, 60)}…` : v}`).join(', ')}`
      : '';
    return `PASS ${s.name}: ${verdict} (${s.timeMs}ms${tries})${got}`;
  }
  return {
    step: s.name,
    step_id: s.id,
    status: verdict,
    ...(s.attempts ? { attempts: s.attempts } : {}),
    failed: (s.assertions || []).filter((a) => !a.ok).map((a) => a.detail),
    // What the step sent, with this run's variables resolved into it — a
    // step usually fails because the call was not the one intended, and
    // the saved request cannot show that: an id captured two steps back
    // only exists in the url and body that actually went out.
    ...(s.mode === 'shell'
      ? { sent: s.command }
      : s.request
        ? {
          sent: `${s.request.method} ${s.request.url}`,
          ...(s.request.body ? clipped('sent_body', s.request.body, maxBody) : {}),
        }
        : {}),
    ...(s.error ? { error: s.error } : {}),
    ...(s.hint ? { hint: s.hint } : {}),
    ...(s.script && s.script.error ? { script_error: s.script.error } : {}),
    // What the script printed — the only view of what it saw.
    ...(s.script && s.script.logs ? { script_logs: s.script.logs.slice(-50) } : {}),
    // Where a failing command explains itself — and, when the shell the
    // run was sharing had died, that this one started from nothing.
    ...(s.shell && s.shell.stderr ? clipped('stderr', s.shell.stderr, maxBody) : {}),
    ...(s.freshShell ? { fresh_shell: true } : {}),
    // The report carries the whole body for every step; a failure report
    // here wants the head of it, not twenty thousand characters.
    ...(s.response && s.response.body ? clipped('body', s.response.body, maxBody) : {}),
  };
}

function reportOut(report: FlowReport, maxBody?: number) {
  if (!report.steps.length) {
    return { flow: report.name, ok: true, note: 'This flow has no steps yet — nothing ran.' };
  }
  return {
    flow: report.name,
    flow_id: report.flowId,
    ok: report.ok,
    ...(report.runId ? { run_id: report.runId } : {}),
    started_at: report.startedAt,
    duration_ms: report.durationMs,
    steps: report.steps.map((s) => stepOut(s, maxBody)),
    vars: report.vars,
  };
}

export function register(tool: Tool): void {
  tool('list_flows', {
    title: 'List flows',
    description:
      'List flows (flow_id, name, description, folder, environment, step_count) and the flow folder ' +
      'tree they are filed in.',
    inputSchema: {},
  }, async () => {
    const [list, folders] = await Promise.all([api.listFlows(), api.listFlowFolders()]);
    // Pinned environments are named the way save_flow takes them; the listing
    // is skipped when no flow is pinned.
    const envs = list.some((f) => f.environmentId) ? await api.listEnvironments() : [];
    return {
      folders: folders.map((f) => ({
        folder_id: f.id,
        name: f.name,
        parent_folder_id: f.parentId || null,
        path: folderPath(folders, f.id),
      })),
      flows: list.map((f) => {
        const env = f.environmentId ? envs.find((e) => e.id === f.environmentId) : undefined;
        return {
          flow_id: f.id,
          name: f.name,
          description: f.description || '',
          folder_id: f.folderId || null,
          folder: f.folderId ? folderPath(folders, f.folderId) : null,
          environment: env ? env.name : null,
          // A count, not the list: get_flow has the steps themselves.
          step_count: (f.steps || []).length,
          updated_at: f.updatedAt,
        };
      }),
    };
  });

  tool('create_flow_folder', {
    title: 'Create a flow folder',
    description:
      'Create a folder to file flows under (nest with parent_folder_id). Organisation only, no URL ' +
      'meaning — name it after the feature the flows cover.',
    inputSchema: {
      name: z.string(),
      parent_folder_id: z.string().optional(),
    },
  }, async ({ name, parent_folder_id }) => {
    const { folder, folders } = await api.createFlowFolder({
      name, parentId: parent_folder_id || null,
    });
    return { folder_id: folder.id, name: folder.name, path: folderPath(folders, folder.id) };
  });

  tool('update_flow_folder', {
    title: 'Rename or move a flow folder',
    description:
      'Rename a flow folder (name) or move it under another (parent_folder_id; "" for the top ' +
      'level). Its flows and sub-folders go with it.',
    inputSchema: {
      folder_id: z.string(),
      name: z.string().optional(),
      parent_folder_id: z.string().optional(),
    },
  }, async ({ folder_id, name, parent_folder_id }) => {
    const folders = await api.patchFlowFolder(folder_id, {
      ...(name !== undefined ? { name } : {}),
      ...(parent_folder_id !== undefined ? { parentId: parent_folder_id || null } : {}),
    });
    const f = folders.find((x) => x.id === folder_id)!;
    return {
      folder_id: f.id, name: f.name, parent_folder_id: f.parentId || null, path: folderPath(folders, f.id),
    };
  });

  tool('get_flow', {
    title: 'Get a flow',
    description:
      'One flow in save_flow\'s input shape: edit what comes back and pass it to save_flow, keeping ' +
      'each step\'s id.',
    inputSchema: { flow_id: z.string() },
  }, async ({ flow_id }) => {
    const f = await api.getFlow(flow_id);
    if (!f) throw new Error(`Flow "${flow_id}" not found`);
    // The listing is only needed to name the pinned environment; unpinned,
    // varsOut fetches it itself when a var varies by environment.
    const envs = f.environmentId ? await api.listEnvironments() : undefined;
    return flowOut(f, envs);
  });

  tool('save_flow', {
    title: 'Save a flow',
    description:
      'Create (no flow_id) or update (flow_id) a flow: name, description, folder_id, environment, ' +
      'vars, shell_session, shell_cwd, cookie_jar and steps — each mode "inline" ' +
      '(inline:{method,url,headers,params,body_type,body,auth,follow_redirects}), "shell" ' +
      '(command, cwd) or "saved" (collection_id + request_id, optional body_variant), with extract, assert, when, script, ' +
      'always, enabled, retry, timeout_ms, overrides. steps always replace the stored list ' +
      'whole; on update every other omitted field is kept (omitting folder_id leaves a new flow ' +
      'at the root). environment pins ' +
      'every run to one environment — leave it out unless the flow only makes sense against one ' +
      'deployment. See the instructions for how to write steps.',
    inputSchema: {
      flow_id: z.string().optional(),
      name: z.string(),
      description: z.string().optional(),
      folder_id: z.string().optional(),
      environment: z.string().optional(),
      vars: z.record(z.string(), varValue).optional(),
      // What the flow's shell steps run in, for all of them at once.
      shell_session: z.boolean().optional(),
      shell_cwd: z.string().optional(),
      // Carry cookies between steps (per host), the way a browser does.
      cookie_jar: z.boolean().optional(),
      steps: z.array(stepIn),
    },
  }, async ({
    flow_id, name, description, folder_id, environment, vars, shell_session, shell_cwd, cookie_jar, steps,
  }) => {
    // An update that says nothing about a field keeps it — editing a step
    // should not quietly wipe the inputs the flow runs with, unpin it or move
    // it to the root. Only the steps are always replaced whole.
    const prev = flow_id ? await api.getFlow(flow_id) : null;
    if (flow_id && !prev) throw new Error(`Flow "${flow_id}" not found`);
    let environmentId: string | null = prev ? prev.environmentId : null;
    if (environment !== undefined) {
      environmentId = environment ? (await requireEnv(environment)).id : null;
    }
    const shaped = stepsFromMcp(steps || []);
    await pinStepBodies(steps || [], shaped, prev);
    const record = {
      name,
      description: description !== undefined ? description : (prev ? prev.description || '' : ''),
      folderId: folder_id !== undefined ? (folder_id || null) : (prev ? prev.folderId || null : null),
      environmentId,
      vars: vars !== undefined
        ? await varsToRows(vars)
        : (prev ? prev.vars || [] : []),
      shell: {
        session: shell_session !== undefined
          ? shell_session
          : (!prev || !prev.shell || prev.shell.session !== false),
        cwd: shell_cwd !== undefined ? shell_cwd : ((prev && prev.shell && prev.shell.cwd) || ''),
      },
      cookieJar: cookie_jar !== undefined ? cookie_jar : !!(prev && prev.cookieJar),
      steps: shaped,
    };
    const saved = flow_id
      ? await api.updateFlow(flow_id, { ...record, id: flow_id })
      : await api.createFlow(record);
    return {
      flow_id: saved.id, name: saved.name, folder_id: saved.folderId || null,
      steps: saved.steps.length,
    };
  });

  tool('run_flow', {
    title: 'Run a flow',
    description:
      'Run every step in order: passing steps reported as one line each, failures with the ' +
      'assertion that broke, what was sent and the response body. environment overrides the flow\'s ' +
      'pinned one; max_body_chars raises the body cap. The run is kept in the flow\'s history ' +
      '(run_id); its vars can seed run_flow_step.',
    inputSchema: {
      flow_id: z.string(),
      environment: z.string().optional(),
      max_body_chars: z.number().int().positive().optional(),
    },
  }, async ({ flow_id, environment, max_body_chars }) => {
    const report = await api.runFlow(flow_id, { environment });
    return reportOut(report, max_body_chars);
  });

  tool('run_flow_step', {
    title: 'Run one flow step',
    description:
      'Run a single step of a flow on its own, for the loop of fixing one step without sitting ' +
      'through the ones before it. vars seeds the run — pass the vars a previous run_flow ' +
      'returned, so {{ids}} earlier steps captured still resolve. Not kept in the run history.',
    inputSchema: {
      flow_id: z.string(),
      step_id: z.string(),
      environment: z.string().optional(),
      vars: z.record(z.string(), z.string()).optional(),
      max_body_chars: z.number().int().positive().optional(),
    },
  }, async ({ flow_id, step_id, environment, vars, max_body_chars }) => {
    const report = await api.runFlowStep(flow_id, step_id, { environment, vars });
    const s = report.steps[0];
    return {
      flow: report.name,
      ok: report.ok,
      step: s ? stepOut(s, max_body_chars) : null,
      vars: report.vars,
    };
  });

  tool('run_flows', {
    title: 'Run several flows',
    description:
      'Run every flow in a flow folder (sub-folders included), or the flows named in flow_ids, ' +
      'or with neither every flow — a regression pass. One line per passing flow; a failing ' +
      'flow carries its failed steps. Each run is kept in its flow\'s history.',
    inputSchema: {
      folder_id: z.string().optional(),
      flow_ids: z.array(z.string()).optional(),
      environment: z.string().optional(),
      max_body_chars: z.number().int().positive().optional(),
    },
  }, async ({ folder_id, flow_ids, environment, max_body_chars }) => {
    const suite = await api.runFlows({ folder_id, flow_ids, environment });
    const failed = suite.flows.filter((r) => !r.ok);
    return {
      ok: suite.ok,
      passed: suite.flows.length - failed.length,
      total: suite.flows.length,
      duration_ms: suite.durationMs,
      flows: suite.flows.map((r) => (r.ok
        ? `PASS ${r.name} (${r.steps.length} steps, ${r.durationMs}ms)`
        : {
          flow: r.name,
          flow_id: r.flowId,
          run_id: r.runId,
          failed_steps: r.steps.filter((st) => !st.ok && !st.skipped).map((st) => stepOut(st, max_body_chars)),
        })),
    };
  });

  tool('list_flow_runs', {
    title: 'List a flow\'s past runs',
    description:
      'The last runs of a flow, newest first (run_id, ok, started_at, duration, failed step count). ' +
      'With run_id, that run\'s report in run_flow\'s shape instead.',
    inputSchema: {
      flow_id: z.string(),
      run_id: z.string().optional(),
      max_body_chars: z.number().int().positive().optional(),
    },
  }, async ({ flow_id, run_id, max_body_chars }) => {
    if (run_id) return reportOut(await api.getFlowRun(flow_id, run_id), max_body_chars);
    const list = await api.listFlowRuns(flow_id);
    return list.map((r) => ({
      run_id: r.runId,
      ok: r.ok,
      started_at: r.startedAt,
      duration_ms: r.durationMs,
      steps: r.steps,
      failed: r.failed,
    }));
  });

  tool('delete_flow', {
    title: 'Delete a flow',
    description:
      'Delete a flow and its steps. The saved requests it pointed at are not touched.',
    inputSchema: { flow_id: z.string() },
  }, async ({ flow_id }) => {
    const f = await api.getFlow(flow_id);
    if (!f) throw new Error(`Flow "${flow_id}" not found`);
    const res = await api.deleteFlow(f.id);
    return { deleted_flow_id: f.id, name: f.name, steps: (f.steps || []).length, ok: res.ok };
  });

  tool('delete_flow_folder', {
    title: 'Delete a flow folder',
    description:
      'Delete a flow folder with the folders nested inside it and every flow in any of them. To ' +
      'keep the flows, move them out first with save_flow folder_id.',
    inputSchema: { folder_id: z.string() },
  }, async ({ folder_id }) => {
    const before = await api.listFlowFolders();
    const target = before.find((f) => f.id === folder_id);
    if (!target) throw new Error(`Flow folder "${folder_id}" not found`);
    const flowsBefore = await api.listFlows();
    const out = await api.deleteFlowFolder(folder_id);
    const gone = new Set(out.deletedFlows || []);
    return {
      deleted_folder_id: folder_id,
      name: target.name,
      path: folderPath(before, folder_id),
      deleted_folders: before
        .filter((f) => !(out.folders || []).some((g) => g.id === f.id))
        .map((f) => ({ folder_id: f.id, name: f.name })),
      deleted_flows: flowsBefore
        .filter((f) => gone.has(f.id))
        .map((f) => ({ flow_id: f.id, name: f.name })),
    };
  });
}
