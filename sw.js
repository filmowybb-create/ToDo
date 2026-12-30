/* Zadania – service worker: działanie offline i obsługa kliknięć w powiadomienia */
const CACHE = 'zadania-v17';
const SHELL = ['./', 'index.html', 'css/app.css', 'js/util.js', 'js/store.js', 'js/google.js', 'js/app.js', 'manifest.webmanifest', 'icons/icon.svg', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/badge.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});

// Pliki aplikacji: najpierw sieć (żeby szybko dostawać aktualizacje), przy braku sieci – kopia z pamięci.
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  // zawsze pytamy serwer o nowszą wersję (z pominięciem pamięci podręcznej przeglądarki), bez sieci – kopia z pamięci
  const fresh = e.request.mode === 'navigate' ? fetch(e.request.url, { cache: 'no-cache' }) : fetch(e.request, { cache: 'no-cache' });
  e.respondWith(
    fresh.then(r => {
      if (r.ok) { const copy = r.clone(); caches.open(CACHE).then(c => c.put(e.request, copy)); }
      return r;
    }).catch(() => caches.match(e.request, { ignoreSearch: true }).then(r => r || caches.match('index.html')))
  );
});

self.addEventListener('notificationclick', e => {
  e.notification.close();
  const id = e.notification.data && e.notification.data.id;
  e.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    if (all.length) { const c = all[0]; await c.focus(); if (id) c.postMessage({ open: id }); return; }
    await self.clients.openWindow('./' + (id ? '#item=' + id : ''));
  })());
});

/* ---------- Powiadomienia push z serwera ----------
   Serwer wysyła pusty sygnał, a treść powiadomień pobieramy stąd z serwera (dla tego urządzenia). */
const DEFAULT_SERVER = 'https://zadania.filmowybb.workers.dev';
function serverUrl() {
  return new Promise(res => {
    try {
      const r = indexedDB.open('zadania', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('kv');
      r.onerror = () => res('');
      r.onsuccess = () => {
        try {
          const q = r.result.transaction('kv', 'readonly').objectStore('kv').get('state');
          q.onsuccess = () => res(((q.result && q.result.settings && q.result.settings.serverUrl) || DEFAULT_SERVER).replace(/\/+$/, ''));
          q.onerror = () => res('');
        } catch (_) { res(''); }
      };
    } catch (_) { res(''); }
  });
}

self.addEventListener('push', e => {
  e.waitUntil((async () => {
    let msgs = [], fetched = false;
    const [sub, url] = await Promise.all([self.registration.pushManager.getSubscription(), serverUrl()]).catch(() => [null, '']);
    // telefon budzi się z uśpienia – sieć bywa niedostępna przez chwilę, więc próbujemy kilka razy
    for (let i = 0; i < 3 && sub && url && !fetched; i++) {
      if (i) await new Promise(r => setTimeout(r, 2000 * i));
      try {
        const r = await fetch(url + '/push/pending', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ endpoint: sub.endpoint }) });
        if (r.ok) { msgs = (await r.json()).messages || []; fetched = true; }
      } catch (_) { }
    }
    if (!msgs.length) {
      // pobrane, ale pusto = treść pokazało już wcześniejsze powiadomienie; Chrome wymaga jednak widocznego powiadomienia
      if (fetched && (await self.registration.getNotifications().catch(() => [])).length) return;
      msgs = [{ title: 'Zadania', body: 'Masz przypomnienie – otwórz aplikację', tag: 'zadania' }];
    }
    const seen = new Set(), now = Date.now();
    msgs = msgs.filter(m => { const k = m.tag || m.id; if (seen.has(k)) return false; seen.add(k); return true; });
    for (const m of msgs) {
      // tag przypomnienia ma postać idZadania@czas – po nim rozpoznajemy spóźnione powiadomienia
      const at = +((m.tag || '').match(/@(\d{12,})$/) || [])[1];
      if (at && now - at > 10 * 60000) {
        const d = new Date(at), hh = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
        const day = d.toDateString() === new Date().toDateString() ? '' : ` ${d.getDate()}.${String(d.getMonth() + 1).padStart(2, '0')}`;
        m.title = 'Zaległe: ' + (m.title || 'Zadania');
        m.body = `Było na ${hh}${day}` + (m.body ? ' · ' + m.body : '');
      }
    }
    await Promise.all(msgs.map(m => self.registration.showNotification(m.title || 'Zadania', {
      body: m.body || '', tag: m.tag || undefined, renotify: true,
      icon: 'icons/icon-192.png', badge: 'icons/badge.png', vibrate: [200, 100, 200],
      data: { id: m.item || '' },
    })));
  })());
});
