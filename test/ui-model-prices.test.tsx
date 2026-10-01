// @vitest-environment happy-dom
import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildModelPriceRows,
  formatRate,
  ModelPricesView,
} from '../ui/src/components/ModelPricesView.js';
import { installFakeDaemon, renderLiveApp, resetFakeDaemon } from './helpers/fakeDaemon.js';

const price = (model: string, extra: Record<string, unknown> = {}) => ({
  model,
  provider: 'anthropic',
  displayName: model,
  inputRatePerMillion: 3,
  outputRatePerMillion: 15,
  cacheReadRatePerMillion: 0.3,
  cacheWriteRatePerMillion: 3.75,
  isHomelab: false,
  ...extra,
});

describe('Model prices view (M7.2·4)', () => {
  afterEach(() => resetFakeDaemon());

  it('lists catalog models and priced models, matching prices by model', () => {
    const rows = buildModelPriceRows(
      [
        { harness: 'claude', models: [{ model: 'claude-opus-5-5' }, { model: 'sonnet-x' }] },
        { harness: 'codex', models: [{ model: 'gpt-6.1-sol' }] },
      ],
      [price('sonnet-x'), price('legacy-model')],
    );
    expect(rows.map((row) => [row.model, row.harness, Boolean(row.price)])).toEqual([
      ['claude-opus-5-5', 'claude', false],
      ['sonnet-x', 'claude', true],
      ['gpt-6.1-sol', 'codex', false],
      ['legacy-model', undefined, true],
    ]);
  });

  it('marks unpriced catalog models and saves an entered price', async () => {
    const daemon = installFakeDaemon({
      modelCatalog: [
        { harness: 'claude', efforts: [], models: [{ model: 'claude-opus-5-5' }] },
        { harness: 'homelab', efforts: [], models: [{ model: 'gemma-4-26b' }] },
      ],
      rateCards: [price('gemma-4-26b', { isHomelab: true, inputRatePerMillion: 0 })],
    });
    render(<ModelPricesView />);

    const opus = await screen.findByTestId('model-price-row-claude-opus-5-5');
    expect(within(opus).getByTestId('model-price-missing-claude-opus-5-5').textContent).toBe(
      'No price',
    );
    const gemma = screen.getByTestId('model-price-row-gemma-4-26b');
    expect(within(gemma).queryByText('No price')).toBeNull();
    expect(within(gemma).getByText('Home lab · free')).toBeTruthy();
    expect(within(gemma).queryByRole('button')).toBeNull();

    fireEvent.click(screen.getByTestId('model-price-edit-claude-opus-5-5'));
    const set = (field: string, value: string) =>
      fireEvent.change(screen.getByTestId(`model-price-input-${field}-claude-opus-5-5`), {
        target: { value },
      });
    set('inputRatePerMillion', '5');
    set('outputRatePerMillion', '25');
    set('cacheReadRatePerMillion', '0.5');
    set('cacheWriteRatePerMillion', '6.25');
    fireEvent.click(screen.getByTestId('model-price-save-claude-opus-5-5'));

    await waitFor(() => expect(daemon.calls).toContain('PUT /api/rate-cards/claude-opus-5-5'));
    await waitFor(() =>
      expect(screen.queryByTestId('model-price-missing-claude-opus-5-5')).toBeNull(),
    );
    expect(daemon.rateCards.find((card) => card.model === 'claude-opus-5-5')).toMatchObject({
      inputRatePerMillion: 5,
      outputRatePerMillion: 25,
      cacheReadRatePerMillion: 0.5,
      cacheWriteRatePerMillion: 6.25,
    });
    const row = screen.getByTestId('model-price-row-claude-opus-5-5');
    expect(row.textContent).toContain('$5.00');
    expect(row.textContent).toContain('$25.00');
  });

  it('shows rates as stored, never rounded to the cent', () => {
    expect([5, 0.3, 0.014, 0.075, 0.004, 1234.5, 0].map((value) => formatRate(value))).toEqual([
      '$5.00',
      '$0.30',
      '$0.014',
      '$0.075',
      '$0.004',
      '$1234.50',
      '$0.00',
    ]);
  });

  it('renders a sub-cent rate with its precision', async () => {
    installFakeDaemon({
      modelCatalog: [{ harness: 'codex', efforts: [], models: [{ model: 'deepseek-chat' }] }],
      rateCards: [price('deepseek-chat', { cacheReadRatePerMillion: 0.014 })],
    });
    render(<ModelPricesView />);
    const row = await screen.findByTestId('model-price-row-deepseek-chat');
    expect(row.textContent).toContain('$0.014');
    expect(row.textContent).not.toContain('$0.01$');
  });

  it('changes the price of an already-priced model', async () => {
    const daemon = installFakeDaemon({
      modelCatalog: [{ harness: 'claude', efforts: [], models: [{ model: 'sonnet-x' }] }],
      rateCards: [price('sonnet-x')],
    });
    render(<ModelPricesView />);
    fireEvent.click(await screen.findByTestId('model-price-edit-sonnet-x'));
    const input = screen.getByTestId(
      'model-price-input-inputRatePerMillion-sonnet-x',
    ) as HTMLInputElement;
    expect(input.value).toBe('3');
    fireEvent.change(input, { target: { value: '2.5' } });
    fireEvent.click(screen.getByTestId('model-price-save-sonnet-x'));
    await waitFor(() =>
      expect(screen.getByTestId('model-price-row-sonnet-x').textContent).toContain('$2.50'),
    );
    expect(daemon.rateCards.find((card) => card.model === 'sonnet-x')).toMatchObject({
      inputRatePerMillion: 2.5,
      outputRatePerMillion: 15,
      cacheReadRatePerMillion: 0.3,
      cacheWriteRatePerMillion: 3.75,
    });
  });

  it('is part of the Costs tab', async () => {
    const daemon = installFakeDaemon({
      modelCatalog: [{ harness: 'claude', efforts: [], models: [{ model: 'claude-opus-5-5' }] }],
    });
    await renderLiveApp(daemon, { initialTab: 'costs' });
    expect(await screen.findByTestId('model-prices')).toBeTruthy();
    expect(await screen.findByTestId('model-price-missing-claude-opus-5-5')).toBeTruthy();
  });

  it('shows the server error and keeps the form when a price is refused', async () => {
    installFakeDaemon({
      modelCatalog: [{ harness: 'codex', efforts: [], models: [{ model: 'gpt-6.1-sol' }] }],
    });
    render(<ModelPricesView />);
    fireEvent.click(await screen.findByTestId('model-price-edit-gpt-6.1-sol'));
    fireEvent.change(screen.getByTestId('model-price-input-inputRatePerMillion-gpt-6.1-sol'), {
      target: { value: '-1' },
    });
    fireEvent.change(screen.getByTestId('model-price-input-outputRatePerMillion-gpt-6.1-sol'), {
      target: { value: '2' },
    });
    fireEvent.click(screen.getByTestId('model-price-save-gpt-6.1-sol'));

    await waitFor(() =>
      expect(screen.getByTestId('model-prices-error').textContent).toContain('inputRatePerMillion'),
    );
    expect(screen.getByTestId('model-price-save-gpt-6.1-sol')).toBeTruthy();
    expect(screen.getByTestId('model-price-missing-gpt-6.1-sol')).toBeTruthy();
  });
});
