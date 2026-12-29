# SVB 0.3.1 candidate · visual audit

Compared with commit 60845cd using Sharp 0.35.5, Node 26.7.0 and the original SVGs in Feather Icons 4.29.2 (287), Bootstrap Icons 1.13.1 (2,078) and Simple Icons 16.29.0 (3,457). This is separate from the SVGO benchmark. We used the corpus to diagnose and fix defects, so it is a regression set.

| Result | 0.3.0 scale 64 | Candidate scale 64 | Candidate scale 1024 |
|---|---:|---:|---:|
| Inputs | 5,822 | 5,822 | 5,822 |
| No elements | 429 | 0 | 0 |
| Elements but transparent render | 28 | 0 | 0 |
| Nonblank pairs above 5% alpha difference | 43 | 7 | 0 |
| Nonblank pairs at or below 5% | 5,322 | 5,815 | 5,822 |

The metric is the sum of absolute alpha differences divided by the sum of pixelwise maximum alpha, at 96 × 96 pixels with transparent padding. The 5% threshold is a diagnostic choice. It does not measure color, accessible names, dynamic behavior or browser interoperability. The largest measured difference at scale 1024 was 1.69% (probot.svg).

The seven scale-64 outliers were house-slash, send-slash, person-slash, fusionauth, mpv, indigo and springsecurity. Re-encode from the original SVG to recover dropped content. Higher precision costs space. Across the candidate corpus, raw DEFLATE level 9 on Node 20.20.2 without generator metadata yielded 1,596,582 bytes at scale 64 and 2,173,806 at scale 1024 (+36.2%). The default remains 64.

## Reproduction

Install the locked development dependencies and make sharp@0.35.5 available to Node. Run from the repository root with Node 26. The baseline intentionally exits nonzero for missing or transparent output.

```sh
git worktree add --detach ../svb-baseline 60845cd
node benchmark/visual.mjs 64 ../svb-baseline/src
node benchmark/visual.mjs 64
node benchmark/visual.mjs 1024
```

Unit tests ran under Node 20.20.2 and 26.7.0. The historical compressed vectors match byte for byte on Node 20. Both runtimes match all header and inflated payload bytes. The browser service workers still need a live browser check. The university collection was unavailable.
