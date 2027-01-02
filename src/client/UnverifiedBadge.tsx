import { useId } from 'react';

export function UnverifiedBadge({
  label = 'Unverified',
  note = 'User-reported amounts only. Not bank-verified.',
  variant = 'neutral',
  tooltipAlign = 'left',
}: {
  label?: string;
  note?: string;
  variant?: 'neutral' | 'sandbox';
  tooltipAlign?: 'left' | 'right';
}) {
  const tipId = useId();
  return (
    <span
      className={`unverified-badge${variant === 'sandbox' ? ' is-sandbox' : ''}${tooltipAlign === 'right' ? ' align-right' : ''}`}
      tabIndex={0}
      role="note"
      aria-label={`${label}: ${note}`}
      aria-describedby={tipId}
      title={note}
    >
      <span aria-hidden="true">{label}</span>
      <span id={tipId} className="unverified-tooltip" role="tooltip">
        {note}
      </span>
    </span>
  );
}
