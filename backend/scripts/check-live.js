#!/usr/bin/env node
/**
 * npm run docs:live  [-- --base http://localhost:3001] [-- --only /api/jukebox]
 *
 * Calls the running backend's read-only GET routes and checks every response
 * against docs/openapi.json:
 *   - the status code must be documented for that route
 *   - the content type must be one the route documents
 *   - a JSON body must match the documented schema, where every object that
 *     lists its properties is treated as closed: a field the docs don't list
 *     fails, so the docs can't silently fall behind the code
 * Media responses (images, audio, video) are checked for status and content
 * type only; the download is cancelled once the headers arrive.
 *
 * Only GET routes listed in PLAN below are called. Every GET route in the
 * spec must have a PLAN entry, either how to call it or why it isn't called,
 * so a new route can't be skipped by accident. POST, PUT and DELETE routes
 * are never called: they move shades, play music or change settings.
 *
 * A passing run proves the docs match the backend in its current state (idle,
 * playing, ...). Run it again in other states to cover more.
 */

const fs = require('fs');
const path = require('path');
const Ajv = require('ajv');
const { normalizePath } = require('./check-openapi');

const SPEC = path.join(__dirname, '..', 'docs', 'openapi.json');

// ---------- turning OpenAPI 3.0 schemas into strict JSON Schema ----------

// Every schema keyword the docs may use. Anything else throws, so a new
// keyword gets handled on purpose instead of being ignored.
const KEYWORDS = new Set([
  'type', 'format', 'description', 'enum', 'default', 'example', 'nullable', 'title',
  'minimum', 'maximum', 'minLength', 'maxLength', 'minItems', 'maxItems', 'pattern',
  'properties', 'required', 'items', 'additionalProperties', 'allOf', '$ref',
]);
const ANNOTATIONS = ['description', 'example', 'default', 'title'];
// OpenAPI formats with no JSON Schema check (documentation only).
const OPENAPI_FORMATS = ['int32', 'int64', 'float', 'double', 'byte', 'binary', 'password'];

function strictSchema(spec, schema, where = 'schema', depth = 0) {
  if (depth > 40) throw new Error(`${where}: schema nests too deep (a $ref loop?)`);
  if (typeof schema === 'boolean') return schema;
  if (!schema || typeof schema !== 'object') throw new Error(`${where}: not a schema`);
  for (const k of Object.keys(schema)) {
    if (!KEYWORDS.has(k)) throw new Error(`${where}: schema keyword "${k}" is not supported by check-live.js`);
  }
  if (schema.$ref) {
    const m = /^#\/components\/schemas\/([\w.-]+)$/.exec(schema.$ref);
    if (!m || !spec.components || !spec.components.schemas[m[1]]) throw new Error(`${where}: unresolvable $ref ${schema.$ref}`);
    if (Object.keys(schema).length > 1) throw new Error(`${where}: $ref with sibling keywords`);
    return strictSchema(spec, spec.components.schemas[m[1]], `${where}→${m[1]}`, depth + 1);
  }
  let s = { ...schema };
  for (const a of ANNOTATIONS) delete s[a];

  if (s.allOf) {
    // Merge object parts into one schema so it can be closed as a whole.
    const parts = s.allOf.map((p, i) => strictSchema(spec, p, `${where}.allOf[${i}]`, depth + 1));
    const nullable = s.nullable === true; // allOf: [{ $ref }] + nullable is how a nullable shared object is written
    delete s.allOf;
    delete s.nullable;
    const merged = { type: 'object', properties: {}, required: [] };
    for (const p of [s, ...parts]) {
      if (p.type && p.type !== 'object') throw new Error(`${where}: allOf of non-object schemas is not supported`);
      for (const k of Object.keys(p)) {
        if (!['type', 'properties', 'required', 'additionalProperties'].includes(k)) throw new Error(`${where}: allOf part uses "${k}", which can't be merged`);
      }
      for (const [k, v] of Object.entries(p.properties || {})) {
        if (merged.properties[k]) throw new Error(`${where}: allOf parts both define "${k}"`);
        merged.properties[k] = v;
      }
      merged.required.push(...(p.required || []));
      if (p.additionalProperties !== undefined && p.additionalProperties !== false) {
        if (merged.additionalProperties !== undefined) throw new Error(`${where}: allOf parts both set additionalProperties`);
        merged.additionalProperties = p.additionalProperties;
      }
    }
    if (!merged.required.length) delete merged.required;
    if (merged.additionalProperties === undefined) merged.additionalProperties = false;
    if (nullable) merged.type = ['object', 'null'];
    return merged;
  }

  if (s.properties) {
    const props = {};
    for (const [k, v] of Object.entries(s.properties)) props[k] = strictSchema(spec, v, `${where}.${k}`, depth + 1);
    s.properties = props;
    if (s.additionalProperties === undefined) s.additionalProperties = false; // closed
  }
  if (s.additionalProperties && typeof s.additionalProperties === 'object') {
    s.additionalProperties = strictSchema(spec, s.additionalProperties, `${where}.*`, depth + 1);
  }
  if (s.items) s.items = strictSchema(spec, s.items, `${where}[]`, depth + 1);

  if (s.nullable) {
    if (!s.type) throw new Error(`${where}: nullable needs a type`);
    s.type = [s.type, 'null'];
    if (s.enum && !s.enum.includes(null)) s.enum = [...s.enum, null];
  }
  delete s.nullable;
  if (s.format && OPENAPI_FORMATS.includes(s.format)) delete s.format;
  return s;
}

function makeAjv() {
  // Ajv 6 knows date-time, date, uri, email and the other JSON Schema formats;
  // an unknown format throws when the schema compiles.
  return new Ajv({ allErrors: true, unknownFormats: true, jsonPointers: true });
}

// ---------- the plan: which GET routes to call, and how ----------

// Each entry: { calls: [{ path?, query?, expect?, timeoutMs? }] } or { skip: 'why' }.
// `path` and `query` may be async functions of get(path) that find a real id
// by calling another route first; real ids are never written into this file.
// `expect` asks for a specific status, to exercise a documented error.
const PLAN = {
  // ---- Health ----
  'GET /api/health': { calls: [{}, { query: { full: 'true' } }] },
  'GET /api/debug/services': { calls: [{}] },

  // ---- Jukebox ----
  'GET /api/jukebox/yt-dlp-version': { calls: [{}] },
  'GET /api/jukebox/search': { calls: [{ query: { q: 'piano' }, timeoutMs: 20000 }, { expect: 400 }] },
  'GET /api/jukebox/status': { calls: [{}] },
  'GET /api/jukebox/library': { calls: [{}] },
  'GET /api/jukebox/queue': { calls: [{}] },
  'GET /api/jukebox/artwork': {
    calls: [
      { query: async get => ({ filepath: (await firstTrack(get))?.filepath }) },
      { expect: 400 },
      { query: { filepath: '/etc/hostname' }, expect: 403 },
    ],
  },
  'GET /api/jukebox/library/{filename}/file': {
    calls: [
      { path: async get => { const t = await firstTrack(get); return t && `/api/jukebox/library/${encodeURIComponent(t.filename)}/file`; } },
      { path: '/api/jukebox/library/not-an-mp3.txt/file', expect: 400 },
      { path: '/api/jukebox/library/zz-no-such-track.mp3/file', expect: 404 },
    ],
  },

  // ---- Scheduler ----
  'GET /api/scheduler/status': { calls: [{}] },
  'GET /api/scheduler/wake-up/status': { calls: [{}] },
  'GET /api/scheduler/schedules': { calls: [{}] },
  'GET /api/scheduler/config': { calls: [{}] },
  'GET /api/scheduler/interventions': { calls: [{}, { query: { days: '90' } }] },
  'GET /api/scheduler/solar-preview': {
    calls: [{}, { query: { date: '2026-06-21' } }, { query: { date: '2026-12-21', trigger_azimuth_deg: '210', raise_altitude_deg: '4' } }],
  },
  // Both ask the bedside Pi over HTTP (GET /api/health, GET /api/wakeup/options): read-only.
  'GET /api/scheduler/alarm-device/status': { calls: [{}] },
  'GET /api/scheduler/alarm-device/wakeup-options': { calls: [{}] },
  'GET /api/scheduler/guest-alarm/{room}/status': {
    calls: [
      { path: '/api/scheduler/guest-alarm/guestroom1/status' },
      { path: '/api/scheduler/guest-alarm/guestroom2/status' },
      { path: '/api/scheduler/guest-alarm/no-such-room/status', expect: 400 },
    ],
  },
  // ---- Bluetooth ---- (status and debug only read: the script's `status`/`debug` steps query bluez and PulseAudio)
  'GET /api/bluetooth/status': { calls: [{}, { query: { silent: 'true' } }] },
  'GET /api/bluetooth/diagnostics': { calls: [{ timeoutMs: 40000 }] },
  'GET /api/bluetooth/rssi': { calls: [{ query: { background: 'true' } }] },
  'GET /api/bluetooth/keep-connected': { calls: [{}] },
  'GET /api/bluetooth/link-health': { calls: [{}] },

  // ---- Server-level routes ----
  'GET /ping': { calls: [{}] },
  'GET /metrics': { calls: [{}] },
  'GET /api/dashboard': { calls: [{}] },

  // ---- Configuration ---- (reads configManager's in-memory copy; the whole-config call proves passwords are hidden)
  'GET /api/config': { calls: [{}] },
  'GET /api/config/{path}': {
    calls: [
      { path: '/api/config/homeStatus' },
      { path: '/api/config/homeStatus.awayPeriods' },
      { path: '/api/config/no.such.setting', expect: 404 },
    ],
  },

  // ---- Monitoring ----
  // status and shadecommander-health send through the metrics providers in use: status a
  // monitoring_health_check gauge, shadecommander-health its result (the background monitor sends
  // the same every 30 s), plus an event when ShadeCommander is degraded or down. Every provider was
  // off on 2026-12-10 (Datadog's StatsD went to localhost with no agent), so the sends went nowhere.
  // If one is switched back on and those sends are unwanted, swap each for a { skip: 'why' }.
  'GET /api/monitoring/status': { calls: [{}] },
  'GET /api/monitoring/shadecommander-health': { calls: [{ timeoutMs: 15000 }] },
  'GET /api/monitoring/shadecommander-stats': { calls: [{}] },
  'GET /api/monitoring/notifications/status': { calls: [{}] },
  'GET /api/monitoring/metrics-stats': { calls: [{}] },
  'GET /api/monitoring/config': { calls: [{}] },
  'GET /api/monitoring/dashboard': { calls: [{}] },

  // ---- State ---- (reads data/cache/app_state.json; it only writes the file if it is missing)
  'GET /api/state': { calls: [{}] },

  // ---- Weather ---- (never refresh=true: a cache older than weather.cacheTimeout costs one OpenWeatherMap
  // call, as the page's own polling does; sun-times is only called for today, which is cached)
  'GET /api/weather/current': { calls: [{}] },
  'GET /api/weather/forecast': { calls: [{}] },
  'GET /api/weather/sun-times': { calls: [{}, { query: { date: 'not-a-date' }, expect: 400 }] },
  'GET /api/weather/temperatures': { calls: [{}] },
  'GET /api/weather/usage': { calls: [{}] },
  'GET /api/weather/can-refresh': { calls: [{}] },
  'GET /api/weather/map-tile/{layer}/{z}/{x}/{y}': {
    calls: [
      { path: '/api/weather/map-tile/clouds_new/0/0/0' },
      { path: '/api/weather/map-tile/no_such_layer/0/0/0', expect: 400 },
      { path: '/api/weather/map-tile/clouds_new/19/0/0', expect: 400 },
    ],
  },

  // ---- Pianobar ---- (these only read files, pgrep and the in-memory sync state; status rewrites a
  // stale status file as stopped, the same correction the WebSocket service makes on connect)
  'GET /api/pianobar/status': { calls: [{}, { query: { silent: 'true' } }] },
  'GET /api/pianobar/history': { calls: [{}] },
  'GET /api/pianobar/state': { calls: [{}] },
  'GET /api/pianobar/stations': { calls: [{}, { query: { silent: 'true' } }] },
  'GET /api/pianobar/default-station': { calls: [{}] },
  'GET /api/pianobar/health': { calls: [{}] },
  'GET /api/pianobar/debug-events': { calls: [{}] },
  'GET /api/pianobar/current-track': { calls: [{}] },
  'GET /api/pianobar/debug-logs': { calls: [{}] },
  'GET /api/pianobar/sync-state': { calls: [{}] },
  'GET /api/pianobar/modes': {
    skip: 'writes =m and i to the control pipe while Pianobar runs (opens its mode menu); shape read from PianobarService getStationModes and _parseModesFromLog, 2026-12-10',
  },

  // ---- System ----
  'GET /api/system/timezone': { calls: [{}] },

  // ---- Plugs ---- (reads each plug's state; switches nothing)
  'GET /api/plugs': { calls: [{}] },

  // ---- Cameras ---- (camera ids come from /api/cameras at run time; media downloads stop at the headers)
  'GET /api/cameras': { calls: [{}] },
  'GET /api/cameras/health': { calls: [{}] },
  'GET /api/cameras/events': { calls: [{}, { query: { severity: 'alert' } }, { query: async get => ({ before: String((await firstEvent(get))?.start_time) }) }] },
  'GET /api/cameras/battery/{cam}': {
    calls: [
      { path: async get => { const c = (await cameras(get)).find(x => x.mode === 'wake'); return c && `/api/cameras/battery/${encodeURIComponent(c.id)}`; }, timeoutMs: 20000 },
      { path: async get => { const c = (await cameras(get)).find(x => x.mode !== 'wake'); return c && `/api/cameras/battery/${encodeURIComponent(c.id)}`; }, expect: 404 },
    ],
  },
  'GET /api/cameras/events/{cam}/{id}/thumb.webp': {
    calls: [
      { path: async get => { const e = await firstEvent(get); return e && `/api/cameras/events/${encodeURIComponent(e.camera)}/${e.id}/thumb.webp`; } },
      { path: async get => { const e = await firstEvent(get); return e && `/api/cameras/events/${encodeURIComponent(e.camera)}/not-an-id/thumb.webp`; }, expect: 404 },
    ],
  },
  'GET /api/cameras/events/{id}/clip.mp4': {
    calls: [
      { path: async get => { const e = await firstEvent(get); return e && `/api/cameras/events/${e.id}/clip.mp4`; }, timeoutMs: 60000 },
      { path: '/api/cameras/events/not-an-id/clip.mp4', expect: 404 },
    ],
  },
  'GET /api/cameras/vod/{cam}/start/{start}/end/{end}/{file}': {
    calls: [
      { path: async get => (await vodFiles(get)).master },
      { path: async get => (await vodFiles(get)).index },
      { path: async get => (await vodFiles(get)).init },
      { path: async get => (await vodFiles(get)).segment },
      { path: async get => (await vodFiles(get)).base + 'not-hls.txt', expect: 404 },
    ],
  },
};

const memo = new Map();
const once = (key, fn) => { if (!memo.has(key)) memo.set(key, fn()); return memo.get(key); };
const cameras = get => once('cameras', async () => (await get('/api/cameras')).data.cameras);
const firstEvent = get => once('event', async () => (await get('/api/cameras/events')).data.find(e => e.end_time));

// The HLS files for the newest finished event: master playlist -> variant
// playlist -> its init file and first segment, as hls.js would fetch them.
const vodFiles = get => once('vod', async () => {
  const e = await firstEvent(get);
  if (!e) return {};
  const base = `/api/cameras/vod/${encodeURIComponent(e.camera)}/start/${Math.floor(e.start_time)}/end/${Math.ceil(e.end_time)}/`;
  const text = async p => (await fetch(BASE + p)).text();
  const variant = (await text(base + 'master.m3u8')).split('\n').map(l => l.trim()).find(l => /^index-/.test(l));
  const lines = variant ? (await text(base + variant)).split('\n').map(l => l.trim()) : [];
  const init = (lines.find(l => /URI="init-/.test(l)) || '').match(/URI="([^"]+)"/);
  const segment = lines.find(l => /^seg-/.test(l));
  return { base, master: base + 'master.m3u8', index: variant && base + variant, init: init && base + init[1], segment: segment && base + segment };
});

async function firstTrack(get) {
  const lib = await get('/api/jukebox/library');
  return lib.tracks && lib.tracks[0];
}

// ---------- running ----------

async function fetchWithTimeout(url, ms) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await fetch(url, { signal: controller.signal, redirect: 'manual' });
  } finally {
    clearTimeout(timer);
  }
}

function findOp(spec, method, concretePath) {
  for (const [p, item] of Object.entries(spec.paths)) {
    const re = new RegExp(`^${normalizePath(p).replace(/[.*+?^$()|[\]\\]/g, '\\$&').replace(/\\?\{\w+\\?\}/g, '[^/]+')}$`);
    if (re.test(concretePath) && item[method.toLowerCase()]) return { template: p, op: item[method.toLowerCase()] };
  }
  return null;
}

// Parts of a schema this response didn't exercise: documented objects that
// came back null or absent, and lists or maps that came back empty. A pass
// says nothing about their shape, so the run reports them.
function unexercised(schema, data, at = '', out = new Set()) {
  if (!schema || typeof schema !== 'object') return out;
  const isObjectSchema = schema.properties || (schema.additionalProperties && typeof schema.additionalProperties === 'object');
  if (data === null || data === undefined) {
    if (isObjectSchema || schema.items) out.add(`${at || '(body)'} (${data === null ? 'null' : 'absent'})`);
    return out;
  }
  if (schema.items && Array.isArray(data)) {
    if (!data.length) out.add(`${at}[] (empty)`);
    data.forEach(d => unexercised(schema.items, d, `${at}[]`, out));
  }
  if (schema.properties && typeof data === 'object') {
    for (const [k, sub] of Object.entries(schema.properties)) unexercised(sub, data[k], `${at}/${k}`, out);
  }
  if (schema.additionalProperties && typeof schema.additionalProperties === 'object' && typeof data === 'object') {
    const keys = Object.keys(data).filter(k => !(schema.properties && k in schema.properties));
    if (!keys.length) out.add(`${at}/* (empty)`);
    keys.forEach(k => unexercised(schema.additionalProperties, data[k], `${at}/*`, out));
  }
  return out;
}

// Checks one response against the documented operation. Returns a list of problems.
function checkResponse(spec, ajv, op, status, contentType, body, seen = null) {
  const problems = [];
  const doc = op.responses[String(status)];
  if (!doc) return [`status ${status} is not documented (documented: ${Object.keys(op.responses).join(', ')})`];
  const type = (contentType || '').split(';')[0].trim().toLowerCase();
  const content = doc.content || {};
  const docTypes = Object.keys(content);
  if (!docTypes.length) return body === null || body === '' ? [] : [`status ${status} documents no body, but one came back (${type || 'no content type'})`];
  const match = docTypes.find(t => t === type || (t.endsWith('/*') && type.startsWith(t.slice(0, -1))));
  if (!match) return [`content type ${type || '(none)'} is not documented for ${status} (documented: ${docTypes.join(', ')})`];
  if (match === 'application/json') {
    const schema = content[match].schema;
    if (!schema) return [`status ${status} returns JSON but documents no schema`];
    const strict = strictSchema(spec, schema);
    const validate = ajv.compile(strict);
    if (seen) unexercised(strict, body).forEach(x => seen.add(x));
    if (!validate(body)) {
      for (const e of validate.errors) {
        const field = e.keyword === 'additionalProperties' ? ` (undocumented field "${e.params.additionalProperty}")` : '';
        problems.push(`${e.dataPath || '(body)'} ${e.message}${field}`);
      }
    }
  }
  return problems;
}

let BASE = 'http://localhost:3001';

async function run({ base = 'http://localhost:3001', only = null } = {}) {
  BASE = base;
  const spec = JSON.parse(fs.readFileSync(SPEC, 'utf8'));
  const ajv = makeAjv();
  const gets = Object.entries(spec.paths).filter(([, item]) => item.get).map(([p]) => p);
  const results = { ok: 0, failed: 0, skipped: 0, unplanned: 0, notExercised: 0 };
  const getJson = async p => (await fetchWithTimeout(base + p, 30000)).json();

  for (const p of gets) {
    if (only && !p.startsWith(only)) continue;
    const key = `GET ${p}`;
    const plan = PLAN[key];
    if (!plan) { console.log(`  ✗ ${key}: no PLAN entry in check-live.js`); results.unplanned++; continue; }
    if (plan.skip) { console.log(`  – ${key}: not called: ${plan.skip}`); results.skipped++; continue; }
    for (const call of plan.calls) {
      let concrete = typeof call.path === 'function' ? await call.path(getJson) : (call.path || p);
      if (!concrete) { console.log(`  ✗ ${key}: found no real id to call it with`); results.failed++; continue; }
      const query = typeof call.query === 'function' ? await call.query(getJson) : call.query;
      if (query && Object.values(query).some(v => v === undefined)) { console.log(`  ✗ ${key}: found no real value to call it with`); results.failed++; continue; }
      const qs = query ? '?' + new URLSearchParams(query).toString() : '';
      const label = `${key}${query ? ` ?${Object.keys(query).join('&')}` : ''}${call.expect ? ` (expecting ${call.expect})` : ''}`;
      let problems;
      try {
        const res = await fetchWithTimeout(base + concrete + qs, call.timeoutMs || 30000);
        const contentType = res.headers.get('content-type');
        let body = null;
        if (/json/.test(contentType || '')) body = await res.json();
        else if (/^text\//.test(contentType || '')) body = await res.text();
        else if (res.body) await res.body.cancel(); // media: headers are enough
        const found = findOp(spec, 'GET', concrete);
        const notSeen = new Set();
        problems = found && found.template === p ? checkResponse(spec, ajv, found.op, res.status, contentType, body, notSeen)
          : [`the concrete path matched ${found ? found.template : 'no route'} in the spec`];
        if (call.expect && res.status !== call.expect) problems.push(`expected status ${call.expect}, got ${res.status}`);
        if (!problems.length) {
          console.log(`  ✓ ${label}: ${res.status} ${contentType ? contentType.split(';')[0] : ''}`);
          if (notSeen.size) console.log(`      not exercised: ${[...notSeen].join(', ')}`);
          results.notExercised += notSeen.size;
        }
      } catch (e) {
        problems = [`request failed: ${e.name === 'AbortError' ? 'timed out' : e.message}`];
      }
      if (problems.length) {
        console.log(`  ✗ ${label}`);
        for (const pr of problems.slice(0, 15)) console.log(`      ${pr}`);
        if (problems.length > 15) console.log(`      … and ${problems.length - 15} more`);
        results.failed++;
      } else results.ok++;
    }
  }
  for (const key of Object.keys(PLAN)) {
    if (!gets.includes(key.replace(/^GET /, ''))) { console.log(`  ✗ PLAN has ${key}, which the spec doesn't document`); results.failed++; }
  }
  console.log(`\nLive: ${results.ok} responses match, ${results.failed} don't, ${results.skipped} routes not called, ${results.unplanned} without a plan.`);
  if (results.notExercised) console.log(`${results.notExercised} documented part(s) came back null, absent or empty, so their shape wasn't checked: run again in another state (music playing, queue filled) to cover them.`);
  return results.failed === 0 && results.unplanned === 0;
}

module.exports = { strictSchema, makeAjv, checkResponse, unexercised, findOp, PLAN, run };

if (require.main === module) {
  const arg = name => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };
  run({ base: arg('--base'), only: arg('--only') }).then(ok => process.exit(ok ? 0 : 1));
}
