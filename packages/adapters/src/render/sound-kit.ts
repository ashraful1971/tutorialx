/*
 * Royalty-free sound, synthesized from scratch: a mood-based music bed and a small set of motion
 * sound effects. Deterministic for the same input, so a re-render keeps the same soundtrack.
 */

const RATE = 48_000;

export type MusicMood = 'calm' | 'upbeat' | 'tech' | 'warm' | 'dramatic' | 'playful';
export type SoundEffectKind = 'whoosh' | 'pop' | 'tick' | 'rise' | 'impact' | 'shimmer';

function noise(seed: number) {
  let state = seed >>> 0 || 1;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 2_147_483_648 - 1;
  };
}

/** 16-bit stereo WAV with a soft limiter, so overlapping voices never wrap or clip hard. */
function wav(left: Float32Array, right: Float32Array): Buffer {
  const buffer = Buffer.alloc(44 + left.length * 4);
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(buffer.length - 8, 4);
  buffer.write('WAVEfmt ', 8);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(2, 22);
  buffer.writeUInt32LE(RATE, 24);
  buffer.writeUInt32LE(RATE * 4, 28);
  buffer.writeUInt16LE(4, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(left.length * 4, 40);
  for (let index = 0; index < left.length; index++) {
    buffer.writeInt16LE(Math.round(Math.tanh(left[index]!) * 32_000), 44 + index * 4);
    buffer.writeInt16LE(Math.round(Math.tanh(right[index]!) * 32_000), 46 + index * 4);
  }
  return buffer;
}

interface Score {
  bpm: number;
  /** Four chords as semitone offsets from A2 (110 Hz). */
  chords: number[][];
  drums: 0 | 1 | 2;
  pluck: number;
  pad: number;
}
const MOODS: Record<MusicMood, Score> = {
  calm: {
    bpm: 72,
    chords: [
      [3, 7, 10, 14],
      [8, 12, 15, 19],
      [0, 3, 7, 10],
      [10, 14, 17, 21],
    ],
    drums: 0,
    pluck: 0.25,
    pad: 0.8,
  },
  warm: {
    bpm: 84,
    chords: [
      [3, 7, 10, 14],
      [0, 3, 7, 10],
      [8, 12, 15, 19],
      [10, 14, 17, 20],
    ],
    drums: 1,
    pluck: 0.45,
    pad: 0.65,
  },
  upbeat: {
    bpm: 112,
    chords: [
      [3, 7, 10, 15],
      [10, 14, 17, 22],
      [0, 3, 7, 12],
      [8, 12, 15, 20],
    ],
    drums: 2,
    pluck: 0.7,
    pad: 0.45,
  },
  tech: {
    bpm: 104,
    chords: [
      [0, 3, 7, 10],
      [0, 3, 7, 14],
      [8, 12, 15, 19],
      [5, 8, 12, 15],
    ],
    drums: 2,
    pluck: 0.6,
    pad: 0.5,
  },
  dramatic: {
    bpm: 78,
    chords: [
      [0, 3, 7, 12],
      [8, 12, 15, 20],
      [5, 8, 12, 17],
      [7, 11, 14, 19],
    ],
    drums: 1,
    pluck: 0.3,
    pad: 0.85,
  },
  playful: {
    bpm: 120,
    chords: [
      [3, 7, 10, 15],
      [8, 12, 15, 20],
      [3, 7, 10, 17],
      [10, 14, 17, 22],
    ],
    drums: 1,
    pluck: 0.85,
    pad: 0.3,
  },
};
const pitch = (semitones: number) => 110 * 2 ** (semitones / 12);

/** A loopable bed of whole four-bar phrases, about a minute long. */
export function renderMusicBed(mood: MusicMood, minimumSeconds = 60): Buffer {
  const score = MOODS[mood];
  const beat = 60 / score.bpm;
  const phrase = beat * 16;
  const phrases = Math.max(2, Math.ceil(minimumSeconds / phrase));
  const length = Math.round(phrases * phrase * RATE);
  const left = new Float32Array(length);
  const right = new Float32Array(length);
  const random = noise(7);
  /** Notes wrap around the end so the loop point is seamless. */
  const add = (at: number, seconds: number, pan: number, voice: (t: number) => number) => {
    const start = Math.round(at * RATE);
    const count = Math.round(seconds * RATE);
    for (let index = 0; index < count; index++) {
      const value = voice(index / RATE);
      const target = (start + index) % length;
      left[target]! += value * (1 - pan);
      right[target]! += value * (1 + pan);
    }
  };
  const pattern = [0, 2, 1, 3, 2, 1, 3, 2];
  for (let part = 0; part < phrases; part++) {
    const full = part % 4 !== 0 || phrases < 4;
    for (const [bar, chord] of score.chords.entries()) {
      const at = part * phrase + bar * beat * 4;
      const span = beat * 4;
      for (const [voice, note] of chord.entries()) {
        const frequency = pitch(note + 12);
        add(at, span + 1.2, (voice - 1.5) * 0.25, (t) => {
          const envelope = Math.min(1, t / 0.9) * Math.min(1, Math.max(0, (span + 1.2 - t) / 1.2));
          return (
            0.05 *
            score.pad *
            envelope *
            (Math.sin(2 * Math.PI * frequency * t) +
              0.6 * Math.sin(2 * Math.PI * frequency * 1.003 * t + 1) +
              0.22 * Math.sin(4 * Math.PI * frequency * t))
          );
        });
      }
      const root = pitch(chord[0]! - 12 + (chord[0]! > 7 ? -0 : 0));
      add(at, span, 0, (t) => {
        const envelope = Math.min(1, t / 0.04) * Math.exp(-t * 0.5) * Math.min(1, (span - t) / 0.1);
        return 0.16 * envelope * Math.sin(2 * Math.PI * root * t);
      });
      for (let step = 0; step < 8; step++) {
        const note = pitch(chord[pattern[(step + part) % 8]!]! + 24);
        const level = 0.075 * score.pluck * (step % 2 ? 0.7 : 1);
        for (const [echo, gain] of [
          [0, 1],
          [beat * 0.75, 0.35],
        ] as const)
          add(at + step * beat * 0.5 + echo, 0.7, echo ? 0.5 : -0.25, (t) => {
            const envelope = Math.min(1, t / 0.004) * Math.exp(-t * 7);
            return (
              level *
              gain *
              envelope *
              (Math.sin(2 * Math.PI * note * t) +
                0.35 * Math.sin(6 * Math.PI * note * t) * Math.exp(-t * 14))
            );
          });
      }
      if (score.drums && full)
        for (let hit = 0; hit < 4; hit++) {
          if (score.drums === 2 || hit % 2 === 0)
            add(
              at + hit * beat,
              0.35,
              0,
              (t) =>
                0.3 *
                Math.exp(-t * 11) *
                Math.sin(2 * Math.PI * (48 * t + 6 * (1 - Math.exp(-t * 30)))),
            );
          let previous = 0;
          add(at + (hit + 0.5) * beat, 0.06, 0.3, (t) => {
            const value = random();
            const high = value - previous;
            previous = value;
            return 0.022 * Math.exp(-t * 60) * high;
          });
        }
    }
  }
  return wav(left, right);
}

const EFFECTS: Record<SoundEffectKind, { seconds: number; lead: number }> = {
  // `lead`: how long before the visual moment the sound starts, so its peak lands on it.
  whoosh: { seconds: 0.55, lead: 0.2 },
  pop: { seconds: 0.14, lead: 0 },
  tick: { seconds: 0.05, lead: 0 },
  rise: { seconds: 1, lead: 0.95 },
  impact: { seconds: 0.9, lead: 0 },
  shimmer: { seconds: 1.1, lead: 0 },
};

/** One stereo track, as long as the video, with every effect in place. */
export function renderSoundEffects(
  events: readonly { at: number; kind: SoundEffectKind }[],
  totalSeconds: number,
): Buffer {
  const length = Math.max(1, Math.round(totalSeconds * RATE));
  const left = new Float32Array(length);
  const right = new Float32Array(length);
  let last = -1;
  for (const [order, event] of [...events].sort((a, b) => a.at - b.at).entries()) {
    // Effects closer than this blur together and turn into noise.
    if (last >= 0 && event.at - last < 0.12) continue;
    last = event.at;
    const { seconds, lead } = EFFECTS[event.kind];
    const start = Math.round((event.at - lead) * RATE);
    const random = noise(order * 7919 + 13);
    let low = 0;
    let band = 0;
    const count = Math.round(seconds * RATE);
    for (let index = 0; index < count; index++) {
      const target = start + index;
      const t = index / RATE;
      const x = t / seconds;
      let value = 0;
      let pan = 0;
      if (event.kind === 'whoosh' || event.kind === 'rise') {
        const envelope =
          event.kind === 'whoosh'
            ? Math.sin(Math.PI * x ** 0.7) ** 2
            : x ** 2.4 * Math.min(1, (1 - x) * 25);
        const centre =
          event.kind === 'whoosh' ? 500 + 2200 * Math.sin(Math.PI * x) : 400 + 3200 * x * x;
        const factor = 2 * Math.sin((Math.PI * centre) / RATE);
        low += factor * band;
        band += factor * (random() - low - 0.7 * band);
        value = envelope * band * (event.kind === 'whoosh' ? 0.2 : 0.12);
        pan = event.kind === 'whoosh' ? (x - 0.5) * 1.1 : 0;
      } else if (event.kind === 'pop')
        value =
          0.17 *
          Math.min(1, t / 0.002) *
          Math.exp(-t * 38) *
          Math.sin(2 * Math.PI * (420 * t + 900 * t * t * 3));
      else if (event.kind === 'tick')
        value = 0.09 * Math.exp(-t * 130) * (Math.sin(2 * Math.PI * 2300 * t) + 0.3 * random());
      else if (event.kind === 'impact') {
        low += 0.06 * (random() - low);
        value =
          0.34 * Math.exp(-t * 6) * Math.sin(2 * Math.PI * (44 * t + 5 * (1 - Math.exp(-t * 22)))) +
          0.25 * Math.exp(-t * 16) * low;
      } else
        for (const [voice, note] of [1318.5, 1568, 1975.5, 2637].entries()) {
          const local = t - voice * 0.06;
          if (local > 0)
            value +=
              0.032 *
              Math.min(1, local / 0.004) *
              Math.exp(-local * 5) *
              Math.sin(2 * Math.PI * note * local);
        }
      if (target < 0 || target >= length) continue;
      left[target]! += value * (1 - pan);
      right[target]! += value * (1 + pan);
    }
  }
  return wav(left, right);
}
