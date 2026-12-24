import { randomUUID } from 'node:crypto';
import { open, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import {
  type ActionResponse,
  actionExitCode,
  digestSchema,
  ERROR_EXIT_CODES,
} from '@tutorialx/contracts';
import { createActionService, MAX_REQUEST_BYTES } from './actions.js';
import { createMcpServer } from './mcp.js';
import { runAutopilot } from './studio/autopilot.js';
import { approveVideo, type MakeVideoResult, makeVideo, reviseVideo } from './studio/index.js';
import { createVideo, finishVideo, type VideoCreateOptions, type VideoVoice } from './video.js';
import { NAMED_VOICES } from './voices.js';
import { runWorker } from './worker/engine.js';

export interface CommandIO {
  stdout(text: string): void;
  stderr(text: string): void;
  stdin: AsyncIterable<Uint8Array | string>;
}
const VIDEO_FLAGS = [
  '--topic',
  '--materials',
  '--voice',
  '--voice-id',
  '--language',
  '--kokoro-model-dir',
  '--chatterbox-model-dir',
  '--voice-sample',
  '--budget-usd',
  '--plan',
  '--capture-script',
  '--music',
  '--aspect',
  '--reviewer',
  '--title',
  '--audience',
  '--job',
  '--writer',
  '--tone',
  '--url',
  '--goal',
  '--target-seconds',
  '--brand-color',
  '--brand-name',
  '--crew',
  '--crew-budget-usd',
  '--checkpoint',
  '--feedback',
  '--house-style',
  '--queue',
  '--output',
  '--max',
];
const help = `TutorialX foundation commands\n\n\
tutorialx init [--input FILE] [--json]\n\
tutorialx capabilities [--json]\n\
tutorialx schema NAME [--json]\n\
tutorialx job create --input FILE --idempotency-key SHA256 [--json]\n\
tutorialx job inspect|context|submission|list|submit [--input FILE] [--json]\n\
tutorialx source create|inspect|list --input FILE [--json]\n\
tutorialx action --input REQUEST.json [--json]\n\
tutorialx mcp serve [--workspace DIRECTORY] [--role ROLE]   (optional stdio MCP server)\n\n\
tutorialx worker run [--once|--watch] [--lease-ms N] [--stage-lease-ms N] [--workspace DIR]\n\n\
tutorialx video make --topic TEXT [--materials PATH[,PATH...]] [--checkpoint plan] [--crew auto|anthropic|claude-cli]\n\
    [--crew-budget-usd N] [--house-style FILE] [other video options]   (one request -> finished video, full crew)\n\
tutorialx video approve [--feedback TEXT] [--workspace DIR]   (accept a storyboard made with --checkpoint plan)\n\
tutorialx video revise --feedback TEXT [--workspace DIR]   (change a video in your own words)\n\
tutorialx video autopilot --queue FILE --output DIR [--max N]   (work through a list of topics; safe for cron)\n\
tutorialx video create --topic TEXT [--materials PATH[,PATH...]] [--voice espeak-ng|kokoro|chatterbox|google|ashraful]\n\
    [--workspace DIR] [--title T] [--audience A] [--tone friendly|professional|technical|energetic]\n\
    [--writer auto|offline|anthropic|claude-cli|command:PROGRAM ARGS] [--no-editorial-review]\n\
    [--url URL [--goal TEXT] [--capture-interactions]] [--target-seconds N] [--plan FILE] [--capture-script FILE]\n\
    [--music FILE|auto] [--aspect auto|landscape|portrait|both] [--reviewer local|external]\n\
    [--brand-color #RRGGBB] [--brand-name NAME] [--voice-id ID] [--language TAG]\n\
    [--kokoro-model-dir DIR] [--chatterbox-model-dir DIR] [--voice-sample WAV] [--budget-usd N]   (topic, materials, or a URL -> checked MP4 package)\n\
tutorialx video finish --job JOB_ID [--workspace DIR]   (after an external review)\n\n\
Use --input - for bounded JSON stdin, --workspace DIRECTORY to select a workspace,\n\
--expected-revision NUMBER and --idempotency-key SHA256 for mutations.\n\
All commands are noninteractive. JSON mode writes exactly one response to stdout.\n`;

async function readBounded(input: AsyncIterable<Uint8Array | string>): Promise<string> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of input) {
    const buffer = Buffer.from(chunk);
    length += buffer.length;
    if (length > MAX_REQUEST_BYTES) throw new Error('Input exceeds the maximum byte limit.');
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function loadInput(path: string, io: CommandIO) {
  if (path === '-') return JSON.parse(await readBounded(io.stdin));
  const handle = await open(path, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_REQUEST_BYTES)
      throw new Error('Input must be a regular JSON file within the byte limit.');
    return JSON.parse(await readBounded(handle.createReadStream({ autoClose: false })));
  } finally {
    await handle.close();
  }
}

export function renderHumanResponse(response: ActionResponse): string {
  const first =
    response.status === 'error'
      ? `${response.error.code}: ${response.error.message}`
      : response.status === 'waiting'
        ? `${response.code}: waiting for ${response.reason}`
        : response.status === 'accepted'
          ? `Accepted operation ${response.operationId}`
          : 'OK';
  const data = response.status === 'error' ? response.error.details : response.data;
  const actions = response.nextActions
    .map((action) => `Next: ${action.action} — ${action.description}`)
    .join('\n');
  return `${first}\n${JSON.stringify(data, null, 2)}\n${actions ? `${actions}\n` : ''}`;
}

/** CLI uses exactly the same request validator, authority and response as other transports. */
export async function runCommand(
  argv: readonly string[],
  io: CommandIO,
  cwd = process.cwd(),
): Promise<number> {
  const jsonMode = argv.includes('--json');
  if (argv[0] === 'mcp') {
    const roles = ['researcher', 'writer-director', 'reviewer', 'repair'] as const;
    const roleIndex = argv.indexOf('--role');
    const role = roleIndex >= 0 ? argv[roleIndex + 1] : undefined;
    const workspaceIndex = argv.indexOf('--workspace');
    if (argv[1] !== 'serve' || (roleIndex >= 0 && !roles.some((candidate) => candidate === role))) {
      io.stderr(
        'Usage: tutorialx mcp serve [--workspace DIRECTORY] [--role researcher|writer-director|reviewer|repair]\n',
      );
      return ERROR_EXIT_CODES.INVALID_INPUT;
    }
    const server = createMcpServer({
      projectDirectory: resolve(cwd, workspaceIndex >= 0 ? (argv[workspaceIndex + 1] ?? '.') : '.'),
      ...(role ? { role: role as (typeof roles)[number] } : {}),
    });
    await server.serve(io.stdin, io.stdout);
    return 0;
  }
  let response: ActionResponse;
  try {
    if (argv.includes('--help') || argv.includes('-h') || argv.length === 0) {
      if (!jsonMode) {
        io.stdout(help);
        return 0;
      }
    }
    const flags = new Map<string, string>();
    const words: string[] = [];
    for (let index = 0; index < argv.length; index++) {
      const argument = argv[index]!;
      if (['--json', '--non-interactive', '--help', '-h'].includes(argument)) continue;
      if (
        ['--once', '--watch', '--no-editorial-review', '--capture-interactions'].includes(argument)
      ) {
        flags.set(argument, 'true');
        continue;
      }
      if (!argument.startsWith('-')) {
        words.push(argument);
        continue;
      }
      if (
        ![
          '--input',
          '--workspace',
          '--expected-revision',
          '--idempotency-key',
          '--request-id',
          '--lease-ms',
          '--stage-lease-ms',
          ...VIDEO_FLAGS,
        ].includes(argument)
      )
        throw new Error(`Unknown option ${argument.slice(0, 100)}.`);
      const value = argv[++index];
      if (!value || value.startsWith('--') || flags.has(argument))
        throw new Error(`Supply one value for ${argument}.`);
      flags.set(argument, value);
    }
    const projectDirectory = resolve(cwd, flags.get('--workspace') ?? '.');
    if (words[0] === 'worker') {
      if (words[1] !== 'run' || words.length !== 2)
        throw new Error('Use: tutorialx worker run [--once|--watch].');
      if (flags.has('--once') && flags.has('--watch')) throw new Error('Choose --once or --watch.');
      const stop = new AbortController();
      const interrupt = () => stop.abort();
      process.once('SIGINT', interrupt);
      process.once('SIGTERM', interrupt);
      try {
        const summary = await runWorker(
          {
            projectDirectory,
            log: (line) => io.stderr(`${line}\n`),
            ...(flags.has('--lease-ms') ? { leaseMs: Number(flags.get('--lease-ms')) } : {}),
            ...(flags.has('--stage-lease-ms')
              ? { stageLeaseMs: Number(flags.get('--stage-lease-ms')) }
              : {}),
          },
          flags.has('--watch') ? 'watch' : 'once',
          stop.signal,
        );
        io.stdout(
          jsonMode
            ? `${JSON.stringify({ apiVersion: 1, status: 'ok', data: summary })}\n`
            : `Worker finished. Handled ${summary.handled.length} request(s).\n${summary.handled.map((item) => `  ${item.jobId} ${item.request}: ${item.outcome}`).join('\n')}\n`,
        );
        return summary.handled.some((item) => item.outcome === 'failed') ? 1 : 0;
      } finally {
        process.off('SIGINT', interrupt);
        process.off('SIGTERM', interrupt);
      }
    }
    if (words[0] === 'video') {
      const log = (line: string) => io.stderr(`${line}\n`);
      if (words[1] === 'finish') {
        const jobId = flags.get('--job');
        if (!jobId) throw new Error('Pass --job JOB_ID.');
        const summary = await finishVideo({ workspace: projectDirectory, jobId, log });
        io.stdout(`${JSON.stringify({ apiVersion: 1, status: 'ok', data: summary })}\n`);
        return summary.handled.some((item) => item.outcome === 'failed') ? 1 : 0;
      }
      const crewOptions = async () => {
        const budget = flags.get('--crew-budget-usd');
        if (budget !== undefined && !(Number(budget) > 0))
          throw new Error('--crew-budget-usd must be a positive number.');
        return {
          log,
          ...(flags.has('--crew') ? { crew: flags.get('--crew')! } : {}),
          ...(budget !== undefined ? { crewBudgetUsd: Number(budget) } : {}),
        };
      };
      const report = (result: MakeVideoResult) => {
        io.stdout(
          jsonMode
            ? `${JSON.stringify({ apiVersion: 1, status: 'ok', data: result })}\n`
            : `${result.understood ? `${result.understood}\n` : ''}${result.message}\n${result.deliverables.map((path) => `  ${path}\n`).join('')}Read this first: ${result.overview}\n`,
        );
        // Waiting for approval is the expected end of a checkpoint run.
        return result.status === 'finished' || (result.status === 'waiting' && !result.jobId)
          ? 0
          : 1;
      };
      if (words.length !== 2) throw new Error('Use one video subcommand.');
      if (words[1] === 'approve' || words[1] === 'revise') {
        const feedback = flags.get('--feedback');
        const shared = { workspace: projectDirectory, ...(await crewOptions()) };
        if (words[1] === 'approve')
          return report(await approveVideo({ ...shared, ...(feedback ? { feedback } : {}) }));
        if (!feedback) throw new Error('Pass --feedback "what to change".');
        return report(
          await reviseVideo({
            ...shared,
            feedback,
            checkpoint: flags.get('--checkpoint') === 'plan',
          }),
        );
      }
      if (words[1] === 'autopilot') {
        const queue = flags.get('--queue');
        const output = flags.get('--output');
        if (!queue || !output) throw new Error('Pass --queue FILE and --output DIR.');
        const max = Number(flags.get('--max') ?? 1);
        if (!Number.isInteger(max) || max < 1) throw new Error('--max must be a whole number.');
        const summary = await runAutopilot({
          queue: resolve(cwd, queue),
          output: resolve(cwd, output),
          max,
          ...(await crewOptions()),
          ...(flags.has('--house-style')
            ? { houseStyle: await readFile(resolve(cwd, flags.get('--house-style')!), 'utf8') }
            : {}),
          ...(flags.has('--brand-color') ? { brandColor: flags.get('--brand-color')! } : {}),
          ...(flags.has('--brand-name') ? { brandName: flags.get('--brand-name')! } : {}),
        });
        io.stdout(
          jsonMode
            ? `${JSON.stringify({ apiVersion: 1, status: 'ok', data: summary })}\n`
            : `Finished ${summary.finished.length}, failed ${summary.failed.length}, still waiting ${summary.remaining}.\n${summary.index}\n`,
        );
        return summary.failed.length ? 1 : 0;
      }
      if (words[1] !== 'create' && words[1] !== 'make')
        throw new Error('Use: tutorialx video make|approve|revise|autopilot|create|finish.');
      const topic = flags.get('--topic');
      if (!topic) throw new Error('Pass --topic TEXT.');
      const voice = flags.get('--voice')?.toLowerCase();
      const voices = ['espeak-ng', 'kokoro', 'chatterbox', 'google', ...Object.keys(NAMED_VOICES)];
      if (voice !== undefined && !voices.includes(voice))
        throw new Error(`--voice must be one of: ${voices.join(', ')}.`);
      const aspect = flags.get('--aspect') ?? 'auto';
      if (!['auto', 'landscape', 'portrait', 'both'].includes(aspect))
        throw new Error('--aspect must be auto, landscape, portrait, or both.');
      const reviewer = flags.get('--reviewer') ?? 'local';
      if (!['local', 'external'].includes(reviewer))
        throw new Error('--reviewer must be local or external.');
      const optional = <K extends string, V = string>(
        key: K,
        flag: string,
        map: (value: string) => V = (value) => value as unknown as V,
      ) => (flags.has(flag) ? { [key]: map(flags.get(flag)!) } : {});
      const settings: VideoCreateOptions = {
        workspace: projectDirectory,
        topic,
        materials: (flags.get('--materials') ?? '')
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean)
          .map((item) => resolve(cwd, item)),
        ...(voice ? { voice: voice as VideoVoice } : {}),
        aspect: aspect as 'auto' | 'landscape' | 'portrait' | 'both',
        reviewer: reviewer as 'local' | 'external',
        log,
        ...optional('title', '--title'),
        ...optional('audience', '--audience'),
        ...optional('voiceId', '--voice-id'),
        ...optional('language', '--language'),
        ...optional('kokoroModelDir', '--kokoro-model-dir', (value) => resolve(cwd, value)),
        ...optional('chatterboxModelDir', '--chatterbox-model-dir', (value) => resolve(cwd, value)),
        ...optional('voiceSample', '--voice-sample', (value) => resolve(cwd, value)),
        ...optional('budgetUsd', '--budget-usd', Number),
        ...optional('planFile', '--plan', (value) => resolve(cwd, value)),
        ...optional('captureScript', '--capture-script', (value) => resolve(cwd, value)),
        ...optional('music', '--music', (value) =>
          value === 'auto' ? value : resolve(cwd, value),
        ),
        ...optional('writer', '--writer'),
        ...optional('tone', '--tone'),
        ...optional('url', '--url'),
        ...optional('goal', '--goal'),
        ...optional('targetSeconds', '--target-seconds', Number),
        ...optional('brandColor', '--brand-color'),
        ...optional('brandName', '--brand-name'),
        ...(flags.has('--no-editorial-review') ? { editorialReview: false } : {}),
        ...(flags.has('--capture-interactions') ? { captureInteractions: true } : {}),
      };
      if (words[1] === 'make') {
        for (const flag of ['--plan', '--writer', '--reviewer'])
          if (flags.has(flag)) throw new Error(`${flag} belongs to "video create".`);
        const checkpoint = flags.get('--checkpoint');
        if (checkpoint !== undefined && checkpoint !== 'plan')
          throw new Error('--checkpoint must be plan.');
        return report(
          await makeVideo({
            ...settings,
            ...(await crewOptions()),
            checkpoint: checkpoint === 'plan',
            ...(flags.has('--house-style')
              ? { houseStyle: await readFile(resolve(cwd, flags.get('--house-style')!), 'utf8') }
              : {}),
          }),
        );
      }
      const result = await createVideo(settings);
      io.stdout(
        jsonMode
          ? `${JSON.stringify({ apiVersion: 1, status: 'ok', data: result })}\n`
          : `${result.message}\n${result.packages.map((item) => `  ${item.variantId}: ${item.video}`).join('\n')}${result.packages.length ? '\n' : ''}Job ${result.jobId}\nWorkspace ${result.workspace}\n`,
      );
      return result.status === 'finished' || result.status === 'review-needed' ? 0 : 1;
    }
    const service = createActionService({
      projectDirectory,
      authority: {
        actorId: 'local_operator',
        actions: ['*'],
        roles: ['researcher', 'writer-director', 'reviewer', 'repair'],
        principalRole: 'operator',
      },
    });
    const input = flags.has('--input') ? await loadInput(flags.get('--input')!, io) : {};
    if (words[0] === 'action') {
      if (words.length !== 1)
        throw new Error('The action command accepts one JSON request envelope.');
      response = await service.execute(input);
    } else {
      let action = words[0] ?? 'capabilities';
      let params = input;
      if (action === 'init') action = 'workspace.init';
      else if (
        ['job', 'source', 'workspace', 'plan', 'artifact', 'skill', 'batch', 'worker'].includes(
          action,
        )
      ) {
        if (!words[1]) throw new Error(`Select a ${action} subcommand.`);
        action = `${action}.${words[1]}`;
        if (words[2] && ['job.inspect', 'job.context'].includes(action))
          params = { ...input, jobId: words[2] };
        else if (words.length > 2) throw new Error('Pass command parameters through --input.');
      } else if (action === 'schema' && words[1]) params = { name: words[1] };
      else if (words.length > 1) throw new Error('Unexpected positional arguments.');
      const expectedRevision = flags.has('--expected-revision')
        ? Number(flags.get('--expected-revision'))
        : null;
      if (
        expectedRevision !== null &&
        (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1)
      )
        throw new Error('Expected revision must be a positive integer.');
      const idempotencyKey = flags.get('--idempotency-key') ?? null;
      if (idempotencyKey !== null && !digestSchema.safeParse(idempotencyKey).success)
        throw new Error('Idempotency key must be a SHA-256 hexadecimal digest.');
      response = await service.execute({
        apiVersion: 1,
        requestId: flags.get('--request-id') ?? `request_${randomUUID().replaceAll('-', '')}`,
        action,
        params,
        expectedRevision,
        idempotencyKey,
      });
    }
  } catch (error) {
    response = {
      apiVersion: 1,
      requestId: `request_${randomUUID().replaceAll('-', '')}`,
      status: 'error',
      error: {
        code: 'INVALID_INPUT',
        message:
          error instanceof SyntaxError
            ? 'Input must contain valid JSON.'
            : error instanceof Error && !('code' in error)
              ? error.message.slice(0, 1000)
              : 'Input could not be read.',
        retryable: false,
        details: {},
      },
      nextActions: [
        {
          action: 'capabilities',
          description: 'Discover implemented commands and schemas.',
          params: {},
          needsOperator: false,
        },
      ],
    };
  }
  io.stdout(jsonMode ? `${JSON.stringify(response)}\n` : renderHumanResponse(response));
  return actionExitCode(response);
}
