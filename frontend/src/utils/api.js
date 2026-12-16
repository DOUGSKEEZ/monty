// API utility for frontend-backend communication

// Base API URL - hardcoded to work with IP access
// IMPORTANT: This is a direct fix for accessing via IP address
const API_BASE_URL = 'http://192.168.10.15:3001/api';

/**
 * Generic fetch function with error handling
 * @param {string} endpoint - API endpoint to call
 * @param {Object} options - Fetch options
 * @param {boolean} silent - Whether to suppress logging
 * @returns {Promise<Object>} - API response data
 */
async function fetchApi(endpoint, options = {}, silent = false) {
  try {
    const url = `${API_BASE_URL}${endpoint}`;
    if (!silent) {
      console.log(`Making API request to: ${url}`);
    }
    
    const response = await fetch(url, {
      ...options,
      headers: {
        'Content-Type': 'application/json',
        ...options.headers,
      },
    });
    
    if (!silent) {
      console.log(`Received response from ${url}:`, response.status);
    }

    // Parse JSON response
    const data = await response.json();

    // Check if the response was not successful
    if (!response.ok) {
      throw new Error(data.error || `API error: ${response.status}`);
    }

    return data;
  } catch (error) {
    if (!silent) {
      console.error(`API Error (${endpoint}):`, error);
    }
    throw error;
  }
}

// Weather API endpoints
export const weatherApi = {
  /**
   * Get current weather
   * @param {boolean} refresh - Force refresh from API instead of cache
   * @returns {Promise<Object>} - Weather data
   */
  getCurrent: (refresh = false) => 
    fetchApi(`/weather/current${refresh ? '?refresh=true' : ''}`),
  
  /**
   * Get weather forecast
   * @param {boolean} refresh - Force refresh from API instead of cache
   * @returns {Promise<Object>} - Forecast data
   */
  getForecast: (refresh = false) => 
    fetchApi(`/weather/forecast${refresh ? '?refresh=true' : ''}`),
  
  /**
   * Get sunrise and sunset times
   * @param {string} date - Date in YYYY-MM-DD format
   * @returns {Promise<Object>} - Sun times data
   */
  getSunTimes: (date) => 
    fetchApi(`/weather/sun-times${date ? `?date=${date}` : ''}`),
  
  /**
   * Get temperatures from all sources
   * @returns {Promise<Object>} - Temperature data
   */
  getTemperatures: () => 
    fetchApi('/weather/temperatures'),
};

// Shade API endpoints
export const shadesApi = {
  /**
   * Control a single shade
   * @param {number} id - Shade ID
   * @param {string} action - Action (up, down, stop)
   * @returns {Promise<Object>} - Result
   */
  controlShade: (id, action) => 
    fetchApi('/shades/control', {
      method: 'POST',
      body: JSON.stringify({ id, action }),
    }),
  
  /**
   * Trigger a shade scene
   * @param {string} scene - Scene name
   * @returns {Promise<Object>} - Result
   */
  triggerScene: (scene) => 
    fetchApi('/shades/scene', {
      method: 'POST',
      body: JSON.stringify({ scene }),
    }),
  
  /**
   * Get all shades configuration
   * @returns {Promise<Object>} - Shade config data
   */
  getConfig: () => 
    fetchApi('/shades/config'),
};

// Scheduler API endpoints
export const schedulerApi = {
  /**
   * Get scheduler status and next scene times
   * @returns {Promise<Object>} - Scheduler status
   */
  getStatus: () => 
    fetchApi('/scheduler/status'),
  
  /**
   * Get wake up alarm status
   * @returns {Promise<Object>} - Wake up status
   */
  getWakeUpStatus: () => 
    fetchApi('/scheduler/wake-up/status'),
  
  /**
   * Get active schedules
   * @returns {Promise<Object>} - Active schedules
   */
  getSchedules: () => 
    fetchApi('/scheduler/schedules'),
  
  /**
   * Set wake-up time
   * @param {string} time - Time in HH:MM format (24-hour)
   * @param {Object} [sound] - Optional { wake_mode, mp3_track, snooze_minutes, radio_station, pandora_station } for the bedside Pi
   * @returns {Promise<Object>} - Result
   */
  setWakeUpTime: (time, sound = {}) =>
    fetchApi('/scheduler/wake-up', {
      method: 'POST',
      body: JSON.stringify({ time, ...sound }),
    }),

  /**
   * What the bedside alarm Pi can play (relayed by the backend)
   * @returns {Promise<Object>} - { available, modes, mp3Tracks, radioStations, pandoraStations, defaults } or { available: false, reason }
   */
  getWakeupOptions: () =>
    fetchApi('/scheduler/alarm-device/wakeup-options'),

  /**
   * Is the bedside alarm Pi answering? (the backend pings its /api/health; polled, so silent)
   * @returns {Promise<Object>} - { data: { config, connectivity: { success, message }, lastNotificationStatus } }
   */
  getAlarmDeviceStatus: () =>
    fetchApi('/scheduler/alarm-device/status', {}, true),

  /**
   * Disable wake up alarm
   * @returns {Promise<Object>} - Result
   */
  disableWakeUp: () => 
    fetchApi('/scheduler/wake-up', {
      method: 'DELETE',
    }),
  
  /**
   * Force SchedulerService initialization
   * @returns {Promise<Object>} - Result
   */
  initialize: () => 
    fetchApi('/scheduler/initialize', {
      method: 'POST',
    }),
  
  /**
   * Manually trigger a scene
   * @param {string} sceneName - Scene to trigger
   * @returns {Promise<Object>} - Result
   */
  triggerScene: (sceneName) => 
    fetchApi('/scheduler/trigger', {
      method: 'POST',
      body: JSON.stringify({ scene_name: sceneName }),
    }),
  
  /**
   * Trigger a scheduled scene (legacy method)
   * @param {string} sceneName - Scene name
   * @returns {Promise<Object>} - Result
   */
  triggerSchedule: (sceneName) => 
    fetchApi('/scheduler/trigger', {
      method: 'POST',
      body: JSON.stringify({ scene_name: sceneName }),
    }),

  /**
   * Get complete scheduler configuration
   * @returns {Promise<Object>} - Scheduler configuration
   */
  getConfig: () => 
    fetchApi('/scheduler/config'),

  /**
   * Update scene timing settings
   * @param {Object} settings - Scene timing settings
   * @returns {Promise<Object>} - Result
   */
  updateScenes: (settings) => 
    fetchApi('/scheduler/scenes', {
      method: 'PUT',
      body: JSON.stringify(settings),
    }),

  /**
   * Update wake up settings
   * @param {Object} settings - Wake up settings
   * @returns {Promise<Object>} - Result
   */
  updateWakeUp: (settings) => 
    fetchApi('/scheduler/wake-up', {
      method: 'PUT',
      body: JSON.stringify(settings),
    }),

  /**
   * Update music integration settings
   * @param {Object} settings - Music settings
   * @returns {Promise<Object>} - Result
   */
  updateMusic: (settings) =>
    fetchApi('/scheduler/music', {
      method: 'PUT',
      body: JSON.stringify(settings),
    }),

  /**
   * Update skip solar shades setting for today
   * @param {boolean} skipSolarToday - Whether to skip solar shades
   * @returns {Promise<Object>} - Result
   */
  updateSkipSolar: (skipSolarToday) =>
    fetchApi('/scheduler/skip-solar', {
      method: 'PUT',
      body: JSON.stringify({ skip_solar_today: skipSolarToday }),
    }),

  /**
   * Update solar-shade sun-tracking settings (enable, thresholds, horizon profile)
   * @param {Object} settings - { enabled?, trigger_azimuth_deg?, viewing_lead_degrees?,
   *                              default_ridge_altitude_deg?, horizon_profile?, delete_azimuth? }
   * @returns {Promise<Object>} - Result with updated solar_shades block
   */
  updateSolarShades: (settings) =>
    fetchApi('/scheduler/solar-shades', {
      method: 'PUT',
      body: JSON.stringify(settings),
    }),

  /**
   * Record a horizon-profile calibration point from an observation
   * @param {Object} body - { state: 'gone'|'still_up', timestamp? }
   * @returns {Promise<Object>} - Result with recorded point + updated profile
   */
  calibrateRidge: (body) =>
    fetchApi('/scheduler/calibrate-ridge', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  /**
   * Read-only sun track + computed lower/raise times for a day (powers the graph)
   * @param {Object} [params] - { date?, trigger_azimuth_deg?, viewing_lead_degrees? }
   * @returns {Promise<Object>} - Preview data
   */
  getSolarPreview: (params = {}) => {
    const qs = new URLSearchParams(
      Object.entries(params).filter(([, v]) => v !== undefined && v !== null)
    ).toString();
    return fetchApi(`/scheduler/solar-preview${qs ? `?${qs}` : ''}`);
  },

  /**
   * Test a scene manually
   * @param {string} sceneName - Scene name to test
   * @returns {Promise<Object>} - Result
   */
  testScene: (sceneName) =>
    fetchApi(`/scheduler/test/${sceneName}`, {
      method: 'POST',
    }),

  /**
   * Weather Interventions: overcast-governor state + recent decision history
   * @param {number} days - How many days of history to return
   * @returns {Promise<Object>} - { enabled, today, history }
   */
  getInterventions: (days = 7) =>
    fetchApi(`/scheduler/interventions?days=${days}`, {}, true),
};

// Bluetooth API endpoints
export const bluetoothApi = {
  /**
   * Get Bluetooth connection status
   * @param {boolean} silent - Whether to suppress logging
   * @returns {Promise<Object>} - Bluetooth status
   */
  getStatus: (silent = false) => 
    fetchApi(`/bluetooth/status${silent ? '?silent=true' : ''}`, {}, silent),
  
  /**
   * Initialize Bluetooth subsystems
   * @returns {Promise<Object>} - Result
   */
  initialize: () => 
    fetchApi('/bluetooth/init', {
      method: 'POST',
    }),
  
  /**
   * Connect to Bluetooth speaker
   * @param {boolean} forceWakeup - Whether to force wakeup sequence
   * @returns {Promise<Object>} - Result
   */
  connect: (forceWakeup = false) => 
    fetchApi('/bluetooth/connect', {
      method: 'POST',
      body: JSON.stringify({ forceWakeup }),
    }),
  
  /**
   * Disconnect from Bluetooth speaker
   * @returns {Promise<Object>} - Result
   */
  disconnect: () => 
    fetchApi('/bluetooth/disconnect', {
      method: 'POST',
    }),
  
  /**
   * Wake up Bluetooth speaker without connecting
   * @returns {Promise<Object>} - Result
   */
  wakeup: () => 
    fetchApi('/bluetooth/wakeup', {
      method: 'POST',
    }),
  
  /**
   * Get Bluetooth diagnostics
   * @returns {Promise<Object>} - Diagnostic information
   */
  getDiagnostics: () =>
    fetchApi('/bluetooth/diagnostics'),

  /**
   * Get link health: recent aptX -> SBC fallbacks
   * @returns {Promise<Object>} - { success, monitoring, current, events }
   */
  getLinkHealth: () =>
    fetchApi('/bluetooth/link-health', {}, true),

  /**
   * Get the "keep Bluetooth connected" preference
   * @returns {Promise<Object>} - { success, keepConnected }
   */
  getKeepConnected: () =>
    fetchApi('/bluetooth/keep-connected'),

  /**
   * Set the "keep Bluetooth connected" preference
   * @param {boolean} enabled
   * @returns {Promise<Object>} - { success, keepConnected }
   */
  setKeepConnected: (enabled) =>
    fetchApi('/bluetooth/keep-connected', {
      method: 'POST',
      body: JSON.stringify({ enabled }),
    }),
};

// Music API endpoints (redirected to pianobar for compatibility)
export const musicApi = {
  /**
   * Get music player status (redirected to pianobar)
   * @param {boolean} silent - Whether to suppress logging
   * @returns {Promise<Object>} - Music status
   */
  getStatus: (silent = false) => 
    fetchApi(`/pianobar/status${silent ? '?silent=true' : ''}`, {}, silent),
  
  /**
   * Get available stations (redirected to pianobar)
   * @param {boolean} silent - Whether to suppress logging
   * @returns {Promise<Object>} - Stations list
   */
  getStations: (silent = false) => 
    fetchApi(`/pianobar/stations${silent ? '?silent=true' : ''}`, {}, silent),
  
  /**
   * Control the music player with unified endpoint (mapped to pianobar actions)
   * @param {string} action - Action to perform (start, stop, play, pause, next, etc.)
   * @param {Object} options - Additional options for the action
   * @param {boolean} silent - Whether to suppress logging
   * @returns {Promise<Object>} - Result
   */
  controlMusic: (action, _options = {}, silent = false) => {
    // Map legacy actions to pianobar endpoints
    switch(action) {
      case 'start':
        return fetchApi('/pianobar/start', { method: 'POST' }, silent);
      case 'stop':
        return fetchApi('/pianobar/stop', { method: 'POST' }, silent);
      case 'play':
        return fetchApi('/pianobar/play', { method: 'POST' }, silent);
      case 'pause':
        return fetchApi('/pianobar/pause', { method: 'POST' }, silent);
      case 'next':
        return fetchApi('/pianobar/next', { method: 'POST' }, silent);
      case 'love':
        return fetchApi('/pianobar/love', { method: 'POST' }, silent);
      default:
        return fetchApi('/pianobar/command', {
          method: 'POST',
          body: JSON.stringify({ command: action }),
        }, silent);
    }
  },
  
  // Legacy methods - redirected to pianobar for compatibility
  /**
   * Send control command to music player (legacy method - redirected to pianobar)
   * @param {string} command - Control command
   * @param {boolean} silent - Whether to suppress logging
   * @returns {Promise<Object>} - Result
   */
  sendCommand: (command, silent = false) => 
    fetchApi('/pianobar/command', {
      method: 'POST',
      body: JSON.stringify({ command }),
    }, silent),
  
  /**
   * Connect to Bluetooth speaker (legacy method - use bluetoothApi instead)
   * @returns {Promise<Object>} - Result
   */
  connectBluetooth: () => 
    fetchApi('/bluetooth/connect', { method: 'POST' }),
  
  /**
   * Disconnect from Bluetooth speaker (legacy method - use bluetoothApi instead)
   * @returns {Promise<Object>} - Result
   */
  disconnectBluetooth: () => 
    fetchApi('/bluetooth/disconnect', { method: 'POST' }),
};

// Pianobar API endpoints
export const pianobarApi = {
  /**
   * Initialize pianobar service
   * @returns {Promise<Object>} - Result
   */
  initialize: () => 
    fetchApi('/pianobar/initialize', {
      method: 'POST',
    }),
  
  /**
   * Get current pianobar status
   * @param {boolean} silent - Whether to suppress logging
   * @returns {Promise<Object>} - Pianobar status
   */
  getStatus: (silent = false) => 
    fetchApi(`/pianobar/status${silent ? '?silent=true' : ''}`, {}, silent),
  
  /**
   * Start pianobar
   * @param {boolean} silent - Whether to suppress logging
   * @returns {Promise<Object>} - Result
   */
  start: (silent = false) => 
    fetchApi('/pianobar/start', {
      method: 'POST',
    }, silent),
  
  /**
   * Stop pianobar
   * @param {boolean} silent - Whether to suppress logging
   * @returns {Promise<Object>} - Result
   */
  stop: (silent = false) => 
    fetchApi('/pianobar/stop', {
      method: 'POST',
    }, silent),
  
  /**
   * Play or resume pianobar
   * @returns {Promise<Object>} - Result
   */
  play: () => 
    fetchApi('/pianobar/play', {
      method: 'POST',
    }),
  
  /**
   * Pause pianobar
   * @returns {Promise<Object>} - Result
   */
  pause: () => 
    fetchApi('/pianobar/pause', {
      method: 'POST',
    }),
  
  /**
   * Skip to next song
   * @returns {Promise<Object>} - Result
   */
  next: () => 
    fetchApi('/pianobar/next', {
      method: 'POST',
    }),
  
  /**
   * Love the current song
   * @returns {Promise<Object>} - Result
   */
  love: () => 
    fetchApi('/pianobar/love', {
      method: 'POST',
    }),
  
  /**
   * Get available stations
   * @param {boolean} silent - Whether to suppress logging
   * @returns {Promise<Object>} - Stations list
   */
  getStations: (silent = false) => 
    fetchApi(`/pianobar/stations${silent ? '?silent=true' : ''}`, {}, silent),
  
  /**
   * Select a station by ID
   * @param {string} stationId - Station ID
   * @returns {Promise<Object>} - Result
   */
  selectStation: (stationId) => 
    fetchApi('/pianobar/select-station', {
      method: 'POST',
      body: JSON.stringify({ stationId }),
    }),

  /**
   * The station Pianobar plays first when it starts, and which stations' IDs
   * Monty knows (only those can be made the default)
   * @returns {Promise<Object>} - { id, name, known }
   */
  getDefaultStation: () =>
    fetchApi('/pianobar/default-station', {}, true),

  /**
   * Make a station the one Pianobar plays first, from its next start
   * @param {string} name - Station name, as in the station list
   * @returns {Promise<Object>} - { id, name }; throws with the reason if Monty doesn't know its ID
   */
  setDefaultStation: (name) =>
    fetchApi('/pianobar/default-station', {
      method: 'POST',
      body: JSON.stringify({ name }),
    }),
  
  /**
   * Send a raw command to pianobar
   * @param {string} command - Command to send
   * @returns {Promise<Object>} - Result
   */
  sendCommand: (command) => 
    fetchApi('/pianobar/command', {
      method: 'POST',
      body: JSON.stringify({ command }),
    }),
  
  /**
   * 🚨 NUCLEAR OPTION: Force kill all pianobar processes
   * @returns {Promise<Object>} - Result
   */
  kill: () =>
    fetchApi('/pianobar/kill', {
      method: 'POST',
    }),
};

// Jukebox API endpoints (YouTube streaming + local music library)
export const jukeboxApi = {
  // ============================================
  // SEARCH
  // ============================================

  /**
   * Search YouTube for tracks
   * @param {string} query - Search query
   * @param {number} offset - Pagination offset (default 0)
   * @returns {Promise<Object>} - Search results with parsed artist/title
   */
  search: (query, offset = 0) =>
    fetchApi(`/jukebox/search?q=${encodeURIComponent(query)}&offset=${offset}`),

  // ============================================
  // PLAYBACK
  // ============================================

  /**
   * Play a YouTube video by ID (resolves URL fresh, never cached)
   * @param {string} youtubeId - YouTube video ID
   * @param {Object} metadata - Optional track metadata from search results
   * @param {string} metadata.title - Track title (avoids "Unknown" in NowPlaying)
   * @param {string} metadata.artist - Artist name (from parsedArtist)
   * @param {number} metadata.duration - Duration in seconds
   * @returns {Promise<Object>} - Result
   */
  playYouTube: (youtubeId, metadata = {}) =>
    fetchApi('/jukebox/play-youtube', {
      method: 'POST',
      body: JSON.stringify({ youtubeId, ...metadata }),
    }),

  /**
   * Play a local library track by filepath
   * @param {string} filepath - Path to local file (relative to ~/Music)
   * @returns {Promise<Object>} - Result
   */
  playLocal: (filepath) =>
    fetchApi('/jukebox/play-local', {
      method: 'POST',
      body: JSON.stringify({ filepath }),
    }),

  /**
   * Resume playback (after pause)
   * @returns {Promise<Object>} - Result
   */
  play: () =>
    fetchApi('/jukebox/play', {
      method: 'POST',
    }),

  /**
   * Pause playback
   * @returns {Promise<Object>} - Result
   */
  pause: () =>
    fetchApi('/jukebox/pause', {
      method: 'POST',
    }),

  /**
   * Stop playback (clears track, releases AudioBroker)
   * @returns {Promise<Object>} - Result
   */
  stop: () =>
    fetchApi('/jukebox/stop', {
      method: 'POST',
    }),

  /**
   * Seek forward or backward in current track
   * @param {number} seconds - Positive for forward, negative for backward
   * @returns {Promise<Object>} - Result
   */
  seek: (seconds) =>
    fetchApi('/jukebox/seek', {
      method: 'POST',
      body: JSON.stringify({ seconds }),
    }),

  /**
   * Skip to next track in queue (or stop if queue empty)
   * @returns {Promise<Object>} - Result
   */
  next: () =>
    fetchApi('/jukebox/next', {
      method: 'POST',
    }),

  // ============================================
  // STATUS
  // ============================================

  /**
   * Get current jukebox status (track info, playing state, queue)
   * @param {boolean} silent - Whether to suppress logging
   * @returns {Promise<Object>} - Jukebox status
   */
  getStatus: (silent = false) =>
    fetchApi('/jukebox/status', {}, silent),

  /**
   * Get installed vs latest yt-dlp version for the Jukebox status line.
   * @returns {Promise<Object>} - { installed, latest, upToDate, checkedAt }
   */
  getYtDlpVersion: () =>
    fetchApi('/jukebox/yt-dlp-version'),

  // ============================================
  // LIBRARY
  // ============================================

  /**
   * Get all tracks in the local music library (~Music/)
   * @returns {Promise<Object>} - Library tracks array
   */
  getLibrary: () =>
    fetchApi('/jukebox/library'),

  /**
   * Save a YouTube track to the local library
   * @param {string} youtubeId - YouTube video ID
   * @param {string} artist - Artist name (user-editable)
   * @param {string} title - Track title (user-editable)
   * @returns {Promise<Object>} - Result (save is async, watch for WebSocket save-complete)
   */
  saveTrack: (youtubeId, artist, title) =>
    fetchApi('/jukebox/save', {
      method: 'POST',
      body: JSON.stringify({ youtubeId, artist, title }),
    }),

  /**
   * Delete a track from the local library
   * @param {string} filename - Filename to delete (e.g., "Artist - Title.mp3")
   * @returns {Promise<Object>} - Result
   */
  deleteTrack: (filename) =>
    fetchApi(`/jukebox/library/${encodeURIComponent(filename)}`, {
      method: 'DELETE',
    }),

  // ============================================
  // QUEUE
  // ============================================

  /**
   * Get current queue state (onDeck, inTheHole)
   * @returns {Promise<Object>} - Queue state
   */
  getQueue: () =>
    fetchApi('/jukebox/queue'),

  /**
   * Add a library track to the queue
   * @param {string} filepath - Path to local file
   * @returns {Promise<Object>} - Result
   */
  addToQueue: (filepath) =>
    fetchApi('/jukebox/queue', {
      method: 'POST',
      body: JSON.stringify({ filepath }),
    }),

  /**
   * Remove a track from a queue slot
   * @param {string} slot - Queue slot ('onDeck' | 'inTheHole')
   * @returns {Promise<Object>} - Result
   */
  removeFromQueue: (slot) =>
    fetchApi(`/jukebox/queue/${encodeURIComponent(slot)}`, {
      method: 'DELETE',
    }),

  /**
   * 🚨 NUCLEAR OPTION: Force kill all mpv processes and reset jukebox state
   * @returns {Promise<Object>} - Result with processesKilled count
   */
  kill: () =>
    fetchApi('/jukebox/kill', {
      method: 'POST',
    }),
};

// Config API endpoints
export const configApi = {
  /**
   * Get configuration value
   * @param {string} key - Config key
   * @returns {Promise<Object>} - Config value
   */
  get: (key) => 
    fetchApi(`/config?key=${encodeURIComponent(key)}`),
  
  /**
   * Set configuration value
   * @param {string} key - Config key
   * @param {any} value - Config value
   * @returns {Promise<Object>} - Result
   */
  set: (key, value) => 
    fetchApi('/config', {
      method: 'POST',
      body: JSON.stringify({ key, value }),
    }),

  /**
   * Get away periods configuration
   * @returns {Promise<Object>} - Away periods data
   */
  getAwayPeriods: () => 
    fetchApi('/config/homeStatus.awayPeriods'),

  /**
   * Add a new away period
   * @param {string} startDate - Start date in YYYY-MM-DD format
   * @param {string} endDate - End date in YYYY-MM-DD format
   * @returns {Promise<Object>} - Result
   */
  addAwayPeriod: (startDate, endDate) => 
    fetchApi('/config/away-periods', {
      method: 'POST',
      body: JSON.stringify({ startDate, endDate }),
    }),

  /**
   * Remove an away period by index
   * @param {number} index - Index of the period to remove
   * @returns {Promise<Object>} - Result
   */
  removeAwayPeriod: (index) => 
    fetchApi(`/config/away-periods/${index}`, {
      method: 'DELETE',
    }),
};

// State API endpoints for persistent state management
export const stateApi = {
  /**
   * Get current application state
   * @returns {Promise<Object>} - Application state
   */
  getState: () => 
    fetchApi('/state'),
  
  /**
   * Update specific state key
   * @param {string} key - State key (e.g., 'currentSong')
   * @param {any} value - State value
   * @returns {Promise<Object>} - Result
   */
  updateKey: (key, value) => 
    fetchApi(`/state/${encodeURIComponent(key)}`, {
      method: 'PUT',
      body: JSON.stringify({ value }),
    }),
  
  /**
   * Bulk update multiple state keys
   * @param {Object} updates - Object with key-value pairs to update
   * @returns {Promise<Object>} - Result
   */
  updateState: (updates) => 
    fetchApi('/state', {
      method: 'PUT',
      body: JSON.stringify(updates),
    }),
};

// ShadeCommander API configuration with fallback
console.log('Environment variable REACT_APP_SHADECOMMANDER_URL:', import.meta.env.REACT_APP_SHADECOMMANDER_URL);
const SHADECOMMANDER_URL = import.meta.env.REACT_APP_SHADECOMMANDER_URL || 'http://192.168.10.15:8000';
console.log('Final SHADECOMMANDER_URL:', SHADECOMMANDER_URL);

// Direct ShadeCommander API calls (FastAPI external service)
export const controlShadeCommander = async (shadeId, action) => {
  console.log(`Using ShadeCommander URL: ${SHADECOMMANDER_URL}`);
  const response = await fetch(`${SHADECOMMANDER_URL}/shades/${shadeId}/command`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ action })
  });
  
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }
  
  return response.json();
};

export const checkShadeCommanderHealth = async () => {
  const response = await fetch(`${SHADECOMMANDER_URL}/health`);
  return response.json();
};

export const triggerShadeCommanderScene = async (sceneName) => {
  console.log(`Triggering scene: ${sceneName} via ShadeCommander`);
  const response = await fetch(`${SHADECOMMANDER_URL}/scenes/${sceneName}/execute`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    }
  });
  
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }
  
  return response.json();
};


// Cameras API — read-only proxy to the private camera stack (see backend/src/routes/cameras.js).
// Media (thumbnails, HLS, live websocket) are plain URLs used by <img>, hls.js and
// <video-stream>, so this also exposes URL builders on the same API base.
export const camerasApi = {
  /** Camera list + Frigate UI base URL (for "Open in Frigate" deep links) */
  list: () => fetchApi('/cameras', {}, true),

  /**
   * One page of events (newest first). Pass `before` (a start_time) to page back.
   * @param {{before?: number, severity?: 'alert'|'detection'}} opts
   */
  events: ({ before, severity } = {}) => {
    const q = new URLSearchParams();
    if (before) q.set('before', before);
    if (severity) q.set('severity', severity);
    return fetchApi(`/cameras/events${q.toString() ? `?${q}` : ''}`, {}, true);
  },

  /** Last battery level Wyze reported for a battery ("wake") camera; fresh=true skips the backend cache */
  battery: (camId, fresh = false) =>
    fetchApi(`/cameras/battery/${encodeURIComponent(camId)}${fresh ? '?fresh=1' : ''}`, {}, true),

  thumbUrl: (ev) => `${API_BASE_URL}/cameras/events/${ev.camera}/${ev.id}/thumb.webp`,
  clipUrl: (ev) => `${API_BASE_URL}/cameras/events/${ev.id}/clip.mp4`,
  /** Frigate HLS VOD playlist for an event, padded 5 s either side like Frigate's UI */
  vodUrl: (ev) => {
    const start = Math.floor(ev.start_time) - 5;
    const end = Math.ceil(ev.end_time || Date.now() / 1000) + 5;
    return `${API_BASE_URL}/cameras/vod/${ev.camera}/start/${start}/end/${end}/master.m3u8`;
  },
  /** CAMERA-HEALTH (temporary): Frigate cameras with no video for 5+ min */
  health: () => fetchApi('/cameras/health', {}, true),

  /** go2rtc live-video websocket (MSE/WebRTC signalling) for <video-stream> */
  liveUrl: (camId) => `${API_BASE_URL.replace(/^http/, 'ws')}/cameras/ws?src=${encodeURIComponent(camId)}`,
};

// Smart plugs (the LED trees); see backend/src/routes/plugs.js
export const plugsApi = {
  /** Every configured plug: { id, name, reachable, on, watts, lastAction } */
  list: () => fetchApi('/plugs', {}, true),
  on: (id) => fetchApi(`/plugs/${encodeURIComponent(id)}/on`, { method: 'POST' }, true),
  off: (id) => fetchApi(`/plugs/${encodeURIComponent(id)}/off`, { method: 'POST' }, true),
};

// Export fetchApi for direct usage
export { fetchApi };
