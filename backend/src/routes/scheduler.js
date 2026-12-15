const express = require('express');
const router = express.Router();
const fs = require('fs');
const path = require('path');
const logger = require('../utils/logger').getModuleLogger('scheduler-routes');

// Import services and utilities
const { container } = require('../utils/ServiceFactory');
const retryHelper = require('../utils/RetryHelper'); // Import singleton instance
const CircuitBreaker = require('../utils/CircuitBreaker');
const { getTimezoneManager } = require('../utils/TimezoneManager');
const SolarShadeTimes = require('../services/SolarShadeTimes');

// Ensure the solar_shades config block exists (for configs that predate the feature).
const ensureSolarConfig = (schedulerService) => {
  const cfg = schedulerService.schedulerConfig;
  if (!cfg.solar_shades) cfg.solar_shades = { enabled: false };
  if (!cfg.solar_shades.lower) cfg.solar_shades.lower = { trigger_azimuth_deg: 202 };
  const l = cfg.solar_shades.lower;
  if (!Number.isFinite(l.window_azimuth_deg)) l.window_azimuth_deg = 240;
  if (!Number.isFinite(l.depth_slope_deg)) l.depth_slope_deg = 39;
  if (!cfg.solar_shades.raise) cfg.solar_shades.raise = {};
  const r = cfg.solar_shades.raise;
  if (!Number.isFinite(r.raise_altitude_deg)) r.raise_altitude_deg = 6;
  if (!Number.isFinite(r.raise_lead_minutes)) r.raise_lead_minutes = 2;
  if (!Number.isFinite(r.golden_hour_min_azimuth_deg)) r.golden_hour_min_azimuth_deg = 260;
  if (!Number.isFinite(r.default_ridge_altitude_deg)) r.default_ridge_altitude_deg = 3.0;
  if (!Array.isArray(r.horizon_profile)) r.horizon_profile = [];
  return cfg.solar_shades;
};

// Format a Date as a local "1:52 PM" label.
const fmtLocalClock = (date) => {
  const h = date.getHours(), m = date.getMinutes();
  const h12 = h === 0 ? 12 : (h > 12 ? h - 12 : h);
  return `${h12}:${m.toString().padStart(2, '0')} ${h >= 12 ? 'PM' : 'AM'}`;
};

// --- Ridge observation CSV mirror (a durable, spreadsheet-friendly backup) ---
// This log is APPEND/UPSERT-ONLY: recording an observation overwrites the row for
// that calendar day; deleting a point in the app never removes it from here.
// Guesses are dated observations too (just flagged source=guess), so they're mirrored.
const RIDGE_CSV_PATH = path.join(__dirname, '../../../data/ridge_observations.csv');
const RIDGE_CSV_HEADER = 'observed_local,observed_iso,azimuth_deg,altitude_deg,source';

const readRidgeCsv = () => {
  if (!fs.existsSync(RIDGE_CSV_PATH)) return [];
  return fs.readFileSync(RIDGE_CSV_PATH, 'utf8').trim().split('\n').slice(1).filter(Boolean).map((line) => {
    const [observed_local, observed_iso, az, alt, source] = line.split(',');
    return { observed_local, observed_iso, azimuth: parseFloat(az), altitude: parseFloat(alt), source };
  });
};

// Local calendar-date key (server timezone) — the dedupe unit: one observation per day.
const localDateKey = (iso) => {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return null;
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
};

// Merge the current JSON profile points into the CSV, keyed by calendar DATE so there's
// one row per day (re-recording a day overwrites it). Rows already in the CSV but no
// longer in the profile (i.e. deleted-in-app points) are retained — the durable backup.
const syncRidgeCsv = (profile) => {
  const rows = readRidgeCsv();
  const pad = (n) => String(n).padStart(2, '0');
  for (const pt of profile) {
    if (!pt || !pt.observedAt || !Number.isFinite(pt.azimuth)) continue;
    const d = new Date(pt.observedAt);
    if (isNaN(d.getTime())) continue;
    const observed_local = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    const row = { observed_local, observed_iso: pt.observedAt, azimuth: pt.azimuth, altitude: pt.altitude, source: pt.guess ? 'guess' : (pt.calibratedFrom || 'gone') };
    const idx = rows.findIndex((r) => localDateKey(r.observed_iso) === localDateKey(pt.observedAt));
    if (idx >= 0) rows[idx] = row; else rows.push(row);
  }
  rows.sort((a, b) => a.azimuth - b.azimuth);
  const body = rows.map((r) => `${r.observed_local},${r.observed_iso},${r.azimuth},${r.altitude},${r.source}`).join('\n');
  fs.writeFileSync(RIDGE_CSV_PATH, `${RIDGE_CSV_HEADER}\n${body}\n`);
};

// How a new "gone" reading compares with what the ridge predicted BEFORE it was added
// (`others` = the profile minus any same-day entry it replaces). Readings at the same
// spot on different dates have different clock times, so compare against the prediction
// for this date, never against the other reading's clock time.
const ridgeCheck = (cfg, others, point, when) => {
  const before = new SolarShadeTimes(() => ({ solar_shades: { ...cfg, raise: { ...cfg.raise, horizon_profile: others } } }));
  const reps = before._ridgeReps();
  const owner = reps.find((r) => Math.abs(r.groupAzimuth - point.azimuth) <= 0.3);   // same grouping as _ridgeReps
  const spot = owner ? { observedAt: owner.observedAt, guess: owner.guess } : null;
  // Only predict inside the mapped stretch; outside it the ridge is just a flat guess.
  const inRange = reps.length >= 2 && point.azimuth >= reps[0].azimuth && point.azimuth <= reps[reps.length - 1].azimuth;
  const predicted = inRange ? before.goneTime(when) : null;
  return {
    spot,
    ignored: !!(point.guess && spot && !spot.guess),   // real beats guess: this one won't count
    predictedGone: predicted ? predicted.toISOString() : null,
    deltaMin: predicted ? Math.round((when - predicted) / 6000) / 10 : null
  };
};

// Shared fallback for all scheduler circuits.
const schedulerFallback = async () => {
  logger.warn(`Scheduler circuit breaker open, using fallback`);
  return {
    success: false,
    error: 'Scheduler service temporarily unavailable',
    fallback: true
  };
};

// Separate circuit breakers for reads vs writes. Using ONE shared breaker meant a
// failed write (or a transient save error) would open the circuit and blind the
// read-only status/config endpoints for the whole resetTimeout. Splitting them keeps
// the status display alive even when a write is failing.
// Note: failureCountThreshold opens after 3 actual failures (not 3% — that's what the
// old `failureThreshold: 3` was being misread as).
const schedulerReadCircuit = new CircuitBreaker({
  name: 'scheduler-read',
  failureCountThreshold: 3,
  resetTimeout: 30000,
  fallbackFunction: schedulerFallback
});

const schedulerWriteCircuit = new CircuitBreaker({
  name: 'scheduler-write',
  failureCountThreshold: 3,
  resetTimeout: 30000,
  fallbackFunction: schedulerFallback
});

/**
 * Helper function to get scheduler service with dependency injection
 * Uses circuit breaker and retry logic for resilience
 */
const getSchedulerService = async () => {
  return await retryHelper.retryOperation(async () => {
    // Try container resolution first (modern DI pattern)
    let schedulerService = container.resolve('schedulerService');
    
    // Fallback to factory method if container resolution fails
    if (!schedulerService) {
      const { createSchedulerService } = require('../utils/ServiceFactory');
      schedulerService = createSchedulerService();
    }
    
    if (!schedulerService) {
      throw new Error('SchedulerService not available');
    }
    
    return schedulerService;
  }, {
    operationName: 'get-scheduler-service',
    isCritical: true,
    shouldRetry: (error) => {
      // Retry for temporary failures, not for permanent configuration issues
      return !error.message.includes('not found') && !error.message.includes('invalid');
    }
  });
};

/**
 * Get scheduler status and next scene times
 */
router.get('/status', async (req, res) => {
  try {
    const result = await schedulerReadCircuit.execute(async () => {
      const schedulerService = await getSchedulerService();
      return await schedulerService.healthCheck();
    }, 'health-check');
    
    if (result.fallback) {
      return res.status(503).json(result);
    }
    
    const health = result;
    
    res.json({
      success: true,
      data: {
        status: health.status,
        message: health.message,
        metrics: health.metrics,
        nextSceneTimes: health.metrics.nextSceneTimes,
        wakeUpEnabled: health.metrics.wakeUpEnabled,
        nextWakeUpTime: health.metrics.nextWakeUpTime,
        lastWakeUpTriggered: health.metrics.lastWakeUpTriggered,
        homeAwayStatus: health.metrics.homeAwayStatus
      }
    });
  } catch (error) {
    logger.error(`Error getting scheduler status: ${error.message}`);
    res.status(500).json({
      success: false,
      error: 'Failed to get scheduler status'
    });
  }
});

const WAKE_MODES = ['pianobar', 'mp3', 'fm', 'shades_only'];

/**
 * Validate the optional alarm-sound fields of a wake-up request body
 * @returns {string|null} error message, or null when valid
 */
function validateWakeUpSound({ wake_mode, mp3_track, snooze_minutes, radio_station, pandora_station }) {
  if (wake_mode !== undefined && !WAKE_MODES.includes(wake_mode)) {
    return `wake_mode must be one of: ${WAKE_MODES.join(', ')}`;
  }
  if (mp3_track !== undefined && typeof mp3_track !== 'string') {
    return 'mp3_track must be a file name';
  }
  if (snooze_minutes !== undefined && !(Number.isInteger(snooze_minutes) && snooze_minutes >= 3 && snooze_minutes <= 15)) {
    return 'snooze_minutes must be a whole number from 3 to 15';
  }
  // Station ids come from the Pi's list, so only the shape is checked here. Pandora ids must stay
  // strings: they're 17-18 digits, and a JSON number has already been rounded to a different station.
  for (const [key, value] of Object.entries({ radio_station, pandora_station })) {
    if (value !== undefined && !(typeof value === 'string' && value.length <= 32)) {
      return `${key} must be a station id string (up to 32 characters)`;
    }
  }
  return null;
}

/**
 * Copy the alarm-sound fields present in the body into the wake_up config.
 * Absent fields are left alone (the shared guest alarm POSTs only { time }).
 * @returns {boolean} true if any field was set
 */
function applyWakeUpSound(wakeUp, body) {
  let changed = false;
  for (const key of ['wake_mode', 'mp3_track', 'snooze_minutes', 'radio_station', 'pandora_station']) {
    if (body[key] !== undefined) {
      wakeUp[key] = body[key];
      changed = true;
    }
  }
  return changed;
}

/**
 * Set wake up time and reschedule
 */
router.post('/wake-up', async (req, res) => {
  try {
    const { time } = req.body;

    // Validate time format
    if (!time || !/^\d{2}:\d{2}$/.test(time)) {
      return res.status(400).json({
        success: false,
        error: 'Valid time required in 24-hour format (HH:MM)'
      });
    }

    const soundError = validateWakeUpSound(req.body);
    if (soundError) {
      return res.status(400).json({ success: false, error: soundError });
    }

    const schedulerService = container.resolve('schedulerService');
    
    if (!schedulerService) {
      return res.status(503).json({
        success: false,
        error: 'SchedulerService not available'
      });
    }
    
    // Update scheduler configuration
    schedulerService.schedulerConfig.wake_up.enabled = true;
    schedulerService.schedulerConfig.wake_up.time = time;
    schedulerService.schedulerConfig.wake_up.last_triggered = null;
    applyWakeUpSound(schedulerService.schedulerConfig.wake_up, req.body);

    // Save configuration to file
    schedulerService.saveSchedulerConfig();

    // Clear existing wake up schedules and reschedule
    schedulerService.clearWakeUpSchedules();
    schedulerService.scheduleWakeUp();
    
    logger.info(`Wake up alarm set to ${time} and rescheduled`);
    
    res.json({
      success: true,
      message: `Wake up alarm set to ${time}`,
      data: {
        time: time,
        enabled: true,
        nextWakeUpTime: schedulerService.getNextWakeUpTime()
      }
    });
    
  } catch (error) {
    logger.error(`Error setting wake up time: ${error.message}`);
    res.status(500).json({
      success: false,
      error: 'Failed to set wake up time'
    });
  }
});

/**
 * Disable wake up alarm
 */
router.delete('/wake-up', async (req, res) => {
  try {
    const schedulerService = container.resolve('schedulerService');
    
    if (!schedulerService) {
      return res.status(503).json({
        success: false,
        error: 'SchedulerService not available'
      });
    }
    
    // Disable wake up alarm
    schedulerService.schedulerConfig.wake_up.enabled = false;
    
    // Save configuration
    schedulerService.saveSchedulerConfig();
    
    // Clear wake up schedules
    schedulerService.clearWakeUpSchedules();
    
    logger.info('Wake up alarm disabled');
    
    res.json({
      success: true,
      message: 'Wake up alarm disabled',
      data: {
        enabled: false,
        nextWakeUpTime: null
      }
    });
    
  } catch (error) {
    logger.error(`Error disabling wake up alarm: ${error.message}`);
    res.status(500).json({
      success: false,
      error: 'Failed to disable wake up alarm'
    });
  }
});

/**
 * Get wake up alarm status
 */
router.get('/wake-up/status', async (req, res) => {
  try {
    const { createSchedulerService } = require('../utils/ServiceFactory');
    const schedulerService = createSchedulerService();
    
    const wakeUpConfig = schedulerService.getWakeUpConfig();
    const currentTime = new Date();
    const timezoneManager = getTimezoneManager();
    const currentTime_formatted = timezoneManager.formatForDisplay(currentTime, 'datetime');
    const currentDate_formatted = timezoneManager.formatForDisplay(currentTime, { 
      month: 'short', 
      day: 'numeric', 
      year: 'numeric' 
    });
    
    let nextWakeUpDateTime = null;
    if (wakeUpConfig.enabled && wakeUpConfig.time) {
      // Get wake up time components
      const [hours, minutes] = wakeUpConfig.time.split(':').map(Number);
      
      // Get current time in user timezone
      const now = new Date();
      const nowUserTime = timezoneManager.toUserTime(now);
      const currentHour = nowUserTime.getHours();
      const currentMinute = nowUserTime.getMinutes();
      
      // Determine if wake up is today or tomorrow
      const wakeUpMinutesFromMidnight = hours * 60 + minutes;
      const currentMinutesFromMidnight = currentHour * 60 + currentMinute;
      
      // Create target date (today or tomorrow)
      const targetDate = new Date();
      if (wakeUpMinutesFromMidnight <= currentMinutesFromMidnight) {
        // Wake up time has passed today - use tomorrow
        targetDate.setDate(targetDate.getDate() + 1);
      }
      
      // Format as display string with the wake up time (don't set hours on targetDate)
      const hour12 = hours === 0 ? 12 : (hours > 12 ? hours - 12 : hours);
      const ampm = hours >= 12 ? 'PM' : 'AM';
      const minuteStr = minutes.toString().padStart(2, '0');
      
      const dateStr = targetDate.toLocaleDateString('en-US', {
        timeZone: timezoneManager.getCronTimezone(),
        weekday: 'short',
        month: 'short', 
        day: 'numeric'
      });
      
      nextWakeUpDateTime = `${dateStr}, ${hour12}:${minuteStr} ${ampm}`;
    }
    
    res.json({
      success: true,
      data: {
        enabled: wakeUpConfig.enabled,
        time: wakeUpConfig.time,
        nextWakeUpTime: schedulerService.getNextWakeUpTime(),
        nextWakeUpDateTime: nextWakeUpDateTime,
        lastTriggered: wakeUpConfig.last_triggered,
        lastTriggered_formatted: wakeUpConfig.last_triggered ? 
          timezoneManager.formatForDisplay(wakeUpConfig.last_triggered, 'datetime') : null,
        goodMorningDelayMinutes: wakeUpConfig.good_morning_delay_minutes || 15,
        wakeMode: wakeUpConfig.wake_mode || 'pianobar',
        mp3Track: wakeUpConfig.mp3_track || '',
        snoozeMinutes: wakeUpConfig.snooze_minutes || 9,
        radioStation: wakeUpConfig.radio_station || '',
        pandoraStation: wakeUpConfig.pandora_station || '',
        alarmDeviceEnabled: schedulerService.alarmNotificationService?.isActive() || false,
        currentTime: currentTime_formatted,
        currentDate: currentDate_formatted,
        timezone: timezoneManager.getTimezoneDisplay()
      }
    });
    
  } catch (error) {
    logger.error(`Error getting wake up status: ${error.message}`);
    res.status(500).json({
      success: false,
      error: 'Failed to get wake up status'
    });
  }
});

// ============================================
// GUEST ALARM ENDPOINTS
// ============================================

// Track guest alarm cron jobs
const guestAlarmJobs = new Map();

// Valid guest rooms
const VALID_GUEST_ROOMS = ['guestroom1', 'guestroom2'];

// Guest room metadata for display
const GUEST_ROOM_META = {
  guestroom1: { label: 'Guestroom 1', emoji: '🦌', scene: 'guest1_wakeup' },
  guestroom2: { label: 'Guestroom 2', emoji: '🏋️', scene: 'guest2_wakeup' }
};

/**
 * Get guest alarm status for a specific room
 */
router.get('/guest-alarm/:room/status', async (req, res) => {
  try {
    const { room } = req.params;

    // Validate room
    if (!VALID_GUEST_ROOMS.includes(room)) {
      return res.status(400).json({
        success: false,
        error: `Invalid room. Must be one of: ${VALID_GUEST_ROOMS.join(', ')}`
      });
    }

    const { createSchedulerService } = require('../utils/ServiceFactory');
    const schedulerService = createSchedulerService();
    const timezoneManager = getTimezoneManager();

    // Get guest alarm config
    const guestAlarms = schedulerService.schedulerConfig.guest_alarms || {};
    const roomConfig = guestAlarms[room] || { enabled: false, time: null, last_triggered: null };
    const roomMeta = GUEST_ROOM_META[room];

    // Calculate next alarm date/time if enabled
    let nextAlarmDateTime = null;
    if (roomConfig.enabled && roomConfig.time) {
      const [hours, minutes] = roomConfig.time.split(':').map(Number);
      const now = new Date();
      const currentHour = now.getHours();
      const currentMinute = now.getMinutes();

      const alarmMinutesFromMidnight = hours * 60 + minutes;
      const currentMinutesFromMidnight = currentHour * 60 + currentMinute;

      const targetDate = new Date();
      if (alarmMinutesFromMidnight <= currentMinutesFromMidnight) {
        targetDate.setDate(targetDate.getDate() + 1);
      }

      const hour12 = hours === 0 ? 12 : (hours > 12 ? hours - 12 : hours);
      const ampm = hours >= 12 ? 'PM' : 'AM';
      const minuteStr = minutes.toString().padStart(2, '0');

      const dateStr = targetDate.toLocaleDateString('en-US', {
        timeZone: timezoneManager.getCronTimezone(),
        weekday: 'short',
        month: 'short',
        day: 'numeric'
      });

      nextAlarmDateTime = `${dateStr}, ${hour12}:${minuteStr} ${ampm}`;
    }

    res.json({
      success: true,
      data: {
        room: room,
        label: roomMeta.label,
        emoji: roomMeta.emoji,
        enabled: roomConfig.enabled,
        time: roomConfig.time,
        nextAlarmDateTime: nextAlarmDateTime,
        lastTriggered: roomConfig.last_triggered,
        scene: roomMeta.scene
      }
    });

  } catch (error) {
    logger.error(`Error getting guest alarm status: ${error.message}`);
    res.status(500).json({
      success: false,
      error: 'Failed to get guest alarm status'
    });
  }
});

/**
 * Set guest alarm time for a specific room
 */
router.post('/guest-alarm/:room', async (req, res) => {
  try {
    const { room } = req.params;
    const { time } = req.body;

    // Validate room
    if (!VALID_GUEST_ROOMS.includes(room)) {
      return res.status(400).json({
        success: false,
        error: `Invalid room. Must be one of: ${VALID_GUEST_ROOMS.join(', ')}`
      });
    }

    // Validate time format
    if (!time || !/^\d{2}:\d{2}$/.test(time)) {
      return res.status(400).json({
        success: false,
        error: 'Valid time required in 24-hour format (HH:MM)'
      });
    }

    const { createSchedulerService } = require('../utils/ServiceFactory');
    const schedulerService = createSchedulerService();
    const roomMeta = GUEST_ROOM_META[room];

    // Initialize guest_alarms if it doesn't exist
    if (!schedulerService.schedulerConfig.guest_alarms) {
      schedulerService.schedulerConfig.guest_alarms = {};
    }

    // Update guest alarm config
    schedulerService.schedulerConfig.guest_alarms[room] = {
      enabled: true,
      time: time,
      last_triggered: null
    };

    // Save configuration
    schedulerService.saveSchedulerConfig();

    // Clear existing cron job for this room
    if (guestAlarmJobs.has(room)) {
      guestAlarmJobs.get(room).stop();
      guestAlarmJobs.delete(room);
    }

    // Schedule new cron job
    const cron = require('node-cron');
    const [hours, minutes] = time.split(':').map(Number);
    const cronExpression = `${minutes} ${hours} * * *`;

    const job = cron.schedule(cronExpression, async () => {
      logger.info(`Guest alarm triggered for ${room} - executing ${roomMeta.scene}`);

      try {
        // Update last_triggered
        schedulerService.schedulerConfig.guest_alarms[room].last_triggered = new Date().toISOString();
        schedulerService.saveSchedulerConfig();

        // Execute the guest wake-up scene
        await schedulerService.executeScene(roomMeta.scene);

        logger.info(`Guest alarm scene ${roomMeta.scene} executed successfully`);
      } catch (err) {
        logger.error(`Failed to execute guest alarm scene: ${err.message}`);
      }
    }, {
      scheduled: true
    });

    guestAlarmJobs.set(room, job);

    logger.info(`Guest alarm set for ${room} at ${time}`);

    res.json({
      success: true,
      message: `${roomMeta.emoji} ${roomMeta.label} alarm set to ${time}`,
      data: {
        room: room,
        label: roomMeta.label,
        emoji: roomMeta.emoji,
        time: time,
        enabled: true,
        scene: roomMeta.scene
      }
    });

  } catch (error) {
    logger.error(`Error setting guest alarm: ${error.message}`);
    res.status(500).json({
      success: false,
      error: 'Failed to set guest alarm'
    });
  }
});

/**
 * Disable guest alarm for a specific room
 */
router.delete('/guest-alarm/:room', async (req, res) => {
  try {
    const { room } = req.params;

    // Validate room
    if (!VALID_GUEST_ROOMS.includes(room)) {
      return res.status(400).json({
        success: false,
        error: `Invalid room. Must be one of: ${VALID_GUEST_ROOMS.join(', ')}`
      });
    }

    const { createSchedulerService } = require('../utils/ServiceFactory');
    const schedulerService = createSchedulerService();
    const roomMeta = GUEST_ROOM_META[room];

    // Update guest alarm config
    if (schedulerService.schedulerConfig.guest_alarms &&
        schedulerService.schedulerConfig.guest_alarms[room]) {
      schedulerService.schedulerConfig.guest_alarms[room].enabled = false;
      schedulerService.saveSchedulerConfig();
    }

    // Stop and remove cron job
    if (guestAlarmJobs.has(room)) {
      guestAlarmJobs.get(room).stop();
      guestAlarmJobs.delete(room);
    }

    logger.info(`Guest alarm disabled for ${room}`);

    res.json({
      success: true,
      message: `${roomMeta.emoji} ${roomMeta.label} alarm disabled`,
      data: {
        room: room,
        label: roomMeta.label,
        emoji: roomMeta.emoji,
        enabled: false
      }
    });

  } catch (error) {
    logger.error(`Error disabling guest alarm: ${error.message}`);
    res.status(500).json({
      success: false,
      error: 'Failed to disable guest alarm'
    });
  }
});

/**
 * Force SchedulerService initialization and scheduling
 */
router.post('/initialize', async (req, res) => {
  try {
    const { createSchedulerService } = require('../utils/ServiceFactory');
    const schedulerService = createSchedulerService();
    
    logger.info('Manual SchedulerService initialization requested');
    
    if (!schedulerService.isInitialized) {
      await schedulerService.initialize();
      logger.info('SchedulerService initialization completed via API');
    } else {
      logger.info('SchedulerService already initialized, rescheduling wake up');
      // Even if initialized, reschedule wake up alarm
      if (schedulerService.getWakeUpConfig().enabled) {
        schedulerService.clearWakeUpSchedules();
        schedulerService.scheduleWakeUp();
      }
    }
    
    res.json({
      success: true,
      message: 'SchedulerService initialized successfully',
      data: {
        isInitialized: schedulerService.isInitialized,
        scheduledJobs: schedulerService.scheduledJobs.size,
        wakeUpEnabled: schedulerService.isWakeUpEnabled(),
        nextWakeUpTime: schedulerService.getNextWakeUpTime()
      }
    });
    
  } catch (error) {
    logger.error(`Error initializing SchedulerService: ${error.message}`);
    res.status(500).json({
      success: false,
      error: 'Failed to initialize SchedulerService'
    });
  }
});

/**
 * Manually trigger a scene
 */
router.post('/trigger', async (req, res) => {
  try {
    const { scene_name } = req.body;
    
    if (!scene_name) {
      return res.status(400).json({
        success: false,
        error: 'Scene name is required'
      });
    }
    
    const schedulerService = container.resolve('schedulerService');
    
    if (!schedulerService) {
      return res.status(503).json({
        success: false,
        error: 'SchedulerService not available'
      });
    }
    
    // Execute the scene
    const result = await schedulerService.executeScene(scene_name);
    
    if (result.success) {
      logger.info(`Manually triggered scene: ${scene_name}`);
      res.json({
        success: true,
        message: `Scene '${scene_name}' executed successfully`,
        data: result
      });
    } else {
      res.status(400).json({
        success: false,
        error: result.message || `Failed to execute scene '${scene_name}'`
      });
    }
    
  } catch (error) {
    logger.error(`Error triggering scene: ${error.message}`);
    res.status(500).json({
      success: false,
      error: 'Failed to trigger scene'
    });
  }
});

/**
 * Get active schedules
 */
router.get('/schedules', async (req, res) => {
  try {
    const schedulerService = container.resolve('schedulerService');
    
    if (!schedulerService) {
      return res.status(503).json({
        success: false,
        error: 'SchedulerService not available'
      });
    }
    
    const schedules = {};
    
    // Get scheduled job names and next scene times
    for (const [jobName, job] of schedulerService.scheduledJobs) {
      schedules[jobName] = {
        name: jobName,
        active: true,
        nextRunAt: 'Scheduled' // node-cron doesn't easily expose next run time
      };
    }
    
    // Add next scene times from metrics
    const health = await schedulerService.healthCheck();
    const nextSceneTimes = health.metrics.nextSceneTimes || {};
    
    res.json({
      success: true,
      data: {
        scheduledJobs: schedules,
        nextSceneTimes: nextSceneTimes,
        wakeUpEnabled: health.metrics.wakeUpEnabled,
        nextWakeUpTime: health.metrics.nextWakeUpTime,
        homeAwayStatus: health.metrics.homeAwayStatus
      }
    });
    
  } catch (error) {
    logger.error(`Error getting schedules: ${error.message}`);
    res.status(500).json({
      success: false,
      error: 'Failed to get schedules'
    });
  }
});

/**
 * Get complete scheduler configuration
 */
router.get('/config', async (req, res) => {
  try {
    const result = await schedulerReadCircuit.execute(async () => {
      const schedulerService = await getSchedulerService();
      const config = schedulerService.schedulerConfig;
      const health = await schedulerService.healthCheck();
      const skipSolarToday = schedulerService.skipSolarToday || false;
      return { config, health, skipSolarToday };
    }, 'get-config');

    if (result.fallback) {
      return res.status(503).json(result);
    }

    const { config, health, skipSolarToday } = result;

    res.json({
      success: true,
      data: {
        scenes: {
          good_afternoon_time: config.scenes.good_afternoon_time || '14:30',
          good_evening_offset_minutes: Math.abs(config.scenes.good_evening_offset_minutes || 60),
          good_night_offset_minutes: config.scenes.good_night_offset_minutes || 0,
          skip_solar_today: skipSolarToday
        },
        wake_up: {
          enabled: config.wake_up.enabled || false,
          time: config.wake_up.time || '',
          good_morning_delay_minutes: config.wake_up.good_morning_delay_minutes || 15,
          last_triggered: config.wake_up.last_triggered,
          wake_mode: config.wake_up.wake_mode || 'pianobar',
          mp3_track: config.wake_up.mp3_track || '',
          snooze_minutes: config.wake_up.snooze_minutes || 9,
          radio_station: config.wake_up.radio_station || '',
          pandora_station: config.wake_up.pandora_station || ''
        },
        music: {
          enabled_for_morning: config.music.enabled_for_morning !== undefined ? config.music.enabled_for_morning : true,
          enabled_for_evening: config.music.enabled_for_evening !== undefined ? config.music.enabled_for_evening : true,
          enabled_for_afternoon: config.music.enabled_for_afternoon !== undefined ? config.music.enabled_for_afternoon : false,
          enabled_for_night: config.music.enabled_for_night !== undefined ? config.music.enabled_for_night : false
        },
        solar_shades: config.solar_shades || null,
        // home_away data moved to main config.json under homeStatus.awayPeriods
        nextSceneTimes: health.metrics.nextSceneTimes,
        serviceHealth: {
          status: health.status,
          message: health.message
        }
      }
    });
  } catch (error) {
    logger.error(`Error getting scheduler config: ${error.message}`);
    res.status(500).json({
      success: false,
      error: 'Failed to get scheduler configuration'
    });
  }
});

/**
 * Update scene timing settings
 */
router.put('/scenes', async (req, res) => {
  try {
    const { good_afternoon_time, good_evening_offset_minutes, good_night_offset_minutes } = req.body;

    // Validate input BEFORE entering the circuit breaker. Out-of-range input is a
    // client (400) error, not a service failure. Throwing it inside execute() makes
    // the breaker count a user typo as a failure, which opens the circuit and takes
    // down the shared scheduler read endpoints (status/config) for ~30s as well.
    if (good_afternoon_time && !/^\d{2}:\d{2}$/.test(good_afternoon_time)) {
      return res.status(400).json({
        success: false,
        error: 'Good afternoon time must be in 24-hour format (HH:MM)'
      });
    }

    if (good_evening_offset_minutes !== undefined && (good_evening_offset_minutes < 0 || good_evening_offset_minutes > 180)) {
      return res.status(400).json({
        success: false,
        error: 'Good evening offset must be between 0 and 180 minutes'
      });
    }

    if (good_night_offset_minutes !== undefined && (good_night_offset_minutes < -120 || good_night_offset_minutes > 180)) {
      return res.status(400).json({
        success: false,
        error: 'Good night offset must be between -120 and 180 minutes'
      });
    }

    const result = await schedulerWriteCircuit.execute(async () => {
      const schedulerService = await getSchedulerService();

      // Updates with retry logic
      return await retryHelper.retryOperation(async () => {
        // Update configuration
        if (good_afternoon_time) {
          schedulerService.schedulerConfig.scenes.good_afternoon_time = good_afternoon_time;
        }
        if (good_evening_offset_minutes !== undefined) {
          // Store as negative value to match existing pattern
          schedulerService.schedulerConfig.scenes.good_evening_offset_minutes = -Math.abs(good_evening_offset_minutes);
        }
        if (good_night_offset_minutes !== undefined) {
          schedulerService.schedulerConfig.scenes.good_night_offset_minutes = good_night_offset_minutes;
        }
        
        // Save configuration
        schedulerService.saveSchedulerConfig();
        
        // Reschedule all scenes to ensure updates take effect (may fail, but configuration is saved)
        try {
          if (good_afternoon_time || good_evening_offset_minutes !== undefined || good_night_offset_minutes !== undefined) {
            logger.info('Rescheduling all scenes due to configuration changes');
            await schedulerService.scheduleAllScenes();
          }
        } catch (scheduleError) {
          logger.warn('Scene rescheduling failed but configuration was saved:', scheduleError.message);
        }
        
        return {
          good_afternoon_time: schedulerService.schedulerConfig.scenes.good_afternoon_time,
          good_evening_offset_minutes: Math.abs(schedulerService.schedulerConfig.scenes.good_evening_offset_minutes || 60),
          good_night_offset_minutes: schedulerService.schedulerConfig.scenes.good_night_offset_minutes || 0
        };
      }, {
        operationName: 'update-scene-settings',
        isCritical: false,
        shouldRetry: (error) => !error.message.includes('validation')
      });
    }, 'update-scenes');
    
    if (result.fallback) {
      return res.status(503).json(result);
    }
    
    logger.info('Scene timing settings updated successfully');
    
    res.json({
      success: true,
      message: 'Scene timing settings updated successfully',
      data: result
    });
    
  } catch (error) {
    logger.error(`Error updating scene settings: ${error.message}`);
    res.status(500).json({
      success: false,
      error: 'Failed to update scene settings'
    });
  }
});

/**
 * Update solar-shade sun-tracking settings (enable, thresholds, horizon profile).
 * Mirrors PUT /scenes: validate before the breaker, then save + reschedule.
 */
router.put('/solar-shades', async (req, res) => {
  try {
    const {
      enabled, trigger_azimuth_deg, raise_altitude_deg,
      raise_lead_minutes, default_ridge_altitude_deg, horizon_profile, delete_observed_at
    } = req.body;

    // Validate BEFORE the breaker (client errors must not trip the shared circuit).
    if (enabled !== undefined && typeof enabled !== 'boolean') {
      return res.status(400).json({ success: false, error: 'enabled must be a boolean' });
    }
    if (trigger_azimuth_deg !== undefined && (typeof trigger_azimuth_deg !== 'number' || trigger_azimuth_deg < 0 || trigger_azimuth_deg > 360)) {
      return res.status(400).json({ success: false, error: 'trigger_azimuth_deg must be a number 0–360' });
    }
    if (raise_altitude_deg !== undefined && (typeof raise_altitude_deg !== 'number' || raise_altitude_deg < 0 || raise_altitude_deg > 30)) {
      return res.status(400).json({ success: false, error: 'raise_altitude_deg must be a number 0–30' });
    }
    if (raise_lead_minutes !== undefined && (typeof raise_lead_minutes !== 'number' || raise_lead_minutes < 0 || raise_lead_minutes > 30)) {
      return res.status(400).json({ success: false, error: 'raise_lead_minutes must be a number 0–30' });
    }
    if (default_ridge_altitude_deg !== undefined && (typeof default_ridge_altitude_deg !== 'number' || default_ridge_altitude_deg < -5 || default_ridge_altitude_deg > 90)) {
      return res.status(400).json({ success: false, error: 'default_ridge_altitude_deg must be a number -5–90' });
    }
    if (horizon_profile !== undefined) {
      if (!Array.isArray(horizon_profile)) {
        return res.status(400).json({ success: false, error: 'horizon_profile must be an array' });
      }
      for (const p of horizon_profile) {
        if (!p || typeof p.azimuth !== 'number' || typeof p.altitude !== 'number') {
          return res.status(400).json({ success: false, error: 'each horizon_profile point needs numeric azimuth and altitude' });
        }
      }
    }
    if (delete_observed_at !== undefined && typeof delete_observed_at !== 'string') {
      return res.status(400).json({ success: false, error: 'delete_observed_at must be a string (observedAt)' });
    }

    const result = await schedulerWriteCircuit.execute(async () => {
      const schedulerService = await getSchedulerService();
      return await retryHelper.retryOperation(async () => {
        const cfg = ensureSolarConfig(schedulerService);

        if (enabled !== undefined) cfg.enabled = enabled;
        if (trigger_azimuth_deg !== undefined) cfg.lower.trigger_azimuth_deg = trigger_azimuth_deg;
        if (raise_altitude_deg !== undefined) cfg.raise.raise_altitude_deg = raise_altitude_deg;
        if (raise_lead_minutes !== undefined) cfg.raise.raise_lead_minutes = raise_lead_minutes;
        if (default_ridge_altitude_deg !== undefined) cfg.raise.default_ridge_altitude_deg = default_ridge_altitude_deg;
        if (Array.isArray(horizon_profile)) {
          cfg.raise.horizon_profile = horizon_profile
            .map(p => ({ azimuth: p.azimuth, altitude: p.altitude, calibratedFrom: p.calibratedFrom || 'gone' }))
            .sort((a, b) => a.azimuth - b.azimuth);
        }
        if (delete_observed_at !== undefined) {
          // Delete exactly the observation clicked (by timestamp) — never a bearing band.
          cfg.raise.horizon_profile = (cfg.raise.horizon_profile || [])
            .filter(p => p.observedAt !== delete_observed_at);
        }

        schedulerService.saveSchedulerConfig();
        try {
          await schedulerService.scheduleAllScenes();
        } catch (scheduleError) {
          logger.warn('Scene rescheduling failed but solar config was saved:', scheduleError.message);
        }
        return cfg;
      }, {
        operationName: 'update-solar-shades',
        isCritical: false,
        shouldRetry: (error) => !error.message.includes('validation')
      });
    }, 'update-solar-shades');

    if (result.fallback) return res.status(503).json(result);

    res.json({ success: true, message: 'Solar shade settings updated', data: result });
  } catch (error) {
    logger.error(`Error updating solar shade settings: ${error.message}`);
    res.status(500).json({ success: false, error: 'Failed to update solar shade settings' });
  }
});

/**
 * Record a horizon-profile calibration point. The client sends the moment the sun
 * was observed vanishing behind ('gone') or still above ('still_up') the ridge; the
 * server computes the sun's az/alt at that instant and upserts a profile point.
 */
router.post('/calibrate-ridge', async (req, res) => {
  try {
    const { timestamp, state, guess } = req.body;

    if (state !== 'gone' && state !== 'still_up') {
      return res.status(400).json({ success: false, error: "state must be 'gone' or 'still_up'" });
    }
    const when = timestamp ? new Date(timestamp) : new Date();
    if (isNaN(when.getTime())) {
      return res.status(400).json({ success: false, error: 'timestamp is not a valid date' });
    }

    const result = await schedulerWriteCircuit.execute(async () => {
      const schedulerService = await getSchedulerService();
      return await retryHelper.retryOperation(async () => {
        const cfg = ensureSolarConfig(schedulerService);
        const { altitude, azimuth } = schedulerService.solarShadeTimes.sunPosition(when);
        const point = {
          azimuth: Math.round(azimuth * 10) / 10,
          altitude: Math.round(altitude * 10) / 10,
          calibratedFrom: state,
          observedAt: when.toISOString(),
          ...(guess ? { guess: true } : {})   // confidence flag: a remembered/estimated time, not watched live
        };

        // One observation per calendar DAY: re-recording the same day overwrites it,
        // but different days (even at a similar bearing) both persist. The ridge calc
        // later picks one per bearing (real beats guess, then most recent).
        const profile = cfg.raise.horizon_profile;
        const idx = profile.findIndex(p => p.observedAt && localDateKey(p.observedAt) === localDateKey(point.observedAt));
        // A guess must never overwrite a watched reading (here or in the CSV backup).
        if (guess && idx >= 0 && !profile[idx].guess) {
          return { blocked: `${fmtLocalClock(new Date(profile[idx].observedAt))} was already watched that day; a guess won't replace it.` };
        }
        const check = state === 'gone' ? ridgeCheck(cfg, profile.filter((_, i) => i !== idx), point, when) : null;
        if (idx >= 0) profile[idx] = point; else profile.push(point);
        profile.sort((a, b) => a.azimuth - b.azimuth);

        schedulerService.saveSchedulerConfig();
        // Mirror to the durable CSV backup (append/upsert-only; never deleted from).
        try {
          syncRidgeCsv(profile);
        } catch (csvErr) {
          logger.warn(`Ridge CSV mirror update failed: ${csvErr.message}`);
        }
        try {
          await schedulerService.scheduleAllScenes();
        } catch (scheduleError) {
          logger.warn(`Reschedule after calibration failed: ${scheduleError.message}`);
        }
        return { recorded: point, profile, check };
      }, { operationName: 'calibrate-ridge', isCritical: false });
    }, 'calibrate-ridge');

    if (result.fallback) return res.status(503).json(result);
    if (result.blocked) return res.status(409).json({ success: false, error: result.blocked });

    res.json({
      success: true,
      message: `Ridge point recorded at ${result.recorded.azimuth}° / ${result.recorded.altitude}° (${state})`,
      data: result
    });
  } catch (error) {
    logger.error(`Error calibrating ridge: ${error.message}`);
    res.status(500).json({ success: false, error: 'Failed to calibrate ridge' });
  }
});

/**
 * Read-only preview: the sun's track for a day plus the computed lower/raise times.
 * Powers the calibration graph and the live slider readouts (optional query overrides
 * trigger_azimuth_deg / viewing_lead_degrees let the UI preview un-saved changes).
 */
router.get('/solar-preview', async (req, res) => {
  try {
    const schedulerService = await getSchedulerService();

    // Optional date (YYYY-MM-DD): scan around LOCAL noon so times land on that day.
    let date = new Date();
    if (req.query.date && /^\d{4}-\d{2}-\d{2}$/.test(req.query.date)) {
      const [y, mo, d] = req.query.date.split('-').map(Number);
      date = new Date(y, mo - 1, d, 12, 0, 0, 0);
    }

    // Build a preview config from the saved block plus any query overrides.
    const base = schedulerService.schedulerConfig.solar_shades || {};
    const override = {
      ...base,
      enabled: true,
      lower: { ...(base.lower || {}) },
      raise: { ...(base.raise || {}) }
    };
    if (req.query.trigger_azimuth_deg !== undefined) {
      const v = Number(req.query.trigger_azimuth_deg);
      if (Number.isFinite(v)) override.lower.trigger_azimuth_deg = v;
    }
    if (req.query.raise_altitude_deg !== undefined) {
      const v = Number(req.query.raise_altitude_deg);
      if (Number.isFinite(v)) override.raise.raise_altitude_deg = v;
    }

    const previewSst = new SolarShadeTimes(() => ({ solar_shades: override }));
    const times = previewSst.getTodaysTimes(date);
    const track = previewSst.sunTrack(date);

    res.json({
      success: true,
      data: {
        date: date.toLocaleDateString('en-CA'),
        lowerTime: times.lowerTime ? times.lowerTime.toISOString() : null,
        raiseTime: times.raiseTime ? times.raiseTime.toISOString() : null,
        lowerLabel: times.lowerTime ? fmtLocalClock(times.lowerTime) : null,
        raiseLabel: times.raiseTime ? fmtLocalClock(times.raiseTime) : null,
        lowerBy: times.lowerBy,
        trigger_azimuth_deg: override.lower.trigger_azimuth_deg ?? 202,
        window_azimuth_deg: override.lower.window_azimuth_deg ?? 240,
        depth_slope_deg: override.lower.depth_slope_deg ?? 39,
        raise_altitude_deg: override.raise.raise_altitude_deg ?? 6,
        raise_lead_minutes: override.raise.raise_lead_minutes ?? 2,
        golden_hour_min_azimuth_deg: override.raise.golden_hour_min_azimuth_deg ?? 260,
        // Copies (never the live config objects) tagged with each point's mirror date:
        // the other day of the year the sun crosses that same ridge spot.
        // Each point's angles are worked out from its observedAt, as the engine uses them
        // (to 0.1° for display); groupAzimuth is what the engine groups readings on.
        profile: ((base.raise && base.raise.horizon_profile) || []).map((p) => {
          const pair = p.observedAt ? previewSst.mirrorDate(new Date(p.observedAt)) : null;
          const q = previewSst.ridgePoint(p);
          const r1 = (v) => (Number.isFinite(v) ? Math.round(v * 10) / 10 : v);
          return { ...q, azimuth: r1(q.azimuth), altitude: r1(q.altitude), pairDate: pair ? pair.toLocaleDateString('en-CA') : null };
        }),
        track
      }
    });
  } catch (error) {
    logger.error(`Error building solar preview: ${error.message}`);
    res.status(500).json({ success: false, error: 'Failed to build solar preview' });
  }
});

/**
 * Update wake up settings (including good morning delay)
 */
router.put('/wake-up', async (req, res) => {
  try {
    const { time, good_morning_delay_minutes } = req.body;

    const soundError = validateWakeUpSound(req.body);
    if (soundError) {
      return res.status(400).json({ success: false, error: soundError });
    }

    const { createSchedulerService } = require('../utils/ServiceFactory');
    const schedulerService = createSchedulerService();
    
    if (!schedulerService) {
      return res.status(503).json({
        success: false,
        error: 'SchedulerService not available'
      });
    }
    
    // Validate time format if provided
    if (time && !/^\d{2}:\d{2}$/.test(time)) {
      return res.status(400).json({
        success: false,
        error: 'Time must be in 24-hour format (HH:MM)'
      });
    }
    
    // Validate delay if provided
    if (good_morning_delay_minutes !== undefined && (good_morning_delay_minutes < 5 || good_morning_delay_minutes > 60)) {
      return res.status(400).json({
        success: false,
        error: 'Good morning delay must be between 5 and 60 minutes'
      });
    }
    
    // Update configuration
    if (time) {
      schedulerService.schedulerConfig.wake_up.enabled = true;
      schedulerService.schedulerConfig.wake_up.time = time;
      schedulerService.schedulerConfig.wake_up.last_triggered = null;
    }
    if (good_morning_delay_minutes !== undefined) {
      schedulerService.schedulerConfig.wake_up.good_morning_delay_minutes = good_morning_delay_minutes;
    }
    const soundChanged = applyWakeUpSound(schedulerService.schedulerConfig.wake_up, req.body);

    // Save configuration
    schedulerService.saveSchedulerConfig();

    // Reschedule wake up if time was changed
    if (time) {
      schedulerService.clearWakeUpSchedules();
      schedulerService.scheduleWakeUp();
    } else if (soundChanged) {
      // Same alarm, new settings: a fresh push (new scheduledAt, same nextAlarm) so the Pi has them now
      schedulerService.syncWithAlarmDevice().catch(() => {});
    }
    
    logger.info('Wake up settings updated and rescheduled');
    
    res.json({
      success: true,
      message: 'Wake up settings updated successfully',
      data: {
        enabled: schedulerService.schedulerConfig.wake_up.enabled,
        time: schedulerService.schedulerConfig.wake_up.time,
        good_morning_delay_minutes: schedulerService.schedulerConfig.wake_up.good_morning_delay_minutes,
        nextWakeUpTime: schedulerService.getNextWakeUpTime()
      }
    });
    
  } catch (error) {
    logger.error(`Error updating wake up settings: ${error.message}`);
    res.status(500).json({
      success: false,
      error: 'Failed to update wake up settings'
    });
  }
});

/**
 * Update music integration settings
 */
router.put('/music', async (req, res) => {
  try {
    const { enabled_for_morning, enabled_for_evening, enabled_for_afternoon, enabled_for_night } = req.body;
    
    const { createSchedulerService } = require('../utils/ServiceFactory');
    const schedulerService = createSchedulerService();
    
    if (!schedulerService) {
      return res.status(503).json({
        success: false,
        error: 'SchedulerService not available'
      });
    }
    
    // Update configuration
    if (enabled_for_morning !== undefined) {
      schedulerService.schedulerConfig.music.enabled_for_morning = Boolean(enabled_for_morning);
    }
    if (enabled_for_evening !== undefined) {
      schedulerService.schedulerConfig.music.enabled_for_evening = Boolean(enabled_for_evening);
    }
    if (enabled_for_afternoon !== undefined) {
      schedulerService.schedulerConfig.music.enabled_for_afternoon = Boolean(enabled_for_afternoon);
    }
    if (enabled_for_night !== undefined) {
      schedulerService.schedulerConfig.music.enabled_for_night = Boolean(enabled_for_night);
    }
    
    // Save configuration
    schedulerService.saveSchedulerConfig();
    
    logger.info('Music integration settings updated');
    
    res.json({
      success: true,
      message: 'Music integration settings updated successfully',
      data: {
        enabled_for_morning: schedulerService.schedulerConfig.music.enabled_for_morning,
        enabled_for_evening: schedulerService.schedulerConfig.music.enabled_for_evening,
        enabled_for_afternoon: schedulerService.schedulerConfig.music.enabled_for_afternoon,
        enabled_for_night: schedulerService.schedulerConfig.music.enabled_for_night
      }
    });
    
  } catch (error) {
    logger.error(`Error updating music settings: ${error.message}`);
    res.status(500).json({
      success: false,
      error: 'Failed to update music settings'
    });
  }
});

/**
 * Toggle skip solar shades for today
 * When enabled, Good Afternoon scene will still trigger (including music)
 * but solar shade commands will be skipped (useful for cloudy/rainy days)
 */
router.put('/skip-solar', async (req, res) => {
  try {
    const { skip_solar_today } = req.body;

    const { createSchedulerService } = require('../utils/ServiceFactory');
    const schedulerService = createSchedulerService();

    if (!schedulerService) {
      return res.status(503).json({
        success: false,
        error: 'SchedulerService not available'
      });
    }

    // Update the in-memory flag
    schedulerService.skipSolarToday = Boolean(skip_solar_today);

    logger.info(`Skip solar shades for today: ${schedulerService.skipSolarToday}`);

    res.json({
      success: true,
      message: schedulerService.skipSolarToday
        ? 'Solar shades will be skipped for Good Afternoon today'
        : 'Solar shades will run normally for Good Afternoon today',
      data: {
        skip_solar_today: schedulerService.skipSolarToday
      }
    });

  } catch (error) {
    logger.error(`Error updating skip solar setting: ${error.message}`);
    res.status(500).json({
      success: false,
      error: 'Failed to update skip solar setting'
    });
  }
});

/**
 * Weather Interventions: today's overcast-governor state + recent decision history
 */
router.get('/interventions', async (req, res) => {
  try {
    const schedulerService = await getSchedulerService();
    const days = Math.min(Math.max(parseInt(req.query.days, 10) || 7, 1), 90);
    res.json({ success: true, data: schedulerService.overcastGovernor.getStatus(days) });
  } catch (error) {
    logger.error(`Error getting weather interventions: ${error.message}`);
    res.status(500).json({ success: false, error: 'Failed to get weather interventions' });
  }
});

/**
 * Timezone management has been moved to system-level configuration
 * Web applications should not change system timezone for security reasons
 * Use: sudo timedatectl set-timezone <timezone> on the server
 */

/**
 * Test a scene manually (for scene testing)
 */
router.post('/test/:sceneName', async (req, res) => {
  try {
    const { sceneName } = req.params;
    
    const validScenes = ['good_afternoon', 'good_evening', 'good_night', 'rise_n_shine', 'good_morning'];
    if (!validScenes.includes(sceneName)) {
      return res.status(400).json({
        success: false,
        error: `Invalid scene name. Must be one of: ${validScenes.join(', ')}`
      });
    }
    
    const { createSchedulerService } = require('../utils/ServiceFactory');
    const schedulerService = createSchedulerService();
    
    if (!schedulerService) {
      return res.status(503).json({
        success: false,
        error: 'SchedulerService not available'
      });
    }
    
    // Execute the scene
    const result = await schedulerService.executeScene(sceneName);
    
    logger.info(`Manual scene test executed: ${sceneName}, success: ${result.success}`);
    
    res.json({
      success: result.success,
      message: result.success ? 
        `Scene '${sceneName}' executed successfully` : 
        `Scene '${sceneName}' failed: ${result.message}`,
      data: {
        sceneName: sceneName,
        executed: result.success,
        timestamp: new Date().toISOString(),
        details: result
      }
    });
    
  } catch (error) {
    logger.error(`Error testing scene: ${error.message}`);
    res.status(500).json({
      success: false,
      error: 'Failed to test scene'
    });
  }
});

/**
 * Get alarm device status and connectivity
 */
router.get('/alarm-device/status', async (req, res) => {
  try {
    const schedulerService = container.resolve('schedulerService');
    
    if (!schedulerService) {
      return res.status(503).json({
        success: false,
        error: 'SchedulerService not available'
      });
    }
    
    const status = await schedulerService.getAlarmDeviceStatus();
    
    res.json({
      success: true,
      data: status
    });
    
  } catch (error) {
    logger.error(`Error getting alarm device status: ${error.message}`);
    res.status(500).json({
      success: false,
      error: 'Failed to get alarm device status'
    });
  }
});

/**
 * What the alarm device can play (relayed from the Pi's /api/wakeup/options)
 */
router.get('/alarm-device/wakeup-options', async (req, res) => {
  try {
    const alarmNotificationService = container.resolve('alarmNotificationService');

    if (!alarmNotificationService) {
      return res.status(503).json({
        success: false,
        error: 'AlarmNotificationService not available'
      });
    }

    res.json({
      success: true,
      data: await alarmNotificationService.getWakeupOptions()
    });

  } catch (error) {
    logger.error(`Error getting wake-up options: ${error.message}`);
    res.status(500).json({
      success: false,
      error: 'Failed to get wake-up options'
    });
  }
});

/**
 * Manually sync current schedule with alarm device
 */
router.post('/alarm-device/sync', async (req, res) => {
  try {
    const schedulerService = container.resolve('schedulerService');
    
    if (!schedulerService) {
      return res.status(503).json({
        success: false,
        error: 'SchedulerService not available'
      });
    }
    
    const result = await schedulerService.syncWithAlarmDevice();
    
    if (result.success) {
      logger.info('Manual alarm device sync completed successfully');
      res.json({
        success: true,
        message: 'Alarm device synchronized',
        data: result
      });
    } else {
      logger.warn(`Manual alarm device sync failed: ${result.message}`);
      res.status(400).json({
        success: false,
        error: result.message || 'Failed to sync with alarm device',
        details: result
      });
    }
    
  } catch (error) {
    logger.error(`Error syncing with alarm device: ${error.message}`);
    res.status(500).json({
      success: false,
      error: 'Failed to sync with alarm device'
    });
  }
});

/**
 * Update alarm device notification settings
 */
router.put('/alarm-device/config', async (req, res) => {
  try {
    const { enabled, deviceUrl, timeout, maxRetries } = req.body;
    
    const alarmNotificationService = container.resolve('alarmNotificationService');
    
    if (!alarmNotificationService) {
      return res.status(503).json({
        success: false,
        error: 'AlarmNotificationService not available'
      });
    }
    
    // Validate inputs
    if (deviceUrl && !/^https?:\/\/.+/.test(deviceUrl)) {
      return res.status(400).json({
        success: false,
        error: 'Invalid device URL format'
      });
    }
    
    if (timeout !== undefined && (timeout < 1000 || timeout > 30000)) {
      return res.status(400).json({
        success: false,
        error: 'Timeout must be between 1000 and 30000 milliseconds'
      });
    }
    
    if (maxRetries !== undefined && (maxRetries < 0 || maxRetries > 10)) {
      return res.status(400).json({
        success: false,
        error: 'Max retries must be between 0 and 10'
      });
    }
    
    // Update configuration
    const updateConfig = {};
    if (enabled !== undefined) updateConfig.enabled = enabled;
    if (deviceUrl) updateConfig.deviceUrl = deviceUrl;
    if (timeout !== undefined) updateConfig.timeout = timeout;
    if (maxRetries !== undefined) updateConfig.maxRetries = maxRetries;
    
    alarmNotificationService.updateConfig(updateConfig);
    
    logger.info('Alarm device configuration updated', updateConfig);
    
    res.json({
      success: true,
      message: 'Alarm device configuration updated',
      data: alarmNotificationService.getConfig()
    });
    
  } catch (error) {
    logger.error(`Error updating alarm device config: ${error.message}`);
    res.status(500).json({
      success: false,
      error: 'Failed to update alarm device configuration'
    });
  }
});

/**
 * Test alarm device connectivity
 */
router.post('/alarm-device/ping', async (req, res) => {
  try {
    const alarmNotificationService = container.resolve('alarmNotificationService');
    
    if (!alarmNotificationService) {
      return res.status(503).json({
        success: false,
        error: 'AlarmNotificationService not available'
      });
    }
    
    const pingResult = await alarmNotificationService.pingAlarmDevice();
    
    if (pingResult.success) {
      res.json({
        success: true,
        message: 'Alarm device is reachable',
        data: pingResult
      });
    } else {
      res.status(503).json({
        success: false,
        message: pingResult.message,
        error: pingResult.error
      });
    }
    
  } catch (error) {
    logger.error(`Error pinging alarm device: ${error.message}`);
    res.status(500).json({
      success: false,
      error: 'Failed to ping alarm device'
    });
  }
});

module.exports = router;