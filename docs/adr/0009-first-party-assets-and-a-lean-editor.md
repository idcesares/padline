# ADR-0009: First-party fonts and a lean editor chunk

**Status:** accepted (2026-12-21).

## Context

Every page loaded its fonts from Google Fonts. That stylesheet blocked the
first paint on a third-party round trip, sent each visitor's IP address to
Google, and needed two extra hosts in the Content Security Policy. Padline
stores no IP address for reports (ADR-0002); handing every visit to a third
party sits badly with that.

The editor chunk was 628 kB (215 kB gzip). About a third of it came from
`markdown()` in `@codemirror/lang-markdown`, which always bundles HTML, CSS
and JavaScript language support for HTML blocks and their embedded code.

## Decision

- Bundle the fonts from `@fontsource-variable` (Geist, Geist Mono, and
  Bricolage Grotesque with its optical-size axis, as before). They ship as
  hashed `/assets/*` files, and the CSP allows styles and fonts from `self`
  only.
- Build the editor from `markdownLanguage` itself, adding back the parts
  of `markdown()` a visitor uses: the list-continuation keymap and
  paste-a-URL-as-a-link. The browser suite covers both.

## Consequences

- No request leaves the app's origin; first paint no longer waits on
  Google. The Latin font files are the same size, byte for byte, as the
  ones Google served.
- The editor chunk is 443 kB (143 kB gzip), a third smaller.
- Raw HTML inside a pad is no longer colour-highlighted in the editor; it
  shows as plain text. Fenced code blocks were never highlighted by
  language. The preview is unchanged: it never rendered HTML.
- Heading folding (unused: the editor has no fold controls) and HTML tag
  completion (unused: the editor has no autocompletion) go too.
- Cloudflare features that inject third-party scripts into pages (Web
  Analytics, JavaScript detections) are blocked by this CSP. Turn them off
  for the zone, or widen the CSP in a superseding ADR.
