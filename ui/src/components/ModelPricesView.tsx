import React, { useCallback, useEffect, useState } from 'react';

/** A rate card as `GET /api/rate-cards` returns it. */
export interface ModelPrice {
  model: string;
  provider: string;
  displayName: string;
  inputRatePerMillion: number;
  outputRatePerMillion: number;
  cacheReadRatePerMillion: number;
  cacheWriteRatePerMillion: number;
  isHomelab: boolean;
}

interface CatalogHarness {
  harness: string;
  models: Array<{ model: string; displayName?: string }>;
}

export interface ModelPriceRow {
  model: string;
  harness?: string;
  displayName?: string;
  price?: ModelPrice;
}

const FIELDS = [
  ['inputRatePerMillion', 'Input'],
  ['outputRatePerMillion', 'Output'],
  ['cacheReadRatePerMillion', 'Cache read'],
  ['cacheWriteRatePerMillion', 'Cache write'],
] as const;
type Field = (typeof FIELDS)[number][0];

/**
 * Every catalog model with its price, plus priced models the catalog doesn't list. A model
 * without a rate card is costed at $0.00, so the view marks it.
 */
export function buildModelPriceRows(
  harnesses: CatalogHarness[],
  prices: ModelPrice[],
): ModelPriceRow[] {
  const byModel = new Map(prices.map((price) => [price.model, price]));
  const rows: ModelPriceRow[] = [];
  const seen = new Set<string>();
  for (const { harness, models } of harnesses) {
    for (const entry of models) {
      if (seen.has(entry.model)) continue;
      seen.add(entry.model);
      rows.push({
        model: entry.model,
        harness,
        displayName: entry.displayName,
        price: byModel.get(entry.model),
      });
    }
  }
  for (const price of prices) {
    if (!seen.has(price.model)) rows.push({ model: price.model, price });
  }
  return rows;
}

async function errorText(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { error?: { message?: string } };
    return body.error?.message ?? `HTTP ${response.status}`;
  } catch {
    return `HTTP ${response.status}`;
  }
}

/** Shows a rate as stored: at least cents, never rounded away (0.014 stays $0.014, not $0.01). */
export function formatRate(value: number): string {
  return `$${value.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 6,
    useGrouping: false,
  })}`;
}

/** The Costs tab's "Model prices" section: enter or change each model's price per 1M tokens. */
export function ModelPricesView(): React.JSX.Element {
  const [rows, setRows] = useState<ModelPriceRow[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState<Record<Field, string>>({
    inputRatePerMillion: '',
    outputRatePerMillion: '',
    cacheReadRatePerMillion: '',
    cacheWriteRatePerMillion: '',
  });
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    try {
      const [catalogResponse, pricesResponse] = await Promise.all([
        fetch('/api/harnesses/models'),
        fetch('/api/rate-cards'),
      ]);
      if (!catalogResponse.ok) throw new Error(await errorText(catalogResponse));
      if (!pricesResponse.ok) throw new Error(await errorText(pricesResponse));
      const catalog = (await catalogResponse.json()) as { data: { harnesses: CatalogHarness[] } };
      const prices = (await pricesResponse.json()) as { data: ModelPrice[] };
      setRows(buildModelPriceRows(catalog.data.harnesses, prices.data));
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoaded(true);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const startEdit = (row: ModelPriceRow) => {
    setEditing(row.model);
    setDraft({
      inputRatePerMillion: String(row.price?.inputRatePerMillion ?? ''),
      outputRatePerMillion: String(row.price?.outputRatePerMillion ?? ''),
      cacheReadRatePerMillion: String(row.price?.cacheReadRatePerMillion ?? 0),
      cacheWriteRatePerMillion: String(row.price?.cacheWriteRatePerMillion ?? 0),
    });
  };

  const save = async (model: string) => {
    setSaving(true);
    try {
      const body = Object.fromEntries(
        FIELDS.map(([field]) => [field, draft[field].trim() === '' ? NaN : Number(draft[field])]),
      );
      const response = await fetch(`/api/rate-cards/${encodeURIComponent(model)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        // NaN serializes as null, which the server rejects with its own message.
        body: JSON.stringify(body),
      });
      if (!response.ok) throw new Error(await errorText(response));
      const saved = ((await response.json()) as { data: ModelPrice }).data;
      setRows((current) =>
        current.map((row) => (row.model === model ? { ...row, price: saved } : row)),
      );
      setEditing(null);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="cockpit-card model-prices" data-testid="model-prices">
      <h3>Model prices</h3>
      <p className="text-muted">
        USD per million tokens. Runs on a model with no price are recorded at $0.00.
      </p>
      {error && (
        <p role="alert" data-testid="model-prices-error">
          {error}
        </p>
      )}
      {loaded && rows.length === 0 && !error && (
        <p data-testid="model-prices-empty">No models in the catalog yet.</p>
      )}
      {rows.length > 0 && (
        <table className="model-prices-table">
          <thead>
            <tr>
              <th>Model</th>
              <th>Harness</th>
              {FIELDS.map(([field, label]) => (
                <th key={field}>{label}</th>
              ))}
              <th />
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const isEditing = editing === row.model;
              const homelab = row.price?.isHomelab === true;
              return (
                <tr key={row.model} data-testid={`model-price-row-${row.model}`}>
                  <td>
                    <code>{row.model}</code>
                    {!row.price && (
                      <span
                        style={{ marginLeft: '0.5em' }}
                        className="badge badge--warn"
                        data-testid={`model-price-missing-${row.model}`}
                      >
                        No price
                      </span>
                    )}
                    {homelab && (
                      <span style={{ marginLeft: '0.5em' }} className="badge badge--good">
                        Home lab · free
                      </span>
                    )}
                  </td>
                  <td>{row.harness ?? '—'}</td>
                  {FIELDS.map(([field, label]) => (
                    <td key={field}>
                      {isEditing ? (
                        <input
                          type="number"
                          min="0"
                          step="any"
                          aria-label={`${label} price for ${row.model}`}
                          data-testid={`model-price-input-${field}-${row.model}`}
                          value={draft[field]}
                          onChange={(event) =>
                            setDraft((current) => ({ ...current, [field]: event.target.value }))
                          }
                        />
                      ) : row.price ? (
                        formatRate(row.price[field])
                      ) : (
                        '—'
                      )}
                    </td>
                  ))}
                  <td>
                    {homelab ? null : isEditing ? (
                      <>
                        <button
                          type="button"
                          disabled={saving}
                          data-testid={`model-price-save-${row.model}`}
                          onClick={() => void save(row.model)}
                        >
                          Save
                        </button>
                        <button type="button" disabled={saving} onClick={() => setEditing(null)}>
                          Cancel
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        data-testid={`model-price-edit-${row.model}`}
                        onClick={() => startEdit(row)}
                      >
                        {row.price ? 'Edit' : 'Set price'}
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </section>
  );
}
