import { describe, it, expect } from 'vitest';
import React from 'react';
import { App } from '../ui/src/App.js';

describe('App React Shell Component (M4.1·1)', () => {
  it('instantiates App component and returns expected element tree', () => {
    const element = React.createElement(App, { initialTitle: 'Baymax Dev Cockpit' });
    expect(element).toBeDefined();
    expect(element.props.initialTitle).toBe('Baymax Dev Cockpit');

    const rendered = App({ initialTitle: 'Baymax Dev Cockpit' });
    expect(rendered.type).toBe('div');
    expect(rendered.props.className).toBe('baymax-shell');
    expect(rendered.props['data-testid']).toBe('baymax-shell');

    // Verify children structure: header, main, footer
    const children = React.Children.toArray(rendered.props.children) as Array<
      React.ReactElement<{ className?: string }>
    >;
    expect(children).toHaveLength(3);

    const [header, main, footer] = children;
    expect(header.type).toBe('header');
    expect(header.props.className).toBe('baymax-header');

    expect(main.type).toBe('main');
    expect(main.props.className).toBe('baymax-main');

    expect(footer.type).toBe('footer');
    expect(footer.props.className).toBe('baymax-footer');
  });

  it('uses default initialTitle when omitted', () => {
    const rendered = App({});
    expect(rendered.props['data-testid']).toBe('baymax-shell');
  });
});
