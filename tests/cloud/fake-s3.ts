import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

interface Stored {
  body: Buffer;
  metadata: Record<string, string>;
  contentType: string;
  lastModified: Date;
}

/**
 * An in-process S3-compatible HTTP server (path-style). It is a test double, not MinIO: it
 * implements the subset the adapter uses plus server-side SHA-256 verification, conditional
 * writes, per-access-key prefix policy, and injected upload interruption.
 */
export class FakeS3 {
  readonly objects = new Map<string, Stored>();
  readonly requests: { method: string; path: string; accessKey: string }[] = [];
  /** accessKey -> allowed key prefixes (within the bucket). Missing key means no access. */
  readonly policy = new Map<string, string[]>();
  /**
   * Destroy the connection after `after` body bytes of matching uploads, `times` times (the SDK
   * retries, so a single failure would be masked). Nothing is stored for an interrupted upload.
   */
  interrupt: { after: number; keyEndsWith: string; times: number } | null = null;
  private server: Server | null = null;
  port = 0;

  constructor(readonly bucket = 'tutorialx') {}

  async start(): Promise<string> {
    this.server = createServer((request, response) => {
      this.handle(request, response).catch(() => {
        if (!response.headersSent) response.writeHead(500);
        response.end();
      });
    });
    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', resolve));
    this.port = (this.server.address() as AddressInfo).port;
    return `http://127.0.0.1:${this.port}`;
  }
  async stop(): Promise<void> {
    this.server?.closeAllConnections();
    await new Promise<void>((resolve) => this.server?.close(() => resolve()));
  }
  keys(prefix = ''): string[] {
    return [...this.objects.keys()].filter((key) => key.startsWith(prefix)).sort();
  }

  private error(response: ServerResponse, status: number, code: string) {
    response.writeHead(status, { 'content-type': 'application/xml' });
    response.end(
      `<?xml version="1.0"?><Error><Code>${code}</Code><Message>${code}</Message></Error>`,
    );
  }
  private async body(request: IncomingMessage, key: string): Promise<Buffer | null> {
    const chunks: Buffer[] = [];
    let received = 0;
    const plan = this.interrupt;
    const limit = plan && key.endsWith(plan.keyEndsWith) && plan.times > 0 ? plan.after : null;
    for await (const chunk of request) {
      chunks.push(chunk as Buffer);
      received += (chunk as Buffer).length;
      if (limit !== null && received >= limit) {
        if (this.interrupt) this.interrupt.times -= 1;
        request.socket.destroy();
        return null;
      }
    }
    let data = Buffer.concat(chunks);
    if (String(request.headers['x-amz-content-sha256'] ?? '').startsWith('STREAMING-')) {
      // aws-chunked framing: "<hex>;chunk-signature=...\r\n<data>\r\n"
      const parts: Buffer[] = [];
      let offset = 0;
      while (offset < data.length) {
        const lineEnd = data.indexOf('\r\n', offset);
        const size = Number.parseInt(data.subarray(offset, lineEnd).toString().split(';')[0]!, 16);
        if (size === 0) break;
        parts.push(data.subarray(lineEnd + 2, lineEnd + 2 + size));
        offset = lineEnd + 2 + size + 2;
      }
      data = Buffer.concat(parts);
    }
    return data;
  }
  private async handle(request: IncomingMessage, response: ServerResponse) {
    const url = new URL(request.url ?? '/', 'http://fake');
    const accessKey =
      /Credential=([^/]+)\//.exec(String(request.headers.authorization ?? ''))?.[1] ?? '';
    const path = decodeURIComponent(url.pathname);
    this.requests.push({ method: request.method ?? '', path, accessKey });
    const segments = path.split('/').filter(Boolean);
    if (segments[0] !== this.bucket) return this.error(response, 404, 'NoSuchBucket');
    const key = segments.slice(1).join('/');
    const allowed = this.policy.get(accessKey);
    const permitted = (candidate: string) =>
      allowed === undefined || allowed.some((prefix) => candidate.startsWith(prefix));
    if (request.method === 'GET' && !key) {
      const prefix = url.searchParams.get('prefix') ?? '';
      if (!permitted(prefix)) return this.error(response, 403, 'AccessDenied');
      const delimiter = url.searchParams.get('delimiter');
      const max = Number(url.searchParams.get('max-keys') ?? 1000);
      const after = url.searchParams.get('continuation-token') ?? '';
      const contents: string[] = [];
      const prefixes = new Set<string>();
      for (const candidate of this.keys(prefix)) {
        if (candidate <= after) continue;
        const rest = candidate.slice(prefix.length);
        if (delimiter && rest.includes(delimiter))
          prefixes.add(prefix + rest.slice(0, rest.indexOf(delimiter) + 1));
        else contents.push(candidate);
      }
      const entries = [
        ...contents.map((value) => ({ value, common: false })),
        ...[...prefixes].map((value) => ({ value, common: true })),
      ].sort((a, b) => a.value.localeCompare(b.value));
      const page = entries.slice(0, max);
      const truncated = entries.length > max;
      const last = page.at(-1)?.value ?? '';
      const xml = `<?xml version="1.0"?><ListBucketResult><Name>${this.bucket}</Name><Prefix>${prefix}</Prefix><KeyCount>${page.length}</KeyCount><MaxKeys>${max}</MaxKeys><IsTruncated>${truncated}</IsTruncated>${truncated ? `<NextContinuationToken>${last}</NextContinuationToken>` : ''}${page
        .map((entry) =>
          entry.common
            ? `<CommonPrefixes><Prefix>${entry.value}</Prefix></CommonPrefixes>`
            : `<Contents><Key>${entry.value}</Key><LastModified>${this.objects.get(entry.value)!.lastModified.toISOString()}</LastModified><Size>${this.objects.get(entry.value)!.body.length}</Size></Contents>`,
        )
        .join('')}</ListBucketResult>`;
      response.writeHead(200, { 'content-type': 'application/xml' });
      return response.end(xml);
    }
    if (!permitted(key)) {
      if (request.method === 'PUT') request.resume();
      return this.error(response, 403, 'AccessDenied');
    }
    if (request.method === 'PUT') {
      const source = request.headers['x-amz-copy-source'];
      if (source) {
        const sourceKey = decodeURIComponent(String(source)).replace(`${this.bucket}/`, '');
        if (!permitted(sourceKey)) return this.error(response, 403, 'AccessDenied');
        const found = this.objects.get(sourceKey);
        if (!found) return this.error(response, 404, 'NoSuchKey');
        if (request.headers['if-none-match'] === '*' && this.objects.has(key))
          return this.error(response, 412, 'PreconditionFailed');
        this.objects.set(key, { ...found, lastModified: new Date() });
        response.writeHead(200, { 'content-type': 'application/xml' });
        return response.end('<CopyObjectResult><ETag>"x"</ETag></CopyObjectResult>');
      }
      const data = await this.body(request, key);
      if (data === null) return;
      if (request.headers['if-none-match'] === '*' && this.objects.has(key))
        return this.error(response, 412, 'PreconditionFailed');
      const declared = request.headers['x-amz-checksum-sha256'];
      if (declared && createHash('sha256').update(data).digest('base64') !== declared)
        return this.error(response, 400, 'BadDigest');
      const length = request.headers['content-length'];
      if (
        length !== undefined &&
        Number(length) !== data.length &&
        !request.headers['x-amz-decoded-content-length']
      )
        return this.error(response, 400, 'IncompleteBody');
      const metadata: Record<string, string> = {};
      for (const [name, value] of Object.entries(request.headers))
        if (name.startsWith('x-amz-meta-')) metadata[name.slice(11)] = String(value);
      this.objects.set(key, {
        body: data,
        metadata,
        contentType: String(request.headers['content-type'] ?? 'application/octet-stream'),
        lastModified: new Date(),
      });
      response.writeHead(200, { etag: '"x"' });
      return response.end();
    }
    if (request.method === 'DELETE') {
      this.objects.delete(key);
      response.writeHead(204);
      return response.end();
    }
    const found = this.objects.get(key);
    if (!found) return this.error(response, 404, 'NoSuchKey');
    const headers: Record<string, string | number> = {
      'content-type': found.contentType,
      etag: '"x"',
      'last-modified': found.lastModified.toUTCString(),
      'accept-ranges': 'bytes',
    };
    for (const [name, value] of Object.entries(found.metadata))
      headers[`x-amz-meta-${name}`] = value;
    const range = /bytes=(\d+)-(\d+)/.exec(String(request.headers.range ?? ''));
    const slice = range ? found.body.subarray(Number(range[1]), Number(range[2]) + 1) : found.body;
    headers['content-length'] = slice.length;
    response.writeHead(range ? 206 : 200, headers);
    response.end(request.method === 'HEAD' ? undefined : slice);
  }
}
