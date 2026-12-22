import type { ModelInput, Rect, UiElement } from './types';

export const DEFAULT_PROMPT_ELEMENT_LIMIT = 50;

const INTERACTIVE_CONTROL_TYPES = new Set([
  'button',
  'edit',
  'hyperlink',
  'menuitem',
  'tabitem',
  'checkbox',
  'radiobutton',
  'combobox',
  'listitem',
  'treeitem',
  'slider',
]);

const INTERACTIVE_PATTERNS = new Set([
  'invoke',
  'toggle',
  'selectionitem',
  'value',
  'expandcollapse',
]);

// Adapter-only/virtual scenes predate real UIA metadata. Keep their old narrow
// fallback, while live frames with real metadata must pass the universal UIA
// control-type/pattern filter above. An exact live allowlist can still retain a
// provider's generic card when no real metadata exists (the original regression).
const LEGACY_INTERACTIVE_KINDS = new Set(['button', 'toggle']);
const UNIVERSAL_ACTION_VERBS = ['click', 'tap', 'press', 'open', 'select', 'focus', 'close'] as const;

interface TextInfo {
  text: string;
  tokens: Set<string>;
  bigrams: Set<string>;
}

interface MetadataInfo {
  controlType: string;
  patterns: string[];
  real: boolean;
  interactive: boolean;
}

const labelCache = new WeakMap<UiElement, TextInfo>();
const metadataCache = new WeakMap<UiElement, MetadataInfo>();

function makeTextInfo(value: string): TextInfo {
  const text = normalizeText(value);
  const tokens = new Set(text ? text.split(' ') : []);
  const bigrams = new Set<string>();
  for (let index = 0; index < Math.max(1, text.length - 1); index += 1) {
    bigrams.add(text.slice(index, index + 2));
  }
  return { text, tokens, bigrams };
}

function labelInfo(element: UiElement): TextInfo {
  const cached = labelCache.get(element);
  if (cached) return cached;
  const info = makeTextInfo(element.label);
  labelCache.set(element, info);
  return info;
}

export function uiaIdentity(element: UiElement): string {
  return element.uiaId ?? element.id;
}

export function compactTargetId(element: UiElement): string {
  return Number.isInteger(element.compactId) && (element.compactId ?? 0) > 0
    ? String(element.compactId)
    : element.id;
}

export function normalizeText(value: string): string {
  return value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

export function normalizedMetadata(value: string): string {
  return normalizeText(value)
    .replace(/\s/g, '')
    .replace(/^systemwindowsautomation/, '')
    .replace(/^controltype/, '')
    .replace(/pattern$/, '');
}

function hasRealUiaMetadata(element: UiElement): boolean {
  return metadataInfo(element).real;
}

function metadataInfo(element: UiElement): MetadataInfo {
  const cached = metadataCache.get(element);
  if (cached) return cached;
  const controlType = normalizedMetadata(element.controlType ?? '');
  const patterns = (element.controlPatterns ?? []).map(normalizedMetadata);
  const real = Boolean(element.controlType?.trim() || element.controlPatterns?.length);
  const interactive = INTERACTIVE_CONTROL_TYPES.has(controlType) ||
    patterns.some((pattern) => INTERACTIVE_PATTERNS.has(pattern));
  const info = { controlType, patterns, real, interactive };
  metadataCache.set(element, info);
  return info;
}

export function isInteractiveElement(element: UiElement, allowlistedGenericFallback = false): boolean {
  if (element.enabled === false || element.offscreen === true) return false;
  if (!element.rect || element.rect.width <= 0 || element.rect.height <= 0) return false;

  const metadata = metadataInfo(element);
  if (metadata.interactive) return true;
  if (metadata.real) return false;
  if (element.kind && LEGACY_INTERACTIVE_KINDS.has(element.kind)) return true;
  return allowlistedGenericFallback;
}

export function isPromptEligibleElement(
  element: UiElement,
  allowedTargets: ReadonlySet<string> | null,
  includeEmptyLabels = false,
): boolean {
  const allowed = allowedTargets?.has(uiaIdentity(element)) ?? false;
  if (allowedTargets && !allowed) return false;
  if (!isInteractiveElement(element, allowedTargets ? allowed : false)) return false;
  return includeEmptyLabels || element.label.trim().length > 0;
}

function area(rect: Rect): number {
  return Math.max(0, rect.width) * Math.max(0, rect.height);
}

export function rectanglesOverlap(a: Rect, b: Rect): boolean {
  const left = Math.max(a.x, b.x);
  const top = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  return right > left && bottom > top;
}

function preferredDuplicate(candidate: UiElement, current: UiElement): boolean {
  const candidateFocus = Number(candidate.focused === true) + Number(candidate.modal === true);
  const currentFocus = Number(current.focused === true) + Number(current.modal === true);
  if (candidateFocus !== currentFocus) return candidateFocus > currentFocus;
  const candidateMetadata = Number(hasRealUiaMetadata(candidate)) + (candidate.controlPatterns?.length ?? 0);
  const currentMetadata = Number(hasRealUiaMetadata(current)) + (current.controlPatterns?.length ?? 0);
  if (candidateMetadata !== currentMetadata) return candidateMetadata > currentMetadata;
  return area(candidate.rect) < area(current.rect);
}

/** Filter and deduplicate without using window titles, process names, or app IDs. */
export function eligibleElements(
  input: ModelInput | { frame: ModelInput['frame'] },
  allowedTargets: ReadonlySet<string> | null,
  includeEmptyLabels = false,
): UiElement[] {
  const result: UiElement[] = [];
  const byLabel = new Map<string, number[]>();
  for (const element of input.frame.scene.elements) {
    if (!isPromptEligibleElement(element, allowedTargets, includeEmptyLabels)) continue;
    const allowed = allowedTargets?.has(uiaIdentity(element)) ?? false;
    const label = labelInfo(element).text;
    // Empty-label interactive controls remain available to vision, but must not
    // collapse into one another merely because they all have an empty name.
    if (!label) {
      result.push(element);
      continue;
    }
    const indexes = byLabel.get(label) ?? [];
    const duplicate = indexes.find((index) => rectanglesOverlap(result[index].rect, element.rect));
    if (duplicate !== undefined) {
      const current = result[duplicate];
      const preserveDistinctAllowlisted = allowedTargets !== null &&
        uiaIdentity(current) !== uiaIdentity(element) &&
        (allowed || allowedTargets.has(uiaIdentity(current)));
      // Overlap deduplication must not erase a distinct exact allowlisted
      // identity. Unallowlisted duplicates retain the original compacting behavior.
      if (preserveDistinctAllowlisted) {
        indexes.push(result.length);
        result.push(element);
      } else if (preferredDuplicate(element, current)) result[duplicate] = element;
    } else {
      indexes.push(result.length);
      byLabel.set(label, indexes);
      result.push(element);
    }
  }
  return result;
}

export type UiAccessibilityQuality =
  | 'clean'
  | 'missing'
  | 'truncated'
  | 'unverified'
  | 'no-eligible-targets'
  | 'unlabeled'
  | 'ambiguous';

export interface UiAccessibilityAssessment {
  quality: UiAccessibilityQuality;
  eligibleCount: number;
  labeledCount: number;
}

/**
 * Generic text-route quality gate. It deliberately uses no window title,
 * process name, application ID, control ID, or label allowlist. Text is safe
 * only for complete UIA with unique, readable labels on every eligible target;
 * all other scenes retain the vision route when pixels are available.
 */
export function assessUiAccessibility(
  input: ModelInput | { frame: ModelInput['frame'] },
  allowedTargets: ReadonlySet<string> | null,
): UiAccessibilityAssessment {
  const scene = input.frame.scene;
  if (scene.accessibility !== 'ui-automation') {
    return { quality: 'missing', eligibleCount: 0, labeledCount: 0 };
  }
  if (scene.accessibilityTruncated === true) {
    return { quality: 'truncated', eligibleCount: 0, labeledCount: 0 };
  }
  if (scene.accessibilityTruncated !== false) {
    return { quality: 'unverified', eligibleCount: 0, labeledCount: 0 };
  }
  const eligible = eligibleElements(input, allowedTargets, true);
  const labels = eligible.map((element) => normalizeText(element.label));
  const labeledCount = labels.filter(Boolean).length;
  let quality: UiAccessibilityQuality = 'clean';
  if (eligible.length === 0) quality = 'no-eligible-targets';
  else if (labeledCount !== eligible.length) quality = 'unlabeled';
  else if (new Set(labels).size !== labels.length) quality = 'ambiguous';
  return { quality, eligibleCount: eligible.length, labeledCount };
}

export function tokenize(value: string): string[] {
  return normalizeText(value).split(' ').filter(Boolean);
}

/** Bounded edit similarity; long strings use token overlap to keep ranking cheap. */
export function similarity(left: string, right: string): number {
  const a = normalizeText(left);
  const b = normalizeText(right);
  if (!a || !b) return 0;
  if (a === b) return 1;
  const aTokens = new Set(tokenize(a));
  const bTokens = new Set(tokenize(b));
  let intersection = 0;
  for (const token of aTokens) if (bTokens.has(token)) intersection += 1;
  const dice = (2 * intersection) / Math.max(1, aTokens.size + bTokens.size);
  if (a.length > 64 || b.length > 64) return dice;
  const distance = levenshtein(a, b);
  return Math.max(dice, 1 - distance / Math.max(a.length, b.length));
}

/**
 * Routing similarity with a conservative 0.80 lower-bound cutoff. Scores at
 * or above 0.80 are exact; lower scores may be lower bounds, which is sufficient
 * for the router's 0.90 threshold and 0.10 margin decisions.
 */
export function routingSimilarity(left: string, right: string): number {
  const a = normalizeText(left);
  const b = normalizeText(right);
  if (!a || !b) return 0;
  if (a === b) return 1;
  const aTokens = new Set(tokenize(a));
  const bTokens = new Set(tokenize(b));
  let intersection = 0;
  for (const token of aTokens) if (bTokens.has(token)) intersection += 1;
  const dice = (2 * intersection) / Math.max(1, aTokens.size + bTokens.size);
  if (dice >= 0.80) return similarity(a, b);
  const maximumLength = Math.max(a.length, b.length);
  const minimumLength = Math.min(a.length, b.length);
  if (minimumLength / maximumLength < 0.80) return dice;
  const maximumDistance = Math.floor(maximumLength * 0.20);
  const distance = boundedLevenshtein(a, b, maximumDistance);
  return distance <= maximumDistance ? Math.max(dice, 1 - distance / maximumLength) : dice;
}

function boundedLevenshtein(a: string, b: string, maximumDistance: number): number {
  if (Math.abs(a.length - b.length) > maximumDistance) return maximumDistance + 1;
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index <= maximumDistance ? index : Number.POSITIVE_INFINITY);
  for (let i = 1; i <= a.length; i += 1) {
    const current = Array.from({ length: b.length + 1 }, () => Number.POSITIVE_INFINITY);
    if (i <= maximumDistance) current[0] = i;
    const start = Math.max(1, i - maximumDistance);
    const end = Math.min(b.length, i + maximumDistance);
    for (let j = start; j <= end; j += 1) {
      current[j] = Math.min(
        current[j - 1] + 1,
        previous[j] + 1,
        previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    previous = current;
  }
  return previous[b.length];
}

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= b.length; j += 1) {
      current[j] = Math.min(
        current[j - 1] + 1,
        previous[j] + 1,
        previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    previous = current;
  }
  return previous[b.length];
}

/**
 * Return a target phrase only for a complete, universal direct-action utterance.
 * Deliberately does not remove words such as "number" or application nouns.
 */
export function directActionTarget(text: string): { verb: string; target: string } | null {
  const cleaned = text.trim().replace(/\s+/g, ' ');
  const match = cleaned.match(/^(?:please\s+)?(click|tap|press|open|select|focus|close)\s+(?:the\s+)?(.+?)\s*[.!]?$/i);
  if (!match) return null;
  const verb = match[1].toLowerCase();
  if (!(UNIVERSAL_ACTION_VERBS as readonly string[]).includes(verb)) return null;
  const target = match[2].trim();
  if (!target || normalizeText(target).length === 0 || target.length > 160) return null;
  // A second clause is reasoning/a multi-action request, not a safe local click.
  if (/\b(?:and then|then|because|if|when|saying|reply|type|write)\b/i.test(target)) return null;
  return { verb, target };
}

function fastSimilarity(left: TextInfo, right: TextInfo): number {
  if (!left.text || !right.text) return 0;
  if (left.text === right.text) return 1;
  let tokenIntersection = 0;
  for (const token of left.tokens) if (right.tokens.has(token)) tokenIntersection += 1;
  const dice = (2 * tokenIntersection) / Math.max(1, left.tokens.size + right.tokens.size);
  let bigramIntersection = 0;
  for (const bigram of left.bigrams) if (right.bigrams.has(bigram)) bigramIntersection += 1;
  const lengthRatio = Math.min(left.text.length, right.text.length) / Math.max(left.text.length, right.text.length);
  const bigramDice = ((2 * bigramIntersection) / Math.max(1, left.bigrams.size + right.bigrams.size)) * lengthRatio;
  const containment = left.text.includes(right.text) || right.text.includes(left.text) ? lengthRatio : 0;
  // Exact labels must always outrank fuzzy/prefix candidates. The cap also
  // prevents different strings with identical bigram sets from tying at 1.
  return Math.min(0.99, Math.max(dice, bigramDice, containment));
}

function activeInput(element: UiElement): boolean {
  if (!element.focused) return false;
  const metadata = metadataInfo(element);
  const type = metadata.real ? metadata.controlType : normalizedMetadata(element.kind ?? '');
  return type === 'edit' || type === 'combobox' || type === 'input' || metadata.patterns.includes('value');
}

function rankingScore(element: UiElement, intent: TextInfo, directTarget: TextInfo | null): number {
  const label = labelInfo(element);
  const labelScore = Math.max(
    fastSimilarity(intent, label),
    directTarget ? fastSimilarity(directTarget, label) : 0,
  );
  return labelScore +
    (element.modal ? 0.18 : 0) +
    (element.focused ? 0.12 : 0) +
    (activeInput(element) ? 0.08 : 0);
}

export interface RankedElements {
  elements: UiElement[];
  totalEligible: number;
  omitted: number;
}

/** Stable top-K ranking with generic focus/modal/active-input boosts. */
export function rankElements(elements: UiElement[], intent: string, limit = DEFAULT_PROMPT_ELEMENT_LIMIT): RankedElements {
  const direct = directActionTarget(intent);
  const intentInfo = makeTextInfo(intent);
  const directInfo = direct ? makeTextInfo(direct.target) : null;
  const cap = Math.max(1, Math.min(60, Math.floor(limit)));
  const ranked = elements
    .map((element, index) => ({ element, index, score: rankingScore(element, intentInfo, directInfo) }))
    .sort((a, b) => b.score - a.score ||
      Number(b.element.modal === true) - Number(a.element.modal === true) ||
      Number(b.element.focused === true) - Number(a.element.focused === true) ||
      a.index - b.index);
  const selected = ranked.slice(0, cap).map((entry) => entry.element);
  return { elements: selected, totalEligible: elements.length, omitted: Math.max(0, elements.length - selected.length) };
}

const KIND_ABBREVIATIONS: Record<string, string> = {
  button: 'btn',
  edit: 'edit',
  input: 'edit',
  hyperlink: 'link',
  menuitem: 'menu',
  menu: 'menu',
  tabitem: 'tab',
  tab: 'tab',
  checkbox: 'check',
  radiobutton: 'radio',
  combobox: 'combo',
  listitem: 'list',
  list: 'list',
  treeitem: 'tree',
  tree: 'tree',
  slider: 'slider',
  toggle: 'toggle',
  togglebutton: 'toggle',
};

export function compactKind(element: UiElement): string {
  const value = normalizedMetadata(element.controlType ?? element.kind ?? 'control');
  return KIND_ABBREVIATIONS[value] ?? 'ctrl';
}

export function compactLabel(label: string): string {
  return label.replace(/[\r\n|]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 48);
}

/** Example: 12|btn|Save. No bounds, center coordinates, or raw UIA IDs. */
export function serializeCompactElements(elements: UiElement[]): string {
  return elements.map((element) =>
    `${compactTargetId(element)}|${compactKind(element)}|${compactLabel(element.label)}`,
  ).join('\n');
}

/** Generic visual/spatial cues only; no application names or target IDs. */
export function hasVisualCues(text: string): boolean {
  return /\b(?:red|orange|yellow|green|blue|purple|pink|brown|black|white|gray|grey|icon|icons|image|images|picture|pictures|logo|color|colour|top|bottom|left|right|upper|lower|next\s+to|beside|above|below|nearby|near|chart|charts|graph|graphs|diagram|diagrams|screenshot|screenshots|screen\s+capture|canvas|visual|visually|appearance)\b/i.test(text);
}

export function isActiveInputElement(element: UiElement): boolean {
  return activeInput(element);
}
