import React from 'react';
import { Header, HeaderProps } from './Header.js';

export interface LayoutProps extends HeaderProps {
  children?: React.ReactNode;
  footerText?: string;
}

export function Layout({
  children,
  footerText = 'Baymax Operational Cockpit • Window Tide Design Tokens • 127.0.0.1:4000',
  ...headerProps
}: LayoutProps): React.JSX.Element {
  return (
    <div className="baymax-shell" data-testid="baymax-shell">
      <Header {...headerProps} />
      <main className="baymax-main" data-testid="baymax-main" role="main">
        {children}
      </main>
      <footer className="baymax-footer" data-testid="baymax-footer">
        <span>{footerText}</span>
      </footer>
    </div>
  );
}

export default Layout;
