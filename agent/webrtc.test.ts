import test from 'node:test';
import assert from 'node:assert/strict';
import { RTCPeerConnection, type RTCDataChannel } from '@webrtc-node/webrtc';
import { decodeFramePacket, encodeFramePacket, REAL_CHANNELS } from '../src/shared/realProtocol';

async function waitFor(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('WebRTC test timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test('Node WebRTC interoperates with browser-style offer/answer and all three data channels', async () => {
  // This sandbox exposes only a link-local interface and gathers no host candidates,
  // so its default uses STUN. On a normal same-machine PC set AGENT_TEST_STUN=off
  // to verify host candidates without an external UDP dependency.
  const stun = process.env.AGENT_TEST_STUN ?? 'stun:stun.l.google.com:19302';
  const configuration = {
    iceServers: stun.toLowerCase() === 'off' ? [] : [{ urls: stun }],
  };
  const alice = new RTCPeerConnection(configuration);
  const bob = new RTCPeerConnection(configuration);
  const bobChannels = new Map<string, RTCDataChannel>();
  const received: Array<{ label: string; data: unknown }> = [];
  try {
    alice.onicecandidate = ({ candidate }) => { if (candidate) void bob.addIceCandidate(candidate); };
    bob.onicecandidate = ({ candidate }) => { if (candidate) void alice.addIceCandidate(candidate); };
    bob.ondatachannel = ({ channel }) => {
      channel.binaryType = 'arraybuffer';
      bobChannels.set(channel.label, channel);
      channel.onmessage = ({ data }) => received.push({ label: channel.label, data });
    };
    const frame = alice.createDataChannel(REAL_CHANNELS.frame, { ordered: false, maxRetransmits: 0 });
    const audio = alice.createDataChannel(REAL_CHANNELS.audio, { ordered: true });
    const control = alice.createDataChannel(REAL_CHANNELS.control, { ordered: true });

    await alice.setLocalDescription(await alice.createOffer());
    await bob.setRemoteDescription(alice.localDescription!);
    await bob.setLocalDescription(await bob.createAnswer());
    await alice.setRemoteDescription(bob.localDescription!);
    await waitFor(() => [frame, audio, control].every((channel) => channel.readyState === 'open') && bobChannels.size === 3);

    const packet = encodeFramePacket({
      frameId: 7,
      capturedAt: Date.now(),
      width: 2,
      height: 1,
      quality: 0.7,
      jpeg: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
    });
    frame.send(packet);
    audio.send(new Int16Array([1, -1, 200]).buffer);
    control.send(JSON.stringify({ type: 'instruction', text: 'dry run' }));
    await waitFor(() => received.length === 3);

    const frameMessage = received.find((item) => item.label === REAL_CHANNELS.frame);
    assert.ok(frameMessage);
    assert.equal(decodeFramePacket(frameMessage.data as ArrayBuffer).frameId, 7);
    const audioMessage = received.find((item) => item.label === REAL_CHANNELS.audio);
    assert.ok(audioMessage);
    assert.deepEqual([...new Int16Array(audioMessage.data as ArrayBuffer)], [1, -1, 200]);
    const controlMessage = received.find((item) => item.label === REAL_CHANNELS.control);
    assert.equal(JSON.parse(String(controlMessage?.data)).text, 'dry run');
  } finally {
    alice.close();
    bob.close();
  }
});
