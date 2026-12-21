import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { delay, monotonicNow } from '../src/engine/async';
import type { Command, Executor, ScreenFrame, ScreenScene, UiElement } from '../src/engine/types';
import { normalizedMetadata, uiaIdentity } from '../src/engine/perception';
import { measureElapsed, type CommandTiming } from '../src/engine/telemetry';

export interface NativeSnapshot {
  semanticHash: string;
  scene: ScreenScene;
  capturedAt: number;
  foregroundHwnd?: string;
  truncated?: boolean;
  fullUiaTree?: boolean;
  visitedCount?: number;
}

export interface NativeSnapshotOptions {
  fullUiaTree?: boolean;
}

export interface NativeCapture {
  jpeg: Uint8Array;
  width: number;
  height: number;
  capturedAt: number;
  foregroundHwnd?: string;
  foregroundWindow?: string;
  captureMs: number;
}

export interface NativeSnapshotProvider {
  ping(): Promise<void>;
  snapshot(options?: NativeSnapshotOptions): Promise<NativeSnapshot>;
  capture?(): Promise<NativeCapture>;
  close(): void;
}

export type ApprovalHandler = (command: Command) => Promise<boolean>;
export type NativeFence = (command: Command, frame: ScreenFrame) => void;

export interface WindowsNativeExecutorOptions {
  /** Diagnostics-only full tree; the exact allowlist remains mandatory. */
  fullUiaTree?: boolean;
  /** Test/diagnostic clock seam; production defaults to the shared monotonic clock. */
  monotonicNow?: () => number;
  /** Runs after the in-flight input count falls, including failed requests. */
  onNativeInputSettled?: () => void;
}

interface PendingRequest {
  resolve: (value: any) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  /** Click-only diagnostics; snapshot/capture traffic does not need command rows. */
  timing?: CommandTiming;
}

/** JSON-lines bridge to the trusted Windows UI Automation / input process. */
export class WindowsNativeExecutor implements Executor, NativeSnapshotProvider {
  private child: ChildProcessWithoutNullStreams | null = null;
  private sequence = 0;
  private pending = new Map<string, PendingRequest>();
  private inputBuffer = '';
  private failure: Error | null = null;
  private activeNativeClicks = 0;
  private readonly monotonicClock: () => number;

  /** True while a click request is between the host fence and native response. */
  get nativeInputInFlight(): boolean {
    return this.activeNativeClicks > 0;
  }

  constructor(
    private readonly executablePath: string,
    private readonly allowedTargets: string[],
    private readonly requireApproval: boolean,
    private readonly approvalHandler: ApprovalHandler,
    private readonly onAction: (command: Command, ok: boolean, detail: string) => void = () => undefined,
    private readonly assertCurrent: NativeFence = () => undefined,
    private readonly options: WindowsNativeExecutorOptions = {},
  ) {
    if (!executablePath) throw new Error('WINDOWS_AGENT_PATH is required');
    if (!allowedTargets.length || allowedTargets.length > 64 || allowedTargets.some((target) => !target || target.length > 128)) {
      throw new Error('Native allowlist must contain 1–64 targets of at most 128 characters');
    }
    this.monotonicClock = options.monotonicNow ?? monotonicNow;
  }

  private ensureChild(): ChildProcessWithoutNullStreams {
    if (this.failure) throw this.failure;
    if (this.child) return this.child;
    const args = ['--allowed-targets', JSON.stringify(this.allowedTargets)];
    if (this.options.fullUiaTree) args.push('--full-uia');
    const child = spawn(this.executablePath, args, {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => this.acceptOutput(chunk));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      // Keep diagnostics bounded and never print environment variables or keys.
      if (chunk.trim()) console.error(`[windows-agent] ${chunk.trim().slice(0, 500)}`);
    });
    child.once('error', (error) => { if (this.child === child) this.fail(error); });
    child.once('exit', (code) => {
      if (this.child === child) this.fail(new Error(`Windows agent exited with code ${code}`));
    });
    return child;
  }

  private acceptOutput(chunk: string): void {
    this.inputBuffer += chunk;
    if (this.inputBuffer.length > 16_000_000) {
      this.fail(new Error('Windows agent response exceeded the bounded buffer'));
      return;
    }
    let newline = this.inputBuffer.indexOf('\n');
    while (newline >= 0) {
      const line = this.inputBuffer.slice(0, newline).trim();
      this.inputBuffer = this.inputBuffer.slice(newline + 1);
      if (line) {
        try {
          // Receipt is recorded when the complete response line reaches the host,
          // before JSON parsing or promise callbacks add more host-side delay.
          const receivedAt = Date.now();
          const message = JSON.parse(line);
          if (message.id && this.pending.has(message.id)) {
            const pending = this.pending.get(message.id)!;
            this.pending.delete(message.id);
            clearTimeout(pending.timer);
            if (pending.timing) recordNativeResponseTiming(pending.timing, message, receivedAt);
            if (message.ok === false) {
              const error = new Error(String(message.error ?? 'Native agent request failed').slice(0, 500));
              if (message.stale === true) error.name = 'StaleCommandError';
              pending.reject(error);
            } else pending.resolve(message);
          }
        } catch {
          // Ignore malformed diagnostic lines; requests time out rather than acting.
        }
      }
      newline = this.inputBuffer.indexOf('\n');
    }
  }

  private request<T>(
    type: string,
    payload: Record<string, unknown>,
    timeoutMs = 5000,
    timing?: CommandTiming,
  ): Promise<T> {
    const child = this.ensureChild();
    const id = `req-${++this.sequence}`;
    // This wall timestamp is submitted to the same-machine helper immediately
    // before host JSON serialization/write, so idle time between requests is not
    // mislabeled as helper queueing. The helper may be busy with an earlier request.
    const submittedAt = Date.now();
    if (timing) timing.nativeRequestSubmittedAt = submittedAt;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        // A late response must not be mistaken for a failed action. Kill the helper
        // so a timed-out click cannot remain queued inside the native process.
        this.fail(new Error(`Native ${type} request timed out`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, timing });
      const line = `${JSON.stringify({ id, type, ...payload, submittedAt })}\n`;
      const writeStartedMonotonic = this.monotonicClock();
      child.stdin.write(line, (error) => {
        if (timing) {
          const writeMs = this.monotonicClock() - writeStartedMonotonic;
          timing.nativeHostWriteMs = Number.isFinite(writeMs) && writeMs >= 0 ? writeMs : undefined;
        }
        if (error) {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(error);
        }
      });
    });
  }

  async ping(): Promise<void> {
    const response = await this.request<any>('ping', {});
    if (response.protocol !== 1) throw new Error('Native agent returned an unsupported protocol version');
  }

  async snapshot(options: NativeSnapshotOptions = {}): Promise<NativeSnapshot> {
    const fullUiaTree = options.fullUiaTree ?? this.options.fullUiaTree ?? false;
    const response = await this.request<any>('snapshot', { fullUia: fullUiaTree });
    if (typeof response.semanticHash !== 'string' || !/^[a-f0-9]{64}$/.test(response.semanticHash)) {
      throw new Error('Native snapshot returned an invalid semantic hash');
    }
    if (!Array.isArray(response.elements) || response.elements.length > 2048) {
      throw new Error('Native snapshot returned an invalid element list');
    }
    const elements = response.elements.map((element: any): UiElement => {
      const originalId = String(element.uiaId ?? element.id ?? '').slice(0, 128);
      const parsedCompactId = Number(element.compactId);
      const compactId = Number.isInteger(parsedCompactId) && parsedCompactId > 0 ? parsedCompactId : undefined;
      const patterns = Array.isArray(element.controlPatterns ?? element.patterns)
        ? (element.controlPatterns ?? element.patterns).map((pattern: unknown) => String(pattern).slice(0, 128)).slice(0, 32)
        : undefined;
      return {
        // Live compact ids are local to this semantic frame. Legacy/fake
        // snapshots without compactId retain their original id for compatibility.
        id: compactId ? String(compactId) : originalId,
        uiaId: originalId || undefined,
        compactId,
        label: String(element.label ?? element.name ?? '').slice(0, 256),
        rect: {
          x: finite(element.rect?.x),
          y: finite(element.rect?.y),
          width: finite(element.rect?.width),
          height: finite(element.rect?.height),
        },
        kind: normalizeKind(element.kind, element.controlType),
        controlType: typeof element.controlType === 'string' ? element.controlType.slice(0, 128) : undefined,
        controlPatterns: patterns,
        enabled: element.enabled !== false,
        offscreen: element.offscreen === true,
        focused: element.focused === true,
        modal: element.modal === true,
        centerX: optionalFinite(element.centerX),
        centerY: optionalFinite(element.centerY),
      };
    }).filter((element: UiElement) => element.id &&
      Number.isFinite(element.rect.x) && Number.isFinite(element.rect.y) &&
      Number.isFinite(element.rect.width) && Number.isFinite(element.rect.height) &&
      element.rect.width > 0 && element.rect.height > 0);
    return {
      semanticHash: response.semanticHash,
      // Preserve the helper's capture clock when supplied; host receipt time is
      // only a fallback for older helpers, not a substitute for capture time.
      capturedAt: nativeCapturedAt(response.capturedAt),
      foregroundHwnd: typeof response.foregroundHwnd === 'string' ? response.foregroundHwnd : undefined,
      truncated: response.truncated,
      fullUiaTree: response.fullUiaTree === true,
      visitedCount: optionalNonnegativeFinite(response.visitedCount),
      scene: {
        name: 'windows-live',
        title: String(response.foregroundWindow ?? 'Windows foreground window').slice(0, 512),
        subtitle: response.truncated === true
          ? 'UI Automation snapshot — INCOMPLETE; input disabled'
          : response.truncated === false
            ? 'UI Automation snapshot'
            : 'UI Automation snapshot — completeness UNVERIFIED',
        accessibility: 'ui-automation',
        ...(typeof response.truncated === 'boolean' ? { accessibilityTruncated: response.truncated } : {}),
        elements,
        status: response.truncated === false ? 'idle' : 'warning',
      },
    };
  }

  async capture(): Promise<NativeCapture> {
    const startedAt = this.monotonicClock();
    const response = await this.request<any>('capture', {}, 15_000);
    if (response.mimeType !== 'image/jpeg' || typeof response.jpegBase64 !== 'string' || response.jpegBase64.length > 12_000_000) {
      throw new Error('Native capture returned an invalid JPEG payload');
    }
    const width = Number(response.width);
    const height = Number(response.height);
    if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0 || width > 4096 || height > 4096) {
      throw new Error('Native capture returned invalid dimensions');
    }
    const jpeg = Buffer.from(response.jpegBase64, 'base64');
    if (!jpeg.length || jpeg.length > 8 * 1024 * 1024 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) {
      throw new Error('Native capture returned malformed JPEG bytes');
    }
    return {
      jpeg: new Uint8Array(jpeg),
      width,
      height,
      capturedAt: nativeCapturedAt(response.capturedAt),
      foregroundHwnd: typeof response.foregroundHwnd === 'string' ? response.foregroundHwnd : undefined,
      foregroundWindow: typeof response.foregroundWindow === 'string' ? response.foregroundWindow.slice(0, 512) : undefined,
      captureMs: validElapsed(this.monotonicClock() - startedAt, 'capture'),
    };
  }

  validate(command: Command, frame: ScreenFrame): boolean {
    if (command.type === 'wait' || command.type === 'screenshot') return true;
    // The broader universal schema is deliberately fail-closed here. In
    // particular, xy-only vision output never becomes an arbitrary OS click.
    if (command.type !== 'click' || command.frameSensitive === false || command.xy) return false;
    if (!command.target) return false;
    if (command.uiVersion !== frame.uiVersion || command.semanticHash !== frame.semanticHash) return false;
    const target = this.resolveTarget(command, frame);
    return Boolean(target && this.allowedTargets.includes(uiaIdentity(target)) &&
      target.enabled !== false && target.offscreen !== true && target.rect.width > 0 && target.rect.height > 0);
  }

  private resolveTarget(command: Command, frame: ScreenFrame): UiElement | null {
    if (!command.target) return null;
    const matches = frame.scene.elements.filter((element) => element.id === command.target);
    // Compact ids must be unique within the frame. Legacy ids retain the old
    // exact-match behavior and are never guessed from a label or coordinate.
    return matches.length === 1 ? matches[0] : null;
  }

  async execute(command: Command, frame: ScreenFrame): Promise<void> {
    if (command.timing && command.timing.executorReceivedAt === undefined) {
      command.timing.executorReceivedAt = Date.now();
    }
    // Execution is a public executor boundary too; do not rely solely on the
    // engine having called validate() before queueing this command.
    if (!this.validate(command, frame)) {
      throw new Error('Only allowlisted id-based click, wait, and screenshot commands are enabled');
    }
    if (command.type === 'wait') {
      await delay(Math.min(1000, Number(command.text) || 35));
      this.assertCurrent(command, frame);
      return;
    }
    if (command.type === 'screenshot') {
      await this.snapshot();
      this.assertCurrent(command, frame);
      return;
    }
    if (command.type !== 'click' || command.xy) throw new Error('Only allowlisted id-based click, wait, and screenshot commands are enabled');

    this.assertCurrent(command, frame);
    const approvalStartedAt = this.monotonicClock();
    if (this.requireApproval && !(await this.approvalHandler(command))) {
      this.onAction(command, false, 'Rejected by operator');
      throw new Error('Action rejected by operator');
    }
    const approvalMs = validElapsed(this.monotonicClock() - approvalStartedAt, 'approval');
    if (command.timing) command.timing.approvalMs = approvalMs;
    // Approval is an await: re-fence the latest intent and UI before requesting input.
    this.assertCurrent(command, frame);
    const target = this.resolveTarget(command, frame);
    if (!target || !this.allowedTargets.includes(uiaIdentity(target))) {
      throw new Error('Compact target no longer resolves to the exact allowlisted UIA identity');
    }
    const nativeStartedAt = Date.now();
    const nativeStartedMonotonic = this.monotonicClock();
    if (command.timing) command.timing.nativeCallStartAt = nativeStartedAt;
    this.activeNativeClicks += 1;
    try {
      const response = await this.request<any>('click', {
        // The model only ever sees the compact id. The trusted host maps it back
        // to the original UIA identity immediately before the native request.
        targetId: uiaIdentity(target),
        compactId: target.compactId !== undefined
          ? String(target.compactId)
          : (target.id === uiaIdentity(target) ? undefined : target.id),
        expectedHash: command.semanticHash,
        fullUia: this.options.fullUiaTree === true,
      }, 10_000, command.timing);
      const nativeReturnedAt = Date.now();
      const nativeReturnedMonotonic = this.monotonicClock();
      if (command.timing) {
        command.timing.nativeCallReturnAt = nativeReturnedAt;
        // Current helpers timestamp immediately before WriteAsync; older helpers
        // may instead provide acknowledgedAt just after SendInput. Preserve the
        // helper-reported diagnostic, but never treat it as flush/host receipt.
        command.timing.ackSentAt = response.ackSentAt !== undefined
          ? optionalNonnegativeFinite(response.ackSentAt)
          : optionalNonnegativeFinite(response.acknowledgedAt);
        command.timing.nativeSnapshotMs = optionalNonnegativeFinite(response.snapshotMs);
        command.timing.nativeValidationMs = optionalNonnegativeFinite(response.validationMs);
        command.timing.nativeSendInputMs = optionalNonnegativeFinite(response.sendInputMs);
        // Do not disguise host IPC time as a helper Stopwatch measurement when
        // an older helper omits totalMs. The round-trip derivation is separate.
        command.timing.nativeTotalMs = optionalNonnegativeFinite(response.totalMs);
        const roundTripMs = nativeReturnedMonotonic - nativeStartedMonotonic;
        command.timing.nativeRoundTripMs = Number.isFinite(roundTripMs) && roundTripMs >= 0
          ? roundTripMs
          : undefined;
      }
      // The helper independently takes a fresh snapshot, checks the same hash and
      // foreground window, hit-tests the target, and fences again before SendInput.
      // `ok` only means the JSON request succeeded; input acknowledgement must be
      // explicit. There is no acknowledgement polling or sleep in this path.
      if (response.acknowledged !== true) {
        throw new Error('Native click response omitted explicit input acknowledgement');
      }
      this.onAction(command, true, `Native input acknowledged at ${response.x},${response.y}; application result not yet verified`);
    } finally {
      this.activeNativeClicks -= 1;
      this.options.onNativeInputSettled?.();
    }
  }

  close(): void {
    this.fail(new Error('Windows agent closed'));
  }

  private fail(error: Error): void {
    if (!this.failure) this.failure = error;
    this.inputBuffer = '';
    this.rejectAll(this.failure);
    const child = this.child;
    this.child = null;
    child?.kill();
  }

  private rejectAll(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }
}

export class DryRunExecutor implements Executor, NativeSnapshotProvider {
  constructor(
    private readonly onAction: (command: Command, ok: boolean, detail: string) => void = () => undefined,
  ) {}

  validate(command: Command, frame: ScreenFrame): boolean {
    if (command.type === 'wait' || command.type === 'screenshot') return true;
    if (command.type !== 'click' || command.frameSensitive === false || command.xy || !command.target) return false;
    return frame.scene.elements.filter((element) => element.id === command.target).length === 1;
  }

  async execute(command: Command, frame: ScreenFrame): Promise<void> {
    if (!this.validate(command, frame)) {
      throw new Error('Dry-run executor accepts only unique id-based click, wait, and screenshot commands');
    }
    await delay(command.type === 'wait' ? 5 : 20);
    this.onAction(command, true, 'DRY RUN — no OS input was sent');
  }

  async ping(): Promise<void> {}

  async snapshot(): Promise<NativeSnapshot> {
    return {
      semanticHash: 'dry-run-static-ui',
      capturedAt: Date.now(),
      scene: { name: 'dry-run', title: 'Dry-run shared screen', elements: [], status: 'idle' },
    };
  }

  close(): void {}
}

function recordNativeResponseTiming(timing: CommandTiming, message: any, receivedAt: number): void {
  // Optional protocol-v1 fields: older helpers leave every new phase unknown.
  // Explicit malformed values never fall back to zero or a legacy timestamp.
  timing.nativeHelperReceivedAt = optionalNonnegativeFinite(message.requestReceivedAt);
  timing.nativeHelperDispatchMs = optionalNonnegativeFinite(message.dispatchMs);
  timing.nativeResponseSentAt = optionalNonnegativeFinite(message.responseSentAt);
  timing.nativeHostReceivedAt = receivedAt;
  timing.nativeRequestDeliveryMs = measureElapsed(
    timing.nativeRequestSubmittedAt,
    timing.nativeHelperReceivedAt,
  );
  timing.nativeResponseResidualMs = measureElapsed(
    timing.nativeResponseSentAt,
    receivedAt,
  );
}

function normalizeKind(kind: unknown, controlType: unknown): UiElement['kind'] {
  const type = normalizedMetadata(String(controlType ?? ''));
  if (type === 'button') return 'button';
  if (type === 'edit' || type === 'combobox') return 'input';
  if (type === 'checkbox' || type === 'radiobutton' || type === 'togglebutton') return 'toggle';
  if (type === 'menuitem') return 'menu';
  if (type === 'tabitem') return 'tab';
  if (type === 'listitem') return 'list';
  if (type === 'treeitem') return 'tree';
  if (type === 'slider') return 'slider';
  if (type === 'hyperlink') return 'hyperlink';
  const value = normalizedMetadata(String(kind ?? ''));
  if (['button', 'input', 'toggle', 'card', 'slider', 'menu', 'tab', 'list', 'tree', 'hyperlink', 'other'].includes(value)) {
    return value as UiElement['kind'];
  }
  return 'card';
}

function optionalFinite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function optionalNonnegativeFinite(value: unknown): number | undefined {
  const parsed = optionalFinite(value);
  return parsed !== undefined && parsed >= 0 ? parsed : undefined;
}

function validElapsed(value: number, phase: string): number {
  if (!Number.isFinite(value) || value < 0) throw new Error(`Invalid monotonic ${phase} duration`);
  return value;
}

function nativeCapturedAt(value: unknown): number {
  // Only an omitted legacy field may use host receipt as a fallback. An
  // explicitly malformed timestamp is invalid evidence, not a fresh measurement.
  if (value === undefined) return Date.now();
  const parsed = optionalNonnegativeFinite(value);
  if (parsed === undefined) throw new Error('Native response returned invalid capturedAt');
  return parsed;
}

function finite(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : Number.NaN;
}
