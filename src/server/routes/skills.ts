import type { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  SKILL_BODY_MAX_LENGTH,
  SKILL_KEY_MAX_LENGTH,
  SKILL_KEY_PATTERN,
  SkillStore,
  SkillStoreError,
} from '../../db/skills.js';

const nameSchema = z.string().trim().min(1, 'Skill name is required and cannot be empty');
const descriptionSchema = z
  .string()
  .trim()
  .min(1, 'Skill description is required and cannot be empty');
// The body is saved as it is sent: Markdown may end in a newline or begin with a blank line.
const bodySchema = z
  .string()
  .refine((value) => value.trim().length > 0, 'Skill body is required and cannot be empty')
  .refine(
    (value) => value.length <= SKILL_BODY_MAX_LENGTH,
    `Skill body is limited to ${SKILL_BODY_MAX_LENGTH} characters`,
  );

export const createSkillSchema = z
  .object({
    key: z
      .string()
      .max(SKILL_KEY_MAX_LENGTH, `Skill key is limited to ${SKILL_KEY_MAX_LENGTH} characters`)
      .regex(
        SKILL_KEY_PATTERN,
        'Skill key must be kebab-case: lowercase letters, digits and single hyphens',
      ),
    name: nameSchema,
    description: descriptionSchema,
    body: bodySchema,
  })
  .strict();

// Strict: the key and the built-in flag cannot be changed, so a request that names one is refused.
export const updateSkillSchema = z
  .object({
    name: nameSchema.optional(),
    description: descriptionSchema.optional(),
    body: bodySchema.optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.name !== undefined || value.description !== undefined || value.body !== undefined,
    'Give at least one of name, description and body',
  );

interface SkillParams {
  key: string;
  version?: string;
}

const STATUS = { invalid: 400, not_found: 404, conflict: 409 } as const;
const CODE = { 400: 'BAD_REQUEST', 404: 'NOT_FOUND', 409: 'CONFLICT' } as const;

export const skillsRoutes: FastifyPluginAsync = async (app: FastifyInstance) => {
  const getStore = (reply: FastifyReply): SkillStore | null => {
    if (!app.db) {
      reply.status(500).send({
        error: {
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Database manager is not initialized',
          statusCode: 500,
        },
      });
      return null;
    }
    return new SkillStore(app.db.getDatabase());
  };

  const refuse = (reply: FastifyReply, statusCode: 400 | 404 | 409, message: string) =>
    reply.status(statusCode).send({ error: { code: CODE[statusCode], message, statusCode } });

  const invalid = (reply: FastifyReply, error: z.ZodError) =>
    refuse(
      reply,
      400,
      error.errors.map((e) => `${e.path.join('.') || 'body'}: ${e.message}`).join('; '),
    );

  /** What the store refused, as its status; anything else is not the request's fault. */
  const refused = (reply: FastifyReply, error: unknown) => {
    if (!(error instanceof SkillStoreError)) throw error;
    return refuse(reply, STATUS[error.code], error.message);
  };

  /** GET /api/skills — every skill at its current version, without the body. */
  app.get('/api/skills', async (_request: FastifyRequest, reply: FastifyReply) => {
    const store = getStore(reply);
    if (!store) return;
    return reply.status(200).send({ data: store.listSkills() });
  });

  /** GET /api/skills/:key — the current version with its body, and the list of its versions. */
  app.get(
    '/api/skills/:key',
    async (request: FastifyRequest<{ Params: SkillParams }>, reply: FastifyReply) => {
      const store = getStore(reply);
      if (!store) return;
      const { key } = request.params;
      const skill = store.getSkill(key);
      if (!skill) return refuse(reply, 404, `No skill with key "${key}"`);
      return reply.status(200).send({ data: { ...skill, versions: store.listVersions(key) } });
    },
  );

  /** GET /api/skills/:key/versions/:version — the skill as it was at that version. */
  app.get(
    '/api/skills/:key/versions/:version',
    async (request: FastifyRequest<{ Params: SkillParams }>, reply: FastifyReply) => {
      const store = getStore(reply);
      if (!store) return;
      const { key, version } = request.params;
      const skill = /^[1-9]\d{0,8}$/.test(version ?? '')
        ? store.getSkillVersion(key, Number(version))
        : null;
      if (!skill) return refuse(reply, 404, `No version "${version}" of a skill with key "${key}"`);
      return reply.status(200).send({ data: skill });
    },
  );

  /** POST /api/skills — a new skill at version 1. It is never built-in. */
  app.post('/api/skills', async (request: FastifyRequest, reply: FastifyReply) => {
    const store = getStore(reply);
    if (!store) return;
    const parsed = createSkillSchema.safeParse(request.body);
    if (!parsed.success) return invalid(reply, parsed.error);
    try {
      return reply.status(201).send({ data: store.createSkill(parsed.data) });
    } catch (error) {
      return refused(reply, error);
    }
  });

  /** PUT /api/skills/:key — saves the skill as a new version; earlier versions stay readable. */
  app.put(
    '/api/skills/:key',
    async (request: FastifyRequest<{ Params: SkillParams }>, reply: FastifyReply) => {
      const store = getStore(reply);
      if (!store) return;
      const parsed = updateSkillSchema.safeParse(request.body);
      if (!parsed.success) return invalid(reply, parsed.error);
      try {
        return reply.status(200).send({ data: store.updateSkill(request.params.key, parsed.data) });
      } catch (error) {
        return refused(reply, error);
      }
    },
  );
};
