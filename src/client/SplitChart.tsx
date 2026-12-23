const SLICE_COLORS = [
  '#5c2d52', // deep plum
  '#2a2624', // ink charcoal
  '#8c6d82', // dusty mauve
  '#485866', // slate blue-gray
  '#647368', // muted sage
  '#a59790', // warm stone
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
  const innerR = 54;
  const positiveSlices = slices.filter(slice => slice.amountCents > 0);
  const singleFullSlice = positiveSlices.length === 1;

  return <div className="split-chart-layout">
    <div className="split-chart-figure">
      <svg viewBox={`0 0 ${size} ${size}`} className="split-chart-svg" role="img" aria-label={`Split pie chart totaling ${formatMoney(totalCents)}`}>
        <title>Contribution split totaling {formatMoney(totalCents)}</title>
        {singleFullSlice ? (
          <>
            <circle cx={cx} cy={cy} r={(outerR + innerR) / 2} fill="none" stroke={positiveSlices[0].color} strokeWidth={outerR - innerR}>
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
            >
              <title>{slice.label}: {formatMoney(slice.amountCents)} ({slice.percentLabel})</title>
            </path>
          ))
        )}
        <text x={cx} y={cy - 4} textAnchor="middle" className="split-chart-total">{formatMoney(totalCents)}</text>
        <text x={cx} y={cy + 16} textAnchor="middle" className="split-chart-caption">total</text>
      </svg>
    </div>

    <ul className="split-legend" aria-label="Split breakdown">
      {slices.map(slice => (
        <li key={slice.userId} className="split-legend-row">
          <span className="split-swatch" style={{ backgroundColor: slice.color }} aria-hidden="true" />
          <span className="split-legend-name">{slice.label}</span>
          <span className="split-legend-amount">{formatMoney(slice.amountCents)}</span>
          <span className="split-legend-percent">{slice.percentLabel}</span>
        </li>
      ))}
    </ul>
  </div>;
}
