/** Non-secret identity frozen with a task/session; never an authentication credential. */
export interface ClaudeConnectionBinding {
  id: string;
  name: string;
  billingMode: 'subscription' | 'api';
  revision: string;
  accountFingerprint: string;
  configDirectory: string;
  credentialReference?: string;
  workspaceId?: string;
  maxBudgetUsd?: number;
}

export const CLAUDE_SUBSCRIPTION_CONNECTION = 'subscription';
export const claudeModelPrefix = (connection: string) =>
  `claude:${encodeURIComponent(connection)}:`;
export const claudeModelKey = (connection: string, model: string) =>
  connection === CLAUDE_SUBSCRIPTION_CONNECTION
    ? model
    : `${claudeModelPrefix(connection)}${encodeURIComponent(model)}`;
