import { copyFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { FinalReview, PublishingKit } from '@tutorialx/contracts';
import type { LedgerEntry } from './crew.js';
import type { Production } from './preproduction.js';
import { ROLES } from './roles.js';

const escape = (value: unknown) =>
  String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');

export interface OverviewInput {
  directory: string;
  production: Production;
  ledger: readonly LedgerEntry[];
  finalReviews: readonly FinalReview[];
  kit: PublishingKit | null;
  /** Path of the finished video relative to the page, once it exists. */
  video: string | null;
  workspace: string;
}

/** One page the owner can read in two minutes: what will be (or was) made, and why. */
export async function writeOverview(input: OverviewInput): Promise<string> {
  const { production, directory } = input;
  const { brief, script, treatment } = production;
  const images = join(directory, 'storyboard');
  await mkdir(images, { recursive: true });
  const previews = join(directory, 'previews');
  const variant = (await readdir(previews).catch(() => [] as string[])).sort()[0];
  const files = variant ? await readdir(join(previews, variant)) : [];
  const picture = new Map<string, string>();
  for (const scene of script.scenes) {
    // The last still of the accepted design is the one with the latest time.
    const last = files
      .filter((name) => name.startsWith(`${scene.id}.`))
      .sort(
        (a, b) =>
          Number(a.slice(scene.id.length + 1, -4)) - Number(b.slice(scene.id.length + 1, -4)),
      )
      .at(-1);
    if (!last) continue;
    await copyFile(join(previews, variant!, last), join(images, `${scene.id}.jpg`));
    picture.set(scene.id, `storyboard/${scene.id}.jpg`);
  }
  const list = (items: readonly string[]) =>
    items.length ? `<ul>${items.map((item) => `<li>${escape(item)}</li>`).join('')}</ul>` : '';
  const work = new Map<string, { calls: number; usd: number; tokens: number }>();
  for (const entry of input.ledger) {
    if (entry.reused) continue;
    const row = work.get(entry.role) ?? { calls: 0, usd: 0, tokens: 0 };
    row.calls += 1 + entry.corrections;
    row.usd += entry.costUsd ?? 0;
    row.tokens += entry.inputTokens + entry.cachedTokens + entry.outputTokens;
    work.set(entry.role, row);
  }
  const usd = [...work.values()].reduce((sum, row) => sum + row.usd, 0);
  const review = input.finalReviews.at(-1);
  const portrait = brief.aspect === 'portrait';
  const page = `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>${escape(brief.title)}</title>
<style>
body{margin:0 auto;max-width:1100px;padding:32px 20px;font:16px/1.5 system-ui,sans-serif;color:#1b1f24;background:#fff}
h1{margin:0 0 4px;font-size:30px;line-height:1.2}h2{margin:36px 0 10px;font-size:20px}p{margin:6px 0}
.muted{color:#59626d}video{width:100%;max-height:75vh;background:#111;margin:16px 0}
.scenes{display:grid;grid-template-columns:repeat(auto-fill,minmax(${portrait ? 200 : 320}px,1fr));gap:22px}
.scenes img{width:100%;display:block;border:1px solid #d6dbe1}.scenes b{display:block;margin-top:8px}
code{background:#eef1f4;padding:2px 6px;overflow-wrap:anywhere}td,th{text-align:left;padding:4px 18px 4px 0}
</style>
<h1>${escape(brief.title)}</h1>
<p class="muted">${escape(brief.format)}, ${escape(brief.aspect)}, about ${brief.targetSeconds} s, version ${production.version}</p>
${input.video ? `<video controls src="${escape(input.video)}"></video>` : ''}
<h2>What this video does</h2>
<p><strong>For:</strong> ${escape(brief.audience)}</p>
<p><strong>Message:</strong> ${escape(brief.coreMessage)}</p>
<p><strong>Look:</strong> ${escape(treatment.concept)}</p>
${brief.assumptions.length ? `<h2>Choices made for you</h2>${list(brief.assumptions)}` : ''}
${production.notes.length ? `<h2>Worth knowing</h2>${list(production.notes)}` : ''}
${
  review
    ? `<h2>Final review</h2><p>${escape(review.summary)}</p>${list(review.criteria.map((item) => `${item.met ? 'Met' : 'Not met'}: ${item.criterion}`))}<p class="muted">Judged from still frames, timings and the script. Nobody has listened to the audio or watched the motion.</p>`
    : ''
}
<h2>Scenes</h2>
<div class="scenes">${script.scenes
    .map(
      (scene, index) =>
        `<div>${picture.has(scene.id) ? `<img src="${escape(picture.get(scene.id))}" alt="">` : ''}<b>${index + 1}. ${escape(scene.title)}</b><p>${escape(scene.narration)}</p></div>`,
    )
    .join('')}</div>
${production.research?.facts.length ? `<h2>Sources</h2><ul>${production.research.facts.map((fact) => `<li>${escape(fact.claim)} <a href="${escape(fact.url)}">${escape(fact.publisher)}</a></li>`).join('')}</ul>` : ''}
${input.kit ? `<h2>For the upload</h2>${list(input.kit.titles)}<p>${escape(input.kit.description).replaceAll('\n', '<br>')}</p><p>${escape(input.kit.hashtags.join(' '))}</p>` : ''}
<h2>${input.video ? 'To change something' : 'Next step'}</h2>
${
  input.video
    ? `<p>Say it in your own words. Only the scenes it affects are redone.</p><p><code>tutorialx video revise --workspace ${escape(input.workspace)} --feedback "..."</code></p>`
    : `<p><code>tutorialx video approve --workspace ${escape(input.workspace)}</code> or add <code>--feedback "..."</code> with your changes.</p>`
}
<h2>Crew</h2>
<table><tr><th>Role</th><th>Decides</th><th>Calls</th><th>Tokens</th></tr>${[...work]
    .map(
      ([id, row]) =>
        `<tr><td>${escape(ROLES[id as keyof typeof ROLES].title)}</td><td>${escape(ROLES[id as keyof typeof ROLES].owns)}</td><td>${row.calls}</td><td>${row.tokens.toLocaleString('en-US')}</td></tr>`,
    )
    .join('')}</table>
<p class="muted">Model use at list price: about $${usd.toFixed(2)}.</p>
</html>
`;
  const path = join(directory, 'overview.html');
  await writeFile(path, page);
  return path;
}

/** Everything spent on this workspace so far, across runs. */
export async function readLedger(directory: string): Promise<LedgerEntry[]> {
  const text = await readFile(join(directory, 'ledger.jsonl'), 'utf8').catch(() => '');
  return text
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as LedgerEntry);
}
