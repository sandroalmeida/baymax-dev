import React from 'react';

export interface AppProps {
  initialTitle?: string;
}

export function App({ initialTitle = 'Baymax' }: AppProps): React.JSX.Element {
  return (
    <div className="baymax-shell" data-testid="baymax-shell">
      <header className="baymax-header">
        <div className="baymax-brand">
          <div>
            <h1 className="baymax-title">{initialTitle}</h1>
            <p className="baymax-subtitle">
              Autonomous Development Cockpit &amp; Queue Orchestrator
            </p>
          </div>
        </div>
        <div className="baymax-header-status">
          <span className="baymax-badge" data-testid="version-badge">
            Cockpit Shell v0.1.0
          </span>
        </div>
      </header>

      <main className="baymax-main">
        <section className="baymax-hero">
          <h2>Operational Execution Cockpit</h2>
          <p>
            Local-first orchestrator running on your workstation with zero cloud dependencies.
            Managing multi-harness agent pipelines, real-time terminal streaming, and deterministic
            task catalog drains.
          </p>
        </section>

        <div className="cockpit-grid">
          <div className="cockpit-card" data-testid="cockpit-card-queue">
            <h3>Visual Execution Queue</h3>
            <p>
              Stage, prioritize, and monitor serial drain tasks across discovered Window Tide
              catalogs.
            </p>
            <span className="status-pill status-pill--ready">Ready</span>
          </div>

          <div className="cockpit-card" data-testid="cockpit-card-terminal">
            <h3>Live Terminal Stream</h3>
            <p>
              Multiplexed WebSocket telemetry broadcasting CLI subprocess stdout/stderr directly to
              browser.
            </p>
            <span className="status-pill status-pill--ready">Listening</span>
          </div>

          <div className="cockpit-card" data-testid="cockpit-card-harnesses">
            <h3>Agent Harnesses</h3>
            <p>
              Local adapter supervision for Claude Code, Antigravity, OpenAI Codex, and OpenCode
              CLIs.
            </p>
            <span className="status-pill status-pill--ready">Supervised</span>
          </div>
        </div>
      </main>

      <footer className="baymax-footer">
        <span>
          Baymax Operational Cockpit &bull; Window Tide Design Tokens &bull; 127.0.0.1:4000
        </span>
      </footer>
    </div>
  );
}

export default App;
