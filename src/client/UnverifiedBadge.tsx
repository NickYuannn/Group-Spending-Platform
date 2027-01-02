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
  const [pinned, setPinned] = useState(false);
  const [hovered, setHovered] = useState(false);
  const open = pinned || hovered;

  useEffect(() => {
    if (!open) return;
    function onPointer(event: PointerEvent) {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setPinned(false);
        setHovered(false);
      }
    }
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        setPinned(false);
        setHovered(false);
      }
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
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onBlur={event => {
        if (!rootRef.current?.contains(event.relatedTarget as Node | null)) {
          setPinned(false);
          setHovered(false);
        }
      }}
    >
      <button
        type="button"
        className={`unverified-badge${variant === 'sandbox' ? ' is-sandbox' : ''}`}
        aria-expanded={open}
        aria-describedby={open ? tipId : undefined}
        onClick={() => {
          if (pinned) {
            setPinned(false);
            setHovered(false);
          } else {
            setPinned(true);
          }
        }}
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
