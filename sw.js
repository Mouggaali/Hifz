// Service worker: maakt de app installeerbaar en laat de tekst ook zonder internet werken.
// Verhoog VERSION bij elke wijziging aan de app-bestanden.
const VERSION = 'hifz-v17';

// Met deze twee headers is de pagina "cross-origin isolated": dan mag het spraakmodel meerdere
// processorkernen gebruiken (veel sneller). 'credentialless' laat lettertypen, audio en de
// Koran-API gewoon laden. Browsers die dit niet kennen, negeren het.
function isolate(res) {
  if (!res || res.type === 'opaque' || res.status === 0) return res;
  const h = new Headers(res.headers);
  h.set('Cross-Origin-Opener-Policy', 'same-origin');
  h.set('Cross-Origin-Embedder-Policy', 'credentialless');
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}
const SHELL = ['./', 'index.html', 'style.css', 'app.js', 'asr-worker.js', 'verify-core.js', 'manifest.webmanifest', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/apple-touch-icon.png'];
const DATA = 'hifz-data';   // Koran-tekst van api.alquran.cloud
const FONTS = 'hifz-fonts'; // Google Fonts

self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSION).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k.startsWith('hifz-v') && k !== VERSION).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  // Modelbestanden (tientallen MB) bewaart de modelbibliotheek zelf al; niet dubbel opslaan.
  if (url.origin === location.origin && url.pathname.includes('/models/')) return;

  // App-bestanden: eerst het netwerk (zodat updates meteen binnenkomen), anders uit de cache.
  if (url.origin === location.origin) {
    e.respondWith(
      fetch(req, { cache: 'no-cache' }) // altijd even bij de server checken: updates komen direct binnen
        .then(res => { if (res.ok) { const copy = res.clone(); caches.open(VERSION).then(c => c.put(req, copy)); } return isolate(res); })
        .catch(() => caches.match(req, { ignoreSearch: true }).then(r => r || caches.match('index.html')).then(isolate))
    );
    return;
  }

  // Koran-tekst: direct uit de cache, op de achtergrond verversen.
  if (url.hostname === 'api.alquran.cloud') {
    e.respondWith(caches.open(DATA).then(async c => {
      const hit = await c.match(req);
      const net = fetch(req).then(res => { if (res.ok) c.put(req, res.clone()); return res; }).catch(() => hit);
      return hit || net;
    }));
    return;
  }

  // Lettertypen: veranderen nooit, dus eerst uit de cache.
  if (url.hostname === 'fonts.googleapis.com' || url.hostname === 'fonts.gstatic.com') {
    e.respondWith(caches.open(FONTS).then(async c => {
      const hit = await c.match(req);
      if (hit) return hit;
      const res = await fetch(req);
      if (res.ok || res.type === 'opaque') c.put(req, res.clone());
      return res;
    }));
  }
  // Audio en spraakherkenning gaan altijd via internet.
});
