// SVG → SVB encoder (v0.2). See SPEC.md and docs/v0.2-model.md.
//
// v0.2 additions over v0.1.1: DEF chunk (repetition templates — <use>
// re-invented), GRAD chunk (linear/radial gradients), MVT-style command-run
// packing, version byte 2. Security: input ceiling, walk depth cap (F-11),
// gradient vocabulary validation.

import {
  MAGIC, VERSION2, VERSION3, FLAG, CHUNK, SHAPE, CMD,
  ByteWriter, parseColor, toHex, toFixed, MAX_INPUT, VARUINT_MAX,
} from './svb.js';
import { parseXml } from './xml.js';
import { parsePathData } from './path.js';

const SUPPORTED_SHAPES = new Set(['path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon']);
const SKIP_TAGS = new Set([
  'defs', 'style', 'script', 'metadata', 'symbol', 'clipPath', 'mask', 'pattern',
  'linearGradient', 'radialGradient', 'filter', 'marker',
]);
const UNSUPPORTED_WARN = new Set(['use', 'image', 'tspan', 'textPath', 'foreignObject']);
const MAX_DEPTH = 64;

export function encode(svgString, opts = {}) {
  if (typeof svgString !== 'string' || svgString.length > MAX_INPUT) {
    throw new RangeError(`input too large (max ${MAX_INPUT} bytes)`);
  }
  const scale = opts.scale ?? 64;
  if (!Number.isSafeInteger(scale) || scale < 1 || scale > VARUINT_MAX) {
    throw new RangeError('scale must be a positive varuint');
  }
  const warnings = [];
  const doc = parseXml(svgString);
  const svg = doc.children.find((n) => n.tag === 'svg');
  if (!svg) throw new Error('no <svg> root element found');

  // ---- canvas + root viewBox transform ----
  const vb = parseViewBox(svg.attrs.viewBox);
  const size = parseSize(svg.attrs);
  let width, height, rootMatrix = [1, 0, 0, 1, 0, 0];
  if (vb) {
    [width, height] = [vb.w, vb.h];
    if (vb.x !== 0 || vb.y !== 0) rootMatrix = mul(rootMatrix, [1, 0, 0, 1, -vb.x, -vb.y]);
  } else if (size.w != null && size.h != null) {
    [width, height] = [size.w, size.h];
  } else {
    [width, height] = [300, 150];
    warnings.push('no viewBox/width/height: defaulting canvas to 300x150');
  }
  width = clampDim(width, 'width', warnings);
  height = clampDim(height, 'height', warnings);

  // ---- gradients from <defs> (parsed before the walk so styles can reference) ----
  const gradIndex = new Map();  // SVG id → gradient index
  const gradients = [];         // gradient objects in parse order
  collectGradients(svg, gradients, gradIndex, warnings, 0);

  // ---- v0.3-proto: CSS resolution, use/symbol index, structures pre-pass ----
  const cssRules = collectCssRules(svg, warnings);
  const idIndex = new Map();
  const idAncestors = new Map();
  collectIdIndex(svg, idIndex, idAncestors, [], 0);
  const structs = collectStructures(svg, warnings);
  const usedStructs = new Set();
  const structRef = (a, attrName, kind, what) => {
    const v = a[attrName];
    if (!v) return null;
    const m = /url\(#([^)]+)\)/.exec(v);
    if (!m) return null;
    const i = structs.indexById.get(m[1]);
    if (i == null || structs.list[i].kind !== kind) {
      warnings.push(`${what} reference "${v}" not resolvable — ignored`);
      return null;
    }
    usedStructs.add(i);
    return i;
  };

  // SVG cascade: presentation attributes < stylesheet (specificity, source order)
  // < inline style < stylesheet !important. Custom properties inherit; var()
  // resolves at apply time. ancestors = path of nodes from the root (nearest last).
  const cascade = (node, ancestors, inheritedVars) => {
    const isRoot = ancestors.length === 0;
    if (!cssRules.length && !node.attrs.style) return { attrs: node.attrs, vars: inheritedVars };
    const vars = { ...inheritedVars };
    const matched = [];
    let order = 0;
    for (const rule of cssRules) {
      order++;
      if (matchChain(rule.chain, node, ancestors, isRoot)) matched.push({ rule, order });
    }
    matched.sort((a, b) => (a.rule.spec - b.rule.spec) || (a.order - b.order));
    const attrs = { ...node.attrs };
    const important = {};
    for (const { rule } of matched) {
      for (const [prop, value] of Object.entries(rule.decls)) {
        if (rule.important) important[prop] = value; else attrs[prop] = value;
      }
      Object.assign(vars, rule.custom);
    }
    if (node.attrs.style) {
      const inl = parseInlineStyle(node.attrs.style, warnings, vars);
      Object.assign(attrs, inl.decls);
      Object.assign(vars, inl.custom);
    }
    Object.assign(attrs, important);
    const out = {};
    for (const [k, v] of Object.entries(attrs)) {
      const rv = resolveVars(v, vars, warnings);
      if (rv !== null) out[k] = rv;
    }
    return { attrs: out, vars };
  };

  // ---- walk the tree ----
  const elements = [];        // { shape, styleIndex, matrix, clipRef?, maskRef?, paintPattern? }
  const styleEntries = [];
  const styleIndex = new Map();
  const elementLabels = [];
  const labeled = new Set();
  const inheritableKeys = ['fill', 'fillOpacity', 'stroke', 'strokeOpacity', 'strokeWidth', 'lineCap', 'lineJoin', 'dash', 'evenodd'];

  const rootStyle = { fill: '#000000', fillOpacity: 1, stroke: null, strokeOpacity: 1, strokeWidth: 1, lineCap: 'butt', lineJoin: 'miter', dash: null, evenodd: false, explicitFill: false };
  const rootCascade = cascade(svg, [], {});
  for (const [k, v] of Object.entries(readPresentationAttrs(rootCascade.attrs, warnings, gradIndex))) {
    if (v !== undefined) rootStyle[k] = v;
  }
  if (rootCascade.attrs.fill !== undefined && rootCascade.attrs.fill !== 'none') rootStyle.explicitFill = true;

  // ---- v0.3 ANIM: SMIL as typed data ----
  const animations = [];
  const rootAnims = [];
  const walkChildren = svg.children.filter((n) => typeof n === 'object' && (n.tag === 'animate' || n.tag === 'animateTransform'));
  for (const a of walkChildren) {
    const e = parseAnimEntry(a, warnings, scale);
    if (e) { e.target = 0; e.kind2 = 'canvas'; rootAnims.push(e); }
  }
  const restChildren = svg.children.filter((n) => !(typeof n === 'object' && (n.tag === 'animate' || n.tag === 'animateTransform')));

  walk(restChildren, rootMatrix, rootStyle, 0, { clip: null, mask: null }, new Set(), [svg], rootCascade.vars);

  for (const s of collectStopAnims(gradients)) {
    const e = parseAnimEntry(s.node, warnings, scale);
    if (e) { e.target = s.stopIdx; e.kind2 = 'stop'; animations.push(e); }
  }
  animations.push(...rootAnims);

  // ---- v0.3-proto helpers: element encoding shared by shapes/text/use-expansion ----
  function encodeElement(shape, a, m, inheritedStyle, refs, labelChildren, animNodes = []) {
    if (a.opacity != null && a.opacity !== '1') warnings.push('element opacity not carried (v1)');
    if (a.filter) warnings.push('filter ignored (not carried)');
    let paintPattern = null;
    const a2 = { ...a };
    const fillRef = a2.fill && /url\(#([^)]+)\)/.exec(a2.fill);
    if (fillRef) {
      const pi = structs.indexById.get(fillRef[1]);
      if (pi != null && structs.list[pi].kind === 'pattern') {
        paintPattern = pi;
        usedStructs.add(pi);
        a2.fill = undefined; // paint comes from the sentinel, not the style entry
      }
    }
    const ctxColor = inheritedStyle.explicitFill && typeof inheritedStyle.fill === 'string' && inheritedStyle.fill.startsWith('#') ? inheritedStyle.fill : null;
    const own = readPresentationAttrs(a2, warnings, gradIndex, ctxColor);
    const style = { ...inheritedStyle };
    for (const k of inheritableKeys) if (own[k] !== undefined) style[k] = own[k];
    // currentColor rides the extended-paint sentinel (paintType 1) so the host
    // page keeps controlling the tint; the static entry keeps the stroke chrome
    // (width/caps/join/dash) via a style flag so it is not lost with the paint
    let ccMask = 0;
    // An RGBA entry carries opacity when the mask overrides its RGB.
    if (style.fill === 'CURRENT_COLOR') {
      ccMask |= 1;
      style.fill = style.fillOpacity < 1 ? '#000000' : undefined;
    }
    if (style.stroke === 'CURRENT_COLOR') {
      ccMask |= 2;
      style.stroke = style.strokeOpacity < 1 ? '#000000' : undefined;
      if (style.strokeWidth !== undefined || style.lineCap || style.lineJoin || style.dash) style.strokeChrome = true;
    }
    const key = styleKey(style);
    let sIdx = styleIndex.get(key);
    if (sIdx === undefined) {
      sIdx = styleEntries.length;
      styleEntries.push(style);
      styleIndex.set(key, sIdx);
    }
    const clipRef = refs.clip ?? structRef(a, 'clip-path', 'clipPath', 'clip-path');
    const maskRef = refs.mask ?? structRef(a, 'mask', 'mask', 'mask');
    const idx = elements.length;
    elements.push({ shape, styleIndex: sIdx, matrix: m, clipRef, maskRef, paintPattern, ccMask });
    const name = a['aria-label']?.trim() || labelChildren.find(c => c.tag === 'title')?.text || '';
    const desc = labelChildren.find(c => c.tag === 'desc')?.text || '';
    if (name || desc) {
      elementLabels.push({ index: idx, name, desc });
      labeled.add(idx);
    }
    for (const an of animNodes) {
      const e = parseAnimEntry(an, warnings, scale);
      if (e) { e.target = idx + 1; e.kind2 = 'element'; animations.push(e); }
    }
    return idx;
  }

  function expandUse(node, matrix, inheritedStyle, refs, depth, visiting) {
    if (depth > MAX_DEPTH) { warnings.push('use nesting too deep — skipped'); return; }
    const href = node.attrs.href || node.attrs['xlink:href'];
    if (!href || !href.startsWith('#')) { warnings.push('<use> without a #href target skipped'); return; }
    if (visiting.has(href)) { warnings.push(`<use> cycle at ${href} — skipped`); return; }
    const target = idIndex.get(href.slice(1));
    if (!target) { warnings.push(`<use> target ${href} not found — skipped`); return; }
    const nextVisiting = new Set(visiting); nextVisiting.add(href);
    const nu = (v) => { const x = parseFloat(v); return Number.isFinite(x) ? x : 0; };
    let m = matrix;
    if (node.attrs.transform) m = mul(m, parseTransform(node.attrs.transform));
    const tx = nu(node.attrs.x), ty = nu(node.attrs.y);
    if (tx || ty) m = mul(m, T([tx, ty]));
    // use presentation attributes override the target's own (SVG semantics)
    const usePaint = {};
    for (const k of ['fill', 'stroke', 'stroke-width', 'opacity', 'fill-opacity', 'stroke-opacity']) {
      if (node.attrs[k] !== undefined) usePaint[k] = node.attrs[k];
    }
    const { attrs: targetAttrs } = cascade(target, idAncestors.get(target) ?? [svg], {});
    const a = { ...targetAttrs, ...usePaint };
    if (target.tag === 'symbol' && target.attrs.viewBox) {
      warnings.push(`symbol ${href}: viewBox scaling approximated (translate only)`);
    }
    if (target.tag === 'g' || target.tag === 'a' || target.tag === 'switch' || target.tag === 'symbol') {
      const own = readPresentationAttrs(a, warnings, gradIndex);
      const st = { ...inheritedStyle };
      for (const k of inheritableKeys) if (own[k] !== undefined) st[k] = own[k];
      walk(target.children, m, st, depth + 1, refs, nextVisiting, [...(idAncestors.get(target) ?? [svg]), target], {});
    } else if (SUPPORTED_SHAPES.has(target.tag)) {
      const shape = buildShape(target.tag, a, warnings);
      if (shape) encodeElement(shape, a, m, inheritedStyle, refs, []);
    } else if (target.tag === 'use') {
      expandUse(target, m, inheritedStyle, refs, depth + 1, nextVisiting);
    } else if (target.tag !== 'linearGradient' && target.tag !== 'radialGradient' && target.tag !== 'clipPath' && target.tag !== 'mask' && target.tag !== 'pattern') {
      warnings.push(`<use> target ${href} is <${target.tag}> — not renderable content`);
    }
  }

  function walk(nodes, matrix, inheritedStyle, depth, refs, visiting, chain, cssVars) {
    if (depth > MAX_DEPTH) { warnings.push(`nesting deeper than ${MAX_DEPTH} skipped`); return; }
    for (const node of nodes) {
      const tag = node.tag;
      if (tag === 'title' || tag === 'desc') continue;
      if (tag === 'animate' || tag === 'animateTransform') continue; // consumed by parent (element/group/root)
      if (tag === 'animateMotion' || tag === 'set') { warnings.push(`<${tag}> not carried (v1)`); continue; }
      if (tag === 'g' || tag === 'a' || tag === 'switch') {
        const { attrs: a, vars: myVars } = cascade(node, chain, cssVars);
        const ownRefs = {
          clip: structRef(a, 'clip-path', 'clipPath', 'clip-path') ?? refs.clip,
          mask: structRef(a, 'mask', 'mask', 'mask') ?? refs.mask,
        };
        if (a.filter) warnings.push(`<${tag}> filter ignored (not carried)`);
        if (a.opacity != null && a.opacity !== '1') warnings.push('group opacity not carried (v1)');
        const ctxColor = typeof inheritedStyle.fill === 'string' && inheritedStyle.fill.startsWith('#') ? inheritedStyle.fill : null;
        const own = readPresentationAttrs(a, warnings, gradIndex, ctxColor);
        const style = { ...inheritedStyle };
        for (const k of inheritableKeys) if (own[k] !== undefined) style[k] = own[k];
        let m = matrix;
        if (node.attrs.transform) m = mul(matrix, parseTransform(node.attrs.transform));
        const start = elements.length;
        walk(node.children, m, style, depth + 1, ownRefs, visiting, [...chain, node], myVars);
        const end = elements.length;
        // transform animations on a group distribute exactly to every descendant
        for (const c of node.children) {
          if (typeof c === 'object' && c.tag === 'animateTransform') {
            const e = parseAnimEntry(c, warnings, scale);
            if (e) {
              for (let i = start; i < end; i++) animations.push({ ...e, target: i + 1, kind2: 'element', additive: 1 });
            }
          } else if (typeof c === 'object' && c.tag === 'animate') {
            warnings.push(`animation on <${tag}> not carried (only transforms distribute to children)`);
          }
        }
        continue;
      }
      if (tag === 'use') { expandUse(node, matrix, inheritedStyle, refs, depth, visiting); continue; }
      if (tag === 'defs' || tag === 'symbol') continue; // collected pre-walk / rendered only via <use>
      if (tag === 'linearGradient' || tag === 'radialGradient') continue; // collected pre-walk
      if (tag === 'clipPath' || tag === 'mask' || tag === 'pattern') continue; // collected pre-walk
      if (tag === 'script') { warnings.push('<script> dropped (executable content is never carried by the format)'); continue; }
      if (tag === 'style') { continue; } // CSS resolved statically; unresolvable rules already warned
      if (SKIP_TAGS.has(tag)) { warnings.push(`<${tag}> skipped (not supported)`); continue; }
      if (UNSUPPORTED_WARN.has(tag)) {
        warnings.push(`<${tag}> skipped (not supported)`);
        continue;
      }
      if (tag === 'text') {
        const { attrs: a } = cascade(node, chain, cssVars);
        const shape = buildTextShape(a, node, warnings);
        const m = a.transform ? mul(matrix, parseTransform(a.transform)) : matrix;
        const anims = node.children.filter(c => c.tag === 'animate' || c.tag === 'animateTransform');
        if (shape) encodeElement(shape, a, m, inheritedStyle, refs, node.children, anims);
        continue;
      }
      if (!SUPPORTED_SHAPES.has(tag)) {
        warnings.push(`<${tag}> unknown, skipped`);
        continue;
      }

      const { attrs: a } = cascade(node, chain, cssVars);
      const shape = buildShape(tag, a, warnings);
      if (!shape) continue;
      let m = matrix;
      if (node.attrs.transform) m = mul(matrix, parseTransform(node.attrs.transform));
      const animNodes = node.children.filter((c) => typeof c === 'object' && (c.tag === 'animate' || c.tag === 'animateTransform'));
      for (const c of node.children) {
        if (typeof c === 'object' && (c.tag === 'animateMotion' || c.tag === 'set')) warnings.push(`<${c.tag}> not carried (v1)`);
      }
      encodeElement(shape, a, m, inheritedStyle, refs, node.children, animNodes);
    }
  }

  if (elements.length === 0) warnings.push('no supported geometry found');

  // ---- repetition pass: translation-invariant repeats become DEF templates ----
  const templates = [];          // { id, element } (single-element templates, v0.2)
  const instanceOf = new Map();  // element index → instance descriptor
  buildTemplates();

  function buildTemplates() {
    if (elements.length < 2) return;
    const groups = new Map();
    elements.forEach((el, i) => {
      if (labeled.has(i)) return;
      // DEF currently serializes only styleIndex, matrix and geometry.
      if (el.clipRef != null || el.maskRef != null || el.paintPattern != null || el.ccMask) return;
      const [a, b, c, d] = el.matrix;
      if (a * d === b * c) return; // relative instances require an inverse
      const k = templateKey(el);
      if (!k) return;
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(i);
    });
    let nextId = 0;
    for (const idxs of groups.values()) {
      if (idxs.length < 2) continue;
      const rep = idxs[0];
      const id = nextId++;
      templates.push({ id, element: elements[rep] });
      for (const i of idxs) instanceOf.set(i, { tmplId: id, repMatrix: elements[rep].matrix, repFirst: firstPointOf(elements[rep].shape), first: firstPointOf(elements[i].shape) });
    }
  }

  function firstPointOf(shape) {
    switch (shape.kind) {
      case 'rect': return [shape.x, shape.y];
      case 'circle': case 'ellipse': return [shape.cx, shape.cy];
      case 'line': return [shape.x1, shape.y1];
      case 'polyline': case 'polygon': case 'path': return shape.pts ? shape.pts[0] : (shape.segs.find((s) => s.pts.length)?.pts[0] ?? [0, 0]);
      default: return [0, 0];
    }
  }

  function templateKey(el) {
    const s = el.shape;
    let body;
    switch (s.kind) {
      case 'rect': body = `r${s.w},${s.h},${s.rx},${s.ry}`; break;
      case 'circle': body = `c${s.r}`; break;
      case 'ellipse': body = `e${s.rx},${s.ry}`; break;
      case 'line': body = `l${s.x2 - s.x1},${s.y2 - s.y1}`; break;
      case 'polyline': case 'polygon': body = relPts(s.pts); break;
      case 'path': body = relPath(s.segs); break;
      default: return null;
    }
    if (body == null) return null;
    return `${s.kind}|${el.styleIndex}|${body}`;
  }

  function relPts(pts) {
    const [px, py] = pts[0];
    return pts.map(([x, y]) => `${toFixed(x, scale) - toFixed(px, scale)},${toFixed(y, scale) - toFixed(py, scale)}`).join(';');
  }

  function relPath(segs) {
    const first = segs.find((s) => s.pts.length)?.pts[0];
    if (!first) return null;
    let out = '';
    for (const s of segs) {
      out += s.cmd;
      if (s.arc) out += `${s.arc.rx},${s.arc.ry},${Math.round(s.arc.rot)},${s.arc.largeArc ? 1 : 0},${s.arc.sweep ? 1 : 0}:`;
      for (const [x, y] of s.pts) out += `${toFixed(x, scale) - toFixed(first[0], scale)},${toFixed(y, scale) - toFixed(first[1], scale)};`;
    }
    return out;
  }

  // ---- chunks ----
  const fileA11y = {
    name: svg.attrs['aria-label']?.trim() || svg.children.find((n) => n.tag === 'title')?.text || '',
    desc: svg.children.find((n) => n.tag === 'desc')?.text || '',
  };

  // ---- v0.3: structure content encoded post-walk so style interning is shared ----
  const rootForStructs = { fill: '#000000', fillOpacity: 1, stroke: null, strokeOpacity: 1, strokeWidth: 1, lineCap: 'butt', lineJoin: 'miter', dash: null, evenodd: false };
  function encodeStructContent(st) {
    const els = [];
    const walkS = (nodes, matrix, inheritedStyle, depth) => {
      if (depth > MAX_DEPTH) return;
      for (const node of nodes) {
        if (typeof node === 'string') continue;
        const tag = node.tag;
        if (tag === 'title' || tag === 'desc') continue;
        if (tag === 'g' || tag === 'a' || tag === 'switch') {
          let m = matrix;
          if (node.attrs.transform) m = mul(matrix, parseTransform(node.attrs.transform));
          const own = readPresentationAttrs(node.attrs, warnings, gradIndex);
          const style = { ...inheritedStyle };
          for (const k of inheritableKeys) if (own[k] !== undefined) style[k] = own[k];
          walkS(node.children, m, style, depth + 1);
          continue;
        }
        if (!SUPPORTED_SHAPES.has(tag)) { warnings.push(`<${tag}> inside ${st.kind} skipped (v1)`); continue; }
        if (node.attrs.use) warnings.push(`<use> inside ${st.kind} skipped (v1)`);
        if (node.attrs['clip-path'] || node.attrs.mask || node.attrs.filter) warnings.push(`clip/mask/filter on ${st.kind} content ignored (v1)`);
        const shape = buildShape(tag, node.attrs, warnings);
        if (!shape) continue;
        let m = matrix;
        if (node.attrs.transform) m = mul(matrix, parseTransform(node.attrs.transform));
        const own = readPresentationAttrs(node.attrs, warnings, gradIndex);
        const style = { ...inheritedStyle };
        for (const k of inheritableKeys) if (own[k] !== undefined) style[k] = own[k];
        const key = styleKey(style);
        let sIdx = styleIndex.get(key);
        if (sIdx === undefined) {
          sIdx = styleEntries.length;
          styleEntries.push(style);
          styleIndex.set(key, sIdx);
        }
        els.push({ shape, styleIndex: sIdx, matrix: m });
      }
    };
    walkS(st.node.children, [1, 0, 0, 1, 0, 0], rootForStructs, 0);
    return els;
  }
  const structContent = new Map();
  for (let i = 0; i < structs.list.length; i++) {
    structContent.set(i, usedStructs.has(i) ? encodeStructContent(structs.list[i]) : []);
  }

  const styleChunk = styleEntries.length ? writeStyleChunk(styleEntries, scale) : null;
  const defChunk = templates.length ? writeDefChunk(templates, scale) : null;
  const gradChunk = gradients.length ? writeGradChunk(gradients) : null;
  const structChunk = structs.list.length ? writeStructChunk(structs.list, structContent, scale) : null;
  const a11yChunk = writeA11yChunk(fileA11y, elementLabels);
  const metaChunk = opts.generator != null ? writeMetaChunk(opts.generator) : null;

  const animChunk = animations.length ? writeAnimChunk(animations, scale) : null;

  // version 3 only when a v3 feature is used — plain icons stay byte-identical v2 files
  const instances = computeInstances(elements, instanceOf, scale);
  const needsV3 = elements.some((e) => e.shape.kind === 'text' || e.paintPattern != null || e.clipRef != null || e.maskRef != null || e.ccMask)
    || [...instances.values()].some((i) => i.rot)
    || animations.length > 0;
  const version = needsV3 ? VERSION3 : VERSION2;
  const geomChunk = writeGeomChunk(elements, instanceOf, templates, scale, styleEntries, instances);

  let payload = new ByteWriter();
  if (styleChunk) payload.raw(styleChunk);
  if (defChunk) payload.raw(defChunk);
  if (gradChunk) payload.raw(gradChunk);
  if (structChunk) payload.raw(structChunk);
  if (animChunk) payload.raw(animChunk);
  payload.raw(geomChunk);
  if (a11yChunk) payload.raw(a11yChunk);
  if (metaChunk) payload.raw(metaChunk);
  let raw = payload.toUint8Array();

  let flags = 0;
  if (styleChunk) flags |= FLAG.HAS_STYLE;
  if (defChunk) flags |= FLAG.HAS_DEF;
  if (gradChunk) flags |= FLAG.HAS_GRAD;
  if (structChunk) flags |= FLAG.HAS_STRUCT;
  if (animChunk) flags |= FLAG.HAS_ANIMATION;
  if (a11yChunk) flags |= FLAG.HAS_A11Y;
  if (opts.deflate) {
    const deflated = opts.deflate(raw);
    if (deflated.length < raw.length) {
      raw = deflated;
      flags |= FLAG.COMPRESSED;
    }
  }

  const head = new ByteWriter();
  head.raw(MAGIC).u8(version).u8(flags);
  head.varuint(Math.round(width)).varuint(Math.round(height)).varuint(scale);

  const bytes = new Uint8Array(head.bytes.length + raw.length);
  bytes.set(head.toUint8Array(), 0);
  bytes.set(raw, head.bytes.length);

  return { bytes, warnings, stats: { elements: elements.length, styles: styleEntries.length, templates: templates.length, gradients: gradients.length, structs: usedStructs.size, anims: animations.length, version } };
}

// ---- gradient collection ----

function collectGradients(svg, gradients, gradIndex, warnings, depth) {
  if (depth > MAX_DEPTH) return;
  const stack = [[svg, 0]];
  while (stack.length) {
    const [node, d] = stack.pop();
    if (d > MAX_DEPTH) continue;
    for (const ch of node.children) {
      if (ch.tag === 'linearGradient' || ch.tag === 'radialGradient') {
        addGradient(ch, gradients, gradIndex, warnings);
      } else {
        stack.push([ch, d + 1]);
      }
    }
  }
}

function addGradient(node, gradients, gradIndex, warnings) {
  const type = node.tag === 'linearGradient' ? 0 : 1;
  const units = node.attrs.gradientUnits === 'userSpaceOnUse' ? 1 : 0;
  if (node.attrs.spreadMethod && node.attrs.spreadMethod !== 'pad') {
    warnings.push(`gradient spreadMethod "${node.attrs.spreadMethod}" replaced by pad`);
  }
  if (node.attrs.href || node.attrs['xlink:href']) {
    warnings.push('gradient href inheritance ignored (v0.2)');
  }
  const obb = units === 0;
  const coord = (v, def) => {
    if (v == null) return def;
    const s = String(v).trim();
    if (s.endsWith('%')) {
      const pct = parseFloat(s) / 100;
      return obb ? Math.max(0, Math.min(255, Math.round(pct * 255))) : pct;
    }
    const f = parseFloat(s);
    return obb ? Math.max(0, Math.min(255, Math.round(f * 255))) : f;
  };
  let coords;
  if (type === 0) {
    coords = obb
      ? [coord(node.attrs.x1, 0), coord(node.attrs.y1, 0), coord(node.attrs.x2, 255), coord(node.attrs.y2, 0)]
      : [coord(node.attrs.x1, 0), coord(node.attrs.y1, 0), coord(node.attrs.x2, 1), coord(node.attrs.y2, 0)];
  } else {
    coords = obb
      ? [coord(node.attrs.cx, 128), coord(node.attrs.cy, 128), coord(node.attrs.r, 128)]
      : [coord(node.attrs.cx, 0.5), coord(node.attrs.cy, 0.5), coord(node.attrs.r, 0.5)];
  }
  const stops = [];
  for (const st of node.children) {
    if (st.tag !== 'stop') continue;
    const off = String(st.attrs.offset ?? '0').trim();
    const offset = off.endsWith('%') ? Math.max(0, Math.min(255, Math.round(parseFloat(off) / 100 * 255))) : Math.max(0, Math.min(255, Math.round(parseFloat(off) * 255))) || 0;
    const color = parseColor(st.attrs['stop-color'] ?? '#000000') ?? [0, 0, 0];
    const opacity = st.attrs['stop-opacity'] != null ? Math.max(0, Math.min(255, Math.round(parseFloat(st.attrs['stop-opacity']) * 255))) : 255;
    stops.push({ offset, color, opacity, node: st });
  }
  if (!stops.length) { warnings.push('gradient without stops skipped'); return; }
  let matrix = null;
  if (node.attrs.gradientTransform) {
    matrix = parseTransform(node.attrs.gradientTransform).map((v) => toFixed(v, 1));
    warnings.push('gradientTransform quantized to 0.1 precision');
  }
  const index = gradients.length;
  gradients.push({ type, units, spread: 0, coords, stops, matrix });
  if (node.attrs.id) gradIndex.set(node.attrs.id, index);
}

// SMIL → typed animation entries (v0.3-proto ANIM chunk — "not text, not JavaScript")
const ATTR_ANIM = { opacity: 0, fill: 1, 'stop-color': 2, r: 3, cx: 4, cy: 5, x: 6, y: 7, width: 8, height: 9, 'stroke-dashoffset': 10 };
const ANIM_ROTATE = 11, ANIM_TRANSLATE = 12, ANIM_SCALE = 13, ANIM_MORPH = 14, ANIM_STROKE = 15;
const ANIM_SCALARS = new Set([0, 3, 4, 5, 6, 7, 8, 9, 10]);
let stopCounter = 0;
const stopAnims = []; // { stopIdx, node }

function parseAnimEntry(node, warnings, scale) {
  const at = node.attrs || {};
  const isTransform = node.tag === 'animateTransform';
  const durMs = (s) => { const m = String(s ?? '').trim().match(/^([\d.]+)(ms|s)$/); return m ? Math.round(parseFloat(m[1]) * (m[2] === 's' ? 1000 : 1)) : 0; };
  const dur = durMs(at.dur);
  if (at.dur != null && dur === 0 && String(at.dur).trim() !== '0s' && String(at.dur).trim() !== '0ms' && String(at.dur).trim() !== '0') {
    warnings.push(`dur "${at.dur}" not parseable/zero — carried as 0s (instant)`);
  }
  let begin = durMs(at.begin);
  const beginRaw = String(at.begin ?? '').trim();
  const beginFirst = beginRaw.split(';')[0];
  if (beginFirst.startsWith('-')) {
    warnings.push(`negative begin "${at.begin}" clamped to 0 (v1)`);
    begin = 0;
  } else if (beginRaw && !/^[\d.]+(ms|s)?$/.test(beginFirst)) {
    warnings.push(`begin "${at.begin}" is interactive/non-temporal — animation becomes auto-start (v1)`);
    begin = 0;
  }
  if (beginRaw.includes(';')) { warnings.push('begin lists not carried — first begin used'); if (/^[\d.]+(ms|s)?$/.test(beginFirst)) begin = durMs(beginFirst); }
  if (at.calcMode && at.calcMode !== 'linear') warnings.push(`calcMode "${at.calcMode}" not carried — linear assumed`);
  if (at.additive === 'sum' || at.accumulate === 'sum') warnings.push('additive/accumulate not carried — replace assumed');
  let repeat = 0;
  if (at.repeatCount === 'indefinite') repeat = 1;
  else if (at.repeatCount && parseFloat(at.repeatCount) > 0) {
    const want = Math.round(parseFloat(at.repeatCount));
    repeat = Math.min(254, want) + 1;
    if (want > 254) warnings.push(`repeatCount ${want} capped at 254 (v1)`);
  }
  const freeze = at.fill === 'freeze' ? 1 : 0;
  const keyTimes = String(at.keyTimes ?? '').split(';').map(parseFloat).filter((x) => !Number.isNaN(x));
  const hasKT = keyTimes.length > 0;
  const listRaw = String(at.values ?? [at.from, at.to].filter((v) => v != null).join(';')).split(';').map((s) => s.trim()).filter(Boolean);
  if (listRaw.length < 2) { warnings.push('animation with fewer than 2 values skipped'); return null; }
  if (listRaw.length > 1024) { warnings.push('animation with more than 1024 values skipped'); return null; }
  // SMIL: browsers IGNORE an animation whose keyTimes count differs from values
  // count, or whose first/last keyTime is not 0/1 — carrying it would silently
  // kill the animation in the decoded file. Reject loudly instead.
  if (hasKT) {
    if (keyTimes.length !== listRaw.length) {
      warnings.push(`animation keyTimes count (${keyTimes.length}) ≠ values count (${listRaw.length}) — skipped (browsers would ignore it)`);
      return null;
    }
    if (Math.abs(keyTimes[0]) > 1e-9 || Math.abs(keyTimes[keyTimes.length - 1] - 1) > 1e-9) {
      warnings.push('animation keyTimes must start at 0 and end at 1 — skipped');
      return null;
    }
    for (let i = 1; i < keyTimes.length; i++) {
      if (keyTimes[i] < keyTimes[i - 1]) { warnings.push('animation keyTimes not monotonic — skipped'); return null; }
    }
  }

  const hex2u24 = (s) => { const c = parseColor(s); return c ? (c[0] << 16) | (c[1] << 8) | c[2] : null; };
  const entry = { dur, begin, repeat, freeze, hasKT, keyTimes, values: [], kind: 'scalar', attr: 0, target: 0 };
  const typeMap = { rotate: ANIM_ROTATE, translate: ANIM_TRANSLATE, scale: ANIM_SCALE };
  const enumId = isTransform ? typeMap[at.type] : ATTR_ANIM[at.attributeName] ?? (at.attributeName === 'stroke' ? ANIM_STROKE : at.attributeName === 'd' ? ANIM_MORPH : undefined);
  if (enumId === undefined) { warnings.push(`<${node.tag} ${isTransform ? at.type : at.attributeName}> not carried (v1)`); return null; }
  entry.attr = enumId;
  try {
    if (enumId === ANIM_ROTATE || enumId === ANIM_TRANSLATE || enumId === ANIM_SCALE) {
      entry.kind = enumId === ANIM_ROTATE ? 'rot' : enumId === ANIM_TRANSLATE ? 'tr' : 'sc';
      entry.values = listRaw.map((s) => s.split(/[\s,]+/).map(parseFloat));
      if (enumId === ANIM_SCALE) {
        if (entry.values.some((v) => v.length > 1)) warnings.push('non-uniform scale not carried — uniform assumed');
        entry.values = entry.values.map((v) => [v[0]]);
      }
      for (const v of entry.values) if (v.some((x) => !Number.isFinite(x))) throw new Error('bad values');
    } else if (enumId === 1 || enumId === ANIM_STROKE || enumId === 2) {
      entry.kind = 'rgb';
      entry.values = listRaw.map(hex2u24);
      if (entry.values.some((v) => v == null)) throw new Error('bad color values');
    } else if (enumId === ANIM_MORPH) {
      entry.kind = 'morph';
      entry.values = listRaw.map((d) => parsePathData(d));
      const sig = JSON.stringify(entry.values[0].map((s) => s.cmd));
      if (entry.values.some((kf) => JSON.stringify(kf.map((s) => s.cmd)) !== sig)) {
        warnings.push('path morph with mismatched structure not carried (v1)');
        return null;
      }
      if (entry.values.some((kf) => kf.some((seg) => seg.arc))) {
        warnings.push('path morph with arcs not carried (v1)');
        return null;
      }
    } else {
      entry.kind = 'scalar';
      entry.values = listRaw.map((s) => Math.round(parseFloat(s) * scale));
      if (entry.values.some((v) => !Number.isFinite(v))) throw new Error('bad values');
    }
  } catch (e) {
    warnings.push(`animation values invalid — skipped (${e.message})`);
    return null;
  }
  return entry;
}

function collectStopAnims(gradients) {
  let stopIdx = 0;
  const out = [];
  for (const g of gradients) {
    for (const st of g.stops) {
      if (st.node) {
        for (const c of st.node.children || []) {
          if (typeof c === 'object' && c.tag === 'animate') {
            out.push({ stopIdx, node: c });
          }
        }
      }
      stopIdx++;
    }
  }
  return out;
}

// ---- v0.3-proto: CSS static resolution (CSS never enters the format) ----

function collectText(node) {
  let out = typeof node.text === 'string' ? node.text : '';
  for (const c of node.children || []) {
    if (typeof c === 'string') out += c;
    else if (typeof c === 'object' && c.tag !== 'title' && c.tag !== 'desc') out += collectText(c);
  }
  return out;
}

// ---- v0.3 CSS static evaluator v2 ----
// CSS never enters the format; this resolves it to concrete presentation
// attributes at encode time. Supported: selector chains with descendant/child
// combinators, :root, specificity, source order, !important tiers, and
// var() with :root-style custom-property inheritance.

const CSS_KNOWN = new Set(['fill', 'stroke', 'stroke-width', 'fill-opacity', 'stroke-opacity', 'stroke-linecap', 'stroke-linejoin', 'stroke-dasharray', 'fill-rule', 'font-family', 'font-size', 'font-weight', 'text-anchor', 'opacity']);


function parseSimpleSelector(s) {
  const simple = { tag: null, id: null, classes: [], root: false };
  if (s.startsWith(':root')) { simple.root = true; s = s.slice(5); }
  const tm = /^([a-zA-Z][\w-]*)/.exec(s);
  if (tm) { simple.tag = tm[1]; s = s.slice(tm[1].length); }
  const im = /^#([\w-]+)/.exec(s);
  if (im) { simple.id = im[1]; s = s.slice(im[0].length); }
  for (const cm of s.matchAll(/\.([\w-]+)/g)) simple.classes.push(cm[1]);
  const residue = s.replace(/\.([\w-]+)/g, '');
  if (residue) return null; // pseudo-elements/classes/attribute leftovers
  return simple;
}

function parseSelectorChain(sel) {
  const chain = [];
  let pending = null;
  const tokens = sel.split(/\s*([>+~])\s*|\s+/).filter((x) => x !== undefined && x !== '');
  for (const t of tokens) {
    if (t === '>' || t === '+' || t === '~') { pending = t; continue; }
    const simple = parseSimpleSelector(t);
    if (!simple) return null;
    chain.push({ comb: chain.length ? (pending || ' ') : null, simple });
    pending = null;
  }
  return chain.length ? chain : null;
}

function chainSpecificity(chain) {
  let b = 0, c = 0;
  for (const { simple } of chain) {
    if (simple.id) b += 10; // id column, scaled — beats any class count
    b += simple.classes.length + (simple.root ? 1 : 0);
    if (simple.tag && simple.tag !== '*') c += 1;
  }
  return b * 100 + c;
}

function matchSimpleSelector(simple, node, isRoot) {
  if (simple.root) return isRoot;
  if (simple.tag && simple.tag !== '*' && simple.tag !== node.tag) return false;
  if (simple.id && node.attrs.id !== simple.id) return false;
  if (simple.classes.length) {
    const have = new Set(String(node.attrs.class ?? '').split(/\s+/));
    if (!simple.classes.every((cl) => have.has(cl))) return false;
  }
  return true;
}

function matchChain(chain, node, ancestors, isRoot) {
  if (!matchSimpleSelector(chain[chain.length - 1].simple, node, isRoot)) return false;
  let ai = ancestors.length - 1;
  for (let i = chain.length - 2; i >= 0; i--) {
    const { comb, simple } = chain[i];
    if (comb === '>') {
      if (ai < 0) return false;
      if (!matchSimpleSelector(simple, ancestors[ai], ai === 0)) return false;
      ai--;
    } else {
      let found = false;
      while (ai >= 0) {
        if (matchSimpleSelector(simple, ancestors[ai], ai === 0)) { found = true; ai--; break; }
        ai--;
      }
      if (!found) return false;
    }
  }
  return true;
}

function collectCssRules(svg, warnings) {
  const rules = [];
  let droppedRules = 0, droppedDecls = 0, stylesSeen = 0;
  const stack = [svg];
  while (stack.length) {
    const node = stack.pop();
    for (const ch of node.children || []) {
      if (typeof ch !== 'object') continue;
      if (ch.tag === 'style') {
        stylesSeen++;
        const cssText = collectText(ch).replace(/\/\*[\s\S]*?\*\//g, '');
        if (/@[a-zA-Z-]+/.test(cssText)) droppedRules++;
        for (const m of cssText.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
          for (const sel of m[1].split(',')) {
            const chain = parseSelectorChain(sel.trim());
            if (!chain) { droppedRules++; continue; }
            const decls = {}, custom = {};
            let important = false;
            for (const d of m[2].split(';')) {
              const i = d.indexOf(':');
              if (i < 0) continue;
              const prop = d.slice(0, i).trim().toLowerCase();
              const raw = d.slice(i + 1).trim();
              if (!prop || !raw) continue;
              const imp = /!\s*important\s*$/.test(raw);
              const value = raw.replace(/!\s*important\s*$/, '').trim();
              if (!value) continue;
              if (prop.startsWith('--')) { custom[prop] = value; continue; }
              if (!CSS_KNOWN.has(prop) || value.includes('calc(')) { droppedDecls++; continue; }
              if (imp) important = true;
              decls[prop] = value;
            }
            if (Object.keys(decls).length || Object.keys(custom).length) {
              rules.push({ chain, spec: chainSpecificity(chain), decls, custom, important });
            }
          }
        }
      } else if (ch.tag !== 'defs') {
        stack.push(ch);
      }
    }
  }
  if (stylesSeen && droppedRules) warnings.push(`CSS: ${droppedRules} rule group(s) unsupported (pseudo/media/at-rules/sibling-combinators) — dropped`);
  if (droppedDecls) warnings.push(`CSS: ${droppedDecls} declaration(s) unsupported — dropped`);
  return rules;
}

function resolveVars(value, vars, warnings) {
  if (!value.includes('var(')) return value;
  const out = value.replace(/var\(\s*(--[\w-]+)\s*(?:,\s*([^()]*))?\)/g, (m, name, fallback) => {
    if (vars[name] != null) return vars[name];
    if (fallback != null && fallback.trim() !== '') return fallback.trim();
    return '\u0000';
  });
  if (out.includes('\u0000')) { warnings.push('CSS var() unresolved — declaration dropped'); return null; }
  if (out.includes('var(')) { warnings.push('CSS var() nested too deep — declaration dropped'); return null; }
  return out;
}

function parseInlineStyle(s, warnings, vars) {
  const decls = {}, custom = {};
  let dropped = 0;
  for (const d of String(s).split(';')) {
    const i = d.indexOf(':');
    if (i < 0) continue;
    const prop = d.slice(0, i).trim().toLowerCase();
    const raw = d.slice(i + 1).trim();
    if (!prop || !raw) continue;
    const value = raw.replace(/!\s*important\s*$/, '').trim();
    if (!value) continue;
    if (prop.startsWith('--')) { custom[prop] = value; continue; }
    if (!CSS_KNOWN.has(prop) || value.includes('calc(')) { dropped++; continue; }
    decls[prop] = value;
  }
  if (dropped) warnings.push(`style attribute: ${dropped} unsupported declaration(s) ignored`);
  return { decls, custom };
}

function collectIdIndex(svg, index, ancestors, path, depth) {
  if (depth > 32) return;
  for (const ch of svg.children || []) {
    if (typeof ch !== 'object') continue;
    const p = [...path, svg];
    if (ch.attrs.id && !index.has(ch.attrs.id)) {
      index.set(ch.attrs.id, ch);
      ancestors.set(ch, p);
    }
    collectIdIndex(ch, index, ancestors, p, depth + 1);
  }
}

function collectStructures(svg, warnings) {
  const list = [];
  const indexById = new Map();
  const stack = [[svg, 0]];
  while (stack.length) {
    const [node, d] = stack.pop();
    if (d > MAX_DEPTH) continue;
    for (const ch of node.children || []) {
      if (typeof ch !== 'object' || !ch.tag) continue;
      if (ch.tag === 'clipPath' || ch.tag === 'mask' || ch.tag === 'pattern') {
        const idx = list.length;
        if (ch.attrs.id) indexById.set(ch.attrs.id, idx);
        if (ch.tag === 'pattern' && ch.attrs.patternTransform) warnings.push('patternTransform ignored (v1)');
        if (ch.tag === 'clipPath' && ch.attrs.clipPathUnits === 'objectBoundingBox') warnings.push('clipPathUnits=objectBoundingBox approximated as userSpace');
        if (ch.tag === 'mask' && (ch.attrs.maskUnits || ch.attrs.maskContentUnits)) warnings.push('mask units attributes approximated');
        list.push({ kind: ch.tag, id: ch.attrs.id, node: ch });
      } else if (ch.tag !== 'linearGradient' && ch.tag !== 'radialGradient') {
        stack.push([ch, d + 1]);
      }
    }
  }
  return { list, indexById };
}

function buildTextShape(a, node, warnings) {
  const n = (v, d) => { const x = parseFloat(v); return Number.isFinite(x) ? x : d; };
  const positioned = [];
  const visitT = (nd) => {
    for (const c of nd.children || []) {
      if (typeof c !== 'object') continue;
      if (c.tag === 'tspan' && (c.attrs.x || c.attrs.y || c.attrs.dx || c.attrs.dy)) positioned.push(c);
      visitT(c);
    }
  };
  visitT(node);
  if (positioned.length) warnings.push(`tspan positioning lost (${positioned.length} tspan) — text merged into parent flow`);
  if (a['font-style'] && a['font-style'] !== 'normal') warnings.push('font-style italic/oblique not carried (v1)');
  if (a['letter-spacing']) warnings.push('letter-spacing not carried (v1)');
  if (a.textLength) warnings.push('textLength not carried (v1)');
  const content = collectText(node).replace(/\s+/g, ' ').trim();
  if (!content) return null;
  // keep the first family of the list, preserving quoted multi-word names;
  // double quotes survive via &quot; when emitted (esc()), never truncate silently
  const famRaw = String(a['font-family'] ?? 'sans-serif').trim() || 'sans-serif';
  let family = famRaw;
  const q = family[0] === '"' || family[0] === "'" ? family[0] : null;
  if (q) {
    const end = family.indexOf(q, 1);
    family = end > 0 ? family.slice(1, end) : family.slice(1);
  } else {
    family = family.split(',')[0].trim();
  }
  if (!family) family = 'sans-serif';
  if (family.length > 64) { family = family.slice(0, 64); warnings.push('font-family truncated to 64 characters'); }
  const wRaw = String(a['font-weight'] ?? 'normal').trim();
  let weight = ({ normal: 400, bold: 700, bolder: 700, lighter: 300 })[wRaw] ?? parseFloat(wRaw);
  if (!Number.isFinite(weight)) weight = 400;
  weight = Math.max(100, Math.min(900, Math.round(weight / 100) * 100));
  const anchor = ({ start: 0, middle: 1, end: 2 })[String(a['text-anchor'] ?? 'start').trim()] ?? 0;
  let size = n(a['font-size'], 16);
  if (!(size > 0)) size = 16;
  if (size > 65535) { size = 65535; warnings.push('font-size clamped to 65535'); }
  const clipped = content.length > 4096;
  if (clipped) warnings.push('text content truncated to 4096 bytes');
  return { kind: 'text', x: n(a.x, 0), y: n(a.y, 0), size, weight: weight / 100, anchor, family, content: clipped ? content.slice(0, 4096) : content };
}

// ---- header helpers ----

function clampDim(v, name, warnings) {
  if (!Number.isFinite(v)) return 300;
  if (v < 0) { warnings.push(`negative ${name} clamped to 0`); return 0; }
  if (v > 65535) { warnings.push(`${name} > 65535 clamped`); return 65535; }
  return v;
}

function parseViewBox(s) {
  if (!s) return null;
  const n = String(s).trim().split(/[\s,]+/).map(Number);
  if (n.length !== 4 || n.some((v) => !Number.isFinite(v))) return null;
  return { x: n[0], y: n[1], w: n[2], h: n[3] };
}

function parseSize(attrs) {
  const num = (s) => {
    if (s == null) return null;
    const m = /^(-?[\d.]+)(px)?$/.exec(String(s).trim());
    return m ? parseFloat(m[1]) : null;
  };
  return { w: num(attrs.width), h: num(attrs.height) };
}

// ---- styles ----

function readPresentationAttrs(attrs, warnings, gradIndex, inheritedColor = null) {
  const out = {};
  const gradRef = (v) => {
    const id = /url\(#([^)]+)\)/.exec(v)?.[1];
    const idx = id != null && gradIndex.has(id) ? gradIndex.get(id) : null;
    if (idx == null) { warnings.push('gradient reference not found — replaced by none'); return null; }
    return { grad: idx };
  };
  const colorOr = (v, what) => {
    const s = String(v).trim();
    if (s === 'currentColor') {
      // deferred paint: the host page sets the CSS 'color' property at render
      // time (Feather/Bootstrap icon pattern). Carried via the extended-paint
      // sentinel — zero loss, page tint works exactly as with the original SVG.
      return 'CURRENT_COLOR';
    }
    if (s === 'context-fill' || s === 'context-stroke') {
      if (inheritedColor) return inheritedColor;
      warnings.push(`color "${s}" not resolvable statically — rendered as inherited black`);
      return '#000000';
    }
    const c = parseColor(s);
    if (!c) { warnings.push(`color "${v}" not parseable — rendered as inherited black`); return '#000000'; }
    return toHex(c);
  };
  if (attrs.fill !== undefined) {
    if (attrs.fill.trim() === 'none') out.fill = null;
    else if (attrs.fill.startsWith('url(')) {
      const g = gradRef(attrs.fill);
      if (g) out.fill = g; else out.fill = null;
    } else out.fill = colorOr(attrs.fill, 'fill');
  }
  if (attrs['fill-opacity'] !== undefined) out.fillOpacity = clamp01(parseFloat(attrs['fill-opacity']));
  if (attrs['fill-rule'] !== undefined) out.evenodd = attrs['fill-rule'].trim() === 'evenodd';
  if (attrs.stroke !== undefined) {
    if (attrs.stroke.trim() === 'none') out.stroke = null;
    else if (attrs.stroke.startsWith('url(')) {
      const g = gradRef(attrs.stroke);
      if (g) out.stroke = g; else out.stroke = null;
    } else out.stroke = colorOr(attrs.stroke, 'stroke');
  }
  if (attrs['stroke-opacity'] !== undefined) out.strokeOpacity = clamp01(parseFloat(attrs['stroke-opacity']));
  if (attrs['stroke-width'] !== undefined) out.strokeWidth = Math.max(0, parseFloat(attrs['stroke-width']) || 0);
  if (attrs['stroke-linecap'] !== undefined) out.lineCap = attrs['stroke-linecap'].trim();
  if (attrs['stroke-linejoin'] !== undefined) out.lineJoin = attrs['stroke-linejoin'].trim();
  if (attrs['stroke-dasharray'] !== undefined) {
    const v = attrs['stroke-dasharray'].trim();
    out.dash = v === 'none' ? null : v.split(/[\s,]+/).map(Number).filter(Number.isFinite);
  }
  return out;
}

const clamp01 = (v) => Math.min(1, Math.max(0, Number.isFinite(v) ? v : 1));

function styleKey(style) {
  return JSON.stringify([
    style.fill, style.explicitFill === true, Math.round((style.fillOpacity ?? 1) * 255), style.stroke, style.strokeChrome === true, Math.round((style.strokeOpacity ?? 1) * 255),
    style.strokeWidth ?? 1, style.lineCap ?? 'butt', style.lineJoin ?? 'miter', style.dash ?? null, !!style.evenodd,
  ]);
}

function writeStyleEntryBytes(w, style, scale) {
  const fill = style.fill && typeof style.fill === 'object' && style.fill.grad !== undefined
    ? { grad: style.fill.grad } : (style.fill ? parseColor(style.fill) : null);
  const fillIsGrad = style.fill && typeof style.fill === 'object' && style.fill.grad !== undefined;
  const strokeIsGrad = style.stroke && typeof style.stroke === 'object' && style.stroke.grad !== undefined;
  const stroke = style.stroke && typeof style.stroke === 'object' && style.stroke.grad !== undefined
    ? { grad: style.stroke.grad } : (style.stroke ? parseColor(style.stroke) : null);
  const fillA = Math.round((style.fillOpacity ?? 1) * 255);
  const strokeA = Math.round((style.strokeOpacity ?? 1) * 255);
  const hasWidth = (style.stroke != null || style.strokeChrome) && style.strokeWidth !== undefined;
  const caps = ({ butt: 0, round: 1, square: 2 })[style.lineCap] ?? 0;
  const joins = ({ miter: 0, round: 1, bevel: 2 })[style.lineJoin] ?? 0;
  const hasCaps = (stroke != null || style.strokeChrome) && (caps !== 0 || joins !== 0);
  const dash = (style.stroke != null || style.strokeChrome) && Array.isArray(style.dash) && style.dash.length ? style.dash : null;

  let sb = 0;
  sb |= fill ? (fillIsGrad ? 3 : fillA < 255 ? 2 : 1) : 0;
  sb |= stroke ? (strokeIsGrad ? 3 : strokeA < 255 ? 2 : 1) << 2 : 0;
  if (hasWidth) sb |= 1 << 4;
  if (hasCaps) sb |= 1 << 5;
  if (dash) sb |= 1 << 6;
  if (style.evenodd) sb |= 1 << 7;
  w.u8(sb);

  if (fill) {
    if (fillIsGrad) w.varuint(fill.grad << 1);
    else { w.rgb24(fill[0], fill[1], fill[2]); if (fillA < 255) w.u8(fillA); }
  }
  if (stroke) {
    if (strokeIsGrad) w.varuint(stroke.grad << 1);
    else { w.rgb24(stroke[0], stroke[1], stroke[2]); if (strokeA < 255) w.u8(strokeA); }
  }
  if (hasWidth) w.varuint(Math.max(0, toFixed(style.strokeWidth, scale)));
  if (hasCaps) w.u8(caps | (joins << 4));
  if (dash) { w.varuint(dash.length); for (const d of dash) w.varuint(Math.max(0, toFixed(d, scale))); }
}

function writeStyleChunk(entries, scale) {
  const w = new ByteWriter();
  const body = new ByteWriter();
  body.varuint(entries.length);
  for (const e of entries) writeStyleEntryBytes(body, e, scale);
  const b = body.toUint8Array();
  w.u8(CHUNK.STYLE).varuint(b.length).raw(b);
  return w.toUint8Array();
}

// ---- geometry ----

function computeInstances(elements, instanceOf, scale) {
  const instances = new Map();
  for (const [idx, desc] of instanceOf) {
    const inv = matInverse(desc.repMatrix);
    const tX = desc.first[0] - desc.repFirst[0];
    const tY = desc.first[1] - desc.repFirst[1];
    let X = mul(elements[idx].matrix, mul(T([tX, tY]), inv));
    // X × T(repFirst) × M_rep = rendered_e ✓ (see docs/v0.2-model.md)
    const pure = Math.abs(X[0] - 1) < 1e-9 && Math.abs(X[1]) < 1e-9 && Math.abs(X[2]) < 1e-9 && Math.abs(X[3] - 1) < 1e-9;
    let rot = null;
    if (!pure) {
      // rotation+translation form? X = [[c,-s],[s,c]] with integer-degree rotation and
      // near-integer center → rotate(deg, cx, cy) costs 3 small varints, not 6 floats
      const c = X[0], s = X[1];
      if (Math.abs(X[2] + s) < 1e-9 && Math.abs(X[3] - c) < 1e-9 && Math.abs(c * c + s * s - 1) < 1e-9) {
        const deg = Math.round(Math.atan2(s, c) * 180 / Math.PI);
        const rq = deg * Math.PI / 180;
        const cr = Math.cos(rq), sr = Math.sin(rq);
        if (deg !== 0 && Math.abs(cr - c) < 1e-6 && Math.abs(sr - s) < 1e-6) {
          const t = [X[4], X[5]];
          const d = (1 - cr) * (1 - cr) + sr * sr;
          if (Math.abs(d) > 1e-12) {
            const cx = ((1 - cr) * t[0] - sr * t[1]) / d;
            const cy = (sr * t[0] + (1 - cr) * t[1]) / d;
            const fcx = Math.round(cx * scale), fcy = Math.round(cy * scale);
            if (Math.abs(cx - fcx / scale) < 1e-6 && Math.abs(cy - fcy / scale) < 1e-6) {
              rot = { deg, cx: fcx, cy: fcy };
            }
          }
        }
      }
    }
    instances.set(idx, pure ? { tmplId: desc.tmplId, tx: X[4], ty: X[5] } : rot ? { tmplId: desc.tmplId, rot } : { tmplId: desc.tmplId, matrix: X });
  }
  return instances;
}

function writeGeomChunk(elements, instanceOf, templates, scale, styleEntries, instances) {
  const fx = (v) => toFixed(v, scale);
  const u = (n) => Math.max(0, n);

  // element id → template id (representatives keep their place as instances too)
  const tmplOf = new Map();
  for (const [idx, desc] of instanceOf) tmplOf.set(idx, desc.tmplId);

  const body = new ByteWriter();
  body.varuint(elements.length);

  // translate-only instances delta-encode against the previous instance
  // (MVT-style: grid steps become 1-byte varints that deflate loves)
  let prevTx = 0, prevTy = 0;

  for (let i = 0; i < elements.length; i++) {
    const el = elements[i];
    if (tmplOf.has(i)) {
      // instance (the representative becomes an identity instance)
      const inst = instances.get(i);
      body.u8(SHAPE.INSTANCE);
      body.varuint(inst.tmplId);
      if (inst.rot) {
        body.u8(2);
        body.varint(inst.rot.deg).varint(inst.rot.cx).varint(inst.rot.cy);
      } else if (inst.matrix) {
        body.u8(1);
        for (const v of inst.matrix) body.varint(fx(v));
      } else {
        body.u8(0);
        body.varint(fx(inst.tx) - prevTx).varint(fx(inst.ty) - prevTy);
        prevTx = fx(inst.tx); prevTy = fx(inst.ty);
      }
      continue;
    }
    const hasTransform = !isIdentity(el.matrix);
    let eb = shapeTypeByte(el.shape.kind);
    if (hasTransform) eb |= 1 << 4;
    if (el.clipRef != null) eb |= 1 << 6;
    if (el.maskRef != null) eb |= 1 << 7;
    body.u8(eb);
    if (el.paintPattern != null) {
      // extended paint sentinel (v3): styleIndex slot = VARUINT_MAX → paintType · paintIdx · style entry
      body.varuint(VARUINT_MAX);
      body.u8(0); // 0 = pattern
      body.varuint(el.paintPattern);
      writeStyleEntryBytes(body, styleEntries[el.styleIndex], scale);
    } else if (el.ccMask) {
      // deferred paint (v3): paintType 1 · mask (bit0 fill · bit1 stroke) · style entry
      body.varuint(VARUINT_MAX);
      body.u8(1);
      body.u8(el.ccMask);
      writeStyleEntryBytes(body, styleEntries[el.styleIndex], scale);
    } else {
      body.varuint(el.styleIndex);
    }
    if (el.clipRef != null) body.varuint(el.clipRef);
    if (el.maskRef != null) body.varuint(el.maskRef);
    if (hasTransform) for (const v of el.matrix) body.varint(fx(v));
    writeShapeData(body, el.shape, fx, u, scale);
  }

  const w = new ByteWriter();
  const b = body.toUint8Array();
  w.u8(CHUNK.GEOM).varuint(b.length).raw(b);
  return w.toUint8Array();
}

function shapeTypeByte(kind) {
  return ({ rect: SHAPE.RECT, circle: SHAPE.CIRCLE, ellipse: SHAPE.ELLIPSE, line: SHAPE.LINE, polyline: SHAPE.POLYLINE, polygon: SHAPE.POLYGON, path: SHAPE.PATH, text: SHAPE.TEXT })[kind];
}

// ---- v0.3: ANIM chunk (declarative animation as typed data) ----

function writeAnimChunk(entries, scale) {
  const w = new ByteWriter();
  const body = new ByteWriter();
  body.varuint(entries.length);
  for (const e of entries) {
    body.varuint(e.target);
    body.u8(e.attr);
    body.varuint(e.dur).varuint(e.begin).u8(e.repeat).u8((e.hasKT ? 1 : 0) | (e.freeze ? 2 : 0) | ((e.additive ? 1 : 0) << 2));
    body.varuint(e.values.length);
    if (e.hasKT) for (const t of e.keyTimes) body.u8(Math.max(0, Math.min(255, Math.round(t * 255))));
    if (e.kind === 'scalar') for (const v of e.values) body.varint(v);
    else if (e.kind === 'rgb') for (const v of e.values) body.u24(v);
    else if (e.kind === 'rot') for (const v of e.values) { body.varint(Math.round(v[0])).varint(Math.round((v[1] || 0) * scale)).varint(Math.round((v[2] || 0) * scale)); }
    else if (e.kind === 'tr') for (const v of e.values) { body.varint(Math.round(v[0] * scale)).varint(Math.round((v[1] || 0) * scale)); }
    else if (e.kind === 'sc') for (const v of e.values) body.varint(Math.round(v[0] * scale));
    else if (e.kind === 'morph') {
      body.varuint(e.values[0].length); // segsPerKf — uniform (checked at parse)
      for (const seg of e.values[0]) body.u8(seg.cmd.charCodeAt(0));
      let prev = null;
      for (const kf of e.values) {
        for (let s = 0; s < kf.length; s++) {
          const flat = kf[s].pts.flat().map((x) => Math.round(x * scale));
          const pf = prev ? prev[s].pts.flat().map((x) => Math.round(x * scale)) : null;
          for (let k = 0; k < flat.length; k++) body.varint(pf ? flat[k] - pf[k] : flat[k]);
        }
        prev = kf;
      }
    }
  }
  const b = body.toUint8Array();
  w.u8(CHUNK.ANIM).varuint(b.length).raw(b);
  return w.toUint8Array();
}

// ---- v0.3: STRUCT chunk (clipPath / mask / pattern content trees) ----

function writeStructChunk(list, content, scale) {
  const body = new ByteWriter();
  body.varuint(list.length);
  const fx = (v) => toFixed(v, scale);
  const u = (n) => Math.max(0, n);
  for (let i = 0; i < list.length; i++) {
    const st = list[i];
    const kind = st.kind === 'clipPath' ? 0 : st.kind === 'mask' ? 1 : 2;
    body.u8(kind);
    if (kind === 2) {
      const pAttrs = st.node.attrs;
      const nu = (v, d) => { const x = parseFloat(v); return Number.isFinite(x) ? x : d; };
      const units = pAttrs.patternUnits === 'userSpaceOnUse' ? 1 : 0;
      body.varuint(u(fx(units ? nu(pAttrs.width, 0) : 1))).varuint(u(fx(units ? nu(pAttrs.height, 0) : 1)));
      body.u8(units);
    }
    const els = content.get(i) ?? [];
    body.varuint(els.length);
    for (const el of els) {
      const hasTransform = !isIdentity(el.matrix);
      let eb = shapeTypeByte(el.shape.kind);
      if (hasTransform) eb |= 1 << 4;
      body.u8(eb);
      body.varuint(el.styleIndex);
      if (hasTransform) for (const v of el.matrix) body.varint(fx(v));
      writeShapeData(body, el.shape, fx, u, scale);
    }
  }
  const w = new ByteWriter();
  const b = body.toUint8Array();
  w.u8(CHUNK.STRUCT).varuint(b.length).raw(b);
  return w.toUint8Array();
}

function writeShapeData(body, s, fx, u, scale) {
  switch (s.kind) {
    case 'rect':
      body.varint(fx(s.x)).varint(fx(s.y)).varuint(u(fx(s.w))).varuint(u(fx(s.h)))
        .varuint(u(fx(s.rx))).varuint(u(fx(s.ry)));
      break;
    case 'circle':
      body.varint(fx(s.cx)).varint(fx(s.cy)).varuint(u(fx(s.r)));
      break;
    case 'ellipse':
      body.varint(fx(s.cx)).varint(fx(s.cy)).varuint(u(fx(s.rx))).varuint(u(fx(s.ry)));
      break;
    case 'line':
      body.varint(fx(s.x1)).varint(fx(s.y1)).varint(fx(s.x2)).varint(fx(s.y2));
      break;
    case 'polyline':
    case 'polygon': {
      body.varuint(s.pts.length);
      body.varint(fx(s.pts[0][0])).varint(fx(s.pts[0][1]));
      let px = fx(s.pts[0][0]), py = fx(s.pts[0][1]);
      for (let i = 1; i < s.pts.length; i++) {
        const X = fx(s.pts[i][0]), Y = fx(s.pts[i][1]);
        body.varint(X - px).varint(Y - py);
        px = X; py = Y;
      }
      break;
    }
    case 'text':
      body.varint(fx(s.x)).varint(fx(s.y)).varuint(u(fx(s.size)));
      body.u8(s.weight).u8(s.anchor).lenpfxUtf8(s.family).lenpfxUtf8(s.content);
      break;
    case 'path': {
      const cmdId = { M: CMD.M, L: CMD.L, C: CMD.C, Q: CMD.Q, A: CMD.A, Z: CMD.Z };
      // group consecutive same-command segments into runs (v0.2)
      const runs = [];
      for (const seg of s.segs) {
        if (runs.length && runs[runs.length - 1].cmd === seg.cmd) runs[runs.length - 1].segs.push(seg);
        else runs.push({ cmd: seg.cmd, segs: [seg] });
      }
      body.varuint(runs.length);
      let penX = 0, penY = 0, subX = 0, subY = 0, firstPoint = true;
      const writePoint = (pt) => {
        const X = fx(pt[0]), Y = fx(pt[1]);
        if (firstPoint) { body.varint(X).varint(Y); firstPoint = false; }
        else { body.varint(X - penX).varint(Y - penY); }
        penX = X; penY = Y;
      };
      for (const run of runs) {
        body.varuint((run.segs.length << 3) | cmdId[run.cmd]);
        for (const seg of run.segs) {
          if (seg.cmd === 'Z') { penX = subX; penY = subY; continue; }
          if (seg.cmd === 'A') {
            body.varuint(u(fx(seg.arc.rx))).varuint(u(fx(seg.arc.ry)));
            body.varint(Math.round(seg.arc.rot));
            body.u8((seg.arc.largeArc ? 1 : 0) | (seg.arc.sweep ? 2 : 0));
          }
          for (const pt of seg.pts) writePoint(pt);
          if (seg.cmd === 'M') { subX = penX; subY = penY; }
        }
      }
      break;
    }
    default:
      throw new Error(`unknown shape kind ${s.kind}`);
  }
}

// ---- v0.2 chunks ----

function writeDefChunk(templates, scale) {
  const body = new ByteWriter();
  body.varuint(templates.length);
  for (const t of templates) {
    body.varuint(t.id);
    body.varuint(1); // single-element template
    const el = t.element;
    const hasTransform = !isIdentity(el.matrix);
    let eb = el.shape.kind === 'instance' ? 0 : shapeTypeByte(el.shape.kind);
    if (hasTransform) eb |= 1 << 4;
    body.u8(eb);
    body.varuint(el.styleIndex);
    if (hasTransform) for (const v of el.matrix) body.varint(toFixed(v, scale));
    const tmp = new ByteWriter();
    // shape data via the shared writer (fx/u from the same quantization)
    const fx = (v) => toFixed(v, scale);
    const u = (n) => Math.max(0, n);
    writeShapeData(tmp, el.shape, fx, u, scale);
    body.raw(tmp.toUint8Array());
  }
  const w = new ByteWriter();
  const b = body.toUint8Array();
  w.u8(CHUNK.DEF).varuint(b.length).raw(b);
  return w.toUint8Array();
}

function writeGradChunk(gradients) {
  const body = new ByteWriter();
  body.varuint(gradients.length);
  for (const g of gradients) {
    const alphaStops = g.stops.some((s) => s.opacity < 1);
    const flags = (g.matrix ? 1 : 0) | (alphaStops ? 2 : 0);
    body.u8(g.type).u8(g.units).u8(g.spread).u8(flags);
    if (g.matrix) for (const v of g.matrix) body.varint(v);
    for (const c of g.coords) {
      if (g.units === 0) body.u8(Math.max(0, Math.min(255, Math.round(c))));
      else body.varint(Math.round(c));
    }
    body.varuint(g.stops.length);
    for (const s of g.stops) {
      body.u8(Math.max(0, Math.min(255, Math.round(s.offset))));
      body.rgb24(s.color[0], s.color[1], s.color[2]);
      if (alphaStops) body.u8(Math.round(s.opacity * 255));
    }
  }
  const w = new ByteWriter();
  const b = body.toUint8Array();
  w.u8(CHUNK.GRAD).varuint(b.length).raw(b);
  return w.toUint8Array();
}

// ---- a11y / meta ----

function writeA11yChunk(a11y, labels) {
  if (!a11y.name && !a11y.desc && labels.length === 0) return null;
  const body = new ByteWriter();
  body.lenpfxUtf8(a11y.name).lenpfxUtf8(a11y.desc);
  body.varuint(labels.length);
  for (const l of labels) {
    body.varuint(l.index).lenpfxUtf8(l.name || '').lenpfxUtf8(l.desc || '');
  }
  const w = new ByteWriter();
  const b = body.toUint8Array();
  w.u8(CHUNK.A11Y).varuint(b.length).raw(b);
  return w.toUint8Array();
}

function writeMetaChunk(generator) {
  const body = new ByteWriter();
  body.lenpfxUtf8(generator);
  const w = new ByteWriter();
  const b = body.toUint8Array();
  w.u8(CHUNK.META).varuint(b.length).raw(b);
  return w.toUint8Array();
}

// ---- shapes ----

function buildShape(tag, attrs, warnings) {
  const n = (v, d = 0) => { const x = parseFloat(v); return Number.isFinite(x) ? x : d; };
  switch (tag) {
    case 'rect': {
      const w = n(attrs.width), h = n(attrs.height);
      if (w <= 0 || h <= 0) return null;
      let rx = attrs.rx !== undefined ? n(attrs.rx) : (attrs.ry !== undefined ? n(attrs.ry) : 0);
      let ry = attrs.ry !== undefined ? n(attrs.ry) : rx;
      rx = Math.min(Math.max(0, rx), w / 2);
      ry = Math.min(Math.max(0, ry), h / 2);
      return { kind: 'rect', x: n(attrs.x), y: n(attrs.y), w, h, rx, ry };
    }
    case 'circle':
      return { kind: 'circle', cx: n(attrs.cx), cy: n(attrs.cy), r: Math.max(0, n(attrs.r)) };
    case 'ellipse':
      return { kind: 'ellipse', cx: n(attrs.cx), cy: n(attrs.cy), rx: Math.max(0, n(attrs.rx)), ry: Math.max(0, n(attrs.ry)) };
    case 'line':
      return { kind: 'line', x1: n(attrs.x1), y1: n(attrs.y1), x2: n(attrs.x2), y2: n(attrs.y2) };
    case 'polyline':
    case 'polygon': {
      const pts = parsePoints(attrs.points);
      if (pts.length < 2) return null;
      return { kind: tag === 'polygon' ? 'polygon' : 'polyline', pts };
    }
    case 'path': {
      try {
        const segs = parsePathData(attrs.d || '');
        if (!segs.length) return null;
        return { kind: 'path', segs };
      } catch (e) {
        warnings.push(`path skipped: ${e.message}`);
        return null;
      }
    }
    default:
      return null;
  }
}

export function parsePoints(s) {
  const nums = String(s || '').trim().split(/[\s,]+/).map(Number).filter(Number.isFinite);
  const pts = [];
  for (let i = 0; i + 1 < nums.length; i += 2) pts.push([nums[i], nums[i + 1]]);
  return pts;
}

// ---- transforms ----

const IDENTITY = [1, 0, 0, 1, 0, 0];

export function isIdentity(m) {
  return Math.abs(m[0] - 1) < 1e-9 && Math.abs(m[1]) < 1e-9 && Math.abs(m[2]) < 1e-9
    && Math.abs(m[3] - 1) < 1e-9 && Math.abs(m[4]) < 1e-9 && Math.abs(m[5]) < 1e-9;
}

export function mul(m, n) {
  return [
    m[0] * n[0] + m[2] * n[1],
    m[1] * n[0] + m[3] * n[1],
    m[0] * n[2] + m[2] * n[3],
    m[1] * n[2] + m[3] * n[3],
    m[0] * n[4] + m[2] * n[5] + m[4],
    m[1] * n[4] + m[3] * n[5] + m[5],
  ];
}

function matInverse(m) {
  const det = m[0] * m[3] - m[1] * m[2];
  if (!det) return IDENTITY.slice();
  return [
    m[3] / det, -m[1] / det,
    -m[2] / det, m[0] / det,
    (m[2] * m[5] - m[3] * m[4]) / det,
    (m[1] * m[4] - m[0] * m[5]) / det,
  ];
}

function T([x, y]) {
  return [1, 0, 0, 1, x, y];
}

export function parseTransform(s) {
  let m = IDENTITY;
  const re = /(matrix|translate|scale|rotate|skewX|skewY)\s*\(([^)]*)\)/g;
  let match;
  while ((match = re.exec(s)) !== null) {
    const args = match[2].trim().split(/[\s,]+/).map(Number);
    let t;
    switch (match[1]) {
      case 'matrix': t = args.length >= 6 ? args.slice(0, 6) : IDENTITY; break;
      case 'translate': t = [1, 0, 0, 1, args[0] || 0, args[1] || 0]; break;
      case 'scale': {
        const sx = args[0] ?? 1, sy = args.length > 1 ? args[1] : sx;
        t = [sx, 0, 0, sy, 0, 0];
        break;
      }
      case 'rotate': {
        const a = (args[0] || 0) * Math.PI / 180;
        const cos = Math.cos(a), sin = Math.sin(a);
        const rot = [cos, sin, -sin, cos, 0, 0];
        if (args.length >= 3) {
          t = mul(mul([1, 0, 0, 1, args[1], args[2]], rot), [1, 0, 0, 1, -args[1], -args[2]]);
        } else t = rot;
        break;
      }
      case 'skewX': t = [1, 0, Math.tan((args[0] || 0) * Math.PI / 180), 1, 0, 0]; break;
      case 'skewY': t = [1, Math.tan((args[0] || 0) * Math.PI / 180), 0, 1, 0, 0]; break;
    }
    m = mul(m, t);
  }
  return m;
}
