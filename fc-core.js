// Rekenkern voor het FastConformer-Koranmodel (mohammed/fastconformer-quran-ar, zie
// models/fastconformer-quran-v2/README.md). Schrijft uit wat je zegt: anders dan het Whisper-model
// vult dit model geen woorden aan die je niet zei, omdat het elk stukje geluid aan een moment koppelt.
// Gebruikt door fc-worker.js (browser) en de tests (Node).
//
// ort: onnxruntime (web of node). load(naam, voortgang) -> Uint8Array met de inhoud van een modelbestand.
// encoderProviders: bijv. ['webgpu', 'wasm'] om de encoder op de grafische kaart te laten rekenen.
export async function createFC(ort, load, { sessionOptions = {}, encoderProviders = null } = {}) {
  const meta = JSON.parse(new TextDecoder().decode(await load('model.json')));
  const vocab = JSON.parse(new TextDecoder().decode(await load('vocab.json')));
  const BLANK = vocab.length;
  const f32 = u8 => new Float32Array(u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength));
  const fb = f32(await load('fb.bin'));    // 80 × 257 mel-filters
  const win = f32(await load('win.bin'));  // Hann-venster van 400
  // Encoder in delen (bestanden boven 100 MB kan GitHub niet bewaren) en weer aan elkaar.
  const parts = [];
  for (const p of meta.encoder) parts.push(await load(p));
  const total = parts.reduce((t, p) => t + p.length, 0);
  const encBytes = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { encBytes.set(p, off); off += p.length; }
  parts.length = 0;
  const opts = { executionProviders: ['wasm'], graphOptimizationLevel: 'all', ...sessionOptions };
  let enc = null, device = 'wasm';
  if (encoderProviders) {
    try { enc = await ort.InferenceSession.create(encBytes, { ...opts, executionProviders: encoderProviders }); device = encoderProviders[0]; }
    catch { enc = null; }
  }
  if (!enc) enc = await ort.InferenceSession.create(encBytes, opts);
  // RNN-T in twee kleine modellen: de voorspeller (embedding + LSTM) draait alleen na een uitgesproken
  // teken; de "joint" beoordeelt een hele reeks audioframes in één keer.
  const pred = await ort.InferenceSession.create(await load(meta.pred), opts);
  const joint = await ort.InferenceSession.create(await load(meta.joint), opts);
  const JH = 640;
  async function predict(y, h, c) {
    const r = await pred.run({ y: new ort.Tensor('int64', BigInt64Array.from([BigInt(y)]), [1, 1]), h, c });
    return { g: r.g.data, h: r.h2, c: r.c2 };
  }

  // ---- Mel-spectrogram zoals NeMo (pre-emphasis 0,97; n_fft 512; venster 400; stap 160; 80 mels) ----
  const N = 512, HOP = 160, MELS = 80, BINS = 257, DITHER = 5e-4;
  const wpad = new Float32Array(N); wpad.set(win, (N - win.length) >> 1);
  const rev = new Uint16Array(N);
  for (let i = 0, j = 0; i < N; i++) {
    rev[i] = j;
    let bit = N >> 1;
    while (j & bit) { j ^= bit; bit >>= 1; }
    j |= bit;
  }
  const cosT = new Float32Array(N / 2), sinT = new Float32Array(N / 2);
  for (let i = 0; i < N / 2; i++) { cosT[i] = Math.cos(2 * Math.PI * i / N); sinT[i] = -Math.sin(2 * Math.PI * i / N); }
  const re = new Float32Array(N), im = new Float32Array(N), pw = new Float32Array(BINS);
  function fft() {
    for (let i = 0; i < N; i++) { const j = rev[i]; if (j > i) { const t = re[i]; re[i] = re[j]; re[j] = t; } }
    im.fill(0);
    for (let size = 2; size <= N; size <<= 1) {
      const half = size >> 1, step = N / size;
      for (let s = 0; s < N; s += size) {
        for (let k = 0; k < half; k++) {
          const c = cosT[k * step], sn = sinT[k * step], a = s + k, b = a + half;
          const tr = re[b] * c - im[b] * sn, ti = re[b] * sn + im[b] * c;
          re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
        }
      }
    }
  }
  function features(audio) {
    const T = Math.max(1, Math.floor(audio.length / HOP));
    // Heel zachte ruis erbij (zoals bij het trainen): volkomen digitale stilte (bijv. door de
    // ruisonderdrukking van een telefoon) brengt de normalisatie hieronder anders in de war.
    const d = new Float32Array(audio.length);
    let seed = 12345;
    const rnd = () => { seed = (seed * 1103515245 + 12345) >>> 0; return seed / 4294967296; };
    // alleen in (bijna) doodstille blokjes van 10 ms; echte opnames blijven ongemoeid
    for (let b = 0; b < audio.length; b += HOP) {
      const e = Math.min(audio.length, b + HOP);
      let s = 0;
      for (let i = b; i < e; i++) s += audio[i] * audio[i];
      const quiet = Math.sqrt(s / Math.max(1, e - b)) < 1e-4;
      for (let i = b; i < e; i++) d[i] = quiet ? audio[i] + DITHER * (rnd() + rnd() + rnd() - 1.5) * 2 : audio[i];
    }
    const x = new Float32Array(audio.length + N);
    for (let i = 0; i < d.length; i++) x[i + N / 2] = i ? d[i] - 0.97 * d[i - 1] : d[0];
    const mel = new Float32Array(MELS * T);
    for (let t = 0; t < T; t++) {
      const o = t * HOP;
      for (let i = 0; i < N; i++) re[i] = x[o + i] * wpad[i];
      fft();
      for (let k = 0; k < BINS; k++) pw[k] = re[k] * re[k] + im[k] * im[k];
      for (let m = 0; m < MELS; m++) {
        let s = 0;
        const row = m * BINS;
        for (let k = 0; k < BINS; k++) { const w = fb[row + k]; if (w) s += w * pw[k]; }
        mel[m * T + t] = Math.log(s + 5.960464477539063e-8);
      }
    }
    // per mel-band normaliseren over de opname (zoals NeMo "per_feature")
    for (let m = 0; m < MELS; m++) {
      let mu = 0;
      for (let t = 0; t < T; t++) mu += mel[m * T + t];
      mu /= T;
      let v = 0;
      for (let t = 0; t < T; t++) { const d = mel[m * T + t] - mu; v += d * d; }
      const sd = Math.sqrt(v / Math.max(1, T - 1)) + 1e-5;
      for (let t = 0; t < T; t++) mel[m * T + t] = (mel[m * T + t] - mu) / sd;
    }
    return { mel, T };
  }

  // ---- Uitschrijven: encoder + RNN-T, telkens het waarschijnlijkste teken ----
  async function transcribe(audio) {
    const t0 = Date.now();
    if (audio.length < 1600) return { text: '', ms: 0 };
    const { mel, T } = features(audio);
    const tMel = Date.now();
    const eo = await enc.run({
      audio_signal: new ort.Tensor('float32', mel, [1, MELS, T]),
      length: new ort.Tensor('int64', BigInt64Array.from([BigInt(T)]), [1])
    });
    const outs = eo.outputs, D = outs.dims[1], TT = Number(eo.encoded_lengths.data[0]), stride = outs.dims[2];
    const t1 = Date.now();
    // encoderuitvoer per frame op een rij: eT[t] = 512 getallen
    const ed = outs.data, eT = new Float32Array(TT * D);
    for (let c = 0; c < D; c++) for (let t = 0; t < TT; t++) eT[t * D + c] = ed[c * stride + t];
    // voorspeller na "begin" (blank als startteken; zijn embedding is nul)
    let st = await predict(BLANK, new ort.Tensor('float32', new Float32Array(JH), [1, 1, JH]), new ort.Tensor('float32', new Float32Array(JH), [1, 1, JH]));
    const ids = [];
    const B = 24; // frames per beoordeling
    let t = 0, symFrame = -1, sym = 0;
    while (t < TT) {
      const n = Math.min(B, TT - t);
      const r = await joint.run({
        e: new ort.Tensor('float32', eT.slice(t * D, (t + n) * D), [n, D]),
        g: new ort.Tensor('float32', st.g, [1, JH])
      });
      const lg = r.logits.data, V = r.logits.dims[1];
      // eerste frame in deze reeks waar iets anders dan "niets" (blank) het waarschijnlijkst is
      let hit = -1, k = BLANK;
      for (let i = 0; i < n && hit < 0; i++) {
        let best = 0;
        for (let v = 1; v < V; v++) if (lg[i * V + v] > lg[i * V + best]) best = v;
        if (best !== BLANK) { hit = i; k = best; }
      }
      if (hit < 0) { t += n; continue; }
      const f = t + hit;
      sym = f === symFrame ? sym + 1 : 1; symFrame = f;
      ids.push(k);
      st = await predict(k, st.h, st.c);
      t = sym >= 10 ? f + 1 : f; // na een teken hetzelfde frame opnieuw bekijken (max. 10 tekens per frame)
    }
    const text = ids.map(i => vocab[i]).join('').replace(/▁/g, ' ').trim();
    return { text, ms: Date.now() - t0, melMs: tMel - t0, encMs: t1 - tMel, decMs: Date.now() - t1, steps: ids.length };
  }

  await transcribe(new Float32Array(16000)); // opwarmen
  return { transcribe, device };
}
