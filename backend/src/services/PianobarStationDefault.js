/**
 * PianobarStationDefault - the station Pianobar plays first when it starts
 * (`autostart_station` in its config). Scheduled music starts Pianobar without
 * picking a station, so this is also what Good Morning plays.
 *
 * Pianobar only takes a station ID there, and the only place it shows IDs is
 * its output when a station starts: |>  Station "Name" (123...). Monty starts
 * Pianobar with that output going to /tmp/pianobar_stdout.log, so every
 * name -> ID pair seen there is remembered in data/cache/pianobar_station_ids.json
 * (the log is gone after a reboot; the cache isn't).
 *
 * Setting a default toggles the config's autostart lines in place: the active
 * one is commented out, and the new station's line is uncommented (or added
 * with a "#Name Autostart" label), so each label stays above its own line.
 */

const fs = require('fs');
const path = require('path');
const logger = require('../utils/logger').getModuleLogger('pianobar-default');

const HOME = process.env.HOME || '/home/monty';
const CONFIG_FILE = path.join(HOME, '.config/pianobar/config');
const IDS_FILE = path.join(HOME, 'monty/data/cache/pianobar_station_ids.json');
const STDOUT_LOG = '/tmp/pianobar_stdout.log';
const LOG_TAIL_BYTES = 512 * 1024;

const STATION_LINE = /\|>\s+Station\s+"([^"\n]+)"\s+\((\d+)\)/g;
// [indent, "#" if commented, id]
const AUTOSTART_LINE = /^(\s*)(#\s*)?autostart_station\s*=\s*(\d+)\s*$/;

/** name -> ID pairs remembered so far. */
function readIds() {
  try {
    return JSON.parse(fs.readFileSync(IDS_FILE, 'utf8')).stations || {};
  } catch {
    return {};
  }
}

/** Write a file via a temp file + rename, keeping the original's permissions. */
function writeAtomic(file, text) {
  let mode = 0o644;
  try { mode = fs.statSync(file).mode & 0o777; } catch { /* new file */ }
  const tmp = `${file}.monty-tmp`;
  fs.writeFileSync(tmp, text, 'utf8');
  fs.chmodSync(tmp, mode);
  fs.renameSync(tmp, file);
}

/**
 * Add any name -> ID pairs in the tail of Pianobar's output to the cache.
 * @returns {Object} every pair known now
 */
function learnIds() {
  const ids = readIds();
  let text;
  try {
    const { size } = fs.statSync(STDOUT_LOG);
    const len = Math.min(size, LOG_TAIL_BYTES);
    const buf = Buffer.alloc(len);
    const fd = fs.openSync(STDOUT_LOG, 'r');
    try { fs.readSync(fd, buf, 0, len, size - len); } finally { fs.closeSync(fd); }
    text = buf.toString('utf8');
  } catch {
    return ids; // no log yet (Pianobar hasn't run since the last reboot)
  }

  let added = 0;
  for (const [, name, id] of text.matchAll(STATION_LINE)) {
    if (ids[name] !== id) {
      ids[name] = id;
      added++;
    }
  }
  if (added) {
    writeAtomic(IDS_FILE, JSON.stringify({ stations: ids, lastUpdated: new Date().toISOString() }, null, 2));
    logger.info(`Learned ${added} Pianobar station ID(s); ${Object.keys(ids).length} known`);
  }
  return ids;
}

/**
 * The station in the config's active autostart_station line.
 * @returns {{id: string|null, name: string|null}} name is null when Monty hasn't seen that ID play
 */
function readDefault(ids = readIds()) {
  let text;
  try {
    text = fs.readFileSync(CONFIG_FILE, 'utf8');
  } catch {
    return { id: null, name: null };
  }
  const active = text.split('\n').map((l) => l.match(AUTOSTART_LINE)).find((m) => m && !m[2]);
  const id = active ? active[3] : null;
  const name = id ? Object.keys(ids).find((n) => ids[n] === id) || null : null;
  return { id, name };
}

/**
 * Make `name` the station Pianobar starts on. Takes effect at Pianobar's next start.
 * @returns {{id: string, name: string}|null} null when Monty doesn't know the station's ID yet
 */
function setDefault(name) {
  const id = learnIds()[name];
  if (!id || !/^\d+$/.test(id)) return null;

  const lines = fs.readFileSync(CONFIG_FILE, 'utf8').split('\n');
  let placed = false;
  let lastAutostart = -1;
  const out = lines.map((line, i) => {
    const m = line.match(AUTOSTART_LINE);
    if (!m) return line;
    lastAutostart = i;
    if (m[3] === id && !placed) {
      placed = true;
      return `${m[1]}autostart_station = ${id}`;
    }
    return m[2] ? line : `${m[1]}#autostart_station = ${m[3]}`;
  });
  if (!placed) {
    const label = `#${name.replace(/[\r\n]+/g, ' ')} Autostart`;
    const block = ['', label, `autostart_station = ${id}`];
    out.splice(lastAutostart >= 0 ? lastAutostart + 1 : out.length, 0, ...block);
  }

  writeAtomic(CONFIG_FILE, out.join('\n'));
  logger.info(`Pianobar default station is now "${name}"`);
  return { id, name };
}

module.exports = { learnIds, readDefault, setDefault };
