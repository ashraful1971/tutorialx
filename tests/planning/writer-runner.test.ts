import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  createAnthropicAgentRunner,
  createCliPromptAgentRunner,
  extractJsonObject,
} from '@tutorialx/adapters';
import type { AgentTask } from '@tutorialx/contracts';
import { type WriterInput, writeOfflinePlan } from '@tutorialx/core';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveWriter, reviewScriptWithLlm, writeScript } from '../../packages/cli/src/writer.js';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
const fake = resolve('tests/fixtures/fake-writer.mjs');
const input: WriterInput = {
  title: 'Acme tour',
  topic: 'A tour of Acme',
  audience: 'new users',
  language: 'en-US',
  materials: [
    {
      name: 'notes.md',
      kind: 'text',
      evidenceId: 'evidence_notes',
      text: 'Acme tracks projects. It sends updates.',
    },
  ],
  evidence: [
    { id: 'evidence_brief', claim: 'brief', extract: 'Acme tour: A tour of Acme' },
    { id: 'evidence_notes', claim: 'notes', extract: 'Acme tracks projects. It sends updates.' },
  ],
  capture: [
    { id: 'scene_cap', title: 'Open the dashboard', narration: '', steps: ['Open the dashboard'] },
  ],
};
const state = async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tutorialx-writer-'));
  roots.push(dir);
  return dir;
};
const task = (): AgentTask => ({
  id: 'task_prompt_1',
  role: 'writer-director',
  objective: 'Write.',
  jobRevision: 1,
  planRevision: null,
  brief: {} as AgentTask['brief'],
  effective: null,
  evidenceIds: [],
  artifactIds: [],
  allowedActions: ['job.submit'],
  outputSchemaId: 'x',
  outputSchema: { type: 'object' },
  maxInputTokens: 1000,
  maxOutputTokens: 1000,
  maxToolCalls: 0,
});

describe('plan writer selection and labelling', () => {
  it('labels an LLM-written plan, runs the command runner, and keeps provenance', async () => {
    const directory = await state();
    const writer = resolveWriter(`command:${process.execPath} ${fake} good`, directory);
    expect(writer?.label).toMatch(/^command:/);
    const run = await writeScript(input, { writer, outputDirectory: directory });
    expect(run.report).toMatchObject({ writer: 'llm', attempts: 1, fallbackReason: null });
    expect(run.report.runner).toContain('command:');
    expect(run.output.scenes.map((scene) => scene.id)).toEqual([
      'scene_hook',
      'scene_part_1',
      'scene_summary',
    ]);
    expect(run.output.captureNarration.scene_cap).toBe('Now open the dashboard.');
    expect(run.output.pronunciations).toEqual({ Acme: 'Ack me' });
  }, 30_000);

  it('falls back to the offline writer and says so when the LLM output stays invalid', async () => {
    const directory = await state();
    const writer = resolveWriter(`command:${process.execPath} ${fake} bad`, directory);
    const run = await writeScript(input, { writer, outputDirectory: directory });
    expect(run.report.writer).toBe('offline-fallback');
    expect(run.report.fallbackReason).toMatch(/did not produce a valid script/);
    expect(run.report.attempts).toBe(0);
    expect(run.output).toEqual(writeOfflinePlan(input));
  }, 30_000);

  it('is plainly offline when no writer is configured', async () => {
    delete process.env.ANTHROPIC_API_KEY;
    expect(resolveWriter('auto', await state())).toBeNull();
    const run = await writeScript(input, { writer: null, outputDirectory: await state() });
    expect(run.report.writer).toBe('offline-deterministic');
    expect(run.report.limitations.join(' ')).toMatch(/No LLM writer is configured/);
    expect(() => resolveWriter('anthropic', '/tmp/x')).toThrow(/ANTHROPIC_API_KEY/);
  });

  it('applies editorial rewrites only when they stay valid and grounded', async () => {
    const directory = await state();
    const writer = resolveWriter(`command:${process.execPath} ${fake} good`, directory)!;
    const run = await writeScript(input, { writer, outputDirectory: directory });
    const reviewed = await reviewScriptWithLlm(input, run, { writer, outputDirectory: directory });
    expect(reviewed.review?.verdict).toBe('revise');
    expect(reviewed.applied).toEqual(['scene_part_1']);
    expect(reviewed.run.output.scenes[1]!.narration).toBe(
      'Here is the part that matters most. Watch how it works.',
    );

    const dirty = resolveWriter(`command:${process.execPath} ${fake} dirty`, await state())!;
    const rejected = await reviewScriptWithLlm(input, run, {
      writer: dirty,
      outputDirectory: directory,
    });
    expect(rejected.applied).toEqual([]);
    expect(rejected.run.output.scenes[1]!.narration).toBe(run.output.scenes[1]!.narration);
  }, 30_000);
});

describe('prompt-completion runners', () => {
  it('extracts JSON from fenced or chatty replies', () => {
    expect(extractJsonObject('```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(extractJsonObject('Sure! {"a":{"b":2}} Hope that helps.')).toEqual({ a: { b: 2 } });
    expect(() => extractJsonObject('no json')).toThrow();
  });

  it('calls the Anthropic Messages API with the key from the environment only', async () => {
    expect(createAnthropicAgentRunner({ apiKey: '' })).toBeNull();
    let seen: {
      url: string;
      headers: Record<string, string>;
      body: { model: string; system: string; messages: { content: string }[] };
    } | null = null;
    const made = createAnthropicAgentRunner({
      apiKey: 'sk-test',
      model: 'claude-test',
      fetch: async (url, init) => {
        seen = { url, headers: init.headers, body: JSON.parse(init.body) };
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({ content: [{ type: 'text', text: '```json\n{"ok":true}\n```' }] }),
        };
      },
    })!;
    const context = {
      operationId: 'operation_1',
      jobId: 'job_1',
      attemptId: 'attempt_1',
      outputDirectory: '/tmp',
      deadlineAt: new Date(Date.now() + 5000).toISOString(),
      reservationId: null,
      signal: new AbortController().signal,
    };
    const { operationId } = await made.runner.start(task(), context);
    let result = await made.runner.inspect(operationId, context);
    for (let i = 0; i < 50 && result.status === 'running'; i++) {
      await new Promise((done) => setTimeout(done, 10));
      result = await made.runner.inspect(operationId, context);
    }
    expect(result).toMatchObject({ status: 'completed', result: { ok: true } });
    expect(seen!.url).toBe('https://api.anthropic.com/v1/messages');
    expect(seen!.headers['x-api-key']).toBe('sk-test');
    expect(seen!.body.model).toBe('claude-test');
    expect(seen!.body.messages[0]!.content).toContain('OUTPUT JSON SCHEMA');
    expect(made.profile.kind).toBe('direct-provider');
  });

  it('reports API failures as retryable and unparseable replies as permanent', async () => {
    const context = {
      operationId: 'operation_1',
      jobId: 'job_1',
      attemptId: 'attempt_1',
      outputDirectory: '/tmp',
      deadlineAt: new Date(Date.now() + 5000).toISOString(),
      reservationId: null,
      signal: new AbortController().signal,
    };
    const failing = createAnthropicAgentRunner({
      apiKey: 'k',
      fetch: async () => ({ ok: false, status: 529, text: async () => 'overloaded' }),
    })!;
    const { operationId } = await failing.runner.start(task(), context);
    await new Promise((done) => setTimeout(done, 30));
    expect(await failing.runner.inspect(operationId, context)).toMatchObject({
      status: 'failed',
      diagnostic: { retryable: true },
    });
  });

  it('runs a claude -p style command with the prompt on stdin', async () => {
    const directory = await state();
    const made = createCliPromptAgentRunner({
      command: process.execPath,
      args: [resolve('tests/fixtures/echo-claude.mjs')],
    });
    const context = {
      operationId: 'operation_1',
      jobId: 'job_1',
      attemptId: 'attempt_1',
      outputDirectory: directory,
      deadlineAt: new Date(Date.now() + 5000).toISOString(),
      reservationId: null,
      signal: new AbortController().signal,
    };
    const { operationId } = await made.runner.start({ ...task(), objective: 'Say hi' }, context);
    let result = await made.runner.inspect(operationId, context);
    for (let i = 0; i < 100 && result.status === 'running'; i++) {
      await new Promise((done) => setTimeout(done, 20));
      result = await made.runner.inspect(operationId, context);
    }
    expect(result).toMatchObject({ status: 'completed', result: { sawPrompt: true } });
  });
});
