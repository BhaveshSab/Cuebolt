/**
 * Spoken self-corrections inside one STT final ("Click one. Actually, click two.").
 *
 * Deepgram often returns a whole barge-in phrase as a single final. Sending the
 * full text to the planner asks it to click both the abandoned and corrected
 * target. For a clear correction marker followed by a fresh imperative, only
 * the corrected clause is authoritative. Anything ambiguous (for example
 * "wait 2 seconds, click two") is left untouched for the planner.
 */
const CORRECTION_MARKER =
  /\b(?:actually|no|wait|sorry|i\s+mean)\b[\s,.;:!?\u2026-]+/gi;
const ACTION_START =
  /^(?:click|press|tap|hit|push|select|choose|open|type|enter|double[- ]?click|right[- ]?click)\b/i;

export interface SpokenCorrectionResult {
  text: string;
  corrected: boolean;
}

export function applySpokenCorrection(raw: string): SpokenCorrectionResult {
  const text = raw.trim();
  if (!text) return { text, corrected: false };
  let lastEnd = -1;
  let lastCandidate = '';
  for (const match of text.matchAll(CORRECTION_MARKER)) {
    const start = match.index ?? 0;
    // The marker must begin a clause: string start or after whitespace/punctuation.
    if (start > 0 && !/[\s.!?;:\u2026,)]/.test(text[start - 1])) continue;
    const before = text.slice(0, start).trim();
    if (!before) continue;
    const end = start + match[0].length;
    const remainder = text.slice(end).replace(/^[,.;:!?\u2026\s-]+/, '').trim();
    if (!remainder || !ACTION_START.test(remainder)) continue;
    lastEnd = end;
    lastCandidate = remainder;
  }
  if (lastEnd < 0) return { text, corrected: false };
  const remainder = text.slice(lastEnd).replace(/^[,.;:!?\u2026\s-]+/, '').trim();
  if (!remainder) return { text, corrected: false };
  return { text: remainder, corrected: true };
}
