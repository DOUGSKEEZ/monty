#!/usr/bin/env node
/**
 * Handler check (part of npm run docs:check)
 *
 * Parses src/server.js and src/routes/*.js into syntax trees (acorn), finds
 * every route and its handler function, and reads from the handler:
 *   - the query parameters, body fields and path parameters it reads
 *   - the status codes it can send
 *   - the top-level keys of each JSON object it sends, per status code
 * then compares each with the route's entry in docs/openapi.json.
 *
 * What it can't read for certain is listed as "unresolved" instead of guessed:
 * a body or query object used as a whole (passed to a service), a status code
 * that isn't a number literal, a response object built elsewhere or spread in
 * (`...status`), `res` piped or handed to a function outside the file.
 * Each unresolved route needs a hand review recorded in docs-reviewed.json:
 * the reviewer's note plus a fingerprint of the handler's source. When the
 * handler's code changes, the fingerprint no longer matches and the route
 * needs review again.
 *
 * As a cross-check it also requires its route list to equal the one
 * check-openapi.js finds from the text, by a different method.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const acorn = require('acorn');
const { scanRoutes, normalizePath, IGNORED, VERBS } = require('./check-openapi');

const BACKEND = path.join(__dirname, '..');
const SERVER = path.join(BACKEND, 'src', 'server.js');
const ROUTES_DIR = path.join(BACKEND, 'src', 'routes');
const SPEC = path.join(BACKEND, 'docs', 'openapi.json');
const REVIEWED = path.join(__dirname, 'docs-reviewed.json');

// res methods that send the response, and ones that only set something on it.
const SENDERS = new Set(['json', 'send', 'sendFile', 'end', 'download', 'redirect', 'sendStatus']);
const SETTERS = new Set(['status', 'set', 'type', 'header', 'setHeader', 'append', 'vary', 'removeHeader']);
// res members whose use sends nothing.
const INERT = new Set(['headersSent', 'statusCode', 'on', 'once', 'destroy', 'getHeader']);
// req members that carry API input, by documentation location.
const INPUTS = { query: 'query', body: 'body', params: 'path' };

// ---------- syntax-tree helpers ----------

function parse(source, file) {
  try {
    return acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'script', locations: true, allowHashBang: true });
  } catch (e) {
    throw new Error(`${file}: cannot parse: ${e.message}`);
  }
}

const isFn = n => n && /^(FunctionDeclaration|FunctionExpression|ArrowFunctionExpression)$/.test(n.type);

// Visits every node with its ancestors (nearest last). Skips non-computed
// property names, which are labels, not references.
function visit(node, fn, ancestors = []) {
  if (!node || typeof node.type !== 'string') return;
  fn(node, ancestors);
  const next = ancestors.concat(node);
  for (const [key, value] of Object.entries(node)) {
    if (key === 'loc' || key === 'start' || key === 'end') continue;
    if ((node.type === 'MemberExpression' && key === 'property' && !node.computed) ||
        (node.type === 'Property' && key === 'key' && (!node.computed || node.shorthand)) ||
        (node.type === 'MethodDefinition' && key === 'key' && !node.computed)) continue;
    if (Array.isArray(value)) value.forEach(v => visit(v, fn, next));
    else if (value && typeof value.type === 'string') visit(value, fn, next);
  }
}

// Names bound by a parameter or declaration pattern.
function patternNames(p, out = []) {
  if (!p) return out;
  if (p.type === 'Identifier') out.push(p.name);
  else if (p.type === 'ObjectPattern') p.properties.forEach(q => patternNames(q.type === 'RestElement' ? q.argument : q.value, out));
  else if (p.type === 'ArrayPattern') p.elements.forEach(e => patternNames(e, out));
  else if (p.type === 'RestElement') patternNames(p.argument, out);
  else if (p.type === 'AssignmentPattern') patternNames(p.left, out);
  return out;
}

// Names a function declares itself (parameters and variables), not counting nested functions.
function declaredIn(fnNode) {
  const names = new Set();
  fnNode.params.forEach(p => patternNames(p).forEach(n => names.add(n)));
  visit(fnNode.body, (n, anc) => {
    if (anc.slice(1).some(isFn)) return; // inside a nested function
    if (n.type === 'VariableDeclarator') patternNames(n.id).forEach(x => names.add(x));
    if (n.type === 'FunctionDeclaration' && n.id) names.add(n.id.name);
    if (n.type === 'CatchClause' && n.param) patternNames(n.param).forEach(x => names.add(x));
  });
  return names;
}

// Every reference to `name` inside root that isn't shadowed by a nested function.
function references(root, name) {
  const refs = [];
  visit(root.body, (n, anc) => {
    if (n.type !== 'Identifier' || n.name !== name) return;
    const parent = anc[anc.length - 1];
    if (parent && parent.type === 'VariableDeclarator' && parent.id === n) return;
    const nestedFns = anc.filter(isFn);
    if (nestedFns.some(f => declaredIn(f).has(name))) return;
    refs.push({ node: n, ancestors: [root, ...anc] });
  });
  return refs;
}

const line = n => n.loc.start.line;
const literalNumber = n => (n && n.type === 'Literal' && typeof n.value === 'number' ? n.value : null);
const keyName = p => (!p.computed && p.key.type === 'Identifier' ? p.key.name
  : p.key.type === 'Literal' && typeof p.key.value === 'string' ? p.key.value : null);

function sourceText(src, n) {
  return src.slice(n.start, n.end).replace(/\s+/g, ' ').slice(0, 60);
}

// ---------- reading one handler ----------

function newFacts() {
  return {
    inputs: { query: new Set(), body: new Set(), path: new Set() },
    sends: [],        // { code, line, kind, keys, spread, literal }
    unresolved: [],   // human-readable reasons
    helpers: [],      // local functions followed (their source goes into the fingerprint)
  };
}

// node is an expression that evaluates to req.<container> (or an alias of it).
function readContainer(ctx, facts, where, node, ancestors, container) {
  const parent = ancestors[ancestors.length - 1];
  const up = ancestors.slice(0, -1);
  const fields = facts.inputs[INPUTS[container]];
  const whole = why => facts.unresolved.push(`line ${line(node)}: req.${container} ${why}`);

  if (parent.type === 'MemberExpression' && parent.object === node) {
    if (!parent.computed) return fields.add(parent.property.name);
    if (parent.property.type === 'Literal' && typeof parent.property.value === 'string') return fields.add(parent.property.value);
    return whole('is read with a computed key');
  }
  if (parent.type === 'VariableDeclarator' && parent.init === node) {
    if (parent.id.type === 'Identifier') {
      // An alias: follow every use of the new name the same way.
      for (const r of references(where, parent.id.name)) {
        readContainer(ctx, facts, where, r.node, r.ancestors, container);
      }
      return;
    }
    if (parent.id.type === 'ObjectPattern') return destructure(parent.id, fields, whole);
  }
  if (parent.type === 'AssignmentExpression' && parent.right === node && parent.left.type === 'ObjectPattern') {
    return destructure(parent.left, fields, whole);
  }
  // `req.body || {}` and `req.body ?? {}` stand for req.body itself.
  if (parent.type === 'LogicalExpression' && parent.left === node && /^(\|\||\?\?)$/.test(parent.operator) &&
      parent.right.type === 'ObjectExpression' && parent.right.properties.length === 0) {
    return readContainer(ctx, facts, where, parent, up, container);
  }
  // Presence tests read no field.
  if ((parent.type === 'UnaryExpression' && /^(!|typeof)$/.test(parent.operator)) ||
      (parent.type === 'LogicalExpression' && parent.operator === '&&' && parent.left === node) ||
      onlyTested(node, ancestors)) return;
  whole(`is used as a whole (${parent.type}: ${sourceText(ctx.source, parent)})`);
}

// True when node's value only decides a condition (if, ?:, a loop), possibly
// through &&, || and ! on the way: e.g. `if (a && req.body)`.
function onlyTested(node, ancestors) {
  let cur = node;
  for (let i = ancestors.length - 1; i >= 0; i--) {
    const p = ancestors[i];
    if (p.type === 'LogicalExpression' || (p.type === 'UnaryExpression' && p.operator === '!')) { cur = p; continue; }
    return /^(IfStatement|ConditionalExpression|WhileStatement|DoWhileStatement|ForStatement)$/.test(p.type) && p.test === cur;
  }
  return false;
}

function destructure(pattern, fields, whole) {
  for (const p of pattern.properties) {
    if (p.type === 'RestElement') { whole('is destructured with ...rest'); continue; }
    const k = keyName(p);
    if (k === null) whole('is destructured with a computed key');
    else fields.add(k);
  }
}

// node is a reference to res (or the res parameter of a helper).
function readRes(ctx, facts, node, ancestors, depth) {
  let cur = node;
  let i = ancestors.length - 1;
  const chain = []; // [{ name, args, call }]
  for (;;) {
    const parent = ancestors[i];
    if (!parent || parent.type !== 'MemberExpression' || parent.object !== cur || parent.computed) break;
    const call = ancestors[i - 1];
    if (call && call.type === 'CallExpression' && call.callee === parent) {
      chain.push({ name: parent.property.name, args: call.arguments, call });
      cur = call;
      i -= 2;
    } else {
      // A property, not a call: res.headersSent, res.statusCode, res.locals
      const prop = parent.property.name;
      const assigned = ancestors[i - 1] && ancestors[i - 1].type === 'AssignmentExpression' && ancestors[i - 1].left === parent;
      if (chain.length === 0 && INERT.has(prop) && !assigned) return;
      facts.unresolved.push(`line ${line(parent)}: res.${prop} ${assigned ? 'is assigned' : 'is used'}`);
      return;
    }
  }

  if (chain.length === 0) {
    const parent = ancestors[ancestors.length - 1];
    if (parent.type === 'CallExpression' && parent.arguments.includes(node)) {
      const index = parent.arguments.indexOf(node);
      const helper = parent.callee.type === 'Identifier' && ctx.localFns.get(parent.callee.name);
      if (helper && depth < 3 && helper.params[index] && helper.params[index].type === 'Identifier') {
        facts.helpers.push(helper);
        for (const r of references(helper, helper.params[index].name)) {
          readRes(ctx, facts, r.node, r.ancestors, depth + 1);
        }
        return;
      }
      facts.unresolved.push(`line ${line(parent)}: res is passed to ${sourceText(ctx.source, parent.callee)}()`);
      return;
    }
    facts.unresolved.push(`line ${line(node)}: res is used as a whole (${parent.type})`);
    return;
  }

  let code = 200;
  let codeKnown = true;
  let sender = null;
  for (const step of chain) {
    if (step.name === 'status' || step.name === 'sendStatus') {
      const n = literalNumber(step.args[0]);
      if (n === null) { codeKnown = false; code = null; } else code = n;
    }
    if (step.name === 'redirect') {
      const n = literalNumber(step.args[0]);
      code = n === null ? 302 : n;
    }
    if (SENDERS.has(step.name)) sender = step;
    else if (!SETTERS.has(step.name) && !INERT.has(step.name)) {
      facts.unresolved.push(`line ${line(step.call)}: res.${step.name}() is not understood`);
      return;
    }
  }
  if (!codeKnown) facts.unresolved.push(`line ${line(chain[0].call)}: status code is not a number literal`);
  if (!sender) {
    // Only sets something (res.status(x) before a pipe, res.setHeader(...)).
    if (chain.some(s => s.name === 'status')) {
      facts.sends.push({ code: codeKnown ? code : null, line: line(chain[0].call), kind: 'status-only', keys: null, spread: false, literal: false });
    }
    return;
  }
  const arg = sender.args[0];
  const send = { code: codeKnown ? code : null, line: line(sender.call), kind: sender.name, keys: null, optionalKeys: [], spread: false, literal: false };
  if ((sender.name === 'json' || sender.name === 'send') && arg && arg.type === 'ObjectExpression') {
    send.literal = true;
    send.keys = [];
    for (const p of arg.properties) {
      if (p.type === 'SpreadElement') { send.spread = true; continue; }
      const k = keyName(p);
      if (k === null) send.spread = true; else send.keys.push(k);
    }
  } else if ((sender.name === 'json' || sender.name === 'send') && arg && arg.type === 'Identifier') {
    const local = localObject(ancestors[0], arg.name, sender.call);
    if (local) Object.assign(send, { literal: true, keys: local.always, optionalKeys: local.sometimes, spread: local.spread });
  }
  facts.sends.push(send);
}

// A response object built in a local variable and only added to by name:
//   const out = { a, b }; if (x) out.c = y; res.json(out);
// Returns its keys (always / sometimes), or null if the variable is used any
// other way (passed on, reassigned, spread elsewhere), which can't be followed.
function localObject(root, name, sendCall) {
  const decls = [];
  visit(root.body, n => {
    if (n.type === 'VariableDeclarator' && n.id.type === 'Identifier' && n.id.name === name) decls.push(n);
  });
  if (decls.length !== 1 || !decls[0].init || decls[0].init.type !== 'ObjectExpression') return null;
  const always = [];
  let spread = false;
  for (const p of decls[0].init.properties) {
    if (p.type === 'SpreadElement') { spread = true; continue; }
    const k = keyName(p);
    if (k === null) spread = true; else always.push(k);
  }
  const sometimes = [];
  for (const r of references(root, name)) {
    const parent = r.ancestors[r.ancestors.length - 1];
    const grand = r.ancestors[r.ancestors.length - 2];
    if (parent === sendCall) continue; // the send itself
    if (parent.type === 'MemberExpression' && parent.object === r.node) {
      if (grand && grand.type === 'AssignmentExpression' && grand.left === parent) {
        if (parent.computed) return null;
        if (!always.includes(parent.property.name)) sometimes.push(parent.property.name);
      }
      continue; // a read, or a nested change that adds no top-level field
    }
    return null;
  }
  return { always, sometimes: [...new Set(sometimes)], spread };
}

function readHandler(ctx, fnNode) {
  const facts = newFacts();
  const [reqParam, resParam, nextParam] = fnNode.params;
  if (reqParam && reqParam.type !== 'Identifier') facts.unresolved.push(`line ${line(reqParam)}: req is destructured in the parameter list`);
  if (resParam && resParam.type !== 'Identifier') facts.unresolved.push(`line ${line(resParam)}: res is destructured in the parameter list`);

  if (reqParam && reqParam.type === 'Identifier') {
    for (const r of references(fnNode, reqParam.name)) {
      const parent = r.ancestors[r.ancestors.length - 1];
      if (parent.type === 'MemberExpression' && parent.object === r.node && !parent.computed) {
        const prop = parent.property.name;
        if (INPUTS[prop]) readContainer(ctx, facts, fnNode, parent, r.ancestors.slice(0, -1), prop);
        else if (prop === 'headers' || prop === 'get' || prop === 'header') facts.unresolved.push(`line ${line(parent)}: reads a request header`);
        // Other members (req.ip, req.on, req.method) carry no documented input.
      } else {
        facts.unresolved.push(`line ${line(r.node)}: req is used as a whole (${parent.type}: ${sourceText(ctx.source, parent)})`);
      }
    }
  }
  if (resParam && resParam.type === 'Identifier') {
    for (const r of references(fnNode, resParam.name)) readRes(ctx, facts, r.node, r.ancestors, 0);
  }
  if (nextParam && nextParam.type === 'Identifier' && references(fnNode, nextParam.name).length) {
    facts.unresolved.push(`line ${line(nextParam)}: calls next(), which hands the response to other middleware`);
  }
  return facts;
}

// ---------- finding routes in the syntax tree ----------

function topLevelFunctions(ast) {
  const fns = new Map();
  for (const st of ast.body) {
    if (st.type === 'FunctionDeclaration' && st.id) fns.set(st.id.name, st);
    if (st.type === 'VariableDeclaration') {
      for (const d of st.declarations) {
        if (d.id.type === 'Identifier' && isFn(d.init)) fns.set(d.id.name, d.init);
      }
    }
  }
  return fns;
}

// Calls of the form <objName>.<verb>('path', ...handlers) anywhere in the file.
function routeCalls(ast, objName) {
  const calls = [];
  visit(ast, n => {
    if (n.type !== 'CallExpression' || n.callee.type !== 'MemberExpression' || n.callee.computed) return;
    if (n.callee.object.type !== 'Identifier' || n.callee.object.name !== objName) return;
    if (!VERBS.includes(n.callee.property.name)) return;
    const first = n.arguments[0];
    const p = first && first.type === 'Literal' && typeof first.value === 'string' ? first.value
      : first && first.type === 'TemplateLiteral' && first.expressions.length === 0 ? first.quasis[0].value.cooked : null;
    if (p === null) return;
    calls.push({ method: n.callee.property.name.toUpperCase(), path: p, call: n });
  });
  return calls;
}

function collectRoutes() {
  const problems = [];
  const routes = [];
  const files = [];

  const serverSrc = fs.readFileSync(SERVER, 'utf8');
  const serverAst = parse(serverSrc, 'src/server.js');
  files.push({ rel: 'src/server.js', source: serverSrc, ast: serverAst, prefix: '', obj: 'app' });

  // const x = require('./routes/name')  +  app.use('/prefix', x)
  const requires = new Map();
  visit(serverAst, n => {
    if (n.type !== 'VariableDeclarator' || n.id.type !== 'Identifier' || !n.init) return;
    const c = n.init;
    if (c.type === 'CallExpression' && c.callee.type === 'Identifier' && c.callee.name === 'require' &&
        c.arguments[0] && c.arguments[0].type === 'Literal' && /^\.\/routes\/[\w-]+(\.js)?$/.test(c.arguments[0].value)) {
      requires.set(n.id.name, c.arguments[0].value.replace(/^\.\/routes\//, '').replace(/\.js$/, ''));
    }
  });
  const mounts = new Map();
  visit(serverAst, n => {
    if (n.type !== 'CallExpression' || n.callee.type !== 'MemberExpression' || n.callee.computed) return;
    if (n.callee.object.name !== 'app' || n.callee.property.name !== 'use') return;
    const [prefix, target] = n.arguments;
    if (!prefix || prefix.type !== 'Literal' || typeof prefix.value !== 'string') return;
    if (target && target.type === 'Identifier' && requires.has(target.name)) mounts.set(requires.get(target.name), prefix.value);
    else if (prefix.value.startsWith('/api/')) problems.push(`src/server.js:${line(n)} app.use('${prefix.value}', ...) is not understood`);
  });

  for (const file of fs.readdirSync(ROUTES_DIR).filter(f => f.endsWith('.js')).sort()) {
    const name = file.replace(/\.js$/, '');
    const rel = `src/routes/${file}`;
    const source = fs.readFileSync(path.join(ROUTES_DIR, file), 'utf8');
    const ast = parse(source, rel);
    const n = routeCalls(ast, 'router').length;
    if (!mounts.has(name)) {
      if (n) problems.push(`${rel} defines ${n} route${n === 1 ? '' : 's'} but is not mounted in server.js the usual way`);
      continue;
    }
    files.push({ rel, source, ast, prefix: mounts.get(name), obj: 'router' });
  }

  for (const f of files) {
    const localFns = topLevelFunctions(f.ast);
    for (const r of routeCalls(f.ast, f.obj)) {
      const key = `${r.method} ${normalizePath(f.prefix + r.path)}`;
      if (IGNORED.has(key)) continue;
      const args = r.call.arguments.slice(1);
      const last = args[args.length - 1];
      let handler = null;
      if (isFn(last)) handler = last;
      else if (last && last.type === 'Identifier' && localFns.has(last.name)) handler = localFns.get(last.name);
      routes.push({
        key, method: r.method, path: normalizePath(f.prefix + r.path), file: f.rel, line: line(r.call),
        source: f.source, localFns, handler,
        middleware: args.slice(0, -1).map(a => sourceText(f.source, a)),
        handlerText: last ? sourceText(f.source, last) : '(none)',
      });
    }
  }
  return { routes, problems };
}

// ---------- the spec side ----------

function resolveRef(spec, schema) {
  let s = schema;
  for (let i = 0; s && s.$ref && i < 10; i++) {
    const m = /^#\/components\/schemas\/([\w.-]+)$/.exec(s.$ref);
    if (!m || !spec.components.schemas[m[1]]) throw new Error(`unresolvable $ref ${s.$ref}`);
    s = spec.components.schemas[m[1]];
  }
  return s;
}

// Top-level property names of an object schema, and which are required.
// Returns null when the schema doesn't list properties (no claim to check).
function topLevel(spec, schema) {
  const s = resolveRef(spec, schema);
  if (!s) return null;
  if (s.allOf) {
    const parts = s.allOf.map(x => topLevel(spec, x));
    if (parts.some(x => x === null)) return null;
    return { props: new Set(parts.flatMap(x => [...x.props])), required: new Set(parts.flatMap(x => [...x.required])) };
  }
  if (!s.properties) return null;
  return { props: new Set(Object.keys(s.properties)), required: new Set(s.required || []) };
}

function docFacts(spec, op) {
  const params = { query: new Set(), path: new Set(), header: new Set() };
  for (const p of op.parameters || []) {
    if (p.$ref) throw new Error('parameter $ref is not supported by this check');
    if (!params[p.in]) throw new Error(`parameter location "${p.in}" is not supported by this check`);
    params[p.in].add(p.name);
  }
  let body = null;
  if (op.requestBody) {
    const json = op.requestBody.content && op.requestBody.content['application/json'];
    body = json && json.schema ? topLevel(spec, json.schema) : null;
    if (json && json.schema && body === null) body = { props: new Set(), required: new Set(), open: true };
  }
  // Per status code: null = no JSON schema documented; otherwise the listed
  // properties, or open = true for a schema that lists none (a map, or a bare object).
  const responses = new Map();
  for (const [code, r] of Object.entries(op.responses || {})) {
    const json = r.content && r.content['application/json'];
    if (!json || !json.schema) { responses.set(code, null); continue; }
    const top = topLevel(spec, json.schema);
    const resolved = resolveRef(spec, json.schema);
    responses.set(code, top || { props: new Set(), required: new Set(), open: true, map: !!resolved.additionalProperties });
  }
  return { params, body, hasBody: !!op.requestBody, responses };
}

// ---------- comparing ----------

const diff = (a, b) => [...a].filter(x => !b.has(x)).sort();
const list = xs => xs.map(x => `\`${x}\``).join(', ');

function compareRoute(spec, route) {
  const issues = [];
  const notes = [];
  const pathItem = Object.entries(spec.paths).find(([p]) => normalizePath(p) === route.path);
  const op = pathItem && pathItem[1][route.method.toLowerCase()];
  if (!op) return null; // the route check reports this

  if (!route.handler) {
    return { issues, unresolved: [`handler ${route.handlerText} is not a function in this file`], notes, facts: null };
  }
  const ctx = { source: route.source, localFns: route.localFns };
  const facts = readHandler(ctx, route.handler);
  const unresolved = [...facts.unresolved];
  if (route.middleware.length) unresolved.push(`runs middleware first: ${route.middleware.join(', ')}`);
  const doc = docFacts(spec, op);

  // Path parameters: the spec must name exactly the template's, and the code must read no others.
  const template = new Set([...route.path.matchAll(/\{(\w+)\}/g)].map(m => m[1]));
  for (const x of diff(template, doc.params.path)) issues.push(`path parameter \`${x}\` is not documented`);
  for (const x of diff(doc.params.path, template)) issues.push(`documents path parameter \`${x}\`, which isn't in the path`);
  for (const x of diff(facts.inputs.path, template)) issues.push(`code reads req.params.${x}, which isn't in the path`);

  // Query parameters, both ways.
  const queryWhole = facts.unresolved.some(u => u.includes('req.query'));
  for (const x of diff(facts.inputs.query, doc.params.query)) issues.push(`reads query parameter \`${x}\`, not documented`);
  if (!queryWhole) for (const x of diff(doc.params.query, facts.inputs.query)) issues.push(`documents query parameter \`${x}\`, which the code never reads`);

  // Body fields, both ways.
  const bodyWhole = facts.unresolved.some(u => u.includes('req.body'));
  const docBody = doc.body ? doc.body.props : new Set();
  if (facts.inputs.body.size && !doc.hasBody) issues.push(`reads body fields ${list([...facts.inputs.body].sort())}, but no request body is documented`);
  else for (const x of diff(facts.inputs.body, docBody)) if (!(doc.body && doc.body.open)) issues.push(`reads body field \`${x}\`, not documented`);
  if (!bodyWhole && doc.body && !doc.body.open) {
    for (const x of diff(docBody, facts.inputs.body)) issues.push(`documents body field \`${x}\`, which the code never reads`);
  }
  if (doc.hasBody && !facts.inputs.body.size && !bodyWhole) issues.push('documents a request body, but the code reads none');

  // Status codes, both ways.
  const codes = new Set(facts.sends.filter(s => s.code !== null).map(s => String(s.code)));
  const codeUnknown = facts.sends.some(s => s.code === null) || unresolved.some(u => /res (is passed|is used)|res\.\w+ is assigned/.test(u));
  const docCodes = new Set(doc.responses.keys());
  for (const x of diff(codes, docCodes)) issues.push(`can send ${x}, not documented`);
  if (!codeUnknown) for (const x of diff(docCodes, codes)) issues.push(`documents ${x}, which the code never sends`);

  // Response keys, per status code, where the code sends an object literal.
  for (const code of codes) {
    const sends = facts.sends.filter(s => String(s.code) === code && (s.kind === 'json' || s.kind === 'send'));
    if (!sends.length) continue;
    const docResp = doc.responses.get(code);
    const literal = sends.filter(s => s.literal);
    const keysOf = s => [...s.keys, ...s.optionalKeys];
    if (docResp === null || docResp === undefined) {
      if (literal.length) notes.push(`${code}: sends { ${[...new Set(literal.flatMap(keysOf))].join(', ')} } — no schema documented`);
      continue;
    }
    const unreadable = sends.filter(s => !s.literal || s.spread);
    if (unreadable.length) {
      unresolved.push(`${code} response is built elsewhere or spread in (line${unreadable.length > 1 ? 's' : ''} ${unreadable.map(s => s.line).join(', ')})`);
    }
    if (docResp.open) {
      if (!docResp.map) notes.push(`${code}: schema is an object with no properties listed`);
      continue;
    }
    const union = new Set(literal.flatMap(keysOf));
    for (const x of diff(union, docResp.props)) issues.push(`${code} response has \`${x}\`, not in the documented schema`);
    if (!unreadable.length) {
      for (const x of diff(docResp.props, union)) issues.push(`${code} schema documents \`${x}\`, which the code never sends`);
      const always = literal.map(s => new Set(s.keys)).reduce((a, b) => new Set([...a].filter(x => b.has(x))));
      for (const x of diff(docResp.required, always)) issues.push(`${code} schema requires \`${x}\`, which some responses omit`);
    }
  }
  // Codes whose body isn't documented at all.
  for (const [code, r] of doc.responses) if (r === null && codes.has(code)) {
    const sends = facts.sends.filter(s => String(s.code) === code && s.kind !== 'status-only');
    if (sends.length && sends.every(s => s.kind === 'json') && !sends.some(s => s.literal)) notes.push(`${code}: JSON body with no documented schema`);
  }
  return { issues, unresolved: [...new Set(unresolved)], notes: [...new Set(notes)], facts };
}

function fingerprint(route, facts) {
  const h = crypto.createHash('sha256');
  // A handler that isn't a function here (such as a call to a service's factory) has no
  // code to read: hash its expression, so pointing the route elsewhere still voids a review.
  if (route.handler) h.update(route.source.slice(route.handler.start, route.handler.end));
  else h.update(`handler: ${route.handlerText}`);
  for (const f of facts ? facts.helpers : []) h.update(route.source.slice(f.start, f.end));
  return h.digest('hex').slice(0, 12);
}

// ---------- report ----------

function run() {
  const spec = JSON.parse(fs.readFileSync(SPEC, 'utf8'));
  const reviewed = fs.existsSync(REVIEWED) ? JSON.parse(fs.readFileSync(REVIEWED, 'utf8')) : {};
  const { routes, problems } = collectRoutes();

  // Cross-check with the text scanner.
  const textKeys = new Set(scanRoutes().codeRoutes.keys());
  const treeKeys = new Set(routes.map(r => r.key));
  for (const k of diff(textKeys, treeKeys)) problems.push(`the text scan finds ${k}, the syntax tree doesn't`);
  for (const k of diff(treeKeys, textKeys)) problems.push(`the syntax tree finds ${k}, the text scan doesn't`);
  const dupes = routes.map(r => r.key).filter((k, i, a) => a.indexOf(k) !== i);
  for (const k of new Set(dupes)) problems.push(`${k} is defined more than once`);

  let failing = 0;
  let needReview = 0;
  let noSchema = 0;
  const staleReviews = new Set(Object.keys(reviewed));
  const out = [];
  for (const route of routes.sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method))) {
    const result = compareRoute(spec, route);
    if (!result) continue;
    staleReviews.delete(route.key);
    const fp = fingerprint(route, result.facts);
    const review = reviewed[route.key];
    const reviewOk = review && review.fingerprint === fp;
    const lines = [];
    for (const i of result.issues) lines.push(`    ✗ ${i}`);
    if (result.unresolved.length && !reviewOk) {
      lines.push(review ? `    ? the handler changed since its review (fingerprint ${fp}, reviewed ${review.fingerprint}):`
        : `    ? needs a hand review (fingerprint ${fp}):`);
      for (const u of result.unresolved) lines.push(`        ${u}`);
    }
    for (const n of result.notes) lines.push(`    ✗ ${n}`);
    if (result.issues.length) failing++;
    if (result.unresolved.length && !reviewOk) needReview++;
    if (result.notes.length) noSchema++;
    if (lines.length) out.push(`  ${route.key}   ${route.file}:${route.line}`, ...lines);
  }
  for (const k of staleReviews) problems.push(`docs-reviewed.json has a review for ${k}, which isn't a documented route`);

  console.log(`Handlers: ${routes.length} routes read from the syntax tree`);
  if (out.length) console.log(out.join('\n'));
  if (problems.length) {
    console.log(`\nNot understood (${problems.length}):`);
    for (const p of problems) console.log(`  ${p}`);
  }
  console.log(`\n${failing} route(s) disagree with the spec, ${needReview} need a hand review, ${noSchema} send JSON with no documented schema.`);
  // Every JSON response must describe its fields (Doug's call, 2026-12-09).
  const ok = !failing && !needReview && !noSchema && !problems.length;
  console.log(ok ? '✓ every handler matches its documentation.' : '✗ handlers and docs/openapi.json disagree.');
  return ok;
}

module.exports = { readHandler, collectRoutes, compareRoute, docFacts, routeCalls, topLevelFunctions, parse, fingerprint, run };

if (require.main === module) process.exit(run() ? 0 : 1);
