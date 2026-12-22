import { randomUUID } from 'node:crypto';
import { RTCPeerConnection, type RTCDataChannel } from '@webrtc-node/webrtc';
import WebSocket from 'ws';
import { CONTROL_CHUNK_CHARS, decodeFramePacket, REAL_CHANNELS, splitControlMessage, type ClientControlMessage, type HostControlMessage, type SignalMessage } from '../src/shared/realProtocol';
import type { AgentConfig } from './config';
import type { AgentRuntime } from './AgentRuntime';

/** One authenticated browser peer and its three data channels. */
export class PeerSession {
  readonly clientId = randomUUID();
  private pc: RTCPeerConnection;
  private control: RTCDataChannel | null = null;
  private pendingIce: RTCIceCandidateInit[] = [];
  private closed = false;
  private closePromise: Promise<void> | null = null;
  private lastPacketError = 0;
  private controlChunkId = 0;
  private lastControlError = 0;

  constructor(
    private readonly socket: WebSocket,
    private readonly config: AgentConfig,
    private readonly runtime: AgentRuntime,
    private readonly onClose: (session: PeerSession) => void,
  ) {
    this.pc = new RTCPeerConnection({ iceServers: config.iceServers });
    this.pc.onicecandidate = ({ candidate }) => {
      if (candidate) this.signal({ type: 'ice', candidate: candidate.toJSON() });
    };
    this.pc.ondatachannel = ({ channel }) => this.acceptChannel(channel);
    this.pc.onconnectionstatechange = () => {
      this.send({ type: 'status', state: `webrtc:${this.pc.connectionState}` });
      if (this.pc.connectionState === 'failed') this.send({ type: 'host-error', message: 'WebRTC connection failed' });
    };
  }

  async handle(message: SignalMessage): Promise<void> {
    if (this.closed) return;
    if (message.type === 'offer') {
      await this.pc.setRemoteDescription({ type: 'offer', sdp: message.sdp });
      for (const candidate of this.pendingIce.splice(0)) await this.pc.addIceCandidate(candidate);
      await this.pc.setLocalDescription(await this.pc.createAnswer());
      const sdp = this.pc.localDescription?.sdp;
      if (!sdp) throw new Error('Host produced no SDP answer');
      this.signal({ type: 'answer', sdp });
    } else if (message.type === 'ice') {
      if (this.pc.remoteDescription) await this.pc.addIceCandidate(message.candidate);
      else this.pendingIce.push(message.candidate);
    }
  }

  sendControl(message: HostControlMessage): void {
    this.send(message);
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this.closePromise = (async () => {
      try {
        await this.runtime.stop();
      } catch (error) {
        console.error(`[agent] Runtime stop failed: ${errorMessage(error)}`);
      } finally {
        this.pc.close();
        this.onClose(this);
      }
    })();
    return this.closePromise;
  }

  private acceptChannel(channel: RTCDataChannel): void {
    channel.binaryType = 'arraybuffer';
    if (channel.label === REAL_CHANNELS.control) {
      this.control = channel;
      this.runtime.setControlSender((message) => this.sendControl(message));
      channel.onopen = () => {
        this.send({ type: 'status', state: 'control:open' });
        this.runtime.publishMetrics();
      };
      channel.onmessage = ({ data }) => void this.acceptControl(data);
    } else if (channel.label === REAL_CHANNELS.frame) {
      channel.onmessage = ({ data }) => {
        try {
          this.runtime.pushFrame(decodeFramePacket(data as ArrayBuffer));
        } catch (error) {
          const now = Date.now();
          if (now - this.lastPacketError > 2000) {
            this.lastPacketError = now;
            this.send({ type: 'host-error', message: `Frame packet: ${errorMessage(error)}` });
          }
        }
      };
    } else if (channel.label === REAL_CHANNELS.audio) {
      channel.onmessage = ({ data }) => this.runtime.pushAudio(data as ArrayBuffer);
    } else {
      channel.close();
    }
  }

  private async acceptControl(data: unknown): Promise<void> {
    try {
      const message = JSON.parse(String(data)) as ClientControlMessage;
      switch (message.type) {
        case 'start':
          if (!this.config.dryRun && message.capture.width <= 0) {
            throw new Error('Live mode requires real screen capture before startup');
          }
          await this.runtime.start();
          this.send({ type: 'status', state: 'runtime:running' });
          break;
        case 'stop':
          await this.runtime.stop();
          this.send({ type: 'status', state: 'runtime:stopped' });
          break;
        case 'instruction':
          this.runtime.instruction(message.text);
          break;
        case 'approval':
          this.runtime.approval(message.commandId, message.approved);
          break;
        case 'time-sync': {
          const hostReceive = Date.now();
          this.send({ type: 'time-sync', syncId: message.syncId, clientSend: message.clientSend, hostReceive, hostSend: Date.now() });
          break;
        }
        case 'get-state':
          this.runtime.publishMetrics();
          break;
      }
    } catch (error) {
      this.send({ type: 'host-error', message: errorMessage(error) });
    }
  }

  private send(message: HostControlMessage): void {
    const channel = this.control;
    if (channel?.readyState !== 'open') return;
    try {
      const text = JSON.stringify(message);
      if (text.length <= CONTROL_CHUNK_CHARS) {
        channel.send(text);
        return;
      }
      // Large metrics snapshots are split into ordered chunks so a long live
      // session never exceeds the SCTP max message size and stops the runtime.
      for (const chunk of splitControlMessage(text, ++this.controlChunkId)) channel.send(JSON.stringify(chunk));
    } catch (error) {
      // A control send failure must not abort frame/native processing; report it
      // at a bounded rate instead of throwing through the caller's error path.
      const now = Date.now();
      if (now - this.lastControlError > 2000) {
        this.lastControlError = now;
        console.error(`[agent] Control send failed: ${errorMessage(error)}`);
      }
    }
  }

  private signal(message: SignalMessage): void {
    if (this.socket.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(message));
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
