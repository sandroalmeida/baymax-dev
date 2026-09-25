import React, { useState } from 'react';

export type CostViewMode = 'amortized' | 'direct';

export interface CostToggleProps {
  mode: CostViewMode;
  onChange: (mode: CostViewMode) => void;
  className?: string;
}

export const COST_VIEW_MODE_STORAGE_KEY = 'baymax_cost_view_mode';

export function getStoredCostViewMode(defaultMode: CostViewMode = 'amortized'): CostViewMode {
  if (typeof window === 'undefined' || !window.localStorage) {
    return defaultMode;
  }
  try {
    const stored = window.localStorage.getItem(COST_VIEW_MODE_STORAGE_KEY);
    if (stored === 'direct' || stored === 'amortized') {
      return stored;
    }
  } catch {
    // Ignore storage access errors
  }
  return defaultMode;
}

export function setStoredCostViewMode(mode: CostViewMode): void {
  if (typeof window === 'undefined' || !window.localStorage) {
    return;
  }
  try {
    window.localStorage.setItem(COST_VIEW_MODE_STORAGE_KEY, mode);
  } catch {
    // Ignore storage access errors
  }
}

export function CostToggle({ mode, onChange, className = '' }: CostToggleProps): React.JSX.Element {
  const [showTooltip, setShowTooltip] = useState<boolean>(false);

  return (
    <div
      className={`cost-toggle-container ${className}`.trim()}
      data-testid="cost-view-toggle-container"
    >
      <div
        className="cost-toggle-pill-group"
        role="radiogroup"
        aria-label="Cost view mode"
        data-testid="cost-toggle-group"
      >
        <button
          data-testid="cost-toggle-direct"
          type="button"
          role="radio"
          aria-checked={mode === 'direct'}
          className={`cost-toggle-option ${mode === 'direct' ? 'cost-toggle-option--active' : ''}`}
          onClick={() => onChange('direct')}
        >
          Direct API Spend
        </button>
        <button
          data-testid="cost-toggle-amortized"
          type="button"
          role="radio"
          aria-checked={mode === 'amortized'}
          className={`cost-toggle-option ${mode === 'amortized' ? 'cost-toggle-option--active' : ''}`}
          onClick={() => onChange('amortized')}
        >
          Total Effective Cost (Amortized)
        </button>
      </div>

      <div
        className="cost-toggle-info-wrapper"
        onMouseEnter={() => setShowTooltip(true)}
        onMouseLeave={() => setShowTooltip(false)}
        onFocus={() => setShowTooltip(true)}
        onBlur={() => setShowTooltip(false)}
        tabIndex={0}
        role="button"
        aria-label="Amortization calculation explanation"
        data-testid="amortization-tooltip-trigger"
      >
        <span className="cost-toggle-info-icon" aria-hidden="true">
          &#9432;
        </span>
        {showTooltip && (
          <div className="cost-toggle-tooltip" role="tooltip" data-testid="amortization-tooltip">
            <strong>Subscription Amortization Method:</strong>
            <p>
              Allocates fixed developer subscriptions (e.g. $20/month Claude Pro, $20/month ChatGPT
              Plus) divided across monthly working hours (~160 hrs = $0.125/hr) and apportioned by
              agent task duration. Formula:{' '}
              <code>Monthly Fee / Working Hours * Execution Duration</code>. In Amortized mode, this
              subsidy is added to direct API token spend.
            </p>
          </div>
        )}
      </div>
    </div>
  );
}
