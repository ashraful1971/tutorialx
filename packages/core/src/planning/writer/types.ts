export interface WriterMaterial {
  /** Name inside the workspace `materials/` folder. */
  name: string;
  kind: 'image' | 'text' | 'file';
  evidenceId: string;
  /** Full text for text materials. */
  text?: string;
  /** Sidecar narration/caption the author wrote for an image. */
  caption?: string;
}

export interface WriterEvidenceItem {
  id: string;
  claim: string;
  extract: string;
}

export interface WriterCaptureScene {
  id: string;
  title: string;
  narration: string;
  steps: string[];
}

/** Everything a writer may use. Facts must come from `evidence`; nothing else is a source. */
export interface WriterInput {
  title: string;
  topic: string;
  audience: string;
  language: string;
  tone?: string | null;
  wordsPerSecond?: number;
  targetSeconds?: number | null;
  materials: WriterMaterial[];
  evidence: WriterEvidenceItem[];
  capture: WriterCaptureScene[];
}

export const stemOf = (name: string): string =>
  name
    .replace(/\.[^.]+$/, '')
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, '_')
    .replace(/^[^a-z]+/, '')
    .replace(/_+$/, '');
