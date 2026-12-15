#!/bin/bash
# Restart the Govee BLE reader service (requires sudo)
# Convenience wrapper so you don't have to remember the systemctl command.

echo "🔄 Restarting Govee reader..."
START=$(date +%s)

if [ "$EUID" -ne 0 ]; then
    echo "⚠️  This script requires sudo privileges"
    echo "Running: sudo systemctl restart govee-reader.service"
    sudo systemctl restart govee-reader.service
else
    systemctl restart govee-reader.service
fi

# Wait (up to 25 s) for the NEW reader's first write; it writes 15 s after
# starting, so reading sooner would show the old process's file.
READINGS=/home/monty/monty/data/govee_readings.json
for _ in $(seq 25); do
    [ "$(stat -c %Y "$READINGS" 2>/dev/null || echo 0)" -gt "$START" ] && break
    sleep 1
done

if systemctl is-active --quiet govee-reader.service; then
    echo "✅ Govee reader restarted successfully"
    echo ""
    echo "Startup line (which radio it bound to):"
    journalctl -u govee-reader.service --since "@$START" --no-pager | grep -m1 "Scanning" || true
    echo ""
    echo "Current readings:"
    if [ -f "$READINGS" ]; then
        python3 -c "import json; d=json.load(open('/home/monty/monty/data/govee_readings.json')); [print(f'  {v[\"label\"]:<14} {v[\"temp_f\"]}F  {v[\"humidity\"]}%') for v in d['rooms'].values()]" 2>/dev/null || echo "  (readings file present; run 'cat data/govee_readings.json')"
    else
        echo "  (no readings file yet — give it ~15s)"
    fi
else
    echo "❌ Failed to restart Govee reader"
    echo ""
    echo "Check logs with: journalctl -u govee-reader.service -f"
    exit 1
fi
