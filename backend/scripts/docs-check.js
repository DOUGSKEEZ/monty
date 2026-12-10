#!/usr/bin/env node
/**
 * npm run docs:check
 *
 * Runs the three static API-docs checks and fails if any of them fails:
 *   1. routes    (check-openapi.js)  every route in the code is in openapi.json, and back
 *   2. handlers  (check-handlers.js) each handler's inputs, status codes and response
 *                                    fields match its documentation
 *   3. markdown  (openapi-to-md.js)  docs/NodeBackend-api-docs.md is the current render
 * Nothing starts up and nothing is called. For the live check against the
 * running backend, see npm run docs:live; for the checks' own tests, npm run docs:test.
 */
const fs = require('fs');
const routes = require('./check-openapi');
const handlers = require('./check-handlers');
const md = require('./openapi-to-md');

const results = [];

console.log('── 1. Routes ──');
results.push(routes.run());

console.log('\n── 2. Handlers ──');
results.push(handlers.run());

console.log('\n── 3. Markdown ──');
const spec = JSON.parse(fs.readFileSync(md.SPEC, 'utf8'));
const current = fs.existsSync(md.OUT) ? fs.readFileSync(md.OUT, 'utf8') : '';
const fresh = current === md.render(spec);
console.log(fresh ? '✓ docs/NodeBackend-api-docs.md matches the spec.'
  : '✗ docs/NodeBackend-api-docs.md is out of date: run `npm run docs:md` in backend/.');
results.push(fresh);

const ok = results.every(Boolean);
console.log(`\n${ok ? '✓ API docs check passed.' : '✗ API docs check failed.'}`);
process.exit(ok ? 0 : 1);
