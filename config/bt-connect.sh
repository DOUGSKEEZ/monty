#!/bin/bash
#
# bt-connect.sh - connect Monty to the Klipsch The Fives through the USB Bluetooth
# dongle. Called by the backend's BluetoothService:
#   connect | disconnect | status | init | wakeup | debug
#
# How a cold start goes (Doug's observations + logs, 2025-2026): the first page
# wakes the speaker but usually doesn't connect. Its first audio link, if one
# comes up, drops 1-5 s after it appears. A later connection sticks, and the
# aptX HD link settles a few seconds after that.
#
# Doug's original script (May 2025) got through that by paging, letting BlueZ
# finish (`bluetoothctl -- connect` waits for BlueZ's answer), waiting 8 s,
# checking, pausing 3 s and paging again. Its check always came after the
# speaker's drop, so it paged a second time when the speaker was ready for it.
# This script keeps that rhythm, and gives up after about as long as the
# original did (~40 s). The aim: this script, not the backend or the scheduler,
# gets the speaker from asleep to playing.
#
# `connect` exit codes (BluetoothService acts on them):
#   0 = audio ready: the speaker's sink held for SETTLE seconds
#   1 = the speaker never answered: off, not on its Bluetooth input, or out of range
#   2 = the speaker answered, but its audio never held before the time ran out
#   3 = Monty's side: the USB dongle is missing or off, or the speaker isn't paired with it
#
# No sudo anywhere, so a run by hand is safe (`bt-connect.sh status`, `debug`).

ACTION=$1
SPEAKER_MAC="54:B7:E5:87:7B:73"
SPEAKER_NAME="Klipsch The Fives"
# The speaker is paired with the TP-Link UB500 dongle. Never use the PC's own
# radio: it is weak, and it is busy scanning the Govee sensors.
DONGLE_MAC="E0:D3:62:EA:29:10"
# Ask only for the playback direction (Monty -> speaker). The Fives also offer
# the reverse direction, which once came up instead: "connected", but silent
# (Oct 31 2026).
A2DP_SINK_UUID="0000110b-0000-1000-8000-00805f9b34fb"
SPEAKER_SINK="bluez_sink.${SPEAKER_MAC//:/_}"
SPEAKER_CARD="/card/bluez_card.${SPEAKER_MAC//:/_}/bluez"

BUDGET=${BT_CONNECT_BUDGET:-40}  # seconds to keep paging (BluetoothService passes its own).
                                 # Doug: the original gave up within 30-40 s, and waiting
                                 # longer only makes a failure take longer
SETTLE=10        # the audio must hold this long. In all 19 cold starts in Nov 2026 that
                 # reached audio, the first audio link dropped 1-5 s after it appeared.
                 # The original checked 8 s after BlueZ answered, then gave the sink 3 s.
                 # Audio that is up when the time runs out still gets these seconds.
REPAGE_GAP=11    # page again this long after BlueZ answers = the original's 8 s wait + 3 s pause
DROP_GAP=6       # ...and at least this long after the audio drops. The original's next page
                 # came 6-10 s after the speaker's 1-5 s drop
PAGE_MIN_LEFT=5  # no new page with less time left than this. An awake speaker's audio comes up
                 # ~3-4 s after a page; anything later can't count, and the speaker would
                 # connect after Monty had already reported a failure
LINK_NO_AUDIO=10 # a classic link this old with no audio: page anyway, so BlueZ sets up audio on it
LINK_STUCK=25    # ...and this old, still with no audio: only noted in the log for now. Tearing
                 # a link down mid-wake broke a cold start once (Nov 19), so no disconnect
                 # until a trace shows one is needed
PREFER_HIFI=1    # after the audio holds, ask for aptX HD if a fallback left the speaker on SBC,
CODEC_ROOM=14    # but only with this many seconds left (8 for the sink to come back + CODEC_SETTLE
                 # + 1). In practice that means a connect to awake speakers, not a cold start
PREFERRED_CODEC="aptx_hd"
CODEC_SETTLE=5   # the sink that the codec switch recreates must hold this long

# The backend's environment finds PulseAudio's system socket by itself; this
# makes a run by hand find it too.
export PULSE_SERVER=${PULSE_SERVER:-unix:/var/run/pulse/native}

T0=$(date +%s%N)
elapsed_ms() { echo $(( ($(date +%s%N) - T0) / 1000000 )); }
log() {
  local ms; ms=$(elapsed_ms)
  printf '[+%d.%ds] %s\n' $((ms / 1000)) $(((ms % 1000) / 100)) "$*"
}

# --- Monty's side: which radio, and is the speaker paired with it ---

# hci numbers shuffle across reboots, so find the dongle by its address.
find_dongle() {
  local path addr
  for path in $(busctl --list tree org.bluez 2>/dev/null | grep -E '^/org/bluez/hci[0-9]+$'); do
    addr=$(busctl get-property org.bluez "$path" org.bluez.Adapter1 Address 2>/dev/null | awk -F'"' '{print $2}')
    if [ "$addr" = "$DONGLE_MAC" ]; then
      echo "${path##*/}"
      return 0
    fi
  done
  return 1
}

# Sets HCI, ADAPTER and DEVICE. Every speaker operation goes through $DEVICE,
# which lives under the dongle, so nothing can land on the onboard radio.
use_dongle() {
  HCI=$(find_dongle) || return 1
  ADAPTER="/org/bluez/$HCI"
  DEVICE="$ADAPTER/dev_${SPEAKER_MAC//:/_}"
}

prop() { busctl get-property org.bluez "$1" "$2" "$3" 2>/dev/null | awk '{print $2}'; }
dongle_powered() { [ "$(prop "$ADAPTER" org.bluez.Adapter1 Powered)" = "true" ]; }
speaker_paired() { [ "$(prop "$DEVICE" org.bluez.Device1 Paired)" = "true" ]; }
speaker_connected() { [ "$(prop "$DEVICE" org.bluez.Device1 Connected)" = "true" ]; }

power_on_dongle() {
  dongle_powered && return 0
  busctl set-property org.bluez "$ADAPTER" org.bluez.Adapter1 Powered b true 2>/dev/null
  sleep 1
  dongle_powered
}

# --- What the speaker is doing right now ---

has_sink() { pactl list short sinks 2>/dev/null | grep -q "$SPEAKER_SINK"; }

# The dongle's links to the speaker: ACL = classic (can carry audio),
# LE = low energy (can't), both, or none.
link_type() {
  local lines t=""
  lines=$(hcitool -i "$HCI" con 2>/dev/null | grep "$SPEAKER_MAC")
  echo "$lines" | grep -q " ACL " && t="ACL"
  echo "$lines" | grep -q " LE " && t="${t:+$t+}LE"
  echo "${t:-none}"
}

# Who started the classic link: CENTRAL = Monty did, PERIPHERAL = the speaker did.
link_role() {
  hcitool -i "$HCI" con 2>/dev/null | grep " ACL $SPEAKER_MAC" |
    grep -oE 'lm (CENTRAL|PERIPHERAL|MASTER|SLAVE)' | awk '{print $2}' | head -1
}

codec() { pactl send-message "$SPEAKER_CARD" get-codec 2>/dev/null | tr -d '"'; }

want_hifi() {
  local c; c=$(codec)
  [ -n "$c" ] && [ "$c" != "$PREFERRED_CODEC" ] &&
    pactl send-message "$SPEAKER_CARD" list-codecs 2>/dev/null | grep -q "\"$PREFERRED_CODEC\""
}

# --- Paging: one request to BlueZ at a time, and let it finish ---

PAGE_PID=""
PAGES=0
PAGE_OUT=$(mktemp -t bt-page.XXXXXX 2>/dev/null)
cleanup() {
  [ -n "$PAGE_PID" ] && kill "$PAGE_PID" 2>/dev/null
  [ -n "$PAGE_OUT" ] && rm -f "$PAGE_OUT"
}
trap cleanup EXIT

# The page runs in the background, so the speaker can be watched every second
# while BlueZ works. Its reply timeout is generous: once (Nov 21 noon) BlueZ took
# more than 20 s to answer. 45 s covers the kernel's 40 s connection timeout.
# Giving up on the reply doesn't stop BlueZ, and a later page just gets "InProgress".
PAGE_TIMEOUT=45
start_page() {
  local ms_left=$(( BUDGET * 1000 - $(elapsed_ms) ))
  [ "$ms_left" -lt $((PAGE_MIN_LEFT * 1000)) ] && return 1
  [ "$ms_left" -gt $((PAGE_TIMEOUT * 1000)) ] && ms_left=$((PAGE_TIMEOUT * 1000))
  : > "$PAGE_OUT"
  dbus-send --system --print-reply --reply-timeout="$ms_left" --dest=org.bluez \
    "$DEVICE" org.bluez.Device1.ConnectProfile string:"$A2DP_SINK_UUID" > "$PAGE_OUT" 2>&1 &
  PAGE_PID=$!
  PAGES=$((PAGES + 1))
  log "Page $PAGES: asking the speaker for playback"
}

page_running() { [ -n "$PAGE_PID" ] && kill -0 "$PAGE_PID" 2>/dev/null; }

# BlueZ's answer, short: "connected", or the error (Failed: Host is down, InProgress...).
# Only for the log. A "connected" answer is not proof of audio (Nov 21 21:56), so
# decisions are made only from the sink and the link.
page_answer() {
  if grep -q "method return" "$PAGE_OUT"; then
    echo "connected"
  else
    grep -m1 -oE 'Error [^ ]+.*' "$PAGE_OUT" |
      sed -E 's/^Error org\.(bluez|freedesktop\.DBus)\.Error\.//' | cut -c1-80 | grep . || echo "no answer"
  fi
}

disconnect_speaker() {
  dbus-send --system --print-reply --reply-timeout=10000 --dest=org.bluez \
    "$DEVICE" org.bluez.Device1.Disconnect > /dev/null 2>&1
}

# --- connect ---

do_connect() {
  echo "Connecting to $SPEAKER_NAME..."
  if [ -z "$PAGE_OUT" ]; then
    echo "❌ Couldn't create a temp file for BlueZ's answers"
    exit 3
  fi
  # Give a freshly restarted bluetoothd up to 10 s to bring the dongle back
  local tries=0
  until use_dongle && power_on_dongle && speaker_paired; do
    tries=$((tries + 1))
    if [ "$tries" -ge 10 ]; then
      if [ -z "$HCI" ]; then
        echo "❌ Monty's USB Bluetooth dongle ($DONGLE_MAC) isn't available - is it plugged in?"
      elif ! dongle_powered; then
        echo "❌ Couldn't power on Monty's USB Bluetooth dongle ($HCI)"
      else
        echo "❌ The speaker isn't paired with Monty's USB Bluetooth dongle ($DONGLE_MAC)"
      fi
      exit 3
    fi
    HCI=""
    sleep 1
  done
  log "Using the USB dongle ($HCI); will keep trying for ${BUDGET}s"

  local now link last_link="" link_since="" sink_since="" settle=$SETTLE
  local deadline=$((BUDGET * 1000)) answered_at=-100000 dropped_at=-100000
  local heard=0 sinks=0 drops=0 codec_tried=0 switching=0 grace_until=0 stuck_done=0 ans
  while :; do
    now=$(elapsed_ms)

    # BlueZ finished the last page
    if [ -n "$PAGE_PID" ] && ! page_running; then
      wait "$PAGE_PID" 2>/dev/null
      PAGE_PID=""
      ans=$(page_answer)
      log "BlueZ answered page $PAGES: $ans"
      answered_at=$now
      case $ans in
        connected|*InProgress*|*AlreadyConnected*|*busy*) heard=1 ;;
      esac
    fi

    link=$(link_type)
    if [ "$link" != "$last_link" ]; then
      case $link in
        ACL*) log "Link to speaker: $link (Monty is $(link_role))" ;;
        *) log "Link to speaker: $link" ;;
      esac
      last_link=$link
    fi
    case $link in
      ACL*) [ -z "$link_since" ] && link_since=$now; heard=1 ;;
      *) link_since="" ;;
    esac
    [ "$link" = "LE" ] && heard=1   # awake enough to talk, though LE can't carry audio

    if has_sink; then
      heard=1
      switching=0
      if [ -z "$sink_since" ]; then
        sink_since=$now
        sinks=$((sinks + 1))
        log "Audio sink appeared (codec $(codec))"
      fi
      if [ $((now - sink_since)) -ge $((settle * 1000)) ]; then
        if [ "$PREFER_HIFI" = 1 ] && [ "$codec_tried" = 0 ] && want_hifi; then
          # Only now, with the speaker's drop window long past: the one time a switch
          # was tried 4 s after the sink appeared (Nov 21 noon), the sink died.
          codec_tried=1
          if [ $((deadline - now)) -lt $((CODEC_ROOM * 1000)) ]; then
            log "Audio held ${settle}s on $(codec) - no time left to ask for $PREFERRED_CODEC"
          else
            log "Audio held ${settle}s on $(codec) - asking for $PREFERRED_CODEC"
            if pactl send-message "$SPEAKER_CARD" switch-codec "\"$PREFERRED_CODEC\"" > /dev/null 2>&1; then
              sink_since=""
              settle=$CODEC_SETTLE
              switching=1   # the switch recreates the sink; give it 8 s before calling it a drop
              grace_until=$((now + 8000))
              sleep 1
              continue
            fi
            log "Codec switch refused - staying on $(codec)"
          fi
        fi
        log "Audio held ${settle}s - ready (codec $(codec), Monty is $(link_role), $PAGES page(s))"
        echo "✅ Success! Audio sink is ready for playback"
        exit 0
      fi
    elif [ "$switching" = 1 ] && [ "$now" -lt "$grace_until" ]; then
      :   # codec switch in progress
    else
      if [ "$switching" = 1 ]; then
        switching=0
        log "Audio didn't come back after the codec switch"
        settle=$SETTLE
        dropped_at=$now
      fi
      if [ -n "$sink_since" ]; then
        drops=$((drops + 1))
        log "Audio sink dropped after $(((now - sink_since) / 1000))s"
        sink_since=""
        settle=$SETTLE
        dropped_at=$now
      fi
      if [ -n "$link_since" ] && [ "$stuck_done" = 0 ] && [ $((now - link_since)) -ge $((LINK_STUCK * 1000)) ]; then
        stuck_done=1
        log "Classic link up ${LINK_STUCK}s with no audio (leaving it alone)"
      fi
      # Page again in the original's rhythm. A classic link with no audio gets
      # LINK_NO_AUDIO s for BlueZ and the speaker to set audio up on their own.
      if ! page_running &&
         [ $((now - answered_at)) -ge $((REPAGE_GAP * 1000)) ] &&
         [ $((now - dropped_at)) -ge $((DROP_GAP * 1000)) ] &&
         { [ -z "$link_since" ] || [ $((now - link_since)) -ge $((LINK_NO_AUDIO * 1000)) ]; }; then
        start_page
      fi
    fi

    # Out of time: stop, unless the audio is up and still settling (it gets SETTLE s)
    [ "$(elapsed_ms)" -ge "$deadline" ] && [ -z "$sink_since" ] && break
    sleep 1
  done

  if page_running; then
    log "BlueZ still hadn't answered page $PAGES"
  fi
  log "Out of time: $PAGES page(s), audio appeared $sinks time(s), dropped $drops time(s), link now $(link_type)"
  if [ "$heard" = 1 ]; then
    echo "❌ The speakers answered, but their audio never held"
    exit 2
  fi
  echo "❌ The speakers never answered (off, not set to Bluetooth, or out of range)"
  exit 1
}

case "$ACTION" in
  connect)
    do_connect
    ;;

  init)
    if use_dongle && power_on_dongle; then
      echo "Bluetooth subsystems initialized (USB dongle $HCI is on)."
      exit 0
    fi
    echo "❌ Monty's USB Bluetooth dongle ($DONGLE_MAC) isn't available"
    exit 3
    ;;

  wakeup)
    # One page and its answer (the API has a wakeup call; the app doesn't use it)
    use_dongle || { echo "❌ USB Bluetooth dongle ($DONGLE_MAC) not found"; exit 3; }
    [ -n "$PAGE_OUT" ] || { echo "❌ Couldn't create a temp file for BlueZ's answers"; exit 3; }
    BUDGET=25
    start_page
    while page_running; do sleep 1; done
    log "BlueZ answered: $(page_answer)"
    echo "Wake-up sequence completed. Try connecting now."
    exit 0
    ;;

  disconnect)
    echo "Disconnecting from $SPEAKER_NAME..."
    use_dongle || { echo "❌ USB Bluetooth dongle ($DONGLE_MAC) not found"; exit 3; }
    disconnect_speaker
    exit 0
    ;;

  status)
    # BluetoothService reads these exact phrases
    echo "Checking connection status..."
    if use_dongle && speaker_connected; then
      echo "Speakers are connected"
      if has_sink; then
        echo "Audio sink exists and is ready for playback"
        exit 0
      fi
      echo "No audio sink detected"
      exit 3
    fi
    echo "Speakers are not connected"
    exit 1
    ;;

  debug)
    echo "Bluetooth service: $(systemctl is-active bluetooth)"
    echo "Radios:"
    for p in $(busctl --list tree org.bluez 2>/dev/null | grep -E '^/org/bluez/hci[0-9]+$'); do
      echo "  ${p##*/} $(busctl get-property org.bluez "$p" org.bluez.Adapter1 Address 2>/dev/null | awk -F'"' '{print $2}') powered=$(prop "$p" org.bluez.Adapter1 Powered)"
    done
    if ! use_dongle; then
      echo "USB dongle $DONGLE_MAC: NOT FOUND"
      exit 0
    fi
    echo "USB dongle: $HCI ($DONGLE_MAC)"
    echo "Speaker on the dongle: paired=$(prop "$DEVICE" org.bluez.Device1 Paired) bonded=$(prop "$DEVICE" org.bluez.Device1 Bonded) trusted=$(prop "$DEVICE" org.bluez.Device1 Trusted) connected=$(prop "$DEVICE" org.bluez.Device1 Connected)"
    echo "Link: $(link_type) $(link_role)"
    if has_sink; then
      echo "Audio sink: yes ($SPEAKER_SINK, codec $(codec))"
    else
      echo "Audio sink: no"
    fi
    if pgrep -f "pulseaudio.*--system" > /dev/null || [ -S /var/run/pulse/native ]; then
      echo "PulseAudio: running (system mode)"
    else
      echo "PulseAudio: NOT running"
    fi
    exit 0
    ;;

  *)
    echo "Usage: $0 {connect|disconnect|status|init|wakeup|debug}"
    echo
    echo "  connect     - Connect to the $SPEAKER_NAME and wait until their audio holds"
    echo "  disconnect  - Disconnect from the speakers"
    echo "  status      - Show current connection status"
    echo "  init        - Make sure the USB Bluetooth dongle is powered on"
    echo "  wakeup      - Page the speakers once, without waiting for audio"
    echo "  debug       - Show Bluetooth and audio details"
    exit 1
    ;;
esac
