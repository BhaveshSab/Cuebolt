import { abortableDelay, delay, monotonicNow } from './async';
import { CueboltEngine } from './CueboltEngine';
import {
  AudioChunk,
  Command,
  CommandDraft,
  EngineEvent,
  EngineSnapshot,
  Executor,
  IntentState,
  ModelAdapter,
  ModelEvent,
  ModelInput,
  Rect,
  ScreenFrame,
  ScreenScene,
  UiElement,
} from './types';

export const DEFAULT_INSTRUCTION = 'Open the deployment panel, run preflight, and deploy';
export const SETTINGS_INSTRUCTION = 'Open settings and enable alerts';

export interface DemoModelConfig {
  thinkMs: number;
  chunkMs: number;
  fragmentsPerCommand: number;
  executeMs: number;
  frameIntervalMs: number;
  minInferenceIntervalMs: number;
}

export const DEMO_MODEL_CONFIG: DemoModelConfig = {
  thinkMs: 320,
  chunkMs: 65,
  fragmentsPerCommand: 3,
  executeMs: 35,
  frameIntervalMs: 1000 / 30,
  minInferenceIntervalMs: 500,
};

export const BENCHMARK_MODEL_CONFIG: DemoModelConfig = {
  thinkMs: 600,
  chunkMs: 80,
  fragmentsPerCommand: 3,
  executeMs: 45,
  frameIntervalMs: 1000 / 30,
  minInferenceIntervalMs: 500,
};

const rect = (x: number, y: number, width: number, height: number): Rect => ({ x, y, width, height });
const element = (
  id: string,
  label: string,
  bounds: Rect,
  kind: UiElement['kind'] = 'button',
): UiElement => ({ id, label, rect: bounds, kind, enabled: true });

const settingsElement = () => element('settings-button', 'Settings', rect(0.04, 0.83, 0.17, 0.09));

function sceneFor(name: string, status: ScreenScene['status'] = 'idle', message?: string): ScreenScene {
  const common = [settingsElement()];
  switch (name) {
    case 'deploy':
      return {
        name,
        title: 'New deployment',
        subtitle: 'Production · ap-south-1',
        status,
        message: message ?? 'Choose a release, then run the preflight checks.',
        elements: [
          ...common,
          element('preflight-button', 'Run preflight', rect(0.53, 0.70, 0.35, 0.11)),
          element('back-button', 'Back', rect(0.23, 0.83, 0.12, 0.09)),
        ],
      };
    case 'preflight':
      return {
        name,
        title: 'Preflight complete',
        subtitle: '12 checks passed · 0 warnings',
        status: 'success',
        message: message ?? 'The release is ready. Confirm to deploy to production.',
        elements: [
          ...common,
          element('confirm-deploy', 'Confirm deploy', rect(0.53, 0.70, 0.35, 0.11)),
          element('back-button', 'Back', rect(0.23, 0.83, 0.12, 0.09)),
        ],
      };
    case 'success':
      return {
        name,
        title: 'Deployment verified',
        subtitle: 'Release apollo-42 · production',
        status: 'success',
        message: message ?? 'Healthy endpoints are serving traffic. Operation complete.',
        elements: [
          ...common,
          element('redeploy-button', 'View release', rect(0.53, 0.70, 0.35, 0.11)),
        ],
      };
    case 'settings':
      return {
        name,
        title: 'Workspace settings',
        subtitle: 'Notifications & agent permissions',
        status,
        message: message ?? 'Choose which events the agent may act on.',
        elements: [
          ...common,
          element('toggle-alerts', 'Enable alerts', rect(0.55, 0.43, 0.29, 0.11), 'toggle'),
        ],
      };
    case 'changed':
      return {
        name,
        title: 'Layout changed',
        subtitle: 'The target moved during inference',
        status: 'warning',
        message: 'Old coordinates are invalid. The agent must re-plan.',
        elements: [
          settingsElement(),
          element('deploy-button-moved', 'Deploy moved', rect(0.16, 0.38, 0.28, 0.11)),
        ],
      };
    case 'overview':
    default:
      return {
        name: 'overview',
        title: 'Good morning, Operator',
        subtitle: 'Apollo / production overview',
        status,
        message: message ?? 'All systems operational. Ready for your next instruction.',
        elements: [
          ...common,
          element('deploy-button', 'New deployment', rect(0.54, 0.55, 0.34, 0.12)),
          element('logs-button', 'View logs', rect(0.54, 0.73, 0.22, 0.09)),
        ],
      };
  }
}

export interface LastAction {
  id: string;
  target: string;
  label: string;
  at: number;
  rect: Rect;
}

/** A deterministic virtual desktop. Only semantic mutations increment uiVersion. */
export class DemoWorld {
  private scene: ScreenScene = sceneFor('overview');
  private frameId = 0;
  private uiVersion = 1;
  private capturedAt = monotonicNow();
  private lastAction: LastAction | null = null;

  tick(): ScreenFrame {
    this.frameId += 1;
    this.capturedAt = monotonicNow();
    return this.currentFrame();
  }

  currentFrame(): ScreenFrame {
    return {
      frameId: this.frameId,
      capturedAt: this.capturedAt,
      uiVersion: this.uiVersion,
      semanticHash: JSON.stringify(this.scene),
      scene: this.scene,
    };
  }

  get view() {
    return {
      frame: this.currentFrame(),
      lastAction: this.lastAction,
      uiVersion: this.uiVersion,
    };
  }

  reset(): void {
    this.scene = sceneFor('overview');
    this.uiVersion += 1;
    this.lastAction = null;
    this.tick();
  }

  mutateUi(): void {
    this.scene = sceneFor('changed', 'warning');
    this.uiVersion += 1;
    this.tick();
  }

  apply(command: Command): void {
    const previousElement = this.scene.elements.find((item) => item.id === command.target);
    const target = command.target ?? command.type;
    this.lastAction = {
      id: command.id,
      target,
      label: command.label,
      at: monotonicNow(),
      rect: previousElement?.rect ?? rect(0.5, 0.5, 0.01, 0.01),
    };

    switch (target) {
      case 'deploy-button':
        this.scene = sceneFor('deploy');
        break;
      case 'preflight-button':
        this.scene = sceneFor('preflight', 'success', 'Preflight passed. Confirm the production release.');
        break;
      case 'confirm-deploy':
        this.scene = sceneFor('success');
        break;
      case 'settings-button':
        this.scene = sceneFor('settings');
        break;
      case 'toggle-alerts':
        this.scene = sceneFor('settings', 'success', 'Alerts enabled. The agent will notify this workspace.');
        break;
      case 'back-button':
        this.scene = sceneFor('overview');
        break;
      default:
        // Non-spatial/demo commands still produce a visible, honest status update.
        this.scene = {
          ...this.scene,
          status: 'success',
          message: `${command.label} completed in the virtual executor.`,
        };
        break;
    }
    this.uiVersion += 1;
    this.tick();
  }
}

export class StaleCommandError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StaleCommandError';
  }
}

/** Virtual OS boundary. A real adapter would replace this class, not the engine. */
export class DemoExecutor implements Executor {
  constructor(
    private readonly world: DemoWorld,
    private readonly config: DemoModelConfig,
    private readonly onChange: () => void = () => undefined,
  ) {}

  validate(command: Command, frame: ScreenFrame): boolean {
    if (command.type === 'wait' || command.type === 'screenshot') return true;
    const target = frame.scene.elements.find((item) => item.id === command.target);
    return Boolean(target && target.enabled !== false);
  }

  async execute(command: Command): Promise<void> {
    if (command.type === 'wait') {
      await delay(Number(command.text) || 35);
      return;
    }
    if (command.type === 'screenshot') {
      this.onChange();
      return;
    }

    await delay(this.config.executeMs);
    // Re-check after the await: this is the OS adapter's atomicity boundary.
    if (command.frameSensitive !== false && this.world.view.uiVersion !== command.uiVersion) {
      throw new StaleCommandError(`UI v${command.uiVersion} → v${this.world.view.uiVersion}`);
    }
    const current = this.world.currentFrame();
    if (command.frameSensitive !== false && current.semanticHash !== command.semanticHash) {
      throw new StaleCommandError('UI layout hash changed');
    }
    const target = current.scene.elements.find((item) => item.id === command.target);
    if (!target || target.enabled === false) {
      throw new StaleCommandError(`target ${command.target ?? 'unknown'} is unavailable`);
    }
    this.world.apply(command);
    this.onChange();
  }
}

/**
 * A small streaming multimodal-model stand-in. It emits structured commands before
 * the stream ends, so the execution loop can overlap generation. Replace this with
 * a persistent WebSocket/WebRTC model adapter for a real model benchmark.
 */
export class ScriptedModel implements ModelAdapter {
  private sequence = 0;

  constructor(private readonly config: DemoModelConfig) {}

  async *stream(input: ModelInput): AsyncGenerator<ModelEvent> {
    await abortableDelay(this.config.thinkMs, input.signal);
    const drafts = this.plan(input.frame, input.intent);
    for (const draft of drafts) {
      const fragments = fragmentsFor(draft, this.config.fragmentsPerCommand);
      for (const fragment of fragments) {
        await abortableDelay(this.config.chunkMs, input.signal);
        yield { type: 'delta', commandId: draft.id, delta: fragment };
      }
      // Complete commands are emitted immediately; later commands remain in flight.
      yield { type: 'command', command: draft };
    }
    yield { type: 'done' };
  }

  private plan(frame: ScreenFrame, intent: IntentState): CommandDraft[] {
    const primary = this.primaryFor(frame, intent);
    if (!primary) return [];
    return [
      primary,
      {
        id: `${primary.id}-settle`,
        type: 'wait',
        text: '35',
        label: 'Settle UI',
        frameSensitive: false,
      },
    ];
  }

  private primaryFor(frame: ScreenFrame, intent: IntentState): CommandDraft | null {
    const text = intent.text.toLowerCase();
    const scene = frame.scene;
    let target: string | null = null;

    if (text.includes('settings') || text.includes('alert')) {
      if (scene.name === 'settings' && scene.status === 'success') return null;
      target = scene.name === 'settings' ? 'toggle-alerts' : 'settings-button';
    } else if (scene.name === 'overview') {
      target = 'deploy-button';
    } else if (scene.name === 'deploy') {
      target = 'preflight-button';
    } else if (scene.name === 'preflight') {
      target = 'confirm-deploy';
    } else {
      return null;
    }

    const selected = scene.elements.find((item) => item.id === target);
    if (!selected) return null;
    const id = `cmd-${++this.sequence}-${selected.id}`;
    return {
      id,
      type: 'click',
      target: selected.id,
      label: selected.label,
      frameSensitive: true,
    };
  }
}

function fragmentsFor(draft: CommandDraft, count: number): string[] {
  const source = `${draft.type}:${draft.target ?? draft.text ?? ''}:${draft.label}`;
  const size = Math.max(1, Math.ceil(source.length / Math.max(1, count)));
  const result: string[] = [];
  for (let index = 0; index < source.length; index += size) {
    result.push(source.slice(index, index + size));
  }
  while (result.length < count) result.push('·');
  return result.slice(0, count);
}

export interface DemoSnapshot {
  running: boolean;
  startedAt: number;
  now: number;
  config: DemoModelConfig;
  engine: EngineSnapshot;
  world: DemoWorld['view'];
  events: EngineEvent[];
}

/** Owns the demo adapters and exposes a subscribable snapshot to React. */
export class DemoController {
  private world: DemoWorld;
  private model: ScriptedModel;
  private engine: CueboltEngine;
  private config: DemoModelConfig;
  private frameTimer: ReturnType<typeof setInterval> | null = null;
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private listeners = new Set<() => void>();
  private events: EngineEvent[] = [];
  private running = false;
  private startedAt = monotonicNow();

  constructor(config: Partial<DemoModelConfig> = {}) {
    this.config = { ...DEMO_MODEL_CONFIG, ...config };
    this.world = new DemoWorld();
    this.model = new ScriptedModel(this.config);
    this.engine = this.makeEngine();
  }

  private makeEngine(): CueboltEngine {
    return new CueboltEngine({
      model: this.model,
      executor: new DemoExecutor(this.world, this.config, () => this.pushFrame()),
      minInferenceIntervalMs: this.config.minInferenceIntervalMs,
      // The virtual lab visualizes legacy UI-driven replanning. The trusted live
      // runtime uses the strict post-action policy instead.
      allowPostActionUiInference: true,
      onEvent: (event) => {
        this.events = [...this.events.slice(-99), event];
        this.notify();
      },
    });
  }

  start(instruction = DEFAULT_INSTRUCTION): void {
    if (this.running) return;
    this.running = true;
    this.startedAt = monotonicNow();
    this.engine.start();
    this.pushFrame();
    this.frameTimer = setInterval(() => this.pushFrame(), this.config.frameIntervalMs);
    this.schedule(() => this.pushAudio({ text: partial(instruction), final: false }), 70);
    this.schedule(() => this.pushAudio({ text: instruction, final: true }), 240);
    this.notify();
  }

  async restart(instruction = DEFAULT_INSTRUCTION): Promise<void> {
    await this.stop();
    this.events = [];
    this.world = new DemoWorld();
    this.model = new ScriptedModel(this.config);
    this.engine = this.makeEngine();
    this.start(instruction);
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    if (this.frameTimer) clearInterval(this.frameTimer);
    this.frameTimer = null;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    await this.engine.stop();
    this.notify();
  }

  sendInstruction(instruction: string): void {
    const text = instruction.trim();
    if (!text || !this.running) return;
    // An interim edit immediately invalidates the previous intent epoch.
    this.pushAudio({ text: partial(text), final: false });
    this.schedule(() => this.pushAudio({ text, final: true }), 170);
  }

  injectUiChange(): void {
    if (!this.running) return;
    this.world.mutateUi();
    this.pushFrame();
    this.notify();
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  getSnapshot(): DemoSnapshot {
    return {
      running: this.running,
      startedAt: this.startedAt,
      now: monotonicNow(),
      config: this.config,
      engine: this.engine.getSnapshot(),
      world: this.world.view,
      events: [...this.events],
    };
  }

  private pushFrame(): void {
    if (!this.running) return;
    this.engine.pushFrame(this.world.tick());
  }

  private pushAudio(chunk: AudioChunk): void {
    if (!this.running) return;
    this.engine.pushAudio({ ...chunk, at: monotonicNow() });
  }

  private schedule(callback: () => void, ms: number): void {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      callback();
    }, ms);
    this.timers.add(timer);
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
  }
}

function partial(text: string): string {
  if (text.length < 12) return text;
  const cut = Math.max(6, Math.floor(text.length * 0.58));
  return text.slice(0, cut);
}
