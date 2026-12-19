export type CommandType = 'click' | 'type' | 'key' | 'scroll' | 'wait' | 'screenshot';

export interface Rect {
  /** Normalized to the screen: 0..1 */
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface UiElement {
  id: string;
  label: string;
  rect: Rect;
  kind?: 'button' | 'input' | 'toggle' | 'card';
  enabled?: boolean;
}

export interface ScreenScene {
  name: string;
  title: string;
  subtitle?: string;
  status?: 'idle' | 'running' | 'success' | 'warning';
  message?: string;
  elements: UiElement[];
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
  at?: number;
  media?: AudioMedia;
}

export interface TranscriptUpdate {
  text: string;
  final: boolean;
}

export interface IntentState extends TranscriptUpdate {
  /** Monotonic epoch. Any transcript edit invalidates older inference. */
  revision: number;
  updatedAt: number;
}

export interface CommandDraft {
  id: string;
  type: CommandType;
  target?: string;
  text?: string;
  label: string;
  /** Wait/screenshot commands can survive a UI version change. */
  frameSensitive?: boolean;
}

export interface Command extends CommandDraft {
  frameId: number;
  uiVersion: number;
  semanticHash: string;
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
}

export interface ModelAdapter {
  stream(input: ModelInput): AsyncIterable<ModelEvent>;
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
  commandsExecuted: number;
  commandsStale: number;
  commandsDuplicate: number;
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
  activeInference: { uiVersion: number; intentRevision: number; startedAt: number } | null;
}

export type TranscribeAdapter = (
  chunk: AudioChunk,
  previous: IntentState | null,
  signal: AbortSignal,
) => TranscriptUpdate | Promise<TranscriptUpdate>;

export interface EngineOptions {
  model: ModelAdapter;
  executor: Executor;
  /** Optional streaming STT. The default adapter consumes demo chunk.text. */
  transcribe?: TranscribeAdapter;
  now?: () => number;
  /** Default 500ms: no more than two inference starts per second. */
  minInferenceIntervalMs?: number;
  /** Bounded action queue; fresh spatial work is never allowed to grow without limit. */
  actionQueueLimit?: number;
  onEvent?: (event: EngineEvent) => void;
}

export const defaultStats = (): EngineStats => ({
  framesSeen: 0,
  framesAccepted: 0,
  framesCoalesced: 0,
  inferencesStarted: 0,
  inferencesCancelled: 0,
  inferenceErrors: 0,
  intentRevisions: 0,
  commandsStreamed: 0,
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
