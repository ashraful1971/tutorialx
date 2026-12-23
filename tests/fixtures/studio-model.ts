import type { ModelClient } from '@tutorialx/adapters';

/** A crew without a language model: every role gives a small, valid, scripted hand-off. */
export interface FakeCrew extends ModelClient {
  calls: { role: string; user: string }[];
}

const SCENES = [
  {
    id: 'opening',
    narration: 'A kettle switches itself off, and nothing inside it is watching the water.',
    phrase: 'switches itself off',
    text: 'CLICK',
  },
  {
    id: 'answer',
    narration: 'Steam reaches a small metal strip, the strip bends, and the switch opens.',
    phrase: 'the strip bends',
    text: 'THE STRIP BENDS',
  },
];

const design = (text: string, phrase: string, size = 200) => `===HTML===
<div class="word">${text}</div><div class="bar"></div>
===CSS===
.word{position:absolute;left:6%;top:20%;width:88%;font:800 ${size}px/1.1 var(--display);color:var(--text);animation:up .5s ease-out both}
.bar{position:absolute;left:6%;top:56%;width:88%;height:80px;background:var(--accent);transform-origin:left;animation:grow .8s ease-out var(--c-key) both}
@keyframes up{from{opacity:0;transform:translateY(40px)}to{opacity:1;transform:none}}
@keyframes grow{from{transform:scaleX(0)}to{transform:scaleX(1)}}
===CUES===
{"cues":[{"id":"key","phrase":"${phrase}"}],"sounds":[{"at":"key","kind":"pop"}]}`;

export interface FakeCrewOptions {
  aspect?: 'landscape' | 'portrait';
  /** Final reviews in order; the last one repeats. */
  finalReviews?: ('approve' | 'revise')[];
  /** Number of researched facts; research is skipped when left out. */
  facts?: number;
  order?: Record<string, unknown>;
  /** Overrides one role's answer; return null for the default. */
  answer?: (role: string, user: string, call: number) => string | null;
}

export function fakeCrew(options: FakeCrewOptions = {}): FakeCrew {
  const calls: FakeCrew['calls'] = [];
  const count = (role: string) => calls.filter((call) => call.role === role).length;
  const answers: Record<string, (user: string) => unknown> = {
    producer: () => ({
      title: 'How a kettle knows when to stop',
      format: 'explainer',
      aspect: options.aspect ?? 'landscape',
      targetSeconds: 12,
      audience: 'Curious people',
      viewerNeed: 'Understand the switch',
      coreMessage: 'Steam bends a metal strip that opens the switch.',
      takeaways: ['Steam does the work'],
      tone: 'plain',
      hookStrategy: 'Show the click',
      callToAction: null,
      mustInclude: [],
      mustAvoid: [],
      needsResearch: options.facts !== undefined,
      researchQuestions: options.facts === undefined ? [] : ['How does the switch work?'],
      musicMood: 'calm',
      successCriteria: ['Hooks', 'Explains the strip', 'Ends clearly'],
      assumptions: ['Landscape suits this.'],
    }),
    researcher: () => ({
      facts: Array.from({ length: options.facts ?? 0 }, (_, at) => ({
        id: `f${at + 1}`,
        claim: `Steam bends the strip, part ${at + 1}.`,
        quote: 'The strip bends in steam.',
        url: 'https://example.com/kettle',
        publisher: 'Example',
      })),
      gaps: [],
    }),
    'fact-checker': () => ({
      // The last fact does not survive the check.
      checks: Array.from({ length: options.facts ?? 0 }, (_, at) => ({
        id: `f${at + 1}`,
        verdict: at + 1 === options.facts ? 'unsupported' : 'supported',
        correctedClaim: null,
        reason: 'Read the page.',
      })),
    }),
    scriptwriter: (user) => ({
      tone: 'plain',
      thumbnailText: 'How a kettle stops',
      pronunciations: {},
      captureNarration: {},
      scenes: SCENES.map((scene, index) => ({
        id: scene.id,
        role: index === 0 ? 'hook' : 'summary',
        title: scene.text,
        narration: scene.narration,
        onScreen: { headline: scene.text, bullets: [] },
        visual: { kind: 'text' },
        evidenceIds: user.includes('evidence_fact_11')
          ? ['evidence_brief', 'evidence_fact_2', 'evidence_fact_11']
          : ['evidence_brief'],
        seconds: 5.5,
        transition: 'cut',
        callouts: [],
      })),
    }),
    'script-editor': () => ({ verdict: 'pass', issues: [] }),
    'visual-director': (user) => ({
      concept: 'Big words and one bar',
      palette: {
        bg: '#F6F1E7',
        surface: '#FFFFFF',
        text: '#14202B',
        muted: '#4A5661',
        accent: user.includes('CHANGE REQUESTED') ? '#0B6E4F' : '#B3261E',
        accent2: '#1F4E79',
      },
      fonts: { display: 'TX Archivo', body: 'TX Archivo' },
      motif: 'A bar',
      motion: 'Calm',
      avoid: [],
      scenes: SCENES.map((scene) => ({
        sceneId: scene.id,
        shot: 'Wide',
        idea: `The words ${scene.text} over a bar`,
        why: 'Simple',
        onScreenText: [scene.text],
        beats: [{ phrase: scene.phrase, action: 'The bar grows' }],
        assetIds: [],
        transition: 'cut',
      })),
    }),
    'motion-designer': (user) => {
      const scene = SCENES.find((item) => user.includes(`(${item.id})`))!;
      const text = user.includes('NOTES TO ADDRESS') ? `${scene.text}!` : scene.text;
      return design(text, scene.phrase, user.includes('1080x1920') ? 130 : 200);
    },
    'art-critic': (user) => ({
      scenes: SCENES.filter((scene) => user.includes(scene.id)).map((scene) => ({
        sceneId: scene.id,
        score: 4,
        problems: [],
      })),
    }),
    'final-reviewer': () => {
      const list = options.finalReviews ?? ['approve'];
      const verdict = list[Math.min(count('final-reviewer'), list.length) - 1]!;
      return {
        scores: { hook: 4, clarity: 4, visuals: 4, pacing: 4, brief: 4 },
        criteria: ['Hooks', 'Explains the strip', 'Ends clearly'].map((criterion) => ({
          criterion,
          met: true,
          note: '',
        })),
        notes:
          verdict === 'revise'
            ? [
                {
                  sceneId: 'answer',
                  area: 'visual',
                  severity: 'must-fix',
                  problem: 'Too quiet.',
                  fix: 'Add emphasis.',
                },
              ]
            : [],
        verdict,
        summary: 'Looks right.',
      };
    },
    'post-supervisor': () => ({
      understood: 'Change the opening picture.',
      scenes: [{ sceneId: 'opening', narration: null, visualNote: 'Louder.', remove: false }],
      add: [],
      lookNote: null,
      music: null,
      cannotDo: [],
      ...options.order,
    }),
    publicist: () => ({
      titles: ['How a kettle knows when to stop', 'The strip inside your kettle'],
      description: 'A short look at the switch.',
      hashtags: ['#howitworks'],
    }),
  };
  const charters: [string, RegExp][] = [
    ['producer', /^You are the producer/],
    ['researcher', /^You are the researcher/],
    ['fact-checker', /^You are the fact checker/],
    ['scriptwriter', /^You are the (?:script ?writer|writer)/i],
    ['script-editor', /^You are the script editor/i],
    ['visual-director', /^You are the visual director/i],
    ['motion-designer', /^You are (?:the|a) (?:senior )?motion designer/i],
    ['art-critic', /^You are the art critic/],
    ['final-reviewer', /^You are the final reviewer/],
    ['post-supervisor', /^You are the post-production supervisor/],
    ['publicist', /^You write what accompanies/],
  ];
  return {
    label: 'fake crew',
    calls,
    async complete({ system, user }) {
      const role = charters.find(([, pattern]) => pattern.test(system))?.[0];
      if (!role) throw new Error(`No scripted answer for: ${system.slice(0, 80)}`);
      calls.push({ role, user });
      const value = options.answer?.(role, user, count(role)) ?? answers[role]!(user);
      return {
        text: typeof value === 'string' ? value : JSON.stringify(value),
        usage: {
          model: 'fake',
          inputTokens: 10,
          cachedTokens: 0,
          outputTokens: 10,
          costUsd: 0.01,
        },
      };
    },
  };
}
