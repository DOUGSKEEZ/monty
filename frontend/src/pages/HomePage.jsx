import React, { useState, useEffect } from 'react';
import { Link } from 'react-router-dom';
import { useAppContext } from '../utils/AppContext';
import { triggerShadeCommanderScene, checkShadeCommanderHealth, schedulerApi, jukeboxApi } from '../utils/api';
import AnimatedWeatherIcon from '../components/AnimatedWeatherIcon';
import PlugRemoteRows from '../components/PlugRemoteRows';

// Detect if user is on iOS or Android
const isIOS = () => {
  return /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
};

const isAndroid = () => {
  return /Android/.test(navigator.userAgent);
};

// Chrome/Firefox/Edge on iOS - Add to Home Screen is most reliable from Safari
const isIOSNonSafari = () => {
  return isIOS() && /CriOS|FxiOS|EdgiOS/.test(navigator.userAgent);
};

// iOS Share icon (the box with arrow pointing up)
const IOSShareIcon = () => (
  <svg className="inline-block w-4 h-4 align-text-bottom mx-1" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8" />
    <polyline points="16 6 12 2 8 6" />
    <line x1="12" y1="2" x2="12" y2="15" />
  </svg>
);

// Bedside alarm Pi sources; the Pi uses its own names (pianobar, not pandora)
const WAKE_MODE_LABELS = {
  pianobar: 'Pandora',
  mp3: 'MP3',
  fm: 'FM radio',
  shades_only: 'Shades only'
};

// Second line under a source button (an unavailable source shows the Pi's reason instead)
const WAKE_MODE_SUBTITLES = {
  shades_only: '(no music)'
};

// Song name for display: library files are all .mp3, so the extension is noise
const trackName = (filename) => filename.replace(/\.mp3$/i, '');

function HomePage() {
  const { weather, scheduler, actions, guest } = useAppContext();
  const [showWakeUpModal, setShowWakeUpModal] = useState(false);
  const [wakeUpTime, setWakeUpTime] = useState('07:00');
  const [wakeSound, setWakeSound] = useState({
    wake_mode: 'pianobar', mp3_track: '', snooze_minutes: 9, radio_station: '', pandora_station: ''
  });
  const [wakeOptions, setWakeOptions] = useState(null); // the Pi's /api/wakeup/options; null while loading
  const [montyTracks, setMontyTracks] = useState([]); // Jukebox library, offered once the Pi can fetch from Monty
  const [isClearingWakeUp, setIsClearingWakeUp] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [arduinoError, setArduinoError] = useState(null);
  const [lastManualScene, setLastManualScene] = useState(null);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [refreshSuccess, setRefreshSuccess] = useState(null);

  // Wake-on-LAN state for Media PC
  const [isWolSending, setIsWolSending] = useState(false);
  const [wolStatus, setWolStatus] = useState(null); // null, 'success', 'error'
  const [wolCooldown, setWolCooldown] = useState(false);

  // Guest alarm state
  const [guestAlarm, setGuestAlarm] = useState({
    loading: true,
    enabled: false,
    time: null,
    nextAlarmDateTime: null,
    error: null
  });

  // Load guest alarm status when in guest mode
  useEffect(() => {
    if (guest.isGuest && guest.room) {
      loadGuestAlarmStatus();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [guest.isGuest, guest.room]);

  // The alarm card names the bedside station, so fetch the Pi's lists up front (the modal refetches on open)
  const alarmDeviceEnabled = scheduler.wakeUpStatus?.alarmDeviceEnabled;
  useEffect(() => {
    if (alarmDeviceEnabled) {
      schedulerApi.getWakeupOptions().then(result => setWakeOptions(result.data)).catch(() => {});
    }
  }, [alarmDeviceEnabled]);

  // Status light by the Wake Up Alarm heading: is the bedside Pi answering? (online: null = not known yet)
  const [alarmPi, setAlarmPi] = useState({ online: null, message: '' });
  useEffect(() => {
    if (!alarmDeviceEnabled || guest.isGuest) return;
    let cancelled = false;
    const check = () => {
      if (document.hidden) return;
      schedulerApi.getAlarmDeviceStatus()
        .then(result => {
          const connectivity = result.data?.connectivity;
          if (!cancelled) setAlarmPi({ online: connectivity?.success === true, message: connectivity?.message || '' });
        })
        .catch(() => { if (!cancelled) setAlarmPi({ online: null, message: "Couldn't ask Monty about the Bedroom Raspi" }); });
    };
    check();
    const interval = setInterval(check, 60000);
    document.addEventListener('visibilitychange', check); // re-check as soon as the app comes back to the screen
    return () => {
      cancelled = true;
      clearInterval(interval);
      document.removeEventListener('visibilitychange', check);
    };
  }, [alarmDeviceEnabled, guest.isGuest]);
  const alarmPiTitle = alarmPi.online === null
    ? (alarmPi.message || 'Checking Bedroom Raspi…')
    : alarmPi.online
      ? 'Bedroom Raspi Online & Responsive'
      : `Bedroom Raspi Offline (${alarmPi.message})`;

  // Master bedroom guest (guest0) shares the homeowner wake-up alarm; other guests get their room's alarm
  const guestAlarmUrl = guest.sharesHomeAlarm
    ? 'http://192.168.10.15:3001/api/scheduler/wake-up'
    : `http://192.168.10.15:3001/api/scheduler/guest-alarm/${guest.room}`;

  // Fetch guest alarm status from backend
  const loadGuestAlarmStatus = async () => {
    try {
      setGuestAlarm(prev => ({ ...prev, loading: true, error: null }));
      const response = await fetch(`${guestAlarmUrl}/status`);
      const data = await response.json();

      if (data.success) {
        setGuestAlarm({
          loading: false,
          enabled: data.data.enabled,
          time: data.data.time,
          nextAlarmDateTime: data.data.nextAlarmDateTime ?? data.data.nextWakeUpDateTime,
          error: null
        });
      } else {
        setGuestAlarm(prev => ({ ...prev, loading: false, error: data.error }));
      }
    } catch (error) {
      console.error('Error loading guest alarm:', error);
      setGuestAlarm(prev => ({ ...prev, loading: false, error: 'Failed to load alarm status' }));
    }
  };

  // Set guest alarm
  const handleSetGuestAlarm = async () => {
    setIsSubmitting(true);
    try {
      const response = await fetch(guestAlarmUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ time: wakeUpTime })
      });
      const data = await response.json();

      if (data.success) {
        setShowWakeUpModal(false);
        await loadGuestAlarmStatus();
      } else {
        alert('Failed to set alarm: ' + data.error);
      }
    } catch (error) {
      console.error('Error setting guest alarm:', error);
      alert('Failed to set alarm. Please try again.');
    } finally {
      setIsSubmitting(false);
    }
  };

  // Clear guest alarm
  const handleClearGuestAlarm = async () => {
    try {
      const response = await fetch(guestAlarmUrl, {
        method: 'DELETE'
      });
      const data = await response.json();

      if (data.success) {
        await loadGuestAlarmStatus();
      } else {
        alert('Failed to clear alarm: ' + data.error);
      }
    } catch (error) {
      console.error('Error clearing guest alarm:', error);
      alert('Failed to clear alarm. Please try again.');
    }
  };
  
  // Clear manual override when scheduled scene time is reached
  React.useEffect(() => {
    if (lastManualScene && scheduler.config?.nextSceneTimes) {
      // Inline scheduled scene calculation to avoid function dependency issues
      const sceneTimes = scheduler.config.nextSceneTimes;
      const timezoneInfo = scheduler.wakeUpStatus?.timezone || 'America/Denver (Mountain Time)';
      const timezone = timezoneInfo.split(' ')[0];
      
      const now = new Date();
      const currentTime = now.toLocaleTimeString('en-US', { 
        timeZone: timezone,
        hour: '2-digit', 
        minute: '2-digit', 
        hour12: false 
      });

      const convertTo24Hour = (timeStr) => {
        if (!timeStr) return null;
        const [time, period] = timeStr.split(' ');
        const [hours, minutes] = time.split(':');
        let hour24 = parseInt(hours);
        
        if (period === 'PM' && hour24 !== 12) {
          hour24 += 12;
        } else if (period === 'AM' && hour24 === 12) {
          hour24 = 0;
        }
        
        return `${hour24.toString().padStart(2, '0')}:${minutes}`;
      };

      const goodAfternoon24 = convertTo24Hour(sceneTimes.good_afternoon);
      const goodEvening24 = convertTo24Hour(sceneTimes.good_evening);
      const goodNight24 = convertTo24Hour(sceneTimes.good_night);

      let scheduledSceneName;
      if (goodNight24 && currentTime >= goodNight24) {
        scheduledSceneName = 'good_night';
      } else if (goodEvening24 && currentTime >= goodEvening24) {
        scheduledSceneName = 'good_evening';
      } else if (goodAfternoon24 && currentTime >= goodAfternoon24) {
        scheduledSceneName = 'good_afternoon';
      } else {
        scheduledSceneName = 'good_morning';
      }
      
      // If the scheduled scene is different from manual override, clear it
      if (scheduledSceneName !== lastManualScene) {
        console.log(`Scheduled scene "${scheduledSceneName}" triggered, clearing manual override "${lastManualScene}"`);
        setLastManualScene(null);
      }
    }
  }, [scheduler.config?.nextSceneTimes, scheduler.wakeUpStatus?.timezone, lastManualScene]);
  
  // Helper functions for shade status display
  
  // Scene display mapping for all scenes
  const getSceneDisplay = (sceneName) => {
    const sceneMap = {
      'rise_n_shine': { name: "Rise'n'Shine", icon: '⏰', message: 'Wake up sequence started' },
      'good_morning': { name: 'Good Morning', icon: '🌅', message: 'Good morning sunshine!' },
      'good_afternoon': { name: 'Good Afternoon', icon: '☀️', message: 'Solar shades lowered to block afternoon sun' },
      'good_evening': { name: 'Good Evening', icon: '🌇', message: 'Solar shades raised to show sunset' },
      'good_night': { name: 'Good Night', icon: '🌙', message: 'Privacy shades lowered for the night' }
    };
    
    return sceneMap[sceneName] || { name: 'Unknown Scene', icon: '❓', message: 'Scene status unknown' };
  };

  // Get scheduled scene based on time and scheduler data
  const getScheduledScene = () => {
    // Use scheduled times if available
    if (scheduler.config?.nextSceneTimes) {
      const sceneTimes = scheduler.config.nextSceneTimes;
      
      // Get current time in user's timezone
      const timezoneInfo = scheduler.wakeUpStatus?.timezone || 'America/Denver (Mountain Time)';
      const timezone = timezoneInfo.split(' ')[0];
      
      const now = new Date();
      const currentTime = now.toLocaleTimeString('en-US', { 
        timeZone: timezone,
        hour: '2-digit', 
        minute: '2-digit', 
        hour12: false 
      });

      // Helper function to convert "1:30 PM" to "13:30" for comparison
      const convertTo24Hour = (timeStr) => {
        if (!timeStr) return null;
        const [time, period] = timeStr.split(' ');
        const [hours, minutes] = time.split(':');
        let hour24 = parseInt(hours);
        
        if (period === 'PM' && hour24 !== 12) {
          hour24 += 12;
        } else if (period === 'AM' && hour24 === 12) {
          hour24 = 0;
        }
        
        return `${hour24.toString().padStart(2, '0')}:${minutes}`;
      };

      const goodAfternoon24 = convertTo24Hour(sceneTimes.good_afternoon);
      const goodEvening24 = convertTo24Hour(sceneTimes.good_evening);
      const goodNight24 = convertTo24Hour(sceneTimes.good_night);

      // DEBUG: Log the times for troubleshooting
      console.log('=== SHADE SCENE DEBUG ===');
      console.log('Current time (MT):', currentTime);
      console.log('Scene times (raw):', sceneTimes);
      console.log('Scene times (24hr):', {
        goodAfternoon24,
        goodEvening24,
        goodNight24
      });

      // Compare with current time to determine active scene
      // Handle day rollover: if it's between midnight and 6 AM and we had a good_night time yesterday
      const currentHour = parseInt(currentTime.split(':')[0]);
      const isNightTime = currentHour >= 0 && currentHour < 6;
      
      if (goodNight24 && currentTime >= goodNight24) {
        console.log('✓ Showing Good Night (currentTime >= goodNight24)');
        return getSceneDisplay('good_night');
      } else if (goodNight24 && isNightTime) {
        // If it's between midnight and 6 AM and we have a good_night time, we're still in good_night period
        console.log('✓ Showing Good Night (after midnight, still night time until 6 AM)');
        return getSceneDisplay('good_night');
      } else if (goodEvening24 && currentTime >= goodEvening24) {
        console.log('✓ Showing Good Evening (currentTime >= goodEvening24)');
        return getSceneDisplay('good_evening');
      } else if (goodAfternoon24 && currentTime >= goodAfternoon24) {
        console.log('✓ Showing Good Afternoon (currentTime >= goodAfternoon24)');
        return getSceneDisplay('good_afternoon');
      } else {
        console.log('✓ Showing Good Morning (fallback)');
        return getSceneDisplay('good_morning');
      }
    }

    // Fall back to basic time-based logic using configured timezone
    const timezoneInfo = scheduler.wakeUpStatus?.timezone || 'America/Denver (Mountain Time)';
    const timezone = timezoneInfo.split(' ')[0];
    
    const now = new Date();
    const currentTime = now.toLocaleTimeString('en-US', { 
      timeZone: timezone,
      hour: '2-digit', 
      minute: '2-digit', 
      hour12: false 
    });
    
    const hour = parseInt(currentTime.split(':')[0]);
    
    if (hour >= 5 && hour < 10) return getSceneDisplay('good_morning');
    if (hour >= 10 && hour < 16) return getSceneDisplay('good_afternoon');
    if (hour >= 16 && hour < 21) return getSceneDisplay('good_evening');
    return getSceneDisplay('good_night');
  };

  // Determine current scene - prioritize manual button press over scheduled logic
  const getCurrentScene = () => {
    // If user manually pressed a button, show that
    if (lastManualScene) {
      return getSceneDisplay(lastManualScene);
    }
    // Otherwise show scheduled scene
    return getScheduledScene();
  };
  
  // Get the user-friendly text for the current scene
  const getCurrentSceneText = () => {
    const scene = getCurrentScene();
    return scene.name;
  };
  
  // Get the description for the current scene
  const getCurrentSceneDescription = () => {
    const scene = getCurrentScene();
    return scene.message;
  };
  
  // Get the icon for the current scene
  const getTimeBasedIcon = () => {
    const scene = getCurrentScene();
    const iconMap = {
      '⏰': { bg: 'bg-green-100', text: 'text-green-600' },
      '🌅': { bg: 'bg-yellow-100', text: 'text-yellow-600' },
      '☀️': { bg: 'bg-blue-100', text: 'text-blue-600' },
      '🌇': { bg: 'bg-orange-100', text: 'text-orange-600' },
      '🌙': { bg: 'bg-indigo-100', text: 'text-indigo-600' },
      '❓': { bg: 'bg-gray-100', text: 'text-gray-600' }
    };
    
    const iconStyle = iconMap[scene.icon] || { bg: 'bg-gray-100', text: 'text-gray-600' };
    
    return (
      <div className={`flex items-center justify-center h-10 w-10 rounded-full ${iconStyle.bg} ${iconStyle.text} text-lg`}>
        {scene.icon}
      </div>
    );
  };

  // Enhanced weather refresh with cooldown protection  
  const handleWeatherRefresh = async () => {
    try {
      setIsRefreshing(true);
      setRefreshSuccess(null);
      
      // Check if refresh is allowed (respects cooldown and daily limits)
      const canRefreshResponse = await fetch('http://192.168.10.15:3001/api/weather/can-refresh');
      const canRefreshData = await canRefreshResponse.json();
      
      if (!canRefreshData.data.allowed) {
        const reason = canRefreshData.data.reason;
        if (reason === 'daily_limit') {
          setRefreshSuccess('error');
          alert('⚠️ Daily API limit approaching (900+ calls). Manual refresh disabled to prevent charges.');
          return;
        } else if (reason === 'cooldown') {
          setRefreshSuccess('cooldown');
          setTimeout(() => setRefreshSuccess(null), 3000);
          return;
        }
      }
      
      // Perform the refresh
      await actions.refreshWeather(true);
      
      // Show success feedback
      setRefreshSuccess('success');
      setTimeout(() => setRefreshSuccess(null), 3000);
      
    } catch (error) {
      console.error('Weather refresh failed:', error);
      setRefreshSuccess('error');
      setTimeout(() => setRefreshSuccess(null), 3000);
    } finally {
      setIsRefreshing(false);
    }
  };

  // Handle scene triggers via ShadeCommander and track locally
  const triggerScene = async (sceneName) => {
    try {
      setArduinoError(null); // Clear any existing errors
      console.log(`Triggering scene: ${sceneName}`);
      
      // Execute scene via ShadeCommander
      const response = await triggerShadeCommanderScene(sceneName);
      console.log(`Scene ${sceneName} executed successfully!`, response);
      
      // Track what button was pressed for display
      setLastManualScene(sceneName);
      
    } catch (error) {
      console.error(`Scene ${sceneName} failed:`, error);
      
      // Check if it's an Arduino issue
      try {
        const health = await checkShadeCommanderHealth();
        if (!health.arduino_connected) {
          setArduinoError("Arduino disconnected - check USB connection and/or reconnect in Settings.");
        } else {
          setArduinoError("Command failed - please try again");
        }
      } catch {
        setArduinoError("ShadeCommander unavailable - please check connection");
      }
    }
  };
  
  // Format temperature display
  const formatTemp = (temp) => {
    if (temp === null || temp === undefined) return '--';
    return Math.round(temp);
  };

  // Format sunrise/sunset times
  const formatSunTime = (timestamp) => {
    if (!timestamp) return '--:--';
    return new Date(timestamp).toLocaleTimeString('en-US', { 
      hour: '2-digit', 
      minute: '2-digit',
      hour12: true 
    });
  };

  // Get wake-up display information
  const getWakeUpDisplay = () => {
    if (scheduler.loading || !scheduler.wakeUpStatus) {
      return {
        isSet: false,
        displayText: 'Loading...',
        timeUntil: null
      };
    }
    
    const wakeUpData = scheduler.wakeUpStatus;
    
    if (!wakeUpData.enabled || !wakeUpData.nextWakeUpDateTime) {
      return {
        isSet: false,
        displayText: 'Not Set',
        timeUntil: null
      };
    }
    
    // Parse the display format: "Fri, May 30, 08:15 AM"
    const fullDateTime = wakeUpData.nextWakeUpDateTime;
    
    // Extract time and date parts
    const timeMatch = fullDateTime.match(/(\d{1,2}:\d{2} [AP]M)$/);
    const dateMatch = fullDateTime.match(/^(.+?), (\d{1,2}:\d{2} [AP]M)$/);
    
    if (!timeMatch || !dateMatch) {
      return {
        isSet: true,
        displayText: fullDateTime,
        timeUntil: null
      };
    }
    
    const timeOnly = timeMatch[1]; // "08:15 AM"
    const dateOnly = dateMatch[1]; // "Fri, May 30"
    
    // Calculate time until wake up
    const calculateTimeUntil = () => {
      try {
        // Get current time in Mountain Time
        const now = new Date();
        const currentMT = now.toLocaleString("en-US", { timeZone: "America/Denver" });
        const currentTime = new Date(currentMT);
        
        // Parse the wake up time - convert "Fri, May 30, 08:15 AM" to a Date
        // We need to construct a proper date string
        const currentYear = new Date().getFullYear();
        const wakeUpDateStr = `${dateOnly}, ${currentYear} ${timeOnly}`;
        const wakeUpTime = new Date(wakeUpDateStr);
        
        // If wake up time is in the past (same day), it's for tomorrow
        if (wakeUpTime <= currentTime) {
          wakeUpTime.setDate(wakeUpTime.getDate() + 1);
        }
        
        const diff = wakeUpTime - currentTime;
        const hours = Math.floor(diff / (1000 * 60 * 60));
        const minutes = Math.floor((diff % (1000 * 60 * 60)) / (1000 * 60));
        
        if (hours === 0) {
          return `${minutes} minute${minutes !== 1 ? 's' : ''}`;
        } else if (minutes === 0) {
          return `${hours} hour${hours !== 1 ? 's' : ''}`;
        } else {
          return `${hours} hour${hours !== 1 ? 's' : ''} and ${minutes} minute${minutes !== 1 ? 's' : ''}`;
        }
      } catch (error) {
        console.error('Error calculating time until wake up:', error);
        return null;
      }
    };
    
    return {
      isSet: true,
      timeOnly: timeOnly,
      dateOnly: dateOnly,
      fullDateTime: fullDateTime,
      timeUntil: calculateTimeUntil()
    };
  };

  // Open the homeowner modal pre-filled with the current alarm, and ask the Pi what it can play
  const openWakeUpModal = async () => {
    const status = scheduler.wakeUpStatus;
    if (status?.time) {
      setWakeUpTime(status.time);
    }
    setWakeSound({
      wake_mode: status?.wakeMode || 'pianobar',
      mp3_track: status?.mp3Track || '',
      snooze_minutes: status?.snoozeMinutes || 9,
      radio_station: status?.radioStation || '',
      pandora_station: status?.pandoraStation || ''
    });
    setWakeOptions(null);
    setMontyTracks([]);
    setShowWakeUpModal(true);

    if (status?.alarmDeviceEnabled) {
      try {
        const result = await schedulerApi.getWakeupOptions();
        setWakeOptions(result.data);

        // The Pi copies Monty's songs ahead of time, so only offer them once it says it can
        if (result.data.fetchesFromMonty) {
          const library = await jukeboxApi.getLibrary();
          setMontyTracks(library.tracks.map(track => track.filename).sort((a, b) => a.localeCompare(b)));
        }
      } catch {
        setWakeOptions(prev => prev || { available: false, reason: 'Pi unreachable' });
      }
    }
  };

  // MP3 dropdown rows: the Pi's own tracks, then Monty's songs it doesn't have yet
  const piTracks = wakeOptions?.mp3Tracks || [];
  const montyOnlyTracks = montyTracks.filter(track => !piTracks.includes(track));
  const trackOption = (track) => (
    <option key={track} value={track}>
      {track === wakeOptions?.defaults?.mp3Track ? `${trackName(track)} (default)` : trackName(track)}
    </option>
  );

  // Station dropdown rows: Pandora's list is flat; FM keeps the Pi's group headings, in the Pi's order
  const pandoraStations = wakeOptions?.pandoraStations || [];
  const radioGroups = [];
  for (const station of wakeOptions?.radioStations || []) {
    const group = radioGroups.find(g => g.label === station.group);
    if (group) group.stations.push(station);
    else radioGroups.push({ label: station.group, stations: [station] });
  }
  const stationOption = (station, defaultId) => (
    <option key={station.id} value={station.id}>
      {[station.name, station.frequency].filter(Boolean).join(' · ') + (station.id === defaultId ? ' (default)' : '')}
    </option>
  );

  // Monty stores only the station id, so when the Pi can't list its stations the saved one is simply kept
  const stationPicker = (field, label, hasStations, defaultId, options) => (
    <div className="mb-4">
      {!wakeOptions ? (
        <p className="text-sm text-gray-500 dark:text-gray-400">Loading the Pi's stations...</p>
      ) : hasStations ? (
        <select
          aria-label={label}
          value={wakeSound[field] || defaultId || ''}
          onChange={(e) => setWakeSound(prev => ({ ...prev, [field]: e.target.value }))}
          className="w-full p-2 border rounded dark:bg-gray-700 dark:border-gray-600 dark:text-white"
        >
          {options}
        </select>
      ) : (
        <p className="text-sm text-gray-500 dark:text-gray-400">
          {wakeOptions.reason || 'The Pi has no stations listed'}.{' '}
          {wakeSound[field] ? 'Your saved station stays.' : 'The Pi will play its default station.'}
        </p>
      )}
    </div>
  );

  // Station the next alarm will play: the saved one while the Pi lists it, else the Pi's default
  // (the Pi drops an id it doesn't know). Null until the Pi has answered.
  const nextStationName = (mode) => {
    const status = scheduler.wakeUpStatus;
    const [stations, saved, fallback] = mode === 'fm'
      ? [wakeOptions?.radioStations, status?.radioStation, wakeOptions?.defaults?.radioStation]
      : [wakeOptions?.pandoraStations, status?.pandoraStation, wakeOptions?.defaults?.pandoraStation];
    const station = stations?.find(s => s.id === saved) || stations?.find(s => s.id === fallback);
    return station ? [station.name, station.frequency].filter(Boolean).join(' · ') : null;
  };
  const cardWakeMode = scheduler.wakeUpStatus?.wakeMode;
  const cardStation = cardWakeMode === 'pianobar' || cardWakeMode === 'fm' ? nextStationName(cardWakeMode) : null;

  // Clear the homeowner wake-up alarm (also tells the bedside Pi)
  const handleClearWakeUp = async () => {
    setIsClearingWakeUp(true);
    const success = await actions.clearWakeUpAlarm();
    setIsClearingWakeUp(false);
    if (!success) {
      alert('Failed to clear alarm. Please try again.');
    }
  };

  // Handle wake-up time setting
  const handleSetWakeUpTime = async () => {
    setIsSubmitting(true);

    try {
      // Only send the alarm sound when the modal showed it (bedside Pi enabled)
      const sound = scheduler.wakeUpStatus?.alarmDeviceEnabled ? wakeSound : undefined;
      const success = await actions.setWakeUpTime(wakeUpTime, sound);
      
      if (success) {
        // Close modal and refresh scheduler data
        setShowWakeUpModal(false);
        await actions.refreshScheduler();
      } else {
        alert('Failed to set wake-up time. Please try again.');
      }
    } catch (error) {
      console.error('Error setting wake-up time:', error);
      alert('Failed to set wake-up time. Please try again.');
    } finally {
      setIsSubmitting(false);
    }
  };

  // Handle Wake-on-LAN for Media PC (with 5-second cooldown)
  const handleWakeOnLan = async () => {
    if (wolCooldown) return;

    try {
      setIsWolSending(true);
      setWolStatus(null);

      const response = await fetch('http://192.168.10.15:3001/api/system/wol', {
        method: 'POST'
      });
      const data = await response.json();

      if (data.success) {
        setWolStatus('success');
        setWolCooldown(true);
        setTimeout(() => {
          setWolStatus(null);
          setWolCooldown(false);
        }, 7000);
      } else {
        setWolStatus('error');
        setTimeout(() => setWolStatus(null), 3000);
      }
    } catch (error) {
      console.error('WOL request failed:', error);
      setWolStatus('error');
      setTimeout(() => setWolStatus(null), 3000);
    } finally {
      setIsWolSending(false);
    }
  };

  // Get weather description
  const getWeatherDescription = () => {
    if (weather.loading || !weather.current) {
      return 'Loading...';
    }
    return weather.current.weather?.description || 'Unknown';
  };

  const description = getWeatherDescription();

  return (
    <div className="container mx-auto p-4 pt-3 md:pt-4">
      
      {/* Error alerts */}
      {weather.error && (
        <div className="bg-red-100 dark:bg-red-900 border border-red-400 dark:border-red-700 text-red-700 dark:text-red-200 px-4 py-3 rounded mb-4">
          Weather data could not be loaded. Please check your connection.
        </div>
      )}
      
      <div className="grid grid-cols-1 md:grid-cols-3 gap-3 md:gap-6">
        {/* Weather Widget */}
        <div className="bg-white dark:bg-gray-800 p-4 rounded shadow">
          <div className="flex justify-between items-center mb-2">
            <h2 className="text-xl font-semibold dark:text-white">Weather</h2>
            <button 
              onClick={handleWeatherRefresh}
              className={`transition-colors ${
                refreshSuccess === 'success' ? 'text-green-600' :
                refreshSuccess === 'error' ? 'text-red-600' :
                refreshSuccess === 'cooldown' ? 'text-yellow-600' :
                isRefreshing ? 'text-gray-400' :
                'text-blue-500 hover:text-blue-700'
              }`}
              disabled={isRefreshing || refreshSuccess === 'cooldown'}
            >
              {isRefreshing ? '↻ Refreshing...' :
               refreshSuccess === 'success' ? '✅ Success!' :
               refreshSuccess === 'error' ? '❌ Failed' :
               refreshSuccess === 'cooldown' ? '⏳ Cooldown' :
               '↺ Refresh'}
            </button>
          </div>
          
          <p className="text-md mb-1">
            {weather.current?.location?.name || 'Silverthorne'},
            {weather.current?.location?.country || 'CO'}
          </p>
          
          <div className="flex items-center">
            <div className="flex flex-col">
              <span className="px-1 text-5xl font-bold">
                {formatTemp(weather.current?.temperature?.current)}°F
              </span>
              <p className="px-1 capitalize">{description}</p>
            </div>
            <AnimatedWeatherIcon
              iconCode={weather.current?.weather?.icon}
              alt={description}
              className="h-28 w-28 ml-7"
            />
          </div>

          <div className="flex justify-between mt-0.5 text-sm text-gray-600 dark:text-gray-300">
            <div>
              <span className="font-semibold">Feels like:</span> <span className="font-bold text-base">{formatTemp(weather.current?.temperature?.feelsLike)}°F</span>
            </div>
            <div>
              <span className="font-semibold">Humidity:</span> {weather.current?.humidity || '--'}%
            </div>
          </div>

          <div className="flex justify-between mt-2 text-sm text-gray-600 dark:text-gray-300">
            <div>
              <span className="font-semibold">Sunrise:</span> {formatSunTime(weather.sunTimes?.sunrise)}
            </div>
            <div>
              <span className="font-semibold">Sunset:</span> {formatSunTime(weather.sunTimes?.sunset)}
            </div>
          </div>

          <div className="mt-2 pt-2 border-t border-gray-200 dark:border-gray-700">
            <h3 className="font-semibold mb-1">House Temperatures</h3>
            {weather.temperatures ? (
              <div className="grid grid-cols-2 gap-x-4 gap-y-0.5 text-sm leading-tight">
                {[
                  { key: 'mainFloor', label: 'Main Floor' },
                  { key: 'masterBedroom', label: 'Bedroom' },
                  { key: 'garage', label: 'Garage' },
                  { key: 'guestBedroom', label: 'Guest Room' },
                  { key: 'humidor', label: 'Humidor' },
                  { key: 'outdoor', label: 'Outdoor' },
                ].map(({ key, label }) => {
                  const temp = weather.temperatures[key];
                  const humidity = weather.temperatures.humidity?.[key];
                  // Color the DISPLAYED (rounded) value. Shades chosen to stay
                  // legible in BOTH light and dark modes (darker in light, brighter in dark).
                  const shown = temp == null ? null : Math.round(temp);
                  const tempColor =
                    shown == null   ? '' :
                    shown >= 80     ? 'text-red-500' :                          // hot
                    shown >= 76     ? 'text-yellow-600 dark:text-yellow-400' :  // slightly warm 76-79
                    shown >= 68     ? '' :                                      // comfortable 68-75
                    shown >= 40     ? 'text-blue-500' :                         // cold 40-67
                                      'text-purple-600 dark:text-purple-400';  // really cold <=39
                  return (
                    <div key={key} className="flex items-baseline">
                      <span className="w-24 shrink-0">{label}:</span>
                      <span className={`font-bold ${tempColor}`}>{formatTemp(temp)}°F</span>
                      {humidity != null && <span className="text-gray-500 dark:text-gray-400 ml-1">· {Math.round(humidity)}%</span>}
                    </div>
                  );
                })}
              </div>
            ) : (
              <p>No temperature data available</p>
            )}
          </div>
          
          <div className="mt-4 text-center">
            <Link 
              to="/weather"
              className="inline-block text-blue-500 hover:text-blue-700 hover:underline"
            >
              See detailed forecast →
            </Link>
          </div>
        </div>
        
        {/* Shade Status Widget (Homeowner) OR Guest Alarm (Guest) - 2nd position */}
        {guest.isGuest ? (
          // Guest Alarm Widget - NOW IN 2ND POSITION
          <div className="bg-white dark:bg-gray-800 p-4 rounded shadow">
            <h2 className="text-xl font-semibold mb-4 flex items-center dark:text-white">
              <span className="text-2xl mr-2">{guest.roomEmoji}</span> Your Wake Up Alarm
            </h2>

            <div className="mb-4">
              <p className="text-sm mb-2 text-gray-600 dark:text-gray-300">{guest.roomLabel} Alarm:</p>

              {guestAlarm.loading ? (
                <p className="text-xl font-bold text-gray-400">Loading...</p>
              ) : guestAlarm.error ? (
                <p className="text-sm text-red-500">{guestAlarm.error}</p>
              ) : !guestAlarm.enabled ? (
                <p className="text-xl font-bold text-gray-500">Not Set</p>
              ) : (
                <div className="space-y-2">
                  <div className="text-3xl font-bold text-green-600">
                    {(() => {
                      // Convert 24h to 12h format
                      const [hours, minutes] = guestAlarm.time.split(':').map(Number);
                      const hour12 = hours === 0 ? 12 : (hours > 12 ? hours - 12 : hours);
                      const ampm = hours >= 12 ? 'PM' : 'AM';
                      return `${hour12}:${minutes.toString().padStart(2, '0')} ${ampm}`;
                    })()}
                  </div>
                  {guestAlarm.nextAlarmDateTime && (
                    <div className="text-sm text-gray-500 italic">
                      Next alarm: {guestAlarm.nextAlarmDateTime}
                    </div>
                  )}
                </div>
              )}
            </div>

            <div className="text-sm text-gray-600 dark:text-gray-300 mb-4">
              <p className="mb-2">Your wake-up alarm will:</p>
              <ul className="list-disc pl-5 space-y-1">
                <li>Raise your room's blackout shade</li>
                <li>Let natural light wake you gently</li>
                {guest.sharesHomeAlarm && (
                  <li>Open the main floor shades a few minutes later (one-time alarm)</li>
                )}
              </ul>
            </div>

            <div className="space-y-2">
              <button
                onClick={() => setShowWakeUpModal(true)}
                className="w-full bg-green-500 hover:bg-green-600 text-white px-4 py-2 rounded"
              >
                {guestAlarm.enabled ? 'Change Wake Up Time' : 'Set Wake Up Time'}
              </button>

              {guestAlarm.enabled && (
                <button
                  onClick={handleClearGuestAlarm}
                  className="w-full bg-gray-200 hover:bg-gray-300 text-gray-700 px-4 py-2 rounded text-sm"
                >
                  Clear Alarm
                </button>
              )}
            </div>
          </div>
        ) : (
          // Shade Status Widget for Homeowner
          <div className="bg-white dark:bg-gray-800 p-4 rounded shadow">
            <div className="flex justify-between items-start mb-4">
              <h2 className="text-xl font-semibold dark:text-white">Shade Status</h2>
              <div className="text-sm text-gray-500 dark:text-gray-400">
                Last updated: {new Date().toLocaleTimeString()}
              </div>
            </div>

            {/* Arduino Error Display */}
            {arduinoError && (
              <div className="bg-red-100 dark:bg-red-900 border border-red-400 dark:border-red-700 text-red-700 dark:text-red-200 px-4 py-3 rounded mb-4">
                {arduinoError}
              </div>
            )}

            {/* Current Shade Automation State */}
            <div className="bg-gray-50 dark:bg-gray-700 px-3 py-2 rounded-lg mb-3">
              <div className="flex items-center">
                {/* Icon based on time of day */}
                {getTimeBasedIcon()}
                <div className="ml-3">
                  <h3 className="text-lg font-semibold dark:text-white">{getCurrentSceneText()}</h3>
                  <p className="text-sm text-gray-600 dark:text-gray-300">{getCurrentSceneDescription()}</p>
                </div>
              </div>
            </div>

            {/* Manual Override Section */}
            <div className="border-t border-gray-200 dark:border-gray-700 pt-4 mt-4">
              <h3 className="text-md font-medium mb-2 dark:text-white">Manual Override</h3>
              <div className="grid grid-cols-2 gap-2 text-sm">
                <button
                  onClick={() => triggerScene('good_morning')}
                  className="bg-yellow-100 hover:bg-yellow-200 dark:bg-yellow-700 dark:hover:bg-yellow-600 text-yellow-800 dark:text-yellow-100 p-2 rounded"
                >
                  Good Morning
                </button>
                <button
                  onClick={() => triggerScene('good_afternoon')}
                  className="bg-blue-100 hover:bg-blue-200 dark:bg-blue-700 dark:hover:bg-blue-600 text-blue-800 dark:text-blue-100 p-2 rounded"
                >
                  Good Afternoon
                </button>
                <button
                  onClick={() => triggerScene('good_evening')}
                  className="bg-orange-100 hover:bg-orange-200 dark:bg-orange-700 dark:hover:bg-orange-600 text-orange-800 dark:text-orange-100 p-2 rounded"
                >
                  Good Evening
                </button>
                <button
                  onClick={() => triggerScene('good_night')}
                  className="bg-indigo-100 hover:bg-indigo-200 dark:bg-indigo-700 dark:hover:bg-indigo-600 text-indigo-800 dark:text-indigo-100 p-2 rounded"
                >
                  Good Night
                </button>
              </div>
            </div>

            <div className="mt-4">
              <Link to="/shades" className="w-full block text-center bg-blue-500 hover:bg-blue-600 dark:bg-blue-700 dark:hover:bg-blue-600 text-white px-4 py-2 rounded">
                Detailed Shade Control
              </Link>
            </div>

            <div className="mt-2">
              <button
                onClick={() => triggerScene('main_interrupt')}
                className="w-full bg-red-100 hover:bg-red-200 dark:bg-red-800 dark:hover:bg-red-700 text-red-800 dark:text-red-100 px-4 py-2 rounded font-medium"
              >
                Interrupt
              </button>
            </div>
          </div>
        )}

        {/* Wake Up Widget (Homeowner) OR PWA Instructions (Guest) - 3rd position */}
        {guest.isGuest ? (
          // PWA Instructions Card for Guests - NOW IN 3RD POSITION
          <div className="bg-white dark:bg-gray-800 p-4 rounded shadow">
            <h2 className="text-xl font-semibold mb-4 flex items-center dark:text-white">
              <span className="mr-2">📱</span> Add to Home Screen
            </h2>

            <p className="text-gray-600 dark:text-gray-300 mb-4">
              For the best experience, add Monty to your phone's home screen:
            </p>

            {/* Platform-specific instructions */}
            {isIOS() ? (
              <div className="bg-blue-50 border border-blue-200 rounded-lg p-4 text-left">
                <div className="flex items-center gap-2 mb-2">
                  <img src="/images/icons/ios.svg" alt="iOS" className="w-5 h-5" />
                  <p className="text-blue-800 font-semibold">iPhone / iPad <span className="font-normal">(in Safari)</span></p>
                </div>
                <ol className="text-blue-700 text-sm list-decimal list-inside space-y-1">
                  {isIOSNonSafari() && (
                    <li>Open this page in <span className="font-semibold">Safari</span></li>
                  )}
                  <li>Tap "<span className="font-semibold">⋯</span>" then the <span className="font-semibold">Share</span> button <IOSShareIcon /></li>
                  <li>Scroll down and tap <span className="font-semibold">"Add to Home Screen"</span></li>
                  <li>Tap <span className="font-semibold">"Add"</span> to confirm</li>
                </ol>
              </div>
            ) : isAndroid() ? (
              <div className="bg-blue-50 border border-blue-200 rounded-lg p-4 text-left">
                <div className="flex items-center gap-2 mb-2">
                  <img src="/images/icons/android.svg" alt="Android" className="w-5 h-5" />
                  <p className="text-blue-800 font-semibold">Android</p>
                </div>
                <ol className="text-blue-700 text-sm list-decimal list-inside space-y-1">
                  <li>Tap the <span className="font-semibold">⋮</span> menu (top right)</li>
                  <li>Tap <span className="font-semibold">"Add to Home screen"</span></li>
                  <li>Tap <span className="font-semibold">"Add"</span> to confirm</li>
                </ol>
              </div>
            ) : (
              <div className="space-y-4">
                {/* iPhone Instructions */}
                <div className="bg-gray-50 p-3 rounded-lg">
                  <h3 className="font-semibold text-sm mb-2 flex items-center">
                    <img src="/images/icons/ios.svg" alt="iOS" className="w-4 h-4 mr-2" />
                    iPhone / iPad <span className="font-normal ml-1">(in Safari)</span>
                  </h3>
                  <ol className="text-sm text-gray-600 list-decimal pl-5 space-y-1">
                    <li>Tap "<strong>⋯</strong>" then the <strong>Share</strong> button <IOSShareIcon /></li>
                    <li>Scroll down and tap <strong>"Add to Home Screen"</strong></li>
                    <li>Tap <strong>"Add"</strong> to confirm</li>
                  </ol>
                </div>

                {/* Android Instructions */}
                <div className="bg-gray-50 p-3 rounded-lg">
                  <h3 className="font-semibold text-sm mb-2 flex items-center">
                    <img src="/images/icons/android.svg" alt="Android" className="w-4 h-4 mr-2" />
                    Android
                  </h3>
                  <ol className="text-sm text-gray-600 list-decimal pl-5 space-y-1">
                    <li>Tap the <strong>⋮</strong> menu (top right)</li>
                    <li>Tap <strong>"Add to Home screen"</strong></li>
                    <li>Tap <strong>"Add"</strong> to confirm</li>
                  </ol>
                </div>
              </div>
            )}

            <div className="mt-4 pt-4 border-t border-gray-200 dark:border-gray-700">
              <p className="text-xs text-gray-500 dark:text-gray-400 text-center">
                Welcome to {guest.roomLabel}! {guest.roomEmoji}
              </p>
            </div>
          </div>
        ) : (
          // Homeowner Wake Up Widget
          <div className="bg-white dark:bg-gray-800 p-4 rounded shadow">
            <h2 className="text-xl font-semibold mb-4 dark:text-white flex items-center">
              Wake Up Alarm
              {alarmDeviceEnabled && (
                <span
                  className={`ml-3 inline-block w-3 h-3 rounded-full ${
                    alarmPi.online === null ? 'bg-gray-400' : alarmPi.online ? 'bg-green-500' : 'bg-red-500'
                  }`}
                  title={alarmPiTitle}
                  role="img"
                  aria-label={alarmPiTitle}
                ></span>
              )}
            </h2>

            <div className="mb-4">
              <p className="text-sm mb-2 dark:text-gray-300">Tomorrow's Wake Up:</p>

              {(() => {
                const wakeUpInfo = getWakeUpDisplay();

                if (!wakeUpInfo.isSet) {
                  return (
                    <p className="text-xl font-bold text-gray-500">{wakeUpInfo.displayText}</p>
                  );
                }

                return (
                  <div className="space-y-2">
                    {/* Prominent time display */}
                    <div className="text-3xl font-bold text-green-600">
                      {wakeUpInfo.timeOnly}
                    </div>

                    {/* Less prominent date */}
                    <div className="text-lg text-gray-600 dark:text-gray-400">
                      {wakeUpInfo.dateOnly}
                    </div>

                    {/* Time until wake up */}
                    {wakeUpInfo.timeUntil && (
                      <div className="text-sm text-gray-500 italic">
                        (Alarm set for {wakeUpInfo.timeUntil} from now)
                      </div>
                    )}
                  </div>
                );
              })()}
            </div>

            <div className="text-sm text-gray-600 dark:text-gray-300 mb-4">
              <p className="mb-2">The wake-up alarm will:</p>
              <ul className="list-disc pl-5 space-y-1">
                <li>Raise bedroom blackout shades</li>
                <li>
                  Monty's Prospect will open to the world
                  <strong> {scheduler.config?.wake_up?.good_morning_delay_minutes || 15} minutes</strong> after this wake up call!
                </li>
                {scheduler.wakeUpStatus?.alarmDeviceEnabled && (
                  scheduler.wakeUpStatus.wakeMode === 'shades_only' ? (
                    <li>Keep the bedside alarm silent (shades only)</li>
                  ) : (
                    <li>
                      Play <strong>{scheduler.wakeUpStatus.wakeMode === 'mp3' && scheduler.wakeUpStatus.mp3Track
                        ? trackName(scheduler.wakeUpStatus.mp3Track)
                        : WAKE_MODE_LABELS[scheduler.wakeUpStatus.wakeMode] || 'Pandora'}</strong>
                      {cardStation && (
                        <span className="ml-1 px-2 py-0.5 rounded-full text-xs whitespace-nowrap bg-green-100 text-green-800 dark:bg-green-900/50 dark:text-green-200">
                          {cardStation}
                        </span>
                      )} at the bedside,
                      snooze <strong>{scheduler.wakeUpStatus.snoozeMinutes} min</strong>
                    </li>
                  )
                )}
              </ul>
            </div>

            <div className="space-y-2">
              <button
                onClick={openWakeUpModal}
                className="w-full bg-green-500 hover:bg-green-600 text-white px-4 py-2 rounded"
              >
                {scheduler.wakeUpStatus?.enabled ? 'Change Wake Up Time' : 'Set Wake Up Time'}
              </button>

              {scheduler.wakeUpStatus?.enabled && (
                <button
                  onClick={handleClearWakeUp}
                  disabled={isClearingWakeUp}
                  className="w-full bg-gray-200 hover:bg-gray-300 text-gray-700 px-4 py-2 rounded text-sm disabled:opacity-50"
                >
                  {isClearingWakeUp ? 'Clearing...' : 'Clear Alarm'}
                </button>
              )}
            </div>

            {/* House remote: Wake-on-LAN for the Great Room Media PC, then the smart plugs */}
            <div className="mt-6 pt-4 border-t border-gray-200 dark:border-gray-700">
              <div className="grid grid-cols-[auto_1fr] items-center gap-y-2">
                <span className="text-sm font-medium text-gray-700 dark:text-gray-300">Great Room - Media PC</span>
                <div className="flex justify-center">
                  <button
                    onClick={handleWakeOnLan}
                    disabled={isWolSending || wolCooldown}
                    className={`relative inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-sm font-medium transition-all ${
                      wolStatus === 'success'
                        ? 'bg-green-100 text-green-700 dark:bg-green-900 dark:text-green-300'
                        : wolStatus === 'error'
                        ? 'bg-red-100 text-red-700 dark:bg-red-900 dark:text-red-300'
                        : isWolSending || wolCooldown
                        ? 'bg-gray-100 text-gray-400 dark:bg-gray-700 dark:text-gray-500 cursor-not-allowed'
                        : 'bg-gray-100 hover:bg-gray-200 text-gray-700 dark:bg-gray-700 dark:hover:bg-gray-600 dark:text-gray-300'
                    }`}
                  >
                    <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M12 2v10M18.4 6.6a9 9 0 1 1-12.8 0" />
                    </svg>
                    {wolStatus === 'success' ? 'Sent!' : wolStatus === 'error' ? 'Failed' : isWolSending ? '...' : 'Wake'}
                    {wolStatus === 'success' && (
                      <span className="absolute -top-1 -right-1 w-2.5 h-2.5 bg-green-400 rounded-full animate-ping" />
                    )}
                  </button>
                </div>
                <PlugRemoteRows />
              </div>
            </div>
          </div>
        )}
      </div>
      
      {/* Wake Up Time Modal - works for both guests and homeowners */}
      {showWakeUpModal && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex justify-center items-center z-50">
          <div className="bg-white dark:bg-gray-800 p-6 rounded-lg shadow-lg w-full max-w-sm mx-4 max-h-[90vh] overflow-y-auto">
            <h3 className="text-xl font-bold mb-4 dark:text-white">
              {guest.isGuest ? (
                <span>{guest.roomEmoji} Set Your Wake Up Time</span>
              ) : (
                'Set Wake Up Time'
              )}
            </h3>

            <p className="mb-4 text-sm text-gray-600 dark:text-gray-300">
              {guest.isGuest ? (
                guest.sharesHomeAlarm
                  ? `Select when you'd like the ${guest.roomLabel} blackout shade to rise. This alarm runs once, and the main floor shades open a few minutes later.`
                  : `Select when you'd like your ${guest.roomLabel} blackout shade to rise.`
              ) : (
                'Select the time for tomorrow\'s wake-up alarm. This will trigger the Rise and Shine scene at that time.'
              )}
            </p>

            <div className="mb-4">
              <label className="block text-sm font-medium mb-2 dark:text-white">Wake Up Time</label>
              <input
                type="time"
                value={wakeUpTime}
                onChange={(e) => setWakeUpTime(e.target.value)}
                className="w-full p-2 border rounded text-lg dark:bg-gray-700 dark:border-gray-600 dark:text-white"
              />
            </div>

            {/* Bedside alarm sound - only when the alarm Pi is enabled */}
            {!guest.isGuest && scheduler.wakeUpStatus?.alarmDeviceEnabled && (
              <>
                <div className="mb-4">
                  <label className="block text-sm font-medium mb-2 dark:text-white">Alarm Sound</label>
                  <div className="grid grid-cols-2 gap-2">
                    {Object.entries(WAKE_MODE_LABELS).map(([mode, label]) => {
                      const piMode = wakeOptions?.modes?.[mode];
                      // Greyed out only when the Pi says so; an unreachable Pi still lets every source be saved
                      const disabled = piMode?.available === false;
                      const selected = wakeSound.wake_mode === mode;
                      const subtitle = disabled ? (piMode?.reason || 'Coming soon') : WAKE_MODE_SUBTITLES[mode];
                      return (
                        <button
                          key={mode}
                          type="button"
                          aria-pressed={selected}
                          disabled={disabled}
                          onClick={() => setWakeSound(prev => ({ ...prev, wake_mode: mode }))}
                          className={`px-2 py-2 rounded border text-sm ${
                            selected
                              ? 'bg-green-500 border-green-500 text-white'
                              : disabled
                              ? 'border-gray-200 text-gray-400 dark:border-gray-700 dark:text-gray-500 cursor-not-allowed'
                              : 'border-gray-300 hover:bg-gray-100 dark:border-gray-600 dark:text-white dark:hover:bg-gray-700'
                          }`}
                        >
                          {label}
                          {subtitle && <span className="block text-xs">{subtitle}</span>}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {wakeSound.wake_mode === 'mp3' && (
                  <div className="mb-4">
                    {!wakeOptions ? (
                      <p className="text-sm text-gray-500 dark:text-gray-400">Loading the Pi's MP3s...</p>
                    ) : wakeOptions.available && wakeOptions.mp3Tracks?.length ? (
                      <select
                        value={wakeSound.mp3_track || wakeOptions.defaults?.mp3Track || ''}
                        onChange={(e) => setWakeSound(prev => ({ ...prev, mp3_track: e.target.value }))}
                        className="w-full p-2 border rounded dark:bg-gray-700 dark:border-gray-600 dark:text-white"
                      >
                        {montyOnlyTracks.length ? (
                          <>
                            <optgroup label="On the Pi">{piTracks.map(trackOption)}</optgroup>
                            <optgroup label="Monty's library">{montyOnlyTracks.map(trackOption)}</optgroup>
                          </>
                        ) : piTracks.map(trackOption)}
                      </select>
                    ) : (
                      <p className="text-sm text-gray-500 dark:text-gray-400">
                        {wakeOptions.reason || 'No MP3s on the Pi'}. The Pi will play its default track.
                      </p>
                    )}
                  </div>
                )}

                {wakeSound.wake_mode === 'pianobar' && stationPicker(
                  'pandora_station', 'Pandora station', pandoraStations.length > 0, wakeOptions?.defaults?.pandoraStation,
                  pandoraStations.map(station => stationOption(station, wakeOptions?.defaults?.pandoraStation))
                )}

                {wakeSound.wake_mode === 'fm' && stationPicker(
                  'radio_station', 'Radio station', radioGroups.length > 0, wakeOptions?.defaults?.radioStation,
                  radioGroups.map(group => (
                    <optgroup key={group.label} label={group.label || 'Stations'}>
                      {group.stations.map(station => stationOption(station, wakeOptions?.defaults?.radioStation))}
                    </optgroup>
                  ))
                )}

                {wakeSound.wake_mode === 'shades_only' ? (
                  <p className="mb-4 text-sm text-gray-600 dark:text-gray-300">
                    The bedside alarm stays silent. The shades still open on schedule.
                  </p>
                ) : (
                  <div className="mb-4">
                    <label htmlFor="snooze-minutes" className="block text-sm font-medium mb-2 dark:text-white">
                      Snooze: {wakeSound.snooze_minutes} min
                    </label>
                    <input
                      id="snooze-minutes"
                      type="range"
                      min="3"
                      max="15"
                      step="1"
                      value={wakeSound.snooze_minutes}
                      onChange={(e) => setWakeSound(prev => ({ ...prev, snooze_minutes: Number(e.target.value) }))}
                      className="w-full accent-green-500"
                    />
                    <div className="flex justify-between text-xs text-gray-500 dark:text-gray-400">
                      <span>3 min</span>
                      <span>15 min</span>
                    </div>
                  </div>
                )}
              </>
            )}

            <div className="flex justify-end space-x-3">
              <button
                onClick={() => setShowWakeUpModal(false)}
                className="px-4 py-2 border rounded hover:bg-gray-100 dark:border-gray-600 dark:hover:bg-gray-700 dark:text-white"
                disabled={isSubmitting}
              >
                Cancel
              </button>
              <button
                onClick={guest.isGuest ? handleSetGuestAlarm : handleSetWakeUpTime}
                className="px-4 py-2 bg-green-500 text-white rounded hover:bg-green-600"
                disabled={isSubmitting}
              >
                {isSubmitting ? 'Setting...' : 'Set Alarm'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default HomePage;