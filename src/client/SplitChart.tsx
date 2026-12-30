import { useState } from 'react';

const SLICE_COLORS = [
  '#2458c6', // royal blue
  '#274472', // navy
  '#6384c3', // medium blue
  '#567c98', // blue slate
  '#7766a8', // muted violet
  '#438b91', // muted teal
];

const UNALLOCATED_COLOR = '#e4dfd5';
const UNALLOCATED_STROKE = '#9a9184';
const UNALLOCATED_ID = '__unallocated__';

export type SplitDatum = {
  userId: string;
  label: string;
  amountCents: number;
  status?: 'approved' | 'counteroffer' | 'declined' | 'awaiting' | 'unallocated';
};

export type ComputedSlice = SplitDatum & {
  color: string;
  fraction: number;
  percentLabel: string;
  startAngle: number;
  endAngle: number;
  isUnallocated?: boolean;
};

export function buildSplitSlices(totalCents: number, items: SplitDatum[], unallocatedCents = 0): ComputedSlice[] {
  if (!Number.isFinite(totalCents) || totalCents <= 0) return [];
  const allItems: (SplitDatum & { isUnallocated?: boolean })[] = [...items];
  if (Number.isFinite(unallocatedCents) && unallocatedCents > 0) {
    allItems.push({
      userId: UNALLOCATED_ID,
      label: 'Unallocated',
      amountCents: unallocatedCents,
      status: 'unallocated',
      isUnallocated: true,
    });
  }
  const allocatedCents = items.reduce((sum, item) => sum + Math.max(0, item.amountCents), 0);
  const arcTotalCents = Math.max(totalCents, allocatedCents);
  let cursor = -Math.PI / 2;
  let colorIndex = 0;
  return allItems.map(item => {
    const shareValue = Math.max(0, item.amountCents);
    const fraction = shareValue / totalCents;
    const sweep = (shareValue / arcTotalCents) * Math.PI * 2;
    const isUnallocated = !!item.isUnallocated;
    const slice: ComputedSlice = {
      ...item,
      color: isUnallocated ? UNALLOCATED_COLOR : SLICE_COLORS[colorIndex++ % SLICE_COLORS.length],
      fraction,
      percentLabel: `${(fraction * 100).toFixed(1)}%`,
      startAngle: cursor,
      endAngle: cursor + sweep,
      ...(isUnallocated ? { isUnallocated: true } : {}),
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

export function SplitChart({ totalCents, items, unallocatedCents = 0, showStatuses = true }: {
  totalCents: number | null;
  items: SplitDatum[];
  unallocatedCents?: number;
  showStatuses?: boolean;
}) {
  const [activeUserId, setActiveUserId] = useState<string | null>(null);
  if (totalCents === null) {
    return <p className="prompt-muted">Add an estimated total to see how the cut breaks down.</p>;
  }
  if (totalCents === 0) {
    return <p className="prompt-muted">$0.00 total — nothing to split yet.</p>;
  }
  const slices = buildSplitSlices(totalCents, items, unallocatedCents);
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
  const rawCenterName = activeSlice?.label ?? 'total';
  const centerName = rawCenterName.length > 14 ? `${rawCenterName.slice(0, 13)}…` : rawCenterName;
  const centerAmount = activeSlice ? formatMoney(activeSlice.amountCents) : formatMoney(totalCents);
  const isOverallocated = unallocatedCents < 0;

  return <div className="split-chart-layout">
    <div className="split-chart-figure">
      <svg viewBox={`0 0 ${size} ${size}`} className="split-chart-svg" role="img" aria-label={`Split pie chart totaling ${formatMoney(totalCents)}`}>
        <title>Contribution split totaling {formatMoney(totalCents)}</title>
        {singleFullSlice ? (
          <>
            <circle
              cx={cx} cy={cy} r={(outerR + innerR) / 2} fill="none"
              stroke={positiveSlices[0].isUnallocated ? UNALLOCATED_STROKE : positiveSlices[0].color}
              strokeWidth={outerR - innerR}
              strokeDasharray={positiveSlices[0].isUnallocated ? '6 4' : undefined}
              className={`split-chart-slice${positiveSlices[0].isUnallocated ? ' split-chart-slice-unallocated' : ''}${activeUserId && activeUserId !== positiveSlices[0].userId ? ' is-muted' : ''}${activeUserId === positiveSlices[0].userId ? ' is-active' : ''}`}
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
              stroke={slice.isUnallocated ? UNALLOCATED_STROKE : '#ffffff'}
              strokeWidth={slice.isUnallocated ? '1.5' : '2'}
              strokeDasharray={slice.isUnallocated ? '5 3' : undefined}
              className={`split-chart-slice${slice.isUnallocated ? ' split-chart-slice-unallocated' : ''}${activeUserId && activeUserId !== slice.userId ? ' is-muted' : ''}${activeUserId === slice.userId ? ' is-active' : ''}`}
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
      {isOverallocated && (
        <p className="split-chart-overflow-note">Overallocated by {formatMoney(-unallocatedCents)}</p>
      )}
    </div>

    <ul className="split-legend" aria-label="Split breakdown">
      {slices.map(slice => (
        <li
          key={slice.userId}
          className={`split-legend-row${showStatuses ? '' : ' split-legend-row-compact'}${activeUserId === slice.userId ? ' is-active' : ''}`}
          onPointerEnter={() => setActiveUserId(slice.userId)}
          onPointerLeave={() => setActiveUserId(null)}
        >
          <span
            className={`split-swatch${slice.isUnallocated ? ' split-swatch-unallocated' : ''}`}
            style={{ backgroundColor: slice.color }}
            aria-hidden="true"
          />
          <span className="split-legend-name">{slice.label}</span>
          {showStatuses && (
            <span className={`split-legend-status split-status-${slice.status ?? 'awaiting'}`}>
              {slice.status === 'approved' ? 'Approved' : slice.status === 'counteroffer' ? 'Counteroffer' : slice.status === 'declined' ? 'Declined' : slice.status === 'unallocated' ? 'Missing' : 'Awaiting'}
            </span>
          )}
          <span className="split-legend-amount">{formatMoney(slice.amountCents)}</span>
          <span className="split-legend-percent">{slice.percentLabel}</span>
        </li>
      ))}
    </ul>
  </div>;
}
