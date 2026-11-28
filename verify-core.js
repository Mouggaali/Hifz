// Rekenkern voor "controleren tegen de verwachte tekst" met het Tarteel-model (Whisper).
// In plaats van vrij te raden wat je zei, berekent het model in één stap hoe waarschijnlijk elk
// verwacht woord is gegeven de opname. Gebruikt door asr-worker.js (browser) en de tests (Node).
//
// T: de Transformers.js-module (zodat browser en Node elk hun eigen import gebruiken).
export async function createVerifier(T, name, { device = 'wasm', progress_callback, fullWindow = false } = {}) {
  const processor = await T.AutoProcessor.from_pretrained(name);
  const tokenizer = await T.AutoTokenizer.from_pretrained(name);
  const model = await T.WhisperForConditionalGeneration.from_pretrained(name, {
    device,
    dtype: { encoder_model: 'q8', decoder_model_merged: 'q8' },
    progress_callback
  });
  const gc = model.generation_config;
  const prefix = [gc.decoder_start_token_id, gc.lang_to_id['<|ar|>'], gc.task_to_id.transcribe, gc.no_timestamps_token_id];
  const eot = gc.eos_token_id;
  const enc = t => tokenizer.encode(t, { add_special_tokens: false });

  // Log-kans van token `tok` uit één rij logits (log-softmax alleen waar nodig).
  // Tokens die meer dan 25 log-eenheden onder de beste zitten, dragen < 1e-11 bij: exp() overslaan.
  function logp(data, off, V, tok) {
    let max = -Infinity;
    const end = off + V;
    for (let i = off; i < end; i++) if (data[i] > max) max = data[i];
    const floor = max - 25;
    let sum = 0;
    for (let i = off; i < end; i++) { const x = data[i]; if (x > floor) sum += Math.exp(x - max); }
    return data[off + tok] - max - Math.log(sum);
  }

  /**
   * audio: Float32Array (16 kHz mono)
   * units: verwachte woorden/woordgroepen in de schrijfwijze van het model, in volgorde
   * context: optioneel woord vóór de eenheden dat (deels) in de opname zit; telt niet mee
   * -> { scores: gemiddelde token-log-kans per eenheid, eot: log-kans op "einde" na elke eenheid, ms }
   */
  // Whisper vult elke opname aan tot 30 s; de encoder (het duurste deel) rekent dan vooral aan stilte.
  // Ons aangepaste model accepteert elke lengte: knip af op de opname + 0,5 s marge (in stappen van 1 s).
  // Ook het mel-spectrogram alleen voor dat stuk uitrekenen (max_length), niet voor 30 s.
  async function features(audio) {
    if (fullWindow) return (await processor(audio)).input_features;
    const n = Math.min(3000, 100 * Math.ceil(audio.length / 16000 + 0.5));
    const { input_features } = await processor.feature_extractor(audio, { max_length: n * 160 });
    return input_features;
  }

  async function score(input_features, ctx, toks) {
    const ids = [...prefix, ...ctx, ...toks.flat()];
    const out = await model({
      input_features,
      decoder_input_ids: new T.Tensor('int64', BigInt64Array.from(ids.map(BigInt)), [1, ids.length])
    });
    const L = out.logits.dims[1], V = out.logits.dims[2], data = out.logits.data;
    let pos = prefix.length - 1 + ctx.length; // logits op positie p voorspellen token p+1
    const scores = [], eotlp = [];
    for (const t of toks) {
      // Gemiddelde log-kans van de tokens van het woord: een écht fout woord scoort op bijna al
      // zijn tokens laag; een goed woord ná een fout woord alleen op de woordgrens.
      let sum = 0;
      for (let j = 0; j < t.length; j++) sum += logp(data, (pos + j) * V, V, t[j]);
      pos += t.length;
      scores.push(t.length ? sum / t.length : 0);
      eotlp.push(pos < L ? logp(data, pos * V, V, eot) : 0);
    }
    return { scores, eot: eotlp };
  }

  // Dezelfde woorden tegen stilte ("basislijn"): wat het model alleen uit het hoofd kent, scoort daar
  // ook hoog. Echt gesproken woorden scoren met audio duidelijk hoger. De basislijn hangt niet af van
  // de opname, en door de causale decoder is die van een korter venster een begin van die van een
  // langer venster. Daarom wordt hij vooraf berekend (prefetch) terwijl je nog reciteert.
  let silence = null;
  const baseCache = []; // [{ key: context + woorden, scores }]
  async function baseline(units, context) {
    const want = [context, ...units];
    for (const c of baseCache) {
      if (c.words.length >= want.length && want.every((w, i) => c.words[i] === w)) return c.scores.slice(0, units.length);
    }
    if (!silence) silence = await features(new Float32Array(16000));
    const ctx = context ? enc(context) : [];
    const toks = units.map((u, i) => enc((i || ctx.length ? ' ' : '') + u));
    const scores = (await score(silence, ctx, toks)).scores;
    baseCache.unshift({ words: want, scores });
    if (baseCache.length > 12) baseCache.pop();
    return scores;
  }

  async function verify(audio, units, context = '', { withBaseline = true } = {}) {
    const t0 = Date.now();
    const input_features = await features(audio);
    const ctx = context ? enc(context) : [];
    const toks = units.map((u, i) => enc((i || ctx.length ? ' ' : '') + u));
    const r = await score(input_features, ctx, toks);
    if (withBaseline) r.base = await baseline(units, context);
    r.ms = Date.now() - t0;
    return r;
  }

  // Vrij uitschrijven wat er gezegd is (gebruikt om te zoeken waar in de Koran je bent, bijv. bij
  // een mutashabiha). Plafond op het aantal tokens: ~7 per seconde is normaal.
  async function transcribe(audio) {
    const input_features = await features(audio);
    const max_new_tokens = Math.min(220, Math.ceil(audio.length / 16000 * 12) + 12);
    const out = await model.generate({ inputs: input_features, language: 'arabic', task: 'transcribe', max_new_tokens });
    return tokenizer.batch_decode(out, { skip_special_tokens: true })[0] || '';
  }

  // eenmalig opwarmen zodat de eerste echte opname niet extra lang duurt
  await verify(new Float32Array(16000), ['بِسْمِ'], '', { withBaseline: false });
  return { verify, transcribe, prefetch: (units, context = '') => baseline(units, context) };
}
