import React, { useCallback, useEffect, useRef, useState } from 'react';
import { daemonAnswer, describeReadFailure } from '../daemonAnswer.js';
import { diffLines } from '../skillDiff.js';
import { SkillAlignmentPanel } from './SkillAlignment.js';

/** A skill as `GET /api/skills` lists it: its current version, without the body. */
export interface SkillListEntry {
  key: string;
  name: string;
  description: string;
  version: number;
  isBuiltin: boolean;
  /** When the skill was last saved. */
  updatedAt: string;
}

/** One entry of a skill's history. */
export interface SkillVersionEntry {
  version: number;
  name: string;
  description: string;
  createdAt: string;
}

/** A skill at one version, with its body. */
export interface SkillRecordView extends SkillListEntry {
  body: string;
  createdAt: string;
}

/** `GET /api/skills/:key`: the current version and the list of all versions, oldest first. */
export interface SkillDetail extends SkillRecordView {
  versions: SkillVersionEntry[];
}

/** Runs what it is given, at once or after the owner agreed to discard a changed form. */
export type SkillsLeaveGuard = (go: () => void) => void;

/** A time the daemon stored, to the minute. The daemon stores UTC, with or without a `T`. */
export function savedAt(value: string): string {
  const parts = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})/.exec(value);
  return parts ? `${parts[1]} ${parts[2]} UTC` : value;
}

const JSON_HEADERS = { 'Content-Type': 'application/json' };
const skillUrl = (key: string) => `/api/skills/${encodeURIComponent(key)}`;

async function readJson<T>(url: string): Promise<T> {
  const response = await fetch(url);
  if (!response.ok) throw await daemonAnswer(response);
  return ((await response.json()) as { data: T }).data;
}

async function writeJson<T>(url: string, method: 'POST' | 'PUT', body: unknown): Promise<T> {
  const response = await fetch(url, { method, headers: JSON_HEADERS, body: JSON.stringify(body) });
  if (!response.ok) throw await daemonAnswer(response);
  return ((await response.json()) as { data: T }).data;
}

interface SkillFields {
  name: string;
  description: string;
  body: string;
}

/**
 * For a view that opens above the list: brings its card to the top of the viewport and puts focus
 * on its heading. Without it the browser keeps the cards the owner was looking at where they are,
 * so a view opened from a lower row of the list would be added out of sight, above them.
 */
function useOpenedInView(): React.RefObject<HTMLHeadingElement | null> {
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    const heading = title.current;
    if (!heading) return;
    const card = heading.closest('.skill-page') ?? heading;
    if (typeof card.scrollIntoView === 'function') card.scrollIntoView({ block: 'start' });
    heading.focus({ preventScroll: true });
  }, []);
  return title;
}

/** The fields of a form that differ from the saved skill, as a save sends them. */
export function changedFields(saved: SkillFields, form: SkillFields): Partial<SkillFields> {
  const name = form.name.trim();
  const description = form.description.trim();
  return {
    ...(name !== saved.name ? { name } : {}),
    ...(description !== saved.description ? { description } : {}),
    ...(form.body !== saved.body ? { body: form.body } : {}),
  };
}

/** Two versions of a skill, the older first: what differs in the name, the description and the body. */
function SkillComparison({
  older,
  newer,
}: {
  older: SkillRecordView;
  newer: SkillRecordView;
}): React.JSX.Element {
  const lines = diffLines(older.body, newer.body);
  const marked = lines.some((line) => line.kind !== 'same');
  return (
    <section data-testid="skill-compare" aria-label="Comparison of two versions">
      <h4>
        Version {older.version} → version {newer.version}
      </h4>
      {older.name !== newer.name && (
        <p data-testid="skill-compare-name">
          Name: <del>{older.name}</del> <ins>{newer.name}</ins>
        </p>
      )}
      {older.description !== newer.description && (
        <p data-testid="skill-compare-description">
          Description: <del>{older.description}</del> <ins>{newer.description}</ins>
        </p>
      )}
      {!marked && (
        <p role="note" data-testid="skill-compare-same">
          {older.body === newer.body
            ? 'The two bodies are the same.'
            : 'The two bodies differ only in the line break at the end.'}
        </p>
      )}
      <pre className="skill-diff" data-testid="skill-diff">
        {lines.map((line, index) => (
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
    </section>
  );
}

export interface SkillPageProps {
  skillKey: string;
  /** Asks before a changed form is discarded. */
  guard: SkillsLeaveGuard;
  /** Told whenever the form starts or stops differing from the saved skill. */
  onDirtyChange: (dirty: boolean) => void;
  /** A new version was saved. */
  onSaved: () => void;
  /** Align wrote the skill into an agent's folder. */
  onAligned?: () => void;
  /** The owner closes the page; the caller asks first when the form has changed. */
  onClose: () => void;
}

type PageMode =
  | { kind: 'edit' }
  | { kind: 'version'; record: SkillRecordView }
  | { kind: 'compare'; older: SkillRecordView; newer: SkillRecordView };

/** One skill: its form, its history, an older version read only, and two versions compared. */
export function SkillPage({
  skillKey,
  guard,
  onDirtyChange,
  onSaved,
  onAligned,
  onClose,
}: SkillPageProps): React.JSX.Element {
  const [skill, setSkill] = useState<SkillDetail | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [form, setForm] = useState<SkillFields>({ name: '', description: '', body: '' });
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [mode, setMode] = useState<PageMode>({ kind: 'edit' });
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [compareFrom, setCompareFrom] = useState(0);
  const [compareTo, setCompareTo] = useState(0);
  const titleRef = useOpenedInView();

  const show = useCallback((detail: SkillDetail) => {
    setSkill(detail);
    setForm({ name: detail.name, description: detail.description, body: detail.body });
    setCompareTo(detail.version);
    setCompareFrom(Math.max(1, detail.version - 1));
  }, []);

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      show(await readJson<SkillDetail>(skillUrl(skillKey)));
    } catch (error) {
      setLoadError(describeReadFailure(error));
    }
  }, [skillKey, show]);

  useEffect(() => {
    void load();
  }, [load]);

  const patch = skill ? changedFields(skill, form) : {};
  const dirty = Object.keys(patch).length > 0;
  useEffect(() => {
    onDirtyChange(dirty);
  }, [dirty, onDirtyChange]);

  if (!skill) {
    return (
      <section className="cockpit-card skill-page" data-testid="skill-page">
        <h3 ref={titleRef} tabIndex={-1} data-testid="skill-page-title">
          {skillKey}
        </h3>
        {loadError ? (
          <>
            <p role="alert" data-testid="skill-load-error">
              Skill “{skillKey}”: {loadError}
            </p>
            <div className="pipeline-actions">
              <button type="button" data-testid="skill-load-retry" onClick={() => void load()}>
                Try again
              </button>
              <button type="button" data-testid="skill-close" onClick={onClose}>
                Close
              </button>
            </div>
          </>
        ) : (
          <p data-testid="skill-loading">Loading the skill…</p>
        )}
      </section>
    );
  }

  /** Leaves the form for something else on this page: asks first when it has changed. */
  const leaveForm = (go: () => void) =>
    guard(() => {
      setForm({ name: skill.name, description: skill.description, body: skill.body });
      setSaveError(null);
      setNotice(null);
      go();
    });

  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!dirty || saving) return;
    setSaving(true);
    setSaveError(null);
    setNotice(null);
    try {
      const saved = await writeJson<SkillRecordView>(skillUrl(skill.key), 'PUT', patch);
      const isNew = saved.version !== skill.version;
      show({
        ...saved,
        versions: isNew
          ? [
              ...skill.versions,
              {
                version: saved.version,
                name: saved.name,
                description: saved.description,
                createdAt: saved.createdAt,
              },
            ]
          : skill.versions,
      });
      setNotice(
        isNew
          ? `Saved as version ${saved.version}.`
          : `Nothing differed from version ${saved.version}: no new version was saved.`,
      );
      if (isNew) onSaved();
    } catch (error) {
      // The form is left as it is, so the save can be sent again.
      setSaveError(describeReadFailure(error));
    } finally {
      setSaving(false);
    }
  };

  const versionUrl = (version: number) => `${skillUrl(skill.key)}/versions/${version}`;

  const openVersion = async (version: number) => {
    setHistoryError(null);
    if (version === skill.version) {
      setMode({ kind: 'edit' });
      return;
    }
    try {
      setMode({ kind: 'version', record: await readJson<SkillRecordView>(versionUrl(version)) });
    } catch (error) {
      setHistoryError(`Version ${version}: ${describeReadFailure(error)}`);
    }
  };

  const compare = async () => {
    setHistoryError(null);
    const [older, newer] = [Math.min(compareFrom, compareTo), Math.max(compareFrom, compareTo)];
    try {
      const [first, second] = await Promise.all([
        readJson<SkillRecordView>(versionUrl(older)),
        readJson<SkillRecordView>(versionUrl(newer)),
      ]);
      setMode({ kind: 'compare', older: first, newer: second });
    } catch (error) {
      setHistoryError(`Comparison: ${describeReadFailure(error)}`);
    }
  };

  const newestFirst = [...skill.versions].sort((a, b) => b.version - a.version);

  return (
    <section className="cockpit-card skill-page" data-testid="skill-page">
      <h3 ref={titleRef} tabIndex={-1} data-testid="skill-page-title">
        {skill.name}
      </h3>
      <p data-testid="skill-page-meta">
        <code>{skill.key}</code>
        {skill.isBuiltin ? ' · built-in' : ''} · version {skill.version} · saved{' '}
        {savedAt(skill.updatedAt)}
      </p>

      {mode.kind === 'edit' && (
        <form
          className="skill-form"
          data-testid="skill-form"
          onSubmit={(event) => void save(event)}
        >
          <label>
            Name{' '}
            <input
              data-testid="skill-name"
              readOnly={saving}
              value={form.name}
              onChange={(event) => setForm({ ...form, name: event.target.value })}
            />
          </label>
          <label>
            Description{' '}
            <input
              data-testid="skill-description"
              readOnly={saving}
              value={form.description}
              onChange={(event) => setForm({ ...form, description: event.target.value })}
            />
          </label>
          <label>
            Body
            <textarea
              className="skill-body"
              data-testid="skill-body"
              spellCheck={false}
              rows={24}
              readOnly={saving}
              value={form.body}
              onChange={(event) => setForm({ ...form, body: event.target.value })}
            />
          </label>
          {/* Next to the buttons, where the owner is looking when a save answers. */}
          {saveError && (
            <p role="alert" data-testid="skill-save-error">
              {saveError}
            </p>
          )}
          {notice && (
            <p role="status" data-testid="skill-save-notice">
              {notice}
            </p>
          )}
          <div className="pipeline-actions">
            <button type="submit" disabled={!dirty || saving} data-testid="skill-save">
              Save as version {skill.version + 1}
            </button>
            <button type="button" disabled={saving} data-testid="skill-close" onClick={onClose}>
              {dirty ? 'Cancel' : 'Close'}
            </button>
          </div>
        </form>
      )}

      {mode.kind === 'version' && (
        <section data-testid="skill-version-view" aria-label={`Version ${mode.record.version}`}>
          <h4>
            Version {mode.record.version}, saved {savedAt(mode.record.createdAt)} (read only)
          </h4>
          <p data-testid="skill-version-name">Name: {mode.record.name}</p>
          <p data-testid="skill-version-description">Description: {mode.record.description}</p>
          <pre className="skill-body skill-body--read" data-testid="skill-version-body">
            {mode.record.body}
          </pre>
        </section>
      )}

      {mode.kind === 'compare' && <SkillComparison older={mode.older} newer={mode.newer} />}

      {mode.kind !== 'edit' && (
        <div className="pipeline-actions">
          <button
            type="button"
            data-testid="skill-back-to-edit"
            onClick={() => setMode({ kind: 'edit' })}
          >
            Back to the current version
          </button>
        </div>
      )}

      <SkillAlignmentPanel
        skillKey={skill.key}
        version={skill.version}
        onAligned={() => onAligned?.()}
      />

      <section data-testid="skill-history" aria-label="History">
        <h4>History</h4>
        {historyError && (
          <p role="alert" data-testid="skill-history-error">
            {historyError}
          </p>
        )}
        <ul className="skill-history-list">
          {newestFirst.map((entry) => (
            <li key={entry.version} data-testid={`skill-history-${entry.version}`}>
              version {entry.version} · {savedAt(entry.createdAt)} · {entry.name}
              {entry.version === skill.version ? ' · current' : ''}{' '}
              <button
                type="button"
                data-testid={`skill-history-open-${entry.version}`}
                onClick={() => leaveForm(() => void openVersion(entry.version))}
              >
                {entry.version === skill.version ? 'Edit' : 'Open'}
              </button>
            </li>
          ))}
        </ul>
        {skill.versions.length > 1 && (
          <div className="pipeline-actions">
            <label>
              Compare version{' '}
              <select
                data-testid="skill-compare-from"
                value={compareFrom}
                onChange={(event) => setCompareFrom(Number(event.target.value))}
              >
                {newestFirst.map((entry) => (
                  <option key={entry.version} value={entry.version}>
                    {entry.version}
                  </option>
                ))}
              </select>
            </label>
            <label>
              with version{' '}
              <select
                data-testid="skill-compare-to"
                value={compareTo}
                onChange={(event) => setCompareTo(Number(event.target.value))}
              >
                {newestFirst.map((entry) => (
                  <option key={entry.version} value={entry.version}>
                    {entry.version}
                  </option>
                ))}
              </select>
            </label>
            <button
              type="button"
              data-testid="skill-compare-run"
              disabled={compareFrom === compareTo}
              onClick={() => leaveForm(() => void compare())}
            >
              Compare
            </button>
          </div>
        )}
      </section>
    </section>
  );
}

export interface NewSkillFormProps {
  onDirtyChange: (dirty: boolean) => void;
  /** The skill was created under this key. */
  onCreated: (key: string) => void;
  /** The owner leaves the form; the caller asks first when it holds anything. */
  onCancel: () => void;
}

/** The form of a new skill. The daemon checks the key and says what is wrong with it. */
export function NewSkillForm({
  onDirtyChange,
  onCreated,
  onCancel,
}: NewSkillFormProps): React.JSX.Element {
  const [form, setForm] = useState({ key: '', name: '', description: '', body: '' });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const titleRef = useOpenedInView();

  const dirty = Object.values(form).some((value) => value !== '');
  useEffect(() => {
    onDirtyChange(dirty);
  }, [dirty, onDirtyChange]);

  const create = async (event: React.FormEvent) => {
    event.preventDefault();
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      const created = await writeJson<SkillRecordView>('/api/skills', 'POST', {
        key: form.key.trim(),
        name: form.name,
        description: form.description,
        body: form.body,
      });
      onCreated(created.key);
    } catch (failure) {
      // The form is left as it is, so it can be corrected and sent again.
      setError(describeReadFailure(failure));
    } finally {
      setSaving(false);
    }
  };

  return (
    <form
      className="cockpit-card skill-page skill-form"
      data-testid="skill-new-form"
      onSubmit={(event) => void create(event)}
    >
      <h3 ref={titleRef} tabIndex={-1} data-testid="skill-new-title">
        New skill
      </h3>
      <label>
        Key{' '}
        <input
          data-testid="skill-new-key"
          readOnly={saving}
          placeholder="kebab-case, for example strict-review"
          value={form.key}
          onChange={(event) => setForm({ ...form, key: event.target.value })}
        />
      </label>
      <label>
        Name{' '}
        <input
          data-testid="skill-new-name"
          readOnly={saving}
          value={form.name}
          onChange={(event) => setForm({ ...form, name: event.target.value })}
        />
      </label>
      <label>
        Description{' '}
        <input
          data-testid="skill-new-description"
          readOnly={saving}
          value={form.description}
          onChange={(event) => setForm({ ...form, description: event.target.value })}
        />
      </label>
      <label>
        Body
        <textarea
          className="skill-body"
          data-testid="skill-new-body"
          spellCheck={false}
          rows={24}
          readOnly={saving}
          value={form.body}
          onChange={(event) => setForm({ ...form, body: event.target.value })}
        />
      </label>
      {error && (
        <p role="alert" data-testid="skill-new-error">
          {error}
        </p>
      )}
      <div className="pipeline-actions">
        <button type="submit" disabled={saving} data-testid="skill-new-create">
          Create
        </button>
        <button type="button" disabled={saving} data-testid="skill-new-cancel" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}
