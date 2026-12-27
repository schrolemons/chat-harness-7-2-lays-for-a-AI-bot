import { chromium } from 'playwright';
import { monitorExecutable } from '../src/owned-monitor-browser.mjs';

// Puppeteer Core needs an explicit path. Match managed and system installs.
export function testBrowser() {
  return process.env.TEST_LAUNCHER_BROWSER || monitorExecutable() || chromium.executablePath();
}

// Edge may relaunch under a different PID before Puppeteer attaches.
export function browserArgs() {
  return /msedge[.]exe$/i.test(testBrowser()) ? ['--edge-skip-compat-layer-relaunch'] : [];
}
