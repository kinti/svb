# v0.3-PROTO — model additions (LOCAL EXPERIMENT, no spec freeze lifted)

Goal: cover the remaining real-world SVG surface — CSS styling, `<text>`,
`<use>`/`<symbol>`, `clipPath`/`mask`/`pattern` — without admitting any
interpretable channel into the format. Status: prototype; SPEC/DESIGN updates
and the Ferrandis gate come AFTER local validation.

## Layout deltas (version byte 3)

- `SHAPE.TEXT = 9` (inside GEOM, style/labels/transforms for free):
  `x sv · y sv · font-size uv · weight u8 (1..9 = 100..900) · anchor u8 (0 start 1 middle 2 end) · family lenpfxUtf8 (≤64 B, norm.) · content lenpfxUtf8 (≤4096 B, norm.)`
- Element byte bits 6/7 (v3 only): HAS_CLIPREF / HAS_MASKREF → `varuint` structure
  index, read after style, before matrix.
- `CHUNK.STRUCT = 0x08`, flag bit 6: `count` × `{ kind u8 (0 clip · 1 mask · 2 pattern) ·
  [pattern: w uv · h uv · units u8] · elemCount · elements (flat — INV-13 extends) }`.
- Extended paint (pattern fills): `styleIndex == VARUINT_MAX` sentinel (v3 only) →
  `paintType u8 (0 pattern) · paintIdx varuint · styleEntry` (fill field ignored).
- Encoder writes version 2 when no v3 feature is used — simple icons stay
  byte-identical; version 3 only when text/structs/refs appear.

## What enters the format vs what resolves at encode time

- **CSS never enters.** `<style>` and `style=""` are resolved statically at
  encode (simple selectors: tag/class/id/compound; source order; CSS beats
  presentation attrs, inline style beats CSS). Unresolvable rules (pseudo,
  media, combinators, var/calc) → warning + dropped (visible, never silent).
- **Text is data**: fixed grammar, escaped on emission (INV-17: no string
  bypasses esc(); caps enforced both sides). tspan positioning, italic,
  letter-spacing → warnings (v1 scope).
- **Structures are flat content trees**: referenced by index, integrity checked
  (INV-18), counted into the INV-14 expansion budget.
- **Still out, loudly**: filters, `<image>`, foreignObject/script (never),
  element opacity, tspan/textPath, SMIL.

## Decoder obligations

- Accepts {1,2,3}; version 3 rejected by v2 decoders at the header (refs and
  sentinel bytes cannot desync old readers — the version byte guards layout).
- INV-14 counts structure elements; declared refs must exist (reject).
- esc() on text content and font-family (quotes) — the golden rule extends.
