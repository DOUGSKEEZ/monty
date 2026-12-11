/**
 * PlugService: Shelly smart plugs (Gen 2 and later, local RPC), e.g. the LED trees.
 *
 * The plugs are listed in the private `plugs` section of config/config.json
 * (see config/config.example.json), so their addresses stay out of this repo:
 *   { "list": [{ "id", "name", "host", "group"?, "onScene"?, "offTime"? }] }
 * `group` puts plugs on one home-page row (e.g. "LED Trees": Summer, Autumn).
 *
 * Monty talks to each plug over plain HTTP on the LAN (no cloud, no login):
 *   GET http://<host>/rpc/Switch.Set?id=0&on=true|false   → { was_on }
 *   GET http://<host>/rpc/Switch.GetStatus?id=0           → { output, apower, source, ... }
 *
 * Schedule:
 *   onScene  the plug turns on when that scene runs. SchedulerService calls
 *            runScene() after its Away check, so Away skips it.
 *   offTime  "HH:MM": the plug turns off then every day, Away or not. Away
 *            periods are whole dates, so trees lit the evening before a trip
 *            would otherwise stay on for the whole trip.
 * Plug config is read when the backend starts; a change needs a restart.
 */

const http = require('http');
const cron = require('node-cron');
const logger = require('../utils/logger').getModuleLogger('plug-service');

const TIMEOUT_MS = 2500;        // an unplugged tree must not hold up a request
const SCHEDULED_RETRY_MS = 30000; // one retry for unattended (scheduled) commands
const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;

class PlugService {
  /** @param {() => Array} getPlugs returns the configured plug list */
  constructor(getPlugs) {
    this.getPlugs = getPlugs;
    this.lastAction = new Map(); // plug id -> { action, by, at, ok, error }
    this.offJobs = null;
  }

  list() {
    const plugs = this.getPlugs();
    return Array.isArray(plugs) ? plugs.filter(p => p && p.id && p.host) : [];
  }

  find(id) {
    return this.list().find(p => p.id === id) || null;
  }

  /** One RPC call to a plug; resolves with its JSON answer. */
  rpc(host, call) {
    return new Promise((resolve, reject) => {
      const req = http.get(`http://${host}/rpc/${call}`, { timeout: TIMEOUT_MS }, (res) => {
        let body = '';
        res.on('data', chunk => { body += chunk; });
        res.on('end', () => {
          if (res.statusCode !== 200) return reject(new Error(`plug answered HTTP ${res.statusCode}`));
          try { resolve(JSON.parse(body)); } catch { reject(new Error('plug sent unreadable JSON')); }
        });
      });
      req.on('timeout', () => req.destroy(new Error('plug did not answer (timed out)')));
      req.on('error', reject);
    });
  }

  /** A plug's state for the API. Never throws: an unreachable plug is reachable: false. */
  async status(plug) {
    let state = { reachable: false, on: null, watts: null };
    try {
      const s = await this.rpc(plug.host, 'Switch.GetStatus?id=0');
      state = { reachable: true, on: s.output === true, watts: typeof s.apower === 'number' ? s.apower : null };
    } catch (error) {
      logger.debug(`${plug.id}: status read failed: ${error.message}`);
    }
    return {
      id: plug.id,
      name: plug.name || plug.id,
      group: plug.group || null,
      ...state,
      lastAction: this.lastAction.get(plug.id) || null,
    };
  }

  statusAll() {
    return Promise.all(this.list().map(p => this.status(p)));
  }

  /**
   * Turn a plug on or off. `by` says why, for the log and lastAction
   * (e.g. "manual", "good night scene", "00:15 daily off"). Throws if the plug
   * can't be reached; the error is also kept in lastAction.
   */
  async set(plug, on, by) {
    const action = on ? 'on' : 'off';
    try {
      const r = await this.rpc(plug.host, `Switch.Set?id=0&on=${on}`);
      const note = r.was_on === on ? ` (was already ${action})` : '';
      logger.info(`💡 ${plug.name || plug.id} ${action}: ${by}${note}`);
      this.lastAction.set(plug.id, { action, by, at: new Date().toISOString(), ok: true, error: null });
    } catch (error) {
      logger.error(`💡 ${plug.name || plug.id} ${action} FAILED (${by}): ${error.message}`);
      this.lastAction.set(plug.id, { action, by, at: new Date().toISOString(), ok: false, error: error.message });
      throw error;
    }
  }

  /** Unattended command: retry once, never throw. */
  async setScheduled(plug, on, by) {
    try {
      await this.set(plug, on, by);
    } catch {
      setTimeout(() => this.set(plug, on, `${by}, retry`).catch(() => {}), SCHEDULED_RETRY_MS);
    }
  }

  /** Called by SchedulerService.executeScene after its Away check. Fire-and-forget. */
  runScene(sceneName) {
    const plugs = this.list().filter(p => p.onScene === sceneName);
    const by = `${sceneName.replace(/_/g, ' ')} scene`;
    return Promise.all(plugs.map(p => this.setScheduled(p, true, by))).catch(() => {});
  }

  /** Schedule each plug's daily offTime. Safe to call more than once. */
  startSchedule() {
    if (this.offJobs) return;
    this.offJobs = [];
    for (const plug of this.list()) {
      if (!plug.offTime) continue;
      const m = HHMM.exec(plug.offTime);
      if (!m) {
        logger.warn(`${plug.id}: offTime "${plug.offTime}" is not HH:MM; no daily off scheduled`);
        continue;
      }
      const job = cron.schedule(`${Number(m[2])} ${Number(m[1])} * * *`, () => {
        this.setScheduled(plug, false, `${plug.offTime} daily off`);
      });
      this.offJobs.push(job);
      logger.info(`${plug.name || plug.id}: daily off scheduled at ${plug.offTime}`);
    }
  }
}

const plugService = new PlugService(() => require('../utils/config').get('plugs', null)?.list);

module.exports = plugService;
module.exports.PlugService = PlugService;
