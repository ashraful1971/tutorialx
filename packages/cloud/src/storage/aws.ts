import { createReadStream } from 'node:fs';
import type { ObjectBody, ObjectStore, PutOptions } from './object-store.js';

export interface AwsObjectStoreOptions {
  bucket: string;
  region?: string;
  /** Custom endpoint for MinIO/Ceph/R2-style services. Use https outside local tests. */
  endpoint?: string;
  forcePathStyle?: boolean;
  /** Omit to use the SDK's default provider chain (instance role, env, profile). */
  credentials?: { accessKeyId: string; secretAccessKey: string; sessionToken?: string };
}

type Failure = { name?: string; $metadata?: { httpStatusCode?: number } };
const status = (error: unknown) => (error as Failure)?.$metadata?.httpStatusCode;
const named = (error: unknown, ...names: string[]) =>
  names.includes((error as Failure)?.name ?? '');

/** AWS SDK v3 implementation, loaded only when selected. */
export async function createAwsObjectStore(options: AwsObjectStoreOptions): Promise<ObjectStore> {
  let sdk: typeof import('@aws-sdk/client-s3');
  try {
    sdk = await import('@aws-sdk/client-s3');
  } catch {
    throw new Error('Install the optional "@aws-sdk/client-s3" package to use S3 storage.');
  }
  const client = new sdk.S3Client({
    region: options.region ?? 'us-east-1',
    ...(options.endpoint ? { endpoint: options.endpoint } : {}),
    forcePathStyle: options.forcePathStyle ?? options.endpoint !== undefined,
    ...(options.credentials ? { credentials: options.credentials } : {}),
    // Only compute checksums we ask for; the staging layer supplies SHA-256 explicitly.
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
    maxAttempts: 3,
  });
  const Bucket = options.bucket;
  const base64 = (hex: string) => Buffer.from(hex, 'hex').toString('base64');
  return {
    async put(key, body: ObjectBody, put: PutOptions, signal) {
      const input = {
        Bucket,
        Key: key,
        ContentType: put.contentType,
        ChecksumSHA256: base64(put.sha256Hex),
        Metadata: { sha256: put.sha256Hex },
        ...(put.ifNoneMatch ? { IfNoneMatch: '*' } : {}),
      };
      try {
        const result = await client.send(
          new sdk.PutObjectCommand(
            'path' in body
              ? { ...input, Body: createReadStream(body.path), ContentLength: body.sizeBytes }
              : { ...input, Body: body.bytes },
          ),
          signal ? { abortSignal: signal } : {},
        );
        return { created: true, versionId: result.VersionId ?? null };
      } catch (error) {
        if (put.ifNoneMatch && (status(error) === 412 || named(error, 'PreconditionFailed')))
          return { created: false, versionId: null };
        throw error;
      }
    },
    async *get(key, range, signal) {
      const result = await client.send(
        new sdk.GetObjectCommand({
          Bucket,
          Key: key,
          ...(range ? { Range: `bytes=${range.start}-${range.endExclusive - 1}` } : {}),
        }),
        signal ? { abortSignal: signal } : {},
      );
      const stream = result.Body as AsyncIterable<Uint8Array> | undefined;
      if (!stream) throw new Error('Object response had no body.');
      for await (const chunk of stream) yield chunk;
    },
    async head(key) {
      try {
        const result = await client.send(new sdk.HeadObjectCommand({ Bucket, Key: key }));
        return {
          sizeBytes: result.ContentLength ?? 0,
          sha256: result.Metadata?.sha256 ?? null,
          versionId: result.VersionId ?? null,
        };
      } catch (error) {
        if (status(error) === 404 || named(error, 'NotFound', 'NoSuchKey')) return null;
        throw error;
      }
    },
    async copy(source, destination, copy) {
      try {
        await client.send(
          new sdk.CopyObjectCommand({
            Bucket,
            Key: destination,
            CopySource: `${Bucket}/${source.split('/').map(encodeURIComponent).join('/')}`,
            MetadataDirective: 'COPY',
            ...(copy.ifNoneMatch ? { IfNoneMatch: '*' } : {}),
          }),
        );
        return { created: true };
      } catch (error) {
        if (copy.ifNoneMatch && (status(error) === 412 || named(error, 'PreconditionFailed')))
          return { created: false };
        throw error;
      }
    },
    async list(prefix, list) {
      const result = await client.send(
        new sdk.ListObjectsV2Command({
          Bucket,
          Prefix: prefix,
          MaxKeys: list.limit,
          ...(list.delimiter ? { Delimiter: list.delimiter } : {}),
          ...(list.token ? { ContinuationToken: list.token } : {}),
        }),
      );
      return {
        objects: (result.Contents ?? []).map((entry) => ({
          key: entry.Key ?? '',
          sizeBytes: entry.Size ?? 0,
          lastModified: (entry.LastModified ?? new Date(0)).toISOString(),
        })),
        prefixes: (result.CommonPrefixes ?? []).map((entry) => entry.Prefix ?? ''),
        nextToken: result.IsTruncated ? (result.NextContinuationToken ?? null) : null,
      };
    },
    async remove(key) {
      await client.send(new sdk.DeleteObjectCommand({ Bucket, Key: key }));
    },
  };
}
