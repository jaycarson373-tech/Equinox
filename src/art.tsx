// Glass-and-light illustrations in Equinox teal. Each is a self-contained SVG.
import { useId } from "react";

const useIds = () => useId().replace(/:/g, "");

export function EquitiesArt() {
  const id = useIds();
  const towers = [
    [70, 150, 46, 60], [122, 120, 40, 90], [170, 70, 44, 140], [222, 100, 38, 110], [262, 135, 46, 75], [118, 175, 70, 34], [210, 178, 80, 30],
  ];
  return (
    <svg viewBox="0 0 360 240" className="art" aria-hidden="true">
      <defs>
        <linearGradient id={`${id}g`} x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#E9F8FC" /><stop offset="1" stopColor="#9FD9EA" /></linearGradient>
        <linearGradient id={`${id}s`} x1="0" y1="0" x2="1" y2="0"><stop offset="0" stopColor="#CDEFF8" /><stop offset="1" stopColor="#5FB9D3" /></linearGradient>
        <radialGradient id={`${id}bg`} cx=".5" cy=".3" r=".9"><stop offset="0" stopColor="#FFFFFF" /><stop offset="1" stopColor="#E6EFF1" /></radialGradient>
      </defs>
      <rect width="360" height="240" fill={`url(#${id}bg)`} />
      {towers.map(([x, y, w, h], i) => (
        <g key={i}>
          <path d={`M${x} ${y} l${w / 2} -${w / 4} l${w / 2} ${w / 4} v${h} l-${w / 2} ${w / 4} l-${w / 2} -${w / 4} z`} fill={`url(#${id}g)`} stroke="#FFFFFF" strokeWidth="1" />
          <path d={`M${x + w / 2} ${y + w / 4} v${h} l${w / 2} -${w / 4} v-${h} z`} fill={`url(#${id}s)`} opacity=".85" />
          {i === 2 && Array.from({ length: 9 }, (_, k) => <path key={k} d={`M${x + w / 2 + 4} ${y + w / 4 + 10 + k * 14} l${w / 2 - 8} -${(w / 4) * ((w / 2 - 8) / (w / 2))}`} stroke="#2D7388" strokeWidth="1" opacity=".45" />)}
        </g>
      ))}
    </svg>
  );
}

export function CommoditiesArt() {
  const id = useIds();
  return (
    <svg viewBox="0 0 360 240" className="art" aria-hidden="true">
      <defs>
        <linearGradient id={`${id}l`} x1="0" y1="0" x2="1" y2="1"><stop offset="0" stopColor="#F2FBFD" stopOpacity=".95" /><stop offset="1" stopColor="#7FCDE3" stopOpacity=".7" /></linearGradient>
        <radialGradient id={`${id}bg`} cx=".5" cy=".35" r=".9"><stop offset="0" stopColor="#FFFFFF" /><stop offset="1" stopColor="#E4EEF0" /></radialGradient>
        <radialGradient id={`${id}c`} cx=".5" cy=".5" r=".5"><stop offset="0" stopColor="#34B7DD" stopOpacity=".55" /><stop offset="1" stopColor="#34B7DD" stopOpacity="0" /></radialGradient>
      </defs>
      <rect width="360" height="240" fill={`url(#${id}bg)`} />
      <ellipse cx="180" cy="130" rx="90" ry="70" fill={`url(#${id}c)`} />
      {Array.from({ length: 7 }, (_, i) => {
        const y = 196 - i * 22;
        return <path key={i} d={`M180 ${y - 34} L262 ${y} L180 ${y + 34} L98 ${y} Z`} fill={`url(#${id}l)`} stroke="#FFFFFF" strokeWidth="1.2" opacity={0.55 + i * 0.06} />;
      })}
      <path d="M180 28 L262 62 L180 96 L98 62 Z" fill="#FFFFFF" opacity=".55" stroke="#BDE6F1" />
    </svg>
  );
}

export function FxArt() {
  const id = useIds();
  return (
    <svg viewBox="0 0 360 240" className="art" aria-hidden="true">
      <defs>
        <linearGradient id={`${id}r`} x1="0" y1="0" x2="1" y2="0"><stop offset="0" stopColor="#E8F7FB" /><stop offset=".5" stopColor="#34B7DD" /><stop offset="1" stopColor="#2D7388" /></linearGradient>
        <radialGradient id={`${id}bg`} cx=".6" cy=".3" r=".9"><stop offset="0" stopColor="#FFFFFF" /><stop offset="1" stopColor="#E5EEF0" /></radialGradient>
      </defs>
      <rect width="360" height="240" fill={`url(#${id}bg)`} />
      <rect x="20" y="150" width="140" height="70" rx="18" fill="#FFFFFF" opacity=".7" />
      <rect x="230" y="20" width="110" height="60" rx="18" fill="#FFFFFF" opacity=".7" />
      {[0, 1, 2, 3].map((i) => (
        <path key={i} d={`M${60 + i * 26} 20 C${60 + i * 26} 110 ${250 + i * 18} 110 ${250 + i * 18} 220`} fill="none" stroke={`url(#${id}r)`} strokeWidth="12" strokeLinecap="round" opacity={0.95 - i * 0.18} />
      ))}
    </svg>
  );
}

/** Engine banner backgrounds: dark teal glass with a glow. */
function Banner({ children }: { children: React.ReactNode }) {
  const id = useIds();
  return (
    <svg viewBox="0 0 300 108" className="banner" aria-hidden="true">
      <defs>
        <radialGradient id={`${id}g`} cx=".7" cy=".2" r="1"><stop offset="0" stopColor="#5FD0EE" /><stop offset=".45" stopColor="#1C6378" /><stop offset="1" stopColor="#04181C" /></radialGradient>
      </defs>
      <rect width="300" height="108" rx="16" fill={`url(#${id}g)`} />
      {children}
    </svg>
  );
}
const Chip = ({ x, y, label, tone }: { x: number; y: number; label: string; tone: "long" | "short" }) => (
  <g>
    <rect x={x} y={y} width="44" height="14" rx="7" fill={tone === "long" ? "#E3FBF1" : "#FFE6E8"} />
    <text x={x + 22} y={y + 10} textAnchor="middle" fontSize="8" fontWeight="700" fill={tone === "long" ? "#119465" : "#D0354A"} fontFamily="Inter, sans-serif">{label}</text>
  </g>
);
const Mark = ({ x, y, s = 1 }: { x: number; y: number; s?: number }) => (
  <g transform={`translate(${x} ${y}) scale(${s})`}>
    <rect x="-22" y="-22" width="44" height="44" rx="12" fill="#FFFFFF" />
    <circle r="11" fill="#04181C" />
    <path d="M0 -11 A11 11 0 0 1 0 11 Z" fill="#34B7DD" />
    <path d="M-15 0 H15" stroke="#2D7388" strokeWidth="1.5" />
  </g>
);
export function FundingBanner() {
  return (
    <Banner>
      {[...Array(6)].map((_, i) => <text key={i} x={20 + i * 9} y={40 + (i % 3) * 14} fontSize="9" fill="#9FE3F5" opacity={0.5 - i * 0.05} fontFamily="Inter">$</text>)}
      {[...Array(6)].map((_, i) => <text key={i} x={232 + i * 9} y={40 + (i % 3) * 14} fontSize="9" fill="#9FE3F5" opacity={0.25 + i * 0.05} fontFamily="Inter">$</text>)}
      <rect x="78" y="34" width="34" height="34" rx="9" fill="#04181C" stroke="#5FD0EE" strokeOpacity=".5" />
      <text x="95" y="56" textAnchor="middle" fontSize="11" fill="#E8F7FB" fontFamily="Inter" fontWeight="700">HL</text>
      <Chip x={73} y={74} label="SHORT" tone="short" />
      <Mark x={150} y={54} s={0.9} />
      <rect x="188" y="34" width="34" height="34" rx="9" fill="#04181C" stroke="#5FD0EE" strokeOpacity=".5" />
      <text x="205" y="56" textAnchor="middle" fontSize="11" fill="#E8F7FB" fontFamily="Inter" fontWeight="700">LT</text>
      <Chip x={183} y={74} label="LONG" tone="long" />
    </Banner>
  );
}
export function SpreadBanner() {
  return (
    <Banner>
      <path d="M16 70 C60 70 70 40 110 44 S170 76 210 60 S260 40 286 46" fill="none" stroke="#FF9AA6" strokeWidth="2" />
      <path d="M16 78 C60 78 74 56 112 58 S172 82 212 70 S262 54 286 58" fill="none" stroke="#7FF0C4" strokeWidth="2" />
      <Chip x={26} y={18} label="SHORT" tone="short" />
      <Chip x={26} y={86} label="LONG" tone="long" />
      <circle cx="232" cy="30" r="9" fill="#E8F7FB" />
      <path d="M228 30 l3 3 l6 -6" fill="none" stroke="#2D7388" strokeWidth="2" strokeLinecap="round" />
    </Banner>
  );
}
export function RewardsBanner() {
  const hex = (x: number, y: number, r: number, fill: string, op = 1) => {
    const pts = Array.from({ length: 6 }, (_, i) => { const a = Math.PI / 6 + (i * Math.PI) / 3; return `${(x + r * Math.cos(a)).toFixed(1)},${(y + r * Math.sin(a)).toFixed(1)}`; }).join(" ");
    return <polygon points={pts} fill={fill} opacity={op} />;
  };
  return (
    <Banner>
      {hex(70, 34, 13, "#5FA8BD", 0.7)}
      {hex(70, 74, 13, "#3B7F93", 0.6)}
      {hex(104, 54, 10, "#2D6C80", 0.5)}
      <Mark x={150} y={54} s={0.85} />
      {[[204, 36], [238, 54], [204, 72], [170, 90]].map(([x, y], i) => (
        <g key={i}>
          {hex(x, y, 13, i === 0 ? "#BFEAF5" : "#7FC7DB", 0.85)}
          <circle cx={x} cy={y - 3} r="3" fill="#04181C" />
          <path d={`M${x - 5} ${y + 5} a5 5 0 0 1 10 0`} fill="#04181C" />
        </g>
      ))}
    </Banner>
  );
}

export function DeltaTile() {
  const id = useIds();
  return (
    <svg viewBox="0 0 180 180" className="delta-tile" aria-hidden="true">
      <defs>
        <linearGradient id={`${id}r`} x1="0" y1="0" x2="1" y2="1"><stop offset="0" stopColor="#DFF4FA" /><stop offset="1" stopColor="#F4F7F8" /></linearGradient>
      </defs>
      <rect x="2" y="2" width="176" height="176" rx="44" fill={`url(#${id}r)`} />
      <rect x="20" y="20" width="140" height="140" rx="32" fill="#FFFFFF" />
      <circle cx="90" cy="90" r="38" fill="#04181C" />
      <path d="M90 52 A38 38 0 0 1 90 128 Z" fill="#34B7DD" />
      <path d="M40 90 H140" stroke="#2D7388" strokeWidth="3" />
    </svg>
  );
}

export function MintArt() {
  const id = useIds();
  return (
    <svg viewBox="0 0 320 240" className="art" aria-hidden="true">
      <defs>
        <linearGradient id={`${id}p`} x1="0" y1="0" x2="1" y2="1"><stop offset="0" stopColor="#F7FBFC" /><stop offset="1" stopColor="#B9CDD2" /></linearGradient>
        <linearGradient id={`${id}a`} x1="0" y1="0" x2="1" y2="1"><stop offset="0" stopColor="#BDEBF7" /><stop offset="1" stopColor="#2D93B3" /></linearGradient>
      </defs>
      <rect width="320" height="240" fill="#F2F6F7" />
      {Array.from({ length: 9 }, (_, i) => (
        <rect key={i} x={40 + i * 26} y={40 + i * 8} width="40" height="170" rx="12" transform={`skewY(-14)`} fill={i === 3 ? `url(#${id}a)` : `url(#${id}p)`} stroke="#FFFFFF" strokeWidth="2" />
      ))}
    </svg>
  );
}
export function HoldArt() {
  const id = useIds();
  return (
    <svg viewBox="0 0 320 240" className="art" aria-hidden="true">
      <defs>
        <linearGradient id={`${id}t`} x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#D5F2FA" /><stop offset="1" stopColor="#5FC3DF" /></linearGradient>
        <linearGradient id={`${id}s`} x1="0" y1="0" x2="1" y2="0"><stop offset="0" stopColor="#3FA9C7" /><stop offset="1" stopColor="#1C6378" /></linearGradient>
      </defs>
      <rect width="320" height="240" fill="#F2F6F7" />
      {[[160, 70, 1], [110, 140, 0.9], [210, 140, 0.9], [160, 190, 0.8]].map(([x, y, o], i) => (
        <g key={i} opacity={o as number}>
          <path d={`M${x} ${(y as number) - 40} l50 25 l-50 25 l-50 -25 z`} fill={`url(#${id}t)`} />
          <path d={`M${(x as number) - 50} ${(y as number) - 15} l50 25 v46 l-50 -25 z`} fill="#8AD4E8" opacity=".85" />
          <path d={`M${x} ${(y as number) + 10} l50 -25 v46 l-50 25 z`} fill={`url(#${id}s)`} opacity=".9" />
        </g>
      ))}
    </svg>
  );
}
export function RedeemArt() {
  const id = useIds();
  const coin = (x: number, y: number, r: number, rot: number) => (
    <g transform={`translate(${x} ${y}) rotate(${rot})`}>
      <ellipse rx={r} ry={r * 0.92} fill={`url(#${id}e)`} />
      <ellipse rx={r * 0.92} ry={r * 0.84} fill={`url(#${id}f)`} />
      <ellipse rx={r * 0.6} ry={r * 0.55} fill="none" stroke="#FFFFFF" strokeOpacity=".7" strokeWidth="2" />
    </g>
  );
  return (
    <svg viewBox="0 0 320 240" className="art" aria-hidden="true">
      <defs>
        <linearGradient id={`${id}e`} x1="0" y1="0" x2="1" y2="1"><stop offset="0" stopColor="#9AA9AE" /><stop offset="1" stopColor="#E9EFF1" /></linearGradient>
        <linearGradient id={`${id}f`} x1="0" y1="0" x2="1" y2="1"><stop offset="0" stopColor="#F7FAFB" /><stop offset=".6" stopColor="#C9D6DA" /><stop offset="1" stopColor="#7FCDE3" /></linearGradient>
      </defs>
      <rect width="320" height="240" fill="#F2F6F7" />
      {coin(110, 80, 46, -20)}
      {coin(210, 70, 40, 18)}
      {coin(90, 170, 40, 25)}
      {coin(230, 170, 46, -12)}
      {coin(160, 125, 34, 0)}
    </svg>
  );
}
