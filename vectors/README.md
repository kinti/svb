# Test vectors

Historical reference binaries use scale 64 and raw DEFLATE level 9.
Node 20 reproduces the complete files. Other zlib versions can select
different DEFLATE blocks. Tests compare every header and inflated chunk byte
and verify the runtime compression stream. Set SVB_STRICT_GOLDEN=1 to require
identical historical compressed bytes on any runtime.

| file | covers | sha256 | bytes |
|------|--------|--------|-------|
| v01-icon.svb | basic paths, A11Y title+desc, multiple styles | `a9ad409a…cbd7e94` | 120 |
| v02-gradient.svb | GRAD chunk, style gradient reference, HAS_GRAD flag | `8e2726b5…f3fc36` | 59 |
| v03-negative.svb | negative canvas origin + zigzag varint coordinates | `905e046d…2bc9942` | 78 |
| v04-template.svb | DEF chunk, translation-only instances (delta chain) | `92018e85…b29241` | 78 |

Regenerate with:

```
node src/cli.js encode vectors/src vectors --strict --generator svb-cli/0.2.1
shasum -a 256 vectors/*.svb
```

`test/vectors.test.js` enforces byte-exactness, clean validation verdicts, and
round-trip fidelity for every vector above.
