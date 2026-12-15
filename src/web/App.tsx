import { useCallback, useEffect, useLayoutEffect, useState, useSyncExternalStore, type FormEvent } from 'react';
import type { ClientConfig } from '../shared/types';
import { Footer, KioskCaption, Notices, problems, TopBar } from './components/Chrome';
import { Icon } from './components/bits';
import { SidePanel, StatsPanel } from './components/Panels';
import { AdminPanel } from './components/AdminPanel';
import { remember, type UrlOptions } from './config';
import type { Padding } from './map/AtlasMap';
import { MapView } from './MapView';
import type { AtlasStore } from './store';

const WIDE = '(min-width: 1180px)';

function useMedia(query: string): boolean {
  const subscribe = useCallback(
    (notify: () => void) => {
      const media = window.matchMedia(query);
      media.addEventListener('change', notify);
      return () => media.removeEventListener('change', notify);
    },
    [query],
  );
  return useSyncExternalStore(subscribe, () => window.matchMedia(query).matches);
}

const PADDING: Record<'wide' | 'narrow' | 'kiosk' | 'bare', Padding> = {
  // On a wide screen the panels float over the map, so the world is fitted between them.
  wide: { top: 86, right: 400, bottom: 70, left: 356 },
  narrow: { top: 14, right: 12, bottom: 14, left: 12 },
  kiosk: { top: 36, right: 36, bottom: 92, left: 36 },
  bare: { top: 24, right: 24, bottom: 24, left: 24 },
};

interface Props {
  store: AtlasStore;
  config: ClientConfig;
  initialUrl: UrlOptions;
  startSource: () => void;
}

export function App({ store, config, initialUrl, startSource }: Props) {
  const snap = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const wide = useMedia(WIDE);
  const [kiosk, setKiosk] = useState(initialUrl.kiosk);
  const [tab, setTab] = useState<'feed' | 'stats'>('feed');
  const [authState, setAuthState] = useState<'checking' | 'required' | 'ready'>('checking');
  const [authRole, setAuthRole] = useState<'user' | 'admin' | null>(null);
  const [otp, setOtp] = useState('');
  const [authError, setAuthError] = useState('');
  const [authBusy, setAuthBusy] = useState(false);
  const [showLogin, setShowLogin] = useState(false);
  const [adminOpen, setAdminOpen] = useState(false);
  const [authorizedClientIds, setAuthorizedClientIds] = useState<string[]>([]);
  const bare = kiosk && initialUrl.bare;

  useEffect(() => {
    if (config.mode === 'demo') { setAuthState('ready'); return; }
    let active = true;
    fetch('/api/auth/me', { credentials: 'same-origin', cache: 'no-store' })
      .then(async (r) => { if (!active) return; if (!r.ok) { setAuthState('required'); return; } const identity = await r.json() as { role?: 'user' | 'admin' }; if (!active) return; setAuthRole(identity.role === 'admin' ? 'admin' : 'user'); setAuthState('ready'); })
      .catch(() => { if (active) setAuthState('required'); });
    return () => { active = false; };
  }, [config.mode]);

  useEffect(() => {
    if (config.mode === 'demo' || authState === 'ready') startSource();
  }, [config.mode, authState, startSource]);

  useEffect(() => {
    if (config.mode !== 'live' || authState !== 'ready') { setAuthorizedClientIds([]); return; }
    let active = true;
    fetch('/api/auth/client-ids', { credentials: 'same-origin', cache: 'no-store' })
      .then(async (response) => {
        if (!response.ok) throw new Error('Client ID catalog unavailable');
        return response.json() as Promise<{ clients: string[] }>;
      })
      .then((payload) => { if (active) setAuthorizedClientIds([...new Set(payload.clients.filter((id) => typeof id === 'string' && id.length > 0))]); })
      .catch(() => { if (active) setAuthorizedClientIds([]); });
    return () => { active = false; };
  }, [config.mode, authState, authRole]);

  const submitOtp = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault(); setAuthBusy(true); setAuthError('');
    try {
      const response = await fetch('/api/auth/verify', { method: 'POST', credentials: 'same-origin',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: otp }) });
      if (!response.ok) throw new Error(response.status === 429 ? 'Quá nhiều lần thử. Hãy đợi 15 phút.' : 'OTP không đúng hoặc đã hết hạn.');
      window.location.reload();
    } catch (error) { setAuthError(error instanceof Error ? error.message : 'Không thể xác thực.'); }
    finally { setAuthBusy(false); }
  };

  useLayoutEffect(() => {
    document.documentElement.dataset.theme = snap.theme;
    remember('theme', snap.theme);
  }, [snap.theme]);

  useEffect(() => {
    if (!config.privacyForced) remember('privacy', snap.privacy ? 'on' : 'off');
  }, [snap.privacy, config.privacyForced]);

  const toggleKiosk = useCallback((next: boolean) => {
    setKiosk(next);
    const url = new URL(window.location.href);
    if (next) url.searchParams.set('kiosk', '');
    else url.searchParams.delete('kiosk');
    window.history.replaceState(null, '', url.pathname + url.search.replace(/=(?=&|$)/g, '') + url.hash);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (target && /^(INPUT|SELECT|TEXTAREA)$/.test(target.tagName)) {
        if (e.key === 'Escape') target.blur();
        return;
      }
      const s = store.getSnapshot();
      switch (e.key.toLowerCase()) {
        case ' ':
          if (target?.tagName === 'BUTTON') return;
          e.preventDefault();
          store.setPaused(!s.paused);
          break;
        case 'p':
          if (!config.privacyForced) store.setPrivacy(!s.privacy);
          break;
        case 't':
          store.setTheme(s.theme === 'dark' ? 'light' : 'dark');
          break;
        case 'k':
          toggleKiosk(!kiosk);
          break;
        case 'escape':
          if (s.selection) store.select(null);
          else if (kiosk) toggleKiosk(false);
          break;
        default:
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [store, config.privacyForced, kiosk, toggleKiosk]);

  // On a narrow screen a selection is only visible on the feed tab.
  const hasDetail = snap.view.detail !== null;
  useEffect(() => {
    if (hasDetail) setTab('feed');
  }, [hasDetail]);

  const padding = bare ? PADDING.bare : kiosk ? PADDING.kiosk : wide ? PADDING.wide : PADDING.narrow;
  const labels = kiosk ? 12 : wide ? 8 : 4;
  const panel = { store, snap, windowMinutes: config.windowMinutes, privacyForced: config.privacyForced, adminMode: authRole === 'admin', deviceOptions: authorizedClientIds };
  const issues = config.mode === 'demo' || authRole === 'admin' ? problems(snap, config) : [];

  const isPublic = config.mode === 'live' && authState !== 'ready';
  if (isPublic && showLogin) {
    return <main className="auth-screen">
      <button className="auth-back" type="button" onClick={() => setShowLogin(false)}>← Back to Public Dashboard</button>
      <form className="auth-card" onSubmit={submitOtp}>
        <p className="auth-eyebrow">DUC DNS · PRIVATE ACCESS</p>
        <h1>{authState === 'checking' ? 'Checking session' : 'Telegram OTP sign-in'}</h1>
        {authState === 'checking' ? <p>Đang kiểm tra phiên đăng nhập…</p> : <>
          <p>Gửi lệnh <code>/otp</code> cho Telegram Bot đã đăng ký. Nhập mã 8 chữ số bot gửi cho bạn.</p>
          <label htmlFor="atlas-otp">One-time password</label>
          <input id="atlas-otp" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{8}" maxLength={8} value={otp} onChange={(e) => setOtp(e.target.value)} required />
          {authError && <p className="auth-error" role="alert">{authError}</p>}
          <button type="submit" disabled={authBusy || otp.length !== 8}>{authBusy ? 'Verifying…' : 'Sign in'}</button>
          <small>OTP có hiệu lực 15 phút và chỉ dùng một lần. Sau khi đăng nhập, phiên được giữ trong trình duyệt hiện tại và tự mất khi đóng trình duyệt hoặc bấm Sign out.</small>
        </>}
      </form>
    </main>;
  }

  return (
    <div className="app" data-kiosk={kiosk} data-tab={isPublic ? 'stats' : tab} data-mode={config.mode}>
      <MapView
        store={store}
        config={config}
        padding={padding}
        places={snap.view.places}
        selection={snap.selection}
        paused={snap.paused}
        theme={snap.theme}
        labels={labels}
        publicMode={isPublic}
      />
      <div className="vignette" aria-hidden />
      {kiosk ? (
        <>
          {!bare && <KioskCaption snap={snap} config={config} />}
          {bare && config.mode === 'demo' && <p className="kiosk-demo kiosk-demo-bare">synthetic demo</p>}
          <button type="button" className="kiosk-exit" onClick={() => toggleKiosk(false)} title="Leave kiosk mode (Esc)">
            <Icon name="close" size={14} /> Exit kiosk
          </button>
        </>
      ) : (
        <>
          <TopBar store={store} snap={snap} config={config} onKiosk={() => toggleKiosk(true)}
            authRole={isPublic ? null : authRole}
            onLogin={() => setShowLogin(true)}
            onAdminConsole={() => setAdminOpen((v) => !v)}
            onSignOut={async () => { await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' }); window.location.reload(); }} />
          <nav className="tabs" aria-label="Panels" hidden={isPublic}>
            <button type="button" aria-pressed={tab === 'feed'} onClick={() => setTab('feed')}>
              Feed
            </button>
            <button type="button" aria-pressed={tab === 'stats'} onClick={() => setTab('stats')}>
              Counters
            </button>
          </nav>
          {authRole === 'admin' && <AdminPanel open={adminOpen} onClose={() => setAdminOpen(false)} />}
          <StatsPanel {...panel} publicMode={isPublic} />
          {!isPublic && <SidePanel {...panel} />}
          <Footer store={store} snap={snap} config={config} />
        </>
      )}
      <Notices items={issues} />
      {snap.paused && !kiosk && <p className="paused-flag">Animation paused</p>}
    </div>
  );
}
