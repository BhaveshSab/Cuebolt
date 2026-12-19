import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assessUiAccessibility,
  directActionTarget,
  eligibleElements,
  hasVisualCues,
  normalizedMetadata,
  rankElements,
  rectanglesOverlap,
  serializeCompactElements,
  similarity,
} from './perception';
import type { ModelInput, UiElement } from './types';

const rect = (x = 0, y = 0, width = 0.1, height = 0.1) => ({ x, y, width, height });
const element = (id: string, label: string, overrides: Partial<UiElement> = {}): UiElement => ({
  id,
  label,
  rect: rect(),
  kind: 'button',
  enabled: true,
  ...overrides,
});
const inputFor = (elements: UiElement[]): ModelInput => ({
  frame: {
    frameId: 1,
    capturedAt: 1,
    uiVersion: 1,
    semanticHash: 'hash',
    scene: { name: 'generic', title: 'Generic window', elements, accessibility: 'ui-automation', accessibilityTruncated: false },
  },
  intent: { text: 'Click Save', final: true, revision: 1, updatedAt: 1 },
  signal: new AbortController().signal,
});

test('UIA metadata normalization handles qualified control types and patterns consistently', () => {
  assert.equal(normalizedMetadata('System.Windows.Automation.ControlType.Button'), 'button');
  assert.equal(normalizedMetadata('ControlType.CheckBox'), 'checkbox');
  assert.equal(normalizedMetadata('System.Windows.Automation.InvokePattern'), 'invoke');
  assert.equal(normalizedMetadata('TogglePattern'), 'toggle');
  const qualified = element('qualified', 'Qualified', {
    controlType: 'System.Windows.Automation.ControlType.Button',
    controlPatterns: ['System.Windows.Automation.InvokePattern'],
  });
  assert.deepEqual(eligibleElements(inputFor([qualified]), null, false).map((item) => item.id), ['qualified']);
});

test('universal UIA filter uses real roles/patterns and fails closed for structural nodes', () => {
  const elements = [
    element('1', 'Save', { uiaId: 'save', controlType: 'Button', controlPatterns: ['InvokePattern'] }),
    element('2', 'Disabled', { uiaId: 'disabled', controlType: 'Button', enabled: false }),
    element('3', 'Offscreen', { uiaId: 'offscreen', controlType: 'Button', offscreen: true }),
    element('4', 'Zero', { uiaId: 'zero', controlType: 'Button', rect: rect(0, 0, 0, 0.1) }),
    element('5', 'Pane', { uiaId: 'pane', controlType: 'Pane', controlPatterns: [] }),
    element('6', 'Custom action', { uiaId: 'custom', controlType: 'Custom', controlPatterns: ['InvokePattern'] }),
    element('7', '', { uiaId: 'icon', controlType: 'Button', controlPatterns: ['InvokePattern'] }),
  ];
  const allowed = new Set(elements.map((item) => item.uiaId!));
  const text = eligibleElements(inputFor(elements), allowed, false);
  assert.deepEqual(text.map((item) => item.id), ['1', '6']);
  const vision = eligibleElements(inputFor(elements), allowed, true);
  assert.deepEqual(vision.map((item) => item.id), ['1', '6', '7']);

  const legacyCard = element('legacy', 'Legacy action', { kind: 'card', controlType: undefined, controlPatterns: undefined });
  assert.deepEqual(eligibleElements(inputFor([legacyCard]), new Set(['legacy']), false).map((item) => item.id), ['legacy']);
  assert.deepEqual(eligibleElements(inputFor([legacyCard]), new Set(['other']), false), []);
});

test('overlap deduplication is label-aware and does not collapse empty-label controls', () => {
  const first = element('1', 'Save', { rect: rect(0.1, 0.1, 0.2, 0.2) });
  const duplicate = element('2', ' save ', { rect: rect(0.15, 0.15, 0.2, 0.2) });
  const separate = element('3', 'Save', { rect: rect(0.6, 0.6, 0.1, 0.1) });
  const emptyA = element('4', '', { rect: rect(0.1, 0.1, 0.2, 0.2) });
  const emptyB = element('5', '', { rect: rect(0.1, 0.1, 0.2, 0.2) });
  // Use real metadata for this assertion so all five candidates are eligible.
  const real = [first, duplicate, separate, emptyA, emptyB].map((item) => ({ ...item, controlType: 'Button' }));
  const deduped = eligibleElements(inputFor(real), null, true);
  assert.equal(deduped.filter((item) => item.label.trim().toLowerCase() === 'save').length, 2);
  assert.equal(deduped.filter((item) => item.label === '').length, 2);
  assert.equal(rectanglesOverlap(first.rect, duplicate.rect), true);
  assert.equal(rectanglesOverlap(first.rect, separate.rect), false);
});

test('overlap deduplication preserves distinct allowlisted interactive identities', () => {
  const first = element('1', 'Save', {
    uiaId: 'save-a', controlType: 'Button', rect: rect(0.1, 0.1, 0.2, 0.2),
  });
  const second = element('2', ' save ', {
    uiaId: 'save-b', controlType: 'Button', rect: rect(0.15, 0.15, 0.2, 0.2),
  });
  const allowed = new Set(['save-a', 'save-b']);
  assert.deepEqual(eligibleElements(inputFor([first, second]), allowed, false).map((item) => item.id), ['1', '2']);
  assert.deepEqual(eligibleElements(inputFor([first, second]), new Set(['save-a']), false).map((item) => item.id), ['1']);
});

test('dense ranking is capped, exact-match aware, compact, and free of raw coordinates', () => {
  const elements = Array.from({ length: 120 }, (_, index) => element(String(index + 1), index === 119 ? 'Save' : `Control ${index}`, {
    compactId: index + 1,
    uiaId: `native-${index}`,
    controlType: 'Button',
    controlPatterns: ['InvokePattern'],
    rect: rect((index % 12) * 0.07, Math.floor(index / 12) * 0.07, 0.04, 0.04),
  }));
  const eligible = eligibleElements(inputFor(elements), new Set(elements.map((item) => item.uiaId!)), false);
  const ranked = rankElements(eligible, 'Click Save', 50);
  assert.equal(ranked.elements.length, 50);
  assert.equal(ranked.omitted, 70);
  assert.equal(ranked.elements[0].label, 'Save');
  const serialized = serializeCompactElements(ranked.elements);
  assert.equal(serialized.split('\n').length, 50);
  assert.match(serialized, /120\|btn\|Save/);
  assert.equal(serialized.includes('native-'), false);
  assert.equal(serialized.includes('rect'), false);
  assert.equal(serialized.includes('centerX'), false);
});

test('UIA text-route quality uses generic completeness, labels, and ambiguity', () => {
  const clean = [
    element('1', 'Save', { controlType: 'Button', rect: rect(0.1, 0.1) }),
    element('2', 'Cancel', { controlType: 'Button', rect: rect(0.5, 0.1) }),
  ];
  assert.deepEqual(assessUiAccessibility(inputFor(clean), null), { quality: 'clean', eligibleCount: 2, labeledCount: 2 });
  assert.equal(assessUiAccessibility(inputFor([]), null).quality, 'no-eligible-targets');
  assert.equal(assessUiAccessibility(inputFor([clean[0], { ...clean[1], label: '!!!' }]), null).quality, 'unlabeled');
  assert.equal(assessUiAccessibility(inputFor([clean[0], { ...clean[1], label: ' save ' }]), null).quality, 'ambiguous');
  const truncated = inputFor(clean);
  truncated.frame.scene.accessibilityTruncated = true;
  assert.equal(assessUiAccessibility(truncated, null).quality, 'truncated');
  const unverified = inputFor(clean);
  delete unverified.frame.scene.accessibilityTruncated;
  assert.equal(assessUiAccessibility(unverified, null).quality, 'unverified');
  const missing = inputFor(clean);
  missing.frame.scene.accessibility = undefined;
  assert.equal(assessUiAccessibility(missing, null).quality, 'missing');
});

test('direct phrase parsing and visual cues remain generic and conservative', () => {
  assert.deepEqual(directActionTarget('Please click the Save button.'), { verb: 'click', target: 'Save button' });
  assert.equal(directActionTarget('Click number of files')?.target, 'number of files');
  assert.equal(directActionTarget('Reply saying Save'), null);
  assert.equal(directActionTarget('Click Save and then close'), null);
  assert.equal(hasVisualCues('Click the red icon at the top right'), true);
  assert.equal(hasVisualCues('Read the chart'), true);
  assert.equal(hasVisualCues('Take a screenshot'), true);
  assert.equal(hasVisualCues('Click Save'), false);
  assert.equal(similarity('Save', 'Save'), 1);
  assert.ok(similarity('Save', 'Safe') < 0.90);
});
