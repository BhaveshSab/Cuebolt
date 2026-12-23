import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { LocalCommandRouter, type LocalRouteDiagnostic } from './LocalCommandRouter';
import type { ModelInput, UiElement } from '../src/engine/types';

const rect = (x: number, y: number) => ({ x, y, width: 0.08, height: 0.08 });
const element = (id: number, uiaId: string, label: string, x = 0.1, y = 0.1): UiElement => ({
  id: String(id),
  compactId: id,
  uiaId,
  label,
  kind: 'button',
  controlType: 'Button',
  controlPatterns: ['InvokePattern'],
  enabled: true,
  rect: rect(x, y),
});
const input = (elements: UiElement[], text: string, final = true, revision = 1): ModelInput => ({
  frame: {
    frameId: revision,
    capturedAt: 1,
    uiVersion: revision,
    semanticHash: `hash-${revision}`,
    scene: { name: 'generic', title: 'Generic window', accessibility: 'ui-automation', elements },
  },
  intent: { text, final, revision, updatedAt: 1 },
  signal: new AbortController().signal,
});

test('local router executes only a unique high-confidence direct label match', () => {
  const diagnostics: LocalRouteDiagnostic[] = [];
  const router = new LocalCommandRouter({
    allowedTargets: ['save-action', 'open-action'],
    onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
  });
  const elements = [element(1, 'save-action', 'Save'), element(2, 'open-action', 'Open', 0.4, 0.1)];
  const command = router.resolve(input(elements, 'Click Save'));
  assert.equal(command?.target, '1');
  assert.equal(command?.route, 'fast-path');
  assert.equal(command?.origin, 'local');
  assert.equal(command?.type, 'click');
  assert.equal(diagnostics.at(-1)?.reason, 'matched');
  assert.equal(diagnostics.at(-1)?.confidence, 1);
  assert.ok((diagnostics.at(-1)?.durationMs ?? Infinity) < 80);

  assert.equal(router.resolve(input(elements, 'Click Save', true, 2))?.target, '1', 'a revised intent rearms the route');
  assert.equal(router.resolve(input(elements, 'Reply saying Save', true, 3)), null);
  assert.equal(router.resolve(input(elements, 'Click Missing', true, 4)), null);
});

test('local router rejects duplicate labels, low confidence, and a small runner-up margin', () => {
  const diagnostics: LocalRouteDiagnostic[] = [];
  const router = new LocalCommandRouter({ allowedTargets: ['a', 'b', 'c'], onDiagnostic: (value) => diagnostics.push(value) });
  const duplicates = [element(1, 'a', 'Save', 0.1, 0.1), element(2, 'b', 'Save', 0.4, 0.1)];
  assert.equal(router.resolve(input(duplicates, 'Click Save')), null);
  assert.equal(diagnostics.at(-1)?.reason, 'ambiguous');

  const closeLabels = [
    element(1, 'a', 'abcdefghijklmnopqrst', 0.1, 0.1),
    element(2, 'b', 'abcdefghijklmnopqrs', 0.4, 0.1),
  ];
  assert.equal(router.resolve(input(closeLabels, 'Click abcdefghijklmnopqrst')), null);
  assert.equal(diagnostics.at(-1)?.reason, 'ambiguous');
  assert.ok((diagnostics.at(-1)?.margin ?? 1) < 0.10);

  assert.equal(router.resolve(input([element(1, 'a', 'Save')], 'Click S')), null);
  assert.equal(diagnostics.at(-1)?.reason, 'low-confidence');
});

test('interim prewarm prepares candidates without emitting an action and preserves allowlist identity', () => {
  const diagnostics: LocalRouteDiagnostic[] = [];
  const router = new LocalCommandRouter({ allowedTargets: ['allowed-action', 'second-action'], onDiagnostic: (value) => diagnostics.push(value) });
  const elements = [element(1, 'allowed-action', 'Save'), element(2, 'not-allowed', 'Save', 0.4, 0.1)];
  const interim = input(elements, 'Click Sav', false, 1);
  assert.equal(router.prewarm(interim), undefined);
  assert.equal(diagnostics.length, 0, 'prewarm is not an execution/route decision');
  const command = router.resolve(input(elements, 'Click Save', true, 2));
  assert.equal(command?.target, '1');
  assert.equal(diagnostics.at(-1)?.uiaId, 'allowed-action');
  assert.equal(diagnostics.at(-1)?.target, '1');

  const changedElements = [element(1, 'allowed-action', 'Open'), element(2, 'second-action', 'Save', 0.4, 0.1)];
  const changedFrame = input(changedElements, 'Click Save', true, 3);
  changedFrame.frame.semanticHash = interim.frame.semanticHash;
  const changedCommand = router.resolve(changedFrame);
  assert.equal(changedCommand?.target, '2', 'the same hash at a new UI version must not reuse stale candidates');
  assert.equal(diagnostics.at(-1)?.uiaId, 'second-action');
});

test('route diagnostics deduplicate identical intent/UI checks but rearm on a UI change', () => {
  const diagnostics: LocalRouteDiagnostic[] = [];
  const router = new LocalCommandRouter({ allowedTargets: ['save-action'], onDiagnostic: (value) => diagnostics.push(value) });
  const elements = [element(1, 'save-action', 'Save')];
  const first = input(elements, 'Click Save', true, 1);
  assert.equal(router.resolve(first)?.target, '1');
  assert.equal(router.resolve(input(elements, 'Click Save', true, 1)), null);
  assert.equal(diagnostics.length, 1);
  assert.equal(diagnostics[0].uiVersion, 1);
  assert.equal(diagnostics[0].semanticHash, 'hash-1');
  const changed = input(elements, 'Click Save', true, 1);
  changed.frame.frameId = 2;
  changed.frame.uiVersion = 2;
  changed.frame.semanticHash = 'hash-2';
  assert.equal(router.resolve(changed)?.target, '1');
  assert.equal(diagnostics.length, 2);
});

test('diagnostics CLI separates route p95 gates so fast clicks cannot mask Gemini', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cuebolt-route-summary-'));
  try {
    const click = (index: number, route: string | undefined, value: number) => ({
      commandId: `command-${index}`,
      type: 'click',
      ok: true,
      route,
      intentAt: 1000 + index,
      actionAt: 2000 + index,
      finalIntentToActionMs: value,
      latestStimulusToActionMs: value - 10,
    });
    const actionTimings = [
      ...Array.from({ length: 200 }, (_, index) => click(index, 'fast-path', 50 + (index % 5))),
      ...[1200, 1300, 1400, 1500].map((value, index) => click(1000 + index, index % 2 ? 'uia-text' : 'text', value)),
      ...[1100, 1200, 1300, 1400].map((value, index) => click(2000 + index, 'vision', value)),
      click(3000, undefined, 600),
      click(3001, 'text', 9999),
      { ...click(3002, 'text', 8888), ok: false },
    ];
    // Repeat one export row verbatim: deduplication must not change route counts.
    actionTimings.push({ ...actionTimings[200] });
    const payload = {
      kind: 'cuebolt-diagnostics-v1',
      exportedAt: new Date().toISOString(),
      mode: 'live',
      snapshot: { metrics: { actionTimings, frameTransportMs: [] } },
    };
    await writeFile(join(directory, 'live.json'), JSON.stringify(payload));
    const output = join(directory, 'summary.json');
    execFileSync(process.execPath, [resolve('scripts/summarize-diagnostics.mjs'), directory, '--out', output], { encoding: 'utf8' });
    const summary = JSON.parse(await readFile(output, 'utf8'));
    const routes = summary.concurrentSuccessfulClicksByRoute;
    assert.equal(routes.fastPath.finalIntentToAction.count, 200);
    assert.equal(routes.fastPath.finalIntentToAction.p95Ms, 54);
    assert.equal(routes.fastPath.finalIntentToAction.targetUnder1000Ms, true);
    assert.equal(routes.geminiText.finalIntentToAction.count, 5, 'text + legacy uia-text, successful and deduplicated only');
    assert.equal(routes.geminiText.finalIntentToAction.p95Ms, 9999);
    assert.equal(routes.geminiText.finalIntentToAction.maxMs, 9999);
    assert.equal(routes.geminiText.finalIntentToAction.targetUnder1000Ms, false);
    assert.equal(routes.geminiVision.finalIntentToAction.count, 4);
    assert.equal(routes.geminiVision.finalIntentToAction.p95Ms, 1400);
    assert.equal(routes.geminiVision.finalIntentToAction.targetUnder1000Ms, false);
    assert.equal(routes.unknown.finalIntentToAction.count, 1);
    assert.equal(summary.unclassifiedClickCount, 1);
    assert.equal(summary.concurrentSuccessfulClicksAllRoutesSecondary.finalIntentToAction.targetUnder1000Ms, true,
      'the fixture deliberately proves the pooled total can pass while Gemini routes fail');
    assert.equal(summary.acceptanceGate.fastPathUnder1000Ms, true);
    assert.equal(summary.acceptanceGate.geminiText, false);
    assert.equal(summary.acceptanceGate.geminiVision, false);

    const fastOnlyDirectory = join(directory, 'fast-only');
    await mkdir(fastOnlyDirectory);
    await writeFile(join(fastOnlyDirectory, 'live.json'), JSON.stringify({
      ...payload,
      snapshot: { metrics: { actionTimings: [click(4000, 'fast-path', 50)], frameTransportMs: [] } },
    }));
    const fastOnlyOutput = join(directory, 'fast-only-summary.json');
    execFileSync(process.execPath, [resolve('scripts/summarize-diagnostics.mjs'), fastOnlyDirectory, '--out', fastOnlyOutput], { encoding: 'utf8' });
    const fastOnly = JSON.parse(await readFile(fastOnlyOutput, 'utf8'));
    assert.equal(fastOnly.acceptanceGate.fastPathUnder1000Ms, true);
    assert.equal(fastOnly.acceptanceGate.geminiText, null, 'no Gemini text samples is unknown, not a pass');
    assert.equal(fastOnly.acceptanceGate.geminiVision, null, 'no Gemini vision samples is unknown, not a pass');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
