// CSS static evaluator v2: chains, combinators, specificity, !important tiers, var()
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encode } from '../src/encoder.js';
import { decode } from '../src/decoder.js';

const DEFLATE = (u8) => zlib.deflateRawSync(u8, { level: 9 });
import zlib from 'node:zlib';
const INFLATE = (u8) => zlib.inflateRawSync(u8);
const rt = (svg) => decode(encode(svg, { deflate: DEFLATE }).bytes, { inflate: INFLATE }).svg;
const WRAP = (body, style) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10">${style ? `<style>${style}</style>` : ''}${body}</svg>`;

test('css2: descendant combinators resolve (.icon path)', () => {
  const out = rt(WRAP('<g class="icon"><path d="M0 0L1 1" fill="#000"/></g>', '.icon path { fill: #e63946 }'));
  assert.ok(/<path[^>]*fill="#e63946"/.test(out), 'descendant rule applied to nested path');
});

test('css2: child combinator is exact (g > rect, not g > circle)', () => {
  const out = rt(WRAP('<g><rect width="4" height="4"/><circle r="2"/></g>', 'g > rect { fill: #457b9d } g > circle { fill: #111 }'));
  assert.ok(/<rect[^>]*fill="#457b9d"/.test(out), 'child rule applied to rect');
  assert.ok(/<circle[^>]*fill="#111111"/.test(out), 'sibling child rule applied to circle');
});

test('css2: specificity — id beats class beats tag, regardless of source order', () => {
  const out = rt(WRAP('<rect id="r" class="c" width="4" height="4"/>',
    'rect { fill: #111111 } .c { fill: #222222 } #r { fill: #333333 }'));
  assert.ok(out.includes('fill="#333333"'), 'id wins');
  const out2 = rt(WRAP('<rect id="r" class="c" width="4" height="4"/>',
    '#r { fill: #333333 } rect { fill: #111111 } .c { fill: #222222 }'));
  assert.ok(out2.includes('fill="#333333"'), 'id wins even first');
  const out3 = rt(WRAP('<rect class="c" width="4" height="4"/>', '.c { fill: #222222 } rect { fill: #111111 }'));
  assert.ok(out3.includes('fill="#222222"'), 'class beats tag');
});

test('css2: !important tier — stylesheet important beats inline style', () => {
  const out = rt(WRAP('<rect width="4" height="4" style="fill: #111111"/>', 'rect { fill: #e63946 !important }'));
  assert.ok(out.includes('fill="#e63946"'), 'important beats inline');
  const out2 = rt(WRAP('<rect width="4" height="4" style="fill: #111111"/>', 'rect { fill: #e63946 }'));
  assert.ok(out2.includes('fill="#111111"'), 'inline beats normal stylesheet (no important)');
});

test('css2: var() with :root custom properties and inheritance', () => {
  const out = rt(WRAP('<g><path d="M0 0L1 1" class="brand"/></g>', ':root { --brand: #e63946; --o: 0.8 } .brand { fill: var(--brand); fill-opacity: var(--o) }'));
  assert.ok(out.includes('fill="#e63946"'), 'var resolved from :root');
  assert.ok(out.includes('fill-opacity="0.8"'), 'numeric var resolved');
});

test('css2: var() fallback and unresolved-var warning', () => {
  const out = rt(WRAP('<rect width="4" height="4" class="a"/>', '.a { fill: var(--nope, #457b9d) }'));
  assert.ok(out.includes('fill="#457b9d"'), 'fallback used');
  const r = encode(WRAP('<rect width="4" height="4" class="a"/>', '.a { fill: var(--missing) }'));
  assert.ok(r.warnings.some((w) => w.includes('var()')), r.warnings.join('|'));
  assert.ok(rt(WRAP('<rect width="4" height="4" class="a"/>', '.a { fill: var(--missing) }')).includes('fill="#000000"'), 'unresolved falls back to inherited default');
});

test('css2: custom properties inherit down the tree', () => {
  const out = rt(WRAP('<g style="--ink: #7048e8"><path d="M0 0L1 1" class="b"/></g>', '.b { stroke: var(--ink) }'));
  assert.ok(out.includes('stroke="#7048e8"'), 'inline custom property inherited by child');
});

test('css2: pseudo-classes and sibling combinators stay dropped with warnings', () => {
  const r = encode(WRAP('<rect width="4" height="4"/>', 'rect:hover { fill: red } rect + rect { fill: blue }'));
  assert.ok(r.warnings.some((w) => w.startsWith('CSS:')), r.warnings.join('|'));
});
