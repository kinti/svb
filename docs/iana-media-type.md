# IANA media type registration — `image/svb`

Draft application per [RFC 6838](https://www.rfc-editor.org/rfc/rfc6838).
**This document is the envelope; the template below is what gets emailed.**

## Procedure (what actually happens)

1. This template is emailed by the format author (change controller) to
   **iana@iana.org**, cc **ietf-types@ietf.org** (public list — the designated
   media type reviewer and the community comment there).
2. The IETF designated media types expert reviews it and may ask questions on
   the list (expect 1–4 rounds, typically about the security section and spec
   stability).
3. On approval IANA creates the registry entry.

## Tree decision — `image/svb` (standards tree) vs `image/vnd.svb` (vendor tree)

- The **standards tree** entry is what an image format wants. Public
  specifications with a named change controller have been registered there via
  the designated-expert review path (precedent: `image/avif`, ISO spec,
  AOMedia as change controller).
- The designated expert may require, for the standards tree, an IETF-published
  reference (informational RFC). If that is demanded, the fallback is
  **`image/vnd.svb`** in the vendor tree (same template, subtype prefixed
  `vnd.`, same spec) with migration later — media types can be updated by the
  change controller.
- Both trees cost nothing. No membership, no consortium.

## Preconditions before sending (checklist)

- [ ] **v0.3.0 released and tagged** — the "published specification" URL must
      point at a frozen tag, not a moving branch:
      `https://github.com/kinti/svb/releases/tag/v0.3.0`
      and the spec itself:
      `https://github.com/kinti/svb/blob/v0.3.0/SPEC.md`
- [ ] SPEC.md covers the full wire format (v0.3 features: STRUCT, ANIM, TEXT
      shape, rotation instances, currentColor sentinel) — sections written from
      DESIGN-v03-PROTO before merge
- [ ] SECURITY.md / SPEC §12 current (radamsa campaign, hardening history)
- [ ] Sent from **jquintana@gmail.com** (the change controller — not a third
      party)

---

## IANA registration template (email body)

    Type name: image

    Subtype name:  svb

    Required parameters:  N/A

    Optional parameters:  N/A

    Encoding considerations:  binary

    Security considerations:
       SVB is a binary container for vector geometry. By design it carries no
       executable content: the grammar has no script, style, event-handler or
       foreignObject channel, so a conforming decoder cannot render markup or
       execute code from an SVB file. `currentColor` strokes/fills are
       deferred paint resolved by the host page's CSS 'color' property, and
       carry no data.

       The format's primary threat is hostile-file robustness. The published
       specification (§12 Security) makes the following normative for
       conforming decoders: reads beyond the buffer throw (no silent garbage);
       every declared count must fit within the remaining bytes; DEFLATE
       decompression is capped (64 MB output) to bound decompression bombs;
       template/structure expansion is budgeted (<= 1,000,000 emitted
       elements) to bound expansion bombs; morph structures with illegal
       commands are rejected. Unknown chunk types must be skipped without
       interpretation (forward compatibility), which also bounds the blast
       radius of unknown data.

       The reference implementation is memory-safe JavaScript, is covered by a
       deterministic mutation test suite and by an independent radamsa fuzzing
       campaign (6,000 mutants: 0 malformed outputs, 0 hangs, 0 crashes), and
       rejects the documented hostile-file proofs of concept in milliseconds.
       Hardening history and the threat model are part of the published
       specification and the repository's SECURITY.md.

       Files carry a version byte; decoders reject versions they do not
       implement and skip unknown chunk types, so files are forward- and
       backward-compatible by grammar, not by convention.

    Interoperability considerations:
       The version byte gates grammar: version 1 (base geometry), version 2
       (templates/instances, gradients, command-run packing) and version 3
       (structures, text, deferred paint, animations). Files written with a
       lower version than a decoder supports remain decodable, and decoders
       reject unsupported versions at the header before any parsing, so
       misinterpretation is impossible rather than merely unlikely. v0.1/v0.2
       files remain valid for v0.3 decoders.

       Coordinates are quantized to a declared fixed-point scale (default
       1/64, declared in the header); this is a documented lossy-precision
       contract, not an interoperability hazard. Arc rotations are quantized
       to whole degrees. Text content and font-family strings are length-
       capped (4096 / 64 bytes) and escaped on emission.

       The reference codec's decoded output is standard SVG consumable by any
       conforming SVG renderer; no SVB-specific renderer is required.

    Published specification:
       https://github.com/kinti/svb/blob/v0.3.0/SPEC.md
       (repository: https://github.com/kinti/svb — MIT licensed; includes
       conformance test vectors, validator, and a hostile-file regression
       suite)

    Applications that use this media type:
       Reference codec and CLI (encoder, decoder, validator, batch converter);
       a Service Worker polyfill that decodes image/svb on the fly so
       <img src="file.svb"> renders in any current browser; conformance test
       vectors for third-party implementations. Any web application serving
       vector graphics (icons, logos, illustrations, diagrams, animated
       vector content) can use it wherever SVG is used today but a smaller,
       structurally safer wire format is preferred.

    Fragment identifier considerations:  N/A

    Restrictions on usage:  none

    Provisional registration:  no

    (This registration is in the standards tree; the author is the change
    controller. If the designated expert requires an IETF-published
    reference for the standards tree, the author will register image/
    vnd.svb in the vendor tree as an interim step and migrate when an
    informational RFC exists.)

    File extension(s):  .svb

    Macintosh file type code(s):  none

    Person & email address to contact for further information:
       Jesús Quintana <jquintana@gmail.com>
       https://github.com/kinti/svb

    Intended usage:  COMMON

    Restrictions on usage:  N/A — see "Restrictions on usage" above (none)

    Author:  Jesús Quintana <jquintana@gmail.com>

    Change controller:  Jesús Quintana <jquintana@gmail.com>
       (future updates to this registration are made through the same
       address; the specification repository is the canonical reference)

    Note to reviewer:
       The name "SVB" (Scalable Vector Binary) has no existing IANA
       registration and no conflict is known in the image/ tree. The format
       has been publicly developed since 2026-08-29 with all history on the
       public repository.

---

## After registration

- Add the registry link to README (badges row + Publication path section)
- Record the media type in SPEC.md §"Publication path"
- The Change Controller line means: any spec change that alters the media
  type's meaning goes through jquintana@gmail.com — i.e., through you, forever
- Optional follow-up (free, bigger reach): an IETF **informational
  internet-draft** referencing the spec (the brotli precedent, RFC 7932) —
  this is also what would unlock the standards-tree conversation at scale
