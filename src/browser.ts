/**
 * Shared headless browser management for Depop, which has no usable API.
 *
 * Uses puppeteer-core with the stealth plugin to bypass TLS fingerprinting.
 * Requires system Chrome/Chromium installed.
 * Browser instance is lazy-initialized and shared across requests.
 */

import type { Browser, Page } from 'puppeteer-core';
import { existsSync } from 'fs';

let browser: Browser | null = null;
let launcher: any;

/** Loaded on first use, so none of it runs unless a marketplace that needs Chrome is on. */
async function loadLauncher(): Promise<any> {
  if (launcher) return launcher;
  const { default: puppeteerExtra } = (await import('puppeteer-extra')) as any;
  const { default: StealthPlugin } = (await import('puppeteer-extra-plugin-stealth')) as any;
  launcher = puppeteerExtra.default ?? puppeteerExtra;
  launcher.use(StealthPlugin());
  return launcher;
}

const CHROME_PATHS: Record<string, string[]> = {
  darwin: [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
  ],
  linux: [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium-browser',
    '/usr/bin/chromium',
  ],
  win32: [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  ],
};

export function findChrome(): string | null {
  const paths = CHROME_PATHS[process.platform] ?? [];
  for (const p of paths) {
    if (existsSync(p)) return p;
  }
  return null;
}

export async function getBrowser(): Promise<Browser> {
  if (browser && browser.connected) {
    return browser;
  }

  // In Docker/production, use PUPPETEER_EXECUTABLE_PATH. Fall back to local detection for dev.
  const executablePath = process.env.PUPPETEER_EXECUTABLE_PATH || findChrome();
  if (!executablePath) {
    throw new Error(
      'Chrome/Chromium not found. Set PUPPETEER_EXECUTABLE_PATH or install Google Chrome. ' +
      `Checked: ${(CHROME_PATHS[process.platform] ?? []).join(', ')}`
    );
  }

  browser = await (await loadLauncher()).launch({
    headless: true,
    executablePath,
    protocolTimeout: 60000,
    downloadBehavior: { policy: 'deny' },
    // Chrome's sandbox stays on: these pages are untrusted.
    args: [
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--disable-extensions',
      '--disable-background-networking',
      '--disable-software-rasterizer',
      '--js-flags=--max-old-space-size=256',
    ],
  }) as Browser;

  return browser;
}

export async function newPage(): Promise<Page> {
  const b = await getBrowser();
  const page = await b.newPage();
  await page.setViewport({ width: 1280, height: 800 });
  return page;
}

export async function closeBrowser(): Promise<void> {
  if (browser) {
    await browser.close().catch(() => {});
    browser = null;
  }
}

/**
 * Serialize browser-based scrapes. The browser is a process-wide singleton and
 * closeBrowser() closes it — so if two scrapes ran concurrently, one restarting
 * would yank the browser out from under the other. All scrapes run through this.
 */
let browserLock: Promise<void> = Promise.resolve();
export async function withBrowserLock<T>(fn: () => Promise<T>): Promise<T> {
  const prev = browserLock;
  let release!: () => void;
  browserLock = new Promise<void>((r) => { release = r; });
  await prev;
  try {
    return await fn();
  } finally {
    release();
  }
}

// Clean shutdown
process.on('exit', () => {
  if (browser) {
    browser.close().catch(() => {});
  }
});
