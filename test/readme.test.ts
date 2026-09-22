import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

describe('Developer Quickstart README documentation', () => {
  const readmePath = path.resolve(import.meta.dirname, '../README.md');
  const readmeContent = fs.readFileSync(readmePath, 'utf-8');

  it('contains documentation spine links', () => {
    expect(readmeContent).toContain('docs/vision.html');
    expect(readmeContent).toContain('docs/architecture.html');
    expect(readmeContent).toContain('docs/implementation-plan.html');
    expect(readmeContent).toContain('docs/tasks/index.html');
  });

  it('documents all system prerequisites and CLI harnesses', () => {
    expect(readmeContent).toContain('Node.js');
    expect(readmeContent).toContain('22.0.0');
    expect(readmeContent).toContain('Git');
    expect(readmeContent).toContain('claude');
    expect(readmeContent).toContain('codex');
    expect(readmeContent).toContain('opencode');
    expect(readmeContent).toContain('agy');
  });

  it('documents quickstart steps and local CI pipeline', () => {
    expect(readmeContent).toContain('npm run ci');
    expect(readmeContent).toContain('npm run build');
    expect(readmeContent).toContain('DEVELOPER_DIR=/Library/Developer/CommandLineTools');
  });

  it('documents runtime conventions for port, websocket, and database', () => {
    expect(readmeContent).toContain('127.0.0.1:4000');
    expect(readmeContent).toContain('/ws/terminal');
    expect(readmeContent).toContain('~/.baymax/baymax.db');
  });
});
