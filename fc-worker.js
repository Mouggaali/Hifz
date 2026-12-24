// Achtergrondtaak voor het FastConformer-Koranmodel: schrijft elk opgenomen stukje uit (zie fc-core.js).
// De WebGPU-uitvoering van onnxruntime: de encoder rekent dan op de grafische kaart (vaak 2× sneller);
// zonder WebGPU valt alles terug op de processor (wasm).
import * as ort from 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.30.0/dist/ort.webgpu.min.mjs';
import { createFC } from './fc-core.js';

const NAME = 'fastconformer-quran-v2';
const BASE = new URL(`./models/${NAME}/`, self.location.href).href;
const CACHE = 'hifz-model-' + NAME; // de bestanden blijven bewaard, ook zonder internet
ort.env.wasm.wasmPaths = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.30.0/dist/';
// Meer rekenkernen als de pagina dat toestaat (zie de headers in sw.js); laat er één vrij voor de app.
ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.max(1, Math.min(6, (navigator.hardwareConcurrency || 2) - 1)) : 1;

// Oude modelversies opruimen.
(async () => {
  try { for (const k of await caches.keys()) if (k.startsWith('hifz-model-fastconformer') && k !== CACHE) await caches.delete(k); } catch { /* niet erg */ }
})();

const sizes = {}; // bestand -> { loaded, total } voor de voortgang
let expected = 0;
function report(file, loaded, total) {
  sizes[file] = { loaded, total };
  const got = Object.values(sizes).reduce((t, x) => t + x.loaded, 0);
  self.postMessage({ type: 'progress', model: NAME, p: { file, loaded, total, got, all: expected } });
}
async function load(file) {
  const url = BASE + file;
  let cache = null;
  try { cache = await caches.open(CACHE); } catch { /* geen cache beschikbaar */ }
  const hit = cache && await cache.match(url);
  if (hit) {
    const b = new Uint8Array(await hit.arrayBuffer());
    report(file, b.length, b.length);
    return b;
  }
  const r = await fetch(url, { cache: 'no-cache' });
  if (!r.ok) throw new Error(`${file}: HTTP ${r.status}`);
  const total = +r.headers.get('content-length') || 0;
  const chunks = [];
  let n = 0;
  const reader = r.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value); n += value.length;
    if (total > 1e6) report(file, n, total);
  }
  const b = new Uint8Array(n);
  let o = 0;
  for (const c of chunks) { b.set(c, o); o += c.length; }
  report(file, n, n);
  if (cache) { try { await cache.put(url, new Response(b)); } catch { /* opslag vol: volgende keer opnieuw downloaden */ } }
  return b;
}

let fcP = null;
function getFC() {
  if (!fcP) {
    fcP = (async () => {
      try { expected = JSON.parse(new TextDecoder().decode(await load('model.json'))).bytes || 0; } catch { /* zonder totaal */ }
      let gpu = false;
      try { gpu = !!(self.navigator.gpu && await self.navigator.gpu.requestAdapter()); } catch { gpu = false; }
      return createFC(ort, load, { encoderProviders: gpu ? ['webgpu'] : null });
    })().catch(err => { fcP = null; throw err; });
  }
  return fcP;
}

// Berichten één voor één afhandelen: het model kan niet twee berekeningen tegelijk doen.
let chain = Promise.resolve();
self.onmessage = e => { chain = chain.then(() => handle(e.data)).catch(() => {}); };
async function handle(m) {
  if (m.type === 'load') {
    try { const fc = await getFC(); self.postMessage({ type: 'ready', model: m.model, device: fc.device }); }
    catch (err) { self.postMessage({ type: 'error', model: m.model, message: String((err && err.message) || err) }); }
  } else if (m.type === 'asr' || m.type === 'transcribe') {
    try {
      const fc = await getFC();
      const r = await fc.transcribe(m.audio);
      self.postMessage({ type: m.type === 'asr' ? 'heard' : 'transcribed', id: m.id, text: r.text, ms: r.ms });
    } catch (err) {
      self.postMessage({ type: m.type === 'asr' ? 'heard' : 'transcribed', id: m.id, text: '', error: String((err && err.message) || err) });
    }
  }
}
