import { SYNC } from '../../shared/sync.js';

interface Props {
  values: readonly number[];
  width?: number;
  height?: number;
}

/**
 * Drift history, symmetric around zero. The shaded band is the deadband
 * (±40 ms): inside it the Display is considered in sync and left alone.
 */
export function Sparkline({ values, width = 160, height = 36 }: Props) {
  const peak = Math.max(100, ...values.map((v) => Math.abs(v)));
  const y = (v: number) => height / 2 - (v / peak) * (height / 2 - 2);
  const step = values.length > 1 ? width / (values.length - 1) : width;
  const points = values.map((v, i) => `${(i * step).toFixed(1)},${y(v).toFixed(1)}`).join(' ');
  const band = (SYNC.DEADBAND_ENTER_MS / peak) * (height / 2 - 2);
  const last = values.at(-1);
  return (
    <svg className="sparkline" width={width} height={height} viewBox={`0 0 ${width} ${height}`} aria-hidden>
      <rect x={0} y={height / 2 - band} width={width} height={band * 2} className="spark-band" />
      <line x1={0} x2={width} y1={height / 2} y2={height / 2} className="spark-zero" />
      {values.length > 1 && <polyline points={points} className="spark-line" />}
      {last != null && <circle cx={(values.length - 1) * step} cy={y(last)} r={2.2} className="spark-dot" />}
      <text x={width - 2} y={9} className="spark-scale" textAnchor="end">
        ±{Math.round(peak)}
      </text>
    </svg>
  );
}
