import {
  directActionTarget,
  eligibleElements,
  normalizeText,
  rankElements,
  routingSimilarity,
  uiaIdentity,
} from '../src/engine/perception';
import type { CommandDraft, LocalCommandRouter as LocalRouterContract, ModelInput, UiElement } from '../src/engine/types';
import { measureElapsed } from '../src/engine/telemetry';

export interface LocalRouteDiagnostic {
  route: 'fast-path';
  at: number;
  intentRevision: number;
  reason: 'matched' | 'not-direct' | 'low-confidence' | 'ambiguous';
  target?: string;
  uiaId?: string;
  confidence?: number;
  margin?: number;
  candidateCount: number;
  durationMs?: number;
  frameId: number;
  uiVersion: number;
  semanticHash: string;
}

interface CachedCandidates {
  uiVersion: number;
  semanticHash: string;
  candidates: UiElement[];
  ranked: UiElement[];
}

export interface LocalCommandRouterOptions {
  allowedTargets: readonly string[] | ReadonlySet<string> | null;
  now?: () => number;
  onDiagnostic?: (diagnostic: LocalRouteDiagnostic) => void;
}

/**
 * Conservative app-agnostic direct-action router. It only proposes a normal
 * CommandDraft; the engine and native executor still perform every fence.
 */
export class LocalCommandRouter implements LocalRouterContract {
  private readonly allowedTargets: ReadonlySet<string> | null;
  private readonly now: () => number;
  private readonly onDiagnostic?: (diagnostic: LocalRouteDiagnostic) => void;
  private cache: CachedCandidates | null = null;
  private lastResolutionKey: string | null = null;
  private commandSequence = 0;

  constructor(options: LocalCommandRouterOptions) {
    this.allowedTargets = options.allowedTargets === null
      ? null
      : options.allowedTargets instanceof Set
        ? options.allowedTargets
        : new Set(options.allowedTargets);
    this.now = options.now ?? Date.now;
    this.onDiagnostic = options.onDiagnostic;
  }

  /** Interim speech prepares candidates and ranking but never emits a command. */
  prewarm(input: ModelInput): void {
    if (input.intent.final || input.signal.aborted) return;
    const candidates = eligibleElements(input, this.allowedTargets, false);
    const ranked = rankElements(candidates, input.intent.text, 60).elements;
    this.cache = { uiVersion: input.frame.uiVersion, semanticHash: input.frame.semanticHash, candidates, ranked };
  }

  resolve(input: ModelInput): CommandDraft | null {
    const started = this.now();
    // infer() may re-check around its rate-limit await. Do not repeat or emit a
    // second diagnostic for the same finalized intent and exact UI snapshot.
    const resolutionKey = `${input.intent.revision}:${normalizeText(input.intent.text)}:${input.frame.uiVersion}:${input.frame.semanticHash}`;
    if (this.lastResolutionKey === resolutionKey) return null;
    this.lastResolutionKey = resolutionKey;
    const direct = directActionTarget(input.intent.text);
    if (!direct) {
      this.record(input, 'not-direct', 0, started);
      return null;
    }

    const candidates = this.cache?.uiVersion === input.frame.uiVersion &&
      this.cache.semanticHash === input.frame.semanticHash
      ? this.cache.candidates
      : eligibleElements(input, this.allowedTargets, false);
    const target = normalizeText(direct.target);
    const exactMatches = candidates.filter((element) => normalizeText(element.label) === target);
    if (exactMatches.length > 1) {
      this.record(input, 'ambiguous', candidates.length, started);
      return null;
    }

    const scored = candidates
      .map((element, index) => ({ element, index, confidence: routingSimilarity(direct.target, element.label) }))
      .sort((a, b) => b.confidence - a.confidence || a.index - b.index);
    const best = scored[0];
    if (!best || best.confidence < 0.90) {
      this.record(input, 'low-confidence', candidates.length, started, best?.confidence ?? 0);
      return null;
    }
    const runnerUp = scored[1]?.confidence ?? 0;
    const margin = best.confidence - runnerUp;
    if (margin < 0.10) {
      this.record(input, 'ambiguous', candidates.length, started, best.confidence, margin);
      return null;
    }

    const element = best.element;
    const command: CommandDraft = {
      id: `local-${input.intent.revision}-${++this.commandSequence}-${element.id}`,
      type: 'click',
      target: element.id,
      label: element.label.slice(0, 160),
      frameSensitive: true,
      route: 'fast-path',
      origin: 'local',
    };
    this.record(input, 'matched', candidates.length, started, best.confidence, margin, element);
    return command;
  }

  private record(
    input: ModelInput,
    reason: LocalRouteDiagnostic['reason'],
    candidateCount: number,
    started: number,
    confidence?: number,
    margin?: number,
    element?: UiElement,
  ): void {
    this.onDiagnostic?.({
      route: 'fast-path',
      at: this.now(),
      intentRevision: input.intent.revision,
      reason,
      target: element?.id,
      // This is local diagnostic metadata, never prompt content. It helps an
      // operator audit the exact allowlist identity without logging the utterance.
      uiaId: element ? uiaIdentity(element) : undefined,
      confidence,
      margin,
      candidateCount,
      durationMs: measureElapsed(started, this.now()),
      frameId: input.frame.frameId,
      uiVersion: input.frame.uiVersion,
      semanticHash: input.frame.semanticHash,
    });
  }
}
