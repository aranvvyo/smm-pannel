import { LogoMark } from '../../components/Logo.jsx';

const BOLTS = Array.from({ length: 12 }, (_, i) => `${i * 30}deg`);
const RIG_SPARKS = [
  { top: '13%', left: '22%', delay: '-0.4s', dur: '6.5s' },
  { top: '24%', left: '86%', delay: '-2.1s', dur: '7.4s' },
  { top: '68%', left: '9%', delay: '-3.3s', dur: '6.8s' },
  { top: '84%', left: '78%', delay: '-1.2s', dur: '8.2s' },
  { top: '9%', left: '64%', delay: '-4.6s', dur: '7.1s' },
  { top: '74%', left: '94%', delay: '-5.2s', dur: '6.2s' },
];
const BURST = [
  { tx: '-92px', ty: '-62px', delay: '0.22s' },
  { tx: '96px', ty: '-56px', delay: '0.28s' },
  { tx: '-72px', ty: '70px', delay: '0.34s' },
  { tx: '78px', ty: '68px', delay: '0.3s' },
  { tx: '4px', ty: '-104px', delay: '0.36s' },
  { tx: '-4px', ty: '102px', delay: '0.4s' },
];

const LABELS = {
  idle: 'Vault sealed',
  cutting: 'Forging key…',
  ready: 'Key ready',
  verifying: 'Verifying key…',
  open: 'Access granted',
  denied: 'Access denied',
};

export default function VaultStage({ progress = 0, state = 'idle' }) {
  const p = Math.max(0, Math.min(1, Number(progress) || 0));
  const pct = Math.round(p * 100);
  const isOpen = state === 'open';
  const label = LABELS[state] || LABELS.idle;
  const className = [
    'visual',
    p > 0 ? 'is-key' : '',
    isOpen ? 'is-open' : '',
    state === 'denied' ? 'is-denied' : '',
  ].filter(Boolean).join(' ');

  return (
    <section
      className={className}
      data-state={state}
      data-progress={pct}
      style={{ '--p': p.toFixed(3), '--cut': `${(p * 360).toFixed(1)}deg` }}
      aria-hidden="true"
    >
      <div className="stage">
        <div className="rig">
          <span className="rig__halo" />
          <span className="rig__rays" />
          <span className="rig__ring rig__ring--a" />
          <span className="rig__ring rig__ring--b" />
          <span className="rig__ring rig__ring--c" />
          {RIG_SPARKS.map((s, i) => (
            <span
              key={i}
              className="rig__spark"
              style={{ top: s.top, left: s.left, animationDelay: s.delay, animationDuration: s.dur }}
            />
          ))}
        </div>

        <span className="beam beam--left" />
        <span className="beam beam--right" />

        <div className="vault">
          <div className="vault__frame" />
          <span className="vault__clamp vault__clamp--t" />
          <span className="vault__clamp vault__clamp--r" />
          <span className="vault__clamp vault__clamp--b" />
          <span className="vault__clamp vault__clamp--l" />

          <div className="vault__well">
            <span className="vault__wellRing" />
            <span className="vault__wellRing vault__wellRing--2" />
            {BURST.map((b, i) => (
              <i
                key={i}
                className="vault__burst"
                style={{ '--tx': b.tx, '--ty': b.ty, transitionDelay: b.delay }}
              />
            ))}
            <span className="vault__wellCore">
              <LogoMark size={78} title="InstaSMM" />
            </span>
          </div>

          <div className="vault__door vault__door--left">
            <div className="vault__face">
              <span className="vault__plate vault__plate--outer" />
              <span className="vault__ticks" />
              <span className="vault__plate vault__plate--inner" />
              <span className="vault__bolts">
                {BOLTS.map((a) => (
                  <span key={a} className="vault__bolt" style={{ '--a': a }}><i /></span>
                ))}
              </span>
            </div>
          </div>

          <div className="vault__door vault__door--right">
            <div className="vault__face">
              <span className="vault__plate vault__plate--outer" />
              <span className="vault__ticks" />
              <span className="vault__plate vault__plate--inner" />
              <span className="vault__bolts">
                {BOLTS.map((a) => (
                  <span key={a} className="vault__bolt" style={{ '--a': a }}><i /></span>
                ))}
              </span>
            </div>
          </div>

          <span className="vault__cutRing" />
          <span className="vault__seam" />

          <span className="vault__hub">
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <circle cx="12" cy="8.5" r="4.1" fill="currentColor" />
              <path d="M10.1 12.4h3.8l1.7 7.1h-2.3l-.4-2h-1.8l-.4 2H8.4l1.7-7.1Z" fill="currentColor" />
            </svg>
          </span>
        </div>

        <div className="vault__hud">
          <span className="vault__hudDot" />
          <span className="vault__hudLabel">{label}</span>
          <span className="vault__hudPct">{pct}%</span>
          <span className="vault__hudBar"><i style={{ transform: `scaleX(${p})` }} /></span>
        </div>
      </div>
    </section>
  );
}
