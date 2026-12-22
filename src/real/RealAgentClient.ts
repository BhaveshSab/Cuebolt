import {
  ControlChunkAssembler,
  encodeFramePacket,
  isControlChunkMessage,
  REAL_CHANNELS,
  type ClientControlMessage,
  type HostControlMessage,
  type SignalMessage,
} from '../shared/realProtocol';

export interface RealEvent {
  id: number;
  at: number;
  kind: string;
  message: string;
  tone: 'neutral' | 'live' | 'success' | 'warning';
}

export interface ApprovalRequest {
  commandId: string;
  label: string;
  target?: string;
}

export type FrameDropReason = 'encoder-busy' | 'capture-unavailable' | 'channel-not-open' | 'channel-backpressure' | 'capture-error';
export type BrowserAudioDropReason = 'channel-unavailable' | 'channel-backpressure' | 'channel-send-error';

export interface RealSnapshot {
  status: 'idle' | 'connecting' | 'connected' | 'capturing' | 'error';
  detail: string;
  dryRun: boolean;
  native: string;
  model: string;
  provider: 'unknown' | 'dry-run' | 'gemini' | 'deepseek';
  stt: string;
  screenActive: boolean;
  micActive: boolean;
  transcript: string;
  transcriptFinal: boolean;
  events: RealEvent[];
  approvals: ApprovalRequest[];
  metrics: Record<string, any> | null;
  capture: {
    framesCaptured: number;
    framesEncoded: number;
    framesDropped: number;
    framesDroppedByReason: Record<FrameDropReason, number>;
    /** Last 256 successful draw/encode/readback/packet-build durations. */
    frameEncodeMs: number[];
    audioPackets: number;
    audioDropped: number;
    audioDroppedByReason: Record<BrowserAudioDropReason, number>;
  };
  clockOffsetMs: number;
  roundTripMs: number;
}

interface PublicHostConfig {
  dryRun: boolean;
  native: string;
  model: string;
  provider?: 'dry-run' | 'gemini' | 'deepseek';
  stt: string;
  iceServers: RTCIceServer[];
  requireApproval: boolean;
}

const initialSnapshot = (): RealSnapshot => ({
  status: 'idle',
  detail: 'Connect to the trusted local agent host.',
  dryRun: true,
  native: 'unknown',
  model: 'unknown',
  provider: 'unknown',
  stt: 'unknown',
  screenActive: false,
  micActive: false,
  transcript: '',
  transcriptFinal: false,
  events: [],
  approvals: [],
  metrics: null,
  capture: {
    framesCaptured: 0,
    framesEncoded: 0,
    framesDropped: 0,
    framesDroppedByReason: {
      'encoder-busy': 0,
      'capture-unavailable': 0,
      'channel-not-open': 0,
      'channel-backpressure': 0,
      'capture-error': 0,
    },
    frameEncodeMs: [],
    audioPackets: 0,
    audioDropped: 0,
    audioDroppedByReason: { 'channel-unavailable': 0, 'channel-backpressure': 0, 'channel-send-error': 0 },
  },
  clockOffsetMs: 0,
  roundTripMs: 0,
});

/** Browser console: WebRTC signaling + encoded screen/PCM capture. */
export class RealAgentClient {
  private snapshot = initialSnapshot();
  private listeners = new Set<() => void>();
  private socket: WebSocket | null = null;
  private pc: RTCPeerConnection | null = null;
  private frameChannel: RTCDataChannel | null = null;
  private audioChannel: RTCDataChannel | null = null;
  private controlChannel: RTCDataChannel | null = null;
  private pendingIce: RTCIceCandidateInit[] = [];
  private welcomeResolve: ((value: SignalMessage) => void) | null = null;
  private welcomeReject: ((error: Error) => void) | null = null;
  private displayStream: MediaStream | null = null;
  private micStream: MediaStream | null = null;
  private video: HTMLVideoElement | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private audioContext: AudioContext | null = null;
  private audioNode: AudioWorkletNode | null = null;
  private frameTimer: ReturnType<typeof setInterval> | null = null;
  private syncTimer: ReturnType<typeof setInterval> | null = null;
  private syncRequests = new Map<string, number>();
  private controlChunks = new ControlChunkAssembler();
  private frameId = 0;
  private encodingFrame = false;
  private eventId = 0;
  private lastCaptureNotify = 0;
  private stopping = false;

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  getSnapshot(): RealSnapshot {
    return {
      ...this.snapshot,
      events: [...this.snapshot.events],
      approvals: [...this.snapshot.approvals],
      capture: {
        ...this.snapshot.capture,
        framesDroppedByReason: { ...this.snapshot.capture.framesDroppedByReason },
        frameEncodeMs: [...this.snapshot.capture.frameEncodeMs],
        audioDroppedByReason: { ...this.snapshot.capture.audioDroppedByReason },
      },
    };
  }

  getPreviewStream(): MediaStream | null {
    return this.displayStream;
  }

  /** Must be called directly from a user gesture when capture is requested. */
  async connect(pairingCode = '', withCapture = false): Promise<void> {
    if (this.socket || this.pc) throw new Error('Disconnect before reconnecting');
    this.stopping = false;
    this.update({ status: 'connecting', detail: withCapture ? 'Requesting screen and microphone permission…' : 'Opening authenticated signaling…' });

    // Create permission promises synchronously to preserve transient user activation.
    const mediaPromise = withCapture ? this.requestMedia() : null;
    try {
      await this.connectSignaling(pairingCode);
      const media = mediaPromise ? await mediaPromise : null;
      if (media) {
        this.displayStream = media.display;
        this.micStream = media.mic;
        await this.startCapture(media.display, media.mic);
      } else {
        this.sendControl({ type: 'start', capture: { width: 0, height: 0, fps: 0 } });
      }
    } catch (error) {
      mediaPromise?.catch(() => undefined);
      await this.close();
      throw error;
    }
  }

  sendInstruction(text: string): void {
    if (!text.trim()) return;
    this.sendControl({ type: 'instruction', text: text.trim() });
  }

  respondApproval(commandId: string, approved: boolean): void {
    this.sendControl({ type: 'approval', commandId, approved });
    this.update({ approvals: this.snapshot.approvals.filter((item) => item.commandId !== commandId) });
  }

  async close(): Promise<void> {
    this.stopping = true;
    if (this.controlChannel?.readyState === 'open') {
      try { this.sendControl({ type: 'stop' }); } catch { /* closing anyway */ }
    }
    if (this.frameTimer) clearInterval(this.frameTimer);
    if (this.syncTimer) clearInterval(this.syncTimer);
    this.frameTimer = null;
    this.syncTimer = null;
    this.displayStream?.getTracks().forEach((track) => track.stop());
    this.micStream?.getTracks().forEach((track) => track.stop());
    this.displayStream = null;
    this.micStream = null;
    this.video = null;
    this.canvas = null;
    this.audioNode?.disconnect();
    this.audioNode = null;
    if (this.audioContext && this.audioContext.state !== 'closed') await this.audioContext.close().catch(() => undefined);
    this.audioContext = null;
    this.frameChannel?.close();
    this.audioChannel?.close();
    this.controlChannel?.close();
    this.frameChannel = null;
    this.audioChannel = null;
    this.controlChannel = null;
    this.pc?.close();
    this.pc = null;
    this.socket?.close();
    this.socket = null;
    this.pendingIce = [];
    this.syncRequests.clear();
    this.controlChunks.reset();
    this.update({
      status: 'idle',
      detail: 'Disconnected. No capture or control channel is active.',
      screenActive: false,
      micActive: false,
      approvals: [],
    });
    this.stopping = false;
  }

  private async requestMedia(): Promise<{ display: MediaStream; mic: MediaStream }> {
    if (!navigator.mediaDevices?.getDisplayMedia) {
      throw new Error('Screen capture requires a supported browser on localhost or HTTPS.');
    }
    const displayPromise = navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: 30, max: 30 } },
      audio: false,
    });
    const micPromise = navigator.mediaDevices.getUserMedia({
      video: false,
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
    });
    try {
      const [display, mic] = await Promise.all([displayPromise, micPromise]);
      return { display, mic };
    } catch (error) {
      const display = await displayPromise.catch(() => null);
      display?.getTracks().forEach((track) => track.stop());
      throw error;
    }
  }

  private async connectSignaling(pairingCode: string): Promise<void> {
    const configResponse = await fetch('/agent/config');
    if (!configResponse.ok) throw new Error('Agent host is not reachable through /agent/config');
    const config = await configResponse.json() as PublicHostConfig;
    this.update({ dryRun: config.dryRun, native: config.native, model: config.model, provider: config.provider ?? 'unknown', stt: config.stt });

    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = new WebSocket(`${protocol}//${location.host}/agent/ws`);
    this.socket = socket;
    const welcome = new Promise<SignalMessage>((resolve, reject) => {
      this.welcomeResolve = resolve;
      this.welcomeReject = reject;
    });
    const open = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Signaling connection timed out')), 10_000);
      socket.onopen = () => {
        clearTimeout(timer);
        socket.send(JSON.stringify({ type: 'hello', protocol: 1, pairingCode } satisfies SignalMessage));
        resolve();
      };
      socket.onerror = () => {
        clearTimeout(timer);
        reject(new Error('Signaling WebSocket failed'));
      };
    });
    socket.onmessage = (event) => void this.acceptSignal(JSON.parse(String(event.data)) as SignalMessage).catch((error) => this.fail(error));
    socket.onclose = () => {
      if (!this.stopping && this.snapshot.status !== 'idle') this.fail(new Error('Signaling connection closed'));
    };
    await open;
    await withTimeout(welcome, 10_000, 'Host pairing timed out');
    await this.createPeer(config);
  }

  private async createPeer(config: PublicHostConfig): Promise<void> {
    const pc = new RTCPeerConnection({ iceServers: config.iceServers });
    this.pc = pc;
    pc.onicecandidate = ({ candidate }) => {
      if (candidate) this.signal({ type: 'ice', candidate: candidate.toJSON() });
    };
    pc.onconnectionstatechange = () => {
      this.addEvent('webrtc', `WebRTC ${pc.connectionState}`, pc.connectionState === 'failed' ? 'warning' : 'neutral');
      if (pc.connectionState === 'connected') this.update({ status: 'connected', detail: 'WebRTC connected. Starting capture/runtime…' });
    };

    const control = pc.createDataChannel(REAL_CHANNELS.control, { ordered: true });
    this.controlChannel = control;
    const controlOpen = new Promise<void>((resolve) => { control.onopen = () => resolve(); });
    control.onmessage = ({ data }) => {
      try {
        const parsed: unknown = JSON.parse(String(data));
        if (isControlChunkMessage(parsed)) {
          const complete = this.controlChunks.push(parsed);
          if (complete !== null) this.acceptHostMessage(JSON.parse(complete) as HostControlMessage);
        } else {
          this.acceptHostMessage(parsed as HostControlMessage);
        }
      } catch (error) {
        this.addEvent('error', `Control message: ${errorMessage(error)}`, 'warning');
      }
    };
    const frame = pc.createDataChannel(REAL_CHANNELS.frame, { ordered: false, maxRetransmits: 0 });
    this.frameChannel = frame;
    frame.bufferedAmountLowThreshold = 256 * 1024;
    const audio = pc.createDataChannel(REAL_CHANNELS.audio, { ordered: true });
    this.audioChannel = audio;
    audio.bufferedAmountLowThreshold = 128 * 1024;

    await pc.setLocalDescription(await pc.createOffer());
    if (!pc.localDescription?.sdp) throw new Error('Browser produced no WebRTC offer');
    this.signal({ type: 'offer', sdp: pc.localDescription.sdp });
    await withTimeout(controlOpen, 15_000, 'WebRTC control channel timed out');
    this.update({ status: 'connected', detail: 'Control channel open. Host is ready.' });
    this.addEvent('system', this.snapshot.dryRun ? 'Connected in DRY RUN — no OS input' : 'Connected to live Windows host', this.snapshot.dryRun ? 'warning' : 'success');
    this.syncTimer = setInterval(() => this.syncClock(), 5000);
    this.syncClock();
  }

  private async acceptSignal(message: SignalMessage): Promise<void> {
    if (message.type === 'welcome') {
      this.update({ dryRun: message.dryRun, detail: 'Pairing accepted. Negotiating WebRTC…' });
      this.welcomeResolve?.(message);
      this.welcomeResolve = null;
    } else if (message.type === 'answer' && this.pc) {
      await this.pc.setRemoteDescription({ type: 'answer', sdp: message.sdp });
      for (const candidate of this.pendingIce.splice(0)) await this.pc.addIceCandidate(candidate);
    } else if (message.type === 'ice' && this.pc) {
      if (this.pc.remoteDescription) await this.pc.addIceCandidate(message.candidate);
      else this.pendingIce.push(message.candidate);
    } else if (message.type === 'signal-error') {
      const error = new Error(message.message);
      this.welcomeReject?.(error);
      this.welcomeReject = null;
      throw error;
    }
  }

  private acceptHostMessage(message: HostControlMessage): void {
    switch (message.type) {
      case 'ready':
        this.update({ dryRun: message.dryRun, native: message.native, model: message.model, provider: message.provider ?? 'unknown', stt: message.stt, detail: message.dryRun ? 'Dry-run runtime ready; no OS input.' : 'Live runtime ready.' });
        break;
      case 'status': {
        const native = message.state.startsWith('native:') ? message.state.slice('native:'.length) : undefined;
        this.update({ detail: message.detail ?? message.state, ...(native ? { native } : {}) });
        break;
      }
      case 'transcript':
        this.update({ transcript: message.text, transcriptFinal: message.final });
        break;
      case 'event':
        this.acceptEngineEvent(message.event);
        break;
      case 'approval':
        this.update({ approvals: [...this.snapshot.approvals, { commandId: message.commandId, label: message.label, target: message.target }] });
        this.addEvent('approval', `Approval required: ${message.label}`, 'warning');
        break;
      case 'action':
        this.update({ approvals: this.snapshot.approvals.filter((item) => item.commandId !== message.commandId) });
        this.addEvent('action', message.detail ?? `${message.ok ? 'Action acknowledged' : 'Action failed'}`, message.ok ? 'success' : 'warning');
        break;
      case 'metrics':
        this.update({ metrics: message.metrics as Record<string, any> });
        break;
      case 'time-sync': {
        const clientReceive = Date.now();
        const sent = this.syncRequests.get(message.syncId) ?? message.clientSend;
        this.syncRequests.delete(message.syncId);
        const offset = ((message.hostReceive + message.hostSend) - (sent + clientReceive)) / 2;
        const rtt = Math.max(0, (clientReceive - sent) - (message.hostSend - message.hostReceive));
        this.update({ clockOffsetMs: offset, roundTripMs: rtt });
        break;
      }
      case 'host-error':
        this.addEvent('error', message.message, 'warning');
        this.update({ detail: message.message });
        break;
    }
  }

  private acceptEngineEvent(value: unknown): void {
    const event = value as { type?: string; message?: string; tone?: string };
    if (!event.message) return;
    this.addEvent(event.type ?? 'engine', event.message, event.tone === 'warning' ? 'warning' : event.tone === 'success' ? 'success' : 'neutral');
  }

  private async startCapture(display: MediaStream, mic: MediaStream): Promise<void> {
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.srcObject = display;
    await video.play();
    this.video = video;
    const width = video.videoWidth;
    const height = video.videoHeight;
    if (!width || !height) throw new Error('Shared screen has no video dimensions');
    // The preview uses the original display stream; this canvas is only the
    // provider transport. A 448px short edge keeps vision fallback within the
    // requested 384–512px range while the 1280px cap bounds extreme aspect ratios.
    const scale = Math.min(1, 448 / Math.min(width, height), 1280 / width);
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);
    this.canvas = canvas;

    const AudioContextClass = window.AudioContext;
    const context = new AudioContextClass();
    this.audioContext = context;
    await context.audioWorklet.addModule('/pcm-worklet.js');
    const source = context.createMediaStreamSource(mic);
    const node = new AudioWorkletNode(context, 'cuebolt-pcm');
    const silentSink = context.createGain();
    silentSink.gain.value = 0;
    node.port.onmessage = (event: MessageEvent<ArrayBuffer>) => this.sendAudio(event.data);
    source.connect(node);
    node.connect(silentSink);
    silentSink.connect(context.destination);
    this.audioNode = node;
    await context.resume();

    display.getVideoTracks()[0]?.addEventListener('ended', () => void this.close());
    this.sendControl({ type: 'start', capture: { width: canvas.width, height: canvas.height, fps: 30 } });
    this.frameTimer = setInterval(() => void this.captureFrame(), 1000 / 30);
    this.update({ status: 'capturing', detail: 'Sharing encoded screen and 16 kHz PCM audio.', screenActive: true, micActive: true });
    this.addEvent('capture', `Capture started at ${canvas.width}×${canvas.height} / 30 FPS`, 'live');
  }

  private async captureFrame(): Promise<void> {
    const video = this.video;
    const canvas = this.canvas;
    const channel = this.frameChannel;
    if (this.encodingFrame) {
      this.recordFrameDrop('encoder-busy');
      return;
    }
    if (!video || !canvas || !channel) {
      this.recordFrameDrop('capture-unavailable');
      return;
    }
    if (channel.readyState !== 'open') {
      this.recordFrameDrop('channel-not-open');
      return;
    }
    this.encodingFrame = true;
    this.snapshot.capture.framesCaptured += 1;
    const capturedAt = Date.now() + this.snapshot.clockOffsetMs;
    const encodeStarted = performance.now();
    try {
      const context = canvas.getContext('2d', { alpha: false });
      if (!context) throw new Error('Canvas 2D is unavailable');
      context.drawImage(video, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob((value) => value ? resolve(value) : reject(new Error('JPEG encoding failed')), 'image/jpeg', 0.72));
      const jpeg = new Uint8Array(await blob.arrayBuffer());
      const packet = encodeFramePacket({
        frameId: ++this.frameId,
        capturedAt,
        width: canvas.width,
        height: canvas.height,
        quality: 0.72,
        jpeg,
      });
      this.recordFrameEncode(performance.now() - encodeStarted);
      if (channel.readyState !== 'open') {
        this.recordFrameDrop('channel-not-open');
      } else if (channel.bufferedAmount >= 2 * 1024 * 1024) {
        this.recordFrameDrop('channel-backpressure');
      } else {
        channel.send(packet);
        this.snapshot.capture.framesEncoded += 1;
      }
    } catch (error) {
      this.recordFrameDrop('capture-error');
      this.addEvent('capture', errorMessage(error), 'warning');
    } finally {
      this.encodingFrame = false;
      const now = performance.now();
      if (now - this.lastCaptureNotify > 100) {
        this.lastCaptureNotify = now;
        this.notify();
      }
    }
  }

  private recordFrameDrop(reason: FrameDropReason): void {
    this.snapshot.capture.framesDropped += 1;
    this.snapshot.capture.framesDroppedByReason[reason] += 1;
  }

  private recordFrameEncode(durationMs: number): void {
    const samples = this.snapshot.capture.frameEncodeMs;
    samples.push(durationMs);
    if (samples.length > 256) samples.shift();
  }

  private sendAudio(data: ArrayBuffer): void {
    const channel = this.audioChannel;
    if (!channel || channel.readyState !== 'open') {
      this.recordAudioDrop('channel-unavailable');
      return;
    }
    if (channel.bufferedAmount > 512 * 1024) {
      this.recordAudioDrop('channel-backpressure');
      return;
    }
    try {
      channel.send(data);
      this.snapshot.capture.audioPackets += 1;
    } catch {
      this.recordAudioDrop('channel-send-error');
    }
  }

  private recordAudioDrop(reason: BrowserAudioDropReason): void {
    this.snapshot.capture.audioDropped += 1;
    this.snapshot.capture.audioDroppedByReason[reason] += 1;
  }

  private syncClock(): void {
    if (this.controlChannel?.readyState !== 'open') return;
    const syncId = crypto.randomUUID();
    const clientSend = Date.now();
    this.syncRequests.set(syncId, clientSend);
    this.sendControl({ type: 'time-sync', syncId, clientSend });
  }

  private sendControl(message: ClientControlMessage): void {
    if (this.controlChannel?.readyState !== 'open') throw new Error('Control channel is not open');
    this.controlChannel.send(JSON.stringify(message));
  }

  private signal(message: SignalMessage): void {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(message));
  }

  private fail(error: unknown): void {
    if (this.stopping) return;
    const message = errorMessage(error);
    this.update({ status: 'error', detail: message });
    this.addEvent('error', message, 'warning');
  }

  private addEvent(kind: string, message: string, tone: RealEvent['tone']): void {
    const event = { id: ++this.eventId, at: Date.now(), kind, message, tone };
    // Retain 500 events for diagnostics; the UI still renders only the tail.
    this.update({ events: [...this.snapshot.events.slice(-499), event] });
  }

  private update(patch: Partial<RealSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch };
    this.notify();
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error instanceof Error ? error : new Error(String(error))); },
    );
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
