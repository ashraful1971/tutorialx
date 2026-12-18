import { randomUUID } from 'node:crypto';
import {
  type ActionResponse,
  type AgentRole,
  actionExitCode,
  digestSchema,
  FOUNDATION_ACTION_SCHEMAS,
  foundationActionSchema,
  type JsonObject,
} from '@tutorialx/contracts';
import { authorizeRoleToolCall, ROLE_TOOL_SCOPES } from '@tutorialx/core';
import type { ActionAuthority } from './action-support.js';
import {
  createActionService,
  foundationActionDescriptors,
  MAX_REQUEST_BYTES,
  MAX_RESPONSE_BYTES,
} from './actions.js';

export const MCP_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'] as const;
export const MCP_TOOL_PAGE_SIZE = 20;
export const MCP_MAX_SCHEMA_BYTES = 8 * 1024;
const ALL_ROLES: readonly AgentRole[] = ['researcher', 'writer-director', 'reviewer', 'repair'];

export interface McpServerOptions {
  projectDirectory: string;
  /** Restricts the tool surface to one role's scope; omit for the union of all non-operator roles. */
  role?: AgentRole;
  jobIds?: readonly string[];
  now?: () => string;
  serverVersion?: string;
}

interface Tool {
  name: string;
  description: string;
  inputSchema: JsonObject;
}

type Rpc = { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown };
const rpcError = (id: unknown, code: number, message: string) => ({
  jsonrpc: '2.0',
  id: id ?? null,
  error: { code, message },
});

function envelopeSchema(action: string): JsonObject {
  const full = foundationActionSchema(action as keyof typeof FOUNDATION_ACTION_SCHEMAS);
  const { $id: _id, $schema: _schema, ...paramsSchema } = full as unknown as JsonObject;
  const compact = JSON.stringify(paramsSchema).length > MCP_MAX_SCHEMA_BYTES;
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      params: compact
        ? {
            type: 'object',
            description: `Parameters validated by the server. Fetch the full schema by calling the schema tool with {"params":{"name":"${action}"}}.`,
          }
        : paramsSchema,
      expectedRevision: { type: ['integer', 'null'], minimum: 1 },
      idempotencyKey: { type: ['string', 'null'], pattern: '^[a-f0-9]{64}$' },
    },
    required: ['params'],
  } as JsonObject;
}

/**
 * Optional MCP stdio adapter. Tools are generated from the same action registry as the CLI and run
 * through the same action service, so there is a single state machine and authority model.
 */
export function createMcpServer(options: McpServerOptions) {
  const roles = options.role ? [options.role] : ALL_ROLES;
  const allowed = new Set(roles.flatMap((role) => ROLE_TOOL_SCOPES[role].actions));
  const authority: ActionAuthority = {
    actorId: `mcp_${options.role ?? 'agent'}`,
    actions: [...allowed],
    roles,
    principalRole: 'creative',
    ...(options.jobIds ? { jobIds: options.jobIds } : {}),
  };
  const service = createActionService({
    projectDirectory: options.projectDirectory,
    authority,
    ...(options.now ? { now: options.now } : {}),
  });
  const tools: Tool[] = foundationActionDescriptors()
    .filter((descriptor) => allowed.has(descriptor.name))
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((descriptor) => ({
      name: descriptor.name,
      description: descriptor.description,
      inputSchema: envelopeSchema(descriptor.name),
    }));

  async function callTool(params: Record<string, unknown>) {
    const name = String(params.name ?? '');
    const tool = tools.find((candidate) => candidate.name === name);
    if (!tool) return { error: rpcError(null, -32602, 'Unknown tool.').error };
    const args = (params.arguments ?? {}) as Record<string, unknown>;
    const extra = Object.keys(args).filter(
      (key) => !['params', 'expectedRevision', 'idempotencyKey', 'requestId'].includes(key),
    );
    const key = args.idempotencyKey ?? null;
    if (
      extra.length ||
      typeof args.params !== 'object' ||
      args.params === null ||
      Array.isArray(args.params) ||
      (key !== null && !digestSchema.safeParse(key).success) ||
      !(
        args.expectedRevision === undefined ||
        args.expectedRevision === null ||
        Number.isSafeInteger(args.expectedRevision)
      )
    )
      return {
        error: rpcError(
          null,
          -32602,
          'Arguments must be { params, expectedRevision?, idempotencyKey? }.',
        ).error,
      };
    const requestId =
      typeof args.requestId === 'string'
        ? args.requestId
        : `request_${randomUUID().replaceAll('-', '')}`;
    const scoped = options.role
      ? authorizeRoleToolCall(options.role, name, args.params as Record<string, unknown>)
      : { allowed: true as const };
    let response: ActionResponse;
    if (!scoped.allowed)
      response = {
        apiVersion: 1,
        requestId,
        status: 'error',
        error: { code: 'POLICY_DENIED', message: scoped.reason, retryable: false, details: {} },
        nextActions: [],
      };
    else
      response = await service.execute({
        apiVersion: 1,
        requestId,
        action: name,
        params: args.params as JsonObject,
        expectedRevision: (args.expectedRevision ?? null) as number | null,
        idempotencyKey: (key ?? null) as string | null,
      });
    const text = JSON.stringify(response);
    if (Buffer.byteLength(text) > MAX_RESPONSE_BYTES)
      response = {
        apiVersion: 1,
        requestId,
        status: 'error',
        error: {
          code: 'INTERNAL_ERROR',
          message: 'Result exceeded the bounded MCP response size; use ranged reads.',
          retryable: false,
          details: {},
        },
        nextActions: [],
      };
    return {
      result: {
        content: [{ type: 'text', text: JSON.stringify(response) }],
        structuredContent: response,
        isError: response.status === 'error',
        _meta: { exitCode: actionExitCode(response) },
      },
    };
  }

  /** Handles one JSON-RPC message; returns null for notifications. */
  async function handle(message: unknown): Promise<object | null> {
    if (typeof message !== 'object' || message === null || Array.isArray(message))
      return rpcError(null, -32600, 'Invalid request.');
    const { id, method, params } = message as Rpc;
    if (typeof method !== 'string') return rpcError(id, -32600, 'Invalid request.');
    const notification = id === undefined;
    const p = (typeof params === 'object' && params !== null ? params : {}) as Record<
      string,
      unknown
    >;
    if (method === 'initialize') {
      const requested = String(p.protocolVersion ?? '');
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: (MCP_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
            ? requested
            : MCP_PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'tutorialx', version: options.serverVersion ?? '0.1.0' },
          instructions:
            'Call tools with {params, expectedRevision?, idempotencyKey?}. Start with job.context; use schema for large input schemas. Production, approval and export are not available here.',
        },
      };
    }
    if (notification) return null;
    if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
    if (method === 'tools/list') {
      let offset = 0;
      if (typeof p.cursor === 'string') {
        const decoded = Number(Buffer.from(p.cursor, 'base64url').toString('utf8'));
        if (
          !Number.isSafeInteger(decoded) ||
          decoded < 0 ||
          decoded > tools.length ||
          Buffer.from(String(decoded)).toString('base64url') !== p.cursor
        )
          return rpcError(id, -32602, 'Invalid cursor.');
        offset = decoded;
      }
      const end = Math.min(tools.length, offset + MCP_TOOL_PAGE_SIZE);
      return {
        jsonrpc: '2.0',
        id,
        result: {
          tools: tools.slice(offset, end),
          ...(end < tools.length
            ? { nextCursor: Buffer.from(String(end)).toString('base64url') }
            : {}),
        },
      };
    }
    if (method === 'tools/call') {
      const outcome = await callTool(p);
      return 'error' in outcome
        ? { jsonrpc: '2.0', id, error: outcome.error }
        : { jsonrpc: '2.0', id, result: outcome.result };
    }
    return rpcError(id, -32601, 'Method not found.');
  }

  async function handleLine(line: string): Promise<string | null> {
    if (Buffer.byteLength(line) > MAX_REQUEST_BYTES)
      return JSON.stringify(rpcError(null, -32600, 'Message exceeds the maximum size.'));
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return JSON.stringify(rpcError(null, -32700, 'Parse error.'));
    }
    try {
      const reply = await handle(parsed);
      return reply === null ? null : JSON.stringify(reply);
    } catch {
      return JSON.stringify(rpcError((parsed as Rpc)?.id, -32603, 'Internal error.'));
    }
  }

  /** Newline-delimited JSON-RPC over the provided streams; resolves when input ends. */
  async function serve(
    input: AsyncIterable<Uint8Array | string>,
    write: (text: string) => void,
  ): Promise<void> {
    let buffer = '';
    for await (const chunk of input) {
      buffer += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
      if (buffer.length > MAX_REQUEST_BYTES * 2) {
        write(`${JSON.stringify(rpcError(null, -32600, 'Message exceeds the maximum size.'))}\n`);
        buffer = '';
        continue;
      }
      let newline = buffer.indexOf('\n');
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line) {
          const reply = await handleLine(line);
          if (reply !== null) write(`${reply}\n`);
        }
        newline = buffer.indexOf('\n');
      }
    }
  }
  return { tools, authority, handle, handleLine, serve };
}
