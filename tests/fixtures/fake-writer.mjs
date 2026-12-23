// Stand-in for an LLM writer/reviewer: reads one AgentTask JSON on stdin, prints one JSON result.
// Usage: node fake-writer.mjs [good|bad|dirty]
import { readFileSync } from 'node:fs';

const mode = process.argv[2] ?? 'good';
const task = JSON.parse(readFileSync(0, 'utf8'));
const out = (value) => process.stdout.write(JSON.stringify(value));
if (mode === 'bad') out({ nonsense: true });
else if (task.role === 'reviewer') {
  const script = JSON.parse(task.objective.split('SCRIPT:\n')[1].split('\nEVIDENCE:')[0]);
  const target = script.find((scene) => scene.role === 'content') ?? script[0];
  out({
    verdict: 'revise',
    issues: [
      {
        sceneId: target.sceneId,
        problem: 'The opening is flat.',
        replacementNarration:
          mode === 'dirty'
            ? 'Visit https://example.com now for 9999 more.'
            : 'Here is the part that matters most. Watch how it works.',
      },
    ],
  });
} else {
  const input = JSON.parse(task.objective.split('INPUT:\n')[1].split('\nCorrect these')[0]);
  const first = (text) => (text.split(/(?<=[.!?])\s/)[0] ?? text).replace(/[#*`]/g, '').trim();
  const texts = input.evidence.filter((item) => item.id !== 'evidence_brief');
  const scenes = [
    {
      id: 'scene_hook',
      role: 'hook',
      title: input.title,
      narration: `Ever wondered about ${input.title.toLowerCase()}? Here is the short version.`,
      onScreen: { headline: input.title.slice(0, 60), bullets: [] },
      visual: { kind: 'text' },
      evidenceIds: ['evidence_brief'],
      seconds: 5,
      transition: 'fade',
      callouts: [],
    },
    ...texts.map((item, index) => ({
      id: `scene_part_${index + 1}`,
      role: 'content',
      title: `Part ${index + 1}`,
      narration: `Here is the key point. ${first(item.extract).slice(0, 200)}`,
      onScreen: { headline: `Part ${index + 1}`, bullets: [] },
      visual: { kind: 'text' },
      evidenceIds: [item.id],
      seconds: 6,
      transition: 'slide',
      callouts: [],
    })),
    {
      id: 'scene_summary',
      role: 'summary',
      title: 'Summary',
      narration: 'That was the short version. Thanks for watching.',
      onScreen: { headline: 'Recap', bullets: [] },
      visual: { kind: 'text' },
      evidenceIds: ['evidence_brief'],
      seconds: 5,
      transition: 'fade',
      callouts: [],
    },
  ];
  out({
    tone: 'friendly',
    thumbnailText: input.title.slice(0, 50),
    pronunciations: { Acme: 'Ack me' },
    captureNarration: Object.fromEntries(
      input.captureScenes.map((scene) => [scene.id, `Now ${scene.title.toLowerCase()}.`]),
    ),
    scenes,
  });
}
