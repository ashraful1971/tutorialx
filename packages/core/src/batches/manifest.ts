import {
  type BatchCreateInput,
  type BatchItemRecord,
  type BatchRecord,
  type BatchTopic,
  batchRecordSchema,
  batchTopicSchema,
  DEFAULT_RESOURCE_REQUIREMENT,
  type JsonObject,
  type ResourceRequirement,
  resourceRequirementSchema,
  type SettingsOverrides,
  settingsOverridesSchema,
} from '@tutorialx/contracts';

export class BatchImportError extends Error {
  constructor(
    readonly code: 'INVALID_INPUT' | 'DUPLICATE_ITEM' | 'CONFLICT',
    message: string,
    readonly details: JsonObject = {},
  ) {
    super(message);
  }
}

export interface BatchIdentity {
  /** Stable lowercase hexadecimal SHA-256 of canonical JSON. Injected so core stays I/O free. */
  fingerprint(value: JsonObject): string;
  now(): string;
}

const MAX_ROWS = 1000;
const CSV_COLUMNS = [
  'key',
  'title',
  'topic',
  'audience',
  'instructions',
  'overrides',
  'cpu_cores',
  'memory_mib',
  'gpu_count',
  'disk_mib',
  'browser_fixture',
  'providers',
  'estimated_usd_micros',
] as const;

/** RFC 4180 parser: quoted fields, doubled quotes, embedded commas/newlines. */
export function parseCsvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  let index = 0;
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  while (index < source.length) {
    const char = source[index]!;
    if (quoted) {
      if (char === '"' && source[index + 1] === '"') {
        field += '"';
        index += 2;
        continue;
      }
      if (char === '"') quoted = false;
      else field += char;
    } else if (char === '"' && field === '') quoted = true;
    else if (char === ',') {
      row.push(field);
      field = '';
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && source[index + 1] === '\n') index++;
      row.push(field);
      field = '';
      if (row.some((cell) => cell.trim() !== '')) rows.push(row);
      row = [];
      if (rows.length > MAX_ROWS + 1)
        throw new BatchImportError('INVALID_INPUT', `A batch accepts at most ${MAX_ROWS} topics.`);
    } else field += char;
    index++;
  }
  if (quoted) throw new BatchImportError('INVALID_INPUT', 'CSV contains an unterminated quote.');
  row.push(field);
  if (row.some((cell) => cell.trim() !== '')) rows.push(row);
  return rows;
}

function intField(row: number, name: string, value: string): number {
  if (!/^\d+$/.test(value.trim()))
    throw new BatchImportError(
      'INVALID_INPUT',
      `Row ${row}: ${name} must be a nonnegative integer.`,
    );
  return Number(value.trim());
}

/** Header-based topic CSV. Unknown columns are rejected so a typo cannot silently drop data. */
export function parseTopicCsv(text: string): BatchTopic[] {
  const rows = parseCsvRows(text);
  const header = rows.shift()?.map((cell) => cell.trim().toLowerCase());
  if (!header)
    throw new BatchImportError('INVALID_INPUT', 'CSV requires a header row with title and topic.');
  const unknown = header.filter((name) => !(CSV_COLUMNS as readonly string[]).includes(name));
  if (unknown.length || new Set(header).size !== header.length)
    throw new BatchImportError('INVALID_INPUT', 'CSV header has unknown or duplicate columns.', {
      unknown: unknown.slice(0, 20),
      allowed: [...CSV_COLUMNS],
    });
  if (!header.includes('title') || !header.includes('topic'))
    throw new BatchImportError('INVALID_INPUT', 'CSV requires title and topic columns.');
  if (rows.length === 0) throw new BatchImportError('INVALID_INPUT', 'CSV contains no topics.');
  if (rows.length > MAX_ROWS)
    throw new BatchImportError('INVALID_INPUT', `A batch accepts at most ${MAX_ROWS} topics.`);
  return rows.map((cells, offset) => {
    const row = offset + 2;
    if (cells.length > header.length)
      throw new BatchImportError('INVALID_INPUT', `Row ${row} has more cells than the header.`);
    const get = (name: string) => {
      const value = cells[header.indexOf(name)]?.trim();
      return value ? value : undefined;
    };
    const requirements: Record<string, unknown> = {};
    const cpu = get('cpu_cores');
    if (cpu) requirements.cpuCores = intField(row, 'cpu_cores', cpu);
    const memory = get('memory_mib');
    if (memory) requirements.memoryMiB = intField(row, 'memory_mib', memory);
    const gpu = get('gpu_count');
    if (gpu) requirements.gpuCount = intField(row, 'gpu_count', gpu);
    const disk = get('disk_mib');
    if (disk) requirements.diskMiB = intField(row, 'disk_mib', disk);
    const fixture = get('browser_fixture');
    if (fixture) requirements.browserFixture = fixture;
    const providers = get('providers');
    if (providers)
      requirements.providers = providers
        .split(/[;|]/)
        .map((entry) => entry.trim())
        .filter(Boolean);
    const estimate = get('estimated_usd_micros');
    if (estimate) requirements.estimatedUsdMicros = intField(row, 'estimated_usd_micros', estimate);
    let overrides: unknown;
    const overridesText = get('overrides');
    if (overridesText) {
      try {
        overrides = JSON.parse(overridesText);
      } catch {
        throw new BatchImportError('INVALID_INPUT', `Row ${row}: overrides must be JSON.`);
      }
    }
    const candidate = {
      ...(get('key') ? { key: get('key') } : {}),
      title: get('title') ?? '',
      topic: get('topic') ?? '',
      ...(get('audience') ? { audience: get('audience') } : {}),
      ...(get('instructions') ? { instructions: get('instructions') } : {}),
      ...(overrides === undefined ? {} : { overrides }),
      ...(Object.keys(requirements).length ? { requirements } : {}),
    };
    const parsed = batchTopicSchema.safeParse(candidate);
    if (!parsed.success)
      throw new BatchImportError('INVALID_INPUT', `Row ${row} is invalid.`, {
        issues: parsed.error.issues.slice(0, 10).map((issue) => ({
          path: issue.path.join('.'),
          message: issue.message.slice(0, 300),
        })),
      });
    return parsed.data;
  });
}

/** Accepts an array of topics or an object with an `items` array. */
export function parseTopicJson(text: string): BatchTopic[] {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new BatchImportError('INVALID_INPUT', 'Batch JSON is not valid JSON.');
  }
  const list = Array.isArray(value) ? value : (value as { items?: unknown } | null)?.items;
  if (!Array.isArray(list) || list.length === 0 || list.length > MAX_ROWS)
    throw new BatchImportError(
      'INVALID_INPUT',
      `Batch JSON requires an array of 1 to ${MAX_ROWS} topics.`,
    );
  return list.map((entry, index) => {
    const parsed = batchTopicSchema.safeParse(entry);
    if (!parsed.success)
      throw new BatchImportError('INVALID_INPUT', `Topic ${index + 1} is invalid.`, {
        issues: parsed.error.issues.slice(0, 10).map((issue) => ({
          path: issue.path.join('.'),
          message: issue.message.slice(0, 300),
        })),
      });
    return parsed.data;
  });
}

export function normalizeKey(value: string): string {
  return value.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
}

function isPlain(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
/** Plain objects merge recursively; arrays and scalars replace. Item values win. */
export function mergeOverrides(
  base: SettingsOverrides,
  over: SettingsOverrides,
): SettingsOverrides {
  const merge = (left: unknown, right: unknown): unknown => {
    if (isPlain(left) && isPlain(right)) {
      const result: Record<string, unknown> = { ...left };
      for (const [name, value] of Object.entries(right)) result[name] = merge(left[name], value);
      return result;
    }
    return right === undefined ? left : right;
  };
  return settingsOverridesSchema.parse(merge(base, over));
}

export interface NormalizedItem {
  key: string;
  itemId: string;
  position: number;
  fingerprint: string;
  brief: BatchItemRecord['brief'];
  requirements: ResourceRequirement;
}
export interface NormalizedBatch {
  items: NormalizedItem[];
  /** Keys repeated with identical content inside the submission (kept once). */
  repeated: string[];
}

export function batchItemId(identity: BatchIdentity, batchId: string, key: string): string {
  return `item_${identity.fingerprint({ batchId, key }).slice(0, 24)}`;
}
export function batchJobId(
  identity: BatchIdentity,
  workspaceId: string,
  batchId: string,
  itemId: string,
): string {
  return `job_${identity.fingerprint({ workspaceId, batchId, itemId }).slice(0, 40)}`;
}
export function batchSettingsDigest(identity: BatchIdentity, input: BatchCreateInput): string {
  return identity.fingerprint({
    audience: input.audience,
    profiles: input.profiles,
    defaults: input.defaults,
    defaultRequirements: input.defaultRequirements,
    budgetUsdMicros: input.budgetUsdMicros,
    deadlineAt: input.deadlineAt,
    concurrency: input.concurrency,
    failurePolicy: input.failurePolicy,
    duplicates: input.duplicates,
    policy: input.policy,
  } as unknown as JsonObject);
}

/** Resolve topics to stable identities. Never creates anything. */
export function normalizeBatchItems(
  input: BatchCreateInput,
  topics: readonly BatchTopic[],
  identity: BatchIdentity,
): NormalizedBatch {
  if (topics.length === 0 || topics.length > MAX_ROWS)
    throw new BatchImportError('INVALID_INPUT', `A batch accepts 1 to ${MAX_ROWS} topics.`);
  const byKey = new Map<string, NormalizedItem>();
  const repeated: string[] = [];
  for (const topic of topics) {
    const key = normalizeKey(topic.key ?? topic.title);
    if (!key) throw new BatchImportError('INVALID_INPUT', 'Topic identity is empty.');
    const requirements = resourceRequirementSchema.parse({
      ...DEFAULT_RESOURCE_REQUIREMENT,
      ...input.defaultRequirements,
      ...(topic.requirements ?? {}),
    });
    const brief = {
      title: topic.title,
      topic: topic.topic,
      audience: topic.audience ?? input.audience,
      instructions: topic.instructions ?? '',
      overrides: mergeOverrides(input.defaults, topic.overrides ?? {}),
    };
    const fingerprint = identity.fingerprint({ key, brief, requirements } as unknown as JsonObject);
    const candidate: NormalizedItem = {
      key,
      itemId: batchItemId(identity, input.batchId, key),
      position: byKey.size,
      fingerprint,
      brief,
      requirements,
    };
    const prior = byKey.get(key);
    if (!prior) {
      byKey.set(key, candidate);
      continue;
    }
    if (prior.fingerprint !== fingerprint)
      throw new BatchImportError(
        'CONFLICT',
        'Two topics share one identity but differ. Supply a distinct key for each.',
        { key },
      );
    if (input.duplicates === 'reject')
      throw new BatchImportError('DUPLICATE_ITEM', 'The submission repeats a topic.', {
        duplicates: [key],
      });
    repeated.push(key);
  }
  return { items: [...byKey.values()], repeated };
}

export interface BatchPlan {
  record: BatchRecord;
  /** Items needing a new job. */
  create: BatchItemRecord[];
  unchanged: string[];
  repeated: string[];
  /** True when nothing was added: an exact rerun. */
  replayed: boolean;
}

/**
 * Merge a normalized submission into the (optional) existing batch. A rerun adds nothing; an
 * existing item with changed content or changed shared settings is a conflict, never silent mutation.
 */
export function planBatchCreate(
  input: BatchCreateInput,
  normalized: NormalizedBatch,
  existing: BatchRecord | null,
  context: { workspaceId: string; identity: BatchIdentity },
): BatchPlan {
  const { identity } = context;
  const settingsDigest = batchSettingsDigest(identity, input);
  if (existing && existing.settingsDigest !== settingsDigest)
    throw new BatchImportError(
      'CONFLICT',
      'The batch already exists with different shared settings.',
      { batchId: input.batchId },
    );
  const known = new Map(existing?.items.map((item) => [item.key, item]) ?? []);
  const create: BatchItemRecord[] = [];
  const unchanged: string[] = [];
  let position = existing?.items.length ?? 0;
  for (const item of normalized.items) {
    const prior = known.get(item.key);
    if (prior) {
      if (prior.fingerprint !== item.fingerprint)
        throw new BatchImportError(
          'CONFLICT',
          'An existing batch item has different content. Use a new key for a new topic.',
          { key: item.key, itemId: prior.itemId },
        );
      unchanged.push(item.key);
      continue;
    }
    create.push({
      itemId: item.itemId,
      key: item.key,
      position: position++,
      fingerprint: item.fingerprint,
      jobId: batchJobId(identity, context.workspaceId, input.batchId, item.itemId),
      brief: item.brief,
      requirements: item.requirements,
      assignedWorkerId: null,
      dispatchedAt: null,
      skippedReason: null,
    });
  }
  if (unchanged.length > 0 && create.length > 0 && input.duplicates === 'reject')
    throw new BatchImportError(
      'DUPLICATE_ITEM',
      'The submission repeats topics already in this batch. Remove them or use skip-existing.',
      { duplicates: unchanged.slice(0, 100) },
    );
  if (existing?.cancelledAt && create.length > 0)
    throw new BatchImportError('CONFLICT', 'A cancelled batch cannot accept new topics.', {
      batchId: input.batchId,
    });
  const now = identity.now();
  const record = batchRecordSchema.parse({
    schemaVersion: 1,
    id: input.batchId,
    workspaceId: context.workspaceId,
    createdAt: existing?.createdAt ?? now,
    updatedAt: create.length ? now : (existing?.updatedAt ?? now),
    version: existing ? existing.version + (create.length ? 1 : 0) : 1,
    settingsDigest,
    audience: input.audience,
    profiles: input.profiles,
    defaults: input.defaults,
    budgetUsdMicros: input.budgetUsdMicros,
    deadlineAt: input.deadlineAt,
    concurrency: input.concurrency,
    failurePolicy: input.failurePolicy,
    duplicates: input.duplicates,
    policy: input.policy,
    cancelledAt: existing?.cancelledAt ?? null,
    items: [...(existing?.items ?? []), ...create],
  });
  return {
    record,
    create,
    unchanged,
    repeated: normalized.repeated,
    replayed: create.length === 0,
  };
}
