import React, { useCallback, useEffect, useState } from 'react';
import { daemonAnswer, describeReadFailure } from '../daemonAnswer.js';

/** How one skill stands for one agent, as `GET /api/skill-alignment` answers. */
export type SkillStanding = 'aligned' | 'differs' | 'missing' | 'refused';

export interface SkillStandingView {
  key: string;
  status: SkillStanding;
  registryVersion: number;
  installedVersion: number | null;
  /** For `refused`: why. */
  reason?: string;
}

/** One file of a skill in an agent's folder, against what Baymax would write. */
export interface AlignmentFileView {
  key: string;
  file: string;
  path: string;
  status: 'missing' | 'same' | 'differs' | 'kept' | 'refused';
  /** For `differs`: `removed` is a line only the installed file has, `added` only the new one. */
  diff?: Array<{ kind: 'same' | 'removed' | 'added'; text: string }>;
  /** For `missing`: the text that would be written. */
  rendered?: string;
  reason?: string;
  note?: string;
}

export interface AgentAlignmentView {
  agent: string;
  supported: boolean;
  /** For an agent that is not supported: why nothing is written for it. */
  reason?: string;
  files: AlignmentFileView[];
  skills: SkillStandingView[];
}

const AGENT_NAMES: Record<string, string> = {
  claude: 'Claude',
  codex: 'Codex',
  agy: 'Antigravity',
  opencode: 'OpenCode',
  homelab: 'Home-lab',
};

export const agentName = (agent: string): string => AGENT_NAMES[agent] ?? agent;

/**
 * The agent whose folder a stage's harness reads its skills from, or null for a harness Baymax
 * writes no skill for. It is the daemon's rule (`alignAgentOfHarness`, `src/skills/install.ts`).
 */
export function alignAgentOfHarness(
  harness: string,
): 'claude' | 'codex' | 'agy' | 'opencode' | null {
  const name = harness.trim().toLowerCase();
  if (name === 'claude' || name === 'claude-code') return 'claude';
  if (name === 'agy') return 'agy';
  if (name === 'opencode' || name === 'homelab') return 'opencode';
  return name === 'codex' ? 'codex' : null;
}

/** Reads the preview: every skill for every agent, or what `query` narrows it to. */
export async function readAlignment(query = ''): Promise<AgentAlignmentView[]> {
  const response = await fetch(`/api/skill-alignment${query}`);
  if (!response.ok) throw await daemonAnswer(response);
  return ((await response.json()) as { data: { agents: AgentAlignmentView[] } }).data.agents;
}

/** A skill's standing for an agent in words, or null when the preview does not hold it. */
export function standingOf(agent: AgentAlignmentView, key: string): string | null {
  if (!agent.supported) return 'not supported';
  return agent.skills.find((skill) => skill.key === key)?.status ?? null;
}

/**
 * A stage's skill as it stands for the stage's agent: `not checked` for a harness Baymax writes
 * no skill for, and null while the preview is not read or does not hold the skill.
 */
export function stageStanding(
  agents: AgentAlignmentView[] | null | undefined,
  harness: string,
  key: string,
): string | null {
  const agent = alignAgentOfHarness(harness);
  if (!agent) return 'not checked';
  const preview = agents?.find((entry) => entry.agent === agent);
  return preview ? standingOf(preview, key) : null;
}

const STANDING_PILL: Record<string, string> = {
  aligned: 'status-pill--ready',
  differs: 'status-pill--in-progress',
  missing: 'status-pill--in-progress',
  refused: 'status-pill--in-progress',
};

/** One line for each agent: the skill's standing in that agent's folder. */
export function SkillStandings({
  agents,
  skillKey,
}: {
  agents: AgentAlignmentView[];
  skillKey: string;
}): React.JSX.Element {
  return (
    <ul className="skill-usage-list" data-testid={`skill-alignment-${skillKey}`}>
      {agents.map((agent) => {
        const standing = standingOf(agent, skillKey);
        return (
          <li key={agent.agent} data-testid={`skill-alignment-${skillKey}-${agent.agent}`}>
            {agentName(agent.agent)}:{' '}
            <span className={`status-pill ${STANDING_PILL[standing ?? ''] ?? ''}`}>
              {standing ?? 'not read'}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

/** What an apply would do to one file, shown before anything is written. */
function FilePreview({ file }: { file: AlignmentFileView }): React.JSX.Element {
  return (
    <div data-testid={`skill-align-file-${file.file}`}>
      <p>
        <code>{file.path}</code>
        {file.status === 'differs' &&
          ' — is replaced; the file there now is copied to a backup first.'}
        {file.status === 'missing' && ' — is created.'}
        {file.status === 'same' && ' — is already the file Baymax would write; it is not touched.'}
        {file.status === 'kept' && ' — is kept as it is; Baymax never replaces this file.'}
        {file.status === 'refused' &&
          ` — is refused: ${file.reason ?? 'Baymax will not use this path'}.`}
      </p>
      {file.note && <p role="note">{file.note}.</p>}
      {file.status === 'differs' && file.diff && (
        <pre className="skill-diff" data-testid="skill-align-diff">
          {file.diff.map((line, index) => (
            <span
              key={index}
              className={`skill-diff-line skill-diff-line--${line.kind}`}
              data-kind={line.kind}
            >
              {line.kind === 'removed' ? '- ' : line.kind === 'added' ? '+ ' : '  '}
              {line.text}
              {'\n'}
            </span>
          ))}
        </pre>
      )}
      {file.status === 'missing' && file.rendered !== undefined && (
        <pre className="skill-diff" data-testid="skill-align-rendered">
          {file.rendered}
        </pre>
      )}
    </div>
  );
}

export interface SkillAlignmentPanelProps {
  skillKey: string;
  /** The stored version: a save makes a new one, and the standings are read again. */
  version: number;
  /** An apply wrote a file. */
  onAligned: () => void;
}

/**
 * On a skill's page: how the installed copy stands for each agent, and Align for a copy that is
 * missing or differs. Align shows what would be written first and writes only when confirmed.
 */
export function SkillAlignmentPanel({
  skillKey,
  version,
  onAligned,
}: SkillAlignmentPanelProps): React.JSX.Element {
  const [agents, setAgents] = useState<AgentAlignmentView[] | null>(null);
  const [readError, setReadError] = useState<string | null>(null);
  /** The agent whose preview is open, with the files an apply would look at. */
  const [preview, setPreview] = useState<{ agent: string; files: AlignmentFileView[] } | null>(
    null,
  );
  const [busy, setBusy] = useState(false);
  const [alignError, setAlignError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const query = `?key=${encodeURIComponent(skillKey)}`;

  const load = useCallback(async () => {
    try {
      setAgents(await readAlignment(query));
      setReadError(null);
    } catch (error) {
      setReadError(describeReadFailure(error));
    }
  }, [query]);

  useEffect(() => {
    // A preview read for the version before shows lines an apply would no longer write.
    setPreview(null);
    void load();
  }, [load, version]);

  const openPreview = async (agent: string) => {
    setBusy(true);
    setAlignError(null);
    setNotice(null);
    try {
      // Read again now: what is shown is what the folder holds when the owner decides.
      const [fresh] = await readAlignment(`${query}&agent=${encodeURIComponent(agent)}`);
      setPreview({ agent, files: fresh?.files ?? [] });
    } catch (error) {
      setAlignError(describeReadFailure(error));
    } finally {
      setBusy(false);
    }
  };

  const apply = async () => {
    if (!preview) return;
    setBusy(true);
    setAlignError(null);
    try {
      const response = await fetch('/api/skill-alignment/apply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agents: [preview.agent], keys: [skillKey] }),
      });
      if (!response.ok) throw await daemonAnswer(response);
      const applied = (
        (await response.json()) as {
          data: { files: Array<{ action: string }>; backupDir: string | null };
        }
      ).data;
      setNotice(
        `Written for ${agentName(preview.agent)}.` +
          (applied.backupDir
            ? ` The file that was replaced is copied in ${applied.backupDir}.`
            : ''),
      );
      setPreview(null);
      await load();
      onAligned();
    } catch (error) {
      // Nothing was written: the preview stays, with the daemon's reason.
      setAlignError(describeReadFailure(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section data-testid="skill-alignment" aria-label="Installed copies">
      <h4>Installed copies</h4>
      <p>
        An agent runs the copy in its own folder. A queue run starts only when that copy is the
        stored skill as Baymax writes it.
      </p>
      {readError && (
        <p role="alert" data-testid="skill-alignment-error">
          Installed copies: {readError}{' '}
          <button type="button" data-testid="skill-alignment-retry" onClick={() => void load()}>
            Try again
          </button>
        </p>
      )}
      {notice && (
        <p role="status" data-testid="skill-align-notice">
          {notice}
        </p>
      )}
      {agents && (
        <ul className="skill-usage-list">
          {agents.map((agent) => {
            const standing = agent.skills.find((skill) => skill.key === skillKey);
            const text = standingOf(agent, skillKey);
            return (
              <li key={agent.agent} data-testid={`skill-standing-${agent.agent}`}>
                {agentName(agent.agent)}:{' '}
                <span className={`status-pill ${STANDING_PILL[text ?? ''] ?? ''}`}>
                  {text ?? 'not read'}
                </span>
                {!agent.supported && agent.reason ? ` — ${agent.reason}` : ''}
                {standing?.status === 'differs' &&
                  (standing.installedVersion === null
                    ? ' — the installed copy was not written by Baymax, or was copied from another skill'
                    : standing.installedVersion === standing.registryVersion
                      ? ` — the installed copy of version ${standing.installedVersion} was changed by hand`
                      : ` — version ${standing.installedVersion} is installed, version ${standing.registryVersion} is stored`)}
                {standing?.status === 'refused' && standing.reason ? ` — ${standing.reason}` : ''}
                {(standing?.status === 'differs' || standing?.status === 'missing') && (
                  <>
                    {' '}
                    <button
                      type="button"
                      data-testid={`skill-align-${agent.agent}`}
                      disabled={busy}
                      onClick={() => void openPreview(agent.agent)}
                    >
                      Align
                    </button>
                  </>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {alignError && (
        <p role="alert" data-testid="skill-align-error">
          Align: {alignError}
        </p>
      )}
      {preview && (
        <section data-testid="skill-align-preview" aria-label="What Align would write">
          <h4>
            Align for {agentName(preview.agent)}: version {version} as it is stored
          </h4>
          {preview.files.map((file) => (
            <FilePreview key={file.file} file={file} />
          ))}
          <div className="pipeline-actions">
            <button
              type="button"
              data-testid="skill-align-confirm"
              disabled={busy}
              onClick={() => void apply()}
            >
              Write it
            </button>
            <button
              type="button"
              data-testid="skill-align-cancel"
              disabled={busy}
              onClick={() => {
                setPreview(null);
                setAlignError(null);
              }}
            >
              Cancel
            </button>
          </div>
        </section>
      )}
    </section>
  );
}
