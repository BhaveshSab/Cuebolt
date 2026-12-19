import WebSocket from 'ws';
import type { TranscriptUpdate } from '../src/engine/types';

export interface DeepgramOptions {
  apiKey: string;
  model?: string;
  endpointingMs?: number;
  url?: string;
  webSocketFactory?: (url: string, options: { headers: Record<string, string> }) => WebSocket;
}

interface DeepgramResult {
  type?: string;
  is_final?: boolean;
  speech_final?: boolean;
  /** Present on normal Deepgram result segments; used only for duplicate detection. */
  start?: number;
  channel_index?: number | number[];
  channel?: { alternatives?: Array<{ transcript?: string }> };
}

/**
 * Persistent Deepgram streaming session. Final segments are accumulated until
 * speech_final/UtteranceEnd; interim hypotheses never become executable intent.
 */
export class DeepgramStt {
  private socket: WebSocket | null = null;
  private committedText = '';
  private interimText = '';
  private keepAlive: ReturnType<typeof setInterval> | null = null;
  private lastFinalAt = 0;
  private lastFinalText = '';
  private committedSegmentIdentity = false;
  private readonly finalSegmentIdentities = new Set<string>();
  droppedPackets = 0;

  onTranscript: ((update: TranscriptUpdate) => void) | null = null;
  onStatus: ((status: string) => void) | null = null;
  onError: ((error: Error) => void) | null = null;

  constructor(private readonly options: DeepgramOptions) {
    if (!options.apiKey) throw new Error('Deepgram API key is required');
  }

  async connect(): Promise<void> {
    if (this.socket && this.socket.readyState === WebSocket.OPEN) return;
    const url = new URL(this.options.url ?? 'wss://api.deepgram.com/v1/listen');
    url.searchParams.set('model', this.options.model ?? 'nova-3');
    url.searchParams.set('encoding', 'linear16');
    url.searchParams.set('sample_rate', '16000');
    url.searchParams.set('channels', '1');
    url.searchParams.set('interim_results', 'true');
    url.searchParams.set('endpointing', String(this.options.endpointingMs ?? 300));
    url.searchParams.set('smart_format', 'true');
    url.searchParams.set('punctuate', 'true');
    url.searchParams.set('vad_events', 'true');
    const factory = this.options.webSocketFactory ?? ((target, init) => new WebSocket(target, init));
    const socket = factory(url.toString(), { headers: { Authorization: `Token ${this.options.apiKey}` } });
    this.socket = socket;

    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Deepgram connection timed out')), 10_000);
      socket.once('open', () => {
        clearTimeout(timeout);
        this.onStatus?.('connected');
        this.keepAlive = setInterval(() => this.sendControl('KeepAlive'), 5000);
        resolve();
      });
      socket.once('error', (error) => {
        clearTimeout(timeout);
        reject(error);
      });
    });

    socket.on('message', (data) => this.acceptMessage(data.toString()));
    socket.on('close', () => {
      if (this.keepAlive) clearInterval(this.keepAlive);
      this.keepAlive = null;
      this.onStatus?.('closed');
    });
    socket.on('error', (error) => this.onError?.(error));
  }

  send(pcm: ArrayBuffer | ArrayBufferView): boolean {
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) return false;
    const bytes = pcm instanceof ArrayBuffer ? pcm.byteLength : pcm.byteLength;
    if (bytes > 64 * 1024 || socket.bufferedAmount > 1_000_000) {
      this.droppedPackets += 1;
      return false;
    }
    socket.send(pcm instanceof ArrayBuffer ? pcm : new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength));
    return true;
  }

  finalize(): void {
    this.sendControl('Finalize');
  }

  close(): void {
    if (this.keepAlive) clearInterval(this.keepAlive);
    this.keepAlive = null;
    this.sendControl('CloseStream');
    this.socket?.close();
    this.socket = null;
  }

  private sendControl(type: 'KeepAlive' | 'Finalize' | 'CloseStream'): void {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify({ type }));
  }

  /** Exported for deterministic protocol tests without a network connection. */
  acceptMessage(raw: string): void {
    let message: DeepgramResult;
    try {
      message = JSON.parse(raw) as DeepgramResult;
    } catch {
      return;
    }
    if (message.type === 'UtteranceEnd') {
      this.emitFinal();
      return;
    }
    if (message.type && message.type !== 'Results') return;
    const transcript = message.channel?.alternatives?.[0]?.transcript?.trim() ?? '';
    if (!transcript) return;

    if (message.is_final) {
      const segmentIdentity = this.segmentIdentity(message);
      if (segmentIdentity && this.finalSegmentIdentities.has(segmentIdentity)) {
        // Some providers repeat a segment when its speech_final flag changes.
        // Flush the existing accumulation once; never append the segment again.
        if (message.speech_final && this.committedText.trim()) this.emitFinal();
        return;
      }
      if (segmentIdentity) {
        this.finalSegmentIdentities.add(segmentIdentity);
        while (this.finalSegmentIdentities.size > 1024) {
          const oldest = this.finalSegmentIdentities.values().next().value;
          if (oldest === undefined) break;
          this.finalSegmentIdentities.delete(oldest);
        }
        this.committedSegmentIdentity = true;
      }
      this.committedText = `${this.committedText} ${transcript}`.trim();
      this.interimText = '';
      if (message.speech_final) this.emitFinal();
      else this.emit();
    } else {
      this.interimText = transcript;
      this.emit();
    }
  }

  private segmentIdentity(message: DeepgramResult): string | null {
    // Start times are stream-relative and distinguish two intentional utterances
    // with identical text. Without timing metadata, retain the conservative
    // legacy text/time fallback below rather than guessing an identity.
    if (typeof message.start !== 'number' || !Number.isFinite(message.start)) return null;
    const channel = Array.isArray(message.channel_index)
      ? message.channel_index.join(',')
      : message.channel_index ?? 0;
    return `${channel}:${message.start}`;
  }

  private emitFinal(): void {
    // UtteranceEnd is not permission to execute an interim hypothesis. Only
    // provider-final segments accumulated in committedText can cross this boundary.
    const text = this.committedText.trim();
    const hasSegmentIdentity = this.committedSegmentIdentity;
    this.committedText = '';
    this.interimText = '';
    this.committedSegmentIdentity = false;
    if (!text) return;
    const now = Date.now();
    if (!hasSegmentIdentity && text === this.lastFinalText && now - this.lastFinalAt < 750) return;
    this.lastFinalText = text;
    this.lastFinalAt = now;
    this.onTranscript?.({ text, final: true });
  }

  private emit(): void {
    const text = `${this.committedText} ${this.interimText}`.trim();
    // Every pre-endpoint update remains non-executable, including finalized
    // segments that are still waiting for the rest of the utterance.
    if (text) this.onTranscript?.({ text, final: false });
  }
}
