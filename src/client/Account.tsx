import { useEffect, useRef, useState, type MouseEvent } from 'react';
import { createLatestOnly } from './latest.js';
import { AccountSettingsPanel } from './AccountSettingsPanel.js';
import { AccountDataPanel } from './AccountDataPanel.js';
import { formatDollars } from './OfferSummary.js';
import { PayoutMethodsPanel } from './PayoutMethodsPanel.js';
import { PersonalHistory } from './PersonalHistory.js';
import { PersonalStats } from './PersonalStats.js';

export type AccountUser = { id: string; name: string; email: string };

export type AccountDestination = 'groups' | 'discover' | 'people';

export type ConvertedActivityItem = {
  participantId: string;
  subjectType: 'proposal' | 'receipt';
  subjectId: string;
  displayName: string;
  item: string;
  status: string;
  currentVersion: number;
  totalCents: number | null;
  yourShareCents: number | null;
  convertedAt: string;
};

function formatConvertedDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return 'Unknown date';
  return date.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

// Deterministic warm pastel for the account avatar, derived from the user id so
// the same person keeps the same colour. Decorative only; the avatar stays
// aria-hidden. (Group-list avatars don't use this yet.)
const AVATAR_TINTS = ['#f4e3c7', '#e7dcf0', '#d9e7dd', '#f1d9d9', '#dbe3ef', '#efe4cf'];

export function avatarTint(id: string): string {
  let hash = 0;
  for (const char of id) hash = (hash * 31 + char.codePointAt(0)!) >>> 0;
  return AVATAR_TINTS[hash % AVATAR_TINTS.length];
}

export function Account({
  user,
  groups,
  active,
  busy,
  onSignOut,
  onNavigate,
  onUserUpdated,
  onAccountDeleted,
}: {
  user: AccountUser;
  groups: readonly { id: string; name: string }[];
  active: boolean;
  busy: boolean;
  onSignOut: () => void;
  onNavigate: (event: MouseEvent<HTMLAnchorElement>, page: AccountDestination) => void;
  onUserUpdated?: (updated: AccountUser) => void;
  onAccountDeleted?: () => void;
}) {
  const initial = Array.from(user.name.trim())[0]?.toLocaleUpperCase() ?? '';
  const [convertedItems, setConvertedItems] = useState<ConvertedActivityItem[]>([]);
  const [linkedGroups, setLinkedGroups] = useState<Array<{ id: string; name: string }>>([]);
  const [convertedStatus, setConvertedStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const latestActivity = useRef(createLatestOnly());

  useEffect(() => {
    const run = latestActivity.current;
    setConvertedStatus('loading');
    void (async () => {
      try {
        const result = await run(async () => {
          const [response, linkedResponse] = await Promise.all([
            fetch('/api/account/converted-activity', { credentials: 'same-origin' }),
            fetch('/api/group-guest/linked-groups', { credentials: 'same-origin' }),
          ]);
          if (!response.ok) return { ok: false as const };
          const body = await response.json().catch(() => ({})) as { items?: ConvertedActivityItem[] };
          const linked = linkedResponse.ok ? await linkedResponse.json() as { groups: Array<{ id: string; name: string }> } : { groups: [] };
          return { ok: true as const, items: Array.isArray(body.items) ? body.items : [], groups: linked.groups };
        });
        if (!result) return;
        if (!result.ok) {
          setConvertedStatus('error');
          return;
        }
        setConvertedItems(result.items);
        setLinkedGroups(result.groups);
        setConvertedStatus('ready');
      } catch {
        setConvertedStatus('error');
      }
    })();
    return () => {
      run.invalidate();
    };
  }, [user.id]);

  return (
    <section className="account-page space-y-5" aria-labelledby="account-heading">
      <div className="account-overview">
        <span className="account-avatar" aria-hidden="true" style={{ background: avatarTint(user.id) }}>{initial}</span>
        <div className="account-identity">
          <h3 id="account-heading" className="account-name">{user.name}</h3>
          <p className="account-email">{user.email}</p>
        </div>
        <button type="button" className="header-button" disabled={busy} onClick={onSignOut}>Sign out</button>
      </div>

      <div className="account-section space-y-2">
        <p className="prompt-label">Your activity</p>
        <ul className="account-links">
          <li>
            <a className="account-link" href="/groups" onClick={event => onNavigate(event, 'groups')}>
              <span className="account-link-text">
                <span className="account-link-title">Purchase history by group</span>
                <span className="account-link-note">Proposals and splits across your groups</span>
              </span>
              <span className="account-link-chevron" aria-hidden="true">&rsaquo;</span>
            </a>
          </li>
          <li>
            <a className="account-link" href="/" onClick={event => onNavigate(event, 'discover')}>
              <span className="account-link-text">
                <span className="account-link-title">Discover</span>
                <span className="account-link-note">Find products to propose to a group</span>
              </span>
              <span className="account-link-chevron" aria-hidden="true">&rsaquo;</span>
            </a>
          </li>
          <li>
            <a className="account-link" href="/people" onClick={event => onNavigate(event, 'people')}>
              <span className="account-link-text">
                <span className="account-link-title">People</span>
                <span className="account-link-note">Friends and group invitations</span>
              </span>
              <span className="account-link-chevron" aria-hidden="true">&rsaquo;</span>
            </a>
          </li>
        </ul>
      </div>

      {active && <PersonalStats userId={user.id} />}

      {active && <PersonalHistory groups={groups} />}

      <PayoutMethodsPanel userId={user.id} />

      <div className="account-section space-y-2" aria-labelledby="guest-history-heading">
        <p id="guest-history-heading" className="prompt-label">Guest participation history</p>
        {linkedGroups.map(group => <a key={group.id} className="account-link"
          href={'/group-guest?linkedGroup=' + encodeURIComponent(group.id)}>Recurring agreements for {group.name}</a>)}
        <p className="prompt-muted">
          Purchases you joined as a guest and explicitly saved to this account. Saving a purchase does not grant group membership.
        </p>
        {convertedStatus === 'loading' && (
          <p className="prompt-muted">Loading saved guest participation...</p>
        )}
        {convertedStatus === 'error' && (
          <p role="alert" className="prompt-muted">Unable to load saved guest participation right now.</p>
        )}
        {convertedStatus === 'ready' && convertedItems.length === 0 && (
          <p className="prompt-muted">No saved guest participation yet.</p>
        )}
        {convertedStatus === 'ready' && convertedItems.length > 0 && (
          <ul className="account-settings">
            {convertedItems.map(entry => (
              <li key={entry.participantId} className="account-setting">
                <div>
                  <p className="account-setting-title">{entry.item}</p>
                  <p className="prompt-muted">
                    Saved as {entry.displayName} &middot; v{entry.currentVersion} &middot; {formatConvertedDate(entry.convertedAt)}
                    {entry.totalCents !== null ? ` · Total $${formatDollars(entry.totalCents)}` : ''}
                  </p>
                </div>
                <div className="text-right">
                  <p className="account-setting-title">
                    {entry.yourShareCents !== null ? `$${formatDollars(entry.yourShareCents)}` : 'Share TBD'}
                  </p>
                  <span className="account-setting-soon">{entry.status}</span>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>

      <AccountSettingsPanel user={user} onUserUpdated={onUserUpdated} />

      <AccountDataPanel userId={user.id} active={active} onAccountDeleted={onAccountDeleted} />
    </section>
  );
}
