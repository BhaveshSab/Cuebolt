import type { SVGProps } from 'react';

export type IconName =
  | 'arrow'
  | 'bolt'
  | 'brain'
  | 'check'
  | 'chevron'
  | 'cursor'
  | 'ear'
  | 'eye'
  | 'pause'
  | 'play'
  | 'refresh'
  | 'shield'
  | 'spark'
  | 'mic'
  | 'send'
  | 'warning'
  | 'close';

export function Icon({ name, size = 18, ...props }: { name: IconName; size?: number } & SVGProps<SVGSVGElement>) {
  const common = {
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.7,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    'aria-hidden': true,
    ...props,
  };
  switch (name) {
    case 'arrow':
      return <svg {...common}><path d="M5 12h14M13 6l6 6-6 6" /></svg>;
    case 'bolt':
      return <svg {...common}><path d="m13 2-9 12h7l-1 8 9-12h-7l1-8Z" /></svg>;
    case 'brain':
      return <svg {...common}><path d="M9.5 4.5A3 3 0 0 0 4 6a3 3 0 0 0 .4 1.5A3.5 3.5 0 0 0 3 14a3.5 3.5 0 0 0 3.5 3.5A3 3 0 0 0 12 19V5a3 3 0 0 0-2.5-.5ZM14.5 4.5A3 3 0 0 1 20 6a3 3 0 0 1-.4 1.5A3.5 3.5 0 0 1 21 14a3.5 3.5 0 0 1-3.5 3.5A3 3 0 0 1 12 19V5a3 3 0 0 1 2.5-.5Z" /><path d="M7 9a3 3 0 0 0 5 2M17 9a3 3 0 0 1-5 2M7 15a3 3 0 0 1 5-2M17 15a3 3 0 0 0-5-2" /></svg>;
    case 'check':
      return <svg {...common}><path d="m5 12 4 4L19 6" /></svg>;
    case 'chevron':
      return <svg {...common}><path d="m9 5 7 7-7 7" /></svg>;
    case 'cursor':
      return <svg {...common}><path d="m5 3 14 9-7 1-3 7L5 3Z" /><path d="m13 14 4 5" /></svg>;
    case 'ear':
      return <svg {...common}><path d="M8 11a4 4 0 0 1 8 0c0 4-4 4-4 7a2 2 0 0 1-4 0" /><path d="M5 11a7 7 0 0 1 14 0c0 5-3 6-5 8M10 11a2 2 0 0 1 4 0c0 2-2 2-2 4" /></svg>;
    case 'eye':
      return <svg {...common}><path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6S2 12 2 12Z" /><circle cx="12" cy="12" r="2.5" /></svg>;
    case 'pause':
      return <svg {...common}><path d="M8 5v14M16 5v14" /></svg>;
    case 'play':
      return <svg {...common}><path d="m8 5 11 7-11 7V5Z" /></svg>;
    case 'refresh':
      return <svg {...common}><path d="M20 7v5h-5M4 17v-5h5" /><path d="M6.1 8a7 7 0 0 1 11.8-1L20 12M4 12l2.1 5a7 7 0 0 0 11.8-1" /></svg>;
    case 'shield':
      return <svg {...common}><path d="M12 3 4 6v5c0 5 3.5 8.5 8 10 4.5-1.5 8-5 8-10V6l-8-3Z" /><path d="m8.5 12 2.2 2.2 4.8-5" /></svg>;
    case 'spark':
      return <svg {...common}><path d="m12 3 1.7 5.3L19 10l-5.3 1.7L12 17l-1.7-5.3L5 10l5.3-1.7L12 3Z" /><path d="m19 16 .7 2.3L22 19l-2.3.7L19 22l-.7-2.3L16 19l2.3-.7L19 16Z" /></svg>;
    case 'mic':
      return <svg {...common}><rect x="9" y="3" width="6" height="11" rx="3" /><path d="M5 11a7 7 0 0 0 14 0M12 18v3M8 21h8" /></svg>;
    case 'send':
      return <svg {...common}><path d="m3 3 18 9-18 9 3-9-3-9Z" /><path d="M6 12h15" /></svg>;
    case 'warning':
      return <svg {...common}><path d="M12 3 2.5 20h19L12 3Z" /><path d="M12 9v5M12 17h.01" /></svg>;
    case 'close':
      return <svg {...common}><path d="m6 6 12 12M18 6 6 18" /></svg>;
  }
}

export function BrandMark({ size = 34 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 40 40" fill="none" aria-hidden="true">
      <rect width="40" height="40" rx="12" fill="#FFD166" />
      <path d="M28.5 11.5a11 11 0 1 0 0 17" stroke="#07111F" strokeWidth="5" strokeLinecap="round" />
      <path d="m22 7-8 12h6l-1 14 9-16h-6V7Z" fill="#07111F" />
    </svg>
  );
}
