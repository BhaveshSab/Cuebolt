import type { CSSProperties, ReactNode } from 'react';
import type { DemoSnapshot } from '../engine/demo';
import type { BenchmarkSummary } from '../engine/benchmark';
import type { EngineEvent } from '../engine/types';
import { Icon, type IconName } from './Icons';

export function Waveform({ active = true }: { active?: boolean }) {
  return (
    <div className={`waveform ${active ? 'active' : ''}`} aria-label="Audio intent stream">
      {Array.from({ length: 28 }, (_, index) => (
        <i key={index} style={{ '--bar': `${(index * 17) % 23}px`, '--delay': `${(index % 7) * -0.11}s` } as CSSProperties} />
      ))}
    </div>
  );
}

const stageMeta: Array<{ key: string; label: string; icon: IconName; color: string }> = [
  { key: 'observe', label: 'Observe', icon: 'eye', color: 'lime' },
  { key: 'listen', label: 'Listen', icon: 'ear', color: 'cyan' },
  { key: 'infer', label: 'Infer', icon: 'brain', color: 'violet' },
  { key: 'execute', label: 'Execute', icon: 'cursor', color: 'orange' },
];

export function PipelineCard({ snapshot }: { snapshot: DemoSnapshot }) {
  const { engine, running } = snapshot;
  const { stats } = engine;
  const recentAction = [...snapshot.events].reverse().find((event) => event.type === 'action');
  const actionFresh = recentAction && snapshot.now - recentAction.at < 1300;
  const values: Record<string, { status: string; detail: string; state: string }> = {
    observe: {
      status: running ? 'streaming' : 'paused',
      detail: `${stats.framesSeen} seen · ${stats.framesCoalesced} coalesced`,
      state: running ? 'live' : 'muted',
    },
    listen: {
      status: engine.intent?.final ? 'intent locked' : running ? 'listening' : 'paused',
      detail: engine.intent ? `epoch #${engine.intent.revision} · ${engine.intent.final ? 'final' : 'interim'}` : 'waiting for audio',
      state: engine.intent && !engine.intent.final ? 'warning' : running ? 'live' : 'muted',
    },
    infer: {
      status: engine.activeInference ? 'stream open' : stats.inferencesStarted ? 'event driven' : 'waiting',
      detail: engine.activeInference
        ? `UI v${engine.activeInference.uiVersion} · intent #${engine.activeInference.intentRevision}`
        : `${stats.inferencesStarted} calls · max 2 fps`,
      state: engine.activeInference ? 'violet' : 'muted',
    },
    execute: {
      status: actionFresh ? 'action ack' : stats.commandsExecuted ? 'ready' : 'waiting',
      detail: `${stats.commandsExecuted} executed · ${stats.commandsStale} stale`,
      state: actionFresh ? 'success' : 'muted',
    },
  };

  return (
    <section className="panel pipeline-panel">
      <div className="panel-heading"><div><span className="eyebrow">CONCURRENCY PLANE</span><h2>Four loops. One latest state.</h2></div><span className="tiny-label">async / gather</span></div>
      <div className="pipeline-list">
        {stageMeta.map((stage, index) => {
          const value = values[stage.key];
          return (
            <div className="pipeline-row" key={stage.key}>
              <div className={`stage-icon ${stage.color} ${value.state}`}><Icon name={stage.icon} size={17} /></div>
              <div className="stage-copy"><div><strong>{stage.label}</strong><span className={`stage-status ${value.state}`}>{value.status}</span></div><small>{value.detail}</small></div>
              {index < stageMeta.length - 1 && <span className="stage-connector" />}
            </div>
          );
        })}
      </div>
      <div className="pipeline-foot"><span className="pulse-dot" /> No sequential await between perception and action</div>
    </section>
  );
}

export function MetricCard({ label, value, suffix, detail, tone = 'default', progress, icon }: {
  label: string;
  value: string;
  suffix?: string;
  detail: string;
  tone?: 'default' | 'good' | 'warning' | 'violet';
  progress?: number;
  icon?: IconName;
}) {
  return (
    <div className={`metric-card ${tone}`}>
      <div className="metric-top"><span>{label}</span>{icon && <Icon name={icon} size={15} />}</div>
      <div className="metric-value">{value}{suffix && <small>{suffix}</small>}</div>
      {progress !== undefined && <div className="metric-progress"><i style={{ width: `${Math.max(0, Math.min(100, progress))}%` }} /></div>}
      <div className="metric-detail">{detail}</div>
    </div>
  );
}

export function EventTimeline({ events, startedAt, now }: { events: EngineEvent[]; startedAt: number; now: number }) {
  const visible = events.slice(-11).reverse();
  return (
    <section className="panel timeline-panel">
      <div className="panel-heading"><div><span className="eyebrow">EVENT SOURCING</span><h2>Operation timeline</h2></div><span className="tiny-label"><i className="live-dot" /> live tail</span></div>
      <div className="timeline-head"><span>TIME</span><span>LOOP</span><span>EVENT</span><span>STATE</span></div>
      <div className="timeline-body">
        {visible.length === 0 && <div className="empty-timeline">Waiting for the first frame and voice intent…</div>}
        {visible.map((event) => {
          const relative = Math.max(0, event.at - startedAt);
          const minutes = Math.floor(relative / 60000);
          const seconds = Math.floor((relative % 60000) / 1000);
          const millis = Math.floor(relative % 1000);
          const fresh = now - event.at < 500;
          return (
            <div className={`timeline-row ${fresh ? 'fresh' : ''}`} key={event.id}>
              <span className="event-time">{String(minutes).padStart(2, '0')}:{String(seconds).padStart(2, '0')}.{String(millis).padStart(3, '0')}</span>
              <span className={`event-loop ${event.type}`}>{event.type}</span>
              <span className="event-message">{event.message}</span>
              <span className={`event-tone ${event.tone}`}>{event.tone === 'success' ? <Icon name="check" size={12} /> : event.tone === 'warning' ? <Icon name="warning" size={12} /> : <i />}{event.tone}</span>
            </div>
          );
        })}
      </div>
    </section>
  );
}

export function ArchitectureView() {
  return (
    <div className="architecture-view">
      <div className="section-intro"><div><span className="eyebrow">SYSTEM DESIGN / 01</span><h1>Make the loops independent.<br /><em>Make the actions conditional.</em></h1></div><p>Concurrency removes waiting. Version fences remove the danger that comes with it.</p></div>
      <section className="panel architecture-map">
        <div className="map-top"><span>INPUT ADAPTERS</span><span>LATEST-STATE BUS</span><span>ACTION BOUNDARY</span></div>
        <div className="architecture-lanes">
          <div className="architecture-lane lime"><div className="lane-icon"><Icon name="eye" /></div><div><strong>observe()</strong><code>30 FPS → latestFrame.replace()</code></div><span className="lane-tag">drop backlog</span></div>
          <div className="architecture-lane cyan"><div className="lane-icon"><Icon name="ear" /></div><div><strong>listen()</strong><code>streaming STT → intent.revision++</code></div><span className="lane-tag">cancel on edit</span></div>
          <div className="architecture-lane violet"><div className="lane-icon"><Icon name="brain" /></div><div><strong>infer()</strong><code>one stream · abort stale snapshot</code></div><span className="lane-tag">max 2 FPS</span></div>
          <div className="architecture-lane orange"><div className="lane-icon"><Icon name="cursor" /></div><div><strong>execute()</strong><code>valid(cmd) && !stale(cmd)</code></div><span className="lane-tag">fenced</span></div>
        </div>
        <div className="map-bus"><span />semantic change signal · latest frame + intent epoch<span /></div>
      </section>
      <div className="architecture-grid">
        <article className="panel principle-card"><span className="principle-number">01</span><Icon name="bolt" size={23} /><h3>Backpressure is a policy</h3><p>A 30 FPS producer and a 2 FPS model cannot share a FIFO. Frames replace the slot; semantic changes alone wake inference. The rate timer always samples the newest state.</p><code>latest, not latest + 29 stale frames</code></article>
        <article className="panel principle-card"><span className="principle-number">02</span><Icon name="shield" size={23} /><h3>Coordinates are capabilities</h3><p>Every command carries <b>uiVersion</b> and <b>intentRevision</b>. Execution checks both before acting; the OS adapter checks again after its own await.</p><code>stale click → drop, never “best effort”</code></article>
        <article className="panel principle-card"><span className="principle-number">03</span><Icon name="ear" size={23} /><h3>An edit is a new epoch</h3><p>Interim transcript changes abort the old stream immediately. A final instruction starts a new stream against the latest frame, so mid-sentence corrections win.</p><code>old intent ≠ permission to act</code></article>
        <article className="panel principle-card"><span className="principle-number">04</span><Icon name="brain" size={23} /><h3>Idle should mean idle</h3><p>Model completion does not retrigger inference. Only a semantic UI change, a new intent epoch, or an explicit retry can open another stream.</p><code>event-driven · bounded · cacheable</code></article>
      </div>
      <section className="panel code-panel"><div className="panel-heading"><div><span className="eyebrow">THE IMPORTANT PART</span><h2>Fence at the action boundary</h2></div><span className="tiny-label">src/engine/SkyDiveEngine.ts</span></div><pre><code>{`const staleReason = commandStaleReason(command, frame, intent);\nif (staleReason) {\n  stats.commandsStale += 1;\n  emit('drop', staleReason);\n  continue;\n}\nif (!executor.validate(command, frame)) continue;\nawait executor.execute(command, frame); // adapter re-fences after awaits`}</code></pre></section>
      <section className="panel adapter-note"><Icon name="shield" size={22} /><div><h3>Real hardware is an adapter, not a browser permission.</h3><p>This prototype deliberately executes against a virtual desktop. For a real deployment, put screen/audio transport and OS input behind the same <code>ModelAdapter</code> / <code>Executor</code> contracts, run the executor in a trusted local host, and require explicit user approval for sensitive actions. See <b>docs/ADAPTERS.md</b>.</p></div></section>
    </div>
  );
}

const ms = (value: number | null) => value === null ? '—' : `${Math.round(value).toLocaleString()} ms`;

export function BenchmarkView({ summary, loading, error, onRun }: {
  summary: BenchmarkSummary | null;
  loading: boolean;
  error: string | null;
  onRun: () => void;
}) {
  const concurrent = summary?.concurrent.firstActionP50 ?? null;
  const sequential = summary?.sequential.firstActionP50 ?? null;
  const max = Math.max(concurrent ?? 0, sequential ?? 0, 1);
  return (
    <div className="benchmark-view">
      <div className="section-intro"><div><span className="eyebrow">MEASUREMENT / 02</span><h1>Same model.<br /><em>Less waiting.</em></h1></div><p>Paired trials against the traditional capture → full response → execute loop.</p></div>
      <div className="benchmark-toolbar panel"><div><span className="eyebrow">LOCAL HARNESS</span><strong>Intent → first spatial action</strong><small>30 FPS virtual capture · streaming structured commands · bounded queues</small></div><button className="button primary" onClick={onRun} disabled={loading}><Icon name={loading ? 'refresh' : 'play'} size={15} className={loading ? 'spin' : ''} />{loading ? 'Measuring…' : 'Run 3 paired trials'}</button></div>
      {error && <div className="error-banner"><Icon name="warning" size={16} />{error}</div>}
      {!summary && !loading && <div className="panel benchmark-empty"><Icon name="bolt" size={28} /><h3>No measurement loaded</h3><p>Run the harness to compare both orchestration paths on this machine.</p></div>}
      {summary && (
        <>
          <div className="benchmark-metrics">
            <MetricCard label="CONCURRENT P50" value={ms(concurrent)} detail={`p95 ${ms(summary.concurrent.firstActionP95)} · target < 1,000 ms`} tone={summary.targetMet ? 'good' : 'warning'} icon="bolt" />
            <MetricCard label="SEQUENTIAL P50" value={ms(sequential)} detail={`p95 ${ms(summary.sequential.firstActionP95)} · full-stream barrier`} tone="default" icon="pause" />
            <MetricCard label="LATENCY REMOVED" value={`${summary.improvementPct.toFixed(1)}`} suffix="%" detail="median paired improvement" tone="violet" icon="arrow" />
            <MetricCard label="FRAMES COALESCED" value={Math.round(summary.concurrent.framesCoalescedP50 ?? 0).toString()} detail="median per concurrent trial" tone="good" icon="eye" />
          </div>
          <section className="panel chart-panel"><div className="panel-heading"><div><span className="eyebrow">FIRST ACTION / MEDIAN</span><h2>The stream is not a starting gun</h2></div><span className="tiny-label">{summary.iterations} paired trials</span></div><div className="bar-chart">
            <div className="bar-row"><div className="bar-label"><span className="bar-dot lime" />Concurrent<small>execute complete commands</small></div><div className="bar-track"><i className="bar-fill concurrent" style={{ width: `${((concurrent ?? 0) / max) * 100}%` }} /><span className="target-marker" style={{ left: `${Math.min(100, (1000 / max) * 100)}%` }} /></div><strong>{ms(concurrent)}</strong></div>
            <div className="bar-row"><div className="bar-label"><span className="bar-dot gray" />Sequential<small>wait for full response</small></div><div className="bar-track"><i className="bar-fill sequential" style={{ width: `${((sequential ?? 0) / max) * 100}%` }} /><span className="target-marker" style={{ left: `${Math.min(100, (1000 / max) * 100)}%` }} /></div><strong>{ms(sequential)}</strong></div>
            <div className="chart-footnote"><i /> 1,000 ms target · lower is better</div>
          </div></section>
          <div className="benchmark-bottom"><section className="panel benchmark-table"><div className="panel-heading"><div><span className="eyebrow">RUN DETAIL</span><h2>What changed</h2></div></div><table><thead><tr><th>METRIC</th><th>CONCURRENT</th><th>SEQUENTIAL</th></tr></thead><tbody><tr><td>Inference calls / trial</td><td>{summary.concurrent.inferencesP50?.toFixed(0) ?? '—'}</td><td>{summary.sequential.inferencesP50?.toFixed(0) ?? '—'}</td></tr><tr><td>Frames coalesced</td><td>{summary.concurrent.framesCoalescedP50?.toFixed(0) ?? '—'}</td><td>{summary.sequential.framesCoalescedP50?.toFixed(0) ?? '—'}</td></tr><tr><td>Stale commands dropped</td><td>{summary.concurrent.staleDroppedP50?.toFixed(0) ?? '—'}</td><td>{summary.sequential.staleDroppedP50?.toFixed(0) ?? '—'}</td></tr></tbody></table></section><aside className="panel benchmark-caveat"><Icon name="shield" size={22} /><h3>Read the fine print</h3><p>{summary.note}</p><small>Measured {new Date(summary.measuredAt).toLocaleString()} · {summary.iterations} trials · Node/browser timers</small></aside></div>
        </>
      )}
      {loading && <div className="panel benchmark-empty loading"><span className="loader" /><h3>Running paired trials</h3><p>The demo is paused so the measurement has the machine to itself.</p></div>}
    </div>
  );
}

export function InlineNote({ children }: { children: ReactNode }) {
  return <div className="inline-note"><Icon name="spark" size={14} />{children}</div>;
}
