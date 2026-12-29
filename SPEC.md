# SVB — Scalable Vector Binary

**Specification v0.2** · 2026-08-31
*A binary vector-graphics format for the web: binary size, with accessibility and progressive rendering as first-class citizens.*

---

## 1. Goals and non-goals

**Goals**

1. **Size**: drastically reduce real-world SVG (icons, illustrations, logos) even *before* transport compression. Coordinate data is the bulk of an optimized SVG; as text it costs 3–8 bytes per number, here 1–2.
2. **Progressive by design**: a chunk container; a renderer can paint with the first chunks and refine with later ones. A v1 decoder ignores chunks it doesn't know.
3. **Mandatory, verifiable accessibility**: the accessible name and description live in their own chunk, with a fixed position in the grammar. A validator can require it; an auditor can certify it. In SVG these are optional attributes that almost nobody ships.
4. **Declarative animation without SMIL** (reserved): a dedicated chunk — not text, not JavaScript.
5. **Renderer-agnostic**: the format describes geometry and style; how it is painted (DOM→SVG, canvas, WebGL, native) is outside this specification.

**Non-goals in v0.1**

- Replacing 100% of SVG 1.1. The target subset covers ~90% of real web usage: `g`, `path`, `rect`, `circle`, `ellipse`, `line`, `polyline`, `polygon` with solid fill, stroke and transforms. Out of scope for now (documented): gradients, filters, `<text>`, `<use>/<defs>`, `<image>`, embedded CSS, clip/mask.
- Being a consortium standard. v0.1 is an open specification with a reference implementation; the standardization route is decided by adoption, not in advance.

**Precedents**: TinyVG proved a binary SVG subset can weigh ~39% of the original — but it targets embedded systems (no animation, no accessibility, no web runtime). SVB targets the web: a Service Worker as universal polyfill, an accessibility chunk, progressive rendering and reserved animation. JPEG XL is the precedent of technical success with hard political adoption; Lottie and Rive, that of "format + own runtime" without asking browsers for permission.

## 2. Conventions

- All integers are **little-endian** except varints, which are byte-wise.
- **varuint**: unsigned integer in LEB128 (7 bits per byte, high bit = continuation).
- **varint**: signed integer zigzag-encoded (`n ≥ 0 → 2n`, `n < 0 → −2n−1`), then stored as varuint.
- **fixed**: a coordinate value quantized as `round(value × coord_scale)`, stored as varuint (absolute) or varint (delta). `coord_scale` travels in the file header (e.g. `64` ≈ 2 decimals; `256` ≈ subpixel). As in SVG, the canvas is unitless.
- String lengths: `varuint` + UTF-8.
- Fields marked *reserved* must be written as 0 and ignored when read.

## 3. File header

The initial bytes of the file, never compressed:

| Field       | Type    | Value                                                 |
|-------------|---------|-------------------------------------------------------|
| magic       | 3 bytes | `53 56 42` (`"SVB"`)                                  |
| version     | u8      | `1` = v0.1 grammar · `2` = adds DEF/GRAD chunks, instance elements and command-run packing
                · `3` = adds STRUCT chunk, text shape, structure/paint references, rotation instances, ANIM chunk (§4.3, §6, §9) |
| flags       | u8      | see table                                             |
| width       | varuint | canvas width in user units (≤ 65535)                  |
| height      | varuint | canvas height                                         |
| coord_scale | varuint | coordinate quantization factor                        |

**flags**

| bit | name          | meaning                                                                |
|-----|---------------|------------------------------------------------------------------------|
| 0   | COMPRESSED    | the chunk stream is DEFLATE-compressed (raw, no zlib header)           |
| 1   | HAS_A11Y      | an A11Y chunk exists                                                   |
| 2   | HAS_ANIMATION | an ANIM chunk exists (v0.3)                                            |
| 3   | HAS_STYLE     | a STYLE chunk exists                                                   |
| 4   | HAS_DEF       | a DEF (templates) chunk exists                                         |
| 5   | HAS_GRAD      | a GRAD (gradients) chunk exists                                        |
| 6   | HAS_STRUCT    | a STRUCT chunk exists (v0.3)                                           |
| 7   | —             | reserved, 0                                                            |

## 4. Chunk container

After the header (and, if applicable, decompressing the rest of the file), the file is a sequence:

```
chunk  =  tag:u8  size:varuint  body[size]
```

| tag    | chunk | mandatory | content                                        |
|--------|-------|-----------|------------------------------------------------|
| `0x01` | STYLE | no        | table of shared styles                         |
| `0x02` | GEOM  | yes, once | ordered list of elements                       |
| `0x03` | A11Y  | no (flag) | accessible name/description                    |
| `0x04` | ANIM  | no (flag) | declarative animation, typed data (v0.3, §9)   |
| `0x05` | META  | no        | metadata (generator, license…)                 |
| `0x06` | DEF   | no (flag) | templates + instances (v0.2 repetition)        |
| `0x07` | GRAD  | no (flag) | gradient definitions (v0.2)                    |
| `0x08` | STRUCT| no (flag) | clipPath / mask / pattern content trees (v0.3, §4.3) |
| rest   | EXT   | no        | **must be skipped** by reading `size` → forward compat |

Rules: a conforming decoder must be able to skip any unknown chunk without blocking rendering. Progressive rendering (v0.2) will exploit this property by ordering chunks from "renderable base" to "refinement".

### 4.1 DEF chunk (0x06) — templates and instances (v0.2)

Repetition model: a template stores a shape once; instances reference it from the GEOM element stream with a translate-only offset (SVG `<use x y>` semantics) or a full matrix. Effective geometry = instance transform ∘ template element transforms ∘ template points. Templates are **flat** — a template cannot contain instances — so expansion is a bounded loop and reference cycles are impossible by grammar (INV-13). The total emitted element count must respect the expansion budget of §12 (INV-14).

```
tmpl_count: varuint
template ×tmpl_count:
  tmpl_id: varuint          (unique — normative: duplicates rejected)
  elem_count: varuint
  element ×elem_count       (identical encoding to GEOM elements;
                             instances forbidden inside templates — normative)
instance (inside GEOM): elem_byte shape type 8, then:
  tmpl_id: varuint
  inst_byte: u8             bit0: 0 translate-only · 1 full matrix; bits 1–7 reserved, 0 in v0.2 (see §6 for v0.3)
  translate-only → dx, dy: varint fixed (deltas, see below)
  full matrix    → 6 × varint fixed (instance transform, pre-multiplied)
```

For translate-only instances, start the offset at `(0, 0)` at the beginning of the file. Add each signed delta pair to the previous offset in fixed-point units, then divide by `coord_scale` to obtain the translation. This accumulator is shared across template IDs. Other elements, full-matrix instances and rotation instances leave it unchanged.

Instances use the template's internal styles; they carry no style reference of their own. Expanded element count must respect the §12 budget.

### 4.2 GRAD chunk (0x07) — gradients (v0.2)

Linear and radial gradients; stops carry RGB plus optional per-gradient alpha. Style entries reference gradients by index (STYLE type 3).

```
grad_count: varuint
gradient ×grad_count:
  type: u8      0 linear · 1 radial                            (normative: else reject)
  units: u8     0 objectBoundingBox · 1 userSpaceOnUse         (normative: else reject)
  spread: u8    0 pad                                          (normative: else reject)
  flags: u8     bit0 gradientTransform present · bit1 stops carry alpha
  [ gradientTransform: 6 × varint ]                            if bit0
  coords:  linear → 4 × u8 (objectBoundingBox)   |  radial → 3 × u8
           linear → 4 × varint fixed (userSpace) |  radial → 3 × varint fixed
  stop_count: varuint                                           (normative: ≥ 1, else reject)
  stop ×stop_count:
    offset: u8 (0–255 → 0–1) · color: R,G,B · [alpha: u8 if stops-carry-alpha]
```

### 4.3 STRUCT chunk (0x08) — clipPath / mask / pattern (v0.3)

Referenced decoration structures: each entry is a flat content tree that the
decoder re-emits inside `<defs>` as `<clipPath id="svbc{i}">`,
`<mask id="svbm{i}">` or `<pattern id="svbp{i}" …>` (index `{i}` = position in
this chunk). Elements reference structures from the element byte (§6).

```
struct_count: varuint
struct ×struct_count:
  kind: u8            0 clipPath · 1 mask · 2 pattern    (normative: > 2 reject)
  if kind = 2 (pattern):
    tile_width:  varuint fixed
    tile_height: varuint fixed
    units: u8    0 objectBoundingBox · 1 userSpaceOnUse (normative: > 1 reject)
  elem_count: varuint
  element ×elem_count (identical encoding to GEOM elements;
                       instances forbidden inside structures — normative, INV-13;
                       the reference encoder emits no clip/mask references here)
```

Normative integrity (INV-18): a clip reference must target a structure of kind
0, a mask reference kind 1, a pattern paint kind 2; references to nonexistent or
wrong-kind structures are rejected. Structure content counts toward the §12
expansion budget (INV-14): every structure emits its content exactly once.
Unreferenced structures are permitted (they render nothing, matching SVG
semantics for unreferenced `<defs>` content).

## 5. STYLE chunk (0x01)

An indexed style table; elements reference an entry by index. Interning repeated styles (e.g. a brand color in an icon) is one of the wins over SVG.

```
count: varuint
entry ×count:
  style_byte: u8
      bit 0–1  fill:    0 none · 1 color · 2 color+alpha · 3 gradient ref (v0.2)
      bit 2–3  stroke:  0 none · 1 color · 2 color+alpha · 3 gradient ref (v0.2)
      bit 4    has stroke-width
      bit 5    has caps/join byte
      bit 6    has dash array
      bit 7    evenodd fill-rule (0 = nonzero)
  [ fill:  R,G,B (u8×3) ]              if fill = 1 or 2
  [ fill alpha: u8 ]                   if fill = 2
  [ fill grad-ref: varuint ]           if fill = 3 (bit0: gradient-matrix follows;
                                                  bits ≥1: gradient index)
  [ stroke: R,G,B (u8×3) ]             if stroke = 1 or 2
  [ stroke alpha: u8 ]                 if stroke = 2
  [ stroke grad-ref: varuint ]         if stroke = 3 (same encoding)
  [ stroke-width: varuint fixed ]      if bit 4
  [ caps/join: u8 ]                    if bit 5   (low nibble: cap 0 butt · 1 round · 2 square;
                                                    high nibble: join 0 miter · 1 round · 2 bevel)
  [ dash: n:varuint, n × varuint fixed ] if bit 6
```

## 6. GEOM chunk (0x02)

Elements in **document order** (paint order and reading order).

```
count: varuint
element ×count:
  elem_byte: u8
      bit 0–3  shape: 1 rect · 2 circle · 3 ellipse · 4 line · 5 polyline · 6 polygon · 7 path · 8 instance (v0.2)
                      · 9 text (v0.3)
      bit 4    has transform: 6 × varint fixed matrix (SVG matrix(a,b,c,d,e,f) order)
      bit 5    inline style (same encoding as a STYLE entry, in place)
      bit 6    has clip reference: varuint structure index (v0.3, kind 0, §4.3)
      bit 7    has mask reference:  varuint structure index (v0.3, kind 1, §4.3)
  [ extended paint ]           if style_index = VARUINT_MAX (v0.3, see below)
  [ style_index: varuint ]     if bit 5 = 0 and no extended paint
  [ inline style entry ]       if bit 5 = 1
  [ clip_ref: varuint ]        if bit 6
  [ mask_ref: varuint ]        if bit 7
  [ matrix a,b,c,d,e,f ]       if bit 4
  shape data (absolute positions → signed **varint**; sizes and radii → **varuint**):
    rect      x:varint, y:varint, w:varuint, h:varuint, rx:varuint, ry:varuint
    circle    cx:varint, cy:varint, r:varuint
    ellipse   cx:varint, cy:varint, rx:varuint, ry:varuint
    line      x1, y1, x2, y2 (varint ×4)
    polyline  count:varuint, x0:varint, y0:varint, then (count−1) varint delta pairs
    polygon   identical to polyline
    path (version 1)      cmd_count: varuint, followed by commands:
                cmd_byte: bits 0–2 → 0 M · 1 L · 2 C · 3 Q · 4 A · 5 Z ; bits 3–7 reserved, 0
                  M · L → 1 point
                  C     → 3 points
                  Q     → 2 points
                  A     → rx:varuint, ry:varuint, rot:varint (degrees, integer),
                           flags:u8 (bit0 large-arc, bit1 sweep), end point
                  Z     → nothing
    path (version 2)      run_count: varuint, then per run:
                run: varuint = (count << 3) | cmd     with cmd ∈ {M,L,C,Q,A,Z}, count ≥ 1
                followed by count × command data (same layout as above)
    text (v0.3)       x:varint, y:varint, font_size:varuint,
                      weight:u8 (1–9 → 100–900; normative: outside 1–9 reject),
                      anchor:u8 (0 start · 1 middle · 2 end; normative: > 2 reject),
                      font_family: lenpfx-utf8 (normative: > 64 bytes reject),
                      content: lenpfx-utf8 (normative: > 4096 bytes reject)
    instance (v0.2)       tmpl_id:varuint,
                          inst_byte:u8 (0 translate-only · 1 full matrix · 2 rotation, v0.3;
                          normative for readers: 2 requires version 3),
                          translate-only → dx,dy:varint fixed (deltas as in §4.1);
                          full matrix → 6 × varint fixed;
                          rotation (v0.3) → deg:varint (normative: 0 reject),
                          center_x, center_y: varint fixed
                          (emitted as SVG transform="rotate(deg cx cy)")
```

**Extended paint sentinel (v0.3)**: an element whose paint is deferred carries
`style_index = VARUINT_MAX` (2⁴⁹−1) followed by:

```
paint_type: u8     0 pattern — pattern_index: varuint → STRUCT kind 2 (normative: must exist, §4.3)
                   1 currentColor — mask: u8 (bit0 fill · bit1 stroke; normative: 0 or > 3 reject)
                   other values reject (normative)
style entry        inline STYLE entry (fill/stroke in it are ignored when masked)
```

The decoder substitutes `fill="url(#svbp{n})"` for a pattern paint and
`fill/stroke="currentColor"` for the deferred paint, then applies the remaining
fields of the style entry (opacity, stroke width/caps/join/dash). This is how
`currentColor` is carried: it is **deferred paint** — the host page's CSS
`color` property keeps controlling the tint exactly as with the original SVG.
On emission, strings are escaped and never interpreted (INV-17); no element
carries classes, stylesheets or scripts.

**Point encoding in `path`**: the first `M` of each path is absolute (two signed varints — negative coordinates are legal). Every subsequent point is stored as a **zigzag delta from the pen** (the current position after the previous point), regardless of the command. This delta encoding is the main source of savings: for contiguous coordinates, deltas fit in 1 byte where SVG spends 6–10 characters.

**Normalization in the encoder**: `S→C`, `T→Q`, `H/V→L`, relative→absolute before quantization. The decoder only implements the 6 canonical commands.

**Instance elements (v0.2)**: an instance references a DEF template and carries a translate-only offset (SVG `<use x y>` semantics) or a full matrix. Effective geometry = instance transform ∘ template element transforms ∘ template points. Instances use the template's internal styles and carry no style reference of their own. DEF templates are flat — a template cannot contain instances — so template expansion is a bounded loop and cycles are impossible by grammar (INV-13); the total emitted element count must respect the expansion budget of §12 (INV-14).

**viewBox and inheritance**: the encoder "bakes" the root `viewBox` (translation+scale) and the nested transforms of `g` elements into each element's matrix. An element with no effective transform carries no bit 4.

## 7. A11Y chunk (0x03)

A first-class citizen: presence announced by a header flag and a fixed grammar, verifiable without interpreting the geometry.

```
name: lenpfx-utf8          document accessible name (may be "")
desc: lenpfx-utf8          description
labels: count: varuint
  entry ×count:
    elem_index: varuint     element index within GEOM
    name:        lenpfx-utf8
    desc:        lenpfx-utf8
```

Decoder emission rules towards SVG: `name` → `<title>` and `desc` → `<desc>` as the root's first children, plus `role="img"` and labeling where applicable. Per-element labels → a `<title>` child of the element. An encoder must extract this data from the `<title>`, `<desc>` and `aria-label*` present in the source SVG.

**Format rule**: a conforming SVB file must declare the HAS_A11Y flag. Omitting it is valid but flagged "non-a11y-conformant" by validators (basis for later audit/certification).

## 8. META chunk (0x05)

`generator: lenpfx-utf8` — informative string, ignorable. Reserved for license and authorship in v0.2.

## 9. ANIM chunk (0x04) — declarative animation (v0.3)

SMIL animation carried as **typed data**: bounded counts, fixed field order,
no strings beyond the path-morph commands. This is the §1.4 promise made
normative — "not text, not JavaScript". On emission the decoder reconstructs
standard SMIL (`<animate>`, `<animateTransform>`), which renders in any
conforming SVG renderer without scripts.

```
anim_count: varuint
entry ×anim_count:
  target: varuint    0 = canvas (root transform group)
                     attr 2 → gradient stop index (0-based, GRAD order, §4.2)
                     otherwise → element index + 1 (§6 order; normative: must exist)
  attr: u8           0 opacity · 1 fill RGB · 2 stop-color RGB · 3 r · 4 cx · 5 cy
                     6 x · 7 y · 8 width · 9 height · 10 stroke-dashoffset
                     11 rotate · 12 translate · 13 scale · 14 d (path morph) · 15 stroke RGB
                     (normative: > 15 reject)
  dur: varuint       milliseconds
  begin: varuint     milliseconds (0 = document begin)
  repeat: u8         0 once · 1 indefinite · n ≥ 2 → repeat n−1 times
  flags: u8          bit0 keyTimes present · bit1 freeze (fill="freeze") ·
                     bit2 additive (additive="sum") · bits 3–7 reserved, 0
  value_count: varuint                                   (normative: > 1024 reject)
  keyTimes: value_count × u8 (0–255 fraction)            if bit0
  values:
    scalar (0, 3–10)   value_count × varint fixed
    RGB (1, 2, 15)     value_count × R,G,B (3 × u8)
    rotate (11)        value_count × deg:varint, cx:varint fixed, cy:varint fixed
    translate (12)     value_count × x,y varint fixed pairs
    scale (13)         value_count × s:varint fixed (uniform)
    morph (14)         segs_per_kf: varuint (normative: > 4096 reject),
                       cmd ×segs_per_kf: u8 ∈ {M,L,C,Q,Z} (normative: others reject),
                       then per keyframe × per segment: point-pair varint deltas
                       (first keyframe absolute; later keyframes delta against the
                       SAME segment of the previous keyframe; point count per
                       command: M 1 · L 1 · C 3 · Q 2 · Z 0)
```

Normative reader rules: an entry whose target does not exist, whose pattern/
stop index is out of range (attr 2), or whose keyTimes count differs from
value_count is rejected. Encoders must skip such animations loudly rather than
emit dead entries.

**Group distribution**: an `animateTransform` declared on a container rotates/
translates/scales every descendant rigidly about the declared center, so the
encoder distributes it to each child as an independent entry with
`additive = sum` — composing with the children's existing transforms without a
group construct (groups are baked, §6).

**Emission**: `values` are rendered as SMIL `values="…"` lists (numbers at the
declared fixed-point precision, colors as hex, morphs as path data),
`dur`/`begin` in seconds, `repeatCount` per the repeat byte, `fill="freeze"`
and `additive="sum"` per the flag bits. Canvas entries (target 0) wrap the
decoded content in a single `<g>` carrying the emitted animation.

## 10. Media type and registration

- `image/svb` — IANA media type registration in progress per RFC 6838 (draft application: [`docs/iana-media-type.md`](docs/iana-media-type.md); fallback during review: `image/vnd.svb`). Until registered, `image/x-svb` is used informally.
- Target: `image/svb` in the IANA media type registry (expert review, RFC 6838), with this specification as reference.

## 11. Conformance

A conforming **encoder** emits a valid header, at least one GEOM chunk, chunks in the emission order of §4 (STYLE, DEF, GRAD, STRUCT, ANIM, GEOM, A11Y, META — decoders must not depend on the order), and no bytes outside chunks. A conforming **decoder** accepts any v1, v2 or v3 file, ignores unknown chunks, and renders the GEOM+STYLE subset; A11Y support is mandatory for the "accessible SVB" seal. Version-3 constructs (STRUCT/ANIM/text/structure references/rotation instances/extended paint) require the version byte to be 3; a decoder that cannot render them MUST reject such files cleanly at the header instead of misparsing (version discipline) — this is what makes the v3-only element bits and paint sentinel safe: an old decoder never reaches the bytes they occupy.

Encoder obligations common to all versions: every feature the encoder drops or replaces MUST be reported as a warning (warn-all); animations whose `keyTimes` count differs from their value count, or whose keyTimes are not monotonic 0…1, MUST be skipped loudly rather than emitted (browsers ignore such animations, so carrying them would be a silent loss).

## 12. Security

The format cannot carry executable code: there is no executable chunk type, and conforming decoders emit geometry and escaped text only.

Hardening rules, **normative for implementations**:

- Readers MUST fail on any read past the end of the buffer. Silent zero-fill on out-of-range reads is non-conforming.
- A declared count or size (chunk sizes, element counts, path command counts, array lengths) MUST be rejected when it exceeds the bytes remaining in the file. Hostile files must fail in bounded time, not be allocated into memory.
- Implementations SHOULD cap the decompressed payload size (recommended: 64 MB) and SHOULD cap accepted encoder input size.
- Rationale: without these rules, a ~20-byte file declaring 134 million path commands exhausts gigabytes of heap; with them, it is rejected in microseconds.

## 13. History

- **v0.3 (2026-12-22)** — coverage release (version byte `3`; v1/v2 files remain valid; files without v0.3 features stay byte-identical v2): STRUCT chunk (§4.3 — clipPath/mask/pattern as flat content trees with clip/mask references in element-byte bits 6–7), TEXT shape type 9 (typed strings with 64/4096-byte caps, escaped on emission — INV-17), extended-paint sentinel (style_index = VARUINT_MAX → pattern reference or deferred `currentColor` paint with per-field mask), rotation instances (`inst_byte` 2 → rotate(deg cx cy) in 3 varints), ANIM chunk (§9 — SMIL as typed data: 16-attribute enum, keyTimes/freeze/additive flags, path morphs with single-structure + temporal deltas), structural-safety invariants INV-17/INV-18 (string handling, reference integrity) with structure content counted in the INV-14 expansion budget. Encoder: static CSS evaluator (cascaded resolution baked into attributes — CSS never enters the format), `use`/`symbol` ingestion, warn-all drop reporting.

- **v0.2.1 (2026-09-02)** — implementation fix only: gradient references on container elements (`<g fill="url(#g)">`) no longer crash the encoder. No format change; no byte of the container is affected.
- **v0.2 (2026-08-31)** — repetition and gradients release (version byte `2`; v1 files remain valid): DEF chunk (flat templates, translate-only or full-matrix instances — SVG `<use>` semantics), GRAD chunk (linear/radial, OBB-u8 or userSpace coordinates, per-gradient alpha, optional gradientTransform), style fill/stroke type 3 = gradient reference, MVT-style command-run packing (`(count << 3) | cmd`), flags HAS_DEF/HAS_GRAD, invariants INV-13 (reference integrity, flat templates) and INV-14 (expansion budget ≤ 1M emitted elements — the template-bomb guard), strict gradient vocabulary.
- **v0.1.1 (2026-08-30)** — security hardening release: EOF guards on all readers, declared-count bounds, decompression output cap, encoder input cap, quadratic attr parsing fixed; §12 added (normative). Format unchanged: files produced by v0.1 encoders remain valid, version byte stays `1`.
- **v0.1 (2026-08-29)** — first public draft: header, chunk container, STYLE/GEOM/A11Y/META, geometric subset, ANIM reserved.

## Appendix A. Container grammar (ABNF, RFC 5234)

The file-level byte layout. Per-chunk payload layouts are normative in their own sections (§4–§7); a conforming decoder is a one-pass fold over this grammar with the invariants of §12.

```abnf
file         = %x53 %x56 %x42 version flags width height scale *chunk
version      = %x01 / %x02 / %x03     ; grammar level; unknown versions rejected (INV-16)
flags        = u8                     ; bit 0 COMPRESSED · 1 HAS_A11Y · 2 HAS_ANIMATION
                                      ; 3 HAS_STYLE · 4 HAS_DEF · 5 HAS_GRAD · 6 HAS_STRUCT
width        = varuint                ; canvas, integer units
height       = varuint
scale        = varuint                ; fixed-point denominator; > 0 (INV-4)
chunk        = chunk-type chunk-length payload
chunk-type   = u8                     ; 0x01 STYLE · 0x02 GEOM · 0x03 A11Y · 0x04 ANIM
                                      ; 0x05 META · 0x06 DEF · 0x07 GRAD · 0x08 STRUCT
chunk-length = varuint                ; payload octet count — skipping a chunk is
                                      ; arithmetic (pos += n), never parsing
payload      = chunk-lengthOCTET      ; layout per section
varuint      = 0*6 %x80-FF %x00-7F    ; LEB128, at most 7 octets, value < 2^49 (INV-1)
```

Emission order (v0.3 encoders): `STYLE DEF GRAD STRUCT ANIM GEOM A11Y META`. Only GEOM is mandatory; the rest are gated by their flag bits and may be absent. Chunk types unknown to a decoder are skipped via `chunk-length` without interpretation (forward compatibility).
