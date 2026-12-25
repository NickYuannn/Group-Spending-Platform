import { type MouseEvent } from 'react';

export type AccountUser = { id: string; name: string; email: string };

export type AccountDestination = 'groups' | 'discover' | 'people';

// Deterministic warm pastel for the account avatar, derived from the user id so
// the same person keeps the same colour. Decorative only; the avatar stays
// aria-hidden. (Group-list avatars don't use this yet.)
const AVATAR_TINTS = ['#f4e3c7', '#e7dcf0', '#d9e7dd', '#f1d9d9', '#dbe3ef', '#efe4cf'];

export function avatarTint(id: string): string {
  let hash = 0;
  for (const char of id) hash = (hash * 31 + char.codePointAt(0)!) >>> 0;
  return AVATAR_TINTS[hash % AVATAR_TINTS.length];
}

/**
 * Personal account workspace: identity, sign-out and signposting to the user's
 * own activity. It deliberately shows no invented spending totals or balances;
 * purchase and spending detail live on the group views until dedicated personal
 * summaries land, so this page links there instead of restating numbers.
 */
export function Account({
  user,
  busy,
  onSignOut,
  onNavigate,
}: {
  user: AccountUser;
  busy: boolean;
  onSignOut: () => void;
  onNavigate: (event: MouseEvent<HTMLAnchorElement>, page: AccountDestination) => void;
}) {
  const initial = Array.from(user.name.trim())[0]?.toLocaleUpperCase() ?? '';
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
                <span className="account-link-title">Purchase history</span>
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

      <div className="account-section account-section-muted space-y-2">
        <p className="prompt-label">Settings</p>
        <ul className="account-settings">
          <li className="account-setting">
            <div>
              <p className="account-setting-title">Spending summary</p>
              <p className="prompt-muted">Personal spending totals and split breakdowns.</p>
            </div>
            <span className="account-setting-soon">Coming soon</span>
          </li>
          <li className="account-setting">
            <div>
              <p className="account-setting-title">Account settings</p>
              <p className="prompt-muted">Profile details and notification preferences.</p>
            </div>
            <span className="account-setting-soon">Coming soon</span>
          </li>
        </ul>
      </div>
    </section>
  );
}
