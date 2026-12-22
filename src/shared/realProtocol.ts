export const REAL_CHANNELS = {
  frame: 'cuebolt-frame-v1',
  audio: 'cuebolt-audio-v1',
  control: 'cuebolt-control-v1',
} as const;

export const FRAME_MAGIC = [0x43, 0x42, 0x46, 0x31] as const; // CBF1
export const FRAME_HEADER_BYTES = 28;
export const MAX_FRAME_PACKET_BYTES = 8 * 1024 * 1024;
export const MAX_AUDIO_PACKET_BYTES = 64 * 1024;
/**
 * JSON control messages (metrics snapshots) grow with retained action/provider
 * history and can exceed Chromium's SCTP max message size. Host messages above
 * this many UTF-16 code units are split into ordered control-chunk messages.
 * 48K code units is at most 144 KiB even for 3-byte UTF-8 characters, safely
 * below the 256 KiB SCTP limit.
 */
export const CONTROL_CHUNK_CHARS = 48 * 1024;
export const MAX_CONTROL_MESSAGE_CHARS = 8 * 1024 * 1024;
export const MAX_CONTROL_CHUNKS = 512;

export interface ControlChunkMessage {
  type: 'control-chunk';
  id: number;
  index: number;
  total: number;
  data: string;
}

export function isControlChunkMessage(value: unknown): value is ControlChunkMessage {
  if (!value || typeof value !== 'object') return false;
  const chunk = value as Record<string, unknown>;
  return chunk.type === 'control-chunk';
}

/** Split one serialized host control message into ordered, bounded chunks. */
export function splitControlMessage(text: string, id: number, chunkChars = CONTROL_CHUNK_CHARS): ControlChunkMessage[] {
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error('Control chunk id must be a positive integer');
  if (!Number.isInteger(chunkChars) || chunkChars < 1 || chunkChars > CONTROL_CHUNK_CHARS) {
    throw new Error('Control chunk size is out of range');
  }
  if (text.length > MAX_CONTROL_MESSAGE_CHARS) throw new Error('Control message exceeds the 8M-character safety limit');
  const total = Math.max(1, Math.ceil(text.length / chunkChars));
  if (total > MAX_CONTROL_CHUNKS) throw new Error('Control message requires too many chunks');
  const chunks: ControlChunkMessage[] = [];
  for (let index = 0; index < total; index += 1) {
    chunks.push({ type: 'control-chunk', id, index, total, data: text.slice(index * chunkChars, (index + 1) * chunkChars) });
  }
  return chunks;
}

/**
 * Reassemble ordered host control chunks. Incomplete or malformed sequences are
 * dropped rather than merged into another message; ordered delivery means the
 * next index 0 starts a fresh message.
 */
export class ControlChunkAssembler {
  private current: { id: number; total: number; next: number; parts: string[]; chars: number } | null = null;

  reset(): void {
    this.current = null;
  }

  push(chunk: ControlChunkMessage): string | null {
    if (!chunk || chunk.type !== 'control-chunk') throw new Error('Not a control chunk');
    const { id, index, total, data } = chunk;
    if (!Number.isSafeInteger(id) || id <= 0 || !Number.isSafeInteger(index) || index < 0 ||
        !Number.isSafeInteger(total) || total <= 0 || total > MAX_CONTROL_CHUNKS || index >= total) {
      this.current = null;
      throw new Error('Malformed control chunk header');
    }
    if (typeof data !== 'string' || data.length > CONTROL_CHUNK_CHARS) {
      this.current = null;
      throw new Error('Malformed control chunk payload');
    }
    if (index === 0) {
      this.current = { id, total, next: 1, parts: [data], chars: data.length };
      if (total === 1) {
        this.current = null;
        return data;
      }
      return null;
    }
    const current = this.current;
    if (!current || current.id !== id || current.total !== total || current.next !== index) {
      this.current = null;
      throw new Error('Control chunk sequence is incomplete or out of order');
    }
    if (current.chars + data.length > MAX_CONTROL_MESSAGE_CHARS) {
      this.current = null;
      throw new Error('Reassembled control message exceeds the 8M-character safety limit');
    }
    current.parts.push(data);
    current.chars += data.length;
    current.next += 1;
    if (current.next === current.total) {
      const text = current.parts.join('');
      this.current = null;
      return text;
    }
    return null;
  }
}

export interface FramePacket {
  frameId: number;
  /** Unix epoch milliseconds, corrected using the console/host clock sync. */
  capturedAt: number;
  width: number;
  height: number;
  quality: number;
  jpeg: Uint8Array;
}

export function asUint8Array(data: ArrayBuffer | ArrayBufferView): Uint8Array {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

export function encodeFramePacket(packet: Omit<FramePacket, 'jpeg'> & { jpeg: Uint8Array }): Uint8Array {
  if (packet.jpeg.byteLength + FRAME_HEADER_BYTES > MAX_FRAME_PACKET_BYTES) {
    throw new Error('Frame packet exceeds the 8 MiB safety limit');
  }
  const output = new Uint8Array(FRAME_HEADER_BYTES + packet.jpeg.byteLength);
  output.set(FRAME_MAGIC, 0);
  const view = new DataView(output.buffer);
  view.setUint32(4, packet.frameId >>> 0, true);
  view.setFloat64(8, packet.capturedAt, true);
  view.setUint16(16, packet.width, true);
  view.setUint16(18, packet.height, true);
  view.setUint32(20, packet.jpeg.byteLength, true);
  view.setUint16(24, Math.round(packet.quality * 100), true);
  view.setUint16(26, 0, true);
  output.set(packet.jpeg, FRAME_HEADER_BYTES);
  return output;
}

export function decodeFramePacket(data: ArrayBuffer | ArrayBufferView): FramePacket {
  const bytes = asUint8Array(data);
  if (bytes.byteLength < FRAME_HEADER_BYTES || bytes.byteLength > MAX_FRAME_PACKET_BYTES) {
    throw new Error('Invalid frame packet size');
  }
  for (let index = 0; index < FRAME_MAGIC.length; index += 1) {
    if (bytes[index] !== FRAME_MAGIC[index]) throw new Error('Invalid frame packet magic');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const jpegLength = view.getUint32(20, true);
  if (jpegLength === 0 || FRAME_HEADER_BYTES + jpegLength !== bytes.byteLength) {
    throw new Error('Invalid JPEG payload length');
  }
  return {
    frameId: view.getUint32(4, true),
    capturedAt: view.getFloat64(8, true),
    width: view.getUint16(16, true),
    height: view.getUint16(18, true),
    quality: view.getUint16(24, true) / 100,
    jpeg: bytes.slice(FRAME_HEADER_BYTES),
  };
}

export type SignalMessage =
  | { type: 'hello'; pairingCode?: string; protocol: 1 }
  | { type: 'welcome'; clientId: string; dryRun: boolean }
  | { type: 'offer'; sdp: string }
  | { type: 'answer'; sdp: string }
  | { type: 'ice'; candidate: RTCIceCandidateInit }
  | { type: 'signal-error'; message: string };

export type ClientControlMessage =
  | { type: 'start'; capture: { width: number; height: number; fps: number } }
  | { type: 'stop' }
  | { type: 'instruction'; text: string }
  | { type: 'approval'; commandId: string; approved: boolean }
  | { type: 'time-sync'; clientSend: number; syncId: string }
  | { type: 'get-state' };

export type HostControlMessage =
  | { type: 'ready'; dryRun: boolean; native: string; model: string; provider?: 'dry-run' | 'gemini' | 'deepseek'; stt: string }
  | { type: 'status'; state: string; detail?: string }
  | { type: 'transcript'; text: string; final: boolean; revision?: number }
  | { type: 'event'; event: unknown }
  | { type: 'approval'; commandId: string; label: string; target?: string }
  | { type: 'action'; commandId: string; ok: boolean; latencyMs?: number; detail?: string }
  | { type: 'metrics'; metrics: unknown }
  | { type: 'time-sync'; syncId: string; clientSend: number; hostReceive: number; hostSend: number }
  | { type: 'host-error'; message: string };
