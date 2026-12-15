/**
 * SolarShadeTimes - sun-position-driven timing for the solar shade scenes.
 *
 * Computes, for a given day, when to LOWER the solar shades (afternoon sun
 * swinging onto the WSW-facing glass) and when to RAISE them (a viewing lead
 * before the sun drops behind the jagged western mountain ridge).
 *
 *   LOWER: first afternoon moment of EITHER the sun's AZIMUTH reaching
 *          `trigger_azimuth_deg` (bearing) OR its side-view slope on the window
 *          dropping to `depth_slope_deg` (depth: the low winter sun reaching deep
 *          into the room). At 39° depth wins Nov 9 to Feb 1; the bearing the rest of the year.
 *   RAISE: the earlier of golden hour (sun down to `raise_altitude_deg`, NW sunsets
 *          only) and `raise_lead_minutes` before the sun is fully behind the ridge.
 *
 * The ridge is described by a "horizon profile" — a list of {azimuth, altitude}
 * points. Only points measured as an actual disappearance (`calibratedFrom` !==
 * 'still_up') define the interpolated ridge; 'still_up' points are upper bounds
 * kept for the graph but never used to raise the ridge estimate. A point's
 * position is worked out from its `observedAt` time (ridgePoint), so the ridge
 * always sits in the same frame as the sun math; the stored azimuth/altitude
 * are only a fallback for points without a time.
 *
 * Solar geometry is a self-contained port of the NOAA spreadsheet (Meeus)
 * solar-position algorithm (no external dependency), good to ~0.01°. Until
 * 2026-12-15 the engine used NOAA's short fractional-year series, whose
 * declination ran up to ~0.4° off near the equinoxes. Working in absolute UTC
 * time makes it DST-agnostic; scan windows use local wall-clock time so the
 * Dates returned line up with the scheduler's system-local cron.
 *
 * Design: constructed with a CONFIG GETTER (not a snapshot) so it always sees
 * the latest hot-reloaded schedulerConfig. getTodaysTimes() never throws — on
 * any internal error it returns nulls so the caller falls back to fixed timing.
 */

const logger = require('../utils/logger').getModuleLogger('solar-shade-times');

const D2R = Math.PI / 180;
const R2D = 180 / Math.PI;

// Hamilton Creek Metro District (primary weather/sun coordinates)
const DEFAULT_LAT = 39.66336894676102;
const DEFAULT_LON = -106.06774195949477;

class SolarShadeTimes {
  /**
   * @param {() => object} configGetter - returns the live schedulerConfig object
   * @param {{latitude?: number, longitude?: number}} [opts]
   */
  constructor(configGetter, opts = {}) {
    this.getConfig = typeof configGetter === 'function' ? configGetter : () => configGetter;
    this.latitude = Number.isFinite(opts.latitude) ? opts.latitude : DEFAULT_LAT;
    this.longitude = Number.isFinite(opts.longitude) ? opts.longitude : DEFAULT_LON;
  }

  /** The `solar_shades` config block (or {} if absent). */
  _cfg() {
    const c = this.getConfig();
    return (c && c.solar_shades) || {};
  }

  isEnabled() {
    return !!this._cfg().enabled;
  }

  _triggerAzimuth() {
    const v = this._cfg().lower && this._cfg().lower.trigger_azimuth_deg;
    return Number.isFinite(v) ? v : 202;
  }

  // Compass bearing the solar-shade windows face (WSW).
  _windowAzimuth() {
    const v = this._cfg().lower && this._cfg().lower.window_azimuth_deg;
    return Number.isFinite(v) ? v : 240;
  }

  // Lower once the sun's side-view slope on the window is at or below this. 39 was
  // picked from a live observation on 2026-12-14 (time to come down at ~12:32-12:34).
  _depthSlope() {
    const v = this._cfg().lower && this._cfg().lower.depth_slope_deg;
    return Number.isFinite(v) ? v : 39;
  }

  /**
   * Side-view slope (degrees): the sun's angle above horizontal as seen along the
   * window face (the "profile angle"). The lower it is, the deeper the light
   * reaches into the room. 90 when the sun is behind the wall.
   */
  sideSlope(altitude, azimuth) {
    const c = Math.cos((azimuth - this._windowAzimuth()) * D2R);
    if (c <= 0) return 90;
    return Math.atan(Math.tan(altitude * D2R) / c) * R2D;
  }

  // The standard "raise" altitude — the conventional start of golden hour (~6°).
  // Shades normally raise when the sun descends to this height over the horizon.
  _raiseAltitude() {
    const r = this._cfg().raise || {};
    return Number.isFinite(r.raise_altitude_deg) ? r.raise_altitude_deg : 6;
  }

  // Golden hour only applies to sunsets at or past this bearing (northwest, summer).
  // The windows face ~240°, so a winter sunset in the low saddle (~236–243°) hits the
  // glass square-on and is harsh even at 5–6°; a summer sunset (~285–298°) is 45–58°
  // off the window face. South of this bearing, the raise waits for the ridge tuck.
  _goldenMinAzimuth() {
    const r = this._cfg().raise || {};
    return Number.isFinite(r.golden_hour_min_azimuth_deg) ? r.golden_hour_min_azimuth_deg : 260;
  }

  _defaultRidge() {
    const r = this._cfg().raise || {};
    return Number.isFinite(r.default_ridge_altitude_deg) ? r.default_ridge_altitude_deg : 3.0;
  }

  // Degrees above the ridge at which we raise when the ridge is TALLER than the
  // standard height — i.e. "raise the moment the sun tucks behind the ridge",
  // ~1–2 min before it's fully gone. Also guarantees the raise beats the ridge.
  // How many minutes BEFORE the sun is fully behind the ridge to raise, when the
  // ridge is taller than the golden-hour height (the "tuck-behind" lead). Expressed
  // in time (not degrees) so it stays ~constant across seasons.
  _raiseLeadMinutes() {
    const r = this._cfg().raise || {};
    return Number.isFinite(r.raise_lead_minutes) ? r.raise_lead_minutes : 2;
  }

  /**
   * A profile point with its azimuth/altitude worked out from `observedAt` (the sun's
   * centre at that moment). The time is the real observation; the stored angles came
   * from whichever sun math was current when it was saved, so before 2026-12-15 they
   * sit up to ~0.4° off. `groupAzimuth` keeps the STORED azimuth: _ridgeReps groups on
   * it, so the fix moves points without changing which readings share a spot.
   * (Readings saved after the fix store new-formula angles, so a group can mix the two
   * frames, a few tenths of a degree apart; rewriting the stored angles would end that.)
   * Points without a valid time keep their stored angles. Memoized per instance.
   */
  ridgePoint(p) {
    const t = p && p.observedAt ? new Date(p.observedAt) : null;
    if (!t || isNaN(t.getTime())) return { ...p, groupAzimuth: p.azimuth };
    if (!this._ridgeMemo) this._ridgeMemo = new Map();
    let pos = this._ridgeMemo.get(p.observedAt);
    if (!pos) {
      const { azimuth, altitude } = this.sunPosition(t);
      pos = { azimuth, altitude };
      this._ridgeMemo.set(p.observedAt, pos);
    }
    return { ...p, ...pos, groupAzimuth: Number.isFinite(p.azimuth) ? p.azimuth : pos.azimuth };
  }

  /** "Hard" ridge points (excludes still_up upper bounds), in groupAzimuth order. */
  _ridgePoints() {
    const r = this._cfg().raise || {};
    const profile = Array.isArray(r.horizon_profile) ? r.horizon_profile : [];
    return profile
      .filter((p) => p && p.calibratedFrom !== 'still_up')
      .map((p) => this.ridgePoint(p))
      .filter((p) => Number.isFinite(p.azimuth) && Number.isFinite(p.altitude))
      .sort((a, b) => a.groupAzimuth - b.groupAzimuth);
  }

  /**
   * Sun altitude & azimuth (degrees) for a given instant.
   * NOAA algorithm; azimuth is a compass bearing measured clockwise from north.
   */
  sunPosition(date) {
    const lat = this.latitude;
    const lon = this.longitude;
    const latR = lat * D2R;

    const { decl, eqtime } = SolarShadeTimes._solarCoords(date.getTime());
    const minutesUTC = ((date.getTime() / 60000) % 1440 + 1440) % 1440;

    const tst = minutesUTC + eqtime + 4 * lon;   // true solar time, minutes
    const ha = (tst / 4 - 180) * D2R;            // hour angle, radians

    const cosZen = Math.sin(latR) * Math.sin(decl) + Math.cos(latR) * Math.cos(decl) * Math.cos(ha);
    const altitude = 90 - R2D * Math.acos(Math.max(-1, Math.min(1, cosZen)));

    const azFromSouth = Math.atan2(
      Math.sin(ha),
      Math.cos(ha) * Math.sin(latR) - Math.tan(decl) * Math.cos(latR)
    );
    const azimuth = ((R2D * azFromSouth) + 180 + 360) % 360;

    return { altitude, azimuth };
  }

  /**
   * Sun declination (radians) and equation of time (minutes) at an instant, from the
   * NOAA spreadsheet (Meeus) formulas. Checked against the USNO almanac formula to 0.003°.
   */
  static _solarCoords(ms) {
    const T = (ms / 86400000 + 2440587.5 - 2451545) / 36525;   // Julian centuries since J2000
    const L0 = ((280.46646 + T * (36000.76983 + T * 0.0003032)) % 360 + 360) % 360;
    const M = (357.52911 + T * (35999.05029 - 0.0001537 * T)) * D2R;
    const e = 0.016708634 - T * (0.000042037 + 0.0000001267 * T);
    const C = Math.sin(M) * (1.914602 - T * (0.004817 + 0.000014 * T))
      + Math.sin(2 * M) * (0.019993 - 0.000101 * T) + Math.sin(3 * M) * 0.000289;
    const omega = (125.04 - 1934.136 * T) * D2R;
    const lambda = (L0 + C - 0.00569 - 0.00478 * Math.sin(omega)) * D2R;
    const eps = (23 + (26 + (21.448 - T * (46.815 + T * (0.00059 - T * 0.001813))) / 60) / 60
      + 0.00256 * Math.cos(omega)) * D2R;
    const decl = Math.asin(Math.sin(eps) * Math.sin(lambda));
    const y = Math.tan(eps / 2) ** 2;
    const L = L0 * D2R;
    const eqtime = 4 * R2D * (y * Math.sin(2 * L) - 2 * e * Math.sin(M)
      + 4 * e * y * Math.sin(M) * Math.cos(2 * L)
      - 0.5 * y * y * Math.sin(4 * L) - 1.25 * e * e * Math.sin(2 * M));
    return { decl, eqtime };
  }

  /** Declination (radians) at an instant: the same formula sunPosition uses. */
  _declinationAt(date) {
    return SolarShadeTimes._solarCoords(date.getTime()).decl;
  }

  /**
   * The other day of the year the sun crosses the same ridge spot as at `when`.
   * The sun's evening path is set by its declination, which takes each value twice
   * a year (once heading toward the winter solstice, once heading away), so a ridge
   * point seen on one date is crossed again on its "mirror" date (Nov 17 <-> Jan 26).
   * Returns null near a solstice, where the two dates collapse into the turnaround.
   */
  mirrorDate(when) {
    const target = this._declinationAt(when);
    let prev = null;
    for (let d = 1; d <= 366; d++) {
      const diff = this._declinationAt(new Date(when.getTime() + d * 86400000)) - target;
      if (prev !== null && (prev < 0) !== (diff < 0)) {
        const days = d - 1 + prev / (prev - diff);
        // Within a few days of the reading (either way round the year) = the turnaround itself.
        return days < 4 || days > 361 ? null : new Date(when.getTime() + days * 86400000);
      }
      prev = diff;
    }
    return null;
  }

  /**
   * Ridge points collapsed for the CALCULATION: only readings essentially on the
   * SAME spot (within MERGE_BAND° — narrower than the sun's ~0.5° width) collapse to
   * one: a watched reading beats a guess, otherwise the MOST RECENT wins. (The sun
   * re-crosses each bearing after the solstice, so a later-dated guess must not
   * override a real reading from the other side of the year.) Distinct days are
   * ~0.5°/day apart near the equinox, so they stay separate ridge points.
   * Mirrored in the frontend RidgeCalibrator.
   */
  _ridgeReps() {
    const MERGE_BAND = 0.3;
    const reps = [];
    for (const p of this._ridgePoints()) {
      const near = reps.find((r) => Math.abs(r.groupAzimuth - p.groupAzimuth) <= MERGE_BAND);
      const guess = !!p.guess;
      const rep = { azimuth: p.azimuth, altitude: p.altitude, groupAzimuth: p.groupAzimuth, observedAt: p.observedAt, guess };
      if (!near) {
        reps.push(rep);
      } else if (guess !== near.guess ? !guess : new Date(p.observedAt || 0) >= new Date(near.observedAt || 0)) {
        Object.assign(near, rep);
      }
    }
    return reps.sort((a, b) => a.azimuth - b.azimuth);
  }

  /**
   * Interpolated ridge altitude (degrees) at a given azimuth.
   * 0 points -> default; 1 point -> flat; >=2 -> linear interpolation between the
   * most-recent representative points, clamped at the endpoints.
   */
  ridgeAltitudeAt(azimuth) {
    const pts = this._ridgeReps();
    if (pts.length === 0) return this._defaultRidge();
    if (pts.length === 1) return pts[0].altitude;
    if (azimuth <= pts[0].azimuth) return pts[0].altitude;
    if (azimuth >= pts[pts.length - 1].azimuth) return pts[pts.length - 1].altitude;
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i];
      const b = pts[i + 1];
      if (azimuth >= a.azimuth && azimuth <= b.azimuth) {
        const t = (azimuth - a.azimuth) / (b.azimuth - a.azimuth);
        return a.altitude + t * (b.altitude - a.altitude);
      }
    }
    return this._defaultRidge();
  }

  /** Local-midnight Date for the calendar day of `date`. */
  _localMidnight(date) {
    return new Date(date.getFullYear(), date.getMonth(), date.getDate(), 0, 0, 0, 0);
  }

  /** Build a local wall-clock Date on `date`'s day at the given minutes-since-midnight. */
  _localTimeAt(date, minuteOfDay) {
    const d = this._localMidnight(date);
    d.setMinutes(minuteOfDay);
    return d;
  }

  /**
   * LOWER time: first afternoon minute (>= 12:00 local), with the sun descending
   * (rejects the morning wrap), where EITHER the azimuth has reached the trigger
   * OR the side-view slope has dropped to depth_slope_deg — whichever comes first.
   * Returns a local Date, or null if no crossing in the window.
   */
  _findLowerTime(date) {
    const trigger = this._triggerAzimuth();
    const maxSlope = this._depthSlope();
    let prevAlt = null;
    for (let m = 12 * 60; m <= 20 * 60; m++) {
      const when = this._localTimeAt(date, m);
      const { altitude, azimuth } = this.sunPosition(when);
      const descending = prevAlt !== null && altitude < prevAlt;
      if (descending && azimuth < 330 && altitude > 0 &&
          (azimuth >= trigger || this.sideSlope(altitude, azimuth) <= maxSlope)) {
        return when;
      }
      prevAlt = altitude;
    }
    return null;
  }

  /**
   * RAISE time — the EARLIER of two moments on the descending western side:
   *   • golden hour: when the sun descends to raise_altitude_deg (~6°), and
   *   • the tuck: `raise_lead_minutes` before the sun is fully behind the ridge.
   * On a low ridge, golden hour comes first (long open-sky view). On a ridge
   * taller than 6°, the sun is already behind it by 6°, so the tuck wins — and
   * because it's a TIME lead, it's a genuine ~1–2 min before the sun vanishes,
   * every season. Golden hour only counts when the sun reaches 6° at or past
   * golden_hour_min_azimuth_deg (NW summer sunsets); otherwise the tuck decides.
   * Returns a local Date, or null if no crossing.
   */
  _findRaiseTime(date) {
    const { goldenTime, goldenAz, goneTime } = this._scanEvening(date);
    const candidates = [];
    if (goldenTime && goldenAz >= this._goldenMinAzimuth()) candidates.push(goldenTime.getTime());
    if (goneTime) candidates.push(goneTime.getTime() - this._raiseLeadMinutes() * 60000);
    if (!candidates.length) return null;
    return new Date(Math.min(...candidates));
  }

  /** When the sun goes fully behind the ridge on `date` (local Date), or null. */
  goneTime(date) {
    return this._scanEvening(date).goneTime;
  }

  /** Evening scan: when (and where) the sun reaches golden-hour height, and the ridge. */
  _scanEvening(date) {
    const raiseAlt = this._raiseAltitude();
    // 20-second resolution: the ridge-crossing time must be accurate, since we
    // subtract a couple minutes from it (minute-rounding there would skew the lead).
    const base = this._localMidnight(date);
    let goldenTime = null;   // sun reaches golden-hour height
    let goldenAz = null;     // ...and the bearing where it does
    let goneTime = null;     // sun reaches the ridge (fully behind)
    let prevAlt = null;
    for (let sec = 12 * 3600; sec <= 21.5 * 3600; sec += 20) {
      const when = new Date(base.getTime() + sec * 1000);
      const { altitude, azimuth } = this.sunPosition(when);
      const descending = prevAlt !== null && altitude < prevAlt;
      if (descending && azimuth > 180) {
        if (goldenTime === null && altitude <= raiseAlt) { goldenTime = when; goldenAz = azimuth; }
        if (goneTime === null && altitude <= this.ridgeAltitudeAt(azimuth)) goneTime = when;
      }
      prevAlt = altitude;
    }
    return { goldenTime, goldenAz, goneTime };
  }

  /**
   * Master entry used by SchedulerService. Never throws.
   * lowerBy says which trigger set the lower: 'bearing' or 'depth' (null with no lower).
   * @returns {{ lowerTime: Date|null, lowerBy: string|null, raiseTime: Date|null }}
   */
  getTodaysTimes(date = new Date()) {
    try {
      const lowerTime = this._findLowerTime(date);
      let lowerBy = null;
      if (lowerTime) {
        lowerBy = this.sunPosition(lowerTime).azimuth >= this._triggerAzimuth() ? 'bearing' : 'depth';
      }
      return { lowerTime, lowerBy, raiseTime: this._findRaiseTime(date) };
    } catch (err) {
      logger.warn(`getTodaysTimes failed: ${err.message}`);
      return { lowerTime: null, lowerBy: null, raiseTime: null };
    }
  }

  /**
   * Sun track for the graph / preview: sampled altitude & azimuth across the
   * afternoon-evening. `minute` is minutes-since-local-midnight.
   * @returns {Array<{minute:number, altitude:number, azimuth:number}>}
   */
  sunTrack(date = new Date(), { stepMin = 2, fromHour = 11, toHour = 21 } = {}) {
    const out = [];
    try {
      for (let m = fromHour * 60; m <= toHour * 60; m += stepMin) {
        const { altitude, azimuth } = this.sunPosition(this._localTimeAt(date, m));
        out.push({ minute: m, altitude, azimuth });
      }
    } catch (err) {
      logger.warn(`sunTrack failed: ${err.message}`);
    }
    return out;
  }
}

module.exports = SolarShadeTimes;
