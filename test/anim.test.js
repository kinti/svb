// v0.3-proto ANIM chunk: SMIL as typed data — "not text, not JavaScript"
import { test } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { encode } from '../src/encoder.js';
import { decode } from '../src/decoder.js';
import { ByteWriter, MAGIC } from '../src/svb.js';

const DEFLATE = (u8) => zlib.deflateRawSync(u8, { level: 9 });
const INFLATE = (u8) => zlib.inflateRawSync(u8);
const enc = (svg) => encode(svg, { deflate: DEFLATE });
const dec = (bytes) => decode(bytes, { inflate: INFLATE });
const rt = (svg) => dec(enc(svg).bytes).svg;

test('anim: opacity pulse round-trips with keyTimes and freeze', () => {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="8" height="8" fill="#036">
    <animate attributeName="opacity" values="1;0.25;1" keyTimes="0;0.5;1" dur="2s" repeatCount="indefinite" fill="freeze"/></rect></svg>`;
  const out = rt(svg);
  assert.ok(out.includes('<animate attributeName="opacity"'), 'animate emitted');
  assert.ok(out.includes('values="1;0.25;1"'), 'values preserved');
  assert.ok(/keyTimes="0;0\.50[12];1"/.test(out), 'keyTimes preserved (u8 quantization)');
  assert.ok(out.includes('fill="freeze"'), 'freeze preserved');
});

test('anim: rotate on a <g> distributes exactly to every child', () => {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
    <g><animateTransform attributeName="transform" type="rotate" from="0 50 50" to="360 50 50" dur="10s" repeatCount="indefinite"/>
    <circle cx="50" cy="10" r="8" fill="#036"/><rect x="45" y="70" width="10" height="10" fill="#f00"/></g></svg>`;
  const { warnings } = enc(svg);
  assert.deepEqual(warnings, []);
  const out = rt(svg);
  assert.equal((out.match(/<animateTransform/g) || []).length, 2, 'both children carry the rotation');
  assert.ok(out.includes('rotate'), 'rotation semantics preserved');
});

test('anim: root-level animateTransform wraps the canvas', () => {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10">
    <animateTransform attributeName="transform" type="rotate" from="0 5 5" to="360 5 5" dur="6s" repeatCount="indefinite"/>
    <rect width="6" height="6" fill="#036"/></svg>`;
  const out = rt(svg);
  assert.ok(/<g><animateTransform[^>]*type="rotate"/.test(out), 'canvas wrapper emitted');
});

test('anim: gradient stop color cycles stay attached to their stop', () => {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><defs>
    <linearGradient id="g"><stop offset="0" stop-color="#ff6b6b"><animate attributeName="stop-color" values="#ff6b6b;#7048e8;#ff6b6b" dur="4s" repeatCount="indefinite"/></stop>
    <stop offset="1" stop-color="#c92a2a"/></linearGradient></defs>
    <rect width="8" height="8" fill="url(#g)"/></svg>`;
  const out = rt(svg);
  assert.ok(out.includes('<stop offset="0" stop-color="#ff6b6b"><animate attributeName="stop-color"'), 'animate inside the right stop');
});

test('anim: path morph round-trips (temporal deltas, structure written once)', () => {
  const p0 = 'M50 18 C70 18 82 34 78 52 C74 72 58 84 46 78 C30 70 20 58 24 42 C28 26 34 18 50 18 Z';
  const p1 = 'M48 20 C66 14 84 30 82 50 C80 72 62 86 44 80 C28 74 18 60 22 40 C25 27 36 24 48 20 Z';
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><path d="${p0}" fill="#a29bfe">
    <animate attributeName="d" values="${p0};${p1};${p0}" dur="4s" repeatCount="indefinite"/></path></svg>`;
  const out = rt(svg);
  assert.ok(out.includes('<animate attributeName="d"'), 'morph animate emitted');
  const m = out.match(/values="([^"]+)"/)[1].split(';');
  assert.equal(m.length, 3, 'three keyframes');
  assert.ok(m[0].startsWith('M50 18'), 'first keyframe exact');
  assert.ok(m[2].startsWith('M50 18'), 'loop closure exact');
});

test('anim: SMIL out of v1 scope warns loudly and stays out', () => {
  const w = enc(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="8" height="8" fill="#036">
    <animateMotion path="M0 0 L5 5"/></rect></svg>`).warnings;
  assert.ok(w.some((x) => x.includes('animateMotion')), w.join('|'));
  const w2 = enc(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="8" height="8" fill="#036">
    <animate attributeName="opacity" values="1;0" dur="1s" keySplines="0.4 0 0.6 1" calcMode="spline"/></rect></svg>`).warnings;
  assert.ok(w2.some((x) => x.includes('calcMode')), w2.join('|'));
});

test('anim: hostile entries rejected — unknown attribute, oversized count, broken morph command', () => {
  const build = (animBody) => {
    const h = new ByteWriter();
    h.raw(MAGIC).u8(3).u8(0).varuint(10).varuint(10).varuint(64);
    const body = new ByteWriter();
    body.varuint(1); // 1 element
    body.u8(2); // SHAPE.CIRCLE
    body.varuint(0); // style 0
    body.varint(0).varint(0).varuint(80); // cx cy r (scale 64)
    const bodyB = body.toUint8Array();
    const g = new ByteWriter();
    g.u8(0x02).varuint(bodyB.length).raw(bodyB);
    const gb = g.toUint8Array();
    const a = new ByteWriter();
    a.u8(0x04).varuint(animBody.length).raw(animBody);
    const ab = a.toUint8Array();
    const f = new Uint8Array(h.toUint8Array().length + gb.length + ab.length);
    f.set(h.toUint8Array()); f.set(gb, h.toUint8Array().length);
    f.set(ab, h.toUint8Array().length + gb.length);
    return f;
  };
  const entry = (attr, cnt) => {
    const b = new ByteWriter();
    b.varuint(1); // 1 animation entry
    b.varuint(1); // target: element 1
    b.u8(attr);
    b.varuint(1000).varuint(0).u8(1).u8(0);
    b.varuint(cnt);
    for (let i = 0; i < cnt; i++) b.varint(0);
    return b.toUint8Array();
  };
  assert.throws(() => dec(build(entry(16, 2))), /unknown animation attribute/);
  assert.throws(() => dec(build(entry(0, 1025))), /value count > 1024/);
  const morphBad = new ByteWriter();
  morphBad.varuint(1);
  morphBad.varuint(1); // target: element 1
  morphBad.u8(14);
  morphBad.varuint(1000).varuint(0).u8(1).u8(0);
  morphBad.varuint(2); // 2 keyframes
  morphBad.varuint(1); // 1 segment
  morphBad.u8('A'.charCodeAt(0)); // arcs not carried in morphs
  morphBad.varint(0).varint(0);
  morphBad.varint(0).varint(0);
  assert.throws(() => dec(build(morphBad.toUint8Array())), /arcs not carried/);
});
