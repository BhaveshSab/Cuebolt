export const REAL_CHANNELS = {
  frame: 'cuebolt-frame-v1',
  audio: 'cuebolt-audio-v1',
  control: 'cuebolt-control-v1',
} as const;

export const FRAME_MAGIC = [0x43, 0x42, 0x46, 0x31] as const; // CBF1
export const FRAME_HEADER_BYTES = 28;
export const MAX_FRAME_PACKET_BYTES = 8 * 1024 * 1024;
export const MAX_AUDIO_PACKET_BYTES = 64 * 1024;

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
