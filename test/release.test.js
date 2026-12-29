import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { encode } from '../src/encoder.js';
import { decode } from '../src/decoder.js';
import { decodeAsync } from '../src/browser-decode.js';
import { validate } from '../src/validate.js';
import { parsePathData } from '../src/path.js';
import { ByteReader, CHUNK } from '../src/svb.js';

const wrap = body => `<svg viewBox="0 0 100 100">${body}</svg>`;
const run = body => decode(encode(wrap(body)).bytes).svg;
const path = 'd="M1 1L4 2L5 9Z"';

test('rotation is applied once, outside the template transform', () => {
  const svg = run(`<path transform="scale(2)" ${path}/><path transform="rotate(90 10 20) scale(2)" ${path}/>`);
  assert.match(svg, /transform="rotate\(90 10 20\) matrix\(2 0 0 2 0 0\)"/);
});

test('high resolution paths remain distinct at scale 1024', () => {
  const {stats} = encode(wrap('<path d="M0 0L1 1"/><path d="M0 0L1.003 1"/>'), {scale:1024});
  assert.equal(stats.templates, 0);
});

test('the encoder rejects invalid coordinate scales', () => {
  for (const scale of [0, -1, 0.5, NaN, Infinity]) assert.throws(() => encode(wrap(''), {scale}), /scale/);
});

test('repeated currentColor, clips, masks and pattern paint survive', () => {
  for (const [tag, attr, expected] of [
    ['clipPath','clip-path','clip-path="url('], ['mask','mask','mask="url('],
    ['pattern','fill','fill="url('], ['','fill','fill="currentColor"'],
  ]) {
    const defs = tag ? `<defs><${tag} id="a" width="8" height="8"><circle r="2"/></${tag}></defs>` : '';
    const p = `<path ${path} ${attr}="${tag ? 'url(#a)' : 'currentColor'}"/>`;
    assert.equal(run(defs+p+p).split(expected).length, 3, tag || 'currentColor');
  }
});

test('smooth curves only reflect controls from the same family', () => {
  assert.deepEqual(parsePathData('M0 0Q1 2 3 4S7 8 9 10')[2].pts[0],[3,4]);
  assert.deepEqual(parsePathData('M0 0C1 2 3 4 5 6T7 8')[2].pts[0],[5,6]);
});

test('text has its own transform and keeps both child labels', () => {
  const svg = run('<text transform="translate(7 9)"><title>Name</title><desc>Details</desc>Hello</text>');
  assert.match(svg,/matrix\(1 0 0 1 7 9\)/);
  assert.match(svg,/<title>Name<\/title><desc>Details<\/desc>/);
});

test('accessible names are distinct from structural conformance', () => {
  const plain = encode(wrap('<circle r="3"/>')).bytes;
  assert.equal(validate(plain).verdict,'PASS');
  const named = encode('<svg aria-label="InfinityFree"><circle r="3" aria-label="NaN"/></svg>').bytes;
  assert.equal(validate(named).seal,true);
  assert.match(decode(named).svg,/<title>NaN<\/title>/);
});

test('out-of-range label indices fail V-13', () => {
  const {bytes} = encode(wrap('<circle r="2"><title>One</title></circle>'));
  const r = new ByteReader(bytes);
  r.pos=5; r.varuint(); r.varuint(); r.varuint();
  while (r.remaining) {
    const type=r.u8(), body=r.bytes(r.varuint());
    if (type === CHUNK.A11Y) body[3]=1;
  }
  assert.ok(validate(bytes).checks.some(c=>c.id==='V-13' && !c.pass));
});

test('truncated headers and chunks return diagnostics', () => {
  for (const tail of [[],[0,1,1,64,2,128],[0,1,1,64,2,0]]) {
    assert.equal(validate(Uint8Array.of(83,86,66,2,...tail)).verdict,'FAIL');
  }
});

test('validators and async decoders leave Node buffers unchanged', async () => {
  const {bytes} = encode(wrap('<rect width="7" height="8"/>'),{deflate:zlib.deflateRawSync});
  const buf=Buffer.from(bytes);
  validate(buf,{inflate:zlib.inflateRawSync});
  assert.deepEqual(buf,Buffer.from(bytes));
  await decodeAsync(buf);
  assert.deepEqual(buf,Buffer.from(bytes));
});

test('compact SVG arcs consume exactly one digit per flag across repeated groups', () => {
  const packed = parsePathData('M5 5a2 2 0 11-.002 4.686 2 2 0 01.002-4.686');
  assert.deepEqual(packed, parsePathData('M5 5a2 2 0 1 1 -.002 4.686 2 2 0 0 1 .002 -4.686'));
  assert.deepEqual(parsePathData('M0 0A2 2 0 0112.5 9')[1].pts, [[12.5,9]]);
  assert.throws(() => parsePathData('M0 0A2 2 0 2 1 3 4'), /flag/);
  assert.match(run('<path d="M0 0A2 2 0 0112.5 9"/>'), /A2 2 0 0 1 12.5 9/);
});

test('SVG output preserves sub-centesimal path geometry', () => {
  const {bytes}=encode(wrap('<path d="M0 0L.00390625 1"/>'),{scale:256});
  assert.match(decode(bytes).svg,/L0.00390625 1/);
});

test('deferred paints preserve alpha and emit each attribute once', () => {
  const svg=run('<circle r="4" fill="currentColor" fill-opacity=".4" stroke="currentColor" stroke-opacity=".6"/>');
  assert.match(svg,/fill="currentColor"/);
  assert.match(svg,/stroke="currentColor"/);
  assert.match(svg,/fill-opacity="0.4"/);
  assert.deepEqual(svg.match(/stroke-opacity="[^"]+"/g),['stroke-opacity="0.6"']);
});
