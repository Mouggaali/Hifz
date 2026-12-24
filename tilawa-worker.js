// Achtergrondtaak voor het Tilawa-model (proef): volgt je recitatie doorlopend, woord voor woord.
// De bestanden komen van deze site en blijven op het apparaat bewaard; er wordt niets verstuurd.
import * as ort from 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.30.0/dist/ort.wasm.min.mjs';
import { createEngine, createV6Verifier, loadReferenceIndex, MODEL_REGISTRY, ortBackend } from './tilawa-engine.js';

const NAME = 'tilawa-v6';
const BASE = new URL(`./models/${NAME}/`, self.location.href).href;
const CACHE = 'hifz-model-' + NAME;
const TIER = MODEL_REGISTRY.tiers[0], VER = MODEL_REGISTRY.verifier;
const SIZES = { 'model.onnx': TIER.bytes, 'verifier.onnx': VER.bytes, 'ref-v6-45.json': 2274422 };
const ALL = Object.values(SIZES).reduce((a, b) => a + b, 0);
ort.env.wasm.wasmPaths = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.30.0/dist/';
ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.max(1, Math.min(2, (navigator.hardwareConcurrency || 2) - 1)) : 1;

const got = {};
function report(file, loaded) {
  got[file] = loaded;
  self.postMessage({ type: 'progress', model: NAME, p: { file, loaded, total: SIZES[file], got: Object.values(got).reduce((t, x) => t + x, 0), all: ALL } });
}
async function load(file) {
  const url = BASE + file, size = SIZES[file];
  let cache = null;
  try { cache = await caches.open(CACHE); } catch { /* geen cache beschikbaar */ }
  const hit = cache && await cache.match(url);
  if (hit) {
    const b = new Uint8Array(await hit.arrayBuffer());
    if (b.length === size) { report(file, size); return b; }
  }
  const r = await fetch(url, { cache: 'no-cache' });
  if (!r.ok) throw new Error(`${file}: HTTP ${r.status}`);
  const chunks = [];
  let n = 0;
  const reader = r.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value); n += value.length;
    report(file, n);
  }
  if (n !== size) throw new Error(`${file} is niet helemaal binnengekomen`);
  const b = new Uint8Array(n);
  let o = 0;
  for (const c of chunks) { b.set(c, o); o += c.length; }
  if (cache) { try { await cache.put(url, new Response(b)); } catch { /* opslag vol: volgende keer opnieuw downloaden */ } }
  return b;
}

let engineP = null;
function getEngine() {
  if (!engineP) {
    engineP = (async () => {
      const [m, v, r] = await Promise.all([load('model.onnx'), load('verifier.onnx'), load('ref-v6-45.json')]);
      const opt = { executionProviders: ['wasm'] };
      const backend = await ortBackend(ort, m, 'onnxruntime-web/wasm', opt);
      const vBackend = await ortBackend(ort, v, 'onnxruntime-web/wasm', opt);
      return createEngine({
        reference: loadReferenceIndex(JSON.parse(new TextDecoder().decode(r))),
        requireVerifier: true,
        model: { manifest: TIER.manifest, backend, supported: TIER.supported, verifier: createV6Verifier(VER.manifest, vBackend), gate: MODEL_REGISTRY.gate, shift10ms: TIER.manifest.shift10ms }
      });
    })().catch(err => { engineP = null; throw err; });
  }
  return engineP;
}

let cur = null; // { sid, session, out, sec }
function slim(e) {
  if (e.type === 'position') return { type: 'pos', t: e.timeMs, state: e.state, span: e.observed[0] ? e.observed[0].span : null, withdrawn: e.withdrawn || null };
  if (e.type === 'checker') return { type: 'mark', t: e.timeMs, id: e.id, state: e.state, cls: e.errorClass, at: e.location, due: !!e.due };
  return null;
}
function flush(extra) {
  self.postMessage({ type: 'live', sid: cur.sid, events: cur.out.splice(0), sec: cur.sec, ...extra });
}
// Berichten één voor één afhandelen, in volgorde.
let chain = Promise.resolve();
self.onmessage = e => { chain = chain.then(() => handle(e.data)).catch(err => { self.postMessage({ type: 'live-error', message: String((err && err.message) || err) }); }); };
async function handle(m) {
  if (m.type === 'load') {
    try { await getEngine(); self.postMessage({ type: 'ready', model: m.model, device: 'wasm' }); }
    catch (err) { self.postMessage({ type: 'error', model: m.model, message: String((err && err.message) || err) }); }
  } else if (m.type === 'live-start') {
    const engine = await getEngine();
    if (cur) { cur.session.dispose(); cur = null; }
    const session = engine.startMemorization(m.passage, { confirm: { after: 'next-word' } });
    cur = { sid: m.sid, session, out: [], sec: 0 };
    const c = cur;
    session.subscribe(ev => { const s = slim(ev); if (s) c.out.push(s); });
  } else if (m.type === 'live-audio') {
    if (!cur || cur.sid !== m.sid) return;
    cur.sec += m.samples.length / m.rate;
    await cur.session.pushAudio(m.samples, m.rate);
    flush();
  } else if (m.type === 'live-end') {
    if (!cur || cur.sid !== m.sid) return;
    await cur.session.pushAudio(new Float32Array(Math.round(m.rate / 2)), m.rate); // het laatste woord laten uitklinken
    flush(); // wat al duidelijk was vóór het afsluiten
    await cur.session.end();
    flush({ ended: true });
    cur.session.dispose();
    cur = null;
  }
}
