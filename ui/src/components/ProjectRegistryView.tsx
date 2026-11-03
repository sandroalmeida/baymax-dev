import React, { useState } from 'react';

export interface RegisteredProject {
  id: string;
  name: string;
  path: string;
  isActive: boolean;
  /** Other local repositories this project's phases may read but never write. */
  referenceRepositories?: string[];
  commitTimeoutMs?: number | null;
  pushTimeoutMs?: number | null;
}

export interface GitTimeouts {
  commitTimeoutMs: number | null;
  pushTimeoutMs: number | null;
}

export interface ProjectRegistryViewProps {
  projects: RegisteredProject[];
  activeProjectId: string;
  busy?: boolean;
  error?: string | null;
  onAdd: (path: string, name?: string) => Promise<boolean>;
  onActivate: (id: string) => Promise<void>;
  /** Saves the project's whole reference list; resolves false when the server refused it. */
  onSetReferenceRepositories?: (id: string, paths: string[]) => Promise<boolean>;
  onSetGitTimeouts?: (id: string, timeouts: GitTimeouts) => Promise<boolean>;
}

/**
 * The repositories one project's phases may read as owner-approved inputs. Each is checked by the
 * server: an existing git working-tree root outside the project. Writes to them are denied where
 * the harness can enforce it (Claude, Codex sandboxes).
 */
function ReferenceRepositories({
  project,
  busy,
  onSave,
}: {
  project: RegisteredProject;
  busy: boolean;
  onSave?: (id: string, paths: string[]) => Promise<boolean>;
}): React.JSX.Element {
  const [draft, setDraft] = useState('');
  const references = project.referenceRepositories ?? [];
  const inputId = `project-reference-${project.id}`;

  const handleAdd = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const next = draft.trim();
    if (!next || !onSave) return;
    if (await onSave(project.id, [...references, next])) setDraft('');
  };

  return (
    <div className="project-references" aria-label={`Reference repositories of ${project.name}`}>
      <span className="project-references-title">Read-only reference repositories</span>
      {references.length === 0 ? (
        <span className="project-references-empty">None</span>
      ) : (
        <ul>
          {references.map((reference) => (
            <li key={reference}>
              <code>{reference}</code>
              {onSave && (
                <button
                  className="baymax-btn baymax-btn--sm"
                  type="button"
                  disabled={busy}
                  aria-label={`Remove reference ${reference}`}
                  onClick={() =>
                    void onSave(
                      project.id,
                      references.filter((entry) => entry !== reference),
                    )
                  }
                >
                  Remove
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {onSave && (
        <form onSubmit={(event) => void handleAdd(event)}>
          <input
            id={inputId}
            aria-label={`Reference repository path for ${project.name}`}
            type="text"
            placeholder="/absolute/path/to/other/repository"
            value={draft}
            onChange={(event) => setDraft(event.currentTarget.value)}
            disabled={busy}
          />
          <button
            className="baymax-btn baymax-btn--sm"
            type="submit"
            disabled={busy || !draft.trim()}
          >
            Add reference
          </button>
        </form>
      )}
    </div>
  );
}

const toMinutes = (timeoutMs?: number | null) => (timeoutMs ? String(timeoutMs / 60_000) : '');
const toTimeoutMs = (minutes: string) =>
  minutes.trim() === '' ? null : Math.round(Number(minutes) * 60_000);

/**
 * Finalize's limits for this project's `git commit` and `git push`, hooks included. Blank keeps
 * the daemon's default of five minutes.
 */
function GitTimeoutSettings({
  project,
  busy,
  onSave,
}: {
  project: RegisteredProject;
  busy: boolean;
  onSave?: (id: string, timeouts: GitTimeouts) => Promise<boolean>;
}): React.JSX.Element {
  const [commitMinutes, setCommitMinutes] = useState(toMinutes(project.commitTimeoutMs));
  const [pushMinutes, setPushMinutes] = useState(toMinutes(project.pushTimeoutMs));

  const handleSave = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    await onSave?.(project.id, {
      commitTimeoutMs: toTimeoutMs(commitMinutes),
      pushTimeoutMs: toTimeoutMs(pushMinutes),
    });
  };

  return (
    <div className="project-references" aria-label={`Git time limits of ${project.name}`}>
      <span className="project-references-title">
        Finalize time limits in minutes, hooks included (blank: 5)
      </span>
      <form onSubmit={(event) => void handleSave(event)}>
        <input
          aria-label={`Commit time limit in minutes for ${project.name}`}
          type="number"
          min="0.1"
          step="any"
          placeholder="Commit"
          value={commitMinutes}
          onChange={(event) => setCommitMinutes(event.currentTarget.value)}
          disabled={busy || !onSave}
        />
        <input
          aria-label={`Push time limit in minutes for ${project.name}`}
          type="number"
          min="0.1"
          step="any"
          placeholder="Push"
          value={pushMinutes}
          onChange={(event) => setPushMinutes(event.currentTarget.value)}
          disabled={busy || !onSave}
        />
        {onSave && (
          <button className="baymax-btn baymax-btn--sm" type="submit" disabled={busy}>
            Save limits
          </button>
        )}
      </form>
    </div>
  );
}

export function ProjectRegistryView({
  projects,
  activeProjectId,
  busy = false,
  error,
  onAdd,
  onActivate,
  onSetReferenceRepositories,
  onSetGitTimeouts,
}: ProjectRegistryViewProps): React.JSX.Element {
  const [repositoryPath, setRepositoryPath] = useState('');
  const [name, setName] = useState('');

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!repositoryPath.trim()) return;
    if (await onAdd(repositoryPath.trim(), name.trim() || undefined)) {
      setRepositoryPath('');
      setName('');
    }
  };

  return (
    <section className="cockpit-card project-registry" aria-label="Managed repositories">
      <h3>Managed repositories</h3>
      <p>
        Add a Git repository on the Baymax server containing <code>docs/tasks/index.html</code>.
        Baymax keeps its configuration separately from the repositories it manages.
      </p>
      <p>
        A repository can name other local repositories as read-only references, for example the
        backend a mobile app consumes. Its phases are told about them and may read them; Claude
        phases are denied file writes there, and Codex sandboxes (read-only, workspace-write) cannot
        write there. Antigravity and OpenCode phases get no extra access.
      </p>
      <form className="project-registry-form" onSubmit={(event) => void handleSubmit(event)}>
        <label htmlFor="project-repository-path">Repository path</label>
        <input
          id="project-repository-path"
          type="text"
          placeholder="/absolute/path/to/repository"
          value={repositoryPath}
          onChange={(event) => setRepositoryPath(event.currentTarget.value)}
          disabled={busy}
          required
        />
        <label htmlFor="project-display-name">Display name (optional)</label>
        <input
          id="project-display-name"
          type="text"
          value={name}
          onChange={(event) => setName(event.currentTarget.value)}
          disabled={busy}
        />
        <button className="baymax-btn" type="submit" disabled={busy || !repositoryPath.trim()}>
          {busy ? 'Saving…' : 'Add repository'}
        </button>
      </form>
      {error && (
        <p className="project-registry-error" role="alert">
          {error}
        </p>
      )}
      {projects.length === 0 ? (
        <p>No repositories registered. Add one to browse its task catalog.</p>
      ) : (
        <ul className="project-registry-list">
          {projects.map((project) => (
            <li key={project.id}>
              <div>
                <strong>{project.name}</strong>
                <code>{project.path}</code>
              </div>
              {project.id === activeProjectId ? (
                <span className="status-pill status-pill--ready">Active</span>
              ) : (
                <button
                  className="baymax-btn baymax-btn--sm"
                  type="button"
                  disabled={busy}
                  onClick={() => void onActivate(project.id)}
                >
                  Make active
                </button>
              )}
              <ReferenceRepositories
                project={project}
                busy={busy}
                onSave={onSetReferenceRepositories}
              />
              <GitTimeoutSettings project={project} busy={busy} onSave={onSetGitTimeouts} />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
