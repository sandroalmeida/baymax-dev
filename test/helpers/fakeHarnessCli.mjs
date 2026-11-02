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
// any other value as it is, valid or not), `keepBadge` leaves the report file untouched, `badge`
// sets that status and does nothing else, `clarify` writes those questions into the report as a
// `<!-- CLARIFY -->` block and sets the status `Needs clarification`, as refine-report does when it
// must ask (a `badge` beside it sets the status in its place), `exitAfter` ends the run with that code after its disk effects, and
// `budgetStop` ends it as the Claude CLI does at `--max-budget-usd`, with its result and exit 1,
// `commit` commits whatever the phase changed, which no agent is allowed to do outside a refine's
// report and catalog, `writes` adds those files (path to content) to it, and `push` pushes it. A
// phase with no entry does its disk effects and, when it was given a schema, reports `completed`.
// When the schema also asks how a review verified the change (M9.3·2), the report carries
// `verification`: the phase's `verification`, else the control's, else `ci-only`; a scripted
// `report` without one gets it too, as a CLI held to the schema would fill it in.
//
// It also continues a session, as `claude --resume <id> -p <message>` and
// `codex exec resume <id> <message>` do: the turn belongs to the phase that started the session
// and does that phase's disk effects. `replies` scripts each such turn in order, with the keys of
// `outcomes` and three more: `session` makes another session answer (the stand-in then waits, so
// a caller that does not stop it is seen), `noSession` names no session at all, and `exit` ends
// the turn with that code before any disk effect. An unknown session ID fails, as the real CLIs
// do. `resumeHelpWithout` drops one flag from the help of the resume command. Like the real CLIs,
// it takes a message that starts with a hyphen for an option unless `--` ends the options first.
// `byReport` scripts one report alone, by its file name, when several runs share the stand-in:
//   { "byReport": { "task-b-1.html": { "outcomes": { "refine": { "keepBadge": true } },
//                                      "block": "implement" } } }
// Its `outcomes` entry for the phase replaces the global one; its `block` touches
// `<control dir>/blocked-<phase>-<file>` and waits until `<control dir>/release-<file>` exists.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const [cli, ...args] = process.argv.slice(2);
// Read-only auth is part of the production Claude connection preflight.
if (cli === 'claude' && args.includes('auth') && args.includes('status')) {
  const authControl =
    process.env.BAYMAX_E2E_CONTROL && fs.existsSync(process.env.BAYMAX_E2E_CONTROL)
      ? JSON.parse(fs.readFileSync(process.env.BAYMAX_E2E_CONTROL, 'utf8'))
      : {};
  console.log(
    JSON.stringify({
      loggedIn: true,
      authMethod: 'claude.ai',
      apiProvider: 'firstParty',
      subscriptionType: 'max',
      email: authControl.authEmail ?? 'fixture@example.test',
      orgId: 'org-fixture',
    }),
  );
  process.exit(0);
}

const HELP = {
  claude: [
    '  --model <model>',
    '  --effort <level>',
    '  --json-schema <schema>',
    '  --output-format <format>',
    '  --verbose',
    '  --permission-mode <mode>',
    '  -r, --resume [value]',
    '  -p, --print',
  ],
  codex: [
    '  -m, --model <MODEL>',
    '  -c, --config <key=value>',
    '      --output-schema <FILE>',
    '      --json',
    '  -s, --sandbox <SANDBOX_MODE>',
  ],
};
// `codex exec resume --help`: the same flags; it has no --sandbox.
HELP.codexResume = HELP.codex.filter((line) => !line.includes('--sandbox'));

if (args.includes('--version')) {
  console.log(cli === 'claude' ? '9.9.9 (Claude Code)' : 'codex-cli 9.9.9');
  process.exit(0);
}
const controlPath = process.env.BAYMAX_E2E_CONTROL;
if (args.includes('--help')) {
  const resumeHelp = cli === 'codex' && args[1] === 'resume';
  const dropped =
    controlPath && fs.existsSync(controlPath)
      ? JSON.parse(fs.readFileSync(controlPath, 'utf8')).resumeHelpWithout
      : undefined;
  const lines = HELP[resumeHelp ? 'codexResume' : cli].filter(
    (line) => !(dropped && (resumeHelp || cli === 'claude') && line.includes(dropped)),
  );
  console.log(lines.join('\n'));
  process.exit(0);
}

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
state.sessions ??= {};
// Two runs can use the stand-in at once: a state file is replaced whole, never read half-written.
const writeState = () => {
  const temporary = `${statePath}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(state));
  fs.renameSync(temporary, statePath);
};
state.replies ??= 0;

const prompt = args[args.length - 1];
fs.appendFileSync(path.join(controlDir, 'calls.log'), `${JSON.stringify([cli, ...args])}\n`);
const emit = (event) => console.log(JSON.stringify(event));
if (prompt.startsWith('-') && !args.includes('--')) {
  console.error(
    cli === 'codex'
      ? `error: unexpected argument '${prompt.slice(0, 2)}' found`
      : `error: unknown option '${prompt}'`,
  );
  process.exit(2);
}

// The session a resume command names, or null for a run that starts its own.
const resumed =
  cli === 'codex'
    ? args[0] === 'exec' && args[1] === 'resume'
      ? args[args.length - 2]
      : null
    : args.includes('--resume')
      ? args[args.indexOf('--resume') + 1]
      : null;
let phase;
let reportPath;
if (resumed !== null) {
  const known = state.sessions[resumed];
  if (!known) {
    // Neither CLI starts a new session for an ID it does not know.
    if (cli === 'codex') {
      console.error(`Error: thread/resume failed: no rollout found for thread id ${resumed}`);
    } else {
      emit({
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        session_id: resumed,
        errors: [`No conversation found with session ID: ${resumed}`],
      });
    }
    process.exit(1);
  }
  ({ phase, reportPath } = known);
} else {
  // The slash command is the first line; an instruction may follow it.
  const [command, target] = prompt.split('\n')[0].split(' ');
  phase = {
    '/refine-report': 'refine',
    '/implement-report': 'implement',
    '/review-report': 'review',
    '/address-report-review': 'rework',
    // Further skills a test stores, each with the phase whose effects it has: { "<key>": "<phase>" }.
    ...Object.fromEntries(
      Object.entries(control.skills ?? {}).map(([key, itsPhase]) => [`/${key}`, itsPhase]),
    ),
  }[command];
  reportPath = target;
  if (!phase || !reportPath) {
    console.error(`fake harness: unexpected prompt ${JSON.stringify(prompt)}`);
    process.exit(2);
  }
}
// How this run ends: a reply turn takes the next entry of `replies`, a phase its own entry.
const reportFile = path.basename(reportPath);
const own = control.byReport?.[reportFile] ?? {};
const scripted =
  resumed !== null
    ? (control.replies?.[state.replies++] ?? {})
    : (own.outcomes?.[phase] ?? control.outcomes?.[phase] ?? {});

// Each CLI's own event shapes, as recorded in test/fixtures/harness-events/. A resumed run
// reports the session it continues; a new one gets an ID of its own.
const ownSession = resumed ?? `fake-${cli}-session-${Object.keys(state.sessions).length + 1}`;
const SESSION = scripted.session ?? ownSession;
const turns = (state.sessions[ownSession]?.turns ?? 0) + 1;
state.sessions[ownSession] = { phase, reportPath, turns };
writeState();
const say = (text) =>
  cli === 'codex'
    ? emit({ type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text } })
    : emit({
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'text', text }] },
        ...(scripted.noSession ? {} : { session_id: SESSION }),
      });
if (cli === 'codex') {
  if (!scripted.noSession) emit({ type: 'thread.started', thread_id: SESSION });
  emit({ type: 'turn.started' });
} else {
  emit({
    type: 'system',
    subtype: 'init',
    ...(scripted.noSession ? {} : { session_id: SESSION }),
    model: 'fake',
  });
}
if (scripted.session) {
  // Another session answered. A caller that checks the session stops this process here.
  await new Promise((resolve) => setTimeout(resolve, 20_000));
}
if (scripted.exit !== undefined) {
  console.error('fake harness failed');
  process.exit(scripted.exit);
}
say(
  resumed !== null
    ? `[fake ${cli}] reply to ${phase}: ${prompt.split('\n')[0]}`
    : `[fake ${cli}] ${phase} ${path.basename(reportPath)}`,
);

if (own.block === phase) {
  fs.writeFileSync(path.join(controlDir, `blocked-${phase}-${reportFile}`), '');
  while (!fs.existsSync(path.join(controlDir, `release-${reportFile}`))) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
} else if (control.block === phase) {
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

const schemaFlag = cli === 'codex' ? '--output-schema' : '--json-schema';
const askedForReport = args.includes(schemaFlag);
// A review's schema also asks how the change was verified (Claude gets the schema inline, Codex
// as a file). The level is scripted by `verification` (per phase, or for the whole run), else
// `ci-only`.
const schemaText = (() => {
  if (!askedForReport) return '';
  const value = args[args.indexOf(schemaFlag) + 1] ?? '';
  try {
    return cli === 'codex' ? fs.readFileSync(value, 'utf8') : value;
  } catch {
    return '';
  }
})();
const asksVerification = schemaText.includes('"verification"');
// What the run returns for the schema: scripted, or `completed` when a schema was given.
const level = scripted.verification ?? control.verification ?? 'ci-only';
// A scripted report is given the level too, as a CLI held to the review schema would fill it in.
const withLevel = (value) =>
  asksVerification &&
  value !== null &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  !('verification' in value)
    ? { ...value, verification: level }
    : value;
const outcomeReport =
  'report' in scripted
    ? withLevel(scripted.report)
    : askedForReport
      ? {
          outcome: 'completed',
          summary: `[fake ${cli}] ${phase} done`,
          questions: [],
          ...(asksVerification ? { verification: level } : {}),
        }
      : null;

if (scripted.clarify) {
  const questions = scripted.clarify.map((question, index) => `  ${index + 1}. ${question}`);
  report = report.replace('<h2>', `<!-- CLARIFY\n${questions.join('\n')}\n-->\n<h2>`);
  setStatus('Needs clarification');
}
if (scripted.badge) setStatus(scripted.badge);
switch (scripted.keepBadge || scripted.badge || scripted.clarify ? 'none' : phase) {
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
writeState();
for (const [file, content] of Object.entries(scripted.writes ?? {})) {
  fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
  fs.writeFileSync(path.join(repo, file), content);
}
if (scripted.commit) {
  const git = (...gitArgs) => execFileSync('git', ['-C', repo, ...gitArgs], { stdio: 'ignore' });
  git('add', '-A');
  git(
    '-c',
    'user.name=Fake',
    '-c',
    'user.email=fake@example.com',
    'commit',
    '--allow-empty',
    '-m',
    'by the agent',
  );
  if (scripted.push) git('push', '-q', 'origin', 'main');
}

if (scripted.exitAfter !== undefined) {
  console.error('fake harness failed after its work');
  process.exit(scripted.exitAfter);
}

// The usage event, in each CLI's own format: Codex 1200 input and 300 output, Claude 1000 and 500.
if (cli === 'codex') {
  // With a schema, Codex's last message is the report as JSON text.
  if (outcomeReport !== null) {
    say(typeof outcomeReport === 'string' ? outcomeReport : JSON.stringify(outcomeReport));
  }
  // On a continued session Codex counts the whole session, not the turn.
  emit({
    type: 'turn.completed',
    usage: { input_tokens: 1200 * turns, cached_input_tokens: 0, output_tokens: 300 * turns },
  });
} else {
  emit({
    type: 'result',
    subtype: scripted.budgetStop ? 'error_max_budget_usd' : 'success',
    is_error: scripted.budgetStop === true,
    ...(scripted.budgetStop ? {} : { result: 'done' }),
    ...(typeof scripted.reportedCostUsd === 'number'
      ? { total_cost_usd: scripted.reportedCostUsd }
      : {}),
    ...(scripted.noSession ? {} : { session_id: SESSION }),
    ...(outcomeReport === null ? {} : { structured_output: outcomeReport }),
    usage: {
      input_tokens: 1000,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      output_tokens: 500,
    },
  });
}

if (scripted.budgetStop) process.exit(1);
