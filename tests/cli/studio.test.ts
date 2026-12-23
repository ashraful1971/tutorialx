import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ModelClient } from '@tutorialx/adapters';
import { publishingKitSchema } from '@tutorialx/contracts';
import { chromium } from 'playwright';
import { afterEach, describe, expect, it } from 'vitest';
import {
  applyEdits,
  approveVideo,
  Crew,
  contrast,
  makeVideo,
  parseCsv,
  parseDesign,
  readQueue,
  readStudioState,
  reviseVideo,
  runAutopilot,
} from '../../packages/cli/src/index.js';
import { fakeCrew } from '../fixtures/studio-model.js';

const roots: string[] = [];
const temp = async () => {
  const root = await mkdtemp(join(tmpdir(), 'tutorialx-studio-'));
  roots.push(root);
  return root;
};
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

/** A client that gives the listed replies in order. */
const scripted = (replies: string[]) => {
  const seen: string[] = [];
  const model: ModelClient = {
    label: 'scripted',
    async complete({ user }) {
      seen.push(user);
      return {
        text: replies[Math.min(seen.length, replies.length) - 1]!,
        usage: { model: 'x', inputTokens: 5, cachedTokens: 0, outputTokens: 5, costUsd: 1 },
      };
    },
  };
  return { model, seen };
};
const kit = { titles: ['One', 'Two'], description: 'Text', hashtags: ['#one'] };

describe('crew', () => {
  it('replays identical work from disk without calling the model', async () => {
    const root = await temp();
    const { model, seen } = scripted([JSON.stringify(kit)]);
    const task = {
      role: 'publicist' as const,
      about: 'kit',
      schema: publishingKitSchema,
      user: 'x',
    };
    await new Crew(model, root).assign(task);
    expect(await new Crew(model, root).assign(task)).toEqual(kit);
    expect(seen).toHaveLength(1);
    await new Crew(model, root).assign({ ...task, user: 'y' });
    expect(seen).toHaveLength(2);
  });

  it('sends back only the faults, then gives up after the allowed corrections', async () => {
    const { model, seen } = scripted(['{"titles":["Only one"]}', JSON.stringify(kit)]);
    const crew = new Crew(model, await temp());
    await crew.assign({ role: 'publicist', about: 'kit', schema: publishingKitSchema, user: 'x' });
    expect(seen[1]).toContain('It was rejected for these faults');
    expect(seen[1]).toContain('titles');
    const stubborn = scripted(['nothing']);
    await expect(
      new Crew(stubborn.model, await temp()).assign({
        role: 'publicist',
        about: 'kit',
        schema: publishingKitSchema,
        user: 'x',
        corrections: 1,
      }),
    ).rejects.toThrow(/could not meet its checks/);
    expect(stubborn.seen).toHaveLength(2);
  });

  it('stops on a broken tool instead of asking the role to correct it', async () => {
    const { model, seen } = scripted([JSON.stringify(kit)]);
    await expect(
      new Crew(model, await temp()).assign({
        role: 'publicist',
        about: 'kit',
        schema: publishingKitSchema,
        user: 'x',
        check: () => Promise.reject(new Error('no browser')),
      }),
    ).rejects.toThrow('no browser');
    expect(seen).toHaveLength(1);
  });

  it('stops before a call once the budget is spent', async () => {
    const { model } = scripted([JSON.stringify(kit)]);
    const crew = new Crew(model, await temp(), undefined, 1);
    const task = { role: 'publicist' as const, about: 'kit', schema: publishingKitSchema };
    await crew.assign({ ...task, user: 'x' });
    await expect(crew.assign({ ...task, user: 'y' })).rejects.toThrow(/budget/);
  });

  it('applies edit blocks exactly, and refuses ambiguous or unknown text', () => {
    const edit = (find: string, put: string) => `<<<<FIND\n${find}\n====\n${put}\n>>>>`;
    expect(applyEdits('a: 1;\nb: 2;', edit('b: 2;', 'b: $& 3;'))).toBe('a: 1;\nb: $& 3;');
    expect(applyEdits('a\nb\nc', `<<<<FIND\nb\n====\n>>>>`)).toBe('a\n\nc');
    expect(() => applyEdits('x x', edit('x', 'y'))).toThrow(/more than one/);
    expect(() => applyEdits('x', edit('z', 'y'))).toThrow(/not there/);
  });

  it('reads a design in three parts and measures contrast', () => {
    expect(() => parseDesign('===HTML===\n<b></b>')).toThrow(/must contain/);
    expect(
      parseDesign('===HTML===\n<b></b>\n===CSS===\nb{}\n===CUES===\n{"cues":[],"sounds":[]}'),
    ).toMatchObject({ html: '<b></b>', css: 'b{}' });
    expect(contrast('#000000', '#ffffff')).toBeCloseTo(21, 0);
  });
});

const executable = process.env.TUTORIALX_CHROMIUM ?? chromium.executablePath();
const hasBrowser = await readFile(executable).then(
  () => true,
  () => false,
);
describe.skipIf(!hasBrowser)('studio pre-production (real browser previews, scripted crew)', () => {
  it('stops at the storyboard, costs nothing to repeat, and redoes only what the owner names', async () => {
    const workspace = await temp();
    const model = fakeCrew();
    const request = { topic: 'How does a kettle stop?', materials: [], workspace, model };
    const first = await makeVideo({ ...request, checkpoint: true });
    expect(first).toMatchObject({ status: 'waiting', jobId: '', deliverables: [] });
    expect(await readFile(first.overview, 'utf8')).toContain('video approve');
    const spent = model.calls.length;
    await makeVideo({ ...request, checkpoint: true });
    expect(model.calls).toHaveLength(spent);

    const revised = await reviseVideo({
      workspace,
      model,
      feedback: 'The opening is too quiet.',
      checkpoint: true,
    });
    expect(revised.understood).toBe('Change the opening picture.');
    expect(model.calls.slice(spent).map((call) => call.role)).toEqual([
      'post-supervisor',
      'motion-designer',
      'art-critic',
    ]);
    const state = await readStudioState(workspace);
    expect(state?.production?.version).toBe(2);
    expect(state?.production?.designs.opening?.layouts.landscape?.html).toContain('CLICK!');
    expect(state?.production?.designs.answer?.layouts.landscape?.html).not.toContain('!');
    await expect(makeVideo({ ...request, topic: 'Something else' })).rejects.toThrow(
      /different video/,
    );
  }, 60_000);

  it('needs a plan before it can be approved', async () => {
    await expect(approveVideo({ workspace: await temp(), model: fakeCrew() })).rejects.toThrow(
      /No planned video/,
    );
  });
});

describe('autopilot', () => {
  it('reads quoted CSV and rejects unknown columns', async () => {
    expect(parseCsv('topic,tone\n"One, ""two""",calm\n\n')).toEqual([
      { topic: 'One, "two"', tone: 'calm' },
    ]);
    const root = await temp();
    const path = join(root, 'queue.csv');
    await writeFile(path, 'topic,colour\nA,red\n');
    await expect(readQueue(path)).rejects.toThrow(/unknown field colour/);
  });

  it('skips finished topics, isolates failures, and retries them after fresh topics', async () => {
    const root = await temp();
    const queue = join(root, 'queue.csv');
    const output = join(root, 'out');
    await writeFile(queue, 'topic,aspect\nBroken,\nGood,portrait\nLater,\n');
    await writeFile(join(root, 'house-style.md'), 'Never use emoji.');
    const seen: string[] = [];
    const make = async (options: { topic: string; workspace: string; houseStyle?: string }) => {
      seen.push(options.topic);
      expect(options.houseStyle).toBe('Never use emoji.');
      if (options.topic === 'Broken') throw new Error('no voice');
      return {
        status: 'finished',
        message: 'done',
        overview: join(options.workspace, 'studio', 'overview.html'),
      } as Awaited<ReturnType<typeof makeVideo>>;
    };
    const first = await runAutopilot({ queue, output, max: 2, make });
    expect(first.finished).toEqual(['Good']);
    expect(first.failed).toEqual([{ topic: 'Broken', message: 'no voice' }]);
    expect(first.remaining).toBe(2);
    await runAutopilot({ queue, output, max: 1, make });
    expect(seen).toEqual(['Broken', 'Good', 'Later']);
    await runAutopilot({ queue, output, max: 5, make });
    const last = await runAutopilot({ queue, output, max: 5, make });
    expect(last.remaining).toBe(0);
    expect(seen.filter((topic) => topic === 'Broken')).toHaveLength(3);
    expect(await readFile(last.index, 'utf8')).toContain('no voice');
  });
});
