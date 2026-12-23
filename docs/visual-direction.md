# Visual direction

The interface uses warm ivory, dark brown text and a restrained clay accent. Georgia gives short headings character; system sans-serif keeps controls readable. Controls use consistent modest corners and visible focus, while thin dividers organize the workspace. Member initials add a personal cue without relying on external images. Reduced-motion preferences are respected.

For issue #44, the rendered Muse landing page was inspected on desktop: it uses an open light background, a direct sign-in form and a limited set of controls. The project adapts that clarity rather than its branding, colors or layout. Hinge's site was reachable, but its captured initial render showed only a loading screen; no claim about its rendered design is made. The warm palette and serif typography are product interpretations of the owner's direction.

Desktop and mobile screenshots were captured locally in `.visual-evidence` with mocked API data covering the signed-out sign-in screen, the signed-in workspace with members and an invitation link, active proposal detail/negotiation, and the revise proposal form with custom shares; none had horizontal overflow. These are local verification artifacts, not product assets. The four-account browser test (`npm run test:e2e`) uses real PostgreSQL and covers invitations, a counteroffer, revised shares and approval.
