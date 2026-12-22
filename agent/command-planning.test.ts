import test from 'node:test';
import assert from 'node:assert/strict';
import { applySpokenCorrection } from './SpokenCorrection';
import { CommandPlanner } from './CommandPlanning';
import type { ModelInput, UiElement } from '../src/engine/types';

const element = (id: number, label: string, x: number, y: number): UiElement => ({
  id: String(id),
  compactId: id,
  uiaId: label,
  label,
  kind: 'button',
  controlType: 'Button',
  controlPatterns: ['InvokePattern'],
  enabled: true,
  rect: { x: 0, y: 0, width: 0.05, height: 0.05 },
  centerX: x,
  centerY: y,
});

const input = (text: string): ModelInput => ({
  frame: {
    frameId: 1,
    capturedAt: 1,
    uiVersion: 1,
    semanticHash: 'hash-1',
    scene: {
      name: 'generic',
      title: 'Calculator',
      accessibility: 'ui-automation',
      elements: [element(20, 'Minus', 558, 596), element(21, 'Plus', 558, 661), element(22, 'Equals', 558, 728)],
    },
  },
  intent: { text, final: true, revision: 1, updatedAt: 1 },
  multiStep: false,
  signal: new AbortController().signal,
});

test('spoken self-correction keeps only the corrected clause', () => {
  assert.deepEqual(applySpokenCorrection('Click one. Actually, click two.'), { text: 'click two.', corrected: true });
  assert.deepEqual(applySpokenCorrection('Click 3. Wait. Click 4.'), { text: 'Click 4.', corrected: true });
  assert.deepEqual(applySpokenCorrection('Click three... wait, click four'), { text: 'click four', corrected: true });
  assert.deepEqual(applySpokenCorrection('Click one. No, click two.'), { text: 'click two.', corrected: true });
  assert.deepEqual(applySpokenCorrection('Click one. Sorry, I mean click two.'), { text: 'click two.', corrected: true });
});

test('spoken correction leaves normal multi-step and non-correction clauses untouched', () => {
  for (const text of [
    'Click one plus two equals',
    'Click one, plus, two, equals',
    'Click one, wait 2 seconds, click two',
    'Wait. Click four.',
    'And that is',
  ]) {
    assert.deepEqual(applySpokenCorrection(text), { text, corrected: false }, text);
  }
});

test('vision prompts include screen-pixel geometry while text prompts stay label-only', () => {
  const planner = new CommandPlanner({ elementLimit: 50 });
  const textPrompt = planner.promptFor(input('Click plus'), false);
  assert.equal(textPrompt.text.includes('geometry='), false);
  const visionPrompt = planner.promptFor(input('Click the button directly above plus'), true);
  const geometryLine = visionPrompt.text.split('\n').find((line) => line.startsWith('geometry=id|label|x,y;'));
  assert.ok(geometryLine, 'vision prompt must include a geometry line');
  for (const entry of ['20|Minus|558,596', '21|Plus|558,661', '22|Equals|558,728']) {
    assert.ok(geometryLine!.includes(entry), entry);
  }
  const layoutLine = visionPrompt.text.split('\n').find((line) => line.startsWith('layout='));
  assert.ok(layoutLine, 'vision prompt must include a row layout');
  assert.match(layoutLine!, /600: 20\|Minus/);
  assert.match(layoutLine!, /660: 21\|Plus/);
  assert.match(layoutLine!, /730: 22\|Equals/);
});
