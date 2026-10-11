import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  runRefinementPhase,
  runImplementationPhase,
  runReviewPhase,
  runReworkPhase,
} from '../src/orchestrator/index.js';
import { ClaudeCodeAdapter } from '../src/supervisor/adapters/claude.js';
import { CodexAdapter } from '../src/supervisor/adapters/codex.js';
import { AgyAdapter } from '../src/supervisor/adapters/agy.js';
import { ProcessSupervisor } from '../src/supervisor/supervisor.js';
import type { HarnessAdapter } from '../src/supervisor/types.js';

const verdict = (confidence: number, approved = false) =>
  `<div class="callout callout--${approved ? 'good' : 'bad'}"><b>Review 2026-10-11 — confidence ${confidence}${approved ? ' — promoted to QA' : ''}</b></div>`;
const report = (status: string, extra = '') =>
  `<html><body><div class="meta-row"><span><b>Status</b> <span class="badge">${status}</span></span></div>${extra}</body></html>`;
const phases = [
  { name: 'refine', before: 'Open', after: 'Ready', run: runRefinementPhase },
  { name: 'implement', before: 'Ready', after: 'In Review', run: runImplementationPhase },
  { name: 'review', before: 'In Review', after: 'QA', run: runReviewPhase },
  { name: 'rework', before: 'In progress', after: 'In Review', run: runReworkPhase },
];
const invalid = [
  { outcome: 'finished', summary: 'native-invalid', questions: [] },
  { outcome: 'completed', summary: ' ', questions: [] },
  { outcome: 'completed', summary: 'native-invalid', questions: 'none' },
  { outcome: 'completed', summary: 'native-invalid', questions: [7] },
  [],
  42,
  '',
  null,
];
// Every child edits the badge before returning a real CLI event stream. The adapters/supervisor
// are production code; only authentication is disabled for this self-created offline fixture.
const cli = `#!/usr/bin/env node
const fs=require('node:fs'),path=require('node:path');
const c=JSON.parse(fs.readFileSync(path.join(__dirname,'control.json'),'utf8'));
const args=process.argv.slice(2),prompt=args.at(-1),file=prompt.split('\\n')[0].split(' ')[1];
fs.writeFileSync(file,c.report);
process.stderr.write('native-stderr\\n');
const emit=o=>process.stdout.write(JSON.stringify(o)+'\\n');
if(c.harness==='codex') {
 emit({type:'thread.started',thread_id:'offline-session'});
 emit({type:'item.completed',item:{id:'message',type:'agent_message',text:JSON.stringify(c.raw)}});
 emit({type:'turn.completed',usage:{input_tokens:1,output_tokens:1}});
} else if(c.harness==='agy') {
 emit({event:'init',conversation_id:'offline-session'});
 emit({event:'result',result:{conversation_id:'offline-session',status:'SUCCESS',response:'native-output',structured_output:c.raw}});
} else {
 emit({type:'system',subtype:'init',session_id:'offline-session'});
 emit({type:'assistant',message:{content:[{type:'text',text:'native-output'}]}});
 emit({type:'result',subtype:'success',is_error:false,structured_output:c.raw});
}
`;

describe.each(['claude', 'codex', 'agy'])(
  'invalid requested outcomes through native %s transport',
  (harness) => {
    let directory: string;
    let supervisor: ProcessSupervisor;
    let adapter: HarnessAdapter;
    beforeEach(() => {
      directory = fs.mkdtempSync(path.join(os.tmpdir(), 'baymax-invalid-outcome-'));
      fs.mkdirSync(path.join(directory, 'repo'));
      const binaryPath = path.join(directory, 'cli');
      fs.writeFileSync(binaryPath, cli, { mode: 0o755 });
      supervisor = new ProcessSupervisor({ autoCleanupOnExit: false });
      adapter =
        harness === 'claude'
          ? new ClaudeCodeAdapter({ binaryPath, supervisor, connectionRegistry: null })
          : harness === 'codex'
            ? new CodexAdapter({ binaryPath, supervisor })
            : new AgyAdapter({ binaryPath, supervisor });
    });
    afterEach(() => {
      supervisor.dispose();
      fs.rmSync(directory, { recursive: true, force: true });
    });
    it.each(phases)(
      'halts $name despite its changed badge and retains native evidence',
      async (phase) => {
        const cwd = path.join(directory, 'repo'),
          taskFilePath = path.join(cwd, 'task.html');
        for (const raw of invalid) {
          fs.writeFileSync(
            taskFilePath,
            report(phase.before, phase.name === 'rework' ? verdict(70) : ''),
          );
          fs.writeFileSync(
            path.join(directory, 'control.json'),
            JSON.stringify({
              harness,
              raw,
              report: report(
                phase.after,
                phase.name === 'review'
                  ? verdict(95, true)
                  : phase.name === 'rework'
                    ? verdict(70)
                    : '',
              ),
            }),
          );
          const events: unknown[] = [];
          const wrapped: HarnessAdapter = {
            kind: adapter.kind,
            name: adapter.name,
            outputSchemaAs: adapter.outputSchemaAs,
            execute: (prompt, cwd, options) =>
              adapter.execute(prompt, cwd, { ...options, onEvent: (event) => events.push(event) }),
          };
          const result = await phase.run({
            taskFilePath,
            workingDirectory: cwd,
            adapter: wrapped,
            skipGitCheck: true,
            outcomeSchemaDir: path.join(directory, 'data'),
          });
          expect(fs.readFileSync(taskFilePath, 'utf8')).toContain(phase.after);
          const rejectedByAdapter = harness === 'agy' && raw === null;
          expect(result).toMatchObject({
            success: false,
            shouldHalt: true,
            haltReason: rejectedByAdapter ? 'HARNESS_EXECUTION_FAILED' : 'INVALID_OUTCOME_REPORT',
            exitCode: rejectedByAdapter ? 1 : 0,
            outcomeReport: null,
            stderr: 'native-stderr\n',
          });
          expect(result.error).toContain(
            rejectedByAdapter ? 'structured output' : 'requested outcome report payload is invalid',
          );
          expect(result.durationMs).toBeGreaterThan(0);
          expect(JSON.stringify(events)).toContain(
            harness === 'codex'
              ? JSON.stringify(JSON.stringify(raw)).slice(1, -1)
              : 'structured_output',
          );
          expect(supervisor.getActiveProcesses()).toHaveLength(0);
        }
      },
      30_000,
    );
  },
);
