import { useEffect, useId, useRef, useState } from 'react';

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
  const rootRef = useRef<HTMLSpanElement>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!open) return;
    function onPointer(event: PointerEvent) {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    }
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape') setOpen(false);
    }
    document.addEventListener('pointerdown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <span
      ref={rootRef}
      className={`unverified-badge-wrap${tooltipAlign === 'right' ? ' align-right' : ''}`}
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
      onBlur={event => {
        if (!rootRef.current?.contains(event.relatedTarget as Node | null)) {
          setOpen(false);
        }
      }}
    >
      <button
        type="button"
        className={`unverified-badge${variant === 'sandbox' ? ' is-sandbox' : ''}`}
        aria-expanded={open}
        aria-describedby={open ? tipId : undefined}
        onClick={() => setOpen(current => !current)}
      >
        {label}
      </button>
      {open && (
        <span id={tipId} className="unverified-tooltip is-open" role="tooltip">
          {note}
        </span>
      )}
    </span>
  );
}
