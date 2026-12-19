import type { CSSProperties } from 'react';
import type { LastAction } from '../engine/demo';
import type { ScreenFrame, UiElement } from '../engine/types';
import { Icon } from './Icons';

interface VirtualScreenProps {
  frame: ScreenFrame;
  lastAction: LastAction | null;
  now: number;
  running: boolean;
  onTarget?: (id: string) => void;
}

const elementStyle = (element: UiElement): CSSProperties => ({
  left: `${element.rect.x * 100}%`,
  top: `${element.rect.y * 100}%`,
  width: `${element.rect.width * 100}%`,
  height: `${element.rect.height * 100}%`,
});

export function VirtualScreen({ frame, lastAction, now, running, onTarget }: VirtualScreenProps) {
  const { scene } = frame;
  const actionAge = lastAction ? now - lastAction.at : Number.POSITIVE_INFINITY;
  const cursorVisible = Boolean(lastAction && actionAge < 1500);
  const cursorStyle: CSSProperties | undefined = lastAction
    ? {
        left: `${(lastAction.rect.x + lastAction.rect.width * 0.58) * 100}%`,
        top: `${(lastAction.rect.y + lastAction.rect.height * 0.58) * 100}%`,
      }
    : undefined;

  return (
    <div className="virtual-shell">
      <div className="virtual-browserbar">
        <div className="browser-dots"><i /><i /><i /></div>
        <div className="browser-address"><span className="address-lock">⌁</span> app.cuebolt.local / apollo</div>
        <span className="virtual-badge">VIRTUAL OS</span>
      </div>
      <div className="virtual-body">
        <aside className="virtual-sidebar">
          <div className="virtual-brand"><span className="virtual-brand-mark">A</span><span>apollo</span></div>
          <div className="virtual-nav-label">WORKSPACE</div>
          <div className="virtual-nav-item active"><span className="nav-glyph">⌂</span> Overview</div>
          <div className="virtual-nav-item"><span className="nav-glyph">↗</span> Deployments</div>
          <div className="virtual-nav-item"><span className="nav-glyph">≋</span> Activity</div>
          <div className="virtual-nav-item"><span className="nav-glyph">⌘</span> Settings</div>
          <div className="virtual-sidebar-bottom">
            <div className="virtual-avatar">OP</div>
            <div><strong>Operator</strong><small>Admin workspace</small></div>
          </div>
        </aside>
        <main className="virtual-main">
          <div className="virtual-topline"><span>APOLLO / PRODUCTION</span><span className={running ? 'screen-live' : 'screen-paused'}><i />{running ? 'LIVE' : 'PAUSED'}</span></div>
          <div className="virtual-heading">
            <div><h3>{scene.title}</h3><p>{scene.subtitle}</p></div>
            <span className={`scene-status ${scene.status ?? 'idle'}`}>{scene.status === 'success' ? <Icon name="check" size={13} /> : <span />}{scene.status ?? 'idle'}</span>
          </div>
          <div className="virtual-statgrid">
            <div className="virtual-stat"><span>SERVICE HEALTH</span><strong>99.99<small>%</small></strong><em className="positive">↗ 0.02%</em></div>
            <div className="virtual-stat"><span>ACTIVE RELEASES</span><strong>12</strong><em>across 3 regions</em></div>
            <div className="virtual-stat"><span>UI REVISIONS</span><strong>{frame.uiVersion - 1}</strong><em>this session</em></div>
          </div>
          <div className={`virtual-message ${scene.status ?? 'idle'}`}>
            <span className="message-icon">{scene.status === 'warning' ? <Icon name="warning" size={15} /> : scene.status === 'success' ? <Icon name="check" size={15} /> : <Icon name="spark" size={15} />}</span>
            <span>{scene.message}</span>
          </div>
          <div className="virtual-activity" aria-hidden="true">
            <div className="activity-head"><span>RELEASE ACTIVITY</span><small><i /> LIVE</small></div>
            <div className="activity-chart">{[28, 45, 36, 62, 48, 72, 58, 81, 66, 88, 74, 92].map((height, index) => <i key={index} style={{ height: `${height}%` }} />)}</div>
            <div className="activity-list"><div><span className="activity-dot" /><b>apollo-42</b><small>healthy</small></div><div><span className="activity-dot muted" /><b>worker-eu-3</b><small>2m</small></div><div><span className="activity-dot muted" /><b>edge-cache</b><small>5m</small></div></div>
          </div>
          <div className="virtual-canvas-label">LIVE UI TARGETS <span>normalized coordinates</span></div>
          {scene.elements.map((element) => (
            <button
              type="button"
              key={element.id}
              className={`virtual-element ${element.kind ?? 'button'} ${element.id === lastAction?.target ? 'just-acted' : ''}`}
              style={elementStyle(element)}
              onClick={() => onTarget?.(element.id)}
              title={`Inject intent for ${element.label}`}
            >
              <span>{element.label}</span>{element.kind === 'toggle' ? <i className={scene.status === 'success' ? 'toggle-on' : ''}><b /></i> : <Icon name="arrow" size={13} />}
            </button>
          ))}
          {cursorVisible && lastAction && (
            <div className="virtual-cursor" style={cursorStyle}>
              {actionAge < 420 && <span className="click-ring" />}
              <Icon name="cursor" size={25} />
              <span className="cursor-label">{lastAction.label}</span>
            </div>
          )}
        </main>
      </div>
      <div className="virtual-statusbar"><span><i className={running ? 'online' : ''} /> capture adapter: virtual-desktop</span><span>frame #{String(frame.frameId).padStart(6, '0')} · UI v{frame.uiVersion}</span></div>
    </div>
  );
}
