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

  it('lists each project’s read-only reference repositories, editable only with a save handler', () => {
    const projects = [
      {
        id: 'mobile',
        name: 'Mobile',
        path: '/projects/mobile',
        isActive: true,
        referenceRepositories: ['/projects/backend'],
      },
      { id: 'web', name: 'Web', path: '/projects/web', isActive: false },
    ];
    const props = {
      projects,
      activeProjectId: 'mobile',
      onAdd: vi.fn(async () => true),
      onActivate: vi.fn(async () => undefined),
    };
    const editable = renderToString(
      React.createElement(ProjectRegistryView, {
        ...props,
        onSetReferenceRepositories: vi.fn(async () => true),
      }),
    );
    expect(editable).toContain('Read-only reference repositories');
    expect(editable).toContain('/projects/backend');
    expect(editable).toContain('Remove reference /projects/backend');
    expect(editable).toContain('Reference repository path for Web');
    expect(editable.match(/Add reference/g)).toHaveLength(2);

    const readOnly = renderToString(React.createElement(ProjectRegistryView, props));
    expect(readOnly).toContain('/projects/backend');
    expect(readOnly).not.toContain('Add reference');
    expect(readOnly).not.toContain('Remove reference');
  });

  it('shows each project’s Git time limits in minutes, editable only with a save handler', () => {
    const props = {
      projects: [
        {
          id: 'slow',
          name: 'Slow',
          path: '/projects/slow',
          isActive: true,
          pushTimeoutMs: 1_800_000,
        },
      ],
      activeProjectId: 'slow',
      onAdd: vi.fn(async () => true),
      onActivate: vi.fn(async () => undefined),
    };
    const editable = renderToString(
      React.createElement(ProjectRegistryView, {
        ...props,
        onSetGitTimeouts: vi.fn(async () => true),
      }),
    );
    expect(editable).toContain('Push time limit in minutes for Slow');
    expect(editable).toContain('value="30"');
    expect(editable).toContain('Save limits');

    const readOnly = renderToString(React.createElement(ProjectRegistryView, props));
    expect(readOnly).toContain('value="30"');
    expect(readOnly).not.toContain('Save limits');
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
