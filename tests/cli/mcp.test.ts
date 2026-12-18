import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { FOUNDATION_ACTION_SCHEMAS } from '@tutorialx/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createActionService,
  createMcpServer,
  MCP_TOOL_PAGE_SIZE,
  runCommand,
} from '../../packages/cli/src/index.js';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
const key = (name: string) => createHash('sha256').update(name).digest('hex');
type Rpc = { result?: any; error?: { code: number; message: string } };

async function setup(role?: 'researcher' | 'reviewer') {
  const directory = await mkdtemp(resolve(tmpdir(), 'tutorialx-mcp-'));
  roots.push(directory);
  const operator = createActionService({
    projectDirectory: directory,
    authority: {
      actorId: 'operator_1',
      actions: ['*'],
      roles: ['researcher', 'writer-director', 'reviewer', 'repair'],
      principalRole: 'operator',
    },
  });
  const exec = (
    action: string,
    params: object,
    revision: number | null = null,
    id: string | null = null,
  ) =>
    operator.execute({
      apiVersion: 1,
      requestId: `request_${action.replace('.', '_')}`,
      action,
      params: params as never,
      expectedRevision: revision,
      idempotencyKey: id ? key(id) : null,
    });
  await exec('workspace.init', {});
  const created = await exec(
    'job.create',
    { title: 'T', topic: 'Topic', audience: 'All' },
    null,
    'c',
  );
  if (created.status !== 'ok') throw new Error(JSON.stringify(created));
  const server = createMcpServer({ projectDirectory: directory, ...(role ? { role } : {}) });
  let id = 0;
  const rpc = async (method: string, params?: object): Promise<Rpc> =>
    JSON.parse(
      (await server.handleLine(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params })))!,
    );
  const call = (name: string, args: object) => rpc('tools/call', { name, arguments: args });
  return { directory, jobId: String(created.data.jobId), server, rpc, call, exec };
}

describe('MCP stdio server', () => {
  it('negotiates, pages bounded tool discovery, and omits operator/production tools', async () => {
    const f = await setup();
    const init = await f.rpc('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 't', version: '1' },
    });
    expect(init.result.protocolVersion).toBe('2025-06-18');
    expect(init.result.capabilities.tools).toBeDefined();
    expect(
      await f.server.handleLine(
        JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      ),
    ).toBeNull();
    const names: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await f.rpc('tools/list', cursor ? { cursor } : {});
      expect(page.result.tools.length).toBeLessThanOrEqual(MCP_TOOL_PAGE_SIZE);
      for (const tool of page.result.tools) {
        names.push(tool.name);
        expect(JSON.stringify(tool).length).toBeLessThan(12 * 1024);
      }
      cursor = page.result.nextCursor;
      pages++;
    } while (cursor);
    expect(pages).toBeGreaterThanOrEqual(1);
    for (const forbidden of [
      'plan.approve',
      'job.run',
      'job.export',
      'skill.install',
      'workspace.init',
    ])
      expect(names).not.toContain(forbidden);
    expect(names).toEqual(expect.arrayContaining(['job.context', 'job.submit', 'events']));
    for (const name of names) expect(name in FOUNDATION_ACTION_SCHEMAS).toBe(true);
    expect((await f.rpc('tools/list', { cursor: '!!' })).error?.code).toBe(-32602);
    const planning = (await f.rpc('tools/list')).result.tools.find(
      (t: any) => t.name === 'job.submit',
    );
    expect(JSON.stringify(planning.inputSchema)).toContain('schema tool');
  });

  it('matches CLI responses for reads, errors and event cursors', async () => {
    const f = await setup();
    const cli = async (words: string[], input?: object) => {
      let out = '';
      const code = await runCommand(
        [...words, '--json', '--workspace', f.directory, '--request-id', 'request_parity'],
        {
          stdout: (t) => {
            out += t;
          },
          stderr: () => undefined,
          stdin: (async function* () {
            yield JSON.stringify(input ?? {});
          })(),
        },
      );
      return { code, response: JSON.parse(out) };
    };
    const viaCli = await cli(['job', 'inspect', f.jobId]);
    const viaMcp = await f.call('job.inspect', {
      params: { jobId: f.jobId },
      requestId: 'request_parity',
    });
    expect(viaMcp.result.structuredContent).toEqual(viaCli.response);
    expect(viaMcp.result._meta.exitCode).toBe(viaCli.code);
    const missing = await f.call('job.inspect', {
      params: { jobId: 'job_missing' },
      requestId: 'request_parity',
    });
    const missingCli = await cli(['job', 'inspect', 'job_missing']);
    expect(missing.result.isError).toBe(true);
    expect(missing.result.structuredContent).toEqual(missingCli.response);
    expect(missing.result.structuredContent.error.code).toBe('NOT_FOUND');
    const invalid = await f.call('job.list', { params: { limit: 1000 } });
    expect(invalid.result.structuredContent.error.code).toBe('INVALID_INPUT');

    const events = async (afterCursor: number) =>
      (
        await f.call('events', {
          params: { jobId: f.jobId, afterCursor, limit: 1 },
          requestId: 'request_ev',
        })
      ).result.structuredContent;
    const first = await events(0);
    expect(first.status).toBe('ok');
    const viaOperator = await f.exec('events', { jobId: f.jobId, afterCursor: 0, limit: 1 });
    expect(first.data).toEqual((viaOperator as any).data);
    const again = await events(first.data.nextCursor ?? first.data.items.at(-1).cursor);
    expect(again.status).toBe('ok');
  });

  it('enforces authorization and role-scoped submissions with stable error shapes', async () => {
    const f = await setup('reviewer');
    const tools = (await f.rpc('tools/list')).result.tools.map((t: any) => t.name);
    expect(tools).not.toContain('plan.revise');
    const approve = await f.call('plan.approve', {
      params: { jobId: f.jobId, planRevision: 1, decision: 'approve' },
      expectedRevision: 1,
      idempotencyKey: key('a'),
    });
    expect(approve.error?.code).toBe(-32602);
    const wrongKind = await f.call('job.submit', {
      params: { jobId: f.jobId, kind: 'plan', plan: {} },
      expectedRevision: 1,
      idempotencyKey: key('s'),
    });
    expect(wrongKind.result.structuredContent).toMatchObject({
      status: 'error',
      error: { code: 'POLICY_DENIED' },
    });
    expect((await f.call('job.list', { params: {}, extra: true })).error?.code).toBe(-32602);
    expect((await f.call('job.list', { params: [] })).error?.code).toBe(-32602);
    expect((await f.call('job.list', { params: {}, idempotencyKey: 'short' })).error?.code).toBe(
      -32602,
    );
    expect((await f.rpc('nope')).error?.code).toBe(-32601);
    expect(JSON.parse((await f.server.handleLine('{bad'))!).error.code).toBe(-32700);
  });

  it('serves newline-delimited JSON-RPC over a stream', async () => {
    const f = await setup();
    const out: string[] = [];
    const input = (async function* () {
      yield '{"jsonrpc":"2.0","id":1,"method":"ping"}\n{"jsonrpc":"2.0","id":2,';
      yield '"method":"tools/list"}\n';
    })();
    await f.server.serve(input, (t) => out.push(t));
    expect(out).toHaveLength(2);
    expect(JSON.parse(out[0]!).result).toEqual({});
    expect(JSON.parse(out[1]!).result.tools.length).toBeGreaterThan(0);
  });

  it('exposes `tutorialx mcp serve` through the command entrypoint', async () => {
    const f = await setup();
    let out = '';
    const code = await runCommand(
      ['mcp', 'serve', '--workspace', f.directory, '--role', 'researcher'],
      {
        stdout: (t) => {
          out += t;
        },
        stderr: () => undefined,
        stdin: (async function* () {
          yield '{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n';
        })(),
      },
    );
    expect(code).toBe(0);
    expect(JSON.parse(out).result.tools.map((t: any) => t.name)).toContain('source.create');
    expect(
      await runCommand(['mcp', 'serve', '--role', 'bogus'], {
        stdout: () => undefined,
        stderr: () => undefined,
        stdin: (async function* () {})(),
      }),
    ).toBe(2);
  });
});
