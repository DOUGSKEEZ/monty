#!/usr/bin/env node
/**
 * Route check (part of npm run docs:check)
 *
 * Compares the backend's Express routes with docs/openapi.json and lists
 *   - routes in the code that the spec doesn't document
 *   - spec entries whose route no longer exists in the code
 * Fails if either list is non-empty (or a route can't be read).
 *
 * It reads src/server.js and src/routes/*.js as text, so nothing starts up.
 * It understands the patterns this backend uses:
 *   app.<verb>('/path', ...)                  in src/server.js
 *   const x = require('./routes/name')  +  app.use('/prefix', x)
 *   router.<verb>('/path', ...)               in a mounted route file
 * Anything else that defines routes (router.route(), router.use('/x', ...),
 * app.all(), a route file that isn't mounted the usual way) is reported as
 * "not understood" and fails the check, so a new pattern can't slip past.
 *
 * check-handlers.js finds the same routes a second, independent way (from a
 * syntax tree) and fails if the two lists differ.
 */

const fs = require('fs');
const path = require('path');

const BACKEND = path.join(__dirname, '..');
const SERVER = path.join(BACKEND, 'src', 'server.js');
const ROUTES_DIR = path.join(BACKEND, 'src', 'routes');
const SPEC = path.join(BACKEND, 'docs', 'openapi.json');

// Routes that are not part of the API: the frontend's single-page-app fallback.
const IGNORED = new Set(['GET {*path}']);

const VERBS = ['get', 'post', 'put', 'patch', 'delete'];

// Blank out whole-line comments so commented-out routes don't count
// (blanked, not removed, so reported line numbers stay right).
function stripCommentLines(source) {
  return source
    .split('\n')
    .map(line => (/^\s*(\/\/|\/\*|\*)/.test(line) ? '' : line))
    .join('\n');
}

// Express ':id' and OpenAPI '{id}' name the same parameter.
function normalizePath(p) {
  const joined = p.replace(/:(\w+)/g, '{$1}');
  return joined.length > 1 ? joined.replace(/\/+$/, '') : joined;
}

// Every <obj>.<verb>('path' ...) call, even when split across lines.
function findRoutes(source, obj) {
  const re = new RegExp(`\\b${obj}\\.(${VERBS.join('|')})\\(\\s*(['"\`])([^'"\`]+)\\2`, 'g');
  return [...source.matchAll(re)].map(m => ({ method: m[1].toUpperCase(), path: m[3] }));
}

function lineOf(source, index) {
  return source.slice(0, index).split('\n').length;
}

// Scans the code; returns { codeRoutes: Map("METHOD /path" -> file), problems }.
function scanRoutes() {
  const problems = [];
  const codeRoutes = new Map();

  function addRoute(method, routePath, where) {
    const key = `${method} ${normalizePath(routePath)}`;
    if (!IGNORED.has(key)) codeRoutes.set(key, where);
  }

  // --- server.js: its own routes, and which route file is mounted where ---
  const server = stripCommentLines(fs.readFileSync(SERVER, 'utf8'));

  for (const r of findRoutes(server, 'app')) addRoute(r.method, r.path, 'src/server.js');

  for (const m of server.matchAll(/\bapp\.all\(/g)) {
    problems.push(`src/server.js:${lineOf(server, m.index)} app.all() is not understood`);
  }

  const requires = new Map(); // variable name -> route file name
  for (const m of server.matchAll(/const\s+(\w+)\s*=\s*require\(\s*['"]\.\/routes\/([\w-]+)(?:\.js)?['"]\s*\)/g)) {
    requires.set(m[1], m[2]);
  }

  const mounts = new Map(); // route file name -> prefix
  for (const m of server.matchAll(/\bapp\.use\(\s*['"]([^'"]+)['"]\s*,\s*([\w.]+)\s*\)/g)) {
    const [, prefix, handler] = m;
    if (requires.has(handler)) {
      mounts.set(requires.get(handler), prefix);
    } else if (prefix.startsWith('/api/')) {
      problems.push(`src/server.js:${lineOf(server, m.index)} app.use('${prefix}', ${handler}) is not understood`);
    }
  }

  // --- route files ---
  for (const file of fs.readdirSync(ROUTES_DIR).filter(f => f.endsWith('.js')).sort()) {
    const name = file.replace(/\.js$/, '');
    const rel = `src/routes/${file}`;
    const source = stripCommentLines(fs.readFileSync(path.join(ROUTES_DIR, file), 'utf8'));
    const routes = findRoutes(source, 'router');

    for (const m of source.matchAll(/\brouter\.(route|all)\(|\brouter\.use\(\s*['"]/g)) {
      problems.push(`${rel}:${lineOf(source, m.index)} ${m[0].replace(/\(.*$/s, '()')} is not understood`);
    }

    if (!mounts.has(name)) {
      if (routes.length) {
        const count = `${routes.length} route${routes.length === 1 ? '' : 's'}`;
        problems.push(`${rel} defines ${count} but is not mounted in server.js the usual way`);
      }
      continue;
    }
    const prefix = mounts.get(name);
    for (const r of routes) addRoute(r.method, prefix + r.path, rel);
  }

  return { codeRoutes, problems };
}

function specRouteKeys(spec) {
  const keys = new Set();
  for (const [p, item] of Object.entries(spec.paths || {})) {
    for (const verb of Object.keys(item)) {
      if (VERBS.includes(verb)) keys.add(`${verb.toUpperCase()} ${normalizePath(p)}`);
    }
  }
  return keys;
}

const byPath = (a, b) => a.split(' ')[1].localeCompare(b.split(' ')[1]) || a.localeCompare(b);
const group = key => key.split(' ')[1].split('/').slice(0, 3).join('/');

function printGrouped(keys) {
  let current = null;
  for (const key of keys.sort(byPath)) {
    if (group(key) !== current) {
      current = group(key);
      const count = keys.filter(k => group(k) === current).length;
      console.log(`  ${current} (${count})`);
    }
    const [method, p] = key.split(' ');
    console.log(`    ${method.padEnd(6)} ${p}`);
  }
}

// Prints the report; returns true when the spec and the code list the same routes.
function run() {
  const { codeRoutes, problems } = scanRoutes();
  const specRoutes = specRouteKeys(JSON.parse(fs.readFileSync(SPEC, 'utf8')));

  const undocumented = [...codeRoutes.keys()].filter(k => !specRoutes.has(k));
  const stale = [...specRoutes].filter(k => !codeRoutes.has(k));

  console.log(`Routes: ${codeRoutes.size} in the code, ${specRoutes.size} in docs/openapi.json\n`);

  if (undocumented.length) {
    console.log(`Undocumented (${undocumented.length}):`);
    printGrouped(undocumented);
    console.log();
  }
  if (stale.length) {
    console.log(`In the spec but not in the code (${stale.length}):`);
    printGrouped(stale);
    console.log();
  }
  if (problems.length) {
    console.log(`Not understood (${problems.length}), so the lists above may be incomplete:`);
    for (const p of problems) console.log(`  ${p}`);
    console.log();
  }

  if (undocumented.length || stale.length || problems.length) {
    console.log('✗ docs/openapi.json does not match the routes.');
    return false;
  }
  console.log('✓ docs/openapi.json documents every route.');
  return true;
}

module.exports = { scanRoutes, specRouteKeys, normalizePath, run, IGNORED, VERBS };

if (require.main === module) process.exit(run() ? 0 : 1);
