# Headless agents, model profiles, and the MCP interface

TutorialX has two ways to supply creative reasoning (research, plan writing, review, repair). Both go through the same action API and the same durable job database.

| Mode | Who reasons | Install |
| --- | --- | --- |
| Interactive | The user's own agent (Codex, Claude Code, ...) in an open chat, using the bundled skill and CLI | `tutorialx skill install` (see [skill installation](skill-installation.md)); no runner and no gateway credential |
| Headless | A configured `AgentRunner` executes one bounded role task at a time with no open chat | Configure a runner provider and a model profile; the worker (not the chat) asks for role tasks |
| Optional MCP | Any MCP-capable agent host connects over stdio | `tutorialx mcp serve --workspace DIR [--role ROLE]` |

The engine always owns production state, approvals, budgets, and deliveries. Reasoning output is a **candidate submission** (`job.submit`, `plan.revise`); it cannot approve a plan, run, export, or install a skill.

## Status and honesty notes

- The design names *eve* as the optional reference runner. Its package/API is not available to this repository, so **no eve adapter is implemented and nothing claims eve compatibility**. What is implemented are two generic adapters behind the `AgentRunner` port: a **command runner** and an **HTTP runner**. An eve wrapper can be added later as a third adapter without touching core. There is no pinned third-party runner version to document; pin whichever command/service you configure in your own workspace configuration.
- The generic adapters live in `packages/adapters/src/agents/` rather than a separate `runner-eve` package, to avoid a new workspace package until a real third-party runner dependency exists.
- Live hosted/direct-provider calls are not exercised; tests are deterministic and offline.

## Writer runners used by `video create`

`tutorialx video create` uses the same `AgentRunner` port for its plan writer and optional script reviewer
(see [full video](full-video.md)). Besides the generic command and HTTP runners, the adapters package
provides two prompt-completion runners: `createAnthropicAgentRunner` (Anthropic Messages API, key from
`ANTHROPIC_API_KEY`, profile kind `direct-provider`, hosted) and `createCliPromptAgentRunner` (a `claude -p`
style command with the prompt on stdin). Their operations live in process memory (a writer call is short and
simply asked again if lost) and they are exercised in tests with fake transports only.

## Model profiles (`AgentRunnerProfile`)

Three explicit profile kinds, each with limits (`maxInputTokens`, `maxOutputTokens`, `maxToolCalls`, `maxSchemaCorrections` 0-5, `deadlineMs`) and declared capabilities (context window, structured output, tool calls, reviewer-grade, vision):

- `hosted-gateway`: HTTPS gateway URL plus a credential *reference* (never the secret).
- `direct-provider`: explicit provider id and HTTPS endpoint plus credential reference.
- `local-model`: OpenAI-compatible endpoint. It counts as local only if its host is loopback or explicitly listed in `allowedHosts`.

No gateway credential is needed for external-agent operation or a local-only profile. `assertLocalOnly(profile)` and the runners' `localOnly` option reject hosted destinations before any request is made.

`probeAgentProfile` queries `<endpoint>/models`. Probe results can only **narrow** declared capabilities (for example a smaller context window); an endpoint cannot grant itself more. `assessProfile(profile, probe)` returns per-role `ready` or `needs-attention` with reasons (too-small context, no structured output, reviewer not marked reviewer-grade, unreachable). An incapable reviewer is never silently accepted.

## Role context, limits, and scopes

`runRoleTask` (core) runs one role with:

- **Fresh context** per attempt: a new task id built from current job state; only bounded schema-issue text from the previous attempt is carried, never a transcript.
- **Schema-correction limit**: at most `maxSchemaCorrections` retries, then `schema-exhausted`.
- **Deadline and cancellation**: an overall deadline cancels the runner operation.
- **Stale rejection**: a result for a job revision that is no longer current is `stale`; no outcome ever authorizes production.
- **Tool scopes** (`ROLE_TOOL_SCOPES`): researcher (read, `source.create`, submit `research`), writer-director (read, plan show/diff/revise, submit `plan`), reviewer (read, plan show/diff, submit `review`), repair (read, plan show/diff, submit `feedback`). No role may call `plan.approve`, `job.run/pause/resume/cancel/retry/check/export`, or `skill.*`.

## Generic runner adapters

**Command runner** (`createCommandAgentRunner`): runs `command args...` with the task JSON on stdin and expects exactly one JSON object on stdout (max 1 MiB). It starts no shell, passes only `PATH` plus explicitly listed environment variables, enforces the task deadline with a kill, and records a durable correlation file per task (`operationId` is derived from the task id). Starting the same task again after a restart returns the same operation and never starts a second process; reusing a task id with different input is an error. If the process was lost across a restart the outcome is reported as an uncertain failure rather than rerun silently. It does not bypass any vendor authentication, and an interactive subscription agent is not claimed to run in the cloud.

**HTTP runner** (`createHttpAgentRunner`): `POST {base}/tasks` with `{operationId, task}` and an `Idempotency-Key` equal to the operation id; `GET {base}/tasks/{operationId}` returns an `AgentTaskResult`; `DELETE {base}/tasks/{operationId}` cancels. Results are validated against the contract and rejected if the operation id does not match.

Both reject tasks whose allowed actions leave the role scope or whose limits exceed the profile. Neither owns an engine production stage.

## MCP stdio server

`tutorialx mcp serve` speaks newline-delimited JSON-RPC (`initialize`, `ping`, `tools/list`, `tools/call`). It is generated from the shared action registry and routes every call through `createActionService`, so CLI and MCP responses are identical (same `requestId`, same error codes and exit-code mapping in `_meta.exitCode`).

- Tool arguments are `{ params, expectedRevision?, idempotencyKey?, requestId? }`.
- Discovery is bounded: at most 20 tools per page with opaque cursors; an action input schema larger than 8 KiB is replaced by a pointer to the `schema` tool.
- Authority is non-operator (`creative`). Approval, production, export, skill management, workspace init, and job creation are not exposed. `--role` narrows the surface to one role's scope and also restricts `job.submit` kinds.
- Results are bounded; large payloads use the existing ranged reads (`artifact.read`, `job.inspect` ranges). Event cursors are the same explicit monotonic integers as `tutorialx` `events`.

## Verification map

`tests/agents/runner.test.ts` (profiles, probes, local-only, role limits, command/HTTP runners, restart correlation), `tests/agents/headless.test.ts` (role sequence through a configured runner with no chat; doctor blocks a tutorial without capture), `tests/cli/mcp.test.ts` (transport conformance, CLI parity, authorization, error shapes, cursors).

Not yet verified: a headless topic-only explainer reaching a *checked delivery package* depends on the persistent worker and production stages that are tracked separately.
