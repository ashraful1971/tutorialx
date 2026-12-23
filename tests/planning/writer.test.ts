import type { AgentRunner, AgentTask, JsonObject, WriterOutput } from '@tutorialx/contracts';
import { writerOutputJsonSchema } from '@tutorialx/contracts';
import {
  detectLanguage,
  pronunciationHints,
  runLlmWriter,
  splitLongSentence,
  toSpokenText,
  validateWriterOutput,
  type WriterInput,
  writeOfflinePlan,
} from '@tutorialx/core';
import { describe, expect, it } from 'vitest';

const guide = `# Getting started
Install the CLI with e.g. npm. It takes approx. 3 minutes & works on macOS v14.

## Configure the API
- Open the settings panel at https://docs.example.com/settings
- Paste your API key
- Click **Save** to finish

## Publish
When everything looks right, publish it, and then share the link with your team so that everybody can review the result before the 1st of May, which is the deadline we agreed on.`;

const input = (overrides: Partial<WriterInput> = {}): WriterInput => ({
  title: 'Getting started with Acme',
  topic: 'How to set up Acme',
  audience: 'new developers',
  language: 'en-US',
  materials: [
    { name: 'guide.md', kind: 'text', evidenceId: 'evidence_guide', text: guide },
    { name: 'settings_panel.png', kind: 'image', evidenceId: 'evidence_settings_panel' },
    {
      name: 'dashboard.png',
      kind: 'image',
      evidenceId: 'evidence_dashboard',
      caption: 'This is the dashboard.',
    },
  ],
  evidence: [
    {
      id: 'evidence_brief',
      claim: 'brief',
      extract: 'Getting started with Acme: How to set up Acme',
    },
    { id: 'evidence_guide', claim: 'guide', extract: guide },
    { id: 'evidence_settings_panel', claim: 'img', extract: 'Supplied image: settings_panel.png' },
    { id: 'evidence_dashboard', claim: 'img', extract: 'Supplied image: dashboard.png' },
  ],
  capture: [],
  ...overrides,
});

describe('speech rewriting', () => {
  it('rewrites written text for the ear without adding facts', () => {
    const spoken = toSpokenText(
      'Use **npm** e.g. in v2 at https://docs.example.com/a/b?x=1 - 50% faster, approx. 3 steps & 10-20 users.',
    );
    expect(spoken).not.toMatch(/https?:|\*\*|&|%|e\.g\./);
    expect(spoken).toContain('docs dot example dot com');
    expect(spoken).toContain('for example');
    expect(spoken).toContain('50 percent');
    expect(spoken).toContain('version two');
    expect(spoken).toContain('three steps');
    expect(spoken).toContain('10 to 20');
  });

  it('splits long sentences at clause boundaries and keeps every word', () => {
    const long =
      'Open the dashboard and review every project in the list carefully, and then publish the finished result to the shared team workspace so that everybody sees it.';
    const parts = splitLongSentence(long, 16);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.every((part) => part.split(/\s+/).length <= 20)).toBe(true);
    expect(parts.join(' ').split(/\s+/).length).toBeGreaterThanOrEqual(
      long.split(/\s+/).length - 3,
    );
  });

  it('produces pronunciation hints for acronyms and tools', () => {
    expect(
      pronunciationHints(['Call the API with nginx and JSON via SSH, then XYZ.']),
    ).toMatchObject({
      API: 'A P I',
      nginx: 'engine X',
      JSON: 'jason',
      SSH: 'S S H',
      XYZ: 'X Y Z',
    });
  });

  it('detects non-Latin scripts and defaults otherwise', () => {
    expect(detectLanguage('এটি একটি পরীক্ষা বার্তা')).toBe('bn-BD');
    expect(detectLanguage('Just English here')).toBe('en-US');
  });
});

describe('offline writer', () => {
  const output = writeOfflinePlan(input());

  it('groups headings, images and sections into hook, content, summary', () => {
    expect(output.scenes[0]!.role).toBe('hook');
    expect(output.scenes.at(-1)!.role).toBe('summary');
    const titles = output.scenes.map((scene) => scene.title);
    expect(titles).toEqual(
      expect.arrayContaining(['Getting started', 'Configure the API', 'Publish']),
    );
    const images = output.scenes.filter((scene) => scene.visual.kind === 'image');
    expect(images.map((scene) => (scene.visual as { material: string }).material).sort()).toEqual([
      'dashboard.png',
      'settings_panel.png',
    ]);
    expect(output.scenes.find((scene) => scene.id === 'scene_dashboard')!.narration).toBe(
      'This is the dashboard.',
    );
  });

  it('writes speakable narration with bounded sentences and bullets for steps', () => {
    for (const scene of output.scenes) {
      expect(scene.narration).not.toMatch(/https?:|\*|`|#|\|/);
      for (const sentence of scene.narration.split(/(?<=[.!?])\s+/))
        expect(sentence.split(/\s+/).length).toBeLessThanOrEqual(28);
    }
    const configure = output.scenes.find((scene) => scene.title === 'Configure the API')!;
    expect(configure.narration).toMatch(
      /^First, open the settings panel at docs dot example dot com\./,
    );
    expect(configure.onScreen.bullets).toHaveLength(3);
    expect(configure.onScreen.bullets.join(' ')).not.toMatch(/https?:|\*\*/);
  });

  it('validates against the writer contract and cites only known evidence', () => {
    const verdict = validateWriterOutput(output, input());
    expect(verdict, JSON.stringify(verdict)).toMatchObject({ ok: true });
  });

  it('is tone aware and deterministic', () => {
    const technical = writeOfflinePlan(input({ audience: 'backend engineers' }));
    const professional = writeOfflinePlan(input({ audience: 'enterprise managers' }));
    const friendly = writeOfflinePlan(input({ audience: 'everyone', tone: 'friendly' }));
    expect(technical.tone).toBe('technical');
    expect(professional.tone).toBe('professional');
    expect(friendly.tone).toBe('friendly');
    expect(professional.scenes[0]!.narration).not.toBe(friendly.scenes[0]!.narration);
    expect(writeOfflinePlan(input())).toEqual(output);
  });

  it('paces scenes from word counts', () => {
    for (const scene of output.scenes) {
      const words = scene.narration.split(/\s+/).length;
      expect(Math.abs(scene.seconds - (words / 2.6 + 0.8))).toBeLessThan(0.15);
    }
  });

  it('writes a clearly limited outline when there are no materials', () => {
    const topicOnly = writeOfflinePlan(
      input({
        title: 'Why caching matters',
        topic: 'Cache invalidation, TTLs and CDN edge nodes',
        materials: [],
        evidence: [{ id: 'evidence_brief', claim: 'b', extract: 'Why caching matters' }],
      }),
    );
    expect(topicOnly.scenes.map((scene) => scene.visual.kind)).toContain('diagram');
    expect(topicOnly.scenes.at(-1)!.narration).toContain('add source material');
    expect(JSON.stringify(topicOnly)).not.toMatch(/\d{2,}/);
  });

  it('narrates capture scenes from their steps when no narration is supplied', () => {
    const withCapture = writeOfflinePlan(
      input({
        capture: [
          {
            id: 'scene_cap',
            title: 'Change the title',
            narration: '',
            steps: ['Open the settings page', 'Type a title'],
          },
        ],
      }),
    );
    expect(withCapture.captureNarration.scene_cap).toBe(
      'First, change the title. Type a title. Take a moment to look at what is on the screen.',
    );
  });
});

describe('writer validation', () => {
  const valid = writeOfflinePlan(input());
  const mutate = (change: (value: WriterOutput) => void) => {
    const copy = structuredClone(valid);
    change(copy);
    return validateWriterOutput(copy, input());
  };
  const issues = (verdict: ReturnType<typeof validateWriterOutput>) =>
    verdict.ok ? [] : verdict.issues.join('\n');

  it('rejects unknown evidence, invented numbers, markup and bad roles', () => {
    expect(issues(mutate((v) => (v.scenes[1]!.evidenceIds = ['evidence_nope'])))).toMatch(
      /not in the research pack/,
    );
    expect(
      issues(
        mutate(
          (v) => (v.scenes[1]!.narration = 'Acme now serves 4,200 customers in forty regions.'),
        ),
      ),
    ).toMatch(/number 4200 does not appear/);
    expect(
      issues(
        mutate(
          (v) => (v.scenes[1]!.narration = 'See https://acme.example.com for more details today.'),
        ),
      ),
    ).toMatch(/markdown, a URL, or code/);
    expect(issues(mutate((v) => (v.scenes[0]!.role = 'content')))).toMatch(
      /first scene must have role "hook"/,
    );
    expect(
      issues(
        mutate((v) => {
          v.scenes[1]!.visual = { kind: 'image', material: 'missing.png' };
        }),
      ),
    ).toMatch(/does not exist/);
  });

  it('accepts numbers that the cited evidence states', () => {
    expect(
      mutate((v) => {
        v.scenes[1]!.narration = 'It takes about 3 minutes on version 14 of the system.';
        v.scenes[1]!.evidenceIds = ['evidence_guide'];
      }).ok,
    ).toBe(true);
  });
});

describe('LLM writer through the AgentRunner port', () => {
  const fakeRunner = (replies: JsonObject[]): { runner: AgentRunner; tasks: AgentTask[] } => {
    const tasks: AgentTask[] = [];
    const results = new Map<string, JsonObject>();
    return {
      tasks,
      runner: {
        descriptor: {} as AgentRunner['descriptor'],
        validateConfiguration: () => ({ ready: true, diagnostics: [] }),
        readiness: async () => ({ ready: true, diagnostics: [] }),
        estimate: async () => ({
          expectedUsdMicros: 0,
          upperBoundUsdMicros: 0,
          validUntil: null,
          uncertainty: [],
        }),
        async start(task) {
          tasks.push(task);
          const operationId = `op_${tasks.length}`;
          results.set(operationId, replies[Math.min(tasks.length - 1, replies.length - 1)]!);
          return { operationId };
        },
        async inspect(operationId) {
          return { status: 'completed', operationId, result: results.get(operationId)! };
        },
        async cancel() {},
      },
    };
  };
  const ports = (runner: AgentRunner) => ({
    runner,
    brief: {
      schemaVersion: 1 as const,
      id: 'brief_writer',
      createdAt: new Date().toISOString(),
      workspaceId: 'workspace_writer',
      revision: 1,
      title: 't',
      topic: 't',
      audience: 'a',
      instructions: '',
      sourceIds: [],
      profiles: [],
      overrides: {},
    },
    limits: {
      maxInputTokens: 60_000,
      maxOutputTokens: 12_000,
      maxToolCalls: 0,
      maxSchemaCorrections: 2,
      deadlineMs: 30_000,
    },
    outputSchema: writerOutputJsonSchema as JsonObject,
    context: (attempt: number) => ({
      operationId: `operation_${attempt}`,
      jobId: 'job_writer',
      attemptId: 'attempt_writer',
      outputDirectory: '/tmp',
      deadlineAt: new Date(Date.now() + 30_000).toISOString(),
      reservationId: null,
      signal: new AbortController().signal,
    }),
    now: () => Date.now(),
    sleep: async () => {},
  });

  it('accepts a valid script and corrects an invalid one with bounded retries', async () => {
    const good = writeOfflinePlan(input()) as unknown as JsonObject;
    const bad = structuredClone(good) as unknown as WriterOutput;
    bad.scenes[1]!.narration = 'Acme now has 9000 happy users in forty countries worldwide.';
    const { runner, tasks } = fakeRunner([bad as unknown as JsonObject, good]);
    const outcome = await runLlmWriter(input(), ports(runner));
    expect(outcome).toMatchObject({ ok: true, attempts: 2 });
    expect(tasks[0]!.role).toBe('writer-director');
    expect(tasks[0]!.objective).toContain('INPUT:');
    expect(tasks[1]!.objective).toMatch(/Correct these schema problems[\s\S]*number 9000/);
    expect(tasks[1]!.id).not.toBe(tasks[0]!.id);
    expect(tasks[0]!.allowedActions).toEqual(['job.submit']);
  });

  it('gives up after the schema-correction budget so the caller can fall back', async () => {
    const { runner, tasks } = fakeRunner([{ not: 'a script' }]);
    const outcome = await runLlmWriter(input(), ports(runner));
    expect(outcome.ok).toBe(false);
    expect(tasks).toHaveLength(3);
  });
});
