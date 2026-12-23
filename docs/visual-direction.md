# Visual direction

The interface adapts an editorial, prompt-card aesthetic: a crisp warm-white canvas (`#f9f7f4`), pure white prompt cards separated by hairline borders (`#e5e0dc`), near-black ink (`#1a1715`) headings and primary actions, muted stone secondary copy (`#665f5b`), and a single restrained **deep plum** accent (`#5c2d52`) replacing the earlier clay accent. Georgia gives short headings editorial character; system sans-serif keeps controls crisp and readable. No gradients, glassmorphism, or decorative emoji are used. Member initials add a personal cue without relying on external images. Reduced-motion preferences are respected.

Top-level navigation uses three distinct tabs (**Groups**, **Discover**, **People**) with minimal inline-SVG outline icons and an active plum underline indicator. Opening a proposal renders a dedicated **Split View** with focused prompt cards (*The cut* with a pure-SVG donut/pie chart and exact `$`/`%` legend, *Who's willing to split?*, *Where it's from*, and *Your decision*).

For issue #44, the rendered Muse landing page was inspected on desktop (open light background, direct sign-in form, limited controls). Hinge's site was reachable, though its initial render showed only a loading screen; the prompt-card editorial layout and deep plum palette are product interpretations inspired by Hinge's design direction rather than copying its branding or assets.

Desktop and mobile screenshots are captured locally via Playwright (zero cost) to verify hierarchy, contrast, pie-chart legibility, and zero horizontal overflow.
