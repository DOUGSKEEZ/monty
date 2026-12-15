/**
 * BluetoothService - Handles Bluetooth connectivity for speakers
 * 
 * This service provides an abstraction over the bt-connect.sh script
 * to manage Bluetooth speaker connectivity. It separates Bluetooth
 * functionality from music playback concerns.
 */

const { exec, spawn } = require('child_process');
const util = require('util');
const execPromise = util.promisify(exec);
const IBluetoothService = require('../interfaces/IBluetoothService');
const logger = require('../utils/logger').getModuleLogger('bluetooth-service');
const prometheusMetrics = require('./PrometheusMetricsService');
const BluetoothLinkMonitor = require('./BluetoothLinkMonitor');
const BluetoothLinkRecovery = require('./BluetoothLinkRecovery');
const BluetoothLinkState = require('./BluetoothLinkState');

// How long bt-connect.sh keeps paging the speaker (it gets the number as BT_CONNECT_BUDGET).
// 40 s = about when Doug's original script gave up. Audio that is up at that point gets
// 10 s more to prove it holds, so we stop the script 15 s after the budget: it always
// gets to exit with a code and its trace.
const CONNECT_BUDGET_S = 40;

class BluetoothService extends IBluetoothService {
  constructor(configManager, retryHelper, circuitBreaker, serviceRegistry, serviceWatchdog) {
    super();
    this.configManager = configManager;
    this.retryHelper = retryHelper;
    this.circuitBreaker = circuitBreaker;
    this.serviceRegistry = serviceRegistry;
    this.serviceWatchdog = serviceWatchdog;

    // Configuration
    this.bluetoothScript = '/usr/local/bin/bt-connect.sh';
    this.bluetoothDevice = this.configManager.get('music.bluetoothDevice', '54:B7:E5:87:7B:73');
    this.bluetoothDeviceName = this.configManager.get('music.bluetoothDeviceName', 'Klipsch The Fives');
    
    // State
    this.isConnected = false;
    this.isAudioReady = false;
    this.lastConnectionAttempt = 0;
    this.connectionInProgress = false;
    
    // Auto-disconnect timer state
    this.autoDisconnectTimer = null;
    this.autoDisconnectDelay = 5 * 60 * 1000; // 5 minutes in milliseconds
    this.pianobarIsRunning = false;

    // Keepalive: continuous silent stream to keep the speaker out of hardware auto-standby
    this.keepaliveProcess = null;
    this.keepaliveSupervisor = null;
    this.keepaliveSupervisorIntervalMs = 30 * 1000;

    // Link recovery: unsticks a reversed/silent speaker link (swap direction, then restart bluetoothd)
    this.linkRecovery = new BluetoothLinkRecovery({
      deviceMac: this.bluetoothDevice,
      adapterMac: this.configManager.get('music.bluetoothAdapterMac', 'E0:D3:62:EA:29:10'),
      connect: () => this.connect(false, { fromRecovery: true }),
      hasSink: async () => ((await this._resolveBluezSink()) || '').includes(this.bluetoothDevice.replace(/:/g, '_')),
      recordEvent: (event) => this.linkMonitor.recordEvent(event),
      onRunningChange: () => this.linkState.refresh()
    });

    // Live link state for the UI button (pushed over the Pianobar WebSocket)
    this.linkState = new BluetoothLinkState(this.bluetoothDevice, {
      isConnecting: () => this.connectionInProgress || this.linkRecovery.inProgress
    });

    // Link monitor: falls back from aptX HD to SBC when the link can't keep up,
    // and hands a stuck link (reversed or silent) to the recovery above
    this.linkMonitor = new BluetoothLinkMonitor(this.bluetoothDevice, {
      onStuck: (reason) => { this.linkRecovery.recover(reason, 'auto').catch(() => {}); },
      isBusy: () => this.connectionInProgress || this.linkRecovery.inProgress
    });

    // Register with ServiceRegistry
    this.serviceRegistry.register('BluetoothService', {
      instance: this,
      isCore: false,
      checkHealth: this.healthCheck.bind(this),
    });

    // Register with ServiceWatchdog
    this.serviceWatchdog.registerService('BluetoothService', {
      isCritical: false,
      monitorMemory: false,
      recoveryProcedure: this.recoveryProcedure.bind(this),
    });

    // Mark service as ready
    this.serviceRegistry.setStatus('BluetoothService', 'ready');
    logger.info('BluetoothService registered');

    // Check if we can access the script
    this.checkScriptAccess()
      .then(available => {
        if (available) {
          logger.info(`Bluetooth script found at ${this.bluetoothScript}`);
        } else {
          logger.warn(`Bluetooth script not found at ${this.bluetoothScript} - functionality will be limited`);
        }
      })
      .catch(err => {
        logger.error(`Error checking Bluetooth script: ${err.message}`);
      });

    // If keepConnected was persisted ON, resume the keepalive supervisor on startup
    if (this._keepConnectedEnabled()) {
      this._startKeepaliveSupervisor();
    }

    this.linkMonitor.start();
    this.linkState.start();
  }

  // Every connect start/finish refreshes the live link state (many return paths reset this flag)
  get connectionInProgress() {
    return this._connectionInProgress;
  }

  set connectionInProgress(value) {
    const changed = this._connectionInProgress !== value;
    this._connectionInProgress = value;
    if (changed && this.linkState) this.linkState.refresh();
  }

  /**
   * Live link state { state, since } for the UI (also sent to new WebSocket clients)
   */
  getLinkState() {
    return this.linkState.get();
  }

  /**
   * Check if the bt-connect.sh script is accessible
   * @returns {Promise<boolean>} True if the script is accessible
   */
  async checkScriptAccess() {
    try {
      await execPromise(`test -x ${this.bluetoothScript}`);
      return true;
    } catch (error) {
      return false;
    }
  }

  /**
   * Initialize the Bluetooth service
   */
  async initialize() {
    return this.retryHelper.retryOperation(
      async () => {
        try {
          logger.info('Initializing Bluetooth subsystems...');
          
          const scriptAvailable = await this.checkScriptAccess();
          if (!scriptAvailable) {
            return {
              success: false,
              message: `Bluetooth script not found at ${this.bluetoothScript}`,
              error: 'SCRIPT_NOT_FOUND'
            };
          }

          const { stdout, stderr } = await execPromise(`${this.bluetoothScript} init`);
          
          prometheusMetrics.recordOperation('bluetooth-init', true);
          return {
            success: true,
            message: 'Bluetooth subsystems initialized successfully',
            details: {
              stdout: stdout.trim(),
              device: this.bluetoothDevice,
              deviceName: this.bluetoothDeviceName
            }
          };
        } catch (error) {
          logger.error(`Error initializing Bluetooth: ${error.message}`);
          prometheusMetrics.recordOperation('bluetooth-init', false);
          return {
            success: false,
            message: 'Failed to initialize Bluetooth subsystems',
            error: error.message
          };
        }
      },
      {
        operationName: 'bluetooth-init',
        isCritical: false,
        maxRetries: 2,
        initialDelay: 1000,
        backoffFactor: 2,
      }
    );
  }

  /**
   * Connect to the Bluetooth device
   * @param {boolean} forceWakeup - Whether to force a wake-up sequence
   */
  async connect(forceWakeup = false, { fromRecovery = false } = {}) {
    // Prevent multiple simultaneous connection attempts
    if (this.connectionInProgress) {
      return {
        success: false,
        message: 'Connection already in progress',
        error: 'CONNECTION_IN_PROGRESS'
      };
    }

    // Don't run bt-connect.sh while recovery may be restarting bluetoothd
    if (this.linkRecovery.inProgress && !fromRecovery) {
      return {
        success: false,
        message: 'Monty is resetting Bluetooth - reconnecting in about a minute',
        error: 'RECOVERY_IN_PROGRESS'
      };
    }

    // Prevent rapid connection attempts (minimum 10 seconds between attempts)
    const now = Date.now();
    if (!fromRecovery && now - this.lastConnectionAttempt < 10000) {
      return {
        success: false,
        message: 'Connection attempt too soon after previous attempt',
        error: 'TOO_SOON',
        retryAfter: Math.ceil((this.lastConnectionAttempt + 10000 - now) / 1000)
      };
    }

    this.connectionInProgress = true;
    this.lastConnectionAttempt = now;

    return this.retryHelper.retryOperation(
      async () => {
        try {
          logger.info(`Connecting to Bluetooth device: ${this.bluetoothDeviceName} (${this.bluetoothDevice})`);
          
          const scriptAvailable = await this.checkScriptAccess();
          if (!scriptAvailable) {
            this.connectionInProgress = false;
            return {
              success: false,
              message: `Bluetooth script not found at ${this.bluetoothScript}`,
              error: 'SCRIPT_NOT_FOUND'
            };
          }

          // If force wakeup is specified, run the wakeup command first
          if (forceWakeup) {
            logger.info('Forcing device wake-up sequence before connection');
            await execPromise(`${this.bluetoothScript} wakeup`);
          }

          // The script owns the whole cold start (page, wait, page again until the audio holds)
          const { stdout } = await execPromise(`${this.bluetoothScript} connect`, {
            timeout: (CONNECT_BUDGET_S + 15) * 1000,
            env: { ...process.env, BT_CONNECT_BUDGET: String(CONNECT_BUDGET_S) }
          });

          // Exit 0 = speaker audio ready (see the exit-code contract at the top of bt-connect.sh)
          const success = stdout.includes('Success!') || stdout.includes('ready for playback');

          if (success) {
            // Each cold start's step-by-step trace, for comparing mornings
            logger.info(`Bluetooth connect trace:\n${stdout.trim()}`);
            this.isConnected = true;
            this.isAudioReady = true;
            this.linkRecovery.noteConnected();

            prometheusMetrics.recordOperation('bluetooth-connect', true);
            prometheusMetrics.setServiceHealth('BluetoothService', 'ok');

            this.connectionInProgress = false;
            this._reconcileKeepalive();
            return {
              success: true,
              audioReady: true,
              message: 'Successfully connected to Bluetooth speakers with audio ready',
              details: {
                stdout: stdout.trim(),
                device: this.bluetoothDevice,
                deviceName: this.bluetoothDeviceName,
                connectionTime: Date.now() - now
              }
            };
          } else {
            this.isConnected = false;
            this.isAudioReady = false;
            
            prometheusMetrics.recordOperation('bluetooth-connect', false);
            prometheusMetrics.setServiceHealth('BluetoothService', 'warning');

            this.linkMonitor.leaveLinkAlone();
            this.connectionInProgress = false;
            return {
              success: false,
              message: 'Failed to connect to Bluetooth speakers',
              error: 'CONNECTION_FAILED',
              details: {
                stdout: stdout.trim(),
                device: this.bluetoothDevice,
                deviceName: this.bluetoothDeviceName
              }
            };
          }
        } catch (error) {
          logger.error(`Error connecting to Bluetooth: ${error.message}`);
          // Log stdout and stderr for debugging
          if (error.stdout) {
            logger.error(`Bluetooth connect stdout: ${error.stdout.trim()}`);
          }
          if (error.stderr) {
            logger.error(`Bluetooth connect stderr: ${error.stderr.trim()}`);
          }

          prometheusMetrics.recordOperation('bluetooth-connect', false);
          prometheusMetrics.setServiceHealth('BluetoothService', 'error');

          // The script already tried everything it knows for the whole budget, so
          // Monty reports the result and does not retry on its own, here or from the
          // link monitor (a retry once said "Music should be back" while nothing was
          // playing).
          this.linkMonitor.leaveLinkAlone();
          this.connectionInProgress = false;

          // bt-connect.sh exit-code contract
          // 2 = the speakers answered but their audio never held
          // 1 = the speakers never answered (off, not on Bluetooth, out of range)
          // 3 = Monty's USB Bluetooth dongle is missing/off, or the speaker isn't paired with it
          if (error.code === 2) {
            return {
              success: false,
              message: 'The speakers woke up but their audio never held - try Connect again',
              error: 'AUDIO_NOT_SETTLED',
              details: { stdout: error.stdout?.trim() || '' }
            };
          }
          if (error.code === 3) {
            return {
              success: false,
              message: "Monty's USB Bluetooth adapter isn't ready - is it plugged in?",
              error: 'ADAPTER_NOT_READY',
              details: { stdout: error.stdout?.trim() || '' }
            };
          }
          if (error.code === 1) {
            return {
              success: false,
              message: 'Could not reach the speakers - are they on and set to Bluetooth?',
              error: 'SPEAKER_UNREACHABLE',
              details: { stdout: error.stdout?.trim() || '' }
            };
          }

          return {
            success: false,
            message: 'Error connecting to Bluetooth speakers',
            error: error.message,
            details: {
              stdout: error.stdout?.trim() || '',
              stderr: error.stderr?.trim() || ''
            }
          };
        }
      },
      {
        operationName: 'bluetooth-connect',
        isCritical: false,
        maxRetries: 1, // Don't retry, as the script already has retry logic
        initialDelay: 1000,
        backoffFactor: 2,
      }
    );
  }

  /**
   * Disconnect from the Bluetooth device
   */
  async disconnect() {
    // A disconnect mid-connect makes bt-connect.sh fail with exit 2, which the
    // stuck-link recovery would then "fix" by reconnecting - refuse it instead
    if (this.connectionInProgress || this.linkRecovery.inProgress) {
      return {
        success: false,
        message: 'Bluetooth is still connecting - try again in a moment',
        error: 'CONNECTION_IN_PROGRESS'
      };
    }

    return this.retryHelper.retryOperation(
      async () => {
        try {
          logger.info('Disconnecting from Bluetooth speakers...');
          this._stopKeepalive();

          const scriptAvailable = await this.checkScriptAccess();
          if (!scriptAvailable) {
            return {
              success: false,
              message: `Bluetooth script not found at ${this.bluetoothScript}`,
              error: 'SCRIPT_NOT_FOUND'
            };
          }

          const { stdout, stderr } = await execPromise(`${this.bluetoothScript} disconnect`, { timeout: 15000 });
          
          this.isConnected = false;
          this.isAudioReady = false;
          
          prometheusMetrics.recordOperation('bluetooth-disconnect', true);
          
          return {
            success: true,
            message: 'Disconnected from Bluetooth speakers',
            details: {
              stdout: stdout.trim(),
              device: this.bluetoothDevice,
              deviceName: this.bluetoothDeviceName
            }
          };
        } catch (error) {
          logger.error(`Error disconnecting from Bluetooth: ${error.message}`);
          prometheusMetrics.recordOperation('bluetooth-disconnect', false);
          
          return {
            success: false,
            message: 'Failed to disconnect from Bluetooth speakers',
            error: error.message
          };
        }
      },
      {
        operationName: 'bluetooth-disconnect',
        isCritical: false,
        maxRetries: 2,
        initialDelay: 1000,
        backoffFactor: 2,
      }
    );
  }

  /**
   * Get the current Bluetooth connection status
   */
  async getStatus() {
    return this.retryHelper.retryOperation(
      async () => {
        try {
          logger.debug('Checking Bluetooth connection status...');
          
          const scriptAvailable = await this.checkScriptAccess();
          if (!scriptAvailable) {
            return {
              success: true,
              isConnected: false,
              isAudioReady: false,
              message: 'Bluetooth script not available',
              details: {
                scriptAvailable: false,
                scriptPath: this.bluetoothScript,
                device: this.bluetoothDevice,
                deviceName: this.bluetoothDeviceName
              }
            };
          }

          const { stdout, stderr, exitCode } = await execPromise(`${this.bluetoothScript} status || echo "Exit code: $?"`);
          
          // Parse the status output
          const connected = stdout.includes('Speakers are connected');
          const audioSinkExists = stdout.includes('Audio sink exists');
          const audioReady = stdout.includes('ready for playback');
          
          // Update internal state
          this.isConnected = connected;
          this.isAudioReady = audioReady;
          
          prometheusMetrics.recordOperation('bluetooth-status', true);
          prometheusMetrics.setServiceHealth('BluetoothService', connected ? 'ok' : 'warning');
          
          return {
            success: true,
            isConnected: connected,
            isAudioReady: audioReady,
            audioSinkExists: audioSinkExists,
            linkState: this.linkState.get().state,
            message: connected ? 
              (audioReady ? 'Connected to Bluetooth speakers with audio ready' : 'Connected to Bluetooth speakers but audio not fully ready') : 
              'Not connected to Bluetooth speakers',
            details: {
              stdout: stdout.trim(),
              device: this.bluetoothDevice,
              deviceName: this.bluetoothDeviceName,
              connectionInProgress: this.connectionInProgress,
              lastConnectionAttempt: this.lastConnectionAttempt,
              pianobarIsRunning: this.pianobarIsRunning,
              autoDisconnectPending: this.autoDisconnectTimer !== null,
              autoDisconnectDelayMinutes: this.autoDisconnectDelay / 1000 / 60,
              keepConnected: this._keepConnectedEnabled(),
              keepaliveActive: this.keepaliveProcess !== null
            }
          };
        } catch (error) {
          logger.error(`Error checking Bluetooth status: ${error.message}`);
          prometheusMetrics.recordOperation('bluetooth-status', false);
          
          return {
            success: true, // Still return success to avoid API errors
            isConnected: this.isConnected,
            isAudioReady: this.isAudioReady,
            error: error.message,
            message: 'Error checking Bluetooth status',
            details: {
              device: this.bluetoothDevice,
              deviceName: this.bluetoothDeviceName,
              connectionInProgress: this.connectionInProgress,
              lastConnectionAttempt: this.lastConnectionAttempt
            }
          };
        }
      },
      {
        operationName: 'bluetooth-status',
        isCritical: false,
        maxRetries: 1,
        initialDelay: 500,
        backoffFactor: 2,
      }
    );
  }

  /**
   * Wake up the Bluetooth device without full connection
   */
  async wakeup() {
    return this.retryHelper.retryOperation(
      async () => {
        try {
          logger.info('Attempting to wake up Bluetooth speakers...');
          
          const scriptAvailable = await this.checkScriptAccess();
          if (!scriptAvailable) {
            return {
              success: false,
              message: `Bluetooth script not found at ${this.bluetoothScript}`,
              error: 'SCRIPT_NOT_FOUND'
            };
          }

          const { stdout, stderr } = await execPromise(`${this.bluetoothScript} wakeup`, { timeout: 30000 });
          
          prometheusMetrics.recordOperation('bluetooth-wakeup', true);
          
          return {
            success: true,
            message: 'Wake-up sequence completed',
            details: {
              stdout: stdout.trim(),
              device: this.bluetoothDevice,
              deviceName: this.bluetoothDeviceName
            }
          };
        } catch (error) {
          logger.error(`Error waking up Bluetooth device: ${error.message}`);
          prometheusMetrics.recordOperation('bluetooth-wakeup', false);
          
          return {
            success: false,
            message: 'Failed to wake up Bluetooth device',
            error: error.message
          };
        }
      },
      {
        operationName: 'bluetooth-wakeup',
        isCritical: false,
        maxRetries: 1,
        initialDelay: 1000,
        backoffFactor: 2,
      }
    );
  }

  /**
   * Get RSSI (Received Signal Strength Indicator) for the connected Bluetooth device
   * @returns {Promise<Object>} RSSI value in dBm or null if not connected
   */
  async getRSSI() {
    try {
      const { stdout, stderr } = await execPromise(`hcitool rssi ${this.bluetoothDevice}`, { timeout: 5000 });

      // Parse the output
      // Connected: "RSSI return value: -58"
      // Not connected: "Not connected."

      if (stdout.includes('Not connected')) {
        return {
          success: true,
          rssi: null,
          connected: false,
          message: 'Bluetooth device not connected'
        };
      }

      // Parse RSSI value from output
      const match = stdout.match(/RSSI return value:\s*(-?\d+)/);
      if (match) {
        const rssi = parseInt(match[1], 10);
        const codec = await this.linkMonitor.readCodec();

        prometheusMetrics.recordOperation('bluetooth-rssi', true);

        return {
          success: true,
          rssi: rssi,
          connected: true,
          codec,
          message: `RSSI: ${rssi} dBm`
        };
      }

      // Unexpected output format
      logger.warn(`Unexpected hcitool rssi output: ${stdout}`);
      return {
        success: false,
        rssi: null,
        connected: false,
        message: 'Unable to parse RSSI value',
        details: { stdout: stdout.trim() }
      };
    } catch (error) {
      logger.debug(`Error getting Bluetooth RSSI: ${error.message}`);
      prometheusMetrics.recordOperation('bluetooth-rssi', false);

      return {
        success: false,
        rssi: null,
        connected: false,
        message: 'Failed to get RSSI',
        error: error.message
      };
    }
  }

  /**
   * Get diagnostic information about the Bluetooth system
   */
  async getDiagnostics() {
    return this.retryHelper.retryOperation(
      async () => {
        try {
          logger.info('Getting Bluetooth diagnostics...');
          
          const scriptAvailable = await this.checkScriptAccess();
          if (!scriptAvailable) {
            return {
              success: false,
              message: `Bluetooth script not found at ${this.bluetoothScript}`,
              error: 'SCRIPT_NOT_FOUND'
            };
          }

          const { stdout, stderr } = await execPromise(`${this.bluetoothScript} debug`, { timeout: 15000 });
          
          // Check system-level Bluetooth status
          let btServiceActive = false;
          try {
            const { stdout: btStatus } = await execPromise('systemctl is-active bluetooth');
            btServiceActive = btStatus.trim() === 'active';
          } catch (error) {
            logger.warn(`Error checking Bluetooth service status: ${error.message}`);
          }
          
          // Check for Bluetooth adapters
          let btAdapters = [];
          try {
            const { stdout: adapters } = await execPromise('bluetoothctl list');
            btAdapters = adapters.trim().split('\n').filter(line => line.trim() !== '');
          } catch (error) {
            logger.warn(`Error checking Bluetooth adapters: ${error.message}`);
          }
          
          prometheusMetrics.recordOperation('bluetooth-diagnostics', true);
          
          return {
            success: true,
            message: 'Bluetooth diagnostics retrieved',
            details: {
              stdout: stdout.trim(),
              device: this.bluetoothDevice,
              deviceName: this.bluetoothDeviceName,
              bluetoothServiceActive: btServiceActive,
              bluetoothAdapters: btAdapters,
              isConnected: this.isConnected,
              isAudioReady: this.isAudioReady,
              connectionInProgress: this.connectionInProgress,
              lastConnectionAttempt: this.lastConnectionAttempt
            }
          };
        } catch (error) {
          logger.error(`Error getting Bluetooth diagnostics: ${error.message}`);
          prometheusMetrics.recordOperation('bluetooth-diagnostics', false);
          
          return {
            success: false,
            message: 'Failed to get Bluetooth diagnostics',
            error: error.message
          };
        }
      },
      {
        operationName: 'bluetooth-diagnostics',
        isCritical: false,
        maxRetries: 1,
        initialDelay: 1000,
        backoffFactor: 2,
      }
    );
  }

  /**
   * Health check for the service
   */
  async healthCheck() {
    const startTime = Date.now();
    try {
      // Just check if we can access the script and get status
      const scriptAvailable = await this.checkScriptAccess();
      
      // Check if service is functional
      const status = scriptAvailable ? 'ok' : 'warning';
      prometheusMetrics.setServiceHealth('BluetoothService', status);
      
      return {
        status,
        message: scriptAvailable ? 
          'BluetoothService is operational' : 
          'BluetoothService is operational but script is not available',
        details: {
          scriptAvailable,
          scriptPath: this.bluetoothScript,
          device: this.bluetoothDevice,
          deviceName: this.bluetoothDeviceName,
          isConnected: this.isConnected,
          isAudioReady: this.isAudioReady,
          lastUpdated: Date.now(),
          responseTime: Date.now() - startTime,
        },
      };
    } catch (error) {
      prometheusMetrics.setServiceHealth('BluetoothService', 'error');
      return {
        status: 'error',
        message: `Health check failed: ${error.message}`,
        details: { 
          lastUpdated: Date.now(), 
          responseTime: Date.now() - startTime 
        },
      };
    }
  }

  /**
   * Called when Pianobar service starts/initializes
   * Cancels any pending auto-disconnect timer
   */
  onPianobarStarted() {
    logger.info('Pianobar started - canceling any pending auto-disconnect');
    this.pianobarIsRunning = true;
    this._cancelAutoDisconnectTimer();
    this._reconcileKeepalive();
  }

  /**
   * Called when Pianobar service stops/quits (NOT pause)
   * Starts the 5-minute auto-disconnect timer
   */
  onPianobarStopped() {
    logger.info('Pianobar stopped - scheduling Bluetooth auto-disconnect in 5 minutes');
    this.pianobarIsRunning = false;
    this._scheduleAutoDisconnect();
    this._reconcileKeepalive();
  }

  /**
   * Cancel any pending auto-disconnect timer
   * @private
   */
  _cancelAutoDisconnectTimer() {
    if (this.autoDisconnectTimer) {
      clearTimeout(this.autoDisconnectTimer);
      this.autoDisconnectTimer = null;
      logger.debug('Auto-disconnect timer canceled');
    }
  }

  /**
   * Whether the user has opted to keep Bluetooth connected when music stops.
   * Read lazily from config so toggling takes effect live (no restart) and an
   * already-armed timer can be neutralized at fire time.
   * @private
   */
  _keepConnectedEnabled() {
    return this.configManager.get('music.keepConnected', false) === true;
  }

  /**
   * Resolve the current Bluetooth (bluez) PulseAudio sink name, or null if absent.
   * The sink only exists while the speaker is connected.
   * @private
   */
  async _resolveBluezSink() {
    try {
      const { stdout } = await execPromise('pactl list sinks short');
      const line = stdout.split('\n').find(l => l.includes('bluez_sink'));
      return line ? line.split(/\s+/)[1] : null;
    } catch (error) {
      logger.debug(`Could not resolve bluez sink: ${error.message}`);
      return null;
    }
  }

  /**
   * Whether any audio source is currently active (playing or paused).
   * Uses the AudioBroker as the single source of truth for Pianobar + Jukebox.
   * @private
   */
  _isPlaybackActive() {
    try {
      return require('./AudioBroker').getInstance().getActiveSource() !== 'none';
    } catch (error) {
      return this.pianobarIsRunning;
    }
  }

  /**
   * Start the keepalive: a continuous inaudible stream to the Bluetooth sink so the
   * speaker never sees "no signal" and stays out of its hardware auto-standby.
   * No-op if already running or if no Bluetooth sink is present.
   * @private
   */
  async _startKeepalive() {
    if (this.keepaliveProcess) return;

    const sink = await this._resolveBluezSink();
    if (!sink) {
      logger.debug('Keepalive not started - no Bluetooth sink present');
      return;
    }

    try {
      this.keepaliveProcess = spawn('ffmpeg', [
        '-nostdin', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100',
        '-f', 'pulse', '-device', sink, 'monty-bt-keepalive'
      ], { stdio: 'ignore', env: process.env });

      this.keepaliveProcess.on('exit', () => { this.keepaliveProcess = null; });
      this.keepaliveProcess.on('error', (e) => {
        logger.warn(`Bluetooth keepalive error: ${e.message}`);
        this.keepaliveProcess = null;
      });

      logger.info(`Bluetooth keepalive started (silent stream to ${sink})`);
    } catch (error) {
      logger.warn(`Failed to start Bluetooth keepalive: ${error.message}`);
      this.keepaliveProcess = null;
    }
  }

  /**
   * Stop the keepalive stream if running.
   * @private
   */
  _stopKeepalive() {
    if (this.keepaliveProcess) {
      try {
        this.keepaliveProcess.kill('SIGTERM');
      } catch (error) {
        logger.debug(`Error stopping keepalive: ${error.message}`);
      }
      this.keepaliveProcess = null;
      logger.info('Bluetooth keepalive stopped');
    }
  }

  /**
   * Reconcile desired vs actual keepalive state: run the stream only when
   * keepConnected is ON, the speaker is connected, and nothing is playing.
   * @private
   */
  async _reconcileKeepalive() {
    const desired = this._keepConnectedEnabled() && this.isConnected && !this._isPlaybackActive();
    if (desired && !this.keepaliveProcess) {
      await this._startKeepalive();
    } else if (!desired && this.keepaliveProcess) {
      this._stopKeepalive();
    }
  }

  /**
   * Start the keepalive supervisor: periodically reconciles state so the stream
   * follows playback transitions (including Jukebox) and self-heals if it dies.
   * @private
   */
  _startKeepaliveSupervisor() {
    if (this.keepaliveSupervisor) return;
    this.keepaliveSupervisor = setInterval(
      () => { this._reconcileKeepalive().catch(() => {}); },
      this.keepaliveSupervisorIntervalMs
    );
    logger.info('Bluetooth keepalive supervisor started');
    this._reconcileKeepalive().catch(() => {});
  }

  /**
   * Stop the keepalive supervisor and any running keepalive stream.
   * @private
   */
  _stopKeepaliveSupervisor() {
    if (this.keepaliveSupervisor) {
      clearInterval(this.keepaliveSupervisor);
      this.keepaliveSupervisor = null;
      logger.info('Bluetooth keepalive supervisor stopped');
    }
    this._stopKeepalive();
  }

  /**
   * Schedule auto-disconnect after 5 minutes
   * @private
   */
  _scheduleAutoDisconnect() {
    // Cancel any existing timer first
    this._cancelAutoDisconnectTimer();

    // Respect the user setting: keep Bluetooth connected even when music stops
    if (this._keepConnectedEnabled()) {
      logger.info('Auto-disconnect suppressed - keepConnected is ON');
      return;
    }

    // Only schedule if we're actually connected
    if (!this.isConnected) {
      logger.debug('Not scheduling auto-disconnect - not connected to Bluetooth');
      return;
    }
    
    logger.info(`Bluetooth auto-disconnect scheduled in ${this.autoDisconnectDelay / 1000 / 60} minutes due to Pianobar shutdown`);
    
    this.autoDisconnectTimer = setTimeout(async () => {
      try {
        // Re-check the keep-connected flag in case it was toggled on after the timer was armed
        if (this._keepConnectedEnabled()) {
          logger.info('Auto-disconnect canceled at fire time - keepConnected is ON');
          return;
        }

        // Double-check conditions before disconnecting
        if (this.pianobarIsRunning) {
          logger.info('Auto-disconnect canceled - Pianobar is running again');
          return;
        }
        
        if (!this.isConnected) {
          logger.info('Auto-disconnect skipped - already disconnected');
          return;
        }
        
        logger.info('Auto-disconnecting Bluetooth speakers after 5 minutes of Pianobar inactivity');
        const result = await this.disconnect();
        
        if (result.success) {
          logger.info('✅ Bluetooth auto-disconnect successful - speakers can now enter sleep mode');
        } else {
          logger.warn('⚠️ Bluetooth auto-disconnect failed:', result.message);
        }
      } catch (error) {
        logger.error('❌ Error during auto-disconnect:', error.message);
      } finally {
        this.autoDisconnectTimer = null;
      }
    }, this.autoDisconnectDelay);
  }

  /**
   * Enable/disable the "keep Bluetooth connected" preference.
   * Persists immediately; on enable cancels any pending auto-disconnect timer;
   * on disable re-arms normal auto-disconnect if music is already stopped.
   * @param {boolean} enabled
   */
  async setKeepConnected(enabled) {
    const on = enabled === true;
    this.configManager.set('music.keepConnected', on);
    this.configManager.saveConfig(); // persist immediately (not a critical-path key)

    if (on) {
      this._cancelAutoDisconnectTimer();
      this._startKeepaliveSupervisor();
      logger.info('keepConnected enabled - auto-disconnect suppressed');
    } else {
      logger.info('keepConnected disabled - normal auto-disconnect restored');
      this._stopKeepaliveSupervisor();
      if (!this.pianobarIsRunning) {
        this._scheduleAutoDisconnect();
      }
    }

    return { success: true, keepConnected: on };
  }

  /**
   * Recent link events (codec fallbacks, stuck-link recoveries) for the frontend toast
   */
  getLinkHealth() {
    return { ...this.linkMonitor.getLinkHealth(), recovering: this.linkRecovery.inProgress };
  }

  /**
   * Recovery procedure for the service
   */
  async recoveryProcedure(serviceName, attemptNumber) {
    logger.info(`Recovery procedure called for BluetoothService (attempt ${attemptNumber})`);
    try {
      // Reset connection state
      this.connectionInProgress = false;
      
      // Cancel any pending auto-disconnect timer
      this._cancelAutoDisconnectTimer();
      
      // If connected, try to disconnect and reconnect
      if (this.isConnected) {
        await this.disconnect();
        await new Promise(resolve => setTimeout(resolve, 5000));
      }
      
      // Initialize Bluetooth subsystems
      await this.initialize();
      
      return { 
        success: true, 
        method: 'reset' 
      };
    } catch (error) {
      logger.error(`Recovery failed: ${error.message}`);
      return { 
        success: false, 
        error: error.message 
      };
    }
  }
}

module.exports = BluetoothService;