import type { JsonObject } from '@tutorialx/contracts';

/*
 * Capture-script discovery: open a page once (read-only), read its headings, same-origin
 * navigation links and search box, and propose a bounded, non-mutating capture script. Nothing is
 * submitted, no credentials are typed, and only the target origin is used. The proposal still goes
 * through the normal plan approval, origin allow-list and capture assertions.
 */

export interface DiscoveredPage {
  url: string;
  title: string;
  headings: { level: number; text: string }[];
  links: { name: string; href: string; region: 'nav' | 'header' | 'main' }[];
  search: { name: string } | null;
  text: string;
}

export interface DiscoverOptions {
  url: string;
  executablePath?: string;
  timeoutMs?: number;
}

const UNSAFE_LINK =
  /log\s?out|sign\s?out|log\s?in|sign\s?in|delete|remove|unsubscribe|checkout|\bbuy\b|\bcart\b|\bpay|admin|wp-login|cancel|reset|account|password|register|sign\s?up/i;

async function launch(options: DiscoverOptions) {
  const playwright = await import('playwright');
  const executablePath = options.executablePath ?? (process.env.TUTORIALX_CHROMIUM || undefined);
  return playwright.chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
  });
}

async function readPage(page: import('playwright').Page, url: string): Promise<DiscoveredPage> {
  await page.goto(url, { waitUntil: 'load' });
  return page.evaluate(() => {
    const clean = (value: string | null | undefined) =>
      (value ?? '').replaceAll(/\s+/g, ' ').trim();
    const headings = [...document.querySelectorAll('h1,h2,h3')]
      .map((node) => ({ level: Number(node.tagName.slice(1)), text: clean(node.textContent) }))
      .filter((heading) => heading.text.length > 0 && heading.text.length <= 120)
      .slice(0, 30);
    const links = [...document.querySelectorAll('a[href]')]
      .map((node) => {
        const anchor = node as HTMLAnchorElement;
        const region = anchor.closest('nav') ? 'nav' : anchor.closest('header') ? 'header' : 'main';
        return {
          name: clean(anchor.getAttribute('aria-label') || anchor.textContent),
          href: anchor.href,
          region: region as 'nav' | 'header' | 'main',
        };
      })
      .filter((link) => link.name.length > 0 && link.name.length <= 60)
      .slice(0, 80);
    const searchNode = document.querySelector('input[type=search],[role=searchbox]');
    const searchName = searchNode
      ? clean(
          searchNode.getAttribute('aria-label') ||
            (searchNode as HTMLInputElement).placeholder ||
            (searchNode.id
              ? document.querySelector(`label[for="${searchNode.id}"]`)?.textContent
              : '') ||
            '',
        )
      : '';
    return {
      url: location.href,
      title: clean(document.title),
      headings,
      links,
      search: searchNode ? { name: searchName } : null,
      text: clean(document.body?.innerText).slice(0, 6000),
    };
  });
}

export async function discoverPage(options: DiscoverOptions): Promise<DiscoveredPage> {
  const browser = await launch(options);
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(options.timeoutMs ?? 20_000);
    return await readPage(page, options.url);
  } finally {
    await browser.close();
  }
}

export interface DerivedCaptureScript {
  script: JsonObject;
  /** Page facts that become research evidence for the writer. */
  pages: { url: string; title: string; text: string }[];
  notes: string[];
}

const step = (
  id: string,
  action: string,
  description: string,
  expectedHeading: string,
  extra: JsonObject = {},
): JsonObject => ({
  id,
  action,
  description,
  expected: [{ kind: 'visible', locator: { by: 'role', role: 'heading', name: expectedHeading } }],
  ...extra,
});

const keywords = (goal: string) =>
  goal
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(
      (word) =>
        word.length > 3 && !/^(show|with|that|this|from|into|about|how|what|your)$/.test(word),
    );

/**
 * Propose a capture script from a URL and a goal. Bounded: at most `maxScenes` scenes, two linked
 * pages, no form submission, same origin only.
 */
export async function deriveCaptureScript(
  options: DiscoverOptions & {
    goal?: string;
    maxScenes?: number;
    /** Click links and type into a search box instead of navigating; needs mutation-target approval. */
    interactions?: boolean;
  },
): Promise<DerivedCaptureScript> {
  const origin = new URL(options.url).origin;
  if (!/^https?:$/.test(new URL(options.url).protocol))
    throw new Error('--url must be http or https.');
  const maxScenes = Math.max(1, Math.min(options.maxScenes ?? 5, 8));
  const goalWords = keywords(options.goal ?? '');
  const interactions = options.interactions === true;
  const browser = await launch(options);
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(options.timeoutMs ?? 20_000);
    const home = await readPage(page, options.url);
    const notes: string[] = [];
    const mainHeading =
      home.headings.find((heading) => heading.level === 1)?.text ??
      home.headings[0]?.text ??
      home.title;
    if (!mainHeading)
      throw new Error('The page has no heading or title to anchor the capture assertions.');
    const scenes: JsonObject[] = [];
    const pages = [{ url: home.url, title: home.title, text: home.text }];
    const home1 = { target: home.url };
    scenes.push({
      id: 'scene_auto_overview',
      title: home.title || mainHeading,
      narration: '',
      target: home1.target,
      steps: [
        step('step_open', 'navigate', `Open the ${home.title || 'page'}`, mainHeading, {
          url: home.url,
        }),
        step('step_look', 'observe', `Look at ${mainHeading}`, mainHeading),
      ],
    });
    // Sections: prefer headings that match the goal.
    const sections = home.headings
      .filter((heading) => heading.level >= 2 && heading.text !== mainHeading)
      .map((heading) => ({
        heading,
        score: goalWords.filter((word) => heading.text.toLowerCase().includes(word)).length,
      }))
      .sort((a, b) => b.score - a.score)
      .slice(0, Math.max(1, maxScenes - 1 - 2 - (home.search && interactions ? 1 : 0)))
      .map((item) => item.heading);
    for (const [index, heading] of sections.entries())
      scenes.push({
        id: `scene_auto_section_${index + 1}`,
        title: heading.text,
        narration: '',
        target: home.url,
        steps: [
          step('step_open', 'navigate', `Open the ${home.title || 'page'}`, mainHeading, {
            url: home.url,
          }),
          step('step_scroll', 'scroll', `Scroll to ${heading.text}`, heading.text, {
            locator: { by: 'role', role: 'heading', name: heading.text },
          }),
        ],
      });
    // Linked pages: same origin, navigation regions first, goal words break ties, unsafe names skipped.
    const seen = new Set<string>([home.url.split('#')[0]!]);
    const candidates = home.links
      .filter(
        (link) =>
          link.href.startsWith(origin) &&
          !link.href.includes('#') &&
          !UNSAFE_LINK.test(`${link.name} ${link.href}`),
      )
      .map((link) => ({
        link,
        score:
          (link.region === 'main' ? 0 : 2) +
          goalWords.filter((word) => link.name.toLowerCase().includes(word)).length * 3,
      }))
      .sort((a, b) => b.score - a.score);
    let linked = 0;
    for (const { link } of candidates) {
      if (linked >= 2 || scenes.length >= maxScenes) break;
      const key = link.href.split('#')[0]!;
      if (seen.has(key)) continue;
      seen.add(key);
      let destination: DiscoveredPage;
      try {
        destination = await readPage(page, link.href);
      } catch {
        continue;
      }
      if (new URL(destination.url).origin !== origin) continue;
      const heading =
        destination.headings.find((item) => item.level === 1)?.text ??
        destination.headings[0]?.text ??
        destination.title;
      if (!heading) continue;
      linked++;
      pages.push({ url: destination.url, title: destination.title, text: destination.text });
      scenes.push({
        id: `scene_auto_link_${linked}`,
        title: link.name,
        narration: '',
        target: home.url,
        steps: [
          step('step_open', 'navigate', `Open the ${home.title || 'page'}`, mainHeading, {
            url: home.url,
          }),
          interactions
            ? step('step_click', 'click', `Click ${link.name}`, heading, {
                locator: { by: 'role', role: 'link', name: link.name },
              })
            : step('step_go', 'navigate', `Open ${link.name}`, heading, { url: destination.url }),
          step('step_look', 'observe', `Look at ${heading}`, heading),
        ],
      });
    }
    if (interactions && home.search && scenes.length < maxScenes) {
      const term = goalWords[0] ?? 'example';
      const name = home.search.name;
      scenes.push({
        id: 'scene_auto_search',
        title: 'Search',
        narration: '',
        target: home.url,
        steps: [
          step('step_open', 'navigate', `Open the ${home.title || 'page'}`, mainHeading, {
            url: home.url,
          }),
          {
            id: 'step_type',
            action: 'fill',
            description: `Type ${term} into the search box`,
            locator: { by: 'role', role: 'searchbox', name },
            value: term,
            expected: [{ kind: 'visible', locator: { by: 'role', role: 'searchbox', name } }],
          },
        ],
      });
    }
    notes.push(
      interactions
        ? `Derived ${scenes.length} capture scene(s) from ${home.url} with interactions: clicks same-origin links and types into a search box without submitting. ${home.url} is a mutation target because clicks and typing need it. Only ${origin} is allowed.`
        : `Derived ${scenes.length} capture scene(s) from ${home.url}: read-only (navigate to same-origin pages, scroll to headings, observe). No clicks or typing. Only ${origin} is allowed.`,
    );
    return {
      script: {
        scenes: scenes.slice(0, maxScenes),
        ...(interactions ? { mutationTargets: [home.url] } : {}),
      } as unknown as JsonObject,
      pages,
      notes,
    };
  } finally {
    await browser.close();
  }
}
