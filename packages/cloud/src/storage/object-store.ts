/** Minimal S3-compatible surface. Implemented by the AWS SDK adapter and by test doubles. */
export interface ObjectStat {
  sizeBytes: number;
  /** Hex SHA-256 recorded as user metadata when the object was written, if any. */
  sha256: string | null;
  versionId: string | null;
}
export interface ObjectListing {
  objects: readonly { key: string; sizeBytes: number; lastModified: string }[];
  prefixes: readonly string[];
  nextToken: string | null;
}
export type ObjectBody = { path: string; sizeBytes: number } | { bytes: Uint8Array };
export interface PutOptions {
  sha256Hex: string;
  contentType: string;
  /** Fail instead of replacing an existing object (S3 conditional write). */
  ifNoneMatch: boolean;
}
export interface ObjectStore {
  /** Returns `created: false` only when `ifNoneMatch` found an existing object. */
  put(
    key: string,
    body: ObjectBody,
    options: PutOptions,
    signal?: AbortSignal,
  ): Promise<{ created: boolean; versionId: string | null }>;
  get(
    key: string,
    range?: { start: number; endExclusive: number },
    signal?: AbortSignal,
  ): AsyncIterable<Uint8Array>;
  head(key: string): Promise<ObjectStat | null>;
  /** Server-side copy; the destination is not replaced when `ifNoneMatch` is set. */
  copy(
    source: string,
    destination: string,
    options: { ifNoneMatch: boolean },
  ): Promise<{ created: boolean }>;
  list(
    prefix: string,
    options: { delimiter: string | null; token: string | null; limit: number },
  ): Promise<ObjectListing>;
  remove(key: string): Promise<void>;
}

const SAFE_SEGMENT = /^[A-Za-z0-9._=-]+$/;

/** Reject traversal and ambiguous keys before any request is made. */
export function assertSafeKey(key: string): string {
  if (key.length < 1 || key.length > 1000 || key.startsWith('/') || key.endsWith('/'))
    throw new Error('Invalid object key.');
  for (const part of key.split('/'))
    if (!SAFE_SEGMENT.test(part) || part === '.' || part === '..')
      throw new Error('Invalid object key segment.');
  return key;
}

/**
 * Confine a store to one key prefix. Keys outside the prefix are refused locally, before they
 * reach the endpoint, so a job-scoped worker cannot name another workspace's objects.
 */
export function scopedObjectStore(store: ObjectStore, prefix: string): ObjectStore {
  assertSafeKey(prefix);
  const scope = `${prefix}/`;
  const inside = (key: string) => {
    assertSafeKey(key);
    if (!key.startsWith(scope)) throw new Error('Object key is outside the authorized scope.');
    return key;
  };
  return {
    put: async (key, body, options, signal) => store.put(inside(key), body, options, signal),
    get: (key, range, signal) => store.get(inside(key), range, signal),
    head: async (key) => store.head(inside(key)),
    copy: async (source, destination, options) =>
      store.copy(inside(source), inside(destination), options),
    list: async (listPrefix, options) => {
      if (!`${listPrefix.replace(/\/?$/, '/')}`.startsWith(scope))
        throw new Error('Object prefix is outside the authorized scope.');
      return store.list(listPrefix, options);
    },
    remove: async (key) => store.remove(inside(key)),
  };
}
