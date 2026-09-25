import type { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { CombinedCostAggregator } from '../../cost/aggregator.js';
import type { CostSummaryFilter } from '../../cost/types.js';
import { createDatabaseManager } from '../../db/connection.js';

interface CostSummaryQuery {
  projectId?: string;
  milestone?: string;
  taskFile?: string;
  phase?: string;
  harness?: string;
  model?: string;
  startDate?: string;
  endDate?: string;
}

export const costsRoutes: FastifyPluginAsync = async (app: FastifyInstance) => {
  const getAggregator = (): CombinedCostAggregator => {
    const db = app.db?.getDatabase() ?? createDatabaseManager().getDatabase();
    return new CombinedCostAggregator(db);
  };

  /**
   * GET /api/costs/summary - Full aggregated cost summary (overall totals, milestones, tasks)
   */
  app.get(
    '/api/costs/summary',
    async (request: FastifyRequest<{ Querystring: CostSummaryQuery }>, reply: FastifyReply) => {
      const aggregator = getAggregator();
      const filter: CostSummaryFilter = {
        projectId: request.query.projectId,
        milestone: request.query.milestone,
        taskFile: request.query.taskFile,
        phase: request.query.phase,
        harness: request.query.harness,
        model: request.query.model,
        startDate: request.query.startDate,
        endDate: request.query.endDate,
      };

      const summary = aggregator.getCombinedSummary(filter);
      return reply.status(200).send({
        data: summary,
      });
    },
  );

  /**
   * Alias: GET /api/analytics/costs per Architecture Document
   */
  app.get(
    '/api/analytics/costs',
    async (request: FastifyRequest<{ Querystring: CostSummaryQuery }>, reply: FastifyReply) => {
      const aggregator = getAggregator();
      const filter: CostSummaryFilter = {
        projectId: request.query.projectId,
        milestone: request.query.milestone,
        taskFile: request.query.taskFile,
        phase: request.query.phase,
        harness: request.query.harness,
        model: request.query.model,
        startDate: request.query.startDate,
        endDate: request.query.endDate,
      };

      const summary = aggregator.getCombinedSummary(filter);
      return reply.status(200).send({
        data: summary,
      });
    },
  );

  /**
   * GET /api/costs/milestones - Milestone-level cost rollups
   */
  app.get(
    '/api/costs/milestones',
    async (request: FastifyRequest<{ Querystring: CostSummaryQuery }>, reply: FastifyReply) => {
      const aggregator = getAggregator();
      const filter: CostSummaryFilter = {
        projectId: request.query.projectId,
        milestone: request.query.milestone,
        taskFile: request.query.taskFile,
        phase: request.query.phase,
        harness: request.query.harness,
        model: request.query.model,
        startDate: request.query.startDate,
        endDate: request.query.endDate,
      };

      const milestones = aggregator.aggregateMilestoneCosts(filter);
      return reply.status(200).send({
        data: milestones,
      });
    },
  );

  /**
   * GET /api/costs/tasks - Task-level cost rollups
   */
  app.get(
    '/api/costs/tasks',
    async (request: FastifyRequest<{ Querystring: CostSummaryQuery }>, reply: FastifyReply) => {
      const aggregator = getAggregator();
      const filter: CostSummaryFilter = {
        projectId: request.query.projectId,
        milestone: request.query.milestone,
        taskFile: request.query.taskFile,
        phase: request.query.phase,
        harness: request.query.harness,
        model: request.query.model,
        startDate: request.query.startDate,
        endDate: request.query.endDate,
      };

      const tasks = aggregator.aggregateTaskCosts(filter);
      return reply.status(200).send({
        data: tasks,
      });
    },
  );
};
