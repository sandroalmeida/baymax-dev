import { describe, it, expect } from 'vitest';
import React from 'react';
import { renderToString } from 'react-dom/server';
import { App } from '../ui/src/App.js';
import { Layout } from '../ui/src/components/Layout.js';

describe('App React Shell Component (M4.1·1 & M4.1·2)', () => {
  it('instantiates App component and returns expected element tree', () => {
    const element = React.createElement(App, { initialTitle: 'Baymax Dev Cockpit' });
    expect(element).toBeDefined();
    expect(element.props.initialTitle).toBe('Baymax Dev Cockpit');

    const html = renderToString(element);
    expect(html).toContain('data-testid="baymax-shell"');
    expect(html).toContain('data-testid="baymax-header"');
    expect(html).toContain('data-testid="baymax-main"');
    expect(html).toContain('data-testid="baymax-footer"');
    expect(html).toContain('Baymax Dev Cockpit');
    expect(html).toContain('Operational Execution Cockpit');
  });

  it('uses default initialTitle when omitted', () => {
    const html = renderToString(React.createElement(App, {}));
    expect(html).toContain('data-testid="baymax-shell"');
    expect(html).toContain('Baymax');
  });

  it('renders Layout directly as structural component', () => {
    const rendered = Layout({
      title: 'Direct Layout Test',
      children: React.createElement(
        'div',
        { 'data-testid': 'custom-child' },
        'Custom Child Content',
      ),
    });
    expect(rendered.type).toBe('div');
    expect(rendered.props.className).toBe('baymax-shell');
    expect(rendered.props['data-testid']).toBe('baymax-shell');

    const html = renderToString(rendered);
    expect(html).toContain('Direct Layout Test');
    expect(html).toContain('data-testid="custom-child"');
    expect(html).toContain('Custom Child Content');
  });
});
