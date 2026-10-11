import { z } from 'zod';

const httpUrl = z
  .string()
  .trim()
  .url()
  .refine((value) => /^https?:\/\//i.test(value), 'Must be an http(s) URL');

/**
 * The only pipeline stage parameters that may reach a harness. Anything that chooses the
 * executable, its arguments, its environment or its permissions (binaryPath, extraArgs, env,
 * dangerouslySkipPermissions, apiKey, verifyCommand) is rejected, because presets are editable
 * over HTTP. A stage's sandbox is not a parameter: it is its own field (`sandbox`), which accepts
 * only a mode from its harness's fixed list (`src/types/sandbox.ts`) and never arguments.
 */
export const stageParametersSchema = z
  .object({
    connection: z
      .string()
      .regex(/^[a-z0-9][a-z0-9._-]{0,63}$/)
      .optional(),
    endpoint: httpUrl.optional(),
    endpointUrl: httpUrl.optional(),
    baseUrl: httpUrl.optional(),
    server: z.string().trim().min(1).optional(),
    timeoutMs: z.number().int().positive().optional(),
  })
  .strict();

export type StageParameters = z.infer<typeof stageParametersSchema>;

/** Phase time limit when neither the caller nor `parameters.timeoutMs` sets one. */
export const DEFAULT_PHASE_TIMEOUT_MS = 60 * 60 * 1000;

/** Halt message for a phase the supervisor stopped at its time limit, whatever the CLI exited with. */
export function phaseTimeoutMessage(phase: string, timeoutMs: number | undefined): string {
  if (!timeoutMs) return `Phase ${phase} timed out and was stopped`;
  const limit = timeoutMs >= 1000 ? `${Math.round(timeoutMs / 1000)}s` : `${timeoutMs}ms`;
  return `Phase ${phase} timed out after its ${limit} time limit and was stopped`;
}

export const STAGE_OVERRIDE_PHASES = ['refine', 'implement', 'review', 'rework'] as const;

export const stageOverridesSchema = z
  .object(
    Object.fromEntries(
      STAGE_OVERRIDE_PHASES.map((phase) => [phase, stageParametersSchema.optional()]),
    ) as Record<
      (typeof STAGE_OVERRIDE_PHASES)[number],
      z.ZodOptional<typeof stageParametersSchema>
    >,
  )
  .strict();

export class InvalidStageParametersError extends Error {}

/** Validates stored parameters at dispatch, so a preset saved before this check cannot launch. */
export function parseStageParameters(value: unknown): StageParameters {
  if (value === undefined || value === null) return {};
  const result = stageParametersSchema.safeParse(value);
  if (!result.success) {
    const detail = result.error.issues
      .map((issue) =>
        issue.code === 'unrecognized_keys'
          ? `unsupported key(s) ${issue.keys.join(', ')}`
          : `${issue.path.join('.') || 'parameters'}: ${issue.message}`,
      )
      .join('; ');
    throw new InvalidStageParametersError(`Invalid pipeline stage parameters: ${detail}`);
  }
  return result.data;
}
