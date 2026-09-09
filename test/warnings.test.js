// warn-all contract (v0.3-proto): features that are CARRIED stay silent;
// anything dropped or unresolvable is reported. Structures (clip/mask/pattern)
// and resolved CSS no longer warn — they round-trip.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encode } from '../src/encoder.js';
import { decode } from '../src/decoder.js';

const enc = (svg) => encode(svg).warnings;
const WRAP = (body) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10">${body}</svg>`;

test('warn-all: <script> is reported as dropped executable content', () => {
  const w = enc(WRAP('<script>alert(1)</script><rect width="5" height="5"/>'));
  assert.ok(w.some((x) => x.includes('<script>')), w.join(' | '));
});

test('warn-all: a referenced filter is reported (not carried); unreferenced defs stay silent', () => {
  const w0 = enc(WRAP('<defs><filter id="f"><feGaussianBlur stdDeviation="1"/></filter></defs><rect width="5" height="5"/>'));
  assert.deepEqual(w0, []); // unreferenced defs content renders nothing in SVG — silence is correct
  const w = enc(WRAP('<defs><filter id="f"><feGaussianBlur stdDeviation="1"/></filter></defs><rect width="5" height="5" filter="url(#f)"/>'));
  assert.ok(w.some((x) => x.includes('filter')), w.join(' | '));
});

test('warn-all: unresolvable clip/mask references are reported', () => {
  const w = enc(WRAP('<rect width="5" height="5" clip-path="url(#nope)"/>'));
  assert.ok(w.some((x) => x.includes('clip-path reference')), w.join(' | '));
});

test('warn-all: resolvable CSS applies silently; unsupported CSS warns', () => {
  const w1 = enc(WRAP('<style>.a{fill:#036}</style><rect class="a" width="5" height="5"/>'));
  assert.deepEqual(w1, []);
  const w2 = enc(WRAP('<style>@media print { .a { fill: red } } rect { fill: green }</style><rect width="5" height="5"/>'));
  assert.ok(w2.some((x) => x.startsWith('CSS:')), w2.join(' | '));
});

test('warn-all: element opacity is reported (not carried in v1)', () => {
  const w = enc(WRAP('<rect width="5" height="5" opacity="0.5"/>'));
  assert.ok(w.some((x) => x.includes('opacity')), w.join(' | '));
});

test('warn-all: tspan positioning loss is reported', () => {
  const w = enc(WRAP('<text x="1" y="5">Hi<tspan x="3" dy="4">there</tspan></text>'));
  assert.ok(w.some((x) => x.includes('tspan')), w.join(' | '));
});

test('carried: clipPath/mask/pattern and CSS round-trip without loss warnings', () => {
  // CSS beats presentation attrs (SVG cascade) — so the pattern rect carries no class fill
  const svg = WRAP('<style>.c{fill:#036}</style><defs><clipPath id="c"><circle cx="5" cy="5" r="4"/></clipPath><pattern id="p" width="2" height="2" patternUnits="userSpaceOnUse"><rect width="1" height="1" fill="#f00"/></pattern></defs><rect class="c" width="9" height="9" clip-path="url(#c)"/><rect x="6" y="6" width="3" height="3" fill="url(#p)"/>');
  const { bytes, warnings } = encode(svg);
  assert.deepEqual(warnings, []);
  const { svg: out } = decode(bytes);
  assert.ok(out.includes('clip-path="url(#svbc'), 'clip ref emitted');
  assert.ok(out.includes('fill="url(#svbp'), 'pattern paint emitted');
  assert.ok(out.includes('#003366'), 'CSS-resolved fill survives');
});
