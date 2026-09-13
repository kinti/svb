// Regression tests for the Ferrandis-mode audit findings F-13a..h
// (semantic SMIL/CSS corner cases that were silently lost before)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { encode } from '../src/encoder.js';
import { decode } from '../src/decoder.js';

const DEFLATE = (u8) => zlib.deflateRawSync(u8, { level: 9 });
const INFLATE = (u8) => zlib.inflateRawSync(u8);
const enc = (svg) => encode(svg, { deflate: DEFLATE });
const rt = (svg) => decode(enc(svg).bytes, { inflate: INFLATE }).svg;
const W = (body, anim) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="5" height="5">${anim ?? ''}</rect>${body}</svg>`;

test('F-13a: currentColor is CARRIED (deferred paint) — host page keeps the tint', () => {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="5" height="5" fill="currentColor" stroke="currentColor" stroke-width="2"/></svg>`;
  const r = enc(svg);
  assert.deepEqual(r.warnings, [], 'currentColor is delegation, not loss');
  const out = rt(svg);
  assert.ok(out.includes('fill="currentColor"'), 'fill preserved as deferred paint');
  assert.ok(out.includes('stroke="currentColor"'), 'stroke preserved');
  assert.ok(out.includes('stroke-width="2"'), 'stroke chrome survives the deferred paint');
  // context-* (marker-only, non-SVG-paint) still warns
  const r2 = enc(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="5" height="5" fill="context-fill"/></svg>`);
  assert.ok(r2.warnings.some((w) => w.includes('context-fill')), r2.warnings.join('|'));
});

test('F-13d: keyTimes count mismatch is skipped loudly (browsers would ignore the animation)', () => {
  const r = enc(W('', '<animate attributeName="opacity" values="1;0.5;0" keyTimes="0;1" dur="2s"/>'));
  assert.ok(r.warnings.some((w) => w.includes('keyTimes count')), r.warnings.join('|'));
  assert.ok(!rt(W('', '<animate attributeName="opacity" values="1;0.5;0" keyTimes="0;1" dur="2s"/>')).includes('<animate'), 'animation not carried');
});

test('F-13d: valid keyTimes still pass silently', () => {
  const r = enc(W('', '<animate attributeName="opacity" values="1;0.5;0" keyTimes="0;0.5;1" dur="2s"/>'));
  assert.deepEqual(r.warnings, []);
  assert.ok(rt(W('', '<animate attributeName="opacity" values="1;0.5;0" keyTimes="0;0.5;1" dur="2s"/>')).includes('<animate'));
});

test('F-13d: non-monotonic keyTimes skipped loudly', () => {
  const r = enc(W('', '<animate attributeName="opacity" values="1;0.5;0" keyTimes="0;0.8;0.5;1" dur="2s"/>'));
  assert.ok(r.warnings.some((w) => w.includes('monotonic') || w.includes('keyTimes')), 'skipped loudly: ' + r.warnings.join('|'));
});

test('F-13c: negative begin clamps to 0 with a warning', () => {
  const r = enc(W('', '<animate attributeName="opacity" values="1;0" dur="2s" begin="-0.5s"/>'));
  assert.ok(r.warnings.some((w) => w.includes('negative begin')), r.warnings.join('|'));
  const out = rt(W('', '<animate attributeName="opacity" values="1;0" dur="2s" begin="-0.5s"/>'));
  assert.ok(!out.includes('begin='), 'no begin attribute emitted (starts at 0)');
});

test('F-13g: interactive begin (click) warns — auto-start is a semantic change', () => {
  const r = enc(W('', '<animate attributeName="opacity" values="1;0" dur="2s" begin="click"/>'));
  assert.ok(r.warnings.some((w) => w.includes('interactive')), r.warnings.join('|'));
});

test('F-13e: repeatCount above the u8 cap warns about the cap', () => {
  const r = enc(W('', '<animate attributeName="opacity" values="1;0" dur="1s" repeatCount="999"/>'));
  assert.ok(r.warnings.some((w) => w.includes('capped at 254')), r.warnings.join('|'));
});

test('F-13b: unparseable dur warns it becomes instant', () => {
  const r = enc(W('', '<animate attributeName="opacity" values="1;0" dur="indefinite"/>'));
  assert.ok(r.warnings.some((w) => w.includes('instant')), r.warnings.join('|'));
});

test('F-13f: quoted multi-word font-family survives with escaped quotes', () => {
  const out = rt(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 20"><text x="1" y="10" font-family='Helvetica "Neue", sans-serif'>hola</text></svg>`);
  const fam = out.match(/font-family="([^"]*)"/)?.[1];
  assert.ok(fam.includes('&quot;Neue&quot;'), `family: ${fam}`);
});

test('F-13f: unquoted first-family fallback list keeps only the first name', () => {
  const out = rt('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 20"><text x="1" y="10" font-family="Helvetica, Arial, sans-serif">hola</text></svg>');
  assert.ok(out.includes('font-family="Helvetica"'), out.match(/font-family="[^"]*"/)?.[1]);
});
