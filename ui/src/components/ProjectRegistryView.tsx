import React, { useState } from 'react';

export interface RegisteredProject {
  id: string;
  name: string;
  path: string;
  isActive: boolean;
}

export interface ProjectRegistryViewProps {
  projects: RegisteredProject[];
  activeProjectId: string;
  busy?: boolean;
  error?: string | null;
  onAdd: (path: string, name?: string) => Promise<boolean>;
  onActivate: (id: string) => Promise<void>;
}

export function ProjectRegistryView({
  projects,
  activeProjectId,
  busy = false,
  error,
  onAdd,
  onActivate,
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
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
