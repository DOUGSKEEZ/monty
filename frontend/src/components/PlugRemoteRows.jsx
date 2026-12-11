import React, { useState, useEffect, useRef } from 'react';
import { plugsApi } from '../utils/api';

const POLL_MS = 30000; // picks up scheduled switches and presses of the plug's own button

// How each plug's button looks, by plug id. A plug not listed gets DEFAULT_LOOK.
const LOOKS = {
  summer: { color: 'green', icon: 'tree' },
  autumn: { color: 'amber', icon: 'tree' },
};
const DEFAULT_LOOK = { color: 'amber', icon: 'power' };

// Lit = tinted fill + a soft halo in the plug's color. Full class names only:
// Tailwind keeps CSS just for class names it finds written out in the source.
const LIT = {
  green: 'bg-emerald-100 hover:bg-emerald-200 text-emerald-800 ring-1 ring-emerald-300 shadow-lg shadow-emerald-400/60 dark:bg-emerald-900 dark:hover:bg-emerald-800 dark:text-emerald-200 dark:ring-emerald-600 dark:shadow-emerald-500/40',
  amber: 'bg-amber-100 hover:bg-amber-200 text-amber-800 ring-1 ring-amber-300 shadow-lg shadow-amber-400/60 dark:bg-amber-900 dark:hover:bg-amber-800 dark:text-amber-200 dark:ring-amber-600 dark:shadow-amber-500/40',
};
const UNLIT = 'bg-gray-100 hover:bg-gray-200 text-gray-700 dark:bg-gray-700 dark:hover:bg-gray-600 dark:text-gray-300';
const OFFLINE = 'bg-gray-100 text-gray-400 opacity-60 cursor-not-allowed dark:bg-gray-700 dark:text-gray-500';
const FAILED = 'bg-red-100 text-red-700 dark:bg-red-900 dark:text-red-300';
const BUTTON_BASE = 'inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-sm font-medium transition-all duration-300';

function Icon({ kind, filled }) {
  if (kind === 'tree') {
    return (
      <svg className="w-4 h-4" fill={filled ? 'currentColor' : 'none'} stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2}>
        <path strokeLinecap="round" strokeLinejoin="round" d="M12 3 7 10h3l-4 6h12l-4-6h3l-5-7ZM12 16v5" />
      </svg>
    );
  }
  return (
    <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2}>
      <path strokeLinecap="round" strokeLinejoin="round" d="M12 2v10M18.4 6.6a9 9 0 1 1-12.8 0" />
    </svg>
  );
}

/** Plugs in config order, one row per group; a plug with no group gets a row of its own. */
function toRows(plugs) {
  const rows = [];
  for (const plug of plugs) {
    const label = plug.group || plug.name;
    let row = rows.find(r => r.label === label);
    if (!row) rows.push(row = { label, plugs: [] });
    row.plugs.push(plug);
  }
  return rows;
}

/**
 * The smart plugs as rows of the home page's remote grid, under the Media PC
 * row: label + buttons, one row per group (e.g. "LED Trees": Summer, Autumn).
 * A glowing button means that plug is on; tapping switches it. Renders nothing
 * until the backend answers, so no plugs (or an older backend) means no rows.
 */
export default function PlugRemoteRows() {
  const [plugs, setPlugs] = useState(null);
  const [busy, setBusy] = useState({});     // id -> true while a command is in flight
  const [failed, setFailed] = useState({}); // id -> true for a few seconds after a failed command
  // Bumped when a tap starts and when it ends. A poll that began before either
  // drops its answer, so a slow poll (an unplugged plug takes 2.5 s) can't
  // overwrite the state the tap just returned.
  const generation = useRef(0);

  useEffect(() => {
    let alive = true;
    const load = () => {
      const started = generation.current;
      plugsApi.list()
        .then(r => { if (alive && started === generation.current) setPlugs(r.plugs); })
        .catch(() => {});
    };
    load();
    const timer = setInterval(load, POLL_MS);
    return () => { alive = false; clearInterval(timer); };
  }, []);

  const toggle = async (plug) => {
    generation.current += 1;
    setBusy(b => ({ ...b, [plug.id]: true }));
    try {
      const r = await (plug.on ? plugsApi.off(plug.id) : plugsApi.on(plug.id));
      setPlugs(ps => ps.map(p => (p.id === r.plug.id ? r.plug : p)));
    } catch {
      setFailed(f => ({ ...f, [plug.id]: true }));
      setTimeout(() => setFailed(f => ({ ...f, [plug.id]: false })), 3000);
    } finally {
      generation.current += 1;
      setBusy(b => ({ ...b, [plug.id]: false }));
    }
  };

  if (!plugs || plugs.length === 0) return null;

  return toRows(plugs).map(row => (
    <React.Fragment key={row.label}>
      <span className="text-sm font-medium text-gray-700 dark:text-gray-300">{row.label}</span>
      <div className="flex justify-center flex-wrap gap-2">
        {row.plugs.map(plug => {
          const look = LOOKS[plug.id] || DEFAULT_LOOK;
          const offline = !plug.reachable;
          const lit = plug.on === true;
          const style = failed[plug.id] ? FAILED : offline ? OFFLINE : lit ? LIT[look.color] : UNLIT;
          const showName = plug.name !== row.label; // a plug alone on its row is named by the row
          return (
            <button
              key={plug.id}
              onClick={() => toggle(plug)}
              disabled={offline || !!busy[plug.id]}
              aria-pressed={lit}
              aria-label={showName ? undefined : plug.name}
              title={offline ? `${plug.name} isn't answering (unplugged?)` : `Turn ${plug.name} ${lit ? 'off' : 'on'}`}
              className={`${BUTTON_BASE} ${style} ${busy[plug.id] ? 'opacity-60' : ''}`}
            >
              <Icon kind={look.icon} filled={lit} />
              {showName && plug.name}
            </button>
          );
        })}
      </div>
    </React.Fragment>
  ));
}
