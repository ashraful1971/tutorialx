import { existsSync } from 'node:fs';
import { chromium } from 'playwright';

const COMMON = [
  '/opt/pw-browsers/chromium',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
];

/** The browser to use: TUTORIALX_CHROMIUM, else Playwright's own, else one in a usual place. */
export function findChromium(): { path: string; configured: boolean } | null {
  const configured = process.env.TUTORIALX_CHROMIUM;
  if (configured) return existsSync(configured) ? { path: configured, configured: true } : null;
  const own = chromium.executablePath();
  if (existsSync(own)) return { path: own, configured: true };
  const path = COMMON.find((candidate) => existsSync(candidate));
  return path ? { path, configured: false } : null;
}
