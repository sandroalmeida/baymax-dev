import type { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { HarnessModelStore } from '../../db/harnessModels.js';
import { RateCardStore } from '../../db/rateCards.js';

const rate = z.number().finite('must be a finite number').min(0, 'must be 0 or more');

export const rateCardInputSchema = z
  .object({
    inputRatePerMillion: rate,
    outputRatePerMillion: rate,
    cacheReadRatePerMillion: rate.optional(),
    cacheWriteRatePerMillion: rate.optional(),
    provider: z.string().trim().min(1).optional(),
    displayName: z.string().trim().min(1).optional(),
  })
  .strict();

/** Provider a price is filed under when the caller names none: from the model's catalog harness. */
const PROVIDER_BY_HARNESS: Record<string, string> = {
  claude: 'anthropic',
  'claude-code': 'anthropic',
  codex: 'openai',
};

interface ModelParams {
  model: string;
}

/** Model prices (rate cards): what each phase run on a model costs per million tokens. */
export const rateCardsRoutes: FastifyPluginAsync = async (app: FastifyInstance) => {
  const noDatabase = (reply: FastifyReply) =>
    reply.status(500).send({
      error: {
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Database manager is not initialized',
        statusCode: 500,
      },
    });

  /** GET /api/rate-cards — every model price. */
  app.get('/api/rate-cards', async (_request: FastifyRequest, reply: FastifyReply) => {
    if (!app.db) return noDatabase(reply);
    return reply
      .status(200)
      .send({ data: new RateCardStore(app.db.getDatabase()).getAllRateCards() });
  });

  /** PUT /api/rate-cards/:model — enter or change a model's prices. */
  app.put(
    '/api/rate-cards/:model',
    async (request: FastifyRequest<{ Params: ModelParams }>, reply: FastifyReply) => {
      if (!app.db) return noDatabase(reply);
      const model = request.params.model.trim();
      const parsed = rateCardInputSchema.safeParse(request.body ?? {});
      if (!model || !parsed.success) {
        return reply.status(400).send({
          error: {
            code: 'BAD_REQUEST',
            message: parsed.success
              ? 'model is required'
              : parsed.error.errors
                  .map((e) => `${e.path.join('.') || 'body'}: ${e.message}`)
                  .join('; '),
            statusCode: 400,
          },
        });
      }
      const db = app.db.getDatabase();
      const store = new RateCardStore(db);
      // Exact match only: the store's prefix fallback must not make this update another model.
      const existing = store.getAllRateCards().find((card) => card.model === model);
      const catalogEntry = new HarnessModelStore(db).list().find((entry) => entry.model === model);
      const input = parsed.data;
      const saved = store.upsertRateCard({
        model,
        provider:
          input.provider ??
          existing?.provider ??
          PROVIDER_BY_HARNESS[catalogEntry?.harness ?? ''] ??
          'custom',
        displayName:
          input.displayName ?? existing?.displayName ?? catalogEntry?.displayName ?? model,
        inputRatePerMillion: input.inputRatePerMillion,
        outputRatePerMillion: input.outputRatePerMillion,
        cacheReadRatePerMillion: input.cacheReadRatePerMillion,
        cacheWriteRatePerMillion: input.cacheWriteRatePerMillion,
        isHomelab: existing?.isHomelab ?? false,
      });
      return reply.status(200).send({ data: saved });
    },
  );
};
