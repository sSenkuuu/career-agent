import type { FastifyInstance } from 'fastify';
import { snapshot } from '../apiMetrics';
import { openBreakers } from './gemini-pool';
import { cronAuthorized } from './matching';

/** GET /v1/cron/api-metrics?window=15|60|1440: internal metrics snapshot gated by x-cron-token for ops-api. */
export async function cronApiMetricsRoutes(app: FastifyInstance) {
  app.get('/v1/cron/api-metrics', async (request, reply) => {
    if (!cronAuthorized(request, reply)) return reply;
    reply.header('Cache-Control', 'no-store');
    const w = Number((request.query as { window?: string }).window);
    const windowMin = [15, 60, 1440].includes(w) ? w : 60;
    return { ...snapshot(windowMin), open_breakers: openBreakers() };
  });
}
