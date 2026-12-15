import { useEffect, useRef } from 'react';
import type { AtlasEvent, ClientConfig, Destination } from '../shared/types';
import { AtlasMap, type Padding } from './map/AtlasMap';
import { FEED_SIZE, type AtlasStore, type Place, type Selection, type Theme } from './store';

interface Props {
  store: AtlasStore;
  config: ClientConfig;
  padding: Padding;
  places: Place[];
  selection: Selection;
  paused: boolean;
  theme: Theme;
  labels: number;
  publicMode?: boolean;
}

/** The thin React shell around the canvas map: it only forwards state. */
export function MapView({ store, config, padding, places, selection, paused, theme, labels, publicMode = false }: Props) {
  const container = useRef<HTMLDivElement>(null);
  const map = useRef<AtlasMap | null>(null);

  useEffect(() => {
    const instance = new AtlasMap(container.current!, {
      home: config.home,
      onSelect: (s) => store.select(s),
    });
    map.current = instance;
    const stop = store.onLive((e) => instance.push(e));
    let previousFilters = store.getSnapshot().filters;
    const stopFilters = store.subscribe(() => {
      const current = store.getSnapshot();
      if (current.filters === previousFilters) return;
      previousFilters = current.filters;
      instance.clearAnimations();
      // Re-seed in chronological order from exactly the same bounded feed shown
      // beside the map; this prevents old-filter rays lingering after a filter change.
      for (const event of current.view.feed.slice(0, FEED_SIZE).reverse()) instance.push(event);
    });
    return () => {
      stopFilters();
      stop();
      instance.destroy();
      map.current = null;
    };
  }, [store, config]);

  useEffect(() => {
    if (config.mode !== 'live' || !publicMode) return;
    let active = true;
    const lastSeen = new Map<string, number>();
    const poll = async () => {
      try {
        const response = await fetch('/api/public/map', { credentials: 'same-origin', cache: 'no-store' });
        if (!response.ok) return;
        const body = await response.json() as { destinations?: Array<Destination & { last: number }> };
        if (!active || !Array.isArray(body.destinations)) return;
        for (const dest of body.destinations) {
          const key = `${dest.lat.toFixed(2)},${dest.lon.toFixed(2)}`;
          const previous = lastSeen.get(key) ?? 0;
          if (dest.last <= previous) continue;
          lastSeen.set(key, dest.last);
          const event: AtlasEvent = {
            id: `public-${key}-${dest.last}`, t: dest.last, instance: '', client: '',
            domain: '', qtype: '', cls: 'allowed', dest,
          };
          map.current?.push(event);
        }
      } catch {
        // Public aggregate map data is optional; the dashboard remains usable offline.
      }
    };
    void poll();
    const timer = window.setInterval(() => { void poll(); }, 3_000);
    return () => { active = false; window.clearInterval(timer); };
  }, [config.mode, publicMode]);

  const { top, right, bottom, left } = padding;
  useEffect(() => map.current?.setPadding({ top, right, bottom, left }), [top, right, bottom, left]);
  useEffect(() => map.current?.setPlaces(places), [places]);
  useEffect(() => map.current?.setSelection(selection), [selection]);
  useEffect(() => map.current?.setPaused(paused), [paused]);
  useEffect(() => map.current?.setLabels(labels > 0, labels), [labels]);
  // The palette lives in CSS; the root's data-theme is set in a layout effect, before this runs.
  useEffect(() => map.current?.readTheme(), [theme]);

  return <div className="map" ref={container} role="img" aria-label="World map of DNS queries" />;
}
