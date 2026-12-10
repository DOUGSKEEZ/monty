/**
 * Tests for scripts/check-live.js: the OpenAPI-to-strict-schema conversion and
 * the response check, including proof that the check can fail.
 * Run: npm run docs:test
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const live = require('../check-live');

const spec = { components: { schemas: {
  Svc: { type: 'object', properties: { status: { type: 'string' }, isCore: { type: 'boolean' } } },
} } };
const ajv = live.makeAjv();
const valid = (schema, data, s = spec) => ajv.compile(live.strictSchema(s, schema))(data);

test('objects that list properties are closed: an undocumented field fails', () => {
  const schema = { type: 'object', properties: { a: { type: 'string' }, inner: { type: 'object', properties: { b: { type: 'integer' } } } } };
  assert.equal(valid(schema, { a: 'x', inner: { b: 1 } }), true);
  assert.equal(valid(schema, { a: 'x', extra: 1 }), false);
  assert.equal(valid(schema, { a: 'x', inner: { b: 1, extra: 1 } }), false, 'closed at every depth');
});

test('maps check their values; explicit additionalProperties: true stays open', () => {
  const map = { type: 'object', additionalProperties: { $ref: '#/components/schemas/Svc' } };
  assert.equal(valid(map, { anyName: { status: 'ready', isCore: true } }), true);
  assert.equal(valid(map, { anyName: { status: 'ready', surprise: 1 } }), false);
  assert.equal(valid({ type: 'object', additionalProperties: true }, { whatever: [1, 2] }), true);
  assert.equal(valid({ type: 'object', properties: { a: {} }, additionalProperties: true }, { a: 1, b: 2 }), true);
});

test('nullable accepts null, including with an enum', () => {
  assert.equal(valid({ type: 'string', nullable: true }, null), true);
  assert.equal(valid({ type: 'string' }, null), false);
  assert.equal(valid({ type: 'string', enum: ['a'], nullable: true }, null), true);
  assert.equal(valid({ type: 'string', enum: ['a'], nullable: true }, 'b'), false);
});

test('allOf parts merge into one closed object', () => {
  const schema = { allOf: [{ $ref: '#/components/schemas/Svc' }, { type: 'object', properties: { lastError: { type: 'string', nullable: true } } }] };
  assert.equal(valid(schema, { status: 'ready', isCore: false, lastError: null }), true);
  assert.equal(valid(schema, { status: 'ready', extra: 1 }), false);
  assert.throws(() => live.strictSchema(spec, { allOf: [{ properties: { a: {} } }, { properties: { a: {} } }] }), /both define "a"/);
});

test('a nullable allOf (a nullable shared object) accepts null and still checks objects', () => {
  const schema = { allOf: [{ $ref: '#/components/schemas/Svc' }], nullable: true };
  assert.equal(valid(schema, null), true);
  assert.equal(valid(schema, { status: 'ready' }), true);
  assert.equal(valid(schema, { status: 'ready', extra: 1 }), false);
  assert.equal(valid({ allOf: [{ $ref: '#/components/schemas/Svc' }] }, null), false);
});

test('types, enums, formats and arrays are enforced', () => {
  assert.equal(valid({ type: 'integer' }, 1.5), false);
  assert.equal(valid({ type: 'string', enum: ['ok'] }, 'nope'), false);
  assert.equal(valid({ type: 'string', format: 'date-time' }, '2026-12-09T10:00:00Z'), true);
  assert.equal(valid({ type: 'string', format: 'date-time' }, 'yesterday'), false);
  assert.equal(valid({ type: 'integer', format: 'int64' }, 5), true, 'OpenAPI-only formats are allowed');
  assert.equal(valid({ type: 'array', items: { type: 'object', properties: { a: {} } } }, [{ a: 1 }, { b: 2 }]), false);
});

test('unsupported keywords, unknown formats and bad $refs throw instead of passing', () => {
  assert.throws(() => live.strictSchema(spec, { oneOf: [] }), /"oneOf" is not supported/);
  assert.throws(() => live.strictSchema(spec, { $ref: '#/components/schemas/Nope' }), /unresolvable/);
  assert.throws(() => ajv.compile(live.strictSchema(spec, { type: 'string', format: 'colour' })), /format/);
});

test('checkResponse: status, content type and missing schema', () => {
  const op = { responses: {
    200: { description: 'ok', content: { 'application/json': { schema: { type: 'object', properties: { a: {} } } } } },
    404: { description: 'nf', content: { 'application/json': {} } },
    206: { description: 'media', content: { 'audio/mpeg': {} } },
  } };
  assert.deepEqual(live.checkResponse(spec, ajv, op, 200, 'application/json; charset=utf-8', { a: 1 }), []);
  assert.match(live.checkResponse(spec, ajv, op, 500, 'application/json', {}).join(), /500 is not documented/);
  assert.match(live.checkResponse(spec, ajv, op, 200, 'text/html', '<p>').join(), /text\/html is not documented/);
  assert.match(live.checkResponse(spec, ajv, op, 404, 'application/json', {}).join(), /documents no schema/);
  assert.match(live.checkResponse(spec, ajv, op, 200, 'application/json', { a: 1, b: 2 }).join(), /undocumented field "b"/);
  assert.deepEqual(live.checkResponse(spec, ajv, op, 206, 'audio/mpeg', null), []);
});

test('unexercised lists null objects, absent fields and empty lists or maps', () => {
  const schema = live.strictSchema(spec, { type: 'object', properties: {
    track: { type: 'object', nullable: true, properties: { a: {} } },
    list: { type: 'array', items: { type: 'object', properties: { b: {} } } },
    map: { type: 'object', additionalProperties: { $ref: '#/components/schemas/Svc' } },
    opt: { type: 'object', properties: { c: {} } },
    name: { type: 'string', nullable: true },
  } });
  const got = [...live.unexercised(schema, { track: null, list: [], map: {}, name: null })].sort();
  assert.deepEqual(got, ['/list[] (empty)', '/map/* (empty)', '/opt (absent)', '/track (null)']);
  assert.deepEqual([...live.unexercised(schema, { track: { a: 1 }, list: [{ b: 1 }], map: { s: { status: 'ready' } }, opt: { c: 1 } })], []);
});

test('findOp matches concrete paths to templates', () => {
  const s = { paths: { '/api/x/{id}/file': { get: {} }, '/api/x/list': { get: {} } } };
  assert.equal(live.findOp(s, 'GET', '/api/x/abc/file').template, '/api/x/{id}/file');
  assert.equal(live.findOp(s, 'GET', '/api/x/list').template, '/api/x/list');
  assert.equal(live.findOp(s, 'GET', '/api/x/a/b/file'), null);
});

// ---------- against the real spec ----------

const realSpec = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'docs', 'openapi.json'), 'utf8'));

test('every schema in the real spec converts and compiles', () => {
  let n = 0;
  for (const [p, item] of Object.entries(realSpec.paths)) {
    for (const [m, op] of Object.entries(item)) {
      for (const [code, r] of Object.entries(op.responses || {})) {
        for (const [type, c] of Object.entries(r.content || {})) {
          if (c.schema) { ajv.compile(live.strictSchema(realSpec, c.schema, `${m} ${p} ${code} ${type}`)); n++; }
        }
      }
      const body = op.requestBody && op.requestBody.content && op.requestBody.content['application/json'];
      if (body && body.schema) { ajv.compile(live.strictSchema(realSpec, body.schema)); n++; }
    }
  }
  assert.ok(n > 0);
});

test('each PLAN entry either lists calls or says why it is not called', () => {
  for (const [key, plan] of Object.entries(live.PLAN)) {
    assert.match(key, /^GET \/\S+$/, key);
    const calls = Array.isArray(plan.calls) && plan.calls.length > 0;
    const skip = typeof plan.skip === 'string' && plan.skip.trim().length > 0;
    assert.ok(calls !== skip, `${key} must have calls or a skip reason, not both or neither`);
    assert.deepEqual(Object.keys(plan).filter(k => k !== 'calls' && k !== 'skip'), [], key);
  }
});

test('the check fails on a deliberately wrong /api/health response', () => {
  const op = realSpec.paths['/api/health'].get;
  const good = { status: 'ok', message: 'm', time: '2026-12-09T10:00:00.000Z', uptime: 1.5,
    memory: { rss: 1, heapTotal: 1, heapUsed: 1, external: 1, arrayBuffers: 1 }, env: 'production',
    components: { config: 'ok', services: 'ok' } };
  assert.deepEqual(live.checkResponse(realSpec, ajv, op, 200, 'application/json', good), []);
  assert.ok(live.checkResponse(realSpec, ajv, op, 200, 'application/json', { ...good, status: 'bogus' }).length);
  assert.ok(live.checkResponse(realSpec, ajv, op, 200, 'application/json', { ...good, timestamp: 'x' }).length);
  const { time, ...noTime } = good; // eslint-disable-line no-unused-vars
  assert.ok(live.checkResponse(realSpec, ajv, op, 200, 'application/json', noTime).length, 'required field missing');
});
