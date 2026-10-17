import type { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { getAgentsHomeDir, getSkillBackupsDir } from '../../db/paths.js';
import {
  SKILL_BODY_MAX_LENGTH,
  SKILL_KEY_MAX_LENGTH,
  SKILL_KEY_PATTERN,
  SkillStore,
  SkillStoreError,
} from '../../db/skills.js';
import type { SkillRecord } from '../../db/types.js';
import {
  applyAlignment,
  isAlignAgent,
  KNOWN_ALIGN_AGENTS,
  previewAlignment,
  SkillAlignError,
} from '../../skills/install.js';
import { UNSUPPORTED_ALIGN_AGENTS } from '../../skills/render.js';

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

// Strict, and both lists required: apply writes what is named and nothing else.
export const applyAlignmentSchema = z
  .object({
    agents: z.array(z.string()).min(1, 'Name at least one agent'),
    keys: z.array(z.string()).min(1, 'Name at least one skill key'),
  })
  .strict();

interface AlignmentQuery {
  agent?: string;
  key?: string;
}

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
  /** The skills a request names, or why the request is refused: nothing is read from disk yet. */
  const namedSkills = (
    store: SkillStore,
    keys: string[],
  ): { skills: SkillRecord[] } | { status: 400 | 404; message: string } => {
    const skills: SkillRecord[] = [];
    for (const key of new Set(keys)) {
      if (key.length > SKILL_KEY_MAX_LENGTH || !SKILL_KEY_PATTERN.test(key)) {
        return { status: 400, message: `"${key}" is not a skill key: it must be kebab-case` };
      }
      const skill = store.getSkill(key);
      if (!skill) return { status: 404, message: `No skill with key "${key}"` };
      skills.push(skill);
    }
    return { skills };
  };

  const homeDir = () => app.skillAlignment?.homeDir ?? getAgentsHomeDir();

  /**
   * GET /api/skill-alignment — how each agent's installed copy of each skill stands against what
   * Baymax would write. Reads only the files it would write; writes nothing. Not under
   * `/api/skills/`: `align` is a valid skill key.
   */
  app.get(
    '/api/skill-alignment',
    async (request: FastifyRequest<{ Querystring: AlignmentQuery }>, reply: FastifyReply) => {
      const store = getStore(reply);
      if (!store) return;
      const { agent, key } = request.query;
      if (agent !== undefined && !KNOWN_ALIGN_AGENTS.includes(agent)) {
        return refuse(reply, 400, `Unknown agent "${agent}"`);
      }
      let skills: SkillRecord[];
      if (key === undefined) {
        skills = store.listSkills().map((summary) => store.getSkill(summary.key)!);
      } else {
        const named = namedSkills(store, [key]);
        if ('status' in named) return refuse(reply, named.status, named.message);
        skills = named.skills;
      }
      const agents = await previewAlignment(skills, {
        homeDir: homeDir(),
        ...(agent === undefined ? {} : { agents: [agent] }),
      });
      return reply.status(200).send({ data: { agents } });
    },
  );

  /**
   * POST /api/skill-alignment/apply — writes the named skills for the named agents. Refused while
   * an agent is at work, which would read a folder that is being written.
   */
  app.post('/api/skill-alignment/apply', async (request: FastifyRequest, reply: FastifyReply) => {
    const store = getStore(reply);
    if (!store) return;
    const parsed = applyAlignmentSchema.safeParse(request.body);
    if (!parsed.success) return invalid(reply, parsed.error);
    const agents = [...new Set(parsed.data.agents)];
    for (const agent of agents) {
      if (isAlignAgent(agent)) continue;
      return refuse(
        reply,
        400,
        Object.hasOwn(UNSUPPORTED_ALIGN_AGENTS, agent)
          ? UNSUPPORTED_ALIGN_AGENTS[agent]!
          : `Unknown agent "${agent}"`,
      );
    }
    const named = namedSkills(store, parsed.data.keys);
    if ('status' in named) return refuse(reply, named.status, named.message);
    if (app.runManager?.isHarnessRunning() ?? app.drainCoordinator?.isHarnessRunning()) {
      return refuse(
        reply,
        409,
        'An agent is running: skills are not written while one is at work. Wait for the phase to end, or pause the run.',
      );
    }
    try {
      const result = await applyAlignment(named.skills, {
        homeDir: homeDir(),
        agents: agents.filter(isAlignAgent),
        backupRoot: app.skillAlignment?.backupDir ?? getSkillBackupsDir(),
      });
      return reply.status(200).send({ data: result });
    } catch (error) {
      if (!(error instanceof SkillAlignError)) throw error;
      return refuse(reply, error.code === 'unsafe' ? 409 : 400, error.message);
    }
  });
};
