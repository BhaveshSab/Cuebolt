import { useEffect, useRef, useState, type FormEvent } from 'react';
import { RealAgentClient, type RealSnapshot } from '../real/RealAgentClient';
import { diagnosticJsonReplacer, serializeDiagnosticsJsonl } from '../real/diagnosticsExport';
import { percentile } from '../engine/types';
import { Icon } from './Icons';

interface ActionTimingView {
  type: string;
  ok: boolean;
  route?: string;
  provider?: 'dry-run' | 'gemini' | 'deepseek';
  finalIntentToActionMs?: number;
}

interface EngineStatsView {
  inferencesStarted?: number;
  inferencesCancelled?: number;
  commandsExecuted?: number;
  commandsStale?: number;
  commandsDuplicate?: number;
  latencySamples?: number[];
}

interface HostHealth {
  ok: boolean;
  dryRun: boolean;
  running: boolean;
  native: string;
  model: string;
  provider?: 'dry-run' | 'gemini' | 'deepseek';
  stt: string;
  requireApproval: boolean;
  missingLiveConfig: string[];
}

export function RealAgentPanel() {
  const clientRef = useRef<RealAgentClient | null>(null);
  if (!clientRef.current) clientRef.current = new RealAgentClient();
  const client = clientRef.current;
  const [snapshot, setSnapshot] = useState<RealSnapshot>(() => client.getSnapshot());
  const [pairingCode, setPairingCode] = useState('');
  const [instruction, setInstruction] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [host, setHost] = useState<HostHealth | null>(null);
  const [hostOffline, setHostOffline] = useState(false);
  const previewRef = useRef<HTMLVideoElement>(null);

  const refreshHost = async () => {
    try {
      const response = await fetch('/agent/health');
      if (!response.ok) throw new Error('offline');
      setHost(await response.json() as HostHealth);
      setHostOffline(false);
    } catch {
      setHost(null);
      setHostOffline(true);
    }
  };

  useEffect(() => {
    const unsubscribe = client.subscribe(() => setSnapshot(client.getSnapshot()));
    const timer = window.setInterval(() => setSnapshot(client.getSnapshot()), 500);
    void refreshHost();
    return () => {
      unsubscribe();
      window.clearInterval(timer);
      void client.close();
    };
  }, [client]);

  useEffect(() => {
    const video = previewRef.current;
    const stream = client.getPreviewStream();
    if (video && stream && video.srcObject !== stream) {
      video.srcObject = stream;
      void video.play().catch(() => undefined);
    }
  }, [snapshot.screenActive, client]);

  const connect = async (withCapture: boolean) => {
    setBusy(true);
    setError(null);
    try {
      await client.connect(pairingCode, withCapture);
      await refreshHost();
      const video = previewRef.current;
      const stream = client.getPreviewStream();
      if (video && stream) {
        video.srcObject = stream;
        await video.play().catch(() => undefined);
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
      setSnapshot(client.getSnapshot());
    }
  };

  const disconnect = async () => {
    setBusy(true);
    await client.close();
    setBusy(false);
    await refreshHost();
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    try {
      client.sendInstruction(instruction);
      setInstruction('');
      setError(null);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  };

  const exportDiagnostics = () => {
    const raw = client.getSnapshot();
    const metrics = raw.metrics ? { ...raw.metrics } : null;
    if (metrics?.engine) {
      const engine = { ...metrics.engine };
      if (engine.frame) {
        const frame = { ...engine.frame };
        if (frame.media) frame.media = { ...frame.media, data: '[omitted: JPEG bytes are not exported]' };
        engine.frame = frame;
      }
      metrics.engine = engine;
    }
    const safeHost = host ? Object.fromEntries(Object.entries(host).filter(([key]) => key !== 'iceServers')) : null;
    const payload = {
      kind: 'cuebolt-diagnostics-v1',
      exportedAt: new Date().toISOString(),
      mode: dryRun ? 'dry-run' : 'live',
      host: safeHost,
      browser: {
        userAgent: navigator.userAgent,
        hardwareConcurrency: navigator.hardwareConcurrency,
        devicePixelRatio: window.devicePixelRatio,
        screen: { width: window.screen.width, height: window.screen.height },
      },
      snapshot: { ...raw, metrics },
      retention: 'Last 500 browser events; last 256 frame-transport, frame-encode, action, provider-request, and route records; last 4096 command-timing identities; last 128 engine latency samples. Cumulative counters may cover earlier activity.',
      latencyDefinitions: {
        finalIntentToActionMs: 'Host receipt of final intent to executor acknowledgement; filter ok=true and type=click for successful native clicks',
        latestStimulusToActionMs: 'Newer of frame/intent timestamp to executor acknowledgement',
        frameTransportMs: 'Corrected browser capture timestamp to host packet receipt; includes browser draw/async JPEG encode/readback/packet build plus send/host scheduling, not pure network or end-to-end latency',
        frameEncodeMs: 'Browser drawImage through async JPEG blob readback and frame-packet construction; excludes WebRTC send and host receipt',
      },
      warning: 'Diagnostics can contain transcripts and UI text. JPEG bytes, ICE/TURN credentials, and pairing/API keys are omitted. Store the file securely. This export alone does not prove sequential-baseline or acceptance compliance.',
    };
    const url = URL.createObjectURL(new Blob([JSON.stringify(payload, diagnosticJsonReplacer, 2)], { type: 'application/json' }));
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `cuebolt-diagnostics-${payload.exportedAt.replace(/[:.]/g, '-')}.json`;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const exportJsonl = () => {
    const raw = client.getSnapshot();
    const exportedAt = new Date().toISOString();
    const safeHost = host ? Object.fromEntries(Object.entries(host).filter(([key]) => key !== 'iceServers')) : null;
    const text = serializeDiagnosticsJsonl({
      header: {
        exportedAt,
        mode: dryRun ? 'dry-run' : 'live',
        host: safeHost,
        browser: {
          userAgent: navigator.userAgent,
          hardwareConcurrency: navigator.hardwareConcurrency,
          devicePixelRatio: window.devicePixelRatio,
          screen: { width: window.screen.width, height: window.screen.height },
        },
        retention: '500 browser events plus retained runtime diagnostics; not an unlimited host log',
        warning: 'May contain transcripts and UI text. JPEG/audio bytes, ICE/TURN credentials, and pairing/API keys are omitted. Store the file securely.',
      },
      snapshot: raw as unknown as Record<string, any>,
      latencyDefinitions: {
        finalIntentToActionMs: 'Host receipt of final intent to executor acknowledgement; acknowledgement is not task success',
        latestStimulusToActionMs: 'Newer of frame/intent timestamp to executor acknowledgement',
        deltaBeforeStreamEndMs: 'Successful provider stream completion minus validated queue handoff; negative means handoff followed EOF',
        frameTransportMs: 'Corrected browser capture timestamp to host packet receipt; not pure network or end-to-end latency',
        frameEncodeMs: 'Browser drawImage through async JPEG blob readback and frame-packet construction',
      },
    });
    const url = URL.createObjectURL(new Blob([text], { type: 'application/x-ndjson' }));
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `cuebolt-diagnostics-${exportedAt.replace(/[:.]/g, '-')}.jsonl`;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    // Keep the object URL alive long enough for the browser download to flush.
    window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
  };

  const connected = snapshot.status === 'connected' || snapshot.status === 'capturing';
  const dryRun = host?.dryRun ?? snapshot.dryRun;
  const engineStats = snapshot.metrics?.engine?.stats as EngineStatsView | undefined;
  const actionTimings = (snapshot.metrics?.actionTimings ?? []) as ActionTimingView[];
  const successfulClicks = actionTimings.filter((timing) => timing.ok && timing.type === 'click');
  const selectedProvider = host?.provider ?? snapshot.provider;
  // Missing provider metadata is legacy Gemini evidence; new runtime rows are explicit.
  const actionProvider = (timing: ActionTimingView) => timing.provider ?? 'gemini';
  const providerLabel = (provider: string) => provider === 'deepseek' ? 'DeepSeek' : provider === 'gemini' ? 'Gemini' : provider === 'dry-run' ? 'Loopback' : 'Selected provider';
  const visibleProviders = (['gemini', 'deepseek'] as const).filter((provider) =>
    provider === selectedProvider || successfulClicks.some((timing) => actionProvider(timing) === provider));
  const clickP95ByRoute = [
    { label: 'Fast path', values: successfulClicks.filter((timing) => timing.route === 'fast-path') },
    ...visibleProviders.flatMap((provider) => [
      { label: `${providerLabel(provider)} text`, values: successfulClicks.filter((timing) => actionProvider(timing) === provider && (timing.route === 'text' || timing.route === 'uia-text')) },
      { label: `${providerLabel(provider)} vision`, values: successfulClicks.filter((timing) => actionProvider(timing) === provider && timing.route === 'vision') },
    ]),
  ].map((route) => ({
    ...route,
    p95: percentile(route.values
      .map((timing) => timing.finalIntentToActionMs)
      .filter((value): value is number => value !== undefined && Number.isFinite(value) && value >= 0), 95),
  }));
  const unclassifiedClicks = successfulClicks.filter((timing) => {
    if (timing.route === 'fast-path') return false;
    if (!['text', 'uia-text', 'vision'].includes(timing.route ?? '')) return true;
    return !['gemini', 'deepseek'].includes(actionProvider(timing));
  }).length;
  const frameTransportP95 = percentile((snapshot.metrics?.frameTransportMs ?? []) as number[], 95);
  const frameEncodeP95 = percentile(snapshot.capture.frameEncodeMs, 95);
  const targetTitle = snapshot.metrics?.engine?.frame?.scene?.title as string | undefined;
  const formatMs = (value: number | null) => value === null ? '—' : `${value.toFixed(1)} ms`;

  return (
    <div className="real-view">
      <div className="section-intro real-intro"><div><span className="eyebrow">REAL ADAPTER / WINDOWS + WEBRTC</span><h1>From simulation<br /><em>to signal.</em></h1></div><p>Browser capture, a trusted local host, {providerLabel(selectedProvider)} planning, Deepgram speech, and a fenced Windows executor. Provider keys never enter the browser.</p></div>

      <div className={`real-mode-banner ${dryRun || snapshot.native !== 'ready' ? 'dry' : 'live'} ${snapshot.status === 'error' ? 'error' : ''}`}>
        <Icon name={dryRun ? 'shield' : 'bolt'} size={22} />
        <div><strong>{dryRun ? 'DRY RUN — TRANSPORT ONLY' : snapshot.native === 'ready' ? 'LIVE MODE — NATIVE INPUT READY' : 'LIVE MODE — SPATIAL INPUT DISABLED'}</strong><span>{dryRun ? 'Loopback model and executor. Microphone packets are counted but not transcribed. No OS input can occur.' : 'Dedicated test desktop only: screen, mic, and UI text may leave this machine. No redaction is implemented; foreground-window and approval constraints apply.'}</span></div>
        <span className={`real-status-pill ${snapshot.status}`}><i />{snapshot.status}</span>
      </div>

      {(error || hostOffline) && <div className="error-banner"><Icon name="warning" size={16} />{error ?? 'Agent host offline. Start it with npm run agent:host, then reload this panel.'}</div>}

      <div className="real-grid">
        <section className="panel real-setup-panel">
          <div className="panel-heading"><div><span className="eyebrow">01 / TRUSTED CONNECTION</span><h2>Connect the local host</h2></div><span className={`host-dot ${hostOffline ? 'offline' : 'online'}`}>{hostOffline ? 'OFFLINE' : 'HOST REACHABLE'}</span></div>
          <div className="real-step"><span>1</span><div><strong>Pair with the host</strong><p>Use the pairing code from the host’s <code>.env</code>. It is kept in memory only.</p></div></div>
          <label className="real-field"><span>PAIRING CODE</span><input type="password" value={pairingCode} onChange={(event) => setPairingCode(event.target.value)} placeholder="Not required in open dry-run mode" autoComplete="off" disabled={connected || busy} /></label>
          <div className="real-step"><span>2</span><div><strong>Connect transport or share devices</strong><p>Connect-only tests signaling and typed dry-run commands. Sharing requests the entire primary screen and microphone.</p></div></div>
          <div className="real-connect-actions">
            {!connected ? <><button className="button secondary" onClick={() => void connect(false)} disabled={busy || hostOffline}><Icon name="bolt" size={15} />Connect dry-run</button><button className="button primary" onClick={() => void connect(true)} disabled={busy || hostOffline}><Icon name="eye" size={15} />Share screen + mic</button></> : <button className="button warning-button" onClick={() => void disconnect()} disabled={busy}><Icon name="close" size={15} />Disconnect & stop capture</button>}
          </div>
          {busy && <div className="real-busy"><span className="loader" />{snapshot.detail}</div>}
          <div className="real-endpoint"><span>SIGNALING</span><code>/agent/ws</code><span>FRAMES</span><code>JPEG / unordered</code><span>AUDIO</span><code>PCM16 · 16 kHz</code><span>PROVIDER</span><code>{selectedProvider}</code><span>MODEL</span><code>{host?.model ?? snapshot.model}</code></div>
          {host && !host.dryRun && host.missingLiveConfig.length > 0 && <div className="real-missing"><strong>Live configuration incomplete</strong><ul>{host.missingLiveConfig.map((item) => <li key={item}>{item}</li>)}</ul></div>}
          <div className="real-security-note"><Icon name="shield" size={17} /><p><strong>Safe by default.</strong> Live mode refuses weak pairing, missing provider/helper configuration, an empty allowlist, and missing real capture. Approval is enabled by default; spatial input also waits for a stable target snapshot.</p></div>
        </section>

        <section className="panel real-preview-panel">
          <div className="panel-heading"><div><span className="eyebrow">02 / CAPTURE HEALTH</span><h2>Screen & microphone</h2></div><div className="real-capture-chips"><span className={snapshot.screenActive ? 'active' : ''}>SCREEN</span><span className={snapshot.micActive ? 'active' : ''}>MIC</span></div></div>
          <div className="real-video-wrap">
            <video ref={previewRef} autoPlay muted playsInline className={snapshot.screenActive ? 'visible' : ''} />
            {!snapshot.screenActive && <div className="real-video-placeholder"><Icon name="eye" size={30} /><strong>No screen shared</strong><span>Your preview appears here after permission is granted.</span></div>}
            <span className="real-preview-badge">{snapshot.capture.framesEncoded} encoded frames</span>
          </div>
          <div className="real-capture-metrics">
            <div><span>CAPTURED</span><strong>{snapshot.capture.framesCaptured}</strong></div>
            <div><span>ENCODED</span><strong>{snapshot.capture.framesEncoded}</strong></div>
            <div title={JSON.stringify(snapshot.capture.framesDroppedByReason)}><span>DROPPED</span><strong className={snapshot.capture.framesDropped ? 'warning-text' : ''}>{snapshot.capture.framesDropped}</strong></div>
            <div><span>AUDIO PKTS</span><strong>{snapshot.capture.audioPackets}</strong></div>
            <div title={JSON.stringify(snapshot.capture.audioDroppedByReason)}><span>AUDIO DROPPED</span><strong className={snapshot.capture.audioDropped ? 'warning-text' : ''}>{snapshot.capture.audioDropped}</strong></div>
          </div>
          <div className="real-clock-row">
            <span>Clock offset <b>{snapshot.clockOffsetMs.toFixed(1)} ms</b></span>
            <span>Signal RTT <b>{snapshot.roundTripMs.toFixed(1)} ms</b></span>
            <span>Host frames <b>{snapshot.metrics?.framesReceived ?? 0}</b></span>
            <span title={JSON.stringify(snapshot.metrics?.audioPacketsDroppedByReason ?? {})}>Host audio rx/drop <b>{snapshot.metrics?.audioPacketsReceived ?? 0} / {snapshot.metrics?.audioPacketsDropped ?? 0}</b></span>
            <span title="Capture timestamp to host receipt; includes browser encode/readback and scheduling">Frame transport p95 <b>{formatMs(frameTransportP95)}</b></span>
            <span title="Draw through JPEG readback and packet construction; excludes WebRTC send">Frame encode p95 <b>{formatMs(frameEncodeP95)}</b></span>
            <span>Native <b>{snapshot.native}</b></span>
            <span className="real-target-row">Target <b title={targetTitle}>{targetTitle ?? 'waiting for target snapshot'}</b></span>
          </div>
          <p className="real-detail">{snapshot.detail}</p>
        </section>
      </div>

      <div className="real-bottom-grid">
        <section className="panel real-transcript-panel">
          <div className="panel-heading"><div><span className="eyebrow">03 / INTENT & APPROVAL</span><h2>Speech or typed fallback</h2></div><span className={`intent-state ${snapshot.transcriptFinal ? 'final' : 'interim'}`}>{snapshot.transcriptFinal ? 'FINAL' : 'INTERIM'}</span></div>
          <div className="transcript-box real-transcript"><span className="quote-mark">“</span><p className={!snapshot.transcript ? 'placeholder' : ''}>{snapshot.transcript || 'Connect the host, then speak or type an instruction…'}</p><span className="transcript-meta">{snapshot.stt} · interim text never becomes executable intent</span></div>
          <form className="instruction-form" onSubmit={submit}><input value={instruction} onChange={(event) => setInstruction(event.target.value)} placeholder="Type a test instruction…" disabled={!connected} /><button className="send-button" disabled={!connected || !instruction.trim()}><Icon name="send" size={16} /></button></form>
          <div className="real-approvals">
            {snapshot.approvals.length === 0 && <div className="real-no-approvals"><Icon name="check" size={14} />No action is waiting for approval.</div>}
            {snapshot.approvals.map((approval) => <div className="real-approval" key={approval.commandId}><div><strong>{approval.label}</strong><code>{approval.target}</code></div><button className="button ghost" onClick={() => client.respondApproval(approval.commandId, false)}>Reject</button><button className="button primary" onClick={() => client.respondApproval(approval.commandId, true)}>Approve once</button></div>)}
          </div>
          <div className="real-engine-metrics"><span>Inference <b>{engineStats?.inferencesStarted ?? 0}</b></span><span>Cancelled <b>{engineStats?.inferencesCancelled ?? 0}</b></span><span>Executed <b>{engineStats?.commandsExecuted ?? 0}</b></span><span>Stale <b>{engineStats?.commandsStale ?? 0}</b></span><span>Duplicate <b>{engineStats?.commandsDuplicate ?? 0}</b></span><span>Tokens <b>{snapshot.metrics?.usage?.totalTokens ?? '—'}</b></span>{clickP95ByRoute.map((route) => <span key={route.label}>{route.label} intent→click p95 <b>{formatMs(route.p95)} · n={route.values.length}</b></span>)}{unclassifiedClicks > 0 && <span>Unclassified clicks <b>{unclassifiedClicks}</b></span>}</div>
        </section>

        <section className="panel real-events-panel">
          <div className="panel-heading"><div><span className="eyebrow">04 / HOST TELEMETRY</span><h2>Real event tail</h2></div><div className="real-event-actions"><span className="tiny-label"><i className="live-dot" />{snapshot.events.length} events</span><button className="button ghost real-export-button" onClick={exportDiagnostics}><Icon name="send" size={12} />Export JSON</button><button className="button ghost real-export-button" onClick={exportJsonl}><Icon name="send" size={12} />Export JSONL</button></div></div>
          <div className="real-event-list">
            {snapshot.events.length === 0 && <div className="empty-timeline">Signaling, capture, model, and action events will appear here.</div>}
            {snapshot.events.slice(-12).reverse().map((event) => <div className="real-event" key={event.id}><span>{new Date(event.at).toLocaleTimeString([], { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' })}</span><code className={event.tone}>{event.kind}</code><p>{event.message}</p></div>)}
          </div>
          <p className="real-export-note">JSON and JSONL retain the last 500 events plus bounded metrics. Binary media and credentials are omitted; transcripts/UI text remain. JSONL includes capture/audio counters, usage, routes, engine state, and timing ledgers.</p>
        </section>
      </div>

      <div className="real-validation-note"><Icon name="warning" size={18} /><div><strong>Validation boundary</strong><p>Diagnostics are evidence, not automatic acceptance. Explicit native acknowledgement is not task success; verify the target title and visible outcome. Export before bounded records rotate. For same-model sequential/concurrent evidence, run the opt-in Windows CLI in README.md and retain raw JSON/JSONL plus independent outcome labels; this panel does not claim a paired result.</p></div></div>
    </div>
  );
}
