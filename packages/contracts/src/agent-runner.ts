import { z } from 'zod';
import { idSchema, positiveIntegerSchema, timestampSchema } from './common.js';
import { diagnosticSchema } from './execution.js';

export const agentRoleSchema = z.enum(['researcher', 'writer-director', 'reviewer', 'repair']);

/** Limits that bound one role task regardless of model/vendor. */
export const agentRunLimitsSchema = z.strictObject({
  maxInputTokens: positiveIntegerSchema.max(4_000_000),
  maxOutputTokens: positiveIntegerSchema.max(1_000_000),
  maxToolCalls: z.number().int().min(0).max(1000),
  maxSchemaCorrections: z.number().int().min(0).max(5),
  deadlineMs: positiveIntegerSchema.max(24 * 60 * 60 * 1000),
});

export const declaredModelCapabilitiesSchema = z.strictObject({
  contextTokens: positiveIntegerSchema,
  structuredOutput: z.boolean(),
  toolCalls: z.boolean(),
  /** The model is trusted to review media evidence rather than only draft text. */
  reviewerGrade: z.boolean(),
  vision: z.boolean(),
});

const profileBase = {
  id: idSchema,
  modelId: z.string().min(1).max(200),
  limits: agentRunLimitsSchema,
  declared: declaredModelCapabilitiesSchema,
};

/**
 * Explicit model configuration profiles. Credentials are references resolved by the composition
 * root; no secret value is portable configuration.
 */
export const agentRunnerProfileSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    ...profileBase,
    kind: z.literal('hosted-gateway'),
    gatewayUrl: z.url({ protocol: /^https$/ }),
    credentialRef: idSchema,
  }),
  z.strictObject({
    ...profileBase,
    kind: z.literal('direct-provider'),
    provider: idSchema,
    endpoint: z.url({ protocol: /^https$/ }),
    credentialRef: idSchema,
  }),
  z.strictObject({
    ...profileBase,
    kind: z.literal('local-model'),
    /** OpenAI-compatible base URL; must be loopback unless listed in allowedHosts. */
    endpoint: z.url({ protocol: /^https?$/ }),
    allowedHosts: z.array(z.string().min(1).max(255)).max(20).default([]),
  }),
]);

export const capabilityProbeResultSchema = z.strictObject({
  profileId: idSchema,
  probedAt: timestampSchema,
  reachable: z.boolean(),
  /** Declared capabilities narrowed by what the endpoint reported. Null if unreachable. */
  effective: declaredModelCapabilitiesSchema.nullable(),
  diagnostics: z.array(diagnosticSchema).max(50),
});

export const roleAssessmentSchema = z.strictObject({
  role: agentRoleSchema,
  status: z.enum(['ready', 'needs-attention']),
  reasons: z.array(z.string().min(1).max(1000)).max(20),
});

export type AgentRole = z.infer<typeof agentRoleSchema>;
export type AgentRunLimits = z.infer<typeof agentRunLimitsSchema>;
export type DeclaredModelCapabilities = z.infer<typeof declaredModelCapabilitiesSchema>;
export type AgentRunnerProfile = z.infer<typeof agentRunnerProfileSchema>;
export type CapabilityProbeResult = z.infer<typeof capabilityProbeResultSchema>;
export type RoleAssessment = z.infer<typeof roleAssessmentSchema>;
