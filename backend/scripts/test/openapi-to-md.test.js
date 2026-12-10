/**
 * Tests for scripts/openapi-to-md.js.
 *
 * The main test changes every value (and every renameable key) in the real
 * openapi.json, one at a time, renders again, and requires the Markdown to
 * change in exactly the sections that should show it: the route's own
 * section, or for a shared schema its own section plus every route that uses
 * it. A value the generator dropped, or rendered in the wrong place, fails.
 * Run: npm run docs:test
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const { render, OUT, SPEC } = require('../openapi-to-md');

const spec = JSON.parse(fs.readFileSync(SPEC, 'utf8'));
const METHODS = ['get', 'post', 'put', 'patch', 'delete'];

// Splits the Markdown into sections at every ## and ### heading.
function sections(md) {
  const out = [];
  let cur = { head: '(preamble)', lines: [] };
  for (const l of md.split('\n')) {
    if (/^#{2,3} /.test(l)) { out.push(cur); cur = { head: l, lines: [] }; }
    cur.lines.push(l);
  }
  out.push(cur);
  return out.map(s => ({ head: s.head, text: s.lines.join('\n') }));
}

// Which components each schema reaches through $refs, transitively.
function refsIn(value, acc = new Set()) {
  if (Array.isArray(value)) value.forEach(v => refsIn(v, acc));
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (k === '$ref' && typeof v === 'string') acc.add(v.split('/').pop());
      else refsIn(v, acc);
    }
  }
  return acc;
}
function reach(names) {
  const all = new Set(names);
  for (let grew = true; grew;) {
    grew = false;
    for (const n of [...all]) for (const m of refsIn(spec.components.schemas[n])) if (!all.has(m)) { all.add(m); grew = true; }
  }
  return all;
}

const base = sections(render(spec));
const indexOf = head => {
  const i = base.findIndex(s => s.head === head);
  assert.ok(i >= 0, `section ${head} exists`);
  return i;
};
const opHead = (p, m) => `### ${m.toUpperCase()} ${p}`;
const tagIndex = name => base.findIndex(s => s.head === `## ${name}`);

// The sections a change at `trail` (a list of keys from the spec root) must show up in.
function expected(trail) {
  const [top, a, b] = trail;
  if (top === 'openapi' || top === 'info') return new Set([0]);
  if (top === 'servers') return new Set([indexOf('## Servers')]);
  if (top === 'tags') return new Set([indexOf('## Contents'), tagIndex(spec.tags[a].name)]);
  if (top === 'paths') return new Set([indexOf(opHead(a, b))]);
  if (top === 'components') {
    const name = trail[2];
    const set = new Set([indexOf(`### ${name}`)]);
    for (const [p, item] of Object.entries(spec.paths)) {
      for (const [m, op] of Object.entries(item)) if (reach(refsIn(op)).has(name)) set.add(indexOf(opHead(p, m)));
    }
    for (const other of Object.keys(spec.components.schemas)) {
      if (other !== name && reach(refsIn(spec.components.schemas[other])).has(name)) set.add(indexOf(`### ${other}`));
    }
    return set;
  }
  throw new Error(`no expectation for ${trail.join('.')}`);
}

// Leaves whose change makes a different, invalid spec: the generator must refuse them.
function mustRefuse(trail, oldValue) {
  const last = trail[trail.length - 1];
  const parent = trail[trail.length - 2];
  return last === '$ref' || last === 'type' || last === 'in' || last === 'openapi' ||
    (parent === 'tags' && trail[0] === 'paths') ||
    // Renaming a tag that routes use leaves them pointing at a missing tag.
    (trail[0] === 'tags' && last === 'name' && Object.values(spec.paths).some(item => Object.values(item).some(op => op.tags.includes(oldValue)))) ||
    (parent === 'required' && typeof oldValue === 'string') ||
    (last === 'required' && trail.includes('parameters') && oldValue === true && spec.paths[trail[1]][trail[2]].parameters[trail[4]].in === 'path');
}

function* leaves(value, trail = []) {
  if (Array.isArray(value)) { for (const [i, v] of value.entries()) yield* leaves(v, [...trail, i]); return; }
  if (value && typeof value === 'object') { for (const [k, v] of Object.entries(value)) yield* leaves(v, [...trail, k]); return; }
  yield { trail, value };
}

function setAt(obj, trail, value) {
  let o = obj;
  for (const k of trail.slice(0, -1)) o = o[k];
  o[trail[trail.length - 1]] = value;
}

function changedSections(mutated, renderFn, baseSections) {
  const now = sections(renderFn(mutated));
  if (now.length !== baseSections.length) throw new Error('the section count changed');
  return new Set(now.map((s, i) => (s.text !== baseSections[i].text ? i : -1)).filter(i => i >= 0));
}

// Changes every leaf value of the spec in turn; returns what went wrong.
// stopAfter: give up after that many failures (for tests that only need to see one).
function valueFailures(renderFn, { stopAfter = Infinity } = {}) {
  const baseSections = sections(renderFn(spec));
  const failures = [];
  let checked = 0;
  let refused = 0;
  let n = 0;
  for (const { trail, value } of leaves(spec)) {
    n++;
    const mutated = structuredClone(spec);
    const marker = typeof value === 'string' ? `ZQ${n}ZQ` : typeof value === 'number' ? 900000 + n : !value;
    setAt(mutated, trail, marker);
    const where = trail.join('.');
    if (mustRefuse(trail, value)) {
      try { renderFn(mutated); failures.push(`${where}: an invalid change was not refused`); } catch { refused++; }
      continue;
    }
    let changed;
    try { changed = changedSections(mutated, renderFn, baseSections); } catch (e) { failures.push(`${where}: ${e.message}`); continue; }
    const want = expected(trail);
    const same = changed.size === want.size && [...want].every(i => changed.has(i));
    if (!same) failures.push(`${where}: changed sections [${[...changed]}], expected [${[...want]}]`);
    else if (typeof marker !== 'boolean') {
      const md = sections(renderFn(mutated));
      for (const i of want) if (!md[i].text.includes(String(marker))) failures.push(`${where}: value missing from ${baseSections[i].head}`);
    }
    checked++;
    if (failures.length >= stopAfter) return { failures, checked, refused, n, stopped: true };
  }
  if (checked + refused !== n) failures.push(`only ${checked + refused} of ${n} values accounted for`);
  return { failures, checked, refused, n };
}

test('rendering is deterministic', () => {
  assert.equal(render(spec), render(JSON.parse(JSON.stringify(spec))));
});

test('every route has exactly one section', () => {
  const md = render(spec);
  for (const [p, item] of Object.entries(spec.paths)) {
    for (const m of Object.keys(item)) {
      assert.equal(md.split('\n').filter(l => l === opHead(p, m)).length, 1, opHead(p, m));
    }
  }
});

test('every value in the spec shows up in the right sections, and only there', () => {
  const { failures, checked, refused, n } = valueFailures(render);
  assert.deepEqual(failures.slice(0, 20), [], `${failures.length} failures`);
  assert.equal(checked + refused, n);
  assert.ok(refused > 0, 'some invalid changes were tried');
});

test('the value test catches a generator that drops something', () => {
  // A broken generator that leaves out examples must fail the test above.
  const broken = s => render(s).replace(/ ?Example: [^|\n]*?\.(?= \||$)/gm, '');
  // The broken generator differs only in examples, so the first failure must be an example.
  const { failures, stopped } = valueFailures(broken, { stopAfter: 1 });
  assert.ok(stopped, 'a failure was found');
  assert.match(failures[0], /example/, 'dropping examples is detected');
});

test('every renameable key shows up in the right sections', () => {
  let n = 0;
  const renames = [];
  for (const [p, item] of Object.entries(spec.paths)) {
    renames.push({ trail: ['paths'], key: p, methods: Object.keys(item) });
  }
  // Property names, wherever a schema lists properties, and content types.
  (function walk(value, trail) {
    if (Array.isArray(value)) return value.forEach((v, i) => walk(v, [...trail, i]));
    if (!value || typeof value !== 'object') return;
    for (const [k, v] of Object.entries(value)) {
      if (k === 'properties' && v && typeof v === 'object') {
        for (const name of Object.keys(v)) renames.push({ trail: [...trail, 'properties'], key: name, exp: trail });
      }
      if (k === 'content' && v && typeof v === 'object') {
        for (const type of Object.keys(v)) renames.push({ trail: [...trail, 'content'], key: type, exp: trail });
      }
      walk(v, [...trail, k]);
    }
  })(spec, []);

  for (const { trail, key, exp, methods } of renames) {
    n++;
    const mutated = structuredClone(spec);
    let parent = mutated;
    for (const k of trail) parent = parent[k];
    const newKey = trail[0] === 'paths' && trail.length === 1 ? `/zq${n}zq` : trail[trail.length - 1] === 'content' ? `application/zq${n}zq` : `zq${n}zq`;
    const entries = Object.entries(parent).map(([k, v]) => [k === key ? newKey : k, v]);
    for (const k of Object.keys(parent)) delete parent[k];
    for (const [k, v] of entries) parent[k] = v;
    // A renamed property stays required if it was.
    if (trail[trail.length - 1] === 'properties') {
      let owner = mutated;
      for (const k of trail.slice(0, -1)) owner = owner[k];
      if (owner.required) owner.required = owner.required.map(r => (r === key ? newKey : r));
    }
    const md = sections(render(mutated));
    const want = methods ? new Set(methods.map(m => indexOf(opHead(key, m)))) : expected(exp);
    for (const i of want) assert.ok(md[i].text.includes(newKey), `${trail.join('.')}.${key}: renamed key missing from ${base[i].head}`);
    const changed = new Set(md.map((s, i) => (s.text !== base[i].text ? i : -1)).filter(i => i >= 0));
    assert.deepEqual([...changed].sort(), [...want].sort(), `${trail.join('.')}.${key}: changed the wrong sections`);
  }
  assert.ok(n > 100, `renamed ${n} keys`);
});

test('keys the generator does not know are refused at every level', () => {
  const bad = [
    s => { s.externalDocs = {}; },
    s => { s.info.license = {}; },
    s => { Object.values(Object.values(s.paths)[0])[0].operationId = 'x'; },
    s => { Object.values(s.paths)[0].parameters = []; },
    s => { const op = s.paths['/api/health'].get; op.parameters[0].style = 'form'; },
    s => { const op = s.paths['/api/health'].get; op.responses['200'].headers = {}; },
    s => { const op = s.paths['/api/health'].get; op.responses['200'].content['application/json'].examples = {}; },
    s => { s.components.schemas.ServiceStatus.oneOf = []; },
    s => { s.components.schemas.ServiceStatus.properties.status.readOnly = true; },
    s => { s.components.securitySchemes = {}; },
    s => { s.paths['/api/health'].get.responses.default = { description: 'x' }; },
  ];
  for (const [i, change] of bad.entries()) {
    const s = structuredClone(spec);
    change(s);
    assert.throws(() => render(s), /not supported|is not supported/, `case ${i}`);
  }
});

test('table cells escape pipes and line breaks; code spans survive backticks', () => {
  const s = structuredClone(spec);
  s.paths['/api/health'].get.parameters[0].description = 'a | b\nc';
  s.paths['/api/health'].get.parameters[0].schema.enum = ['x`y', 'true'];
  const md = render(s);
  assert.ok(md.includes('a \\| b<br>c'));
  assert.ok(md.includes('``x`y``'));
});

test('every table row has as many cells as its header', () => {
  const md = render(spec);
  const cells = l => l.replace(/\\\|/g, '').split('|').length;
  let header = null;
  for (const l of md.split('\n')) {
    if (!l.startsWith('|')) { header = null; continue; }
    if (header === null) header = cells(l);
    else assert.equal(cells(l), header, `row has the wrong number of cells: ${l.slice(0, 80)}`);
  }
});

test('the committed Markdown is the current render', () => {
  assert.equal(fs.readFileSync(OUT, 'utf8'), render(spec), 'run npm run docs:md in backend/');
});

test('no ` | ` table bug hides in descriptions: every op summary is present', () => {
  const md = render(spec);
  for (const item of Object.values(spec.paths)) {
    for (const [m, op] of Object.entries(item)) if (METHODS.includes(m) && op.summary) assert.ok(md.includes(`**${op.summary}**`));
  }
});
