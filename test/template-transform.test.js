import test from 'node:test';
import assert from 'node:assert/strict';
import { encode } from '../src/encoder.js';
import { decode } from '../src/decoder.js';

test('translated instances preserve template scale and offset in world coordinates', () => {
  const paths = [0, 30].map(x =>
    `<path transform="translate(${x} 5) scale(2)" d="M1 1L8 2L5 9L3 6Z"/>`
  ).join('');
  const { bytes, stats } = encode(`<svg viewBox="0 0 100 100">${paths}</svg>`);
  assert.equal(stats.templates, 1);
  const { svg } = decode(bytes);
  assert.deepEqual([...svg.matchAll(/transform="([^"]+)"/g)].map(m => m[1]),
    ['matrix(2 0 0 2 0 5)', 'matrix(2 0 0 2 30 5)']);
  assert.equal(svg.split('d="M1 1L8 2L5 9L3 6Z"').length, 3);
});
