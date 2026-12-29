# Changelog

All notable changes to the SVB format and reference implementation.

The format itself is versioned by its header version byte; releases here document both format changes and implementation fixes. v1 files remain valid for all later decoders.

## [Unreleased]

### 0.3.1 candidate

- Compose translated and rotated instances with their template transforms.
  Avoid sharing unsupported paint, clipping, masking or singular transforms.
- Preserve offsets from nonzero viewBox origins in repeated shapes. Thanks
  to @bairorb for the report, fix and regression tests in PR #4.
- Parse adjacent SVG arc flags and reflect control points within the same
  curve family. Preserve path coordinate precision and deferred paint alpha.
- Preserve paired element labels, direct aria-label values and text transforms.
  Separate file conformance from accessible naming and check label indices.
- Keep caller buffers intact across validation and asynchronous decoding.
  Report malformed headers and chunks through structured diagnostics.
- Align CLI metadata with package version and accept --scale before paths.
  Pass through non-200 responses in both service workers.
- Add a visual corpus check and portable conformance checks. No wire format
  change. Re-encode original SVGs if a previous encoder discarded geometry.

## [0.3.0] — 2026-12-22

### Added — the "all kinds of SVGs" release (version byte `3`)

Files without v0.3 features remain byte-identical v2 files; v1/v2 files stay valid for v0.3 decoders (version discipline).

- **STRUCT chunk (0x08)** — `clipPath` / `mask` / `pattern` as flat content trees, referenced from the element byte (bits 6–7); pattern paint via the extended-paint sentinel. INV-18 (reference integrity), content counted in INV-14.
- **TEXT shape (type 9)** — real `<text>` as typed data: x/y, size, weight, anchor, family (≤ 64 B), content (≤ 4096 B), escaped on emission — never markup (XSS payload regression test included).
- **ANIM chunk (0x04)** — SMIL as typed data ("not text, not JavaScript"): 16-attribute enum, canvas/element/gradient-stop targets, keyTimes + freeze + additive flags, path morphs with single-structure + temporal deltas. Group `animateTransform` distributes exactly to descendants with `additive="sum"`. Verified playing in a real browser.
- **Deferred `currentColor` paint** — the extended-paint sentinel carries it (paintType 1), so icon sets like Feather/Bootstrap keep their host-page tint with zero loss; stroke chrome (width/caps/join/dash) travels with the static entry.
- **CSS static evaluator v2 (encoder-side; CSS never enters the format)** — selector chains with descendant/child combinators, true specificity, cascade tiers with `!important`, `var()` with inherited custom properties and fallbacks. Pseudo/media/siblings/calc stay out, loudly.
- **`use`/`symbol` ingestion** — href targets expand with transform composition; cycles and missing targets warn; repeats still hit the DEF template pass; rotation instances (`rotate(deg, cx, cy)` = 3 varints).
- **Rotation instances** for rotated template repetitions (3 varints instead of 6 quantized floats).
- **Conformance**: spec §4.3/§6/§9 formalized; single-file round-trip carries all v3 features at once.

### Fixed — findings F-13a…h (Ferrandis-mode self-audit)

- keyTimes count/endpoint/monotonic validation (browsers silently ignore broken animations — now skipped loudly instead of carried dead)
- `currentColor`/`context-*` colors: carried as deferred paint (see above) instead of silent black
- `begin` interactive/non-temporal and negative offsets: warnings + clamping instead of silent auto-start
- quoted multi-word `font-family` survives with escaped quotes
- `repeatCount` cap and unparseable `dur` now warn

### Measured

- Corpus (1,087 production icons, svgo multipass + brotli baseline): median ×0.283, 100% < svgo+brotli — icons now carry their real deferred paint.
- Content ladder (complex + animated files): everything round-trips alive at ×0.33–0.70 of svg+brotli (v0.2 delivered 0% of this content). 91/91 tests.

## [0.2.1] — 2026-09-02 the encoder now reports every feature it does not carry — CSS `<style>`, `<script>`, `clipPath`/`mask`/`filter`/`pattern`/`marker`/`symbol` definitions, and `mask`/`clip-path`/`filter` attributes on container elements. Previously some of these were dropped silently; the ladder test that exposed it is documented in the repository history. No format change.
- **CLI batch mode**: `svb encode <indir/> <outdir/>` converts every `.svg` in a directory with a per-file report (size, warnings) and a summary; `--strict` turns any warning into a non-zero exit for build pipelines. CLI banner and default generator string now track the real version.
- **Conformance vectors**: `vectors/` ships four golden `.svb` files (icon, gradient, negative coordinates, DEF templates) with sources, SHA-256 manifest, and a byte-exactness test — the kernel of a conformance suite for third-party implementations.
- **SPEC Appendix A**: container grammar in ABNF (header, chunk framing, varuint alphabet, emission order).
- **Radamsa fuzzing campaign**: 6,000 mutants from an independent, grammar-agnostic mutator — 0 malformed outputs, 0 hangs, 0 crashes (94.3% clean rejection). Orchestrator with hang detection (`benchmark/radamsa.mjs`), 300-mutant test that runs wherever radamsa is installed, results in SECURITY.md.

### Fixed

- **Demo XSS (found by CodeQL)**: the in-browser validator rendered the uploaded file's name and the binary's a11y strings into `innerHTML` without escaping — a crafted `.svb` could execute markup in the demo page. Reports are now built with DOM APIs and `textContent`. The codec was never affected: `.svb` still cannot carry scripts by design; this was a bug in the demo page's report UI.
- **Demo Service Worker staleness**: the worker's module imports now carry a version query and registration uses `updateViaCache: 'none'`, so visitors with long-cached decoder code stop running stale decode logic; decode failures respond with `Cache-Control: no-store`.

## [0.2.1] — 2026-09-02

### Fixed

- **Encoder crash**: a gradient reference (`fill="url(#g)"`) on a `<g>` container crashed the encoder with a `TypeError` — the container branch of the style walk did not receive the gradient index map. Added round-trip regression test. No format change; files produced by previous encoders are unaffected.

## [0.2.0] — 2026-08-31

### Added

- **DEF chunk (0x06)** — flat templates; instance elements (`shape type 8`) with translate-only or full-matrix placement, SVG `<use>` semantics with MVT-style delta chains between consecutive instances.
- **GRAD chunk (0x07)** — linear and radial gradients, `objectBoundingBox` coordinates quantized to u8 or `userSpaceOnUse` varints, per-stop alpha, optional `gradientTransform`.
- **Style type 3** — fill/stroke as gradient reference (`index << 1 | has-matrix`).
- **Command-run packing** — `(count << 3) | cmd`, in the spirit of Mapbox Vector Tiles.
- **Version byte `2`** for files using v0.2 features; v1 decoders reject cleanly at the header, and v1 files remain valid everywhere.
- Invariants INV-13 (reference integrity, flat templates), INV-14 (expansion budget ≤ 1M emitted elements — the template-bomb guard), INV-15 (strict gradient vocabulary).

### Measured

- Corpus (1,087 production SVGs, svgo multipass + brotli as the production baseline): median ratio ×0.277, svb < svgo+brotli on 100% of files.
- Large repetitive files (former F-12 gap): ×0.064–×0.233 of the SVG+br baseline. Organic illustrations remain conceded to SVG+br — a v0.3 modeling problem.

## [0.1.1] — 2026-08-30

### Security hardening (format unchanged, version byte stays `1`)

- EOF guards on all byte readers — reads past the buffer throw instead of returning garbage.
- Declared counts must fit within the remaining bytes (kills the 20-byte → 4 GB OOM proof-of-concept; it now rejects in milliseconds).
- Decompression output cap (64 MB) — kills the ×1029 decompression bomb.
- Encoder input cap (10 MB) and O(n²) attribute parsing fixed.
- SPEC §12 (Security) added as normative text.

## [0.1.0] — 2026-08-30

- First public release: header, chunk container (STYLE / GEOM / A11Y / META), geometric subset, validator, fuzzer, Service Worker polyfill, CLI, benchmark over 1,087 production SVGs (median svb/svg ×0.272 at v0.1).

[0.3.0]: https://github.com/kinti/svb/compare/v0.2.1...v0.3.0
[0.2.1]: https://github.com/kinti/svb/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/kinti/svb/compare/v0.1.1...v0.2.0
[0.1.1]: https://github.com/kinti/svb/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/kinti/svb/releases/tag/v0.1.0
