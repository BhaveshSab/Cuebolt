import test from 'node:test';
import assert from 'node:assert/strict';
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
