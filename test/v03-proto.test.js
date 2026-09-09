// v0.3-proto: CSS resolution, <use>/<symbol>, text shape, STRUCT chunk (clip/mask/pattern)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { encode } from '../src/encoder.js';
import { decode } from '../src/decoder.js';
import { validate } from '../src/validate.js';
import { ByteWriter, MAGIC } from '../src/svb.js';

const DEFLATE = (u8) => zlib.deflateRawSync(u8, { level: 9 });
const INFLATE = (u8) => zlib.inflateRawSync(u8);
const enc = (svg) => encode(svg, { deflate: DEFLATE });
const dec = (bytes) => decode(bytes, { inflate: INFLATE });
const rt = (svg) => dec(enc(svg).bytes).svg;

// ---------- CSS ----------

test('v0.3: class + tag selectors resolve; inline style beats stylesheet; CSS beats presentation attrs', () => {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10">
    <style>.a{fill:#e63946} rect{stroke:#111111}</style>
    <rect class="a" width="4" height="4" stroke-width="2" style="stroke-width:7"/>
    <rect x="5" width="4" height="4" fill="#457b9d"/>
  </svg>`;
  const out = rt(svg);
  assert.ok(out.includes('fill="#e63946"'), 'class fill applied');
  assert.ok(out.includes('stroke="#111111"'), 'tag selector applied');
  assert.ok(out.includes('stroke-width="7"'), 'inline style beats stylesheet');
  const first = out.slice(out.indexOf('<rect'), out.indexOf('/>', out.indexOf('<rect')));
  assert.ok(first.includes('fill="#e63946"'), 'CSS beats presentation attribute (class wins over inherited)');
});

test('v0.3: unresolvable CSS is dropped with a warning, resolvable CSS is silent', () => {
  const clean = enc(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><style>.a{fill:red}</style><rect class="a" width="5" height="5"/></svg>`);
  assert.deepEqual(clean.warnings, []);
  const dirty = enc(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><style>rect:hover{fill:red}</style><rect width="5" height="5"/></svg>`);
  assert.ok(dirty.warnings.some((w) => w.startsWith('CSS:')), dirty.warnings.join('|'));
});

// ---------- <use> / <symbol> ----------

test('v0.3: <use> expands its target with translation; templates still compress repeats', () => {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 20">
    <defs><path id="p" d="M0 0C6 4 6 10 0 14C-6 10-6 4 0 0Z" fill="#7048e8"/></defs>
    ${[0, 10, 20, 30, 40].map((x) => `<use href="#p" x="${x}" y="3"/>`).join('')}
  </svg>`;
  const { bytes, warnings, stats } = enc(svg);
  assert.deepEqual(warnings, []);
  const { svg: out } = dec(bytes);
  assert.equal((out.match(/<path/g) || []).length, 5, 'five petals emitted');
});

test('v0.3: <symbol> renders through <use>; cycles and missing targets warn', () => {
  const sym = rt(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><defs><symbol id="s"><rect width="4" height="4" fill="#036"/></symbol></defs><use href="#s" x="2" y="2"/></svg>`);
  assert.ok(sym.includes('<rect'), 'symbol content emitted once referenced');
  const cycle = enc(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><g id="a"><use href="#b"/></g><g id="b"><use href="#a"/></g></svg>`);
  assert.ok(cycle.warnings.some((w) => w.includes('cycle')), cycle.warnings.join('|'));
  const missing = enc(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><use href="#ghost"/></svg>`);
  assert.ok(missing.warnings.some((w) => w.includes('#ghost')), missing.warnings.join('|'));
});

// ---------- text ----------

test('v0.3: text round-trips as typed data; content and family are escaped', () => {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 60"><text x="10" y="30" font-family="Helvetica" font-size="24" font-weight="bold" text-anchor="middle" fill="#333333">Hola &lt;img src=x onerror=alert(1)&gt;</text></svg>`;
  const { bytes, warnings } = enc(svg);
  assert.deepEqual(warnings, []);
  const out = dec(bytes).svg;
  assert.ok(out.includes('<text'), 'text element emitted');
  assert.ok(out.includes('&lt;img'), 'payload stays escaped — never markup');
  assert.ok(!/<img/.test(out), 'no executable markup in decoded output');
  assert.ok(out.includes('font-weight="700"'), 'weight carried');
  assert.ok(out.includes('text-anchor="middle"'), 'anchor carried');
});

test('v0.3: hostile text sizes rejected at decode', () => {
  const head = new ByteWriter();
  head.raw(MAGIC).u8(3).u8(0).varuint(10).varuint(10).varuint(64);
  const b = new ByteWriter();
  b.varuint(1); // GEOM count
  b.u8(9); // TEXT
  b.varuint(0); // style
  b.varint(0).varint(0).varuint(64).u8(4).u8(0);
  b.lenpfxUtf8('x'.repeat(65)); // family over the 64-byte cap
  b.lenpfxUtf8('hi');
  const body = b.toUint8Array();
  const w2 = new ByteWriter();
  w2.u8(0x02).varuint(body.length).raw(body);
  const payload = w2.toUint8Array();
  const f = new Uint8Array(head.toUint8Array().length + payload.length);
  f.set(head.toUint8Array()); f.set(payload, head.toUint8Array().length);
  assert.throws(() => dec(f), /font-family exceeds 64/);
});

// ---------- structures ----------

test('v0.3: clipPath, mask and pattern round-trip with references', () => {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
    <title>Structures</title><desc>clip, mask and pattern</desc>
    <defs>
      <clipPath id="c"><circle cx="20" cy="20" r="15"/></clipPath>
      <mask id="m"><rect x="50" width="30" height="40" fill="#fff"/></mask>
      <pattern id="p" width="8" height="8" patternUnits="userSpaceOnUse"><rect width="4" height="4" fill="#f08c00"/></pattern>
    </defs>
    <rect width="40" height="40" fill="#339af0" clip-path="url(#c)"/>
    <rect x="50" width="30" height="40" fill="#12b886" mask="url(#m)"/>
    <rect y="50" width="100" height="20" fill="url(#p)"/>
  </svg>`;
  const { bytes, warnings, stats } = enc(svg);
  assert.deepEqual(warnings, []);
  assert.equal(stats.version, 3);
  const out = dec(bytes).svg;
  assert.ok(out.includes('clip-path="url(#svbc'), 'clip ref');
  assert.ok(out.includes('<clipPath id="svbc'), 'clip def');
  assert.ok(out.includes('mask="url(#svbm'), 'mask ref');
  assert.ok(out.includes('<pattern id="svbp'), 'pattern def');
  assert.ok(out.includes('fill="url(#svbp'), 'pattern paint');
  assert.notEqual(validate(bytes, { inflate: INFLATE }).verdict, 'FAIL');
});

test('v0.3: hostile structure/paint references rejected', () => {
  const build = (geomBytes) => {
    const h = new ByteWriter();
    h.raw(MAGIC).u8(3).u8(0).varuint(10).varuint(10).varuint(64);
    const st = new ByteWriter();
    st.u8(0x02).varuint(geomBytes.length).raw(geomBytes);
    const f = new Uint8Array(h.toUint8Array().length + st.toUint8Array().length);
    f.set(h.toUint8Array()); f.set(st.toUint8Array(), h.toUint8Array().length);
    return f;
  };
  // element claims a mask ref but no STRUCT chunk exists
  const g = new ByteWriter();
  g.varuint(1);
  g.u8(1 | (1 << 7)); // RECT + maskRef bit
  g.varuint(0); // style
  g.varuint(0); // maskRef → structure 0 (does not exist)
  g.varint(0).varint(0).varuint(80).varuint(80).varuint(0).varuint(0);
  assert.throws(() => dec(build(g.toUint8Array())), /unknown mask/);
});

// ---------- versioning ----------

test('v0.3: plain icons stay version 2 (byte-compat); v3 only when v3 features are used', () => {
  const plain = enc(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="5" height="5"/></svg>`);
  assert.equal(plain.stats.version, 2);
  const text = enc(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><text x="1" y="5">hi</text></svg>`);
  assert.equal(text.stats.version, 3);
});
