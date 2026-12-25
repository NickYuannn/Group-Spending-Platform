import { useState } from 'react';

const SLICE_COLORS = [
  '#2458c6', // royal blue
  '#274472', // navy
  '#6384c3', // medium blue
  '#567c98', // blue slate
  '#7766a8', // muted violet
  '#438b91', // muted teal
];

export type SplitDatum = {
  userId: string;
  label: string;
  amountCents: number;
  status?: 'approved' | 'counteroffer' | 'declined' | 'awaiting';
};

export type ComputedSlice = SplitDatum & {
  color: string;
  fraction: number;
  percentLabel: string;
  startAngle: number;
  endAngle: number;
};

export function buildSplitSlices(totalCents: number, items: SplitDatum[]): ComputedSlice[] {
  if (!Number.isFinite(totalCents) || totalCents <= 0) return [];
  let cursor = -Math.PI / 2;
  return items.map((item, index) => {
    const fraction = Math.max(0, item.amountCents) / totalCents;
    const sweep = fraction * Math.PI * 2;
    const slice: ComputedSlice = {
      ...item,
      color: SLICE_COLORS[index % SLICE_COLORS.length],
      fraction,
      percentLabel: `${(fraction * 100).toFixed(1)}%`,
      startAngle: cursor,
      endAngle: cursor + sweep,
    };
    cursor += sweep;
    return slice;
  });
}

function polar(cx: number, cy: number, r: number, angle: number) {
  return { x: cx + r * Math.cos(angle), y: cy + r * Math.sin(angle) };
}

function donutArcPath(cx: number, cy: number, outerR: number, innerR: number, startAngle: number, endAngle: number) {
  const large = endAngle - startAngle > Math.PI ? 1 : 0;
  const oStart = polar(cx, cy, outerR, startAngle);
  const oEnd = polar(cx, cy, outerR, endAngle);
  const iEnd = polar(cx, cy, innerR, endAngle);
  const iStart = polar(cx, cy, innerR, startAngle);
  return [
    `M ${oStart.x.toFixed(3)} ${oStart.y.toFixed(3)}`,
    `A ${outerR} ${outerR} 0 ${large} 1 ${oEnd.x.toFixed(3)} ${oEnd.y.toFixed(3)}`,
    `L ${iEnd.x.toFixed(3)} ${iEnd.y.toFixed(3)}`,
    `A ${innerR} ${innerR} 0 ${large} 0 ${iStart.x.toFixed(3)} ${iStart.y.toFixed(3)}`,
    'Z',
  ].join(' ');
}

const formatMoney = (cents: number) => `$${(cents / 100).toFixed(2)}`;

export function SplitChart({ totalCents, items }: { totalCents: number | null; items: SplitDatum[] }) {
  const [activeUserId, setActiveUserId] = useState<string | null>(null);
  if (totalCents === null) {
    return <p className="prompt-muted">Add an estimated total to see how the cut breaks down.</p>;
  }
  if (totalCents === 0) {
    return <p className="prompt-muted">$0.00 total — nothing to split yet.</p>;
  }
  const slices = buildSplitSlices(totalCents, items);
  if (slices.length === 0) {
    return <p className="prompt-muted">No participants included yet.</p>;
  }

  const size = 200;
  const cx = size / 2;
  const cy = size / 2;
  const outerR = 88;
  const innerR = 60;
  const positiveSlices = slices.filter(slice => slice.amountCents > 0);
  const singleFullSlice = positiveSlices.length === 1;
  const activeSlice = slices.find(slice => slice.userId === activeUserId);
  const centerName = activeSlice?.label ?? 'total';
  const centerAmount = activeSlice ? formatMoney(activeSlice.amountCents) : formatMoney(totalCents);

  return <div className="split-chart-layout">
    <div className="split-chart-figure">
      <svg viewBox={`0 0 ${size} ${size}`} className="split-chart-svg" role="img" aria-label={`Split pie chart totaling ${formatMoney(totalCents)}`}>
        <title>Contribution split totaling {formatMoney(totalCents)}</title>
        {singleFullSlice ? (
          <>
            <circle
              cx={cx} cy={cy} r={(outerR + innerR) / 2} fill="none"
              stroke={positiveSlices[0].color} strokeWidth={outerR - innerR}
              className={`split-chart-slice${activeUserId && activeUserId !== positiveSlices[0].userId ? ' is-muted' : ''}${activeUserId === positiveSlices[0].userId ? ' is-active' : ''}`}
              onPointerEnter={() => setActiveUserId(positiveSlices[0].userId)}
              onPointerLeave={() => setActiveUserId(null)}
            >
              <title>{positiveSlices[0].label}: {formatMoney(positiveSlices[0].amountCents)} (100.0%)</title>
            </circle>
          </>
        ) : (
          positiveSlices.map(slice => (
            <path
              key={slice.userId}
              d={donutArcPath(cx, cy, outerR, innerR, slice.startAngle, slice.endAngle)}
              fill={slice.color}
              stroke="#ffffff"
              strokeWidth="2"
              className={`split-chart-slice${activeUserId && activeUserId !== slice.userId ? ' is-muted' : ''}${activeUserId === slice.userId ? ' is-active' : ''}`}
              onPointerEnter={() => setActiveUserId(slice.userId)}
              onPointerLeave={() => setActiveUserId(null)}
            >
              <title>{slice.label}: {formatMoney(slice.amountCents)} ({slice.percentLabel})</title>
            </path>
          ))
        )}
        <text x={cx} y={cy - 4} textAnchor="middle" className="split-chart-total">{centerAmount}</text>
        <text x={cx} y={cy + 16} textAnchor="middle" className="split-chart-caption">{centerName}</text>
      </svg>
    </div>

    <ul className="split-legend" aria-label="Split breakdown">
      {slices.map(slice => (
        <li key={slice.userId}>
          <button
            type="button"
            className={`split-legend-row${activeUserId === slice.userId ? ' is-active' : ''}`}
            aria-label={`${slice.label}, ${slice.status === 'approved' ? 'Approved' : slice.status === 'counteroffer' ? 'Counteroffer' : slice.status === 'declined' ? 'Declined' : 'Awaiting approval'}, ${formatMoney(slice.amountCents)}, ${slice.percentLabel}`}
            onPointerEnter={() => setActiveUserId(slice.userId)}
            onPointerLeave={() => setActiveUserId(null)}
            onFocus={() => setActiveUserId(slice.userId)}
            onBlur={() => setActiveUserId(null)}
          >
            <span className="split-swatch" style={{ backgroundColor: slice.color }} aria-hidden="true" />
            <span className="split-legend-name">{slice.label}</span>
            <span className={`split-legend-status split-status-${slice.status ?? 'awaiting'}`}>
              {slice.status === 'approved' ? 'Approved' : slice.status === 'counteroffer' ? 'Counteroffer' : slice.status === 'declined' ? 'Declined' : 'Awaiting'}
            </span>
            <span className="split-legend-amount">{formatMoney(slice.amountCents)}</span>
            <span className="split-legend-percent">{slice.percentLabel}</span>
          </button>
        </li>
      ))}
    </ul>
  </div>;
}
