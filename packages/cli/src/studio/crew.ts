import { createHash } from 'node:crypto';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { extractJsonObject, type ModelClient, type ModelUsage } from '@tutorialx/adapters';
import { type HandOffSchema, readHandOff, schemaText } from '@tutorialx/contracts';
import { ROLES, type RoleId } from './roles.js';

export interface Assignment<T> {
  role: RoleId;
  /** Short label for the production log, for example a scene id. */
  about: string;
  user: string;
  images?: readonly string[];
  /** Structured hand-off. Omit when `parse` reads a different format. */
  schema?: HandOffSchema<T>;
  parse?: (text: string) => T;
  /** Code checks a hand-off must pass; each string is sent back to the role to correct. */
  check?: (value: T) => string[] | Promise<string[]>;
  corrections?: number;
  /**
   * The answer is long text that may be changed by edits. A string is the version the role starts
   * from; `true` allows edits only when correcting its own answer.
   */
  editable?: true | string;
}

const EDITS = `Answer with edits only, not the whole text. One block per change:
<<<<FIND
(lines copied exactly from the current version, enough to be unique)
====
(what replaces them)
>>>>
Blocks apply in order. If most of it must change, answer with the complete new version instead.`;

/** Apply a role's edit blocks to the text they refer to. */
export function applyEdits(base: string, reply: string): string {
  const blocks = [
    ...reply.matchAll(/<<<<FIND\r?\n([\s\S]*?)\r?\n====\r?\n([\s\S]*?)(?:\r?\n)?>>>>/g),
  ];
  if (blocks.length === 0) throw new Error('No complete edit block was found.');
  let text = base;
  for (const [, find, replacement] of blocks) {
    const at = text.indexOf(find!);
    if (at < 0)
      throw new Error(`An edit refers to text that is not there: "${find!.slice(0, 120)}"`);
    if (text.indexOf(find!, at + 1) >= 0)
      throw new Error(`An edit matches more than one place: "${find!.slice(0, 120)}"`);
    text = text.slice(0, at) + replacement + text.slice(at + find!.length);
  }
  return text;
}

export interface LedgerEntry extends ModelUsage {
  role: RoleId;
  about: string;
  reused: boolean;
  corrections: number;
  seconds: number;
}

const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

/**
 * Runs role assignments. Three things keep it economical without lowering the bar: identical work is
 * replayed from disk (so a rerun after a crash is free), checks that code can do never reach a
 * model, and a rejected hand-off is corrected with its specific faults instead of started over.
 */
export class Crew {
  readonly entries: LedgerEntry[] = [];
  constructor(
    readonly model: ModelClient,
    readonly directory: string,
    readonly log: (line: string) => void = () => undefined,
    /** Stop before a call once this much is known to have been spent. */
    readonly maxUsd: number | null = null,
  ) {}

  get spentUsd(): number {
    return this.entries.reduce((sum, entry) => sum + (entry.costUsd ?? 0), 0);
  }

  async assign<T>(assignment: Assignment<T>): Promise<T> {
    const role = ROLES[assignment.role];
    const parse =
      assignment.parse ??
      ((text: string) => readHandOff(assignment.schema!, extractJsonObject(text)));
    const start = typeof assignment.editable === 'string' ? assignment.editable : null;
    const base = assignment.schema
      ? `${assignment.user}\n\nOUTPUT JSON SCHEMA:\n${schemaText(assignment.schema)}`
      : assignment.user;
    const pictures = await Promise.all(
      (assignment.images ?? []).map(async (path) => hash(await readFile(path))),
    );
    const cache = join(this.directory, 'cache');
    await mkdir(cache, { recursive: true });
    const key = hash(JSON.stringify([role.charter, role.tier, role.effort, base, pictures]));
    const kept = await readFile(join(cache, `${key}.txt`), 'utf8').catch(() => null);
    if (kept !== null) {
      try {
        const value = parse(kept);
        if (((await assignment.check?.(value)) ?? []).length === 0) {
          await this.record(assignment, null, 0, 0);
          return value;
        }
      } catch {
        /* a hand-off that no longer passes is redone */
      }
    }
    const allowed = assignment.corrections ?? 2;
    const started = Date.now();
    const usages: ModelUsage[] = [];
    let user = start === null ? base : `${base}\n\n${EDITS}`;
    let current = start;
    let failures = 0;
    this.log(`${role.title}: ${assignment.about}`);
    for (let attempt = 0; ; attempt++) {
      if (this.maxUsd !== null && this.spentUsd >= this.maxUsd)
        throw new Error(
          `The crew budget of $${this.maxUsd} is used up ($${this.spentUsd.toFixed(2)} spent).`,
        );
      let text: string;
      try {
        const reply = await this.model.complete({
          tier: role.tier,
          effort: role.effort,
          system: role.charter,
          user,
          ...(assignment.images?.length ? { images: assignment.images } : {}),
          ...(role.web ? { web: true } : {}),
        });
        usages.push(reply.usage);
        text = reply.text;
      } catch (error) {
        // Overload and dropped connections are retried; they are not the role's mistake.
        if (++failures > 2) throw error;
        await new Promise((done) => setTimeout(done, 5000 * failures));
        attempt--;
        continue;
      }
      let issues: string[];
      let value: T | undefined;
      try {
        // An edit that does not fit leaves the current version as it was.
        if (assignment.editable && current !== null && text.includes('<<<<FIND'))
          text = applyEdits(current, text);
        current = text;
        value = parse(text);
        issues = [];
      } catch (error) {
        issues = (error instanceof Error ? error.message : String(error)).split('\n');
      }
      // Outside the try: a broken tool is our fault and must stop the run, not be "corrected".
      if (value !== undefined) issues = (await assignment.check?.(value)) ?? [];
      if (value !== undefined && issues.length === 0) {
        await writeFile(join(cache, `${key}.txt`), text);
        await this.record(assignment, usages, attempt, (Date.now() - started) / 1000);
        return value;
      }
      if (attempt >= allowed) {
        await this.record(assignment, usages, attempt, (Date.now() - started) / 1000);
        throw new Error(
          `${role.title} (${assignment.about}) could not meet its checks: ${issues.slice(0, 5).join(' | ').slice(0, 900)}`,
        );
      }
      this.log(
        `${role.title}: correcting ${issues.length} fault(s) in ${assignment.about}: ${issues[0]!.slice(0, 160)}`,
      );
      const faults = `- ${issues.slice(0, 15).join('\n- ')}`;
      user = assignment.editable
        ? `${base}\n\nTHE CURRENT VERSION:\n${current}\n\nIt was rejected for these faults. Fix exactly these and keep everything else:\n${faults}\n\n${EDITS}`
        : `${base}\n\nYOUR PREVIOUS ANSWER:\n${text.slice(0, 60_000)}\n\nIt was rejected for these faults. Fix exactly these, keep everything else, and return the complete answer again:\n${faults}`;
    }
  }

  private async record(
    assignment: { role: RoleId; about: string },
    usages: ModelUsage[] | null,
    corrections: number,
    seconds: number,
  ) {
    const sum = (pick: (usage: ModelUsage) => number) =>
      (usages ?? []).reduce((total, usage) => total + pick(usage), 0);
    const entry: LedgerEntry = {
      role: assignment.role,
      about: assignment.about,
      reused: usages === null,
      corrections,
      seconds: Math.round(seconds),
      model: usages?.[0]?.model ?? 'reused',
      inputTokens: sum((usage) => usage.inputTokens),
      cachedTokens: sum((usage) => usage.cachedTokens),
      outputTokens: sum((usage) => usage.outputTokens),
      costUsd: usages?.some((usage) => usage.costUsd === null)
        ? null
        : sum((usage) => usage.costUsd ?? 0),
    };
    this.entries.push(entry);
    await appendFile(join(this.directory, 'ledger.jsonl'), `${JSON.stringify(entry)}\n`);
  }

  /** Save a role's accepted hand-off where a person can read it. */
  async handOff(name: string, value: unknown): Promise<void> {
    await writeFile(join(this.directory, `${name}.json`), `${JSON.stringify(value, null, 2)}\n`);
  }
}

/** Run jobs a few at a time, in order of input. */
export async function pooled<T, R>(
  items: readonly T[],
  size: number,
  work: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(size, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await work(items[index]!, index);
      }
    }),
  );
  return results;
}
