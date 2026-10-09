import React from 'react';

export type NavigationTab = 'cockpit' | 'queue' | 'pipelines' | 'skills' | 'costs' | 'settings';

export interface ProjectOption {
  id: string;
  name: string;
}

export interface NavTabItem {
  id: NavigationTab;
  label: string;
}

export const NAV_TABS: NavTabItem[] = [
  { id: 'cockpit', label: 'Cockpit' },
  { id: 'queue', label: 'Queue' },
  { id: 'pipelines', label: 'Pipelines' },
  { id: 'skills', label: 'Skills' },
  { id: 'costs', label: 'Costs' },
  { id: 'settings', label: 'Settings' },
];

export interface HeaderProps {
  title?: string;
  subtitle?: string;
  projects?: ProjectOption[];
  activeProjectId?: string;
  onProjectChange?: (projectId: string) => void;
  queueCount?: number;
  activeTab?: NavigationTab;
  onTabChange?: (tab: NavigationTab) => void;
  version?: string;
  isExecuting?: boolean;
}

export function Header({
  title = 'Baymax',
  subtitle = 'Autonomous Development Cockpit & Queue Orchestrator',
  projects = [],
  activeProjectId = '',
  onProjectChange,
  queueCount = 0,
  activeTab = 'cockpit',
  onTabChange,
  version = 'Cockpit Shell v0.1.0',
  isExecuting = false,
}: HeaderProps): React.JSX.Element {
  return (
    <header className="baymax-header" data-testid="baymax-header">
      <div className="baymax-header-brand-group">
        <div className="baymax-brand">
          <svg
            className="baymax-logo"
            width="28"
            height="28"
            viewBox="0 0 28 28"
            fill="none"
            xmlns="http://www.w3.org/2000/svg"
            aria-hidden="true"
          >
            <circle cx="14" cy="14" r="12" stroke="currentColor" strokeWidth="2" fill="none" />
            <circle cx="9.5" cy="14" r="2" fill="currentColor" />
            <circle cx="18.5" cy="14" r="2" fill="currentColor" />
            <line x1="11.5" y1="14" x2="16.5" y2="14" stroke="currentColor" strokeWidth="1.5" />
          </svg>
          <div>
            <h1 className="baymax-title">{title}</h1>
            <p className="baymax-subtitle">{subtitle}</p>
          </div>
        </div>

        <div className="baymax-project-selector" data-testid="project-selector-wrapper">
          <label htmlFor="baymax-project-select" className="baymax-project-label">
            Project:
          </label>
          <select
            id="baymax-project-select"
            className="baymax-project-select"
            data-testid="project-selector"
            aria-label="Select active project"
            value={activeProjectId}
            onChange={(e: React.ChangeEvent<HTMLSelectElement>) =>
              onProjectChange?.(e.currentTarget.value)
            }
          >
            {!activeProjectId && (
              <option value="">
                {projects.length ? 'Select a repository' : 'No repositories configured'}
              </option>
            )}
            {projects.map((project) => (
              <option
                key={project.id}
                value={project.id}
                data-testid={`project-option-${project.id}`}
              >
                {project.name}
              </option>
            ))}
          </select>
        </div>
      </div>

      <nav className="baymax-nav" aria-label="Main Navigation" data-testid="main-navigation">
        <div className="baymax-tablist" role="tablist">
          {NAV_TABS.map((tab) => {
            const isActive = tab.id === activeTab;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                id={`tab-${tab.id}`}
                aria-selected={isActive}
                aria-controls={`view-${tab.id}`}
                tabIndex={0}
                className={`baymax-nav-tab ${isActive ? 'baymax-nav-tab--active' : ''}`}
                data-testid={`nav-tab-${tab.id}`}
                onClick={() => onTabChange?.(tab.id)}
              >
                {tab.label}
              </button>
            );
          })}
        </div>
      </nav>

      <div className="baymax-header-controls">
        <div
          className={`baymax-queue-badge ${queueCount > 0 ? 'baymax-queue-badge--active' : 'baymax-queue-badge--empty'} ${isExecuting ? 'baymax-queue-badge--executing' : ''}`}
          data-testid="queue-count-badge"
          role="status"
          aria-label={`Execution queue: ${queueCount} staged tasks${isExecuting ? ' (executing)' : ''}`}
        >
          <span
            className={`baymax-queue-badge-dot ${isExecuting ? 'baymax-queue-badge-dot--running' : ''}`}
            aria-hidden="true"
          />
          <span className="baymax-queue-badge-label">Queue</span>
          <span className="baymax-queue-badge-count" data-testid="queue-count-value">
            {queueCount}
          </span>
        </div>

        <div className="baymax-header-status">
          {isExecuting && (
            <span
              className="badge badge--good queue-status-badge-running"
              data-testid="header-execution-badge"
            >
              <span className="queue-pulse-dot" aria-hidden="true" />
              Running
            </span>
          )}
          <span className="baymax-badge" data-testid="version-badge">
            {version}
          </span>
        </div>
      </div>
    </header>
  );
}

export default Header;
