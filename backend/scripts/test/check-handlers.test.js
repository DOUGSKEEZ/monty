/**
 * Tests for scripts/check-handlers.js: each pattern the checker claims to
 * read, each one it must refuse to guess, and the comparison rules.
 * Run: npm run docs:test
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('../check-handlers');
const { scanRoutes } = require('../check-openapi');

// Builds a route the way collectRoutes does, from a snippet of a route file.
function route(snippet, { method, path: p } = {}) {
  const source = `const router = require('express').Router();\n${snippet}\n`;
  const ast = h.parse(source, 'fixture.js');
  const localFns = h.topLevelFunctions(ast);
  const [call] = h.routeCalls(ast, 'router');
  assert.ok(call, 'fixture defines a route');
  const args = call.call.arguments.slice(1);
  const last = args[args.length - 1];
  return {
    key: `${method || call.method} ${p || call.path}`, method: method || call.method, path: p || call.path,
    file: 'fixture.js', line: 1, source, localFns,
    handler: /Function/.test(last.type) ? last : localFns.get(last.name) || null,
    middleware: args.slice(0, -1).map(a => source.slice(a.start, a.end)), handlerText: source.slice(last.start, last.end),
  };
}
const facts = snippet => {
  const r = route(snippet);
  return h.readHandler({ source: r.source, localFns: r.localFns }, r.handler);
};
const sorted = set => [...set].sort();

test('body fields: destructuring with defaults and renames', () => {
  const f = facts(`router.post('/x', (req, res) => { const { a, b = 1, c: d } = req.body; res.json({ ok: true }); });`);
  assert.deepEqual(sorted(f.inputs.body), ['a', 'b', 'c']);
  assert.deepEqual(f.unresolved, []);
});

test('query fields: dot and string-literal access', () => {
  const f = facts(`router.get('/x', (req, res) => { const n = req.query.x + req.query['y']; res.json({ n }); });`);
  assert.deepEqual(sorted(f.inputs.query), ['x', 'y']);
});

test('aliases of req.body are followed, including `|| {}`', () => {
  const f = facts(`router.post('/x', (req, res) => { const body = req.body || {}; const { w } = body; res.json({ z: body.z, w }); });`);
  assert.deepEqual(sorted(f.inputs.body), ['w', 'z']);
  assert.deepEqual(f.unresolved, []);
});

test('a body passed on as a whole is unresolved, not guessed', () => {
  const f = facts(`router.post('/x', async (req, res) => { await service.save(req.body); res.json({ ok: 1 }); });`);
  assert.equal(f.inputs.body.size, 0);
  assert.match(f.unresolved.join('\n'), /req\.body is used as a whole/);
});

test('...rest and computed keys are unresolved', () => {
  assert.match(facts(`router.post('/x', (req, res) => { const { a, ...rest } = req.body; res.json({ a }); });`).unresolved.join(), /\.\.\.rest/);
  assert.match(facts(`router.post('/x', (req, res) => { const k = 'a'; res.json({ v: req.body[k] }); });`).unresolved.join(), /computed key/);
});

test('presence tests read no field', () => {
  const f = facts(`router.post('/x', (req, res) => { if (!req.body) return res.status(400).json({ e: 1 }); if (typeof req.query === 'object' && req.body && req.body.a) {} res.json({ ok: 1 }); });`);
  assert.deepEqual(f.unresolved, []);
  assert.deepEqual(sorted(f.inputs.body), ['a']);
});

test('path parameters', () => {
  const f = facts(`router.get('/x/:id', (req, res) => { const { slot } = req.params; res.json({ id: req.params.id, slot }); });`);
  assert.deepEqual(sorted(f.inputs.path), ['id', 'slot']);
});

test('status codes from chains, sendStatus, redirect and the default 200', () => {
  const f = facts(`router.get('/x', (req, res) => {
    if (a) return res.status(400).json({ error: 'x' });
    if (b) return res.sendStatus(204);
    if (c) return res.redirect('/y');
    if (d) return res.set('X-A', '1').status(503).send({ error: 'busy' });
    res.json({ success: true });
  });`);
  assert.deepEqual(f.sends.map(s => s.code), [400, 204, 302, 503, 200]);
  assert.deepEqual(f.sends[0].keys, ['error']);
  assert.deepEqual(f.sends[3].keys, ['error']);
  assert.deepEqual(f.unresolved, []);
});

test('spread and non-literal bodies are marked, not read', () => {
  const f = facts(`router.get('/x', (req, res) => { if (a) return res.json(result); res.json({ success: true, ...status }); });`);
  assert.equal(f.sends[0].literal, false);
  assert.equal(f.sends[1].spread, true);
  assert.deepEqual(f.sends[1].keys, ['success']);
});

test('a status that is not a number literal is unresolved', () => {
  const f = facts(`router.get('/x', (req, res) => { res.status(code).json({ a: 1 }); });`);
  assert.equal(f.sends[0].code, null);
  assert.match(f.unresolved.join(), /not a number literal/);
});

test('res handed to a helper in the same file is followed', () => {
  const f = facts(`function notFound(r) { return r.status(404).json({ error: 'nf' }); }
router.get('/x', (req, res) => { if (!a) return notFound(res); res.json({ ok: 1 }); });`);
  assert.deepEqual(f.sends.map(s => s.code), [404, 200]);
  assert.equal(f.helpers.length, 1);
  assert.deepEqual(f.unresolved, []);
});

test('res piped or handed elsewhere is unresolved', () => {
  const f = facts(`router.get('/x', (req, res) => { upstream.pipe(res); });`);
  assert.match(f.unresolved.join(), /res is passed to upstream\.pipe\(\)/);
});

test('a nested function with its own `res` parameter is not the route\'s res', () => {
  const f = facts(`router.get('/x', (req, res) => {
    https.get(url, (res) => { res.on('data', d => d); resolve(res); });
    res.json({ ok: 1 });
  });`);
  assert.deepEqual(f.sends.map(s => s.code), [200]);
  assert.deepEqual(f.unresolved, []);
});

test('the route\'s res used inside a callback still counts', () => {
  const f = facts(`router.get('/x', (req, res) => { p.then(() => res.status(201).json({ ok: 1 })); });`);
  assert.deepEqual(f.sends.map(s => s.code), [201]);
});

test('inert res members, next(), headers, unknown res methods', () => {
  assert.deepEqual(facts(`router.get('/x', (req, res) => { if (!res.headersSent) res.json({ a: 1 }); res.on('close', f); });`).unresolved, []);
  assert.match(facts(`router.get('/x', (req, res, next) => { next(); });`).unresolved.join(), /next\(\)/);
  assert.match(facts(`router.get('/x', (req, res) => { res.json({ t: req.headers.x }); });`).unresolved.join(), /header/);
  assert.match(facts(`router.get('/x', (req, res) => { res.write('x'); res.end(); });`).unresolved.join(), /res\.write\(\) is not understood/);
  assert.match(facts(`router.get('/x', (req, res) => { res.statusCode = 500; res.end(); });`).unresolved.join(), /statusCode is assigned/);
});

test('routes split across lines and template-literal paths are found', () => {
  const ast = h.parse("router.get(\n  `/a`,\n  (req, res) => res.json({}));\nrouter\n  .post('/b', fn);", 'x.js');
  assert.deepEqual(h.routeCalls(ast, 'router').map(c => `${c.method} ${c.path}`), ['GET /a', 'POST /b']);
});

// ---------- comparison rules ----------

const spec = op => ({ paths: { '/x': { get: op } }, components: { schemas: {
  Err: { type: 'object', properties: { error: { type: 'string' } } },
} } });
const compare = (snippet, op) => h.compareRoute(spec(op), route(snippet, { method: 'GET', path: '/x' }));

test('a matching route has no issues', () => {
  const r = compare(`router.get('/x', (req, res) => { if (!req.query.q) return res.status(400).json({ error: 'q' }); res.json({ ok: true }); });`, {
    parameters: [{ name: 'q', in: 'query', schema: { type: 'string' } }],
    responses: {
      200: { description: 'ok', content: { 'application/json': { schema: { type: 'object', required: ['ok'], properties: { ok: { type: 'boolean' } } } } } },
      400: { description: 'bad', content: { 'application/json': { schema: { $ref: '#/components/schemas/Err' } } } },
    },
  });
  assert.deepEqual(r.issues, []);
  assert.deepEqual(r.unresolved, []);
});

test('a response built elsewhere is unresolved even when a schema is documented', () => {
  const r = compare(`router.get('/x', async (req, res) => { const result = await svc.get(); res.json(result); });`, {
    responses: { 200: { description: 'ok', content: { 'application/json': { schema: { type: 'object', properties: { a: {} } } } } } },
  });
  assert.deepEqual(r.issues, []);
  assert.match(r.unresolved.join(), /200 response is built elsewhere/);
});

test('a response object built in a local variable is followed', () => {
  const body = `router.get('/x', (req, res) => { const out = { a: 1 }; if (req.query.f) out.b = 2; res.json(out); });`;
  const params = [{ name: 'f', in: 'query', schema: { type: 'string' } }];
  const schema = (props, required) => ({ parameters: params, responses: { 200: { description: 'ok', content: { 'application/json': { schema: { type: 'object', required, properties: props } } } } } });
  const ok = compare(body, schema({ a: {}, b: {} }, ['a']));
  assert.deepEqual(ok.issues, []);
  assert.deepEqual(ok.unresolved, []);
  assert.match(compare(body, schema({ a: {}, b: {} }, ['a', 'b'])).issues.join(), /requires `b`, which some responses omit/);
  assert.match(compare(body, schema({ a: {} }, ['a'])).issues.join(), /200 response has `b`/);
  const passedOn = compare(`router.get('/x', (req, res) => { const out = { a: 1 }; decorate(out); res.json(out); });`, schema({ a: {} }, ['a']));
  assert.match(passedOn.unresolved.join(), /built elsewhere/);
});

test('each kind of disagreement is reported', () => {
  const r = compare(`router.get('/x', (req, res) => {
    const { a } = req.query;
    if (!a) return res.status(500).json({ error: 'x' });
    if (b) return res.json({ ok: true });
    res.json({ ok: true, extra: 1 });
  });`, {
    parameters: [{ name: 'gone', in: 'query', schema: { type: 'string' } }],
    responses: {
      200: { description: 'ok', content: { 'application/json': { schema: { type: 'object', required: ['ok', 'extra'], properties: { ok: {}, extra: {}, never: {} } } } } },
      404: { description: 'nf' },
    },
  });
  const text = r.issues.join('\n');
  assert.match(text, /reads query parameter `a`, not documented/);
  assert.match(text, /documents query parameter `gone`, which the code never reads/);
  assert.match(text, /can send 500, not documented/);
  assert.match(text, /documents 404, which the code never sends/);
  assert.match(text, /200 schema documents `never`, which the code never sends/);
  assert.match(text, /200 schema requires `extra`, which some responses omit/);
});

test('an undocumented response field is an issue; a spread makes the rest unresolved', () => {
  const r = compare(`router.get('/x', (req, res) => { res.json({ ok: true, more: 1, ...status }); });`, {
    responses: { 200: { description: 'ok', content: { 'application/json': { schema: { type: 'object', properties: { ok: {}, other: {} } } } } } },
  });
  assert.match(r.issues.join(), /200 response has `more`, not in the documented schema/);
  assert.doesNotMatch(r.issues.join(), /other/);
  assert.match(r.unresolved.join(), /built elsewhere or spread in/);
});

test('body fields are compared both ways', () => {
  const s = { paths: { '/x': { post: {
    requestBody: { content: { 'application/json': { schema: { type: 'object', properties: { a: {}, old: {} } } } } },
    responses: { 200: { description: 'ok' } },
  } } } };
  const r = h.compareRoute(s, route(`router.post('/x', (req, res) => { const { a, b } = req.body; res.json({}); });`));
  assert.match(r.issues.join('\n'), /reads body field `b`, not documented/);
  assert.match(r.issues.join('\n'), /documents body field `old`, which the code never reads/);
});

test('a handler that is not a function here still has a fingerprint that follows it', () => {
  const a = route(`router.get('/x', metrics.getHandler());`);
  const b = route(`router.get('/x', metrics.getOtherHandler());`);
  assert.equal(a.handler, null);
  const empty = require('crypto').createHash('sha256').digest('hex').slice(0, 12);
  assert.notEqual(h.fingerprint(a, null), empty, 'not the hash of nothing');
  assert.notEqual(h.fingerprint(a, null), h.fingerprint(b, null));
});

test('the fingerprint changes when the handler changes', () => {
  const a = route(`router.get('/x', (req, res) => { res.json({ a: 1 }); });`);
  const b = route(`router.get('/x', (req, res) => { res.json({ a: 2 }); });`);
  assert.notEqual(h.fingerprint(a, null), h.fingerprint(b, null));
  assert.equal(h.fingerprint(a, null), h.fingerprint(route(`router.get('/x', (req, res) => { res.json({ a: 1 }); });`), null));
});

// ---------- against the real code ----------

test('the syntax-tree scan and the text scan find the same routes', () => {
  const tree = h.collectRoutes();
  assert.deepEqual(tree.problems, []);
  assert.deepEqual(tree.routes.map(r => r.key).sort(), [...scanRoutes().codeRoutes.keys()].sort());
});
