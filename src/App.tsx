import { useEffect, useRef, useState, type FormEvent } from 'react';
import { DemoController, DEFAULT_INSTRUCTION, SETTINGS_INSTRUCTION, type DemoSnapshot } from './engine/demo';
import { runBenchmark, type BenchmarkSummary } from './engine/benchmark';
import { percentile } from './engine/types';
import { BrandMark, Icon } from './components/Icons';
import { VirtualScreen } from './components/VirtualScreen';
import { ArchitectureView, BenchmarkView, EventTimeline, MetricCard, PipelineCard, Waveform } from './components/Views';
import { RealAgentPanel } from './components/RealAgentPanel';

type Tab = 'live' | 'real' | 'architecture' | 'benchmark';

/** Display-only FNV-1a fingerprint; the engine compares the full semantic key. */
function shortHash(value: string): string {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

const tabs: Array<{ id: Tab; label: string; index: string }> = [
  { id: 'live', label: 'Live lab', index: '01' },
  { id: 'real', label: 'Real agent', index: '02' },
  { id: 'architecture', label: 'Architecture', index: '03' },
  { id: 'benchmark', label: 'Benchmark', index: '04' },
];

export default function App() {
  const controllerRef = useRef<DemoController | null>(null);
  if (!controllerRef.current) controllerRef.current = new DemoController();
  const controller = controllerRef.current;
  const [snapshot, setSnapshot] = useState<DemoSnapshot>(() => controller.getSnapshot());
  const [activeTab, setActiveTab] = useState<Tab>('live');
  const [instruction, setInstruction] = useState('');
  const [toast, setToast] = useState<string | null>(null);
  const [benchmark, setBenchmark] = useState<BenchmarkSummary | null>(null);
  const [benchmarkLoading, setBenchmarkLoading] = useState(false);
  const [benchmarkError, setBenchmarkError] = useState<string | null>(null);
  const recognitionRef = useRef<{ stop: () => void } | null>(null);

  useEffect(() => {
    let mounted = true;
    const update = () => {
      if (mounted) setSnapshot(controller.getSnapshot());
    };
    const unsubscribe = controller.subscribe(update);
    const timer = window.setInterval(update, 90);
    controller.start();
    return () => {
      mounted = false;
      unsubscribe();
      window.clearInterval(timer);
      recognitionRef.current?.stop();
      void controller.stop();
    };
  }, [controller]);

  useEffect(() => {
    let mounted = true;
    fetch('/benchmark-results.json')
      .then((response) => {
        if (!response.ok) throw new Error('No saved benchmark');
        return response.json() as Promise<BenchmarkSummary>;
      })
      .then((result) => {
        if (mounted) setBenchmark(result);
      })
      .catch(() => undefined);
    return () => {
      mounted = false;
    };
  }, []);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 3200);
    return () => window.clearTimeout(timer);
  }, [toast]);

  const stats = snapshot.engine.stats;
  const latency = stats.lastLatencyMs;
  const latencyP50 = percentile(stats.latencySamples, 50);
  const staleWork = stats.inferencesCancelled + stats.commandsStale + stats.commandsDuplicate + stats.commandsInvalid;
  const coalescedPct = stats.framesSeen ? (stats.framesCoalesced / stats.framesSeen) * 100 : 0;
  const scene = snapshot.world.frame.scene;
  const intent = snapshot.engine.intent;
  const elapsedSeconds = Math.max(0.001, (snapshot.now - snapshot.startedAt) / 1000);
  const statusLabel = !snapshot.running
    ? 'ENGINE PAUSED'
    : scene.name === 'success'
      ? 'OPERATION COMPLETE'
      : snapshot.engine.activeInference
        ? 'INFERENCE STREAM OPEN'
        : 'LISTENING / READY';

  const submitText = async (text: string) => {
    const cleaned = text.trim();
    if (!cleaned) return;
    if (controller.getSnapshot().running) controller.sendInstruction(cleaned);
    else await controller.restart(cleaned);
    setInstruction('');
    setToast(`Intent epoch sent · “${cleaned}”`);
  };

  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    void submitText(instruction);
  };

  const onTarget = (id: string) => {
    const text = id === 'settings-button' || id === 'toggle-alerts' ? SETTINGS_INSTRUCTION : DEFAULT_INSTRUCTION;
    void submitText(text);
  };

  const toggleRunning = async () => {
    if (controller.getSnapshot().running) {
      await controller.stop();
      setToast('Engine paused · capture and inference loops stopped');
    } else {
      await controller.restart();
      setToast('Engine resumed · fresh intent epoch');
    }
  };

  const restart = async () => {
    await controller.restart();
    setActiveTab('live');
    setToast('Virtual desktop reset · scenario restarted');
  };

  const startMicrophone = () => {
    const speechWindow = window as unknown as Record<string, any>;
    const Recognition = speechWindow.SpeechRecognition ?? speechWindow.webkitSpeechRecognition;
    if (!Recognition) {
      setToast('Browser speech recognition is unavailable here · type an instruction instead');
      return;
    }
    try {
      const recognition = new Recognition();
      recognitionRef.current = recognition;
      recognition.lang = 'en-US';
      recognition.interimResults = true;
      recognition.continuous = false;
      recognition.onresult = (event: any) => {
        let text = '';
        for (let index = 0; index < event.results.length; index += 1) text += event.results[index][0].transcript;
        setInstruction(text);
        if (event.results[event.results.length - 1]?.isFinal) void submitText(text);
      };
      recognition.onerror = () => setToast('Microphone error · check browser permission and try again');
      recognition.onend = () => {
        recognitionRef.current = null;
      };
      recognition.start();
      setToast('Microphone open · browser STT will create intent epochs');
    } catch {
      setToast('Could not start microphone · type an instruction instead');
    }
  };

  const runBrowserBenchmark = async () => {
    setBenchmarkLoading(true);
    setBenchmarkError(null);
    if (controller.getSnapshot().running) await controller.stop();
    try {
      const result = await runBenchmark(3);
      setBenchmark(result);
    } catch (error) {
      setBenchmarkError(error instanceof Error ? error.message : String(error));
    } finally {
      setBenchmarkLoading(false);
    }
  };

  return (
    <div className="app-shell">
      <header className="topbar">
        <a className="brand" href="#" onClick={(event) => { event.preventDefault(); setActiveTab('live'); }}>
          <BrandMark />
          <span><strong>SKYDIVE</strong><small>COMPUTER-USE SYSTEMS LAB</small></span>
        </a>
        <div className="topbar-center"><span className="topbar-divider" /><span>OPERATION THEATER</span><span className="build-tag">PROTOTYPE / 0.1.0</span></div>
        <div className="topbar-right"><span className={`engine-status ${snapshot.running ? 'online' : ''}`}><i />{snapshot.running ? 'ENGINE ONLINE' : 'ENGINE PAUSED'}</span><button className="icon-button" onClick={() => void restart()} title="Restart scenario"><Icon name="refresh" size={16} /></button></div>
      </header>

      <main className="main-content">
        <section className="hero">
          <div className="hero-copy"><div className="eyebrow hero-eyebrow"><span>SCOGO AI / ENGINEERING CHALLENGE</span><i /></div><h1>Perception shouldn’t<br /><em>wait its turn.</em></h1><p>A computer-use agent that sees, listens, thinks and acts <strong>in parallel</strong>—with stale work fenced before it becomes a wrong click.</p><div className="hero-tags"><span><Icon name="bolt" size={13} /> sub-second orchestration</span><span><Icon name="shield" size={13} /> version-fenced actions</span><span><Icon name="eye" size={13} /> latest-frame backpressure</span></div></div>
          <div className="hero-target">
            <div className="target-orbit"><svg viewBox="0 0 120 120"><circle className="orbit-track" cx="60" cy="60" r="51" /><circle className="orbit-value" cx="60" cy="60" r="51" pathLength="100" strokeDasharray={`${latency ? Math.min(100, latency / 10) : 0} 100`} /></svg><div className="target-orbit-copy"><Icon name="bolt" size={20} /><strong>{latency === null ? '—' : Math.round(latency)}</strong><span>ms</span></div></div>
            <div><span className="eyebrow">LATENCY TARGET</span><strong>&lt; 1.00 second</strong><small>latest stimulus → spatial action</small></div>
          </div>
        </section>

        <nav className="tabbar" aria-label="Prototype sections">
          <div className="tabs">{tabs.map((tab) => <button key={tab.id} className={activeTab === tab.id ? 'active' : ''} onClick={() => setActiveTab(tab.id)}><span>{tab.index}</span>{tab.label}{activeTab === tab.id && <i />}</button>)}</div>
          <div className="tabbar-note"><span className="live-dot" /> {activeTab === 'real' ? 'LOCAL HOST · KEYS STAY SERVER-SIDE' : 'VIRTUAL DESKTOP · NO EXTERNAL API KEYS'}</div>
        </nav>

        {activeTab === 'live' && (
          <div className="live-view">
            <div className="live-grid">
              <section className="panel screen-panel">
                <div className="panel-heading screen-heading"><div><span className="eyebrow">01 / PERCEPTION</span><h2>Live screen <span className="heading-status"><i /> {statusLabel}</span></h2></div><div className="screen-actions"><span className="tiny-label">30 FPS · LATEST SLOT</span><button className="button compact warning-button" onClick={() => { controller.injectUiChange(); setToast('UI version advanced · old coordinates fenced'); }} disabled={!snapshot.running}><Icon name="warning" size={14} /> Race UI</button></div></div>
                <VirtualScreen frame={snapshot.world.frame} lastAction={snapshot.world.lastAction} now={snapshot.now} running={snapshot.running} onTarget={onTarget} />
                <div className="screen-footer"><span><Icon name="eye" size={14} /> frame <b>#{String(snapshot.world.frame.frameId).padStart(6, '0')}</b></span><span>UI <b>v{snapshot.world.frame.uiVersion}</b></span><span className="screen-footer-right">layout <b>{shortHash(snapshot.world.frame.semanticHash)}</b> · cursor motion ignored</span></div>
              </section>

              <div className="side-stack">
                <section className="panel intent-panel">
                  <div className="panel-heading"><div><span className="eyebrow">02 / INTENT</span><h2>Voice stream</h2></div><span className={`intent-state ${intent?.final ? 'final' : 'interim'}`}><i />{intent?.final ? 'FINAL' : intent ? 'INTERIM' : 'IDLE'}</span></div>
                  <div className="audio-row"><button className="mic-button" onClick={startMicrophone} title="Use browser speech recognition"><Icon name="mic" size={19} /></button><Waveform active={snapshot.running} /><span className="audio-rate">16 kHz<br /><b>STT</b></span></div>
                  <div className="transcript-box"><span className="quote-mark">“</span><p className={!intent ? 'placeholder' : ''}>{intent?.text || 'Say or type an instruction…'}{intent && !intent.final && <i className="type-caret" />}</p><span className="transcript-meta">{intent ? `epoch #${intent.revision} · ${intent.final ? 'committed' : 'editable'}` : 'waiting for audio'}</span></div>
                  <form className="instruction-form" onSubmit={onSubmit}><input value={instruction} onChange={(event) => setInstruction(event.target.value)} placeholder="Type an instruction, or interrupt mid-sentence…" aria-label="Agent instruction" /><button type="submit" className="send-button" disabled={!instruction.trim()} title="Send instruction"><Icon name="send" size={16} /></button></form>
                  <div className="preset-row"><span>TRY</span><button onClick={() => void submitText(DEFAULT_INSTRUCTION)}>Deploy flow</button><button onClick={() => void submitText(SETTINGS_INSTRUCTION)}>Change my mind</button></div>
                  <div className="intent-actions"><button className="button secondary" onClick={() => void restart()}><Icon name="refresh" size={14} /> Reset scenario</button><button className="button ghost" onClick={() => void toggleRunning()}>{snapshot.running ? <Icon name="pause" size={14} /> : <Icon name="play" size={14} />}{snapshot.running ? 'Pause' : 'Resume'}</button></div>
                  <p className="intent-hint"><Icon name="spark" size={12} /> Send “Change my mind” while inference is open: the interim edit cancels the old epoch.</p>
                </section>
                <PipelineCard snapshot={snapshot} />
              </div>
            </div>

            <div className="metrics-grid">
              <MetricCard label="STIMULUS → ACTION" value={latency === null ? '—' : Math.round(latency).toString()} suffix={latency === null ? '' : 'ms'} detail={latencyP50 === null ? 'waiting for first action' : `p50 ${Math.round(latencyP50)} ms · target < 1,000 ms`} tone={latency !== null && latency < 1000 ? 'good' : 'default'} progress={latency ? latency / 10 : 0} icon="bolt" />
              <MetricCard label="FRAME BACKPRESSURE" value={Math.round(coalescedPct).toString()} suffix="%" detail={`${stats.framesCoalesced} / ${stats.framesSeen} frames coalesced · ${elapsedSeconds.toFixed(1)}s elapsed`} tone="good" icon="eye" />
              <MetricCard label="STALE WORK DROPPED" value={staleWork.toString()} detail={`${stats.inferencesCancelled} streams cancelled · ${stats.commandsStale} commands fenced`} tone={staleWork ? 'warning' : 'default'} icon="shield" />
              <MetricCard label="INFERENCE CALLS" value={stats.inferencesStarted.toString()} detail={`${stats.inferenceErrors} errors · event-driven · max 2 FPS`} tone="violet" icon="brain" />
            </div>
            <EventTimeline events={snapshot.events} startedAt={snapshot.startedAt} now={snapshot.now} />
          </div>
        )}

        {activeTab === 'real' && <RealAgentPanel />}
        {activeTab === 'architecture' && <ArchitectureView />}
        {activeTab === 'benchmark' && <BenchmarkView summary={benchmark} loading={benchmarkLoading} error={benchmarkError} onRun={() => void runBrowserBenchmark()} />}
      </main>

      <footer className="footer"><div><BrandMark size={22} /><span>SKYDIVE / OPERATION THEATER</span></div><p>Concurrent perception, inference & execution · virtual executor enabled · real OS actions require a trusted local adapter</p><span className="footer-mono">OBSERVE · LISTEN · INFER · EXECUTE</span></footer>
      {toast && <div className="toast" role="status"><Icon name="check" size={15} /><span>{toast}</span><button onClick={() => setToast(null)}><Icon name="close" size={14} /></button></div>}
    </div>
  );
}
