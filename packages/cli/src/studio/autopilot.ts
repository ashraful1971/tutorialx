import { createHash } from 'node:crypto';
import { mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import type { VideoVoice } from '../video.js';
import { type MakeVideoOptions, type MakeVideoResult, makeVideo } from './index.js';

/*
 * The queue: a list of topics in, a folder of finished videos out. Safe to run from cron as often as
 * you like: finished topics are skipped, interrupted ones continue, one failure never stops the rest.
 */

export interface AutopilotItem {
  topic: string;
  title?: string;
  audience?: string;
  tone?: string;
  aspect?: 'landscape' | 'portrait' | 'both';
  targetSeconds?: number;
  materials?: string[];
  url?: string;
  goal?: string;
  voice?: VideoVoice;
  language?: string;
}

export interface AutopilotOptions
  extends Pick<
    MakeVideoOptions,
    'crew' | 'model' | 'crewBudgetUsd' | 'log' | 'worker' | 'brandColor' | 'brandName'
  > {
  /** JSON array or CSV with a header row. */
  queue: string;
  output: string;
  /** Videos to work on in this run. Default 1. */
  max?: number;
  /** Standing rules for every video; default `house-style.md` beside the queue. */
  houseStyle?: string;
  /** Injected for tests. */
  make?: (options: MakeVideoOptions) => Promise<MakeVideoResult>;
}

interface AutopilotRecord {
  topic: string;
  workspace: string;
  status: 'finished' | 'failed' | 'running';
  attempts: number;
  updatedAt: string;
  message: string;
  overview: string | null;
}

export interface AutopilotSummary {
  finished: string[];
  failed: { topic: string; message: string }[];
  remaining: number;
  index: string;
}

const MAX_ATTEMPTS = 3;

export function parseCsv(text: string): Record<string, string>[] {
  const rows: string[][] = [[]];
  let field = '';
  let quoted = false;
  const source = text.replace(/^\uFEFF/, '');
  for (let index = 0; index < source.length; index++) {
    const char = source[index]!;
    if (quoted) {
      if (char === '"' && source[index + 1] === '"') {
        field += '"';
        index++;
      } else if (char === '"') quoted = false;
      else field += char;
    } else if (char === '"' && field.trim() === '') {
      field = '';
      quoted = true;
    } else if (char === ',') {
      rows.at(-1)!.push(field.trim());
      field = '';
    } else if (char === '\n') {
      rows.at(-1)!.push(field.trim());
      field = '';
      rows.push([]);
    } else if (char !== '\r') field += char;
  }
  if (quoted) throw new Error('The queue has an unclosed quote.');
  rows.at(-1)!.push(field.trim());
  const [header, ...body] = rows.filter((row) => row.some(Boolean));
  if (!header) return [];
  return body.map((row) => Object.fromEntries(header.map((name, at) => [name, row[at] ?? ''])));
}

const FIELDS = [
  'topic',
  'title',
  'audience',
  'tone',
  'aspect',
  'targetSeconds',
  'materials',
  'url',
  'goal',
  'voice',
  'language',
];

export async function readQueue(path: string): Promise<AutopilotItem[]> {
  const text = await readFile(path, 'utf8');
  const rows = (/^\s*\[/.test(text) ? JSON.parse(text) : parseCsv(text)) as Record<
    string,
    unknown
  >[];
  const base = dirname(resolve(path));
  return rows.map((row, index) => {
    const where = `Queue item ${index + 1}`;
    if (typeof row !== 'object' || row === null) throw new Error(`${where} is not an object.`);
    const unknown = Object.keys(row).filter((key) => !FIELDS.includes(key));
    if (unknown.length)
      throw new Error(`${where}: unknown field ${unknown[0]}. Use: ${FIELDS.join(', ')}.`);
    const text = (key: string) => {
      const value = row[key];
      return value === undefined || value === null || value === '' ? undefined : String(value);
    };
    const topic = text('topic');
    if (!topic) throw new Error(`${where} has no topic.`);
    const aspect = text('aspect');
    if (aspect && !['landscape', 'portrait', 'both'].includes(aspect))
      throw new Error(`${where}: aspect must be landscape, portrait, or both.`);
    const seconds = text('targetSeconds');
    if (seconds && !(Number(seconds) >= 12 && Number(seconds) <= 900))
      throw new Error(`${where}: targetSeconds must be 12 to 900.`);
    const materials = Array.isArray(row.materials)
      ? row.materials.map(String)
      : (text('materials')?.split(';') ?? []);
    const item: Record<string, unknown> = { topic };
    for (const key of ['title', 'audience', 'tone', 'url', 'goal', 'voice', 'language'])
      if (text(key)) item[key] = key === 'voice' ? text(key)!.toLowerCase() : text(key);
    if (aspect) item.aspect = aspect;
    if (seconds) item.targetSeconds = Math.round(Number(seconds));
    if (materials.length)
      item.materials = materials.map((path) => resolve(base, path.trim())).filter(Boolean);
    return item as unknown as AutopilotItem;
  });
}

const workspaceName = (topic: string) =>
  `${
    topic
      .toLowerCase()
      .replaceAll(/[^a-z0-9]+/g, '-')
      .replaceAll(/^-+|-+$/g, '')
      .slice(0, 48)
      .replace(/-+$/, '') || 'video'
  }-${createHash('sha256').update(topic).digest('hex').slice(0, 6)}`;

/** One run at a time per output folder; a lock left by a dead process is taken over. */
async function lock(path: string): Promise<() => Promise<void>> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const handle = await open(path, 'wx');
      await handle.writeFile(String(process.pid));
      await handle.close();
      return () => rm(path, { force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const pid = Number(await readFile(path, 'utf8').catch(() => '0'));
      let alive = false;
      try {
        if (pid > 0) alive = process.kill(pid, 0);
      } catch (failure) {
        alive = (failure as NodeJS.ErrnoException).code === 'EPERM';
      }
      if (alive) throw new Error(`Another autopilot run (process ${pid}) is using this folder.`);
      await rm(path, { force: true });
    }
  }
  throw new Error('Could not lock the output folder.');
}

const escape = (value: string) =>
  value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;');

export async function runAutopilot(options: AutopilotOptions): Promise<AutopilotSummary> {
  const log = options.log ?? (() => undefined);
  const output = resolve(options.output);
  await mkdir(output, { recursive: true });
  const queue = await readQueue(options.queue);
  const release = await lock(join(output, '.autopilot.lock'));
  try {
    const recordPath = join(output, 'autopilot.json');
    const records = JSON.parse(await readFile(recordPath, 'utf8').catch(() => '{}')) as Record<
      string,
      AutopilotRecord
    >;
    const save = async () => {
      await writeFile(`${recordPath}.tmp`, JSON.stringify(records, null, 2));
      await rename(`${recordPath}.tmp`, recordPath);
    };
    const houseStyle =
      options.houseStyle ??
      (await readFile(join(dirname(resolve(options.queue)), 'house-style.md'), 'utf8').catch(
        () => undefined,
      ));
    const open = (item: AutopilotItem) => {
      const record = records[workspaceName(item.topic)];
      return record?.status !== 'finished' && (record?.attempts ?? 0) < MAX_ATTEMPTS;
    };
    const summary: AutopilotSummary = {
      finished: [],
      failed: [],
      remaining: 0,
      index: join(output, 'index.html'),
    };
    // Fresh topics before retries, so one stubborn topic cannot hold up the queue.
    const waiting = queue
      .filter(open)
      .sort(
        (a, b) =>
          (records[workspaceName(a.topic)]?.attempts ?? 0) -
          (records[workspaceName(b.topic)]?.attempts ?? 0),
      );
    for (const item of waiting.slice(0, options.max ?? 1)) {
      const name = workspaceName(item.topic);
      const workspace = join(output, name);
      const record: AutopilotRecord = {
        topic: item.topic,
        workspace: name,
        status: 'running',
        attempts: (records[name]?.attempts ?? 0) + 1,
        updatedAt: new Date().toISOString(),
        message: '',
        overview: null,
      };
      records[name] = record;
      await save();
      log(`Autopilot: ${item.topic}`);
      try {
        const result = await (options.make ?? makeVideo)({
          ...item,
          materials: item.materials ?? [],
          workspace,
          log,
          ...(houseStyle ? { houseStyle } : {}),
          ...(options.brandColor ? { brandColor: options.brandColor } : {}),
          ...(options.brandName ? { brandName: options.brandName } : {}),
          ...(options.crew ? { crew: options.crew } : {}),
          ...(options.model ? { model: options.model } : {}),
          ...(options.crewBudgetUsd !== undefined ? { crewBudgetUsd: options.crewBudgetUsd } : {}),
          ...(options.worker ? { worker: options.worker } : {}),
        });
        record.status = result.status === 'finished' ? 'finished' : 'failed';
        record.message = result.message;
        record.overview = relative(output, result.overview);
      } catch (error) {
        record.status = 'failed';
        record.message = (error instanceof Error ? error.message : String(error)).slice(0, 1000);
      }
      record.updatedAt = new Date().toISOString();
      if (record.status === 'finished') summary.finished.push(item.topic);
      else {
        summary.failed.push({ topic: item.topic, message: record.message });
        log(`Autopilot: failed, ${record.message}`);
      }
      await save();
    }
    summary.remaining = queue.filter(open).length;
    await writeFile(
      summary.index,
      `<!doctype html><html lang="en"><meta charset="utf-8"><title>Videos</title><style>body{margin:32px auto;max-width:900px;padding:0 20px;font:16px/1.5 system-ui,sans-serif}td,th{text-align:left;padding:8px 20px 8px 0;vertical-align:top}</style><h1>Videos</h1><table><tr><th>Topic</th><th>Status</th><th></th></tr>${queue
        .map((item) => {
          const record = records[workspaceName(item.topic)];
          return `<tr><td>${escape(item.topic)}</td><td>${record?.status ?? 'waiting'}</td><td>${record?.overview ? `<a href="${escape(record.overview)}">Open</a>` : escape(record?.message ?? '')}</td></tr>`;
        })
        .join('')}</table></html>\n`,
    );
    return summary;
  } finally {
    await release();
  }
}
