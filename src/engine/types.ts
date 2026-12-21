import type { CommandTiming, CommandTimingPhase } from './telemetry';

export type CommandType =
  | 'click'
  | 'dblclick'
  | 'rclick'
  | 'type'
  | 'key'
  | 'hotkey'
  | 'scroll'
  | 'wait'
  | 'screenshot'
  | 'need_vision';

export type ActionRoute = 'fast-path' | 'text' | 'uia-text' | 'vision' | 'model';

export interface Rect {
  /** Normalized to the screen: 0..1 */
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface UiElement {
  /** Compact per-frame id in live UIA frames; legacy id in virtual/legacy frames. */
  id: string;
  /** Original UI Automation identity used by the exact executor allowlist. */
  uiaId?: string;
  compactId?: number;
  label: string;
  rect: Rect;
  kind?: 'button' | 'input' | 'toggle' | 'card' | 'slider' | 'menu' | 'tab' | 'list' | 'tree' | 'hyperlink' | 'other';
  /** Real UIA metadata; unlike kind, this is not a best-effort classification. */
  controlType?: string;
  controlPatterns?: string[];
  enabled?: boolean;
  offscreen?: boolean;
  focused?: boolean;
  modal?: boolean;
  /** Local native mapping only. These are never serialized into a Gemini prompt. */
  centerX?: number;
  centerY?: number;
}

export interface ScreenScene {
  name: string;
  title: string;
  subtitle?: string;
  status?: 'idle' | 'running' | 'success' | 'warning';
  message?: string;
  elements: UiElement[];
  /** Set by the trusted native collector, not inferred from an app name. */
  accessibility?: 'ui-automation';
  /** Only explicit false proves complete UIA; true=truncated and undefined=unverified. */
  accessibilityTruncated?: boolean;
}

export interface FrameMedia {
  width: number;
  height: number;
  encoding: 'virtual' | 'rgba' | 'jpeg' | 'webp' | 'webgpu-texture';
  /** ImageBitmap, ArrayBuffer, texture handle, etc. Owned by the capture/model adapter. */
  data: unknown;
}

export interface ScreenFrame {
  frameId: number;
  capturedAt: number;
  /** Trusted native foreground identity; used for post-action revalidation. */
  foregroundHwnd?: string;
  /** Changes only when the semantic UI changes, not when a cursor moves. */
  uiVersion: number;
  /** A cheap change-detection key supplied by the capture adapter. */
  semanticHash: string;
  /** Virtual scene for the demo; real adapters may attach encoded pixels in media. */
  scene: ScreenScene;
  media?: FrameMedia;
}

export interface AudioMedia {
  data: Uint8Array | ArrayBuffer;
  sampleRate: number;
  channels: number;
  encoding: 'pcm16' | 'opus' | 'webm';
}

export interface AudioChunk {
  /** Cumulative text for the demo/default STT. Real adapters can supply media only. */
  text?: string;
  /** Endpoint hint for the default demo STT; a real transcriber returns its own final flag. */
  final: boolean;
  /** Stable identity of one accepted final utterance; distinct repeats need distinct IDs. */
  utteranceId?: string;
  at?: number;
  media?: AudioMedia;
}

export interface TranscriptUpdate {
  text: string;
  final: boolean;
  /** Optional provider/runtime identity used to distinguish a repeat from a duplicate notification. */
  utteranceId?: string;
}

export interface IntentState extends TranscriptUpdate {
  /** Monotonic epoch. Any transcript edit invalidates older inference. */
  revision: number;
  updatedAt: number;
}

export interface CommandDraft {
  id: string;
  type: CommandType;
  /** Compact target id, resolved locally to uiaId before native input. */
  target?: string;
  text?: string;
  keys?: string[];
  /** Parsed for diagnostics only; the safe native executor rejects xy-only input. */
  xy?: [number, number];
  label: string;
  /** Wait/screenshot commands can survive a UI version change. */
  frameSensitive?: boolean;
  /** Set by trusted routing code, never accepted from model JSON. */
  route?: ActionRoute;
  requestId?: string;
  origin?: 'local' | 'model';
  /** Trusted adapter/engine telemetry; parseCommand never accepts this from JSON. */
  timing?: CommandTiming;
}

export interface Command extends CommandDraft {
  frameId: number;
  uiVersion: number;
  semanticHash: string;
  /** Host-derived stable identity/metadata; never parsed from model output. */
  targetUiaId?: string;
  targetFingerprint?: string;
  foregroundHwnd?: string;
  intentRevision: number;
  intentAt: number;
  frameAt: number;
  completedAt: number;
}

export type ModelEvent =
  | { type: 'delta'; commandId: string; delta: string }
  | { type: 'command'; command: CommandDraft }
  | { type: 'done' };

export interface ModelInput {
  frame: ScreenFrame;
  intent: IntentState;
  signal: AbortSignal;
  /** Trusted engine identity used to invalidate a multi-step stream as one epoch. */
  streamId?: string;
  /** Opt-in NDJSON multi-step pipeline; the default remains one next action. */
  multiStep?: boolean;
}

export interface ModelAdapter {
  stream(input: ModelInput): AsyncIterable<ModelEvent>;
  /** Optional non-executing interim-speech preparation/connection warm-up. */
  prewarm?(input: ModelInput): void;
  /** Close persistent provider transport when the runtime stops. */
  close?(): void;
}

export interface LocalCommandRouter {
  resolve(input: ModelInput): CommandDraft | null;
  prewarm?(input: ModelInput): void;
}

export interface Executor {
  validate?(command: Command, frame: ScreenFrame): boolean;
  execute(command: Command, frame: ScreenFrame): Promise<void>;
}

export type EventTone = 'neutral' | 'live' | 'success' | 'warning' | 'muted';

export interface EngineEvent {
  id: number;
  at: number;
  type: 'system' | 'frame' | 'intent' | 'infer' | 'command' | 'execute' | 'action' | 'drop';
  message: string;
  tone: EventTone;
  latencyMs?: number;
}

export interface EngineStats {
  framesSeen: number;
  framesAccepted: number;
  framesCoalesced: number;
  inferencesStarted: number;
  inferencesCancelled: number;
  inferenceErrors: number;
  intentRevisions: number;
  commandsStreamed: number;
  commandsLocal: number;
  commandsExecuted: number;
  commandsStale: number;
  commandsDuplicate: number;
  inferencesSuppressed: number;
  commandsInvalid: number;
  executionErrors: number;
  queueDropped: number;
  lastLatencyMs: number | null;
  latencySamples: number[];
}

export interface EngineSnapshot {
  running: boolean;
  frame: ScreenFrame | null;
  intent: IntentState | null;
  stats: EngineStats;
  activeInference: { uiVersion: number; intentRevision: number; startedAt: number; streamId?: string } | null;
  /** Number of complete commands waiting for the execute loop. */
  actionQueueSize?: number;
}

export type TranscribeAdapter = (
  chunk: AudioChunk,
  previous: IntentState | null,
  signal: AbortSignal,
) => TranscriptUpdate | Promise<TranscriptUpdate>;

export interface EngineOptions {
  model: ModelAdapter;
  executor: Executor;
  /** Optional conservative direct-command router; it never bypasses execution fences. */
  localRouter?: LocalCommandRouter;
  /** Optional streaming STT. The default adapter consumes demo chunk.text. */
  transcribe?: TranscribeAdapter;
  now?: () => number;
  /** Default 500ms: no more than two inference starts per second. */
  minInferenceIntervalMs?: number;
  /** Bounded action queue; fresh spatial work is never allowed to grow without limit. */
  actionQueueLimit?: number;
  /**
   * Live default is false: a completed intent is not re-planned on UI-only changes.
   * The virtual demo can opt in to its legacy visual replanning behavior.
   */
  allowPostActionUiInference?: boolean;
  /** Enable NDJSON multi-step invalidation across queued commands; default false. */
  streamedMultiStep?: boolean;
  /**
   * Trusted post-acknowledgement UIA capture used only to revalidate successors
   * of an enabled multi-step stream. The returned frame is not a new intent.
   */
  captureAfterAction?: (command: Command) => Promise<ScreenFrame | null>;
  /** Trusted diagnostics only; never supplied by model JSON. */
  onCommandTiming?: (command: Command, phase: CommandTimingPhase) => void;
  /** Runs after execution and any post-action revalidation/drop handling, on every exit path. */
  onExecutionSettled?: (command: Command) => void;
  onEvent?: (event: EngineEvent) => void;
}

export const defaultStats = (): EngineStats => ({
  framesSeen: 0,
  framesAccepted: 0,
  framesCoalesced: 0,
  inferencesStarted: 0,
  inferencesCancelled: 0,
  inferencesSuppressed: 0,
  inferenceErrors: 0,
  intentRevisions: 0,
  commandsStreamed: 0,
  commandsLocal: 0,
  commandsExecuted: 0,
  commandsStale: 0,
  commandsDuplicate: 0,
  commandsInvalid: 0,
  executionErrors: 0,
  queueDropped: 0,
  lastLatencyMs: null,
  latencySamples: [],
});

export function percentile(values: number[], p: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index];
}
