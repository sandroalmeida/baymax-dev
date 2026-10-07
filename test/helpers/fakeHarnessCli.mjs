/* global process, console, setTimeout -- a Node script run by the fake CLI shims */
// A controlled stand-in for the `claude` and `codex` CLIs, used by the release gate.
// Installed on a test-only PATH as shims: `exec node fakeHarnessCli.mjs <cli> "$@"`.
//
// It answers --help and --version like the real CLIs (so the start preflight passes), then plays
// the disk effects of the phase skill named by the prompt (`/<skill> <report path>`): the next
// status badge, the PR writeup, a code change and review verdicts. Like the real CLIs under
// `--output-format stream-json` and `--json`, it prints one JSON event per line: the session, its
// messages, and the usage. BAYMAX_E2E_CONTROL names a JSON file that scripts its behaviour:
//   { "reviews": [70, 95], "block": "implement", "outcomes": { "refine": { ... } } }
// `reviews` gives each successive review's confidence (>= 90 promotes to QA). `failedHeading` is
// the heading of a failed round, with `{date}` and `{n}` filled in, or a list with one heading per
// review; unset, it is the heading review-report writes. `block` makes that
// phase touch `<control dir>/blocked-<phase>` and wait until `<control dir>/release` exists.
// `outcomes` scripts how a phase ends: `report` is the outcome report it returns (null for none,
// any other value as it is, valid or not), `keepBadge` leaves the report file untouched, and
// `commit` commits whatever the phase changed, which no agent is allowed to do. A
// phase with no entry does its disk effects and, when it was given a schema, reports `completed`.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const [cli, ...args] = process.argv.slice(2);

const HELP = {
  claude: [
    '  --model <model>',
    '  --effort <level>',
    '  --json-schema <schema>',
    '  --output-format <format>',
    '  --verbose',
    '  -p, --print',
  ],
  codex: [
    '  -m, --model <MODEL>',
    '  -c, --config <key=value>',
    '      --output-schema <FILE>',
    '      --json',
  ],
};

if (args.includes('--version')) {
  console.log(cli === 'claude' ? '9.9.9 (Claude Code)' : 'codex-cli 9.9.9');
  process.exit(0);
}
if (args.includes('--help')) {
  console.log(HELP[cli].join('\n'));
  process.exit(0);
}

const controlPath = process.env.BAYMAX_E2E_CONTROL;
if (!controlPath) {
  console.error('fake harness: BAYMAX_E2E_CONTROL is not set');
  process.exit(2);
}
const controlDir = path.dirname(controlPath);
const control = JSON.parse(fs.readFileSync(controlPath, 'utf8'));
const statePath = path.join(controlDir, 'state.json');
const state = fs.existsSync(statePath)
  ? JSON.parse(fs.readFileSync(statePath, 'utf8'))
  : { reviews: 0 };

const prompt = args[args.length - 1];
// The slash command is the first line; an instruction may follow it.
const [command, reportPath] = prompt.split('\n')[0].split(' ');
const phase = {
  '/refine-report': 'refine',
  '/implement-report': 'implement',
  '/review-report': 'review',
  '/address-report-review': 'rework',
}[command];
if (!phase || !reportPath) {
  console.error(`fake harness: unexpected prompt ${JSON.stringify(prompt)}`);
  process.exit(2);
}
fs.appendFileSync(path.join(controlDir, 'calls.log'), `${JSON.stringify([cli, ...args])}\n`);

// Each CLI's own event shapes, as recorded in test/fixtures/harness-events/.
const SESSION = `fake-${cli}-session`;
const emit = (event) => console.log(JSON.stringify(event));
const say = (text) =>
  cli === 'codex'
    ? emit({ type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text } })
    : emit({
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'text', text }] },
        session_id: SESSION,
      });
if (cli === 'codex') {
  emit({ type: 'thread.started', thread_id: SESSION });
  emit({ type: 'turn.started' });
} else {
  emit({ type: 'system', subtype: 'init', session_id: SESSION, model: 'fake' });
}
say(`[fake ${cli}] ${phase} ${path.basename(reportPath)}`);

if (control.block === phase) {
  fs.writeFileSync(path.join(controlDir, `blocked-${phase}`), '');
  while (!fs.existsSync(path.join(controlDir, 'release'))) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

const repo = process.cwd();
const slug = path.basename(reportPath, '.html').replace(/^(task|bug|feature)-/, '');
const writeup = path.join(repo, 'docs', 'pr-writeups', `${slug}-pr-writeup.html`);
const today = new Date().toISOString().slice(0, 10);
let report = fs.readFileSync(reportPath, 'utf8');
const setStatus = (status) => {
  report = report.replace(
    /(<b>Status<\/b>\s*<span class="badge[^"]*">)[^<]*(<\/span>)/,
    `$1${status}$2`,
  );
};
// Verdicts go newest first, right after the meta row, as review-report places them.
const addVerdict = (html) => {
  report = report.replace('</div>', `</div>${html}`);
};

const scripted = control.outcomes?.[phase] ?? {};
const askedForReport = args.includes(cli === 'codex' ? '--output-schema' : '--json-schema');
// What the run returns for the schema: scripted, or `completed` when a schema was given.
const outcomeReport =
  'report' in scripted
    ? scripted.report
    : askedForReport
      ? { outcome: 'completed', summary: `[fake ${cli}] ${phase} done`, questions: [] }
      : null;

switch (scripted.keepBadge ? 'none' : phase) {
  case 'refine':
    setStatus('Ready');
    break;
  case 'implement':
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'feature.txt'), `implemented by ${cli}\n`);
    fs.mkdirSync(path.dirname(writeup), { recursive: true });
    fs.writeFileSync(
      writeup,
      '<div class="meta-row"><span><b>Status</b> <span class="badge">Ready for review</span></span></div>' +
        '<h3><span class="file">src/feature.txt</span></h3>',
    );
    setStatus('In Review');
    break;
  case 'review': {
    const confidence = control.reviews[state.reviews] ?? 95;
    state.reviews += 1;
    if (confidence >= 90) {
      addVerdict(
        `<div class="callout callout--good"><b>Review ${today} — confidence ${confidence} — promoted to QA</b></div>`,
      );
      setStatus('QA');
    } else {
      const template = Array.isArray(control.failedHeading)
        ? control.failedHeading[state.reviews - 1]
        : control.failedHeading;
      const heading = (template ?? 'Review {date} — confidence {n}')
        .replace('{date}', today)
        .replace('{n}', confidence);
      addVerdict(`<div class="callout callout--bad"><b>${heading}</b></div>`);
      setStatus('In progress');
    }
    break;
  }
  case 'rework':
    fs.appendFileSync(path.join(repo, 'src', 'feature.txt'), `reworked by ${cli}\n`);
    setStatus('In Review');
    break;
}
fs.writeFileSync(reportPath, report);
fs.writeFileSync(statePath, JSON.stringify(state));
if (scripted.commit) {
  const git = (...gitArgs) => execFileSync('git', ['-C', repo, ...gitArgs], { stdio: 'ignore' });
  git('add', '-A');
  git('-c', 'user.name=Fake', '-c', 'user.email=fake@example.com', 'commit', '-m', 'by the agent');
}

// The usage event, in each CLI's own format: Codex 1200 input and 300 output, Claude 1000 and 500.
if (cli === 'codex') {
  // With a schema, Codex's last message is the report as JSON text.
  if (outcomeReport !== null) {
    say(typeof outcomeReport === 'string' ? outcomeReport : JSON.stringify(outcomeReport));
  }
  emit({
    type: 'turn.completed',
    usage: { input_tokens: 1200, cached_input_tokens: 0, output_tokens: 300 },
  });
} else {
  emit({
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: 'done',
    session_id: SESSION,
    ...(outcomeReport === null ? {} : { structured_output: outcomeReport }),
    usage: {
      input_tokens: 1000,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      output_tokens: 500,
    },
  });
}
