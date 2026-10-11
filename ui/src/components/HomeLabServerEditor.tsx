import React, { useState } from 'react';

interface Server {
  server: string;
  name?: string;
  url: string;
}

/** Register/edit explicit inference endpoints; IDs are permanent. */
export function HomeLabServerEditor({
  servers,
  fetchFn,
  onSaved,
}: {
  servers: Server[];
  fetchFn: typeof fetch;
  onSaved: () => Promise<void>;
}): React.JSX.Element {
  const [editing, setEditing] = useState<string | null>(null);
  const [id, setId] = useState('');
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  return (
    <div className="home-lab-server-editor">
      <button
        type="button"
        onClick={() => {
          setEditing('');
          setId('');
          setName('');
          setUrl('');
          setError('');
        }}
      >
        Register server
      </button>
      {servers.map((server) => (
        <button
          key={server.server}
          type="button"
          data-testid={`edit-server-${server.server}`}
          onClick={() => {
            setEditing(server.server);
            setId(server.server);
            setName(server.name ?? server.server);
            setUrl(server.url);
            setError('');
          }}
        >
          Edit {server.name ?? server.server}
        </button>
      ))}
      {editing !== null && (
        <form
          onSubmit={async (event) => {
            event.preventDefault();
            setBusy(true);
            setError('');
            try {
              const response = await fetchFn(
                editing
                  ? `/api/homelab/servers/${encodeURIComponent(editing)}`
                  : '/api/homelab/servers',
                {
                  method: editing ? 'PUT' : 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ ...(editing ? {} : { id }), name, url }),
                },
              );
              if (!response.ok) {
                const body = (await response.json()) as { error?: { message?: string } };
                throw new Error(body.error?.message ?? `HTTP ${response.status}`);
              }
              await onSaved();
              setEditing(null);
            } catch (problem) {
              setError(problem instanceof Error ? problem.message : 'Could not save server');
            } finally {
              setBusy(false);
            }
          }}
        >
          <label>
            Stable server ID{' '}
            <input
              aria-label="Stable server ID"
              value={id}
              disabled={Boolean(editing) || busy}
              onChange={(event) => setId(event.target.value)}
              required
            />
          </label>
          <label>
            Server name{' '}
            <input
              aria-label="Server name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              required
              disabled={busy}
            />
          </label>
          <label>
            Server endpoint{' '}
            <input
              aria-label="Server endpoint"
              type="url"
              value={url}
              onChange={(event) => setUrl(event.target.value)}
              required
              disabled={busy}
            />
          </label>
          <p>
            Use the HTTP(S) inference endpoint. The ID stays fixed; saved pipelines keep their
            selected endpoint until you edit them.
          </p>
          {error && <p role="alert">{error}</p>}
          <button type="submit" disabled={busy}>
            Save server
          </button>
          <button type="button" disabled={busy} onClick={() => setEditing(null)}>
            Cancel server edit
          </button>
        </form>
      )}
    </div>
  );
}
