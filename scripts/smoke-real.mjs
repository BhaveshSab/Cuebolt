import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const modulePath = process.env.PLAYWRIGHT_MODULE || 'playwright';
const specifier = modulePath.startsWith('/') || /^[A-Za-z]:[\\/]/.test(modulePath)
  ? pathToFileURL(modulePath).href
  : modulePath;
const { chromium } = await import(specifier);

const baseURL = process.env.SMOKE_BASE_URL || 'http://127.0.0.1:3000';
const capture = process.argv.includes('--capture');
const artifactDir = process.env.SMOKE_ARTIFACT_DIR ? resolve(process.env.SMOKE_ARTIFACT_DIR) : null;
if (artifactDir) await mkdir(artifactDir, { recursive: true });

const args = ['--no-sandbox'];
if (capture) {
  args.push(
    '--use-fake-ui-for-media-stream',
    '--use-fake-device-for-media-stream',
    '--auto-select-desktop-capture-source=Entire screen',
  );
}
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || undefined,
  headless: process.env.HEADLESS !== '0',
  args,
});
const context = await browser.newContext({
  viewport: { width: 1440, height: 1000 },
  permissions: capture ? ['microphone'] : [],
});
const page = await context.newPage();
const errors = [];
page.on('pageerror', (error) => errors.push(`pageerror: ${error.message}`));
page.on('console', (message) => { if (message.type() === 'error') errors.push(`console: ${message.text()}`); });

const connectionDiagnostics = async () => {
  const status = (await page.locator('.real-status-pill').textContent().catch(() => ''))?.trim() ?? '';
  const detail = (await page.locator('.real-detail').textContent().catch(() => ''))?.trim() ?? '';
  const banner = (await page.locator('.error-banner').allTextContents()).join(' | ').trim();
  const events = (await page.locator('.real-event-list').textContent().catch(() => ''))?.trim() ?? '';
  return [`status: ${status || '(missing)'}`, `detail: ${detail || '(none)'}`, `error banner: ${banner || '(none)'}`, `events: ${events || '(none)'}`, `browser errors: ${errors.join(' | ') || '(none)'}`].join('\n');
};

try {
  await page.goto(baseURL, { waitUntil: 'networkidle' });
  await page.getByRole('button', { name: /Real agent/ }).click();
  await page.locator('.host-dot.online').waitFor({ timeout: 10_000 });
  const mode = await page.locator('.real-mode-banner strong').textContent();
  assert.match(mode ?? '', /DRY RUN/, 'This smoke script refuses to submit instructions to a live host');

  if (process.env.SMOKE_PAIRING_CODE) {
    await page.locator('input[type="password"]').fill(process.env.SMOKE_PAIRING_CODE);
  }
  await page.getByRole('button', { name: capture ? 'Share screen + mic' : 'Connect dry-run' }).click();
  try {
    await page.waitForFunction((expectCapture) => {
      const status = document.querySelector('.real-status-pill')?.textContent?.toLowerCase() ?? '';
      const errorBanner = document.querySelector('.error-banner')?.textContent?.trim() ?? '';
      return status.includes(expectCapture ? 'capturing' : 'connected') || status.includes('error') || errorBanner.length > 0;
    }, capture, { timeout: 35_000 });
  } catch (error) {
    throw new Error(`Browser connection did not complete within 35 seconds.\n${await connectionDiagnostics()}\nOriginal error: ${error instanceof Error ? error.message : String(error)}`);
  }

  const status = (await page.locator('.real-status-pill').textContent())?.trim();
  const errorBanner = (await page.locator('.error-banner').allTextContents()).join(' | ').trim();
  if (status?.toLowerCase().includes('error') || errorBanner) {
    throw new Error(`Browser connection failed.\n${await connectionDiagnostics()}`);
  }

  if (capture) {
    await page.waitForFunction(() => {
      const values = [...document.querySelectorAll('.real-capture-metrics strong')].map((node) => Number(node.textContent));
      return (values[1] ?? 0) >= 10 && (values[3] ?? 0) >= 10;
    }, null, { timeout: 15_000 });
  }

  await page.getByPlaceholder('Type a test instruction…').fill(`Repository smoke ${capture ? 'capture' : 'typed'}`);
  await page.locator('.instruction-form button').click();
  await page.waitForFunction(() => document.querySelector('.real-event-list')?.textContent?.includes('DRY RUN — no OS input was sent'), null, { timeout: 10_000 });

  const captureMetrics = await page.locator('.real-capture-metrics strong').allTextContents();
  const engineMetrics = (await page.locator('.real-engine-metrics').textContent())?.replace(/\s+/g, ' ').trim();

  const downloadEvent = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export JSON', exact: true }).click();
  const download = await downloadEvent;
  const downloadPath = await download.path();
  assert.ok(downloadPath, 'Diagnostics download did not produce a local file');
  const diagnostics = JSON.parse(await readFile(downloadPath, 'utf8'));
  assert.equal(diagnostics.host?.iceServers, undefined, 'Diagnostics must omit ICE/TURN credentials');
  const sensitiveKeyNames = new Set(['iceServers', 'credential', 'username', 'pairingCode', 'apiKey']);
  const sensitiveKeys = [];
  const walkDiagnostics = (value) => {
    if (!value || typeof value !== 'object') return;
    for (const [key, nested] of Object.entries(value)) {
      if (sensitiveKeyNames.has(key)) sensitiveKeys.push(key);
      walkDiagnostics(nested);
    }
  };
  walkDiagnostics(diagnostics);
  assert.deepEqual(sensitiveKeys, [], 'Diagnostics must not contain credential or pairing fields anywhere');
  assert.equal(diagnostics.snapshot.metrics.actionTimings.length, 1);
  assert.ok(diagnostics.snapshot.metrics.actionTimings[0].finalIntentToActionMs >= 0);
  const exportedMedia = diagnostics.snapshot.metrics.engine?.frame?.media;
  if (exportedMedia) assert.match(exportedMedia.data, /^\[omitted:/);
  if (artifactDir) {
    await download.saveAs(resolve(artifactDir, `diagnostics-${capture ? 'capture' : 'typed'}.json`));
    await page.screenshot({ path: resolve(artifactDir, `real-${capture ? 'capture' : 'typed'}.png`), fullPage: true });
  }

  await page.getByRole('button', { name: /Disconnect/ }).click();
  await page.locator('.real-status-pill.idle').waitFor({ timeout: 5_000 });

  await page.setViewportSize({ width: 390, height: 844 });
  const overflow = {};
  for (const tab of ['Real agent', 'Live lab', 'Architecture', 'Benchmark']) {
    await page.getByRole('button', { name: new RegExp(tab) }).click();
    await page.waitForTimeout(150);
    overflow[tab] = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(overflow[tab] <= 0, `${tab} has ${overflow[tab]} px horizontal overflow`);
  }
  assert.deepEqual(errors, []);
  const result = {
    ok: true,
    completedAt: new Date().toISOString(),
    node: process.version,
    chromium: browser.version(),
    baseURL,
    mode: 'dry-run',
    captureRequested: capture,
    status,
    capture: {
      framesCaptured: Number(captureMetrics[0]),
      framesEncoded: Number(captureMetrics[1]),
      framesDropped: Number(captureMetrics[2]),
      audioPackets: Number(captureMetrics[3]),
      audioDropped: Number(captureMetrics[4]),
    },
    engineMetrics,
    diagnosticsActionTimings: diagnostics.snapshot.metrics.actionTimings.length,
    diagnosticsIceOmitted: diagnostics.host?.iceServers === undefined,
    diagnosticsSensitiveKeysOmitted: sensitiveKeys.length === 0,
    diagnosticsJpegOmitted: exportedMedia ? exportedMedia.data.startsWith('[omitted:') : null,
    overflow,
    errors,
    note: 'Dry-run functional smoke only; not a provider, hardware, or latency benchmark.',
  };
  if (process.env.SMOKE_RESULT_PATH) {
    const resultPath = resolve(process.env.SMOKE_RESULT_PATH);
    await mkdir(dirname(resultPath), { recursive: true });
    await writeFile(resultPath, `${JSON.stringify(result, null, 2)}\n`);
  }
  console.log(JSON.stringify(result, null, 2));
} catch (error) {
  if (artifactDir) await page.screenshot({ path: resolve(artifactDir, 'real-smoke-error.png'), fullPage: true }).catch(() => undefined);
  throw error;
} finally {
  await browser.close();
}
