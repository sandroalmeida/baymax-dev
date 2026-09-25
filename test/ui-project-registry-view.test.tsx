import React from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { App } from '../ui/src/App.js';
import { ProjectRegistryView } from '../ui/src/components/ProjectRegistryView.js';

describe('project registry settings', () => {
  it('shows a repository path form and registered projects', () => {
    const html = renderToString(
      React.createElement(ProjectRegistryView, {
        projects: [
          { id: 'first', name: 'First project', path: '/projects/first', isActive: true },
          { id: 'second', name: 'Second project', path: '/projects/second', isActive: false },
        ],
        activeProjectId: 'first',
        onAdd: vi.fn(async () => true),
        onActivate: vi.fn(async () => undefined),
      }),
    );
    expect(html).toContain('Add repository');
    expect(html).toContain('Repository path');
    expect(html).toContain('/projects/first');
    expect(html).toContain('Make active');
  });

  it('shows an empty project selector and settings form without sample repositories', () => {
    const html = renderToString(React.createElement(App, { initialTab: 'settings' }));
    expect(html).toContain('No repositories configured');
    expect(html).toContain('Add repository');
    expect(html).not.toContain('baymax-core');
    expect(html).not.toContain('baymax-sandbox');
  });

  it('shows a setup state in the cockpit when no project is registered', () => {
    const html = renderToString(React.createElement(App, { initialTab: 'cockpit' }));
    expect(html).toContain('No repository selected');
    expect(html).toContain('Add a repository in Settings to browse its task catalog.');
    expect(html).toContain('Open Settings');
  });
});
