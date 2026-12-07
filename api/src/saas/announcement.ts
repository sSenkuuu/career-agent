import type { FastifyInstance } from 'fastify';
import { pool } from '../db';

/** Public active banner route: GET /v1/announcement (cached 30 s). Admin writes live in career-agent-ops. */
export async function announcementRoutes(app: FastifyInstance) {
  app.get('/v1/announcement', async (_request, reply) => {
    const { rows } = await pool.query(
      `SELECT rev::text AS id, text, link_href, link_label, severity FROM announcements
       WHERE id = 1 AND active AND (starts_at IS NULL OR starts_at <= now()) AND (ends_at IS NULL OR ends_at > now())`
    );
    reply.header('Cache-Control', 'public, max-age=30').type('application/json');
    const r = rows[0];
    return reply.send(
      JSON.stringify(
        r ? { id: r.id, text: r.text, severity: r.severity, link: r.link_href ? { href: r.link_href, label: r.link_label || 'Learn more' } : null } : null
      )
    );
  });
}
