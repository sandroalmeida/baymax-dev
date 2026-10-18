import React, { useEffect, useState } from 'react';
import { fetchMaxRunningProjects, saveMaxRunningProjects } from '../serverRunState.js';

/**
 * The limit on projects with a queue run under way at once, read from and saved to the daemon.
 * Lowering it stops no run; it only refuses further starts.
 */
export function RunningProjectsSettings({
  onSaved,
}: {
  /** Called once the daemon has saved a new limit. */
  onSaved?: (limit: number) => void;
} = {}): React.JSX.Element {
  const [saved, setSaved] = useState<number | null>(null);
  const [draft, setDraft] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.fetch !== 'function') return;
    let cancelled = false;
    fetchMaxRunningProjects(window.fetch.bind(window))
      .then((limit) => {
        if (cancelled) return;
        setSaved(limit);
        setDraft(String(limit));
      })
      .catch((reason: unknown) => {
        if (!cancelled) setError(reason instanceof Error ? reason.message : String(reason));
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      // Sent as typed: the daemon decides what a valid limit is and says why it refuses one.
      const limit = await saveMaxRunningProjects(
        draft.trim() === '' ? Number.NaN : Number(draft),
        window.fetch.bind(window),
      );
      setSaved(limit);
      setDraft(String(limit));
      onSaved?.(limit);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="cockpit-card" data-testid="running-projects-settings">
      <h3>Running projects</h3>
      <p>How many projects may have a queue run under way at once, each on its own repository.</p>
      <label>
        Limit{' '}
        <input
          type="number"
          min={1}
          step={1}
          value={draft}
          disabled={saved === null || busy}
          onChange={(event) => setDraft(event.target.value)}
          data-testid="running-projects-limit"
        />
      </label>{' '}
      <button
        type="button"
        className="baymax-btn baymax-btn--sm"
        data-testid="running-projects-save"
        disabled={saved === null || busy || draft === String(saved)}
        onClick={() => void save()}
      >
        Save
      </button>
      {error && (
        <p className="form-error" role="alert" data-testid="running-projects-error">
          {error}
        </p>
      )}
    </div>
  );
}

export default RunningProjectsSettings;
