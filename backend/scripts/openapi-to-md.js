#!/usr/bin/env node
/**
 * npm run docs:md          writes docs/NodeBackend-api-docs.md from backend/docs/openapi.json
 * npm run docs:md -- --check   (also run by docs:check) fails if the file differs from a fresh render
 *
 * The Markdown copy exists so the API can be read on GitHub without the
 * Swagger page. It is generated, never edited by hand: openapi.json is the
 * one source.
 *
 * Every key the spec may contain is listed below, per kind of object, and
 * rendered. A key that isn't listed throws, so nothing in the spec can be
 * silently left out of the Markdown. Tests (scripts/test/openapi-to-md.test.js)
 * change every value in the real spec, one at a time, and require the
 * Markdown to change in the right section.
 */

const fs = require('fs');
const path = require('path');

const SPEC = path.join(__dirname, '..', 'docs', 'openapi.json');
const OUT = path.join(__dirname, '..', '..', 'docs', 'NodeBackend-api-docs.md');

const METHODS = ['get', 'post', 'put', 'patch', 'delete'];
const ALLOWED = {
  root: ['openapi', 'info', 'servers', 'tags', 'paths', 'components'],
  info: ['title', 'description', 'version', 'contact'],
  contact: ['name', 'url', 'email'],
  server: ['url', 'description'],
  tag: ['name', 'description'],
  pathItem: METHODS,
  operation: ['tags', 'summary', 'description', 'parameters', 'requestBody', 'responses'],
  parameter: ['name', 'in', 'description', 'required', 'schema', 'example'],
  requestBody: ['description', 'required', 'content'],
  mediaType: ['schema', 'example'],
  response: ['description', 'content'],
  components: ['schemas'],
  schema: ['type', 'format', 'description', 'enum', 'default', 'example', 'nullable', 'title',
    'minimum', 'maximum', 'minLength', 'maxLength', 'minItems', 'maxItems', 'pattern',
    'properties', 'required', 'items', 'additionalProperties', 'allOf', '$ref'],
};
const TYPES = ['string', 'number', 'integer', 'boolean', 'object', 'array'];
const LOCATIONS = ['query', 'path', 'header'];

function only(obj, kind, where) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error(`${where}: expected an object`);
  for (const k of Object.keys(obj)) {
    if (!ALLOWED[kind].includes(k)) throw new Error(`${where}: "${k}" is not supported in a ${kind} (openapi-to-md.js)`);
  }
}
function need(value, where) {
  if (value === undefined || value === null || value === '') throw new Error(`${where}: missing`);
  return value;
}

// ---------- text helpers ----------

// Inline code that survives backticks inside the value.
function code(value) {
  const s = typeof value === 'string' ? value : JSON.stringify(value);
  const fence = s.includes('`') ? '``' : '`';
  const pad = s.startsWith('`') || s.endsWith('`') ? ' ' : '';
  return `${fence}${pad}${s}${pad}${fence}`;
}
// Text for a table cell: pipes escaped, line breaks kept as <br>.
function cell(text) {
  return String(text).replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>');
}
function table(headers, rows) {
  if (!rows.length) return [];
  return [
    `| ${headers.join(' | ')} |`,
    `| ${headers.map(() => '---').join(' | ')} |`,
    ...rows.map(r => `| ${r.map(cell).join(' | ')} |`),
  ];
}
function jsonBlock(value) {
  return ['```json', JSON.stringify(value, null, 2), '```'];
}

// ---------- schemas ----------

function resolve(spec, schema, where) {
  if (!schema.$ref) return { schema, name: null };
  if (Object.keys(schema).length > 1) throw new Error(`${where}: $ref with sibling keywords`);
  const m = /^#\/components\/schemas\/([\w.-]+)$/.exec(schema.$ref);
  if (!m || !spec.components || !spec.components.schemas || !spec.components.schemas[m[1]]) {
    throw new Error(`${where}: unresolvable $ref ${schema.$ref}`);
  }
  return { schema: spec.components.schemas[m[1]], name: m[1] };
}

// One line describing a schema's type, e.g. "string (date-time), nullable".
function typeText(s, refName) {
  let t;
  if (s.allOf) t = 'object';
  else if (s.type === 'array') t = 'array';
  else t = s.type || 'any';
  if (s.format) t += ` (${s.format})`;
  if (refName) t += ` · ${refName}`;
  if (s.nullable === true) t += ', nullable';
  else if (s.nullable === false) t += ', not nullable';
  return t;
}

// The facts about a schema that aren't its type, as sentences.
function notes(s) {
  const out = [];
  if (s.title !== undefined) out.push(`Title: ${s.title}.`);
  // A full stop between the description and the facts that follow it.
  if (s.description !== undefined) out.push(hasMore(s) && !/[.!?:]$/.test(s.description) ? `${s.description}.` : s.description);
  if (s.enum) out.push(`One of: ${s.enum.map(code).join(', ')}.`);
  if (s.default !== undefined) out.push(`Default: ${code(s.default)}.`);
  if (s.minimum !== undefined) out.push(`Minimum: ${s.minimum}.`);
  if (s.maximum !== undefined) out.push(`Maximum: ${s.maximum}.`);
  if (s.minLength !== undefined) out.push(`Minimum length: ${s.minLength}.`);
  if (s.maxLength !== undefined) out.push(`Maximum length: ${s.maxLength}.`);
  if (s.minItems !== undefined) out.push(`Minimum items: ${s.minItems}.`);
  if (s.maxItems !== undefined) out.push(`Maximum items: ${s.maxItems}.`);
  if (s.pattern !== undefined) out.push(`Pattern: ${code(s.pattern)}.`);
  if (s.additionalProperties === true) out.push('May hold other fields too.');
  if (s.additionalProperties === false) out.push('No other fields.');
  if (s.example !== undefined) out.push(`Example: ${code(s.example)}.`);
  return out.join(' ');
}

// True when notes() will say more after the description.
function hasMore(s) {
  return ['enum', 'default', 'minimum', 'maximum', 'minLength', 'maxLength', 'minItems', 'maxItems', 'pattern', 'example']
    .some(k => s[k] !== undefined) || typeof s.additionalProperties === 'boolean';
}

function checkSchema(s, where) {
  only(s, 'schema', where);
  if (s.type !== undefined && !TYPES.includes(s.type)) throw new Error(`${where}: unknown type "${s.type}"`);
  if (s.required !== undefined && !Array.isArray(s.required)) throw new Error(`${where}: required must be a list`);
  for (const r of s.required || []) {
    if (!s.properties || !(r in s.properties)) throw new Error(`${where}: requires "${r}", which it doesn't list`);
  }
  if (s.nullable !== undefined && typeof s.nullable !== 'boolean') throw new Error(`${where}: nullable must be true or false`);
}

// Checks and resolves one schema; tracks $refs on the way down to stop loops.
function open(spec, schema, where, seen) {
  checkSchema(schema, where);
  const { schema: s, name } = resolve(spec, schema, where);
  if (name) {
    if (seen.includes(name)) throw new Error(`${where}: $ref loop through ${name}`);
    checkSchema(s, `${where}→${name}`);
  }
  return { s, name, seen: name ? [...seen, name] : seen };
}

// A schema becomes table rows: [field, type, required, notes]. Every schema
// gets a row of its own, then its children: nested fields as parent.child,
// array items as parent[], any-key maps as parent.*, allOf parts as
// "part N" rows. A $ref is expanded in place and named in the type column.
function fieldRows(spec, schema, prefix, required, where, rows, seen) {
  const { s, name, seen: next } = open(spec, schema, where, seen);
  rows.push([code(prefix), typeText(s, name), required === null ? '' : required ? 'yes' : 'no', notes(s)]);
  childRows(spec, s, prefix, where, rows, next);
}

function childRows(spec, s, prefix, where, rows, seen) {
  const child = key => (prefix === null ? key : `${prefix}.${key}`);
  if (s.allOf) {
    const extra = Object.keys(s).filter(k => !['allOf', 'description', 'title', 'example', 'nullable'].includes(k));
    if (extra.length) throw new Error(`${where}: allOf next to ${extra.join(', ')} is not supported`);
    s.allOf.forEach((part, i) => {
      const pw = `${where}.allOf[${i}]`;
      const { s: p, name, seen: next } = open(spec, part, pw, seen);
      rows.push([prefix === null ? '(body)' : code(prefix), `part ${i + 1}: ${typeText(p, name)}`, '', notes(p)]);
      childRows(spec, p, prefix, pw, rows, next);
    });
    return;
  }
  for (const [key, sub] of Object.entries(s.properties || {})) {
    fieldRows(spec, sub, child(key), (s.required || []).includes(key), `${where}.${key}`, rows, seen);
  }
  if (s.additionalProperties && typeof s.additionalProperties === 'object') {
    fieldRows(spec, s.additionalProperties, child('*'), null, `${where}.*`, rows, seen);
  }
  if (s.items) fieldRows(spec, s.items, `${prefix === null ? '' : prefix}[]`, null, `${where}[]`, rows, seen);
}

function schemaTable(spec, schema, where) {
  const { s, name, seen } = open(spec, schema, where, []);
  const top = ['(body)', typeText(s, name), '', notes(s)];
  const rows = top[1] === 'object' && !top[3] ? [] : [top];
  childRows(spec, s, null, where, rows, seen);
  return table(['Field', 'Type', 'Required', 'Description'], rows);
}

function mediaBlocks(spec, content, where) {
  const out = [];
  for (const [type, media] of Object.entries(content)) {
    only(media, 'mediaType', `${where} ${type}`);
    out.push(`${code(type)}`, '');
    if (media.schema) out.push(...schemaTable(spec, media.schema, `${where} ${type}`), '');
    if (media.example !== undefined) out.push('Example:', '', ...jsonBlock(media.example), '');
  }
  return out;
}

// ---------- the document ----------

function render(spec) {
  only(spec, 'root', 'spec');
  if (!/^3\.0\.\d+$/.test(spec.openapi || '')) throw new Error(`spec: openapi "${spec.openapi}" is not 3.0.x`);
  only(spec.info, 'info', 'info');
  const out = [
    '<!-- Generated from backend/docs/openapi.json by backend/scripts/openapi-to-md.js.',
    '     Do not edit this file: change the spec, then run `npm run docs:md` in backend/. -->',
    '',
    `# ${need(spec.info.title, 'info.title')}`,
    '',
  ];
  if (spec.info.description !== undefined) out.push(spec.info.description, '');
  out.push(`Version ${need(spec.info.version, 'info.version')} · OpenAPI ${spec.openapi}`, '');
  if (spec.info.contact) {
    only(spec.info.contact, 'contact', 'info.contact');
    const c = spec.info.contact;
    out.push(`Contact: ${[c.name, c.url, c.email].filter(x => x !== undefined).join(' · ')}`, '');
  }

  out.push('## Servers', '');
  (spec.servers || []).forEach((s, i) => only(s, 'server', `servers[${i}]`));
  out.push(...table(['URL', 'Description'], (spec.servers || []).map(s => [code(need(s.url, 'server url')), s.description || ''])), '');

  // Tags, in the spec's order; every operation must use exactly one listed tag.
  const tags = spec.tags || [];
  tags.forEach((t, i) => { only(t, 'tag', `tags[${i}]`); need(t.name, `tags[${i}].name`); });
  const names = tags.map(t => t.name);
  if (new Set(names).size !== names.length) throw new Error('tags: a name is listed twice');
  const byTag = new Map(names.map(n => [n, []]));
  for (const [p, item] of Object.entries(need(spec.paths, 'paths'))) {
    only(item, 'pathItem', p);
    for (const [method, op] of Object.entries(item)) {
      const where = `${method.toUpperCase()} ${p}`;
      only(op, 'operation', where);
      if (!op.tags || op.tags.length !== 1) throw new Error(`${where}: needs exactly one tag`);
      if (!byTag.has(op.tags[0])) throw new Error(`${where}: tag "${op.tags[0]}" is not listed in tags`);
      byTag.get(op.tags[0]).push({ p, method, op, where });
    }
  }

  out.push('## Contents', '');
  for (const t of tags) {
    const n = byTag.get(t.name).length;
    out.push(`- **${t.name}** (${n} route${n === 1 ? '' : 's'})${t.description ? `: ${t.description}` : ''}`);
  }
  out.push('- **Shared schemas**', '');

  for (const t of tags) {
    out.push('---', '', `## ${t.name}`, '');
    if (t.description) out.push(t.description, '');
    for (const { p, method, op, where } of byTag.get(t.name)) out.push(...operation(spec, p, method, op, where));
  }

  out.push('---', '', '## Shared schemas', '');
  if (spec.components) {
    only(spec.components, 'components', 'components');
    for (const [name, schema] of Object.entries(spec.components.schemas || {})) {
      out.push(`### ${name}`, '', ...schemaTable(spec, schema, `components.schemas.${name}`), '');
    }
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n';
}

function operation(spec, p, method, op, where) {
  const out = [`### ${method.toUpperCase()} ${p}`, ''];
  if (op.summary !== undefined) out.push(`**${op.summary}**`, '');
  if (op.description !== undefined) out.push(op.description, '');

  if (op.parameters) {
    const rows = op.parameters.map((prm, i) => {
      const pw = `${where} parameters[${i}]`;
      only(prm, 'parameter', pw);
      if (!LOCATIONS.includes(prm.in)) throw new Error(`${pw}: "in" must be one of ${LOCATIONS.join(', ')}`);
      if (prm.in === 'path' && prm.required !== true) throw new Error(`${pw}: a path parameter must be required`);
      const { s: rs, name } = open(spec, need(prm.schema, `${pw}.schema`), `${pw}.schema`, []);
      if (rs.properties || rs.items || rs.allOf || rs.additionalProperties) throw new Error(`${pw}: only simple parameter schemas are supported`);
      const text = [prm.description, notes(rs), prm.example !== undefined ? `Example: ${code(prm.example)}.` : '']
        .filter(Boolean).join(' ');
      return [code(need(prm.name, `${pw}.name`)), prm.in, typeText(rs, name), prm.required === true ? 'yes' : 'no', text];
    });
    out.push('**Parameters**', '', ...table(['Name', 'In', 'Type', 'Required', 'Description'], rows), '');
  }

  if (op.requestBody) {
    only(op.requestBody, 'requestBody', `${where} requestBody`);
    const req = op.requestBody.required === true ? 'required' : 'optional';
    out.push(`**Request body** (${req})`, '');
    if (op.requestBody.description !== undefined) out.push(op.requestBody.description, '');
    out.push(...mediaBlocks(spec, need(op.requestBody.content, `${where} requestBody.content`), `${where} requestBody`));
  }

  const responses = need(op.responses, `${where} responses`);
  for (const c of Object.keys(responses)) {
    if (!/^[1-5]\d\d$/.test(c)) throw new Error(`${where}: response code "${c}" is not supported`);
  }
  out.push('**Responses**', '', ...table(['Code', 'Description'], Object.entries(responses).map(([c, r]) => {
    only(r, 'response', `${where} ${c}`);
    return [c, need(r.description, `${where} ${c}.description`)];
  })), '');
  for (const [c, r] of Object.entries(responses)) {
    if (r.content) out.push(`**${c}** response:`, '', ...mediaBlocks(spec, r.content, `${where} ${c}`));
  }
  return out;
}

module.exports = { render, OUT, SPEC };

if (require.main === module) {
  const spec = JSON.parse(fs.readFileSync(SPEC, 'utf8'));
  const md = render(spec);
  if (process.argv.includes('--check')) {
    const current = fs.existsSync(OUT) ? fs.readFileSync(OUT, 'utf8') : '';
    if (current !== md) {
      console.log('✗ docs/NodeBackend-api-docs.md is out of date: run `npm run docs:md` in backend/.');
      process.exit(1);
    }
    console.log('✓ docs/NodeBackend-api-docs.md matches the spec.');
  } else {
    fs.writeFileSync(OUT, md);
    console.log(`Wrote ${path.relative(process.cwd(), OUT)} (${md.split('\n').length} lines).`);
  }
}
