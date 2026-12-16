# WCAG 2.2 Level AA Accessibility Reference

Use this checklist before signing off any UI or user-facing output:

## Perceivable
- [ ] All non-text content (`<img>`, `<svg>` icons) has meaningful `alt` text or `aria-hidden="true"` when decorative.
- [ ] Color contrast is at least **4.5:1** for normal text and **3:1** for large text (18pt+ or 14pt+ bold) and UI components.
- [ ] Information is never conveyed by color alone (pair with text, icons, or patterns).

## Operable
- [ ] Full keyboard navigation works (`Tab`, `Shift+Tab`, `Enter`, `Space`, `Escape`, Arrow keys).
- [ ] Focus order is logical and focus indicators are clearly visible (`:focus-visible`).
- [ ] No keyboard traps; modals trap focus intentionally and return focus on close.
- [ ] Target size for interactive controls is at least **24x24 CSS px** (WCAG 2.2 SC 2.5.8).

## Understandable
- [ ] Every form input has an explicit `<label>` (`for`/`id` or wrapping).
- [ ] Error messages identify the field, explain what is wrong, and suggest how to fix it.
- [ ] `<html lang="...">` is set accurately.

## Robust
- [ ] Valid semantic HTML first (`<button>`, `<a>`, `<nav>`, `<main>`, `<header>`).
- [ ] ARIA attributes (`aria-expanded`, `aria-live`, `aria-invalid`) stay synchronized with component state.
