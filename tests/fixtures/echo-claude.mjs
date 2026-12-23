// Stand-in for `claude -p`: prompt on stdin, JSON (with chatter) on stdout.
import { readFileSync } from 'node:fs';

const prompt = readFileSync(0, 'utf8');
process.stdout.write(
  `Here you go:\n${JSON.stringify({ sawPrompt: prompt.includes('Say hi') && prompt.includes('OUTPUT JSON SCHEMA') })}\n`,
);
