// Run flows from the command line, for CI: in this process, straight off the
// data directory — no backend needs to be running — with an exit code a
// pipeline can act on and, when asked, a JUnit XML file its test view reads.
//
//   node server/cli.ts [--flow <id|name>]... [--folder <id|path>] [--env <name|id>]
//                      [--junit <file>] [--data <dir>]
//
// With neither --flow nor --folder every flow runs. Exit code 0 when every flow
// passed, 1 when one failed, 2 when the command line itself was wrong.
import fs from 'node:fs';
import path from 'node:path';
import type { FlowReport, StepReport, SuiteReport } from './types.ts';

const USAGE = 'usage: node server/cli.ts [--flow <id|name>]... [--folder <id|path>] '
  + '[--env <name|id>] [--junit <file>] [--data <dir>]';

interface Args {
  flows: string[];
  folder?: string;
  env?: string;
  junit?: string;
  data?: string;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { flows: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i]!;
    const value = argv[i + 1];
    const need = (): string => {
      if (value === undefined || value.startsWith('--')) throw new Error(`${flag} needs a value`);
      i += 1;
      return value;
    };
    switch (flag) {
      case '--flow': args.flows.push(need()); break;
      case '--folder': args.folder = need(); break;
      case '--env': args.env = need(); break;
      case '--junit': args.junit = need(); break;
      case '--data': args.data = need(); break;
      case '-h': case '--help': console.log(USAGE); process.exit(0); break;
      default: throw new Error(`unknown argument ${flag}`);
    }
  }
  return args;
}

const xml = (s: unknown): string => String(s ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
  // Control characters are not allowed in XML 1.0 at all, even escaped.
  // eslint-disable-next-line no-control-regex
  .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');

// Why a step failed, in one line per reason.
function failureOf(s: StepReport): string[] {
  return [
    ...(s.error ? [s.error] : []),
    ...(s.assertions || []).filter((a) => !a.ok).map((a) => a.detail),
    ...(s.script && s.script.error ? [`script: ${s.script.error}`] : []),
  ];
}

// One <testsuite> per flow, one <testcase> per step.
function junit(suite: SuiteReport): string {
  const cases = (r: FlowReport) => r.steps.map((s, i) => {
    const name = xml(s.name || `Step ${i + 1}`);
    const time = ((s.timeMs || 0) / 1000).toFixed(3);
    const open = `    <testcase classname="${xml(r.name)}" name="${name}" time="${time}"`;
    if (s.skipped) return `${open}>\n      <skipped message="${xml(s.skipped)}"/>\n    </testcase>`;
    if (s.ok) return `${open}/>`;
    const why = failureOf(s);
    return `${open}>\n      <failure message="${xml(why[0] || 'failed')}">${xml(why.join('\n'))}</failure>\n    </testcase>`;
  });
  const suites = suite.flows.map((r) => {
    const failures = r.steps.filter((s) => !s.ok && !s.skipped).length;
    const skipped = r.steps.filter((s) => s.skipped).length;
    return `  <testsuite name="${xml(r.name)}" tests="${r.steps.length}" failures="${failures}" `
      + `skipped="${skipped}" time="${(r.durationMs / 1000).toFixed(3)}" timestamp="${xml(r.startedAt)}">\n`
      + `${cases(r).join('\n')}\n  </testsuite>`;
  });
  return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites>\n${suites.join('\n')}\n</testsuites>\n`;
}

async function main(): Promise<number> {
  let args: Args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`${(err as Error).message}\n${USAGE}`);
    return 2;
  }
  // store.ts resolves DATA_DIR as it loads, so it is set before the import.
  if (args.data) process.env.DATA_DIR = path.resolve(args.data);
  const { flows, flowFolders, runs, ensureDirs } = await import('./store.ts');
  const { runSuite } = await import('./flow.ts');
  const { folderPath, folderWithDescendants } = await import('./resolve.ts');
  const { findEnvironment } = await import('./runner.ts');
  await ensureDirs();

  if (args.env && !(await findEnvironment(args.env))) {
    console.error(`No environment "${args.env}"`);
    return 2;
  }

  const all = await flows.list();
  let picked = all;
  if (args.folder) {
    const folders = await flowFolders.list();
    const folder = folders.find((f) => f.id === args.folder)
      || folders.find((f) => folderPath(folders, f.id) === args.folder)
      || folders.find((f) => f.name === args.folder);
    if (!folder) {
      console.error(`No flow folder "${args.folder}"`);
      return 2;
    }
    const inside = folderWithDescendants(folders, folder.id);
    picked = picked.filter((f) => f.folderId && inside.includes(f.folderId));
  }
  if (args.flows.length) {
    const named = [];
    for (const ref of args.flows) {
      const f = picked.find((x) => x.id === ref) || picked.find((x) => x.name === ref);
      if (!f) {
        console.error(`No flow "${ref}"${args.folder ? ` in folder "${args.folder}"` : ''}`);
        return 2;
      }
      named.push(f);
    }
    picked = named;
  } else {
    picked = [...picked].sort((a, b) => a.name.localeCompare(b.name));
  }
  if (!picked.length) {
    console.error('No flows to run');
    return 2;
  }

  const suite = await runSuite(picked, {
    environmentId: args.env,
    onReport: async (r) => {
      const kept = await runs.save(r);
      const bad = r.steps.filter((s) => !s.ok && !s.skipped);
      console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}  (${r.steps.length} steps, ${r.durationMs} ms)`);
      for (const s of bad) {
        console.log(`      ✗ ${s.name || s.id}`);
        for (const why of failureOf(s)) console.log(`          ${why}`);
      }
      return kept;
    },
  });

  if (args.junit) {
    fs.mkdirSync(path.dirname(path.resolve(args.junit)), { recursive: true });
    fs.writeFileSync(args.junit, junit(suite));
  }
  const failed = suite.flows.filter((r) => !r.ok).length;
  console.log(`\n${suite.flows.length - failed}/${suite.flows.length} flows passed in ${suite.durationMs} ms`);
  return failed ? 1 : 0;
}

// Only when run as a command; the test imports junit() without running anything.
if (import.meta.filename === path.resolve(process.argv[1] || '')) {
  main().then((code) => process.exit(code), (err) => {
    console.error(err);
    process.exit(2);
  });
}

export { junit, parseArgs };
