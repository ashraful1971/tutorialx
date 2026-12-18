import type {
  AgentRole,
  AgentRunLimits,
  AgentRunnerProfile,
  CapabilityProbeResult,
  DeclaredModelCapabilities,
  RoleAssessment,
} from '@tutorialx/contracts';

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

export type ProcessingLocation = 'local' | 'hosted';

function hostOf(url: string): string {
  return new URL(url).hostname.toLowerCase();
}

/** Where prompts and evidence are sent. Hosted gateway/direct profiles always leave the machine. */
export function profileProcessingLocation(profile: AgentRunnerProfile): ProcessingLocation {
  if (profile.kind !== 'local-model') return 'hosted';
  const host = hostOf(profile.endpoint);
  return LOOPBACK.has(host) || profile.allowedHosts.map((h) => h.toLowerCase()).includes(host)
    ? 'local'
    : 'hosted';
}

/** Network destinations a profile may contact; a local-only run must use only loopback/allowed hosts. */
export function profileEndpoint(profile: AgentRunnerProfile): string {
  return profile.kind === 'hosted-gateway'
    ? profile.gatewayUrl
    : profile.kind === 'direct-provider'
      ? profile.endpoint
      : profile.endpoint;
}

export class LocalOnlyViolation extends Error {
  readonly code = 'LOCAL_ONLY_VIOLATION';
}

/** Throws when a local-only policy would send content to a hosted destination. */
export function assertLocalOnly(profile: AgentRunnerProfile): void {
  if (profileProcessingLocation(profile) !== 'local')
    throw new LocalOnlyViolation(
      `Profile ${profile.id} would send content to a hosted service, which local-only processing forbids.`,
    );
}

/**
 * A role is assessed against the probed (or, if unprobed, declared) capabilities and its task
 * limits. An incapable reviewer is `needs-attention`; it never silently passes.
 */
export function assessProfileForRole(
  role: AgentRole,
  capabilities: DeclaredModelCapabilities | null,
  limits: Pick<AgentRunLimits, 'maxInputTokens' | 'maxOutputTokens'>,
): RoleAssessment {
  const reasons: string[] = [];
  if (!capabilities) reasons.push('The model endpoint was not reachable or has not been probed.');
  else {
    if (!capabilities.structuredOutput)
      reasons.push('The model cannot guarantee schema-structured output.');
    if (capabilities.contextTokens < limits.maxInputTokens + limits.maxOutputTokens)
      reasons.push(
        `Context window ${capabilities.contextTokens} is below the task limits (${limits.maxInputTokens} input + ${limits.maxOutputTokens} output).`,
      );
    if (role === 'reviewer' && !capabilities.reviewerGrade)
      reasons.push('The model is not marked reviewer-grade; review needs attention.');
    if (role === 'researcher' && !capabilities.toolCalls)
      reasons.push('Researcher tasks need tool/evidence retrieval support.');
  }
  return { role, status: reasons.length ? 'needs-attention' : 'ready', reasons };
}

export function assessProfile(
  profile: AgentRunnerProfile,
  probe: CapabilityProbeResult | null,
  roles: readonly AgentRole[] = ['researcher', 'writer-director', 'reviewer', 'repair'],
): RoleAssessment[] {
  const capabilities = probe ? probe.effective : profile.declared;
  return roles.map((role) => assessProfileForRole(role, capabilities, profile.limits));
}

/** Probed values may only narrow declared claims; an endpoint cannot grant itself more. */
export function narrowCapabilities(
  declared: DeclaredModelCapabilities,
  reported: Partial<DeclaredModelCapabilities>,
): DeclaredModelCapabilities {
  return {
    contextTokens: Math.min(
      declared.contextTokens,
      reported.contextTokens ?? declared.contextTokens,
    ),
    structuredOutput: declared.structuredOutput && (reported.structuredOutput ?? true),
    toolCalls: declared.toolCalls && (reported.toolCalls ?? true),
    reviewerGrade: declared.reviewerGrade && (reported.reviewerGrade ?? true),
    vision: declared.vision && (reported.vision ?? true),
  };
}
