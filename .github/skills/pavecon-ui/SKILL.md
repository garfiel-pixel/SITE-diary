---
name: pavecon-ui
description: Use for any new screen, sheet, button or style in the Site Diary app; holds the Pave-Con visual rules and anti-slop checklist.
---

# Pave-Con UI

Existing identity wins: Barlow / Barlow Condensed, measured yellow `#FCE501`, black band, white plate logo, paper form order. Use existing CSS tokens (`var(--accent)`, `var(--band)`, `var(--surface)`, `var(--rule)`, `var(--ink)`, `var(--muted)`, `var(--text)`, `var(--on-accent)`, `var(--on-band)`); no new hard-coded colours, fonts or libraries.

Interaction:

- Buttons first; type only where needed. Primary action is one clear accent button per sheet/screen.
- Touch targets at least 56 px for primary controls (48 px is the test floor); visible text at least 12 px.
- Status is text + icon + colour, never colour alone. Use words (`Low`, `Out`, `OK`, `Variance`) and tabular numerals for quantities.
- Sheets use `SheetWrap` (focus trap, Escape, Back closes). Every input has a label or `aria-label`. Empty states say what to do next.
- Motion serves meaning only (sheet open/close, state change). Respect `prefers-reduced-motion`; no GSAP, parallax or scroll-jacking.
- No layout shift; run axe (WCAG 2.2 AA) and the 56 px target checks on new screens.

Anti-slop checklist (gate G21):

- [ ] No nested cards; use spacing, dividers and section headings.
- [ ] No repeated identical card grids where a list or table is clearer.
- [ ] No gradient text, glass blur, decorative hero or dashboard-of-cards wallpaper.
- [ ] One primary action per sheet; no fake stats or filler labels; plain verbs on buttons.
- [ ] No new fonts or colours; no motion outside sheets/toasts; status not colour-only.
- [ ] Touch targets >= 56 px; reduced-motion path present.

External design skills (`Leonxlnx/taste-skill`, `pbakaus/impeccable`) are optional audit references only: pin a version, do not add them as dependencies, and do not let a generator swap the brand.
