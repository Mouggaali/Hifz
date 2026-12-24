/*! @tilawa/core 3.0.0 (https://github.com/yazinsai/tilawa), MIT License, Copyright (c) 2026 yazinsai. See LICENSE and NOTICE.md in this folder.
    Bundled into one file for this app; only the recitation engine, without the telemetry code. */
// runtime/audio.js
const m1 = (() => {
const __e = {};


/** Streaming windowed-sinc resampler, low-passed just under the output Nyquist. */
class Resampler {
    from;
    to;
    ratio;
    cutoff;
    history = new Float32Array(0);
    /** Input position of the next output sample, relative to `history[0]`. */
    pos = 0;
    static TAPS = 16;
    constructor(from, to) {
        this.from = from;
        this.to = to;
        this.ratio = from / to;
        this.cutoff = Math.min(1, to / from) * 0.95;
    }
    push(input) {
        if (this.from === this.to)
            return input;
        const buf = new Float32Array(this.history.length + input.length);
        buf.set(this.history);
        buf.set(input, this.history.length);
        const taps = Math.ceil(Resampler.TAPS / this.cutoff);
        const out = [];
        for (; this.pos + taps < buf.length; this.pos += this.ratio) {
            const c = Math.floor(this.pos);
            let s = 0;
            let norm = 0;
            for (let k = c - taps + 1; k <= c + taps; k++) {
                const x = (k - this.pos) * this.cutoff;
                const w = 0.5 + 0.5 * Math.cos((Math.PI * (k - this.pos)) / (taps + 1));
                const h = (x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x)) * w;
                norm += h;
                if (k >= 0)
                    s += buf[k] * h;
            }
            out.push(s / norm);
        }
        const keep = Math.max(0, Math.floor(this.pos) - taps);
        this.history = buf.slice(keep);
        this.pos -= keep;
        return Float32Array.from(out);
    }
    /** The samples still held back for the filter's right side. */
    flush() {
        const taps = Math.ceil(Resampler.TAPS / this.cutoff);
        return this.from === this.to ? new Float32Array(0) : this.push(new Float32Array(taps + 1));
    }
}
/**
 * Energy VAD with an adaptive noise floor, on 16 kHz audio in 20 ms frames. It gates what reaches the listener, so the
 * model doesn't run on long silences. Dropped audio compresses the session's timeline, so the hangover must outlast the
 * checker's confirm delay (2.5 s by default): pending errors confirm on the blanks decoded during the hangover.
 */
class Vad {
    floorDb = -60;
    speaking = false;
    silentMs = 0;
    pre = [];
    rest = new Float32Array(0);
    margin;
    hang;
    preRoll;
    static FRAME = 320;
    constructor(options = {}) {
        this.margin = options.marginDb ?? 12;
        this.hang = options.hangMs ?? 4000;
        this.preRoll = options.preRollMs ?? 300;
    }
    get active() {
        return this.speaking;
    }
    /** Returns the audio to pass on: speech plus pre-roll and hangover, in order. */
    push(samples) {
        const buf = new Float32Array(this.rest.length + samples.length);
        buf.set(this.rest);
        buf.set(samples, this.rest.length);
        const out = [];
        let off = 0;
        for (; off + Vad.FRAME <= buf.length; off += Vad.FRAME) {
            const f = buf.subarray(off, off + Vad.FRAME);
            let e = 0;
            for (let i = 0; i < f.length; i++)
                e += f[i] * f[i];
            const db = 10 * Math.log10(e / f.length + 1e-12);
            const loud = db > this.floorDb + this.margin;
            if (!loud)
                this.floorDb += (db - this.floorDb) * (db < this.floorDb ? 0.2 : 0.01);
            if (loud) {
                if (!this.speaking)
                    out.push(...this.pre);
                this.pre = [];
                this.speaking = true;
                this.silentMs = 0;
            }
            else if (this.speaking) {
                this.silentMs += 20;
                if (this.silentMs > this.hang)
                    this.speaking = false;
            }
            if (this.speaking)
                out.push(f.slice());
            else {
                this.pre.push(f.slice());
                if (this.pre.length * 20 > this.preRoll)
                    this.pre.shift();
            }
        }
        this.rest = buf.slice(off);
        const n = out.reduce((a, b) => a + b.length, 0);
        const res = new Float32Array(n);
        let o = 0;
        for (const f of out) {
            res.set(f, o);
            o += f.length;
        }
        return res;
    }
}
Object.defineProperties(__e, { "Resampler": { enumerable: true, configurable: true, get: () => Resampler }, "Vad": { enumerable: true, configurable: true, get: () => Vad } });
return __e;
})();
// engine/evidence.js
const m5 = (() => {
const __e = {};


class EvidenceError extends Error {
}
Object.defineProperties(__e, { "EvidenceError": { enumerable: true, configurable: true, get: () => EvidenceError } });
return __e;
})();
// engine/ctc.js
const m4 = (() => {
const __e = {};

const EvidenceError = m5.EvidenceError;
/** Floor for any token's probability, so log-scores stay finite. See docs/evidence-contract.md. */
const MIN_P = 1e-6;
/**
 * Top-k posterior rows accumulated across a session, expanded on demand into per-frame log-probabilities over the
 * blank (id 0) and the inventory tokens (ids 1..size).
 */
class PosteriorFrames {
    size;
    ids = [];
    probs = [];
    k = 0;
    start = -1;
    cache = new Map();
    /**
     * `nll` of a plain chain (no repeats, no cut) by labels and frame range. A row never changes once appended, so the
     * same question has the same answer while its first frame is kept; the checker asks the same ones at every cell
     * while a phrase stays in its window.
     */
    chains = new Map();
    constructor(size) {
        this.size = size;
    }
    get startFrame() {
        return this.start;
    }
    get endFrame() {
        return this.start + this.ids.length / Math.max(1, this.k);
    }
    append(p) {
        if (p.ids.length !== p.nFrames * p.k || p.probs.length !== p.nFrames * p.k) {
            throw new EvidenceError(`Posterior rows hold ${p.ids.length} ids and ${p.probs.length} probs, expected nFrames x k = ${p.nFrames * p.k}`);
        }
        if (this.k && p.k !== this.k)
            throw new EvidenceError(`Posterior k changed from ${this.k} to ${p.k} within a session`);
        if (this.start !== -1 && p.startFrame !== this.endFrame) {
            throw new EvidenceError(`Posterior rows start at frame ${p.startFrame}, expected ${this.endFrame} to continue the session`);
        }
        for (let i = 0; i < p.ids.length; i++) {
            if (!Number.isInteger(p.ids[i]) || p.ids[i] < 0 || p.ids[i] > this.size) {
                throw new EvidenceError(`Posterior token id ${p.ids[i]} is outside the inventory's 0..${this.size}`);
            }
        }
        if (this.start === -1)
            this.start = p.startFrame;
        this.k = p.k;
        for (let i = 0; i < p.ids.length; i++) {
            this.ids.push(p.ids[i]);
            this.probs.push(p.probs[i]);
        }
    }
    /** Forget rows before `frame`. */
    dropBefore(frame) {
        const drop = Math.min(this.ids.length / Math.max(1, this.k), frame - this.start);
        if (drop <= 0)
            return;
        this.ids.splice(0, drop * this.k);
        this.probs.splice(0, drop * this.k);
        this.start += drop;
        for (const f of this.cache.keys())
            if (f < this.start)
                this.cache.delete(f);
        for (const [key, chain] of this.chains)
            if (chain.from < this.start)
                this.chains.delete(key);
    }
    /** Whether token `id` is among the listed top-k at `frame`. */
    lists(frame, id) {
        const r = (frame - this.start) * this.k;
        for (let c = 0; c < this.k; c++)
            if (this.ids[r + c] === id)
                return true;
        return false;
    }
    /** Log-probabilities of blank and every token at `frame`; omitted mass is spread over the unlisted tokens. */
    row(frame) {
        let row = this.cache.get(frame);
        if (row)
            return row;
        const r = (frame - this.start) * this.k;
        const p = new Float64Array(this.size + 1);
        let listed = 0;
        let unlisted = this.size + 1;
        for (let c = 0; c < this.k; c++) {
            const id = this.ids[r + c];
            if (p[id] === 0)
                unlisted--;
            p[id] += this.probs[r + c];
            listed += this.probs[r + c];
        }
        const rest = unlisted ? Math.max(0, 1 - listed) / unlisted : 0;
        let total = 0;
        for (let i = 0; i <= this.size; i++) {
            if (p[i] === 0)
                p[i] = rest;
            total += p[i];
        }
        row = new Float64Array(this.size + 1);
        for (let i = 0; i <= this.size; i++)
            row[i] = Math.log(Math.max(MIN_P, p[i] / total));
        this.cache.set(frame, row);
        return row;
    }
    /**
     * CTC negative log-likelihood, in nats, of `labels` (token ids, no blanks) over frames `[from, to)`.
     * `repeats` are inclusive label spans that may be said again: from the end of the span, the forward
     * sum may re-enter its first label. The same arcs the alignment already uses to repeat a contiguous
     * word or ayah. No filler loop. Omitted, the sum is the plain chain.
     * `cut`, when present, removes those frames from both the emissions and the
     * recurrence; it does not replace them with blank or modify stored evidence.
     */
    nll(labels, from, to, repeats, cut) {
        if (repeats || cut || from < this.start)
            return ctcNll((f) => this.row(f), labels, from, to, repeats, cut);
        const key = `${from} ${to} ${Array.prototype.join.call(labels, ",")}`;
        const known = this.chains.get(key);
        if (known)
            return known.nll;
        const nll = ctcNll((f) => this.row(f), labels, from, to);
        // A bound on what is kept, far above a window's questions; forgetting only means asking again.
        if (this.chains.size >= 4096)
            this.chains.clear();
        this.chains.set(key, { from, nll });
        return nll;
    }
}
/**
 * CTC negative log-likelihood of `labels` over frames `[from, to)` of any log-probability rows (blank at 0). The sum
 * {@link PosteriorFrames.nll} runs, shared with the dense multi-head rows.
 */
function ctcNll(rowAt, labels, from, to, repeats, cut) {
    const L = labels.length;
    // Excise frames, rather than forcing them to blank. The state distribution carries directly
    // across the cut, exactly as it would on the concatenated remaining rows.
    if (cut && from >= cut[0] && from < cut[1])
        from = cut[1];
    if (to <= from)
        return L ? Infinity : 0;
    const S = 2 * L + 1;
    // Each state's token and whether it may skip the blank before it, once: the app runs this in
    // JavaScriptCore without a JIT, where a call per cell costs more than the cell's arithmetic.
    const token = new Int32Array(S);
    const skips = new Uint8Array(S);
    for (let s = 1; s < S; s += 2)
        token[s] = labels[(s - 1) >> 1];
    for (let s = 3; s < S; s += 2)
        skips[s] = token[s] !== token[s - 2] ? 1 : 0;
    const back = repeatBack(repeats, L);
    let prev = new Float64Array(S).fill(-Infinity);
    let next = new Float64Array(S);
    const r0 = rowAt(from);
    prev[0] = r0[0];
    if (L)
        prev[1] = r0[token[1]];
    for (let f = from + 1; f < to; f++) {
        if (cut && f >= cut[0] && f < cut[1])
            continue;
        const row = rowAt(f);
        next[0] = prev[0] + row[0];
        for (let s = 1; s < S; s++) {
            let a = logAdd(prev[s], prev[s - 1]);
            if (skips[s] === 1)
                a = logAdd(a, prev[s - 2]);
            if (back && (s & 1) === 1) {
                const extra = back[(s - 1) >> 1];
                for (let k = 0; k < extra.length; k++)
                    a = logAdd(a, prev[extra[k]]);
            }
            next[s] = a + row[token[s]];
        }
        const swap = prev;
        prev = next;
        next = swap;
    }
    const end = L ? logAdd(prev[S - 1], prev[S - 2]) : prev[0];
    return -end;
}
/** States that may re-enter each label, for contiguous repeat arcs. Null when there are none. */
function repeatBack(repeats, L) {
    if (!repeats?.length || !L)
        return null;
    const S = 2 * L + 1;
    const lists = Array.from({ length: L }, () => []);
    const seen = Array.from({ length: L }, () => new Set());
    let any = false;
    for (const [start, end] of repeats) {
        if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || end >= L)
            continue;
        const add = (state) => {
            if (state < 0 || state >= S || state === 2 * start + 1 || seen[start].has(state))
                return;
            seen[start].add(state);
            lists[start].push(state);
            any = true;
        };
        add(2 * end + 1);
        add(2 * end + 2);
    }
    return any ? lists.map((xs) => Int32Array.from(xs)) : null;
}
function logAdd(a, b) {
    if (a === -Infinity)
        return b;
    if (b === -Infinity)
        return a;
    return a > b ? a + Math.log1p(Math.exp(b - a)) : b + Math.log1p(Math.exp(a - b));
}
Object.defineProperties(__e, { "PosteriorFrames": { enumerable: true, configurable: true, get: () => PosteriorFrames }, "ctcNll": { enumerable: true, configurable: true, get: () => ctcNll }, "logAdd": { enumerable: true, configurable: true, get: () => logAdd } });
return __e;
})();
// engine/seam-insertion.js
const m6 = (() => {
const __e = {};


const add = (a, b) => a === -Infinity ? b : b === -Infinity ? a
    : Math.max(a, b) + Math.log1p(Math.exp(-Math.abs(a - b)));
/**
 * Closed seam CTC lattice with an optional exact word between the two text sides.
 * Each word may have attested pronunciation variants. Word and contiguous side
 * repeats use today's repeat transitions. No repeat crosses the optional word,
 * so its entrance is traversed at most once. Its marginal is the forward-backward
 * mass through that entrance, summed over all frame timings, divided by total mass.
 * Blank runs are shared at boundaries, including the no-insertion boundary; there
 * is no epsilon path that counts the same blank timing twice. No phone-loop filler.
 */
function seamInsertionMarginal(frames, before, candidate, after, from, to, insertionCost, repeats = true) {
    if (!before.length || !after.length || !candidate.length || !Number.isFinite(insertionCost) ||
        from < frames.startFrame || to > frames.endFrame || to <= from)
        return null;
    const groups = [...before, candidate, ...after];
    if (groups.some(g => !g.length || g.some(f => !f.length || f.some(p => !Number.isInteger(p) || p <= 0))))
        return null;
    const labels = [0];
    const arcs = [];
    const seen = new Set();
    const state = (label) => { labels.push(label); return labels.length - 1; };
    const arc = (src, dst, cost = 0, insertion = false) => {
        const key = `${src}:${dst}:${cost}:${insertion}`;
        if (!seen.has(key)) {
            seen.add(key);
            arcs.push({ src, dst, cost, insertion });
        }
    };
    const connect = (sources, first, cost = 0, insertion = false, repeat = false) => {
        for (const src of sources)
            for (const dst of first) {
                // Ordinary CTC needs a blank between equal labels. Existing repeat arcs
                // permit re-entering a different state even when its label is equal.
                if (src !== dst && (repeat || labels[src] === 0 || labels[src] !== labels[dst]))
                    arc(src, dst, cost, insertion);
            }
    };
    const word = (forms, sources, inserted = false) => {
        const blank = state(0), first = [], last = [];
        const unique = new Map(forms.map(f => [JSON.stringify(f), f]));
        for (const form of unique.values()) {
            let prev = -1;
            for (let i = 0; i < form.length; i++) {
                const current = state(form[i]);
                if (!i)
                    first.push(current);
                else {
                    const between = state(0);
                    arc(prev, between);
                    arc(between, current);
                    if (labels[prev] !== labels[current])
                        arc(prev, current);
                }
                prev = current;
            }
            last.push(prev);
            arc(prev, blank);
        }
        connect(sources, first, inserted ? insertionCost : 0, inserted);
        if (repeats)
            connect([...last, blank], first, 0, false, true);
        return { first, last, blank };
    };
    const side = (forms, sources) => {
        let first = [], tail;
        for (const variants of forms) {
            tail = word(variants, sources);
            if (!first.length)
                first = tail.first;
            sources = [...tail.last, tail.blank];
        }
        if (repeats)
            connect(sources, first, 0, false, true);
        return tail;
    };
    const left = side(before, [0]);
    const boundary = [...left.last, left.blank];
    const extra = word(candidate, boundary, true);
    // Direct no-word transitions avoid an epsilon skip and duplicate blank runs.
    const right = side(after, [...boundary, ...extra.last, extra.blank]);
    const finals = [...right.last, right.blank];
    for (let s = 0; s < labels.length; s++)
        arc(s, s);
    const S = labels.length, T = to - from;
    const alpha = [new Float64Array(S).fill(-Infinity)];
    alpha[0][0] = 0;
    for (let t = 0; t < T; t++) {
        const prev = alpha[t], next = new Float64Array(S).fill(-Infinity), row = frames.row(from + t);
        if (labels.some(p => p >= row.length))
            return null;
        for (const a of arcs)
            next[a.dst] = add(next[a.dst], prev[a.src] - a.cost + row[labels[a.dst]]);
        alpha.push(next);
    }
    let z = -Infinity;
    for (const s of finals)
        z = add(z, alpha[T][s]);
    if (!Number.isFinite(z))
        return null;
    let beta = new Float64Array(S).fill(-Infinity), used = -Infinity;
    for (const s of finals)
        beta[s] = 0;
    for (let t = T - 1; t >= 0; t--) {
        const prev = new Float64Array(S).fill(-Infinity), row = frames.row(from + t);
        for (const a of arcs) {
            const b = -a.cost + row[labels[a.dst]] + beta[a.dst];
            prev[a.src] = add(prev[a.src], b);
            if (a.insertion)
                used = add(used, alpha[t][a.src] + b);
        }
        beta = prev;
    }
    return Math.max(0, Math.min(1, Math.exp(used - z)));
}
Object.defineProperties(__e, { "seamInsertionMarginal": { enumerable: true, configurable: true, get: () => seamInsertionMarginal } });
return __e;
})();
// engine/parallel-phrases.js
const m7 = (() => {
const __e = {};


/**
 * Nats by which an attested parallel phrase must beat the written phrase on the CTC forward sum.
 * Correct unspliced surah-37 recitations by four readers outside the lab held-out set, decoded with the
 * shipped listener, never preferred the parallel (175 phrases, worst −8.0 nats). On phone audio the same
 * contrast moves up: fully clean practice spans stay negative (worst −0.7), and the worst correct span
 * away from a planted mistake is +2.9. Four nats sits above that tail and below the planted swaps.
 * Not a per-edit cost. One switch, per phrase.
 */
const PHRASE_SWITCH = 4;
/**
 * Mean probability of the best non-blank token, on frames the blank does not own, below which the window is
 * not a heard phrase. A flat inventory sits near 0.02; 0.1 is a few times that.
 */
const PHRASE_PEAK = 0.1;
/** Four words is the shortest phrase that still enters and leaves on a shared word around one interior difference. */
const PHRASE = 4;
/**
 * Vowels and non-speech tokens in `tilawa-hafs-v6`. Everything else in the inventory is a consonant
 * (including heavy `ɫ/ʀ`, qalqalah `Q/T/B/J/D`, and concealed nasals `ŋ/ɱ`). A parallel that keeps
 * the same consonants is a vowel or waqf ending, which the phrase graph does not switch.
 */
const MARKS = new Set("aiuāīū§");
/** Letter skeleton of a mushaf word: diacritics off, alef and alif maqsura folded. */
function letterSkeleton(word) {
    const n = word.length;
    let out = "";
    let dirty = false;
    for (let i = 0; i < n; i++) {
        const c = word.charCodeAt(i);
        if (c === 0x0640 || (c >= 0x064b && c <= 0x065f) || c === 0x0670 || (c >= 0x06d6 && c <= 0x06ed)) {
            if (!dirty) {
                out = word.slice(0, i);
                dirty = true;
            }
            continue;
        }
        if (c === 0x0671 || c === 0x0623 || c === 0x0625 || c === 0x0622) {
            if (!dirty) {
                out = word.slice(0, i);
                dirty = true;
            }
            out += "\u0627";
            continue;
        }
        if (c === 0x0649) {
            if (!dirty) {
                out = word.slice(0, i);
                dirty = true;
            }
            out += "\u064a";
            continue;
        }
        if (dirty)
            out += word[i];
    }
    return dirty ? out : word;
}
const skelCache = new WeakMap();
/** Shared per-word letter skeletons and dense integer IDs, built once per ReferenceIndex. */
function wordSkeletons(index) {
    let hit = skelCache.get(index);
    if (hit !== undefined)
        return hit;
    const text = index.wordText;
    if (!text || text.length !== index.words.length) {
        skelCache.set(index, null);
        return null;
    }
    const n = text.length;
    const skels = new Array(n);
    const ids = new Int32Array(n);
    const idBySkel = new Map();
    const rawCache = new Map();
    let nextId = 0;
    for (let i = 0; i < n; i++) {
        const raw = text[i] ?? "";
        let entry = rawCache.get(raw);
        if (entry === undefined) {
            const sk = letterSkeleton(raw);
            let id = idBySkel.get(sk);
            if (id === undefined) {
                id = nextId++;
                idBySkel.set(sk, id);
            }
            entry = { sk, id };
            rawCache.set(raw, entry);
        }
        skels[i] = entry.sk;
        ids[i] = entry.id;
    }
    hit = { skels, ids, uniqueCount: nextId, idBySkel };
    skelCache.set(index, hit);
    return hit;
}
function consonants(phonemes) {
    let out = "";
    for (let i = 0; i < phonemes.length; i++) {
        const ch = phonemes[i];
        if (!MARKS.has(ch))
            out += ch;
    }
    return out;
}
const cache = new WeakMap();
/**
 * Every 4-word mushaf phrase whose interior word has another attested completion, keyed by that word.
 * Longer phrases with one interior difference contain one of these: the three shared words are a subset.
 * Paths do not cross a surah. Built once per index.
 */
function parallelPaths(index) {
    let hit = cache.get(index);
    if (hit)
        return hit;
    const map = new Map();
    const ws = wordSkeletons(index);
    if (!ws) {
        cache.set(index, map);
        return map;
    }
    const { ids, uniqueCount } = ws;
    const words = index.words;
    const phonemes = index.phonemes;
    const n = words.length;
    // Pack (j in {1, 2}, s0, s1, s2) into a single safe integer when uniqueCount fits comfortably under 2^17.
    const stride = uniqueCount;
    const useIntKey = stride > 0 && 2 * stride * stride * stride < Number.MAX_SAFE_INTEGER;
    const stride2 = stride * stride;
    // Store the first start index as a scalar number and promote to an array only on collision.
    const groups = new Map();
    const multiKeys = [];
    for (let i = 0; i + PHRASE <= n; i++) {
        const w0 = words[i];
        const w3 = words[i + 3];
        if (w0.surah !== w3.surah)
            continue;
        if (w0.start === w0.end || words[i + 1].start === words[i + 1].end || words[i + 2].start === words[i + 2].end || w3.start === w3.end)
            continue;
        const id0 = ids[i], id1 = ids[i + 1], id2 = ids[i + 2], id3 = ids[i + 3];
        // j = 1: context is (id0, id2, id3)
        const k1 = useIntKey ? 2 * (id0 + stride * id2 + stride2 * id3) : `1\0${id0}\0|\0${id2}\0${id3}`;
        const v1 = groups.get(k1);
        if (v1 === undefined)
            groups.set(k1, i);
        else if (typeof v1 === "number") {
            const arr = [v1, i];
            groups.set(k1, arr);
            multiKeys.push({ j: 1, starts: arr });
        }
        else
            v1.push(i);
        // j = 2: context is (id0, id1, id3)
        const k2 = useIntKey ? 1 + 2 * (id0 + stride * id1 + stride2 * id3) : `2\0${id0}\0${id1}\0|\0${id3}`;
        const v2 = groups.get(k2);
        if (v2 === undefined)
            groups.set(k2, i);
        else if (typeof v2 === "number") {
            const arr = [v2, i];
            groups.set(k2, arr);
            multiKeys.push({ j: 2, starts: arr });
        }
        else
            v2.push(i);
    }
    const wordPhone = (wi) => phonemes.slice(words[wi].start, words[wi].end);
    const seen = new Set();
    // Main's string-keyed groups met each key at its first start, j = 1 before j = 2: keep that order for the paths.
    multiKeys.sort((x, y) => x.starts[0] * 2 + x.j - (y.starts[0] * 2 + y.j));
    for (let g = 0; g < multiKeys.length; g++) {
        const { j, starts } = multiKeys[g];
        const by = new Map();
        for (let si = 0; si < starts.length; si++) {
            const s = starts[si];
            const k = ids[s + j];
            const p = wordPhone(s + j);
            const set = by.get(k);
            if (set)
                set.add(p);
            else
                by.set(k, new Set([p]));
        }
        if (by.size < 2)
            continue;
        for (let si = 0; si < starts.length; si++) {
            const s = starts[si];
            const ownPhone = wordPhone(s + j);
            const mine = consonants(ownPhone);
            const written = wordPhone(s) + wordPhone(s + 1) + wordPhone(s + 2) + wordPhone(s + 3);
            const prefix = j === 1 ? wordPhone(s) : wordPhone(s) + wordPhone(s + 1);
            const suffix = j === 1 ? wordPhone(s + 2) + wordPhone(s + 3) : wordPhone(s + 3);
            const ownId = ids[s + j];
            for (const [k, forms] of by) {
                if (k === ownId)
                    continue;
                for (const altWord of forms) {
                    if (consonants(altWord) === mine || altWord === ownPhone)
                        continue;
                    const id = `${s}\0${j}\0${altWord}`;
                    if (seen.has(id))
                        continue;
                    seen.add(id);
                    const alt = prefix + altWord + suffix;
                    const path = { start: s, word: s + j, written, alt, altWord };
                    const list = map.get(path.word);
                    if (list)
                        list.push(path);
                    else
                        map.set(path.word, [path]);
                }
            }
        }
    }
    cache.set(index, map);
    return map;
}
Object.defineProperties(__e, { "PHRASE_SWITCH": { enumerable: true, configurable: true, get: () => PHRASE_SWITCH }, "PHRASE_PEAK": { enumerable: true, configurable: true, get: () => PHRASE_PEAK }, "letterSkeleton": { enumerable: true, configurable: true, get: () => letterSkeleton }, "wordSkeletons": { enumerable: true, configurable: true, get: () => wordSkeletons }, "parallelPaths": { enumerable: true, configurable: true, get: () => parallelPaths } });
return __e;
})();
// engine/fuzzy.js
const m8 = (() => {
const __e = {};


/** Integer cost units; one plain edit costs `UNIT`. */
const UNIT = 10;
const LENGTH_CHANGE = 2;
const CONFUSABLE = 5;
const SHORT_VOWEL = 5;
const MADD_LETTERS = new Set(["ā", "ī", "ū"]);
const SHORT_VOWELS = new Set(["a", "i", "u"]);
const CONFUSABLE_PAIRS = ["هح", "عء", "صس", "ضد", "طت", "قك", "ذز", "ثس"];
const confusable = new Set(CONFUSABLE_PAIRS.flatMap(([a, b]) => [a + b, b + a]));
/** Tracking-equivalent allophones in `tilawa-hafs-v6` (heavy/light r/l, qalqalah release, concealed nasals). */
const ALLOPHONE_BASE = {
    "ɫ": "ل", "ʀ": "ر", "ŋ": "ن", "ɱ": "م",
    Q: "ق", T: "ط", B: "ب", J: "ج", D: "د",
};
/** The plain consonants: no vowel, madd, ghunna or qalqalah mark. */
const CONSONANTS = new Set("ءبتثجحخدذرزسشصضطظعغفقكلمنهويɫʀQTBJD");
/** Same vowel quality across short/long length in `tilawa-hafs-v6`. */
const V6_LONG_TO_SHORT = { "ā": "a", "ī": "i", "ū": "u" };
function subCost(ref, obs) {
    if (ref === obs)
        return 0;
    const rb = ALLOPHONE_BASE[ref] ?? ref;
    const ob = ALLOPHONE_BASE[obs] ?? obs;
    if (rb === ob)
        return 0;
    if (confusable.has(rb + ob))
        return CONFUSABLE;
    if (SHORT_VOWELS.has(ref) && SHORT_VOWELS.has(obs))
        return SHORT_VOWEL;
    if ((V6_LONG_TO_SHORT[ref] ?? ref) === (V6_LONG_TO_SHORT[obs] ?? obs))
        return SHORT_VOWEL;
    return UNIT;
}
/** Concealed nasal (ikhfa / iqlab) runs and mushaddad noon/meem runs in `tilawa-hafs-v6`. */
const GHUNNA_RUNS = new Set(["ŋ", "ɱ"]);
const GHUNNA_DOUBLED = new Set(["ن", "م"]);
/**
 * Whether a run of `p` that is `run` long before an edit and `run ± 1` after it is still the same sound, held
 * longer or shorter. A doubled noon or meem shorter than 3 is a shadda, so shortening it is a real error.
 */
function isLengthening(p, run) {
    if (MADD_LETTERS.has(p) || GHUNNA_RUNS.has(p))
        return run >= 2;
    if (GHUNNA_DOUBLED.has(p))
        return run >= 3;
    return false;
}
/** Sounds whose held length varies between reciters; runs of them collapse before posterior scoring. */
const HELD = new Set([...MADD_LETTERS, ...GHUNNA_RUNS]);
const isHeld = (p) => HELD.has(p);
/**
 * Collapse held-sound runs so CTC scoring doesn't charge length: a madd or ghunna run becomes one token, and a noon or
 * meem run of 3 or more (ghunna on a shadda) becomes two. Length stays the decoded alignment's job.
 */
function collapseHeld(tokens) {
    const out = [];
    for (let i = 0; i < tokens.length;) {
        let j = i;
        while (j < tokens.length && tokens[j] === tokens[i])
            j++;
        const run = j - i;
        const keep = HELD.has(tokens[i]) ? 1 : GHUNNA_DOUBLED.has(tokens[i]) && run >= 3 ? 2 : run;
        for (let k = 0; k < keep; k++)
            out.push(tokens[i]);
        i = j;
    }
    return out;
}
function indelCost(p, lengthening) {
    if (lengthening)
        return LENGTH_CHANGE;
    if (SHORT_VOWELS.has(p))
        return SHORT_VOWEL;
    return UNIT;
}
/** Length of the run of `s[k]` that contains `k`. */
function runAt(s, k) {
    let a = k;
    let b = k;
    while (a > 0 && s[a - 1] === s[k])
        a--;
    while (b + 1 < s.length && s[b + 1] === s[k])
        b++;
    return b - a + 1;
}
/**
 * Inserting `p` before `ref[at]`: lengthening when it sits beside a reference run of `p`. Only `ref` before `end` counts
 * as a neighbour.
 */
function insertionCost(ref, at, p, end = ref.length) {
    const before = at > 0 && ref[at - 1] === p ? runAt(ref, at - 1) : 0;
    const after = at < end && ref[at] === p ? runAt(ref, at) : 0;
    return indelCost(p, isLengthening(p, Math.max(before, after) + 1));
}
/** Dropping `ref[at]`: shortening when it's part of a held run. */
function deletionCost(ref, at) {
    return indelCost(ref[at], isLengthening(ref[at], runAt(ref, at)));
}
const INF = Infinity;
const codes = new Map();
const tokenCode = (p) => {
    let c = codes.get(p);
    if (c === undefined)
        codes.set(p, (c = codes.size));
    return c;
};
/** `subCost(ref, obs) + EDIT` by observed token code, or 0 on a match; rows grow as new tokens appear. */
const subRows = [];
function subTable(refCode) {
    const have = subRows[refCode];
    if (have && have.filled === codes.size)
        return have.row;
    const ref = [...codes.keys()][refCode];
    const row = new Float64Array(codes.size);
    for (const [obs, c] of codes)
        row[c] = ref === obs ? 0 : subCost(ref, obs) + EDIT;
    subRows[refCode] = { row, filled: codes.size };
    return row;
}
/**
 * Each plain edit adds this to the DP key, so equal weighted costs resolve to the path with fewer edits and the PER
 * isn't inflated by an arbitrary choice. A power of two keeps the sums exact; it stays below 1 for up to 2^20 edits.
 */
const EDIT = 2 ** -20;
/** Starting inside a word: the clip was cut mid-word. */
const MID_WORD_START = 10;
/**
 * The cost `alignSubstring(ref, lo, hi, obs, (o) => o === lo, { strictStart: true })` finds for `obs`, kept as `obs`
 * grows a phoneme at a time: one DP column per phoneme instead of the whole table per call. `cost()` is null where
 * that alignment is null.
 */
function growingFit(ref, lo, hi) {
    const n = hi - lo;
    const del = new Float64Array(n + 1);
    for (let i = 1; i <= n; i++)
        del[i] = deletionCost(ref, lo + i - 1) + EDIT;
    let col = new Float64Array(n + 1).fill(INF);
    col[0] = 0;
    let cost = 0;
    let heard = 0;
    return {
        /** Phonemes pushed so far. */
        get heard() {
            return heard;
        },
        push(p) {
            const next = new Float64Array(n + 1);
            let min = (next[0] = col[0] + (insertionCost(ref, lo, p, hi) + EDIT));
            for (let i = 1; i <= n; i++) {
                const r = ref[lo + i - 1];
                let v = col[i] + (insertionCost(ref, lo + i, p, hi) + EDIT);
                const sub = col[i - 1] + (r === p ? 0 : subCost(r, p) + EDIT);
                if (sub < v)
                    v = sub;
                const gap = next[i - 1] + del[i];
                if (gap < v)
                    v = gap;
                next[i] = v;
                if (v < min)
                    min = v;
            }
            col = next;
            cost = min;
            heard++;
        },
        // As `alignSubstring` reports it: the weighted cost, without the edit count that only breaks ties.
        cost: () => (cost < INF ? Math.floor(cost) : null),
    };
}
/** The least that inserting or dropping `p` costs anywhere: a held sound's lengthening, where `p` can be one. */
const indelFloor = (p) => indelCost(p, isLengthening(p, Infinity));
/**
 * The fits `growingFit(ref, start, end(start))` may find for `obs` below `bar`, for many starts at once: each start
 * whose fit may cost less than `bar`, with the least a fit of `obs` to the part of its reference walked may cost (a fit
 * that reads further may cost less), cheapest first. A start left out costs `bar` or more. `starts` are sorted by the
 * reference text from each start to its `end`, so starts that share their first phonemes sit together and are walked as
 * one branch of a trie: they share its DP rows, and since a row's cheapest cell bounds every row below it, a branch
 * whose row reaches `bar` is dropped whole. While a branch holds several starts, an insertion or deletion is priced at
 * the least it costs beside any neighbour (`indelFloor`); once it holds one, the reference prices them as `growingFit`
 * does.
 */
function fitBounds(ref, starts, end, obs, bar) {
    const m = obs.length;
    const found = [];
    // Per heard phoneme: the least an insertion of it costs anywhere, and what it costs beside no run of it.
    const floor = new Float64Array(m);
    const plain = new Float64Array(m);
    for (let j = 0; j < m; j++)
        [floor[j], plain[j]] = [indelFloor(obs[j]), indelCost(obs[j], false)];
    // Per reference phoneme, what substituting it for each heard phoneme costs.
    const subs = new Map();
    const subRow = (r) => {
        let row = subs.get(r);
        if (!row) {
            row = new Float64Array(m);
            for (let j = 0; j < m; j++)
                row[j] = subCost(r, obs[j]);
            subs.set(r, row);
        }
        return row;
    };
    const rows = [new Float64Array(m + 1)];
    for (let j = 1; j <= m; j++)
        rows[0][j] = rows[0][j - 1] + floor[j - 1];
    // Starts [a, b) share their first `depth` phonemes, which `rows[depth]` aligns against each prefix of `obs`; `best`
    // is the cheapest fit of all of `obs` to some prefix of them (a fit's reference end is free).
    const walk = (a, b, depth, best) => {
        if (best < bar) {
            for (let k = a; k < b; k++)
                found.push({ start: starts[k], bound: best });
            return;
        }
        const row = rows[depth];
        const next = (rows[depth + 1] ??= new Float64Array(m + 1));
        for (let k = a; k < b;) {
            const s = starts[k];
            const e = end(s);
            if (s + depth >= e) {
                k++;
                continue;
            }
            const r = ref[s + depth];
            let l = k + 1;
            while (l < b && starts[l] + depth < end(starts[l]) && ref[starts[l] + depth] === r)
                l++;
            const one = l - k === 1;
            const del = one ? deletionCost(ref, s + depth) : indelFloor(r);
            const sub = subRow(r);
            // With one start, an insertion beside a run of its sound (before or after it) is priced as `insertionCost` does.
            const at = s + depth + 1;
            const [before, after] = [ref[at - 1], at < e ? ref[at] : ""];
            let min = (next[0] = row[0] + del);
            for (let j = 1; j <= m; j++) {
                const p = obs[j - 1];
                let v = row[j] + del;
                const d = row[j - 1] + sub[j - 1];
                if (d < v)
                    v = d;
                const ins = next[j - 1] + (!one ? floor[j - 1] : p === before || p === after ? insertionCost(ref, at, p, e) : plain[j - 1]);
                if (ins < v)
                    v = ins;
                next[j] = v;
                if (v < min)
                    min = v;
            }
            if (min < bar)
                walk(k, l, depth + 1, Math.min(best, next[m]));
            k = l;
        }
    };
    walk(0, starts.length, 0, rows[0][m]);
    return found.sort((x, y) => x.bound - y.bound);
}
/**
 * Semi-global weighted alignment of all of `obs` against a substring of `ref[lo, hi)`.
 * Word starts (`isStart`) are free; its end is free so an in-progress word can match.
 */
function alignSubstring(ref, lo, hi, obs, isStart, options = {}) {
    const n = hi - lo;
    const m = obs.length;
    const w = m + 1;
    const d = new Float64Array((n + 1) * w);
    const at = (i, j) => i * w + j;
    const r = (i) => ref[lo + i - 1];
    const insCost = (i, j) => insertionCost(ref, lo + i, obs[j - 1], hi) + EDIT;
    const delCost = (i) => deletionCost(ref, lo + i - 1) + EDIT;
    const sub = (i, j) => (r(i) === obs[j - 1] ? 0 : subCost(r(i), obs[j - 1]) + EDIT);
    const startCost = (i) => (isStart(lo + i) ? 0 : options.strictStart ? INF : MID_WORD_START);
    const skip = new Float64Array(m + 1).fill(INF);
    skip[0] = 0;
    if (options.conf)
        for (let j = 1; j <= m; j++)
            skip[j] = skip[j - 1] + Math.round(UNIT * options.conf[j - 1]) + EDIT;
    // The fill below is the hot loop of global search; it reads costs from small tables instead of the closures above.
    const obsCode = new Int32Array(m + 1);
    const insBase = new Float64Array(m + 1);
    for (let j = 1; j <= m; j++) {
        obsCode[j] = tokenCode(obs[j - 1]);
        insBase[j] = indelCost(obs[j - 1], false) + EDIT;
    }
    for (let i = 0; i <= n; i++) {
        const start = startCost(i);
        const row = i * w;
        d[row] = start;
        // Insertion before ref[lo + i] only differs from its base cost beside a reference run of the same sound.
        const prevCode = lo + i > 0 ? tokenCode(ref[lo + i - 1]) : -1;
        const nextCode = lo + i < hi ? tokenCode(ref[lo + i]) : -1;
        const del = i > 0 ? delCost(i) : INF;
        const subRow = i > 0 ? subTable(prevCode) : null;
        for (let j = 1; j <= m; j++) {
            const c = obsCode[j];
            const ins = c === prevCode || c === nextCode ? insCost(i, j) : insBase[j];
            let best = Math.min(d[row + j - 1] + ins, start + skip[j]);
            if (subRow)
                best = Math.min(best, d[row - w + j - 1] + subRow[c], d[row - w + j] + del);
            d[row + j] = best;
        }
    }
    let endI = -1;
    for (let i = 0; i <= n; i++)
        if (endI === -1 || d[at(i, m)] < d[at(endI, m)])
            endI = i;
    if (endI === -1 || d[at(endI, m)] >= INF)
        return null;
    const ops = [];
    let i = endI;
    let j = m;
    while (j > 0) {
        const here = d[at(i, j)];
        if (here === startCost(i) + skip[j]) {
            // Dropped leading phonemes stay in the path as insertions so the PER still counts them.
            for (let k = j; k > 0; k--)
                ops.push({ op: "ins", obs: obs[k - 1], obsAt: k - 1 });
            break;
        }
        if (i > 0 && j > 0 && here === d[at(i - 1, j - 1)] + sub(i, j)) {
            ops.push(r(i) === obs[j - 1] ? { op: "match", ref: r(i), refAt: i - 1, obsAt: j - 1 } : { op: "sub", ref: r(i), obs: obs[j - 1], refAt: i - 1, obsAt: j - 1 });
            i--;
            j--;
        }
        else if (i > 0 && here === d[at(i - 1, j)] + delCost(i)) {
            ops.push({ op: "del", ref: r(i), refAt: i - 1 });
            i--;
        }
        else {
            ops.push({ op: "ins", obs: obs[j - 1], obsAt: j - 1 });
            j--;
        }
    }
    ops.reverse();
    for (const o of ops)
        if (o.op !== "ins")
            o.refAt -= i;
    const length = endI - i;
    const edits = ops.filter((o) => o.op !== "match").length;
    return { start: lo + i, end: lo + endI, cost: Math.floor(d[at(endI, m)]), per: length ? edits / length : edits ? Infinity : 0, path: ops };
}
Object.defineProperties(__e, { "UNIT": { enumerable: true, configurable: true, get: () => UNIT }, "CONSONANTS": { enumerable: true, configurable: true, get: () => CONSONANTS }, "subCost": { enumerable: true, configurable: true, get: () => subCost }, "isHeld": { enumerable: true, configurable: true, get: () => isHeld }, "collapseHeld": { enumerable: true, configurable: true, get: () => collapseHeld }, "insertionCost": { enumerable: true, configurable: true, get: () => insertionCost }, "deletionCost": { enumerable: true, configurable: true, get: () => deletionCost }, "MID_WORD_START": { enumerable: true, configurable: true, get: () => MID_WORD_START }, "growingFit": { enumerable: true, configurable: true, get: () => growingFit }, "fitBounds": { enumerable: true, configurable: true, get: () => fitBounds }, "alignSubstring": { enumerable: true, configurable: true, get: () => alignSubstring } });
return __e;
})();
// engine/checker-lexical.js
const m9 = (() => {
const __e = {};

const CONSONANTS = m8.CONSONANTS;
const deletionCost = m8.deletionCost;
const insertionCost = m8.insertionCost;
const subCost = m8.subCost;
const UNIT = m8.UNIT;
function isConsonant(ch) {
    return CONSONANTS.has(ch);
}
function isHeldCode(c) {
    // v6 long vowels (ā ī ū) and concealed nasals (ŋ ɱ)
    return c === 0x0101 || c === 0x012b || c === 0x016b || c === 0x014b || c === 0x0271;
}
function isGhunnaDoubledCode(c) {
    return c === 0x0646 || c === 0x0645;
}
/** Zero-allocation string equivalent of `collapseHeld([...s]).join("")` when no held run collapses. */
function form(s) {
    const n = s.length;
    if (n < 2)
        return s;
    let needs = false;
    for (let i = 0; i < n;) {
        const c = s.charCodeAt(i);
        let j = i + 1;
        while (j < n && s.charCodeAt(j) === c)
            j++;
        const run = j - i;
        if (run >= 2 && (isHeldCode(c) || (run >= 3 && isGhunnaDoubledCode(c)))) {
            needs = true;
            break;
        }
        i = j;
    }
    if (!needs)
        return s;
    let out = "";
    for (let i = 0; i < n;) {
        const c = s.charCodeAt(i);
        let j = i + 1;
        while (j < n && s.charCodeAt(j) === c)
            j++;
        const run = j - i;
        const keep = isHeldCode(c) ? 1 : isGhunnaDoubledCode(c) && run >= 3 ? 2 : run;
        if (keep === run)
            out += s.slice(i, j);
        else
            out += keep === 1 ? s[i] : s[i] + s[i];
        i = j;
    }
    return out;
}
function norm(s) {
    return form(s);
}
function consonantsOf(s) {
    let out = "";
    for (let i = 0; i < s.length; i++) {
        if (isConsonant(s[i]))
            out += s[i];
    }
    return out;
}
/**
 * A grammatical ending (ـما, a case vowel on top of it) stays at the tail. Longer than this, the divergence is the
 * stem and the ordinary consonant rules own it.
 */
const END = 4;
/** Common stem, then two short tails. The stem has to outlast either tail, so a short shared prefix is not an ending. */
function residual(a, b) {
    let i = 0;
    while (i < a.length && i < b.length && a[i] === b[i])
        i++;
    const sa = a.slice(i), sb = b.slice(i);
    if (!i || sa.length > END || sb.length > END || i <= sa.length || i <= sb.length)
        return null;
    return { stem: a.slice(0, i), sa, sb };
}
/** One side adds or drops consonants and the other side is only vowels, madd or a waqf mark. A substitution is neither. */
function endSegment(sa, sb) {
    const ca = consonantsOf(sa), cb = consonantsOf(sb);
    if ((ca.length === 0) === (cb.length === 0))
        return null;
    return ca || cb;
}
/** Cost of the tails only. The matched stem stays put, so a following vowel cannot be rewritten into the consonant. */
function endingCost(stem, sa, sb) {
    const ref = stem + sa, base = stem.length, n = sa.length, m = sb.length;
    let row = new Float64Array(m + 1);
    for (let j = 1; j <= m; j++)
        row[j] = row[j - 1] + insertionCost(ref, base, sb[j - 1], ref.length);
    for (let i = 1; i <= n; i++) {
        const next = new Float64Array(m + 1);
        next[0] = row[0] + deletionCost(ref, base + i - 1);
        for (let j = 1; j <= m; j++) {
            next[j] = Math.min(row[j - 1] + subCost(sa[i - 1], sb[j - 1]), row[j] + deletionCost(ref, base + i - 1), next[j - 1] + insertionCost(ref, base + i, sb[j - 1], ref.length));
        }
        row = next;
    }
    return row[m];
}
/**
 * Align individual consonants independently of vowels, using the existing costs. Hard edits sharing an original
 * contiguous run on either side count as one independent change. This keeps a doubled identity change together
 * without inventing edits when vowels split a run, or erasing separate changes on both sides of a vowel.
 */
function hardConsonantEdits(expected, observed) {
    const a = form(expected), b = form(observed);
    const consonants = (s) => {
        const out = [];
        let run = -1;
        for (let i = 0; i < s.length; i++)
            if (CONSONANTS.has(s[i])) {
                if (!i || s[i - 1] !== s[i])
                    run++;
                out.push({ at: i, run });
            }
        return out;
    };
    const r = consonants(a), o = consonants(b), width = o.length + 1;
    // Only the current reference/observed runs can receive future edits. Preserve five frontier states so a later
    // substitution can join their components before they close: none, R, O, R/O separate, R/O joined.
    const cell = (i, j, state) => (i * width + j) * 5 + state;
    const cost = new Float64Array((r.length + 1) * width * 5).fill(Infinity);
    const closed = new Float64Array(cost.length).fill(Infinity);
    cost[0] = closed[0] = 0;
    for (let i = 0; i <= r.length; i++)
        for (let j = 0; j <= o.length; j++)
            for (let state = 0; state < 5; state++) {
                const from = cell(i, j, state);
                if (!Number.isFinite(cost[from]))
                    continue;
                const step = (di, dj, charge) => {
                    let activeR = state === 1 || state >= 3, activeO = state === 2 || state >= 3;
                    let joined = state === 4;
                    if (charge >= UNIT) {
                        if (di)
                            activeR = true;
                        if (dj)
                            activeO = true;
                        if (di && dj)
                            joined = true;
                    }
                    const ni = i + di, nj = j + dj;
                    const keepR = activeR && ni < r.length && r[ni].run === r[i]?.run;
                    const keepO = activeO && nj < o.length && o[nj].run === o[j]?.run;
                    const finished = joined ? Number(!keepR && !keepO) : Number(activeR && !keepR) + Number(activeO && !keepO);
                    const next = keepR && keepO ? (joined ? 4 : 3) : keepR ? 1 : keepO ? 2 : 0;
                    const to = cell(ni, nj, next), c = cost[from] + charge, h = closed[from] + finished;
                    if (c < cost[to] || (c === cost[to] && h < closed[to])) {
                        cost[to] = c;
                        closed[to] = h;
                    }
                };
                if (i < r.length && j < o.length)
                    step(1, 1, subCost(a[r[i].at], b[o[j].at]));
                if (i < r.length)
                    step(1, 0, deletionCost(a, r[i].at));
                if (j < o.length)
                    step(0, 1, insertionCost(a, r[i]?.at ?? a.length, b[o[j].at]));
            }
    return closed[cell(r.length, o.length, 0)];
}
const N_ENDINGS = ["ū", "ī", "ā", "ay"];
const VERB_PREFIXES = ["ي", "ت", "ن", "ء"];
const VERB_PROCLITICS = ["", "وa", "فa", "لa", "لi", "سa", "وaلa", "فaلa", "وaسa", "فaسa"];
const PROCLITICS = [
    "ل", "ءaل", "وa", "فa", "بi", "لi", "كa",
    "وaل", "فaل", "بiل", "لiل", "كaل", "وaءaل", "فaءaل",
    "وaبi", "فaبi", "وaلi", "فaلi", "وaبiل", "فaبiل", "وaلiل", "فaلiل",
];
const RE_N_ENDING = /^(.*?)(ū|ī|ā|aي)\u0646([aiu])?$/;
function endingKind(raw) {
    return raw === "aي" ? "ay" : raw;
}
function expectedTrailVowel(kind) {
    return kind === "ū" || kind === "ī" ? "a" : "i";
}
function matchEnding(s) {
    const m = RE_N_ENDING.exec(s);
    if (!m)
        return null;
    const kind = endingKind(m[2]);
    // Plural -ūna/-īna takes fatha (or waqf); dual -āni/-ayni takes kasra (or waqf). Rejects non-inflectional -āna/-ayna (كَانَ, بَيْنَ).
    if (m[3] && m[3] !== expectedTrailVowel(kind))
        return null;
    return { stem: m[1], kind, trail: Boolean(m[3]) };
}
function renderEnding(kind, trail) {
    const core = kind === "ay" ? "aي" : kind;
    if (!trail)
        return `${core}\u0646`;
    return `${core}\u0646${expectedTrailVowel(kind)}`;
}
function stripTrailVowel(s) {
    if (!s.length)
        return s;
    const last = s[s.length - 1];
    return last === "a" || last === "i" || last === "u" ? s.slice(0, -1) : s;
}
/** Shared by checker instances; only supported reference pronunciations enter the whole-word vocabulary. */
const cache = new WeakMap();
function build(index) {
    const words = index.words;
    const phonemes = index.phonemes;
    const wordForms = index.wordForms;
    const isolatedWordForms = index.isolatedWordForms;
    const proclitics = PROCLITICS;
    const word = (wi) => phonemes.slice(words[wi].start, words[wi].end);
    const formsOf = (wi) => {
        const w = words[wi];
        const out = [];
        const add = (raw) => {
            if (!raw)
                return;
            const f = form(raw);
            if (f && out.indexOf(f) < 0)
                out.push(f);
        };
        add(phonemes.slice(w.start, w.end));
        const wf = wordForms?.[wi];
        if (wf)
            for (let i = 0; i < wf.length; i++)
                add(wf[i]);
        return out;
    };
    const wordNormsOf = (wi, includeIso = false) => {
        const own = formsOf(wi);
        const out = [];
        for (let i = 0; i < own.length; i++) {
            const n = norm(own[i]);
            if (n && out.indexOf(n) < 0)
                out.push(n);
        }
        if (includeIso) {
            const iso = norm(isolatedWordForms?.[wi] ?? "");
            if (iso && out.indexOf(iso) < 0)
                out.push(iso);
        }
        return out;
    };
    // Lazy whole-Quran vocabulary tables: built only when a mismatch triggers the rule that needs them.
    let attestedCache = null;
    let attestedBareCache = null;
    let attestedWordsBareCache = null;
    let stemCache = null;
    let skelCache = null;
    let altCache = null;
    const caseSwapCache = new Map();
    const prefixSwapCache = new Map();
    const getAttested = () => {
        if (attestedCache)
            return attestedCache;
        const seenRaw = new Set();
        const attested = new Set();
        for (let i = 0; i < words.length; i++) {
            const w = words[i];
            if (w.end > w.start) {
                const s = phonemes.slice(w.start, w.end);
                if (!seenRaw.has(s)) {
                    seenRaw.add(s);
                    const f = form(s);
                    if (f)
                        attested.add(f);
                }
            }
            const wf = wordForms?.[i];
            if (wf) {
                for (let j = 0; j < wf.length; j++) {
                    const raw = wf[j];
                    if (raw && !seenRaw.has(raw)) {
                        seenRaw.add(raw);
                        const f = form(raw);
                        if (f)
                            attested.add(f);
                    }
                }
            }
        }
        attestedCache = attested;
        return attested;
    };
    const getStemTables = () => {
        if (stemCache)
            return stemCache;
        const attested = getAttested();
        const rawByForm = new Map();
        const seenRaw = new Set();
        if (wordForms) {
            for (let i = 0; i < wordForms.length; i++) {
                const list = wordForms[i];
                for (let j = 0; j < list.length; j++) {
                    const raw = list[j];
                    if (!raw || seenRaw.has(raw))
                        continue;
                    seenRaw.add(raw);
                    const key = form(raw);
                    const have = rawByForm.get(key);
                    if (have)
                        have.push(raw);
                    else
                        rawByForm.set(key, [raw]);
                }
            }
        }
        // Forms that share a stem and differ by a short tail. Queried from the written word's own tail, never from a verse.
        const byStem = new Map();
        for (const f of attested) {
            for (let n = 0; n <= END && n < f.length; n++) {
                const stem = f.slice(0, f.length - n);
                if (stem.length <= n)
                    continue;
                const list = byStem.get(stem);
                if (list)
                    list.push(f);
                else
                    byStem.set(stem, [f]);
            }
        }
        stemCache = { byStem, rawByForm };
        return stemCache;
    };
    const getBySkel = () => {
        if (skelCache)
            return skelCache;
        const bySkel = new Map();
        const seenNorm = new Set();
        for (const f of getAttested()) {
            const n = norm(f);
            if (!n || seenNorm.has(n))
                continue;
            seenNorm.add(n);
            const sk = consonantsOf(n);
            if (sk.length < 2)
                continue;
            const have = bySkel.get(sk);
            if (have)
                have.push(n);
            else
                bySkel.set(sk, [n]);
        }
        skelCache = bySkel;
        return bySkel;
    };
    const boundary = (text, before) => (text.length ? (before ? text[text.length - 1] : text[0]) : undefined);
    const contextKey = (before, after) => `${before ?? "^"}|${after ?? "$"}`;
    const getAltTables = () => {
        if (altCache)
            return altCache;
        const isolated = new Set();
        if (isolatedWordForms) {
            const seenIso = new Set();
            for (let i = 0; i < isolatedWordForms.length; i++) {
                const raw = isolatedWordForms[i];
                if (!raw || seenIso.has(raw))
                    continue;
                seenIso.add(raw);
                const f = form(raw);
                if (f)
                    isolated.add(f);
            }
        }
        const connected = new Map();
        const formMemo = new Map();
        const nWords = words.length;
        for (let wi = 0; wi < nWords; wi++) {
            const w = words[wi];
            if (w.start === w.end)
                continue;
            let prevIdx = wi - 1;
            while (prevIdx >= 0 && words[prevIdx].surah === w.surah && words[prevIdx].ayah === w.ayah && words[prevIdx].start === words[prevIdx].end)
                prevIdx--;
            const before = prevIdx >= 0 && words[prevIdx].surah === w.surah && words[prevIdx].ayah === w.ayah ? phonemes[words[prevIdx].end - 1] : undefined;
            let nextIdx = wi + 1;
            while (nextIdx < nWords && words[nextIdx].surah === w.surah && words[nextIdx].ayah === w.ayah && words[nextIdx].start === words[nextIdx].end)
                nextIdx++;
            const after = nextIdx < nWords && words[nextIdx].surah === w.surah && words[nextIdx].ayah === w.ayah ? phonemes[words[nextIdx].start] : undefined;
            const key = `${before ?? "^"}|${after ?? "$"}`;
            const raw = phonemes.slice(w.start, w.end);
            let text = formMemo.get(raw);
            if (text === undefined) {
                text = form(raw);
                formMemo.set(raw, text);
            }
            let contexts = connected.get(text);
            if (!contexts) {
                contexts = new Set();
                connected.set(text, contexts);
            }
            contexts.add(key);
        }
        altCache = { isolated, connected };
        return altCache;
    };
    const matches = (wi, heard) => formsOf(wi).includes(form(heard));
    /**
     * The heard word is another mushaf form that the written word reaches by adding or dropping an ending, and that
     * ending carries a consonant. Waqf and a held vowel change only vowels, tanween or a pause mark, which is one of
     * this word's own forms or has no consonant to anchor.
     */
    /** Plain-nasal realizations of tajweed ikhfaa (`ŋ` -> `ن`) and iqlab/ikhfaa-shafawi (`ɱ` -> `ن`/`م`) are the same word. */
    const tajweedVariants = (own) => {
        const out = new Set(own);
        for (const f of own) {
            if (f.includes("ŋ") || f.includes("ɱ")) {
                out.add(f.replace(/[ŋɱ]/g, "ن"));
                if (f.includes("ɱ"))
                    out.add(f.replace(/ŋ/g, "ن").replace(/ɱ/g, "م"));
            }
        }
        return [...out];
    };
    const ending = (wi, heardRaw) => {
        const heard = form(heardRaw);
        const own = formsOf(wi);
        if (!heard || !own.length)
            return null;
        const ownAll = tajweedVariants(own);
        if (ownAll.includes(heard))
            return null;
        // A vowel-only or pause-mark tail of any own pronunciation (or its plain-nasal realization) is this word, not a different one.
        if (ownAll.some(f => {
            const r = residual(f, heard);
            return !!r && !endSegment(r.sa, r.sb);
        }))
            return null;
        let written = null;
        for (const f of own) {
            const r = residual(f, heard);
            if (!r || !endSegment(r.sa, r.sb))
                continue;
            const cost = endingCost(r.stem, r.sa, r.sb);
            if (!written || cost < written.cost)
                written = { f, cost };
        }
        if (!written || written.cost < UNIT)
            return null;
        const { byStem } = getStemTables();
        let best = Infinity;
        const stems = new Set();
        for (let n = 0; n <= END && n < written.f.length; n++) {
            const stem = written.f.slice(0, written.f.length - n);
            if (stem.length > n)
                stems.add(stem);
        }
        for (const stem of stems)
            for (const alt of byStem.get(stem) ?? []) {
                if (own.includes(alt))
                    continue;
                const fromWritten = residual(written.f, alt);
                if (!fromWritten || !endSegment(fromWritten.sa, fromWritten.sb))
                    continue;
                const fromHeard = residual(alt, heard);
                if (!fromHeard)
                    continue;
                best = Math.min(best, endingCost(fromHeard.stem, fromHeard.sa, fromHeard.sb));
            }
        // The other form has to beat the written word by a consonant, not by a cheaper way to spell the same tail.
        if (written.cost - best < UNIT)
            return null;
        const difference = residual(written.f, heard);
        return difference ? { observedConsonant: consonantsOf(difference.sb).length > 0 } : null;
    };
    /**
     * Attested pronunciations reached by dropping a consonant-bearing ending from this word. A pause or a held vowel
     * drops no consonant, so waqf and اذهبا→اذهب are not here. The raw strings keep madd and ghunna runs; the checker
     * aligns them with the next word so one heard consonant cannot pay for both.
     */
    const droppedSuffixes = (wi) => {
        const written = form(word(wi));
        const own = formsOf(wi);
        if (!written || !own.length)
            return [];
        const { byStem, rawByForm } = getStemTables();
        const stems = new Set();
        for (let n = 0; n <= END && n < written.length; n++) {
            const stem = written.slice(0, written.length - n);
            if (stem.length > n)
                stems.add(stem);
        }
        const out = [];
        const seen = new Set();
        for (const stem of stems)
            for (const alt of byStem.get(stem) ?? []) {
                if (own.includes(alt) || alt.length >= written.length)
                    continue;
                const r = residual(written, alt);
                if (!r || !consonantsOf(r.sa).length || consonantsOf(r.sb).length)
                    continue;
                for (const raw of rawByForm.get(alt) ?? []) {
                    if (seen.has(raw))
                        continue;
                    seen.add(raw);
                    out.push(raw);
                }
            }
        return out;
    };
    // Same consonants, and vowels only where the sounds differ. A shorter string is not that word.
    const same = (a, b) => {
        if (a.length !== b.length)
            return false;
        for (let i = 0; i < a.length; i++) {
            if (a[i] === b[i])
                continue;
            if (CONSONANTS.has(a[i]) || CONSONANTS.has(b[i]) || subCost(a[i], b[i]) >= UNIT)
                return false;
        }
        return true;
    };
    const nearIds = (wi) => {
        const before = [], after = [];
        for (let i = wi - 1; i >= 0 && before.length < 3; i--)
            if (words[i].start !== words[i].end)
                before.push(i);
        for (let i = wi + 1; i < words.length && after.length < 3; i++)
            if (words[i].start !== words[i].end)
                after.push(i);
        const ids = [...before.reverse(), wi, ...after];
        return words[wi].start === words[wi].end ? ids.filter(i => i !== wi) : ids;
    };
    /**
     * The span is a word, a prefix, or a contiguous run of words within ±3 of `wi`. Restarts and false starts
     * spell that neighbourhood; an added word does not.
     */
    const explainsSeam = (wi, heard, fragments = false) => {
        const n = norm(heard);
        if (!n)
            return true;
        const ids = nearIds(wi);
        const lists = ids.map(i => wordNormsOf(i, fragments));
        const matchesSeam = (f) => {
            if (fragments) {
                for (let a = 0; a + n.length <= f.length; a++)
                    if (same(n, f.slice(a, a + n.length)))
                        return true;
                return false;
            }
            return same(n, f) || (n.length < f.length && same(n, f.slice(0, n.length)));
        };
        for (const list of lists)
            for (const f of list)
                if (matchesSeam(f))
                    return true;
        for (let a = 0; a < ids.length; a++) {
            let combos = [""];
            for (let b = a; b < ids.length && b < a + 4; b++) {
                const next = [];
                for (const c of combos)
                    for (const f of lists[b])
                        next.push(c + f);
                const uniq = [...new Set(next)];
                if (b > a)
                    for (const acc of uniq) {
                        if (matchesSeam(acc))
                            return true;
                    }
                combos = uniq.slice(0, 8);
            }
        }
        return false;
    };
    /**
     * A whole mushaf word of at least two consonants, equal under soft costs only: no hard consonant edit and no
     * dropped or added phone. Null when the span is a neighbour, a neighbour prefix, or a run within ±3.
     */
    const surplusWord = (wi, heard) => {
        const n = norm(heard);
        const sk = consonantsOf(n);
        if (sk.length < 2)
            return null;
        for (const f of getBySkel().get(sk) ?? [])
            if (same(n, f))
                return explainsSeam(wi, heard) ? null : f;
        return null;
    };
    const hasMismatchedTrail = (raw) => {
        const m = RE_N_ENDING.exec(raw);
        return Boolean(m?.[3]) && matchEnding(raw) === null;
    };
    const getAttestedBare = () => {
        if (attestedBareCache)
            return attestedBareCache;
        const out = new Set();
        // Only record -ن forms whose own trailing vowel (if present) agrees with plural -ūna/-īna or dual -āni/-ayni.
        // A word like كَانَ / مَكَانَ (primary -āna) must not attest a dual -āni form via its waqf spelling.
        for (let i = 0; i < words.length; i++) {
            const own = ownRawOf(i);
            if (!own.length)
                continue;
            if (!own.some((raw) => matchEnding(form(raw)) !== null))
                continue;
            if (own.some((raw) => hasMismatchedTrail(form(raw))))
                continue;
            for (const raw of own) {
                const m = matchEnding(form(raw));
                if (m)
                    out.add(m.stem + renderEnding(m.kind, false));
            }
        }
        attestedBareCache = out;
        return out;
    };
    const ownRawOf = (wi) => {
        const w = words[wi];
        const out = [];
        const add = (raw) => {
            if (raw && out.indexOf(raw) < 0)
                out.push(raw);
        };
        add(phonemes.slice(w.start, w.end));
        for (const raw of index.waqfForms?.[wi] ?? [])
            add(raw);
        add(index.waslForms?.[wi]);
        for (const raw of wordForms?.[wi] ?? [])
            add(raw);
        return out;
    };
    const isCaseAttested = (stem, kind) => {
        const bare = getAttestedBare();
        const fStem = form(stem);
        const tail = renderEnding(kind, false);
        if (consonantsOf(fStem).length >= 2 && bare.has(fStem + tail))
            return true;
        for (const prefix of proclitics) {
            if (!fStem.startsWith(prefix))
                continue;
            const rest = fStem.slice(prefix.length);
            if (consonantsOf(rest).length >= 2 && bare.has(rest + tail))
                return true;
        }
        return false;
    };
    /**
     * Attested -ن case-ending swaps for `wi` (-ūna/-īna/-āni/-ayni), where the long vowel is medial before final ن.
     * Excludes any variant already in the word's own legal forms (connected, waqf, wasl, isolated).
     */
    const caseEndingSwaps = (wi) => {
        if (caseSwapCache.has(wi))
            return caseSwapCache.get(wi);
        const ownRaw = ownRawOf(wi);
        if (!ownRaw.length) {
            caseSwapCache.set(wi, null);
            return null;
        }
        const primary = matchEnding(ownRaw[0]);
        if (!primary || consonantsOf(primary.stem).length < 2) {
            caseSwapCache.set(wi, null);
            return null;
        }
        // If another legal form of this word has a mismatched trailing vowel (e.g. waqf مَكَان with connected مَكَانَ), skip it.
        if (ownRaw.some(hasMismatchedTrail)) {
            caseSwapCache.set(wi, null);
            return null;
        }
        const ownBare = new Set(ownRaw.map((raw) => stripTrailVowel(norm(raw))));
        const swaps = [];
        for (const alt of N_ENDINGS) {
            if (alt === primary.kind)
                continue;
            const altBare = form(primary.stem) + renderEnding(alt, false);
            if (ownBare.has(altBare) || !isCaseAttested(primary.stem, alt))
                continue;
            const forms = [];
            for (const raw of ownRaw) {
                const m = matchEnding(raw);
                if (!m || m.kind !== primary.kind)
                    continue;
                const swapped = m.stem + renderEnding(alt, m.trail);
                if (forms.indexOf(swapped) < 0)
                    forms.push(swapped);
            }
            if (forms.length)
                swaps.push({ observed: forms[0], forms });
        }
        const result = swaps.length ? { written: ownRaw, swaps } : null;
        caseSwapCache.set(wi, result);
        return result;
    };
    /**
     * Short case-vowel swaps for a mid-ayah word: its connected (wasl) form ends in a short vowel, or that vowel before a
     * tanwin's ن, and the reciter said either other short vowel there (ٱلْكِتَـٰبُ as ٱلْكِتَـٰبَ). The written side keeps every
     * legal form, so a pause that drops the vowel is the word. An ayah-final word is written in its pausal form, where
     * dropping the vowel is the rule, so it has none.
     */
    const caseVowelSwaps = (wi) => {
        const w = words[wi], next = words[wi + 1];
        if (!next || next.surah !== w.surah || next.ayah !== w.ayah)
            return null;
        const raw = word(wi);
        const tanwin = /[\u064b-\u064d\u08f0-\u08f2]/.test(index.wordText?.[wi] ?? "");
        const pos = "aiu".includes(raw.at(-1) ?? "") ? raw.length - 1
            : tanwin && raw.length > 2 && "نŋ".includes(raw.at(-1)) && "aiu".includes(raw.at(-2)) ? raw.length - 2 : -1;
        if (pos < 0 || consonantsOf(form(raw)).length < 2)
            return null;
        const written = ownRawOf(wi);
        const swaps = [..."aiu"].filter((v) => v !== raw[pos]).map((v) => raw.slice(0, pos) + v + raw.slice(pos + 1))
            .filter((f) => !written.includes(f)).map((f) => ({ observed: f, forms: [f] }));
        return swaps.length ? { written, swaps } : null;
    };
    const isExactForm = (wi, heard) => ownRawOf(wi).includes(heard);
    const getAttestedWordsBare = () => {
        if (attestedWordsBareCache)
            return attestedWordsBareCache;
        const out = new Set();
        for (const f of getAttested()) {
            const bare = stripTrailVowel(norm(f));
            if (bare)
                out.add(bare);
        }
        attestedWordsBareCache = out;
        return out;
    };
    /**
     * Attested imperfect-verb prefix swaps (ي/ت/ن/ء, optionally after a proclitic like و/ف/ل/س), such as تَسْتَوِي ↔ يَسْتَوِي.
     * Excludes any form already among the word's own legal readings.
     */
    const prefixSwaps = (wi) => {
        if (prefixSwapCache.has(wi))
            return prefixSwapCache.get(wi);
        const ownRaw = ownRawOf(wi);
        if (!ownRaw.length) {
            prefixSwapCache.set(wi, null);
            return null;
        }
        const primary = form(ownRaw[0]);
        let proclitic = "";
        let prefix = "";
        let tail = "";
        for (const p of VERB_PROCLITICS) {
            if (!primary.startsWith(p))
                continue;
            const rest = primary.slice(p.length);
            if (rest.length < 4 || !VERB_PREFIXES.includes(rest[0]))
                continue;
            const t = rest.slice(1);
            if (!"aiu".includes(t[0]) || consonantsOf(t).length < 2)
                continue;
            proclitic = p;
            prefix = rest[0];
            tail = t;
            break;
        }
        if (!prefix) {
            prefixSwapCache.set(wi, null);
            return null;
        }
        const ownBare = new Set(ownRaw.map((raw) => stripTrailVowel(norm(raw))));
        const attestedBare = getAttestedWordsBare();
        const tailBare = stripTrailVowel(norm(tail));
        const swaps = [];
        for (const alt of VERB_PREFIXES) {
            if (alt === prefix)
                continue;
            const altBareWithProc = proclitic + alt + tailBare;
            const altBareStem = alt + tailBare;
            if (ownBare.has(altBareWithProc))
                continue;
            if (!attestedBare.has(altBareWithProc) && !attestedBare.has(altBareStem))
                continue;
            const forms = [];
            for (const raw of ownRaw) {
                if (!raw.startsWith(proclitic + prefix))
                    continue;
                const swapped = proclitic + alt + raw.slice(proclitic.length + 1);
                if (forms.indexOf(swapped) < 0)
                    forms.push(swapped);
            }
            if (forms.length)
                swaps.push({ observed: forms[0], forms });
        }
        const result = swaps.length ? { written: ownRaw, swaps } : null;
        prefixSwapCache.set(wi, result);
        return result;
    };
    return {
        matches,
        ending,
        caseEndingSwaps,
        caseVowelSwaps,
        isExactForm,
        prefixSwaps,
        droppedSuffixes,
        surplusWord,
        /** A substring of the nearby text can leave enough of its word to beat total omission.
         * Excision must not call that fragment surplus, even when it is itself an attested word. */
        fragmentOfSeam: (wi, heard) => explainsSeam(wi, heard, true),
        alternative(wi, heard, context) {
            const normalized = form(heard);
            const { isolated, connected } = getAltTables();
            const key = context && contextKey(context.before === undefined ? undefined : boundary(context.before, true), context.after === undefined ? undefined : boundary(context.after, false));
            const known = isolated.has(normalized) || (key !== undefined && connected.get(normalized)?.has(key));
            if (!known || matches(wi, heard))
                return false;
            const own = formsOf(wi);
            return own.length > 0 && own.every(expected => hardConsonantEdits(expected, normalized) >= 2);
        },
    };
}
function lexicalWords(index) {
    let words = cache.get(index);
    if (!words) {
        words = build(index);
        cache.set(index, words);
    }
    return words;
}
Object.defineProperties(__e, { "hardConsonantEdits": { enumerable: true, configurable: true, get: () => hardConsonantEdits }, "lexicalWords": { enumerable: true, configurable: true, get: () => lexicalWords } });
return __e;
})();
// engine/align.js
const m11 = (() => {
const __e = {};


/** Unit-cost Levenshtein alignment of observed phonemes against a reference span. */
function align(ref, obs) {
    const n = ref.length;
    const m = obs.length;
    const d = new Uint32Array((n + 1) * (m + 1));
    const at = (i, j) => i * (m + 1) + j;
    for (let i = 0; i <= n; i++)
        d[at(i, 0)] = i;
    for (let j = 0; j <= m; j++)
        d[at(0, j)] = j;
    for (let i = 1; i <= n; i++) {
        for (let j = 1; j <= m; j++) {
            const diag = d[at(i - 1, j - 1)] + (ref[i - 1] === obs[j - 1] ? 0 : 1);
            d[at(i, j)] = Math.min(diag, d[at(i - 1, j)] + 1, d[at(i, j - 1)] + 1);
        }
    }
    const ops = [];
    let i = n;
    let j = m;
    while (i > 0 || j > 0) {
        if (i > 0 && j > 0 && d[at(i, j)] === d[at(i - 1, j - 1)] + (ref[i - 1] === obs[j - 1] ? 0 : 1)) {
            ops.push(ref[i - 1] === obs[j - 1]
                ? { op: "match", ref: ref[i - 1], refAt: i - 1, obsAt: j - 1 }
                : { op: "sub", ref: ref[i - 1], obs: obs[j - 1], refAt: i - 1, obsAt: j - 1 });
            i--;
            j--;
        }
        else if (i > 0 && d[at(i, j)] === d[at(i - 1, j)] + 1) {
            ops.push({ op: "del", ref: ref[i - 1], refAt: i - 1 });
            i--;
        }
        else {
            ops.push({ op: "ins", obs: obs[j - 1], obsAt: j - 1 });
            j--;
        }
    }
    return ops.reverse();
}
Object.defineProperties(__e, { "align": { enumerable: true, configurable: true, get: () => align } });
return __e;
})();
// engine/events.js
const m12 = (() => {
const __e = {};


const EVENT_SCHEMA_VERSION = 1;
Object.defineProperties(__e, { "EVENT_SCHEMA_VERSION": { enumerable: true, configurable: true, get: () => EVENT_SCHEMA_VERSION } });
return __e;
})();
// engine/noisy-channel.js
const m13 = (() => {
const __e = {};

const collapseHeld = m8.collapseHeld;
const deletionCost = m8.deletionCost;
const insertionCost = m8.insertionCost;
const subCost = m8.subCost;
/** Laplace mass on each unseen edit. Part of the estimator, not a placement margin. */
const ALPHA = 0.5;
function channelFromCounts(c) {
    const n = c.phones.length;
    const index = new Map(c.phones.map((p, i) => [p, i]));
    const logSub = [];
    const logDel = new Float64Array(n);
    for (let w = 0; w < n; w++) {
        let total = c.del[w] ?? 0;
        const rowCounts = c.sub[w] ?? [];
        for (let h = 0; h < n; h++)
            total += rowCounts[h] ?? 0;
        const z = total + ALPHA * (n + 1);
        const row = new Float64Array(n);
        for (let h = 0; h < n; h++)
            row[h] = Math.log(((rowCounts[h] ?? 0) + ALPHA) / z);
        logDel[w] = Math.log(((c.del[w] ?? 0) + ALPHA) / z);
        logSub.push(row);
    }
    const logIns = new Float64Array(n);
    const zIns = Math.max(1, c.nWritten) + ALPHA * n;
    for (let h = 0; h < n; h++)
        logIns[h] = Math.log(((c.ins[h] ?? 0) + ALPHA) / zIns);
    return { phones: c.phones, index, logSub, logDel, logIns, cut: c.cut };
}
const NEG = -1e9;
/** Viterbi log P(heard | written) under the channel. */
function spanLogP(heard, written, ch) {
    const n = heard.length;
    const m = written.length;
    const hi = heard.map((p) => ch.index.get(p) ?? -1);
    const wi = written.map((p) => ch.index.get(p) ?? -1);
    const w = m + 1;
    const dp = new Float64Array((n + 1) * w).fill(NEG);
    const at = (i, j) => i * w + j;
    dp[0] = 0;
    for (let i = 0; i <= n; i++) {
        for (let j = 0; j <= m; j++) {
            const cur = dp[at(i, j)];
            if (cur <= NEG / 2)
                continue;
            if (i < n) {
                const h = hi[i];
                const add = h < 0 ? Math.log(ALPHA / (ALPHA * ch.phones.length)) : ch.logIns[h];
                const to = at(i + 1, j);
                if (cur + add > dp[to])
                    dp[to] = cur + add;
            }
            if (j < m) {
                const wr = wi[j];
                const add = wr < 0 ? Math.log(ALPHA / (ALPHA * (ch.phones.length + 1))) : ch.logDel[wr];
                const to = at(i, j + 1);
                if (cur + add > dp[to])
                    dp[to] = cur + add;
            }
            if (i < n && j < m) {
                const h = hi[i];
                const wr = wi[j];
                const add = h < 0 || wr < 0 ? Math.log(ALPHA / (ALPHA * (ch.phones.length + 1))) : ch.logSub[wr][h];
                const to = at(i + 1, j + 1);
                if (cur + add > dp[to])
                    dp[to] = cur + add;
            }
        }
    }
    return dp[at(n, m)];
}
/**
 * Count listener confusions along one minimum-cost alignment of a gold-excluded decode to its
 * canonical phones. Costs are the checker's existing edit costs, so the path is not fit here.
 */
function accumulateChannel(counts, writtenRaw, heardRaw) {
    const index = new Map(counts.phones.map((p, i) => [p, i]));
    const written = collapseHeld([...writtenRaw]);
    const heard = collapseHeld([...heardRaw]);
    const n = written.length;
    const m = heard.length;
    const w = m + 1;
    const dp = new Float64Array((n + 1) * w);
    const bt = new Uint8Array((n + 1) * w);
    const at = (i, j) => i * w + j;
    for (let j = 1; j <= m; j++) {
        dp[j] = dp[j - 1] + insertionCost("", 0, heard[j - 1]);
        bt[j] = 1;
    }
    for (let i = 1; i <= n; i++) {
        dp[at(i, 0)] = dp[at(i - 1, 0)] + deletionCost(written.join(""), i - 1);
        bt[at(i, 0)] = 2;
        for (let j = 1; j <= m; j++) {
            const sub = dp[at(i - 1, j - 1)] + subCost(written[i - 1], heard[j - 1]);
            const ins = dp[at(i, j - 1)] + insertionCost(written.join(""), i, heard[j - 1]);
            const del = dp[at(i - 1, j)] + deletionCost(written.join(""), i - 1);
            let best = sub;
            let how = 0;
            if (ins < best) {
                best = ins;
                how = 1;
            }
            if (del < best) {
                best = del;
                how = 2;
            }
            dp[at(i, j)] = best;
            bt[at(i, j)] = how;
        }
    }
    let i = n;
    let j = m;
    while (i > 0 || j > 0) {
        const how = bt[at(i, j)];
        if (how === 0 && i > 0 && j > 0) {
            const wr = index.get(written[i - 1]);
            const h = index.get(heard[j - 1]);
            if (wr !== undefined && h !== undefined)
                counts.sub[wr][h] += 1;
            if (wr !== undefined)
                counts.nWritten += 1;
            i--;
            j--;
        }
        else if (how === 1 && j > 0) {
            const h = index.get(heard[j - 1]);
            if (h !== undefined)
                counts.ins[h] += 1;
            j--;
        }
        else if (i > 0) {
            const wr = index.get(written[i - 1]);
            if (wr !== undefined) {
                counts.del[wr] += 1;
                counts.nWritten += 1;
            }
            i--;
        }
        else
            break;
    }
}
function emptyCounts(phones, cut = 0) {
    const n = phones.length;
    return {
        phones: [...phones],
        sub: Array.from({ length: n }, () => Array(n).fill(0)),
        del: Array(n).fill(0),
        ins: Array(n).fill(0),
        nWritten: 0,
        cut,
    };
}
Object.defineProperties(__e, { "channelFromCounts": { enumerable: true, configurable: true, get: () => channelFromCounts }, "spanLogP": { enumerable: true, configurable: true, get: () => spanLogP }, "accumulateChannel": { enumerable: true, configurable: true, get: () => accumulateChannel }, "emptyCounts": { enumerable: true, configurable: true, get: () => emptyCounts } });
return __e;
})();
// engine/listener-channel.js
const m14 = (() => {
const __e = {};


/** Empty channel counts: leaves the legacy noisy-channel omission ranker off for v6. */
const LISTENER_CHANNEL = {
    phones: [],
    sub: [],
    del: [],
    ins: [],
    nWritten: 0,
    cut: 0,
};
Object.defineProperties(__e, { "LISTENER_CHANNEL": { enumerable: true, configurable: true, get: () => LISTENER_CHANNEL } });
return __e;
})();
// engine/gap-decode.js
const m16 = (() => {
const __e = {};

const align = m11.align;
/**
 * Context-free gap decode. The streaming model carries a long left context, so speech in a pause between two
 * matched words can come out blank or as the verse word the pause should not contain. A second decode of just
 * that gap has no verse context. Phonemes it recovers, and that are not the anchored neighbours, are the ones
 * the checker's added-word rule can confirm.
 *
 * `GAP_PAD_S` is both the audio kept either side of the gap (so the cropped model still sees the consonants at
 * the edges) and the shortest gap worth re-decoding: anything shorter is neighbour audio, not a pause.
 * `GAP_MIN_CONF` is the checker's default confidence for treating a decoded phone as sure.
 */
const GAP_PAD_S = 0.3;
const GAP_MIN_CONF = 0.6;
/** Same consonant inventory the checker uses to decide an insertion is a word rather than a held vowel. */
const CONSONANTS = new Set("ءبتثجحخدذرزسشصضطظعغفقكلمنهوي");
/** The checker's `MIN_ADDED`: fewer phones than this never become an added word. */
const MIN_ADDED = 3;
function minGapFrames(frameMs) {
    return Math.max(1, Math.round((GAP_PAD_S * 1000) / frameMs));
}
/** Phones already in the gap are replaced by the cropped decode; everything outside the gap stays. */
function placeGap(phonemes, gap, kept) {
    const placed = kept.map((p) => ({
        ...p,
        start: Math.max(gap.fromFrame, Math.min(gap.toFrame - 1, p.start)),
        end: Math.max(gap.fromFrame, Math.min(gap.toFrame - 1, Math.max(p.start, p.end))),
    }));
    return [
        ...phonemes.filter((p) => (p.start + p.end) / 2 < gap.fromFrame || (p.start + p.end) / 2 >= gap.toFrame),
        ...placed,
    ].sort((a, b) => a.start - b.start || a.end - b.end);
}
/**
 * An insertion the checker can call an added word: at least `MIN_ADDED` phones and two consonants.
 * Shorter recoveries are breath, a held waqf vowel, or one noisy edge, and are not spliced.
 */
function gapCarriesAddition(phones) {
    if (phones.length < MIN_ADDED)
        return false;
    let consonants = 0;
    for (const ph of phones)
        if (CONSONANTS.has(ph.p))
            consonants++;
    return consonants >= 2;
}
/**
 * Phones from a context-free decode of the padded gap whose centres lie in `[gapStart, gapEnd)`,
 * dropping a prefix that repeats the left word and a suffix that repeats the right word.
 */
function recoverGapPhonemes(decoded, gapStart, gapEnd, left, right) {
    const mid = decoded.filter((p) => {
        const centre = (p.start + p.end) / 2;
        return centre >= gapStart && centre < gapEnd;
    });
    let a = 0;
    const leftChars = [...left];
    for (let k = Math.min(mid.length, leftChars.length); k > 0; k--) {
        if (left.endsWith(mid.slice(0, k).map((p) => p.p).join(""))) {
            a = k;
            break;
        }
    }
    const last = leftChars.at(-1);
    while (a < mid.length && last !== undefined && mid[a].p === last)
        a++;
    let b = mid.length;
    const rightChars = [...right];
    for (let k = Math.min(b - a, rightChars.length); k > 0; k--) {
        if (right.startsWith(mid.slice(b - k, b).map((p) => p.p).join(""))) {
            b -= k;
            break;
        }
    }
    const first = rightChars[0];
    while (b > a && first !== undefined && mid[b - 1].p === first)
        b--;
    return mid.slice(a, b);
}
/**
 * Frame gaps between consecutive reference words in one monotonic recitation of `obs` against `phonemes[from, to)`.
 * A word anchors a side only when some phone aligned to it is at least `minConf`. The boundary itself is that
 * word's first and last aligned phone, so a low-confidence tail of the word stays with the word.
 */
function interWordGaps(args) {
    const { phonemes, from, to, wordAt, wordText, obs, minFrames } = args;
    const minConf = args.minConf ?? GAP_MIN_CONF;
    if (!obs.length || to <= from)
        return [];
    const path = align(phonemes.slice(from, to), obs.map((p) => p.p).join(""));
    const segs = [];
    for (const op of path) {
        if (op.op !== "match" && op.op !== "sub")
            continue;
        const wi = wordAt(from + op.refAt);
        const ph = obs[op.obsAt];
        const tail = segs.at(-1);
        if (!tail || tail.wi !== wi)
            segs.push({ wi, first: ph.start, last: ph.end, confident: ph.conf >= minConf });
        else {
            tail.last = ph.end;
            if (ph.conf >= minConf)
                tail.confident = true;
        }
    }
    const gaps = [];
    for (let i = 0; i < segs.length - 1; i++) {
        const left = segs[i];
        const right = segs[i + 1];
        if (right.wi !== left.wi + 1 || !left.confident || !right.confident)
            continue;
        const fromFrame = left.last + 1;
        const toFrame = right.first;
        if (toFrame - fromFrame < minFrames)
            continue;
        const leftText = wordText(left.wi);
        const rightText = wordText(right.wi);
        if (!leftText || !rightText)
            continue;
        gaps.push({ fromFrame, toFrame, left: leftText, right: rightText });
    }
    return gaps;
}
Object.defineProperties(__e, { "GAP_PAD_S": { enumerable: true, configurable: true, get: () => GAP_PAD_S }, "GAP_MIN_CONF": { enumerable: true, configurable: true, get: () => GAP_MIN_CONF }, "minGapFrames": { enumerable: true, configurable: true, get: () => minGapFrames }, "placeGap": { enumerable: true, configurable: true, get: () => placeGap }, "gapCarriesAddition": { enumerable: true, configurable: true, get: () => gapCarriesAddition }, "recoverGapPhonemes": { enumerable: true, configurable: true, get: () => recoverGapPhonemes }, "interWordGaps": { enumerable: true, configurable: true, get: () => interWordGaps } });
return __e;
})();
// engine/local.js
const m17 = (() => {
const __e = {};

const CONSONANTS = m8.CONSONANTS;
const UNIT = m8.UNIT;
const deletionCost = m8.deletionCost;
const insertionCost = m8.insertionCost;
const subCost = m8.subCost;
/**
 * Jumping to another word start: back for a repeat or self-correction, ahead for a skip. Both cost the same, so where
 * a landing word's opening also occurs earlier in the window the audio decides, not the direction.
 */
const JUMP_COST = 2 * UNIT;
/** Per phoneme of jump distance; small enough to only break ties, in favour of the nearer landing. */
const JUMP_DISTANCE = 1e-3;
/** The window spans this many ayahs before and after the bookmark's ayah. */
const BACK_AYAHS = 2;
const AHEAD_AYAHS = 2;
/**
 * Entering the next surah: reciters say a basmala between surahs, which the tracker hands to global search, so what
 * reaches a surah's end here (a takbir, a new passage) shouldn't slide into the next surah's opening.
 */
const SURAH_ENTRY = 3 * UNIT;
/** Recent cost is averaged over this many observed phonemes. */
const RECENT = 16;
/**
 * Streaming alignment around a bookmark: one DP column over a window of nearby ayahs, advanced one observed phoneme at
 * a time, with jump arcs from the best state to any word start in the window. Work per phoneme is bounded by the window.
 */
function createLocalSearch(index, start, options = {}) {
    const counting = options.countMatches !== false;
    const consonants = options.countConsonants === true && counting;
    const passage = options.passage;
    const ref = index.phonemes;
    const ayahOfWord = [];
    const ayahStart = [];
    const ayahEnd = [];
    index.words.forEach((w, i) => {
        const prev = index.words[i - 1];
        if (!prev || prev.surah !== w.surah || prev.ayah !== w.ayah)
            ayahStart.push(w.start);
        ayahOfWord.push(ayahStart.length - 1);
        ayahEnd[ayahStart.length - 1] = w.end;
    });
    const wordStarts = new Set(index.words.map((w) => w.start));
    // At-Tawba is the one surah entered without a basmala.
    const surahFirst = new Set(index.words.filter((w, i) => i > 0 && w.surah !== index.words[i - 1].surah && w.surah !== 9).map((w) => w.start));
    const surahOf = (offset) => index.words[index.wordAt(offset)].surah;
    const entry = (offset) => (surahFirst.has(offset) ? SURAH_ENTRY : 0);
    const crossing = (offset) => (surahOf(offset) === surahOf(Math.max(0, best - 1)) ? 0 : SURAH_ENTRY);
    const ayahOf = (offset) => ayahOfWord[index.wordAt(Math.max(0, offset - 1))];
    let lo = 0;
    let cost = new Float64Array(0);
    let origin = new Int32Array(0);
    let edits = new Int32Array(0);
    /** Exact matches of each state's current word along its best path (`LocalPosition.wordMatches`). */
    let matches = new Int32Array(0);
    /** Exact consonant matches of each state's current word along its best path (`LocalPosition.consonantMatches`). */
    let consonantHits = new Int32Array(0);
    /** Exact matches of the word before each state's current word along its best path (`LocalPosition.previousMatches`). */
    let previous = new Int32Array(0);
    let best = start.offset;
    let ayah = -1;
    const recent = [];
    const recentre = (offset) => {
        const a = ayahOf(offset);
        if (a === ayah)
            return;
        ayah = a;
        const newLo = ayahStart[Math.max(0, a - BACK_AYAHS)];
        const newHi = ayahEnd[Math.min(ayahEnd.length - 1, a + AHEAD_AYAHS)];
        const c = new Float64Array(newHi - newLo + 1).fill(Infinity);
        const o = new Int32Array(c.length);
        const e = new Int32Array(c.length);
        const m = new Int32Array(counting ? c.length : 0);
        const q = new Int32Array(consonants ? c.length : 0);
        const r = new Int32Array(consonants ? c.length : 0);
        for (let i = 0; i < c.length; i++) {
            const old = newLo + i - lo;
            if (old >= 0 && old < cost.length) {
                c[i] = cost[old];
                o[i] = origin[old];
                e[i] = edits[old];
                if (counting)
                    m[i] = matches[old];
                if (consonants) {
                    q[i] = consonantHits[old];
                    r[i] = previous[old];
                }
            }
        }
        lo = newLo;
        cost = c;
        origin = o;
        edits = e;
        matches = m;
        consonantHits = q;
        previous = r;
    };
    recentre(start.offset);
    cost[start.offset - lo] = 0;
    origin[start.offset - lo] = start.origin;
    edits[start.offset - lo] = start.edits;
    if (counting)
        matches[start.offset - lo] = start.wordMatches ?? 0;
    if (consonants)
        consonantHits[start.offset - lo] = start.consonantMatches ?? 0;
    return {
        step(p) {
            const n = cost.length;
            const base = cost[best - lo];
            // refinements.passageWindow: from inside the declared passage, no jump lands past its end.
            const jumpsTo = passage && best >= passage.from && best <= passage.to ? passage.to : Infinity;
            const c = new Float64Array(n);
            const o = new Int32Array(n);
            const e = new Int32Array(n);
            const m = new Int32Array(counting ? n : 0);
            const q = new Int32Array(consonants ? n : 0);
            const r = new Int32Array(consonants ? n : 0);
            for (let i = 0; i < n; i++) {
                const at = lo + i;
                let bc = cost[i] + insertionCost(ref, at, p);
                let bo = origin[i];
                let be = edits[i] + 1;
                let bm = counting ? matches[i] : 0;
                let bq = consonants ? consonantHits[i] : 0;
                let br = consonants ? previous[i] : 0;
                if (i > 0) {
                    const s = subCost(ref[at - 1], p) + entry(at - 1);
                    const edit = ref[at - 1] === p ? 0 : 1;
                    // Consuming a word's first phoneme starts counting that word's matches afresh.
                    const opens = wordStarts.has(at - 1);
                    // A consonant heard as written counts once however long it is held: a doubled one is one consonant.
                    const hit = consonants && edit === 0 && CONSONANTS.has(p) && (opens || ref[at - 2] !== p) ? 1 : 0;
                    // On a tie, consuming the reference beats an insertion, so a correct recitation keeps advancing.
                    if (cost[i - 1] + s <= bc) {
                        bc = cost[i - 1] + s;
                        bo = origin[i - 1];
                        be = edits[i - 1] + edit;
                        if (counting)
                            bm = (opens ? 0 : matches[i - 1]) + 1 - edit;
                        if (consonants) {
                            bq = (opens ? 0 : consonantHits[i - 1]) + hit;
                            br = opens ? matches[i - 1] : previous[i - 1];
                        }
                    }
                    const from = at - 1;
                    if (from !== best && from < jumpsTo && wordStarts.has(from)) {
                        // refinements.restartNoEntry: back to the first word of the surah the search is in is a restart, no entry.
                        const enter = entry(at - 1) && !(options.restartNoEntry && !crossing(from)) ? entry(at - 1) : 0;
                        const j = base + JUMP_COST + Math.abs(from - best) * JUMP_DISTANCE + s - entry(at - 1) + enter + (entry(at - 1) ? 0 : crossing(from));
                        if (j < bc) {
                            bc = j;
                            bo = from;
                            be = edit;
                            bm = 1 - edit;
                            bq = hit;
                            br = 0;
                        }
                    }
                    const d = c[i - 1] + deletionCost(ref, at - 1) + entry(at - 1);
                    if (d < bc) {
                        bc = d;
                        bo = o[i - 1];
                        be = e[i - 1] + 1;
                        if (counting)
                            bm = opens ? 0 : m[i - 1];
                        if (consonants) {
                            bq = opens ? 0 : q[i - 1];
                            br = opens ? m[i - 1] : r[i - 1];
                        }
                    }
                }
                c[i] = bc;
                o[i] = bo;
                e[i] = be;
                if (counting)
                    m[i] = bm;
                if (consonants) {
                    q[i] = bq;
                    r[i] = br;
                }
            }
            // Lowest cost wins; ties go to the state nearest plain forward progress.
            let k = -1;
            for (let i = 0; i < n; i++) {
                if (k === -1 || c[i] < c[k] || (c[i] === c[k] && Math.abs(lo + i - best - 1) < Math.abs(lo + k - best - 1)))
                    k = i;
            }
            const min = c[k];
            for (let i = 0; i < n; i++)
                c[i] -= min;
            recent.push(min - base);
            if (recent.length > RECENT)
                recent.shift();
            cost = c;
            origin = o;
            edits = e;
            matches = m;
            consonantHits = q;
            previous = r;
            best = lo + k;
            recentre(best);
        },
        position() {
            const i = best - lo;
            const recentCost = recent.length ? recent.reduce((a, b) => a + b, 0) / UNIT / recent.length : 0;
            return {
                offset: best, origin: origin[i], edits: edits[i], recentCost, stepCost: (recent.at(-1) ?? 0) / UNIT,
                wordMatches: counting ? matches[i] : 0, consonantMatches: consonants ? consonantHits[i] : 0, previousMatches: consonants ? previous[i] : 0,
            };
        },
        // Steps replace the arrays rather than writing into them, so a saved state can share them.
        save: () => ({ lo, cost, origin, edits, matches, consonantHits, previous, best, ayah, recent: [...recent] }),
        restore(state) {
            const s = state;
            ({ lo, cost, origin, edits, matches, consonantHits, previous, best, ayah } = s);
            recent.splice(0, recent.length, ...s.recent);
        },
    };
}
Object.defineProperties(__e, { "createLocalSearch": { enumerable: true, configurable: true, get: () => createLocalSearch } });
return __e;
})();
// engine/reference.js
const m18 = (() => {
const __e = {};


const PHRASE_DIACRITIC_TO_V6 = {
    "َ": "a", "ِ": "i", "ُ": "u", "ا": "ā", "ۦ": "ī", "ۥ": "ū",
    "ٲ": "ء", "۾": "م", "۪": "ā", "ـ": "ā",
};
const SHORT_FOR_LONG = { "ā": "a", "ī": "i", "ū": "u" };
/** Convert phrase diacritics to the v6 reference inventory. Labels already in the inventory are preserved. */
function normalizePhonemesForReference(phonemes, index) {
    const isV6 = index.inventoryId.startsWith("tilawa-hafs-v6");
    if (!isV6 || [...phonemes].every((p) => index.tokens.has(p)))
        return phonemes;
    const out = [];
    for (const raw of phonemes) {
        const p = PHRASE_DIACRITIC_TO_V6[raw] ?? raw;
        if (!index.tokens.has(p))
            continue;
        if (SHORT_FOR_LONG[p] && out.at(-1) === SHORT_FOR_LONG[p])
            out.pop();
        if (out.at(-1) !== p)
            out.push(p);
    }
    return out.join("") || phonemes;
}
function pageRange(asset, page) {
    const p = asset.pages[page - 1];
    if (!Number.isInteger(page) || !p)
        throw new Error(`No Madani page ${page}`);
    return { from: { surah: p[0], ayah: p[1] }, to: { surah: p[2], ayah: p[3] } };
}
const GRAM_SIZE = 4;
/**
 * The connected form opened the way the word is said after a pause. The previous word's assimilated ending doubles
 * this word's first consonant in connected speech (وجوهٌ يومئذ: يييَومَءِذِن); a reader who stops between the two
 * starts it plainly, with the rest still joined to what follows (يَومَءِذِن). The isolated form keeps the plain onset.
 */
function plainOnset(connected, iso) {
    if (!connected || !iso || connected[0] !== iso[0])
        return undefined;
    const run = (s) => { let n = 1; while (s[n] === s[0])
        n++; return n; };
    const extra = run(connected) - run(iso);
    return extra > 0 ? connected.slice(extra) : undefined;
}
const EMPTY_STRINGS = Object.freeze([]);
function dedupForms(connected, waqf, iso, wasl) {
    const wLen = waqf ? waqf.length : 0;
    const iLen = iso ? iso.length : 0;
    if (connected && !wasl && wLen <= 1 && iLen <= 1) {
        const w0 = wLen === 1 ? waqf[0] : "";
        const i0 = iLen === 1 ? iso[0] : "";
        if (!w0 || w0 === connected)
            return !i0 || i0 === connected ? [connected] : [connected, i0];
        return !i0 || i0 === connected || i0 === w0 ? [connected, w0] : [connected, w0, i0];
    }
    const out = [];
    if (connected)
        out.push(connected);
    if (waqf) {
        for (let i = 0; i < wLen; i++) {
            const s = waqf[i];
            if (s && out.indexOf(s) < 0)
                out.push(s);
        }
    }
    if (iso) {
        for (let i = 0; i < iLen; i++) {
            const s = iso[i];
            if (s && out.indexOf(s) < 0)
                out.push(s);
        }
    }
    if (wasl && out.indexOf(wasl) < 0)
        out.push(wasl);
    return out;
}
function loadReferenceIndex(asset) {
    if (isV6(asset))
        return loadV6(asset);
    const words = [];
    const wordForms = [];
    const isolatedWordForms = [];
    const wordText = [];
    const pParts = [];
    let offset = 0;
    for (let ai = 0; ai < asset.ayahs.length; ai++) {
        const ayah = asset.ayahs[ai];
        const base = offset;
        const w = ayah.w;
        const o = ayah.o;
        const p = ayah.p;
        const iso = ayah.iso;
        for (let i = 0; i < w.length; i++) {
            const start = o[i];
            const end = i + 1 < o.length ? o[i + 1] : p.length;
            words.push({ surah: ayah.s, ayah: ayah.a, word: i + 1, start: base + start, end: base + end });
            const connected = p.slice(start, end);
            const isoWord = iso[i];
            const onset = plainOnset(connected, isoWord);
            const forms = [];
            if (connected)
                forms.push(connected);
            if (isoWord && forms.indexOf(isoWord) < 0)
                forms.push(isoWord);
            if (onset && forms.indexOf(onset) < 0)
                forms.push(onset);
            wordForms.push(forms);
            isolatedWordForms.push(isoWord);
            wordText.push(w[i]);
        }
        pParts.push(p);
        offset += p.length;
    }
    return finish(asset.version, asset.inventory.id, asset.inventory.tokens, pParts.join(""), words, { wordForms, isolatedWordForms, wordText });
}
const isV6 = (a) => "capabilities" in a && a.inventory.id.startsWith("tilawa-hafs-v6");
function loadV6(asset) {
    const words = [];
    const wordForms = [];
    const isolatedWordForms = [];
    const waqfForms = [];
    const waslForms = [];
    const waqfMadd = [];
    const wordText = [];
    const pParts = [];
    const hGem = [];
    const hNasal = [];
    const hMadd = [];
    const hQalq = [];
    const hTaf = [];
    let offset = 0;
    if (asset.dict && asset.packedAyahs) {
        if (!Array.isArray(asset.dict) || asset.dict.length === 0 || !Array.isArray(asset.packedAyahs) || asset.packedAyahs.length === 0) {
            throw new Error("Invalid ref-v6 asset: packed dict/packedAyahs must be non-empty arrays");
        }
        const dict = asset.dict;
        const packed = asset.packedAyahs;
        const zerosCache = [""];
        const zerosOf = (n) => {
            while (zerosCache.length <= n)
                zerosCache.push("0".repeat(zerosCache.length));
            return zerosCache[n];
        };
        for (let ai = 0; ai < packed.length; ai++) {
            const row = packed[ai];
            const surah = row[0];
            const ayahNum = row[1];
            const wIndices = row[2];
            const we = row[3] ?? "";
            const wLen = wIndices.length;
            for (let i = 0; i < wLen; i++) {
                const rec = dict[wIndices[i]];
                const wText = rec[0];
                const connected = rec[1];
                const n = connected.length;
                const z = zerosOf(n);
                const start = offset;
                offset += n;
                pParts.push(connected);
                hGem.push(rec[2] || z);
                hNasal.push(rec[3] || z);
                hMadd.push(rec[4] || z);
                hQalq.push(rec[5] || z);
                hTaf.push(rec[6] || z);
                words.push({ surah, ayah: ayahNum, word: i + 1, start, end: offset });
                const last = i === wLen - 1;
                const wasl = last && we && we !== connected ? we : undefined;
                const wqEnc = rec[7];
                const isoEnc = rec[8];
                const wq = !wqEnc ? [connected] : wqEnc;
                const is = !isoEnc ? wq : isoEnc === 1 ? [connected] : isoEnc;
                wordForms.push(dedupForms(connected, wq, is, wasl));
                isolatedWordForms.push(is[0] ?? connected);
                waqfForms.push(wq);
                waslForms.push(wasl);
                waqfMadd.push(rec[9] ?? 0);
                wordText.push(wText);
            }
        }
    }
    else if (Array.isArray(asset.ayahs) && asset.ayahs.length > 0) {
        const ayahs = asset.ayahs;
        for (let ai = 0; ai < ayahs.length; ai++) {
            const ayah = ayahs[ai];
            const w = ayah.w;
            const o = ayah.o;
            const p = ayah.p;
            const aHolds = ayah.holds;
            const wLen = w.length;
            for (let i = 0; i < wLen; i++) {
                const oStart = o[i];
                const oEnd = i + 1 < o.length ? o[i + 1] : p.length;
                const connected = p.slice(oStart, oEnd);
                const start = offset;
                offset += connected.length;
                pParts.push(connected);
                hGem.push(aHolds.gem.slice(oStart, oEnd));
                hNasal.push(aHolds.nasal.slice(oStart, oEnd));
                hMadd.push(aHolds.madd.slice(oStart, oEnd));
                hQalq.push(aHolds.qalqalah_ctx.slice(oStart, oEnd));
                hTaf.push(aHolds.tafkheem_ctx.slice(oStart, oEnd));
                words.push({ surah: ayah.s, ayah: ayah.a, word: i + 1, start, end: offset });
                const last = i === wLen - 1;
                const wasl = last && ayah.we && ayah.we !== connected ? ayah.we : undefined;
                const wq = ayah.waqf[i];
                const is = ayah.iso[i];
                wordForms.push(dedupForms(connected, wq, is, wasl));
                isolatedWordForms.push(is?.[0] ?? connected);
                waqfForms.push(wq ?? EMPTY_STRINGS);
                waslForms.push(wasl);
                waqfMadd.push(ayah.wm?.[i] ?? 0);
                wordText.push(w[i]);
            }
        }
    }
    else {
        throw new Error("Invalid ref-v6 asset: missing both packed (dict/packedAyahs) and unpacked (ayahs) tables");
    }
    if (words.length === 0) {
        throw new Error("Invalid ref-v6 asset: reference contains zero words");
    }
    const holds = {
        gem: hGem.join(""),
        nasal: hNasal.join(""),
        madd: hMadd.join(""),
        qalqalah_ctx: hQalq.join(""),
        tafkheem_ctx: hTaf.join(""),
    };
    return finish(asset.version, asset.inventory.id, asset.inventory.compact_tokens, pParts.join(""), words, {
        wordForms,
        isolatedWordForms,
        wordText,
        waqfForms,
        waslForms,
        waqfMadd,
        holds,
        capabilities: { ...asset.capabilities },
        baseFold: asset.inventory.base_fold ? { ...asset.inventory.base_fold } : undefined,
    });
}
const loaderBuilt = new WeakSet();
function buildGramsMap(phonemes, gramSize) {
    const grams = new Map();
    for (let i = 0; i + gramSize <= phonemes.length; i++) {
        const g = phonemes.slice(i, i + gramSize);
        const list = grams.get(g);
        if (list)
            list.push(i);
        else
            grams.set(g, [i]);
    }
    return grams;
}
function finish(version, inventoryId, tokens, phonemes, words, extra) {
    const starts = new Int32Array(words.length);
    for (let i = 0; i < words.length; i++)
        starts[i] = words[i].start;
    const wordAt = (offset) => {
        let lo = 0;
        let hi = starts.length - 1;
        while (lo < hi) {
            const mid = (lo + hi + 1) >> 1;
            if (starts[mid] <= offset)
                lo = mid;
            else
                hi = mid - 1;
        }
        return lo;
    };
    let gramsCache;
    const index = {
        version,
        inventoryId,
        tokens: new Set(tokens),
        phonemes,
        words,
        ...extra,
        gramSize: GRAM_SIZE,
        get grams() {
            return (gramsCache ??= buildGramsMap(phonemes, GRAM_SIZE));
        },
        wordAt,
    };
    loaderBuilt.add(index);
    return index;
}
const compactGramCache = new WeakMap();
function buildCompactGrams(phonemes) {
    const n = phonemes.length;
    if (n < 4)
        return null;
    const charToId = new Uint8Array(2048);
    const ids = new Uint8Array(n);
    let nextId = 1;
    for (let i = 0; i < n; i++) {
        const c = phonemes.charCodeAt(i);
        if (c >= 2048)
            return null;
        let id = charToId[c];
        if (id === 0) {
            if (nextId >= 64)
                return null;
            id = nextId++;
            charToId[c] = id;
        }
        ids[i] = id;
    }
    let cap = 64;
    const target = Math.min(1 << 17, n * 2);
    while (cap < target)
        cap <<= 1;
    let mask = cap - 1;
    let keys = new Int32Array(cap);
    let counts = new Int32Array(cap);
    let used = 0;
    let limit = (cap * 2) / 3;
    let grew = false;
    const slotOf = new Int32Array(n);
    const grow = () => {
        grew = true;
        const oldKeys = keys;
        const oldCounts = counts;
        cap <<= 1;
        mask = cap - 1;
        limit = (cap * 2) / 3;
        keys = new Int32Array(cap);
        counts = new Int32Array(cap);
        for (let s = 0; s < oldKeys.length; s++) {
            const k = oldKeys[s];
            if (k === 0)
                continue;
            let slot = Math.imul(k, 0x9e3779b1) & mask;
            while (keys[slot] !== 0)
                slot = (slot + 1) & mask;
            keys[slot] = k;
            counts[slot] = oldCounts[s];
        }
    };
    let k = (ids[0] << 12) | (ids[1] << 6) | ids[2];
    for (let i = 3; i < n; i++) {
        k = ((k << 6) & 0xffffff) | ids[i];
        let slot = Math.imul(k, 0x9e3779b1) & mask;
        for (;;) {
            const cur = keys[slot];
            if (cur === k) {
                counts[slot]++;
                slotOf[i] = slot;
                break;
            }
            if (cur === 0) {
                keys[slot] = k;
                counts[slot] = 1;
                slotOf[i] = slot;
                if (++used >= limit)
                    grow();
                break;
            }
            slot = (slot + 1) & mask;
        }
    }
    const heads = new Int32Array(cap);
    const writePos = new Int32Array(cap);
    let total = 0;
    for (let s = 0; s < cap; s++) {
        if (keys[s] !== 0) {
            heads[s] = total;
            writePos[s] = total;
            total += counts[s];
        }
    }
    const offsets = new Int32Array(total);
    if (!grew) {
        for (let i = 3; i < n; i++)
            offsets[writePos[slotOf[i]]++] = i - 3;
    }
    else {
        k = (ids[0] << 12) | (ids[1] << 6) | ids[2];
        for (let i = 3; i < n; i++) {
            k = ((k << 6) & 0xffffff) | ids[i];
            let slot = Math.imul(k, 0x9e3779b1) & mask;
            while (keys[slot] !== k)
                slot = (slot + 1) & mask;
            offsets[writePos[slot]++] = i - 3;
        }
    }
    return { charToId, mask, keys, heads, counts, offsets };
}
/** Fast 4-gram lookup for `loadReferenceIndex` results, falling back to `index.grams.get` for custom indexes. */
function gramLookup(index) {
    if (!loaderBuilt.has(index) || index.gramSize !== 4)
        return (g) => index.grams.get(g);
    let table = compactGramCache.get(index);
    if (table === undefined) {
        table = buildCompactGrams(index.phonemes);
        compactGramCache.set(index, table);
    }
    if (!table)
        return (g) => index.grams.get(g);
    const { charToId, mask, keys, heads, counts, offsets } = table;
    return (gram) => {
        const c0 = gram.charCodeAt(0), c1 = gram.charCodeAt(1), c2 = gram.charCodeAt(2), c3 = gram.charCodeAt(3);
        if ((c0 | c1 | c2 | c3) >= 2048)
            return undefined;
        const i0 = charToId[c0], i1 = charToId[c1], i2 = charToId[c2], i3 = charToId[c3];
        if (i0 === 0 || i1 === 0 || i2 === 0 || i3 === 0)
            return undefined;
        const k = (i0 << 18) | (i1 << 12) | (i2 << 6) | i3;
        let slot = Math.imul(k, 0x9e3779b1) & mask;
        for (;;) {
            const cur = keys[slot];
            if (cur === k) {
                const h = heads[slot];
                return offsets.subarray(h, h + counts[slot]);
            }
            if (cur === 0)
                return undefined;
            slot = (slot + 1) & mask;
        }
    };
}
const wordStartCache = new WeakMap();
/** Cached O(1) word-start predicate shared across tracker and checker instances. */
function wordStartFn(index) {
    let fn = wordStartCache.get(index);
    if (fn)
        return fn;
    const len = index.phonemes.length;
    let inBounds = true;
    for (let i = 0; i < index.words.length; i++) {
        const s = index.words[i].start;
        if (s < 0 || s > len) {
            inBounds = false;
            break;
        }
    }
    if (inBounds) {
        const mask = new Uint8Array(len + 1);
        for (let i = 0; i < index.words.length; i++)
            mask[index.words[i].start] = 1;
        fn = (offset) => offset >= 0 && offset <= len && mask[offset] === 1;
    }
    else {
        const set = new Set(index.words.map((w) => w.start));
        fn = (offset) => set.has(offset);
    }
    wordStartCache.set(index, fn);
    return fn;
}
const ayahLayoutCache = new WeakMap();
/** Cached word-to-ayah mapping shared across checker and table builders. */
function ayahLayout(index) {
    let layout = ayahLayoutCache.get(index);
    if (layout)
        return layout;
    const words = index.words;
    const n = words.length;
    const ayahOf = new Int32Array(n);
    const first = [];
    const last = [];
    let prevSurah = -1;
    let prevAyah = -1;
    let idx = -1;
    for (let i = 0; i < n; i++) {
        const w = words[i];
        if (w.surah !== prevSurah || w.ayah !== prevAyah) {
            prevSurah = w.surah;
            prevAyah = w.ayah;
            idx++;
            first.push(i);
            last.push(i);
        }
        else {
            last[idx] = i;
        }
        ayahOf[i] = idx;
    }
    layout = { ayahOf, ayahFirst: Int32Array.from(first), ayahLast: Int32Array.from(last) };
    ayahLayoutCache.set(index, layout);
    return layout;
}
const fatihaCache = new WeakMap();
/** Cached Surah 1 opening metadata shared across tracker and checker instances. */
function fatihaMeta(index) {
    let meta = fatihaCache.get(index);
    if (meta)
        return meta;
    const words = index.words;
    let f1First = -1;
    let f1Last = -1;
    let ayah2Start = -1;
    let rabbiWord = -1;
    for (let i = 0; i < words.length; i++) {
        const w = words[i];
        if (w.surah === 1) {
            if (w.ayah === 1) {
                if (f1First < 0)
                    f1First = i;
                f1Last = i;
            }
            else if (w.ayah === 2) {
                if (ayah2Start < 0)
                    ayah2Start = w.start;
                if (w.word === 3 && rabbiWord < 0)
                    rabbiWord = i;
            }
        }
        else if (f1First >= 0 && ayah2Start >= 0 && rabbiWord >= 0) {
            break;
        }
    }
    meta = {
        basmala: f1First >= 0 ? index.phonemes.slice(words[f1First].start, words[f1Last].end) : "",
        ayah1Start: f1First >= 0 ? words[f1First].start : -1,
        ayah2Start,
        rabbiWord,
    };
    fatihaCache.set(index, meta);
    return meta;
}
Object.defineProperties(__e, { "normalizePhonemesForReference": { enumerable: true, configurable: true, get: () => normalizePhonemesForReference }, "pageRange": { enumerable: true, configurable: true, get: () => pageRange }, "loadReferenceIndex": { enumerable: true, configurable: true, get: () => loadReferenceIndex }, "gramLookup": { enumerable: true, configurable: true, get: () => gramLookup }, "wordStartFn": { enumerable: true, configurable: true, get: () => wordStartFn }, "ayahLayout": { enumerable: true, configurable: true, get: () => ayahLayout }, "fatihaMeta": { enumerable: true, configurable: true, get: () => fatihaMeta } });
return __e;
})();
// engine/slot-spans.js
const m19 = (() => {
const __e = {};

const deletionCost = m8.deletionCost;
const insertionCost = m8.insertionCost;
const subCost = m8.subCost;
const UNIT = m8.UNIT;
const wordSkeletons = m7.wordSkeletons;
const ayahLayout = m18.ayahLayout;
const cache = new WeakMap();
/** Ayahs of equal length whose skeletons differ in at most one word. The differing offsets, or null. */
function compat(ayahs, ids, i, j) {
    const a = ayahs[i];
    const b = ayahs[j];
    if (!a || !b || a.n !== b.n || a.n === 0)
        return null;
    const al = a.lo;
    const bl = b.lo;
    let diff = -1;
    for (let k = 0; k < a.n; k++) {
        if (ids[al + k] !== ids[bl + k]) {
            if (diff >= 0)
                return null;
            diff = k;
        }
    }
    return diff >= 0 ? [diff] : [];
}
function consecutive(ayahs, prev, next) {
    const a = ayahs[prev];
    const b = ayahs[next];
    return !!a && !!b && a.surah === b.surah && b.ayah === a.ayah + 1;
}
function spanId(span) {
    return `${span.starts.join(",")}:${span.length}`;
}
/** The longest span that contains `word`, if several copies of a refrain cover it. */
function longestSpanAt(spans, word) {
    let best = null;
    for (const span of spans) {
        if (!span.starts.some((st) => word >= st && word < st + span.length))
            continue;
        if (!best || span.length > best.length)
            best = span;
    }
    return best;
}
function slotSpans(index) {
    const hit = cache.get(index);
    if (hit)
        return hit;
    const ws = wordSkeletons(index);
    if (!ws) {
        cache.set(index, []);
        return [];
    }
    const { ids } = ws;
    const { ayahFirst, ayahLast } = ayahLayout(index);
    const words = index.words;
    const ayahs = new Array(ayahFirst.length);
    const lenCounts = new Map();
    for (let i = 0; i < ayahFirst.length; i++) {
        const lo = ayahFirst[i];
        const n = ayahLast[i] - lo + 1;
        const w = words[lo];
        ayahs[i] = { surah: w.surah, ayah: w.ayah, lo, n };
        lenCounts.set(n, (lenCounts.get(n) ?? 0) + 1);
    }
    // Two length-n ayahs differing in <= 1 word must match on either their first half [0, mid) or second half [mid, n).
    const groups = new Map();
    const addGroup = (key, idx) => {
        const list = groups.get(key);
        if (list)
            list.push(idx);
        else
            groups.set(key, [idx]);
    };
    for (let i = 0; i < ayahs.length; i++) {
        const a = ayahs[i];
        if ((lenCounts.get(a.n) ?? 0) < 2)
            continue;
        if (a.n === 1) {
            addGroup("1", i);
            continue;
        }
        const mid = a.n >> 1;
        let left = `${a.n}L`;
        for (let k = 0; k < mid; k++)
            left += `,${ids[a.lo + k]}`;
        addGroup(left, i);
        let right = `${a.n}R`;
        for (let k = mid; k < a.n; k++)
            right += `,${ids[a.lo + k]}`;
        addGroup(right, i);
    }
    // The list keeps the order in which grouping by every word but the differing one met each span: groups in order
    // of (first member, differing offset), then pairs in index order. Every member of that group shares this
    // half-group, so its first member is the first one here compatible with the pair at most at that offset.
    const runs = new Map();
    const N = ayahs.length;
    let maxN = 1;
    for (let i = 0; i < N; i++)
        if (ayahs[i].n > maxN)
            maxN = ayahs[i].n;
    const firstMember = new Map();
    for (const idxs of groups.values()) {
        if (idxs.length < 2)
            continue;
        for (let a = 0; a < idxs.length; a++) {
            for (let b = a + 1; b < idxs.length; b++) {
                const diff = compat(ayahs, ids, idxs[a], idxs[b]);
                if (!diff || diff.length !== 1)
                    continue;
                let i = idxs[a];
                let j = idxs[b];
                while (i > 0 && j > 0 && consecutive(ayahs, i - 1, i) && consecutive(ayahs, j - 1, j) && compat(ayahs, ids, i - 1, j - 1)) {
                    i--;
                    j--;
                }
                const slots = [];
                let wordsN = 0;
                let ii = i;
                let jj = j;
                let ayahsN = 0;
                while (ii < ayahs.length && jj < ayahs.length) {
                    if (ayahsN && (!consecutive(ayahs, ii - 1, ii) || !consecutive(ayahs, jj - 1, jj)))
                        break;
                    const d = compat(ayahs, ids, ii, jj);
                    if (!d)
                        break;
                    for (let k = 0; k < d.length; k++)
                        slots.push(wordsN + d[k]);
                    wordsN += ayahs[ii].n;
                    ayahsN++;
                    ii++;
                    jj++;
                }
                if (wordsN < 4 || !slots.length)
                    continue;
                const starts = ayahs[i].lo < ayahs[j].lo ? [ayahs[i].lo, ayahs[j].lo] : [ayahs[j].lo, ayahs[i].lo];
                const span = { starts, length: wordsN, slots };
                const p = idxs[a];
                const d0 = diff[0];
                let first = firstMember.get(p * maxN + d0);
                if (first === undefined) {
                    first = p;
                    for (let c = 0; c < a; c++) {
                        const dc = compat(ayahs, ids, idxs[c], p);
                        if (dc && (dc.length === 0 || dc[0] === d0)) {
                            first = idxs[c];
                            break;
                        }
                    }
                    firstMember.set(p * maxN + d0, first);
                }
                const rank = ((first * maxN + d0) * N + p) * N + idxs[b];
                const id = spanId(span);
                const had = runs.get(id);
                runs.set(id, { span, rank: had && had.rank < rank ? had.rank : rank });
            }
        }
    }
    const out = [...runs.values()].sort((x, y) => x.rank - y.rank).map((r) => r.span);
    cache.set(index, out);
    return out;
}
/**
 * Min plain-edit cost of aligning the whole of `word` to any substring of `heard`, using the tracker's word costs.
 * `phones` is how much of `heard` that alignment consumed. `end` is the exclusive index in `heard` where it finished.
 */
function wordSubstringCost(word, heard, tail = false) {
    if (!word || !heard)
        return null;
    const n = word.length;
    const m = heard.length;
    let best = Infinity;
    let phones = 0;
    let end = 0;
    for (let s = 0; s < m; s++) {
        const len = m - s;
        let prev = new Float64Array(len + 1).fill(Infinity);
        prev[0] = 0;
        for (let i = 1; i <= n; i++) {
            const cur = new Float64Array(len + 1).fill(Infinity);
            cur[0] = prev[0] + deletionCost(word, i - 1);
            for (let j = 1; j <= len; j++) {
                const h = heard[s + j - 1];
                const sub = prev[j - 1] + subCost(word[i - 1], h);
                const del = prev[j] + deletionCost(word, i - 1);
                const ins = cur[j - 1] + insertionCost(word, i, h, n);
                cur[j] = Math.min(sub, del, ins);
            }
            prev = cur;
        }
        for (let j = 1; j <= len; j++) {
            if ((!tail || s + j >= m - 2) && prev[j] < best) {
                best = prev[j];
                phones = j;
                end = s + j;
            }
        }
    }
    if (!Number.isFinite(best))
        return null;
    return { edits: best / UNIT, phones, end };
}
/**
 * Which member's next word the heard phones are. The current member wins when it fits and nobody beats it by
 * `margin`. Another member wins only when the current word does not fit and that one member does, ahead by the
 * margin. Otherwise wait: the word is not finished, or the copies still tie.
 */
function continuationDecision(heard, candidates, current, margin, maxCost) {
    if (heard.length < 4 || candidates.length < 2)
        return null;
    const scored = [];
    for (const c of candidates) {
        if (!c.phonemes)
            return null;
        const fit = wordSubstringCost(c.phonemes, heard, true);
        if (!fit)
            return null;
        scored.push({ id: c.id, edits: fit.edits, phones: fit.phones, per: fit.edits / c.phonemes.length });
    }
    const cur = scored.find((s) => s.id === current);
    if (!cur)
        return null;
    const beats = (a, b) => a.edits + margin(Math.max(1, a.phones)) <= b.edits;
    if (cur.per <= maxCost && scored.every((s) => s.id === current || !beats(s, cur))) {
        return { id: current, edits: cur.edits, phones: cur.phones };
    }
    const winners = scored.filter((s) => s.id !== current && s.per <= maxCost && beats(s, cur) && scored.every((o) => o.id === s.id || beats(s, o)));
    if (cur.per > maxCost && winners.length === 1)
        return { id: winners[0].id, edits: winners[0].edits, phones: winners[0].phones };
    return null;
}
Object.defineProperties(__e, { "spanId": { enumerable: true, configurable: true, get: () => spanId }, "longestSpanAt": { enumerable: true, configurable: true, get: () => longestSpanAt }, "slotSpans": { enumerable: true, configurable: true, get: () => slotSpans }, "wordSubstringCost": { enumerable: true, configurable: true, get: () => wordSubstringCost }, "continuationDecision": { enumerable: true, configurable: true, get: () => continuationDecision } });
return __e;
})();
// engine/hypotheses.js
const m20 = (() => {
const __e = {};


class Hypotheses {
    list = [];
    k;
    resolveAfter;
    minLeadShare;
    dropAfter;
    constructor(o = {}) {
        this.k = o.k ?? 3;
        this.resolveAfter = o.resolveAfter ?? 2;
        this.minLeadShare = o.minLeadShare ?? 0.5;
        this.dropAfter = o.dropAfter ?? 2;
    }
    get retained() {
        return this.list;
    }
    reset() {
        this.list = [];
    }
    /**
     * One assessment: `pool` ranked best (lowest score) first, distinct locations. Returns whether the leader resolved
     * the ambiguity given the commit margin `required`.
     */
    update(pool, required) {
        const top = pool.slice(0, this.k);
        const seen = new Set();
        for (const c of top) {
            const h = this.list.find((x) => !seen.has(x) && x.firstWord <= c.lastWord && c.firstWord <= x.lastWord);
            if (h) {
                h.extended = c.lastWord > h.lastWord;
                h.firstWord = c.firstWord;
                h.lastWord = c.lastWord;
                h.score = c.score;
                h.missed = 0;
                seen.add(h);
            }
            else {
                const n = { ...c, led: 0, leads: [], missed: 0, extended: true };
                this.list.push(n);
                seen.add(n);
            }
        }
        for (const h of this.list)
            if (!seen.has(h))
                (h.missed++, (h.extended = false));
        // Listed hypotheses rank first: an unlisted one's score is stale, it no longer fits.
        this.list = this.list.filter((h) => h.missed < this.dropAfter).sort((a, b) => Number(a.missed > 0) - Number(b.missed > 0) || a.score - b.score).slice(0, this.k);
        const [leader, runner] = this.list;
        if (!leader || leader.missed)
            return { resolved: false };
        const lead = runner && !runner.missed ? runner.score - leader.score : Infinity;
        for (const h of this.list)
            if (h !== leader)
                (h.led = 0, (h.leads = []));
        if (lead > 0) {
            leader.led++;
            leader.leads.push(lead);
        }
        else
            (leader.led = 0, (leader.leads = []));
        const steady = leader.leads.every((v, i) => i === 0 || v >= leader.leads[i - 1]);
        const resolved = !!runner && leader.led >= this.resolveAfter && steady && lead >= this.minLeadShare * required && leader.extended && !runner.extended;
        return { resolved };
    }
}
Object.defineProperties(__e, { "Hypotheses": { enumerable: true, configurable: true, get: () => Hypotheses } });
return __e;
})();
// engine/tracker.js
const m15 = (() => {
const __e = {};

const PosteriorFrames = m4.PosteriorFrames;
const CONSONANTS = m8.CONSONANTS;
const MID_WORD_START = m8.MID_WORD_START;
const UNIT = m8.UNIT;
const alignSubstring = m8.alignSubstring;
const collapseHeld = m8.collapseHeld;
const fitBounds = m8.fitBounds;
const growingFit = m8.growingFit;
const insertionCost = m8.insertionCost;
const isHeld = m8.isHeld;
const EVENT_SCHEMA_VERSION = m12.EVENT_SCHEMA_VERSION;
const EvidenceError = m5.EvidenceError;
const minGapFrames = m16.minGapFrames;
const createLocalSearch = m17.createLocalSearch;
const fatihaMeta = m18.fatihaMeta;
const gramLookup = m18.gramLookup;
const normalizePhonemesForReference = m18.normalizePhonemesForReference;
const wordStartFn = m18.wordStartFn;
const letterSkeleton = m7.letterSkeleton;
const continuationDecision = m19.continuationDecision;
const longestSpanAt = m19.longestSpanAt;
const spanId = m19.spanId;
const slotSpans = m19.slotSpans;
const Hypotheses = m20.Hypotheses;
const MAX_BASMALA_PER = 0.25;
/** The largest prior bonus, in `UNIT`s; below `minSeparation` so a prior alone never separates. */
const MAX_PRIOR_BONUS = UNIT / 2;
/** Nats of CTC likelihood, relative to the decoded sequence, that cost as much as one plain edit. */
const NATS_PER_EDIT = 3;
/** Posteriors are rejected when fewer decoded phonemes than this appear in the top-k over their frames. */
const MIN_LISTED = 0.5;
/**
 * While acquiring, at most this many earlier phonemes are kept when a new chunk arrives. The chunk itself is always
 * searched whole, so a single-push clip is unaffected; streamed acquisitions longer than this depend on chunking.
 */
const MAX_HISTORY = 96;
/** Local recent cost, in plain edits per phoneme, above which global search runs alongside local tracking. */
const WEAK_COST = 0.3;
/** Phonemes before the weakness was noticed that the global search also sees: recent cost lags the deviation. */
const LOOKBACK = 6;
/** Global search while weak or after `lost` looks at only the latest this many phonemes. */
const WINDOW = 48;
/** While weak: hold the anchor once the window (lookback included) holds this many phonemes, nothing fits globally and local cost exceeds `maxCost`. `lost` follows only when that search locks off the anchor. */
const LOST_AFTER = 24;
/** A global lock within this many ayahs of the local bookmark is the local search's to follow, not a jump. */
const NEAR_AYAHS = 2;
/**
 * refinements.declaredLeadIn, refinements.declaredMove: the ayahs before the declared ayah a reciter may lead in from,
 * reading into the passage: as many as `NEAR_AYAHS`, the ayahs past the passage a rival near it may open.
 */
const LEAD_AYAHS = NEAR_AYAHS;
/** Phonemes by which recent cost lags a deviation: half the local search's recent-cost window. */
const WEAK_LAG = 8;
/** A new local run shows once its last this many phonemes cost at most `CONFIRM_COST` plain edits each on average. */
const CONFIRM = 3;
const CONFIRM_COST = 0.34;
/**
 * refinements.declaredStart: the declared opening locks once this many phonemes were heard (leading phrases set aside),
 * or its whole first word when that is shorter, and never on fewer than `CONFIRM`, the evidence a new local run shows
 * on. Nine ayahs in ten open on a first word of five phonemes or more (median 8), so the first word shows while it is
 * still being said; the fifth phoneme is heard past the first syllable, so the lock does not rest on the last sound
 * heard (where a sound cut off or held blurs it).
 */
const DECLARED_MIN = 5;
/** refinements.declaredStart: the reference a fit of an opening reads, from the opening on (as `fitAt`). */
const FIT_REACH = 2 * WINDOW;
/**
 * refinements.declaredStart: a rival opening is in play while its fit of the speech is less than this much worse than
 * the declared opening's: half an edit, so an opening a held length away is in play, and one an edit away is told
 * apart.
 */
const DISTINCT = UNIT / 2;
/** refinements.declaredMove: `rivalAhead`'s answer while near rivals fit the speech alike: the contest stays open. */
const HELD = -2;
/**
 * refinements.declaredStart: every ayah's opening (the first phoneme of its first spoken word), sorted by the reference
 * text a fit of it reads, as `fitBounds` walks them: the rivals of a declared opening. Built once per reference.
 */
const openingsByText = new WeakMap();
function ayahOpenings(index) {
    let sorted = openingsByText.get(index);
    if (sorted)
        return sorted;
    const openings = [];
    let last = null;
    for (const w of index.words) {
        if (w.end <= w.start || (last && last.surah === w.surah && last.ayah === w.ayah))
            continue;
        last = w;
        openings.push({ offset: w.start, text: index.phonemes.slice(w.start, w.start + FIT_REACH) });
    }
    openings.sort((a, b) => (a.text < b.text ? -1 : a.text > b.text ? 1 : a.offset - b.offset));
    openingsByText.set(index, (sorted = Int32Array.from(openings, (o) => o.offset)));
    return sorted;
}
/**
 * Phonemes of a word heard as written that count it as heard (all of a shorter word's), as the checker counts a visit
 * as reciting a word (`counts` in checker.ts: two of its phonemes consumed, all of a shorter word's).
 */
const ADVANCE_MATCHES = 2;
/**
 * refinements.consonantConfirm: consonants of a later word of the run heard as written before it shows (all of a word
 * with fewer). Two, as `ADVANCE_MATCHES` counts two sounds for a visit to count as reciting a word, but consonants:
 * every consonant carries a vowel, so the first consonant and its vowel are two sounds that many words share.
 */
const CONFIRM_CONSONANTS = ADVANCE_MATCHES;
/**
 * refinements.rivalHold: phonemes of the word heard as written after which the run's order wins over a rival that
 * still fits as well (all of a shorter word's). Four: two syllables, each a consonant and its vowel, the evidence
 * `consonantConfirm` asks of a word (`CONFIRM_CONSONANTS`) counted in sounds heard as written. A rival that still fits
 * as well after them is the same text (a refrain, a phrase said twice), which no wait tells apart, so the order the
 * reciter is reading in decides.
 */
const RIVAL_MATCHES = 2 * CONFIRM_CONSONANTS;
/**
 * refinements.consonantConfirm: below this decoder confidence, the first phoneme heard after a pause may be a breath or
 * a stray sound rather than speech, making the entry into a word weak evidence.
 */
const BREATH_CONFIDENCE = 0.6;
/**
 * After a skipped takbir, al-Fatiha's opening gets this bonus: in prayer each rak'ah restarts with it, and its al-hamd
 * opening is shared with five other passages, so the half-edit `prior` bonus couldn't separate it.
 */
const FATIHA_BONUS = 2 * UNIT;
/** A phrase is heard when it aligns to the latest phonemes at most this weighted cost per phrase phoneme. */
const PHRASE_MAX_COST = 0.3;
/** While locked, a heard phrase is skipped only if local search fit it this badly, per phoneme: else it's Quran text. */
const PHRASE_LOCAL_COST = 0.25;
/** Phonemes kept for phrase detection; longer than any phrase as recited. */
const HEARD = 64;
/**
 * A phrase in progress holds off locking once this many of its phonemes, and this share of it, are heard. Shorter
 * prefixes ("Allahu" of the takbir) are everyday Quran text.
 */
const PHRASE_PREFIX = 12;
/** A restart in progress holds off locking once this many phonemes restate the window's start. */
const RESTART_PREFIX = 6;
/** Repeated blocks this long, at most this weighted cost per phoneme apart, collapse to one copy in a stream. */
const MIN_REPEAT = 8;
const MAX_REPEAT = 40;
const REPEAT_MAX_COST = 0.15;
const ayahCompare = (a, b) => a.surah - b.surah || a.ayah - b.ayah;
/** Mushaf order of two words. */
const refOrder = (a, b) => ayahCompare(a, b) || a.word - b.word;
/** Local recent cost above this, in plain edits per phoneme, is the misfit that starts a hold. */
const MISFIT_MAX_COST = 0.35;
/** Commit separation, in plain edits: `max(COMMIT_MIN_SEPARATION, COMMIT_SEPARATION_SCALE / n)`. */
const COMMIT_MIN_SEPARATION = 1;
const COMMIT_SEPARATION_SCALE = 30;
/** The lock's commit margin for `n` observed phonemes, in plain edits. */
function commitMargin(n, minSeparation = COMMIT_MIN_SEPARATION, separationScale = COMMIT_SEPARATION_SCALE) {
    return Math.max(minSeparation, separationScale / Math.max(1, n));
}
/**
 * Cost of aligning every heard phoneme to a substring of `reference`, starting at its first phoneme, in `UNIT`s.
 * The same weighted word costs as local tracking (`subCost`, `insertionCost`, `deletionCost`).
 */
function anchorFitCost(reference, heard) {
    if (!reference || !heard)
        return null;
    const fit = alignSubstring(reference, 0, reference.length, heard, (offset) => offset === 0, { strictStart: true });
    return fit ? fit.cost : null;
}
/**
 * Whether applying an issue's edit to the anchor text explains a misfit. `written` is the anchor from the issue
 * through the drop; `edited` is that text with the issue's own edit applied; `heard` is the phonemes between them.
 * The edited fit must beat the unedited fit by the commit margin and fall below the misfit cost. No new threshold.
 */
function issueDropFit(written, edited, heard, maxCost = MISFIT_MAX_COST, minSeparation = COMMIT_MIN_SEPARATION, separationScale = COMMIT_SEPARATION_SCALE) {
    const uneditedCost = anchorFitCost(written, heard);
    const editedCost = anchorFitCost(edited, heard);
    if (uneditedCost === null || editedCost === null)
        return null;
    const n = heard.length;
    const gain = (uneditedCost - editedCost) / UNIT;
    const margin = commitMargin(n, minSeparation, separationScale);
    const unedited = uneditedCost / UNIT / n;
    const editedPer = editedCost / UNIT / n;
    return { n, unedited, edited: editedPer, gain, margin, explains: gain >= margin && editedPer < maxCost };
}
/**
 * An added word's heard phones deleted, the phones after them kept. `heard` is the issue through the drop;
 * `kept` is `heard` without the inserted span. The margin is the commit margin of the full span, so a short
 * tail is not asked to clear the margin a longer one would. Same word costs as {@link issueDropFit}.
 */
function insertionDropFit(reference, heard, kept, maxCost = MISFIT_MAX_COST, minSeparation = COMMIT_MIN_SEPARATION, separationScale = COMMIT_SEPARATION_SCALE) {
    if (!reference || !heard || !kept)
        return null;
    const uneditedCost = anchorFitCost(reference, heard);
    const editedCost = anchorFitCost(reference, kept);
    if (uneditedCost === null || editedCost === null)
        return null;
    const n = heard.length;
    const gain = (uneditedCost - editedCost) / UNIT;
    const margin = commitMargin(n, minSeparation, separationScale);
    const unedited = uneditedCost / UNIT / n;
    const editedPer = editedCost / UNIT / n;
    return { n, unedited, edited: editedPer, gain, margin, explains: gain >= margin && editedPer < maxCost };
}
/**
 * Heard words that fit a relocation's destination better than the anchor continuation with exactly one
 * inserted heard word, by the commit margin. A word the insertion hypothesis also fits, such as the anchor's
 * own next word, counts zero. `total` is the winning hypothesis's cost, in `UNIT`s, so callers can prefer the
 * anchor start the hypothesis actually explains.
 */
function relocationSupport(anchorWords, heard, minSeparation = COMMIT_MIN_SEPARATION, separationScale = COMMIT_SEPARATION_SCALE) {
    const words = heard.filter((h) => h.heard.length > 0 && h.destination.length > 0);
    if (!words.length || !anchorWords.length)
        return null;
    let best = null;
    for (let ins = 0; ins < words.length; ins++) {
        let ai = 0;
        let total = 0;
        let count = 0;
        let placed = true;
        for (let i = 0; i < words.length; i++) {
            const h = words[i];
            const dest = anchorFitCost(h.destination, h.heard);
            let hyp = null;
            if (i === ins) {
                let c = 0;
                for (const ch of h.heard)
                    c += insertionCost("", 0, ch);
                hyp = c;
            }
            else if (ai < anchorWords.length) {
                hyp = anchorFitCost(anchorWords[ai], h.heard);
                ai++;
            }
            if (dest === null || hyp === null) {
                placed = false;
                break;
            }
            // The commit margin widens on a short span. A word the destination reads exactly is already that sure, so it
            // counts once it leads by the margin's floor; a partial or imperfect reading has to clear the wide margin, which
            // is what keeps a shared word heard in part from voting.
            const gain = (hyp - dest) / UNIT;
            const margin = commitMargin(h.heard.length, minSeparation, separationScale);
            if (gain >= margin || (dest === 0 && gain >= minSeparation))
                count++;
            total += hyp;
        }
        if (placed && (!best || total < best.total))
            best = { count, total };
    }
    return best;
}
/** What the tracker is fed from one chunk of listener evidence, in the product and in every bench alike: phonemes only. */
function trackerInput(evidence) {
    return { ...evidence, posteriors: undefined };
}
/** The live session and lab replay first search on the same one-second grid. */
const TRACKER_ACQUIRE_MS = 1000;
function createTracker(index, options = {}) {
    const maxGramOccurrences = options.maxGramOccurrences ?? 5000;
    const maxCandidates = options.maxCandidates ?? 64;
    const maxPer = options.maxPer ?? 0.35;
    const maxCost = options.maxCost ?? MISFIT_MAX_COST;
    const minPhonemes = options.minPhonemes ?? 10;
    const minWords = options.minWords ?? 2;
    const minSeparation = options.minSeparation ?? COMMIT_MIN_SEPARATION;
    const separationScale = options.separationScale ?? COMMIT_SEPARATION_SCALE;
    const minLockConfidence = options.minLockConfidence ?? 0.08;
    const prior = options.prior;
    const priorRange = options.priorRange;
    const jumpPhonemes = options.jumpPhonemes ?? 8;
    const memorization = options.mode === "memorization";
    const wordAt = (r) => index.words.findIndex((w) => w.surah === r.surah && w.ayah === r.ayah && w.word === r.word);
    const passage = options.passage && { from: wordAt(options.passage.from), to: wordAt(options.passage.to) };
    const refine = options.refinements ?? {};
    const declaredStart = memorization && refine.declaredStart !== false;
    const declaredLeadIn = declaredStart && refine.declaredLeadIn !== false;
    const declaredMove = declaredStart && refine.declaredMove !== false;
    const noLostBeforeLock = memorization && refine.noLostBeforeLock !== false;
    const consonantConfirm = refine.consonantConfirm !== false;
    const rivalHold = refine.rivalHold !== false;
    const passageWindow = memorization && refine.passageWindow !== false;
    const restartNoEntry = refine.restartNoEntry !== false;
    /** refinements.passageWindow: the declared passage's first and last words, and its phonemes; null without one. */
    const bounds = passageWindow && passage && passage.from >= 0 && passage.to >= passage.from
        ? { from: passage.from, to: passage.to, phonemes: { from: index.words[passage.from].start, to: index.words[passage.to].end } }
        : null;
    /**
     * refinements.passageWindow: the local search at `offset` is inside the declared passage
     * (`LocalSearchOptions.passage`).
     */
    const boundedAt = (offset) => !!bounds && offset >= bounds.phonemes.from && offset <= bounds.phonemes.to;
    const isWordStart = wordStartFn(index);
    const { basmala, ayah1Start: fatihaAyah1, ayah2Start: fatihaAyah2, rabbiWord: fatihaRabbi } = fatihaMeta(index);
    let getGrams = null;
    let observed = "";
    let observedConf = [];
    const observedFrames = [];
    const tokenIds = new Map([...index.tokens].map((t, i) => [t, i + 1]));
    const supportsHyps = Boolean(index.capabilities?.competingHypotheses);
    const hyps = options.hypotheses === false || (!options.hypotheses && !supportsHyps)
        ? null
        : new Hypotheses(typeof options.hypotheses === "object" ? options.hypotheses : {});
    /** Only the first acquisition reranks with posteriors; dropped at lock, so later global searches are decoded-only. */
    let posteriors = null;
    let decodedOnly = false;
    let withPosteriors = false;
    let frameMs = null;
    let lastFrame = 0;
    let last = null;
    /** Set once locked: from then on the tracker follows the reciter locally, phoneme by phoneme. */
    let local = null;
    let lockedOn = null;
    /** The event that reported the lock, kept with its trace until a local event replaces it. */
    let lockEvent = null;
    let emittedSinceLock = false;
    /** Local fit has degraded: global search over the latest phonemes runs alongside the local search. */
    let weak = false;
    /** A distant global lock seen while weak, and for how many consecutive phonemes it has held. */
    let pending = null;
    /** After a misfit: global search over a rolling window, one phoneme at a time, until it locks again. */
    let reacquiring = false;
    /**
     * Lock kept while that search runs. A misfit used to emit `lost` before any destination had committed, and the
     * checker then dropped the anchor and the tokens heard in the gap. `lost` is emitted only when a lock commits off
     * this anchor, or the session ends still uncommitted. The held event carries `hold: "start"` once. The checker
     * keeps an open issue only when that issue's edit explains the drop, and downgrades the rest; tokens after the
     * signal still enter the window.
     */
    let holding = null;
    /** Set at the first lock. The onset veto applies only to that lock. */
    let everLocked = false;
    /** Slot-differing span the lock is inside, until its continuation picks a member. */
    let twin = null;
    /**
     * A lock onto the other member of a parallel span (or an exact copy of the next ayah). The phones heard until
     * the in-order continuation commits are what a retro rebind is scored on.
     */
    let excursion = null;
    /**
     * Holding and continuation resolution run only on the first lock, and only until that lock's position leaves
     * every slot-differing span. A word outside those spans is unique to its location. Any later `startLocal`
     * (a jump, a reacquisition, the re-anchor after a copy change) closes it.
     */
    let arm = false;
    /** Spans already resolved or given up at the lost timeout. Not watched again. */
    const twinSettled = new Set();
    const allSpans = slotSpans(index);
    /**
     * The end frame of the latest phoneme heard, whether it may be a breath (heard after a pause, below
     * `BREATH_CONFIDENCE`), and the word the local search's run is in (`consonantConfirm`, `declaredStart`).
     */
    let heardEnd = -1;
    let breath = false;
    /** A pause between a phoneme that ends at frame `end` and one that starts at `start`: the checker's labelled gap. */
    const isPause = (end, start) => frameMs !== null && frameMs > 0 && start - end - 1 >= minGapFrames(frameMs);
    let runWord = -1;
    /** refinements.consonantConfirm: the run's word was entered on weak evidence (`weakEntry` in `localEvent`). */
    let weakEntry = false;
    /**
     * refinements.rivalHold: the word the local search's best path is in, and the phonemes heard since it entered it (from
     * a lock, those its path placed there).
     */
    let wordHeard = { word: -1, heard: "" };
    /** Every phoneme until the first lock, untrimmed, so a first-lock veto can see back to the speech onset. */
    let raw = "";
    let rawConf = [];
    /** Phones of `raw` consumed by a leading non-Quran phrase the streaming matcher already cut. */
    let onsetCut = 0;
    /** Memorization mode: the expected bookmark held in place after the reciter jumped away from it. */
    let frozen = null;
    /** The expected bookmark from before local fit last turned weak. */
    let steady = null;
    /**
     * The expected bookmark after each recent phoneme. Recent cost lags a deviation by several phonemes, during which
     * local skips can already have moved the bookmark; the one from before that lag is what weakness should freeze.
     */
    const expectedHistory = [];
    /** The local search's cost for each of the last `CONFIRM` phonemes. */
    const stepCosts = [];
    const phraseList = options.phrases ? [
        ...options.phrases.phrases.map((phrase) => ({ ...phrase, p: normalizePhonemesForReference(phrase.p, index) })),
        // A declared al-Fatiha from 1:1 starts with the basmala as its own first ayah, not a phrase to skip.
        ...(passage && passage.from === 0 ? [] : [{ name: "basmala", text: "", p: basmala }]),
    ] : [];
    /** The latest phonemes, with the local search's cost for each and its state before each, for phrase detection. */
    let heard = "";
    let heardCost = [];
    let heardState = [];
    /** While acquiring: observed phonemes up to here end with a phrase, to drop at the next push. */
    let phraseCut = 0;
    /** A basmala was skipped in an earlier push (`surahStart`) or this one (`basmalaHeard`): favour surah openings. */
    let surahStart = false;
    let basmalaHeard = false;
    /** A takbir was skipped: in prayer al-Fatiha comes next (`fatihaNext`), promoted from `takbirHeard` like the basmala. */
    let fatihaNext = false;
    /** Re-acquiring after a basmala ended a locked passage: where it ended, and phonemes since. */
    let afterBasmala = null;
    let takbirHeard = false;
    /** A phrase was just skipped while locked: a boundary, so the next distant lock needn't wait for persistence. */
    let afterPhrase = false;
    let pushes = 0;
    const validate = (e) => {
        if (e.inventory !== index.inventoryId) {
            throw new EvidenceError(`Evidence inventory "${e.inventory}" does not match index inventory "${index.inventoryId}"`);
        }
        if (frameMs !== null && e.frameMs !== frameMs) {
            throw new EvidenceError(`Frame stride changed from ${frameMs} ms to ${e.frameMs} ms within a session`);
        }
        for (const ph of e.phonemes) {
            if (!index.tokens.has(ph.p))
                throw new EvidenceError(`Phoneme "${ph.p}" is not in inventory "${index.inventoryId}"`);
        }
        if (e.posteriors ? decodedOnly : withPosteriors)
            throw new EvidenceError("Every chunk in a session must carry posteriors, or none");
        const p = e.posteriors;
        if (!p)
            return;
        if (p.ids.length !== p.nFrames * p.k || p.probs.length !== p.nFrames * p.k) {
            throw new EvidenceError(`Posterior rows hold ${p.ids.length} ids and ${p.probs.length} probs, expected nFrames x k = ${p.nFrames * p.k}`);
        }
        let listed = 0;
        for (const ph of e.phonemes) {
            if (ph.start < p.startFrame || ph.end >= p.startFrame + p.nFrames) {
                throw new EvidenceError(`Phoneme frames ${ph.start}..${ph.end} fall outside posterior frames ${p.startFrame}..${p.startFrame + p.nFrames - 1}; check the frame stride`);
            }
            const id = tokenIds.get(ph.p);
            let found = false;
            for (let f = ph.start; f <= ph.end && !found; f++) {
                for (let c = 0; c < p.k; c++)
                    if (p.ids[(f - p.startFrame) * p.k + c] === id)
                        found = true;
            }
            if (found)
                listed++;
        }
        if (e.phonemes.length && listed < MIN_LISTED * e.phonemes.length) {
            throw new EvidenceError(`Only ${listed} of ${e.phonemes.length} decoded phonemes appear in their frames' top-k; posterior ids don't follow the inventory order`);
        }
    };
    const exactScan = (query) => {
        const found = [];
        for (let at = index.phonemes.indexOf(query); at !== -1 && found.length < maxCandidates; at = index.phonemes.indexOf(query, at + 1)) {
            const path = [...query].map((p, k) => ({ op: "match", ref: p, refAt: k, obsAt: k }));
            found.push({ offset: at, length: query.length, cost: 0, per: 0, votes: 0, path });
        }
        return found;
    };
    const fuzzyMatches = (query, queryConf) => {
        if (query.length < index.gramSize)
            return exactScan(query);
        const lookup = (getGrams ??= gramLookup(index));
        const votes = new Map();
        for (let q = 0; q + index.gramSize <= query.length; q++) {
            const hits = lookup(query.slice(q, q + index.gramSize));
            if (!hits || hits.length > maxGramOccurrences)
                continue;
            for (let h = 0; h < hits.length; h++) {
                const diagonal = Math.max(0, hits[h] - q);
                votes.set(diagonal, (votes.get(diagonal) ?? 0) + 1);
            }
        }
        // Every gram was too common to vote; fall back to a direct scan.
        if (votes.size === 0)
            return exactScan(query);
        // Learner insertions and deletions shift the diagonal, so nearby diagonals vote for one location.
        const slack = Math.max(4, Math.ceil(query.length * 0.25));
        // Bins are centred on vote peaks with a fixed width: chaining nearby diagonals lets common grams join one bin
        // across the whole Quran on long clips.
        const diagonals = [...votes.keys()].sort((a, b) => a - b);
        const prefix = [0];
        for (const d of diagonals)
            prefix.push(prefix.at(-1) + votes.get(d));
        const firstAtLeast = (x) => {
            let a = 0;
            let b = diagonals.length;
            while (a < b) {
                const mid = (a + b) >> 1;
                if (diagonals[mid] < x)
                    a = mid + 1;
                else
                    b = mid;
            }
            return a;
        };
        const windowed = diagonals.map((d, k) => {
            const a = firstAtLeast(d - slack);
            const b = firstAtLeast(d + slack + 1);
            return { k, lo: diagonals[a], hi: diagonals[b - 1], votes: prefix[b] - prefix[a] };
        });
        windowed.sort((x, y) => y.votes - x.votes || diagonals[x.k] - diagonals[y.k]);
        const bins = [];
        for (const c of windowed) {
            if (bins.length >= maxCandidates)
                break;
            const centre = diagonals[c.k];
            if (bins.some((b) => Math.abs(b.centre - centre) <= slack))
                continue;
            bins.push({ lo: c.lo, hi: c.hi, votes: c.votes, centre });
        }
        const byStart = new Map();
        for (const bin of bins) {
            const lo = Math.max(0, bin.lo - slack);
            const hi = Math.min(index.phonemes.length, bin.hi + query.length + slack);
            const a = alignSubstring(index.phonemes, lo, hi, query, isWordStart, { conf: queryConf });
            if (!a || a.per > maxPer)
                continue;
            const prev = byStart.get(a.start);
            if (prev && prev.cost <= a.cost)
                continue;
            byStart.set(a.start, { offset: a.start, length: a.end - a.start, cost: a.cost, per: a.per, votes: bin.votes, path: a.path });
        }
        return [...byStart.values()].sort((a, b) => a.cost - b.cost || a.offset - b.offset);
    };
    /** Matches for the evidence, plus matches for what follows a leading basmala, which the index only holds as 1:1. */
    const locate = () => {
        const plain = fuzzyMatches(observed, observedConf);
        const prefix = alignSubstring(observed, 0, observed.length, basmala, (o) => o === 0, { strictStart: true });
        if (!prefix || prefix.per > MAX_BASMALA_PER || observed.length - prefix.end < index.gramSize)
            return plain;
        const k = prefix.end;
        const after = fuzzyMatches(observed.slice(k), observedConf.slice(k))
            // Basmala then 1:2 is just 1:1–1:2, which the plain search already found.
            .filter((m) => m.offset !== fatihaAyah2)
            .map((m) => ({
            ...m,
            cost: m.cost + prefix.cost,
            basmala: true,
            prefixEnd: k,
            prefixCost: prefix.cost,
            path: m.path.map((o) => (o.op === "del" ? o : { ...o, obsAt: o.obsAt + k })),
        }));
        const byStart = new Map();
        for (const m of [...plain, ...after])
            if (!byStart.has(m.offset) || byStart.get(m.offset).cost > m.cost)
                byStart.set(m.offset, m);
        return [...byStart.values()].sort((a, b) => a.cost - b.cost || a.offset - b.offset);
    };
    const toIds = (tokens) => collapseHeld(tokens).map((t) => tokenIds.get(t));
    /**
     * Reranking cost: the CTC likelihood, over every frame of the evidence, of the candidate's alignment read as labels
     * (reference tokens where it matches, substitutes or deletes; observed tokens where it inserts), relative to the
     * decoded sequence. Insertions, a mid-word start and a basmala prefix add their decoded costs on top.
     */
    const posteriorCost = (frames, m, self) => {
        const from = observedFrames[0].start;
        const to = observedFrames.at(-1).end + 1;
        const labels = [];
        const prefixEnd = m.basmala ? m.prefixEnd : 0;
        for (let j = 0; j < prefixEnd; j++)
            labels.push(observed[j]);
        let edits = (m.basmala ? m.prefixCost : 0) + (isWordStart(m.offset) ? 0 : MID_WORD_START);
        const token = (o) => (!o ? undefined : o.op === "ins" ? o.obs : o.ref);
        m.path.forEach((o, i) => {
            if (o.op === "ins") {
                // An inserted held sound beside the same sound only lengthens it; the collapse drops it, so don't charge it.
                const lengthens = isHeld(o.obs) && (labels.at(-1) === o.obs || token(m.path[i + 1]) === o.obs);
                if (!lengthens)
                    edits += UNIT * observedConf[o.obsAt];
                labels.push(o.obs);
            }
            else
                labels.push(o.ref);
        });
        const nll = frames.nll(toIds(labels), from, to);
        if (!Number.isFinite(nll) || !Number.isFinite(self))
            return m.cost;
        return Math.max(0, edits + ((nll - self) * UNIT) / NATS_PER_EDIT);
    };
    const ref = (i) => {
        const w = index.words[i];
        return { surah: w.surah, ayah: w.ayah, word: w.word };
    };
    const normCost = (m) => m.cost / UNIT / observed.length;
    /** Fit takes the better of the two costs: posteriors can rescue a mangled decode, but CTC charges held-sound length in full. */
    const fitCost = (m) => Math.min(m.cost, m.decodedCost ?? m.cost) / UNIT / observed.length;
    const firstWord = (m) => index.wordAt(m.offset);
    const lastWord = (m) => index.wordAt(m.offset + Math.max(0, m.length - 1));
    const toCandidate = (m, confidence) => {
        const end = ref(lockWord(m, observedAt));
        return { word: end, span: { start: ref(firstWord(m)), end }, confidence, cost: normCost(m), per: m.per, ...(m.basmala ? { prefix: "basmala" } : {}) };
    };
    const priorBonus = (m) => {
        const first = index.words[firstWord(m)];
        const opening = first.word === 1 && (first.ayah === 1 || (first.surah === 1 && first.ayah === 2));
        const nextSurah = afterBasmala && opening && first.ayah === 1 && first.surah === afterBasmala.from.surah + 1 ? MAX_PRIOR_BONUS : 0;
        const openingBonus = (surahStart && opening ? MAX_PRIOR_BONUS : 0) + nextSurah;
        // Only once the span reaches "rabbi": "al-hamdu lillahi" alone is also how 6:1, 18:1, 34:1 and 35:1 open.
        if (fatihaNext && first.surah === 1 && first.word === 1 && first.ayah <= 2 && lastWord(m) >= fatihaRabbi)
            return FATIHA_BONUS;
        let bonus = openingBonus;
        if (priorRange) {
            const inside = priorRange.ranges.some(({ from, to }) => {
                for (let i = firstWord(m); i <= lastWord(m); i++) {
                    const w = index.words[i];
                    if (ayahCompare(w, from) >= 0 && ayahCompare(w, to) <= 0)
                        return true;
                }
                return false;
            });
            if (inside)
                bonus = Math.max(bonus, MAX_PRIOR_BONUS * Math.min(1, Math.max(0, priorRange.weight)));
        }
        if (!prior)
            return bonus;
        let best = 0;
        for (let i = firstWord(m); i <= lastWord(m); i++) {
            const w = index.words[i];
            if (w.surah !== prior.surah)
                continue;
            const d = Math.abs(w.ayah - prior.ayah);
            best = Math.max(best, d === 0 ? 1 : d === 1 ? 0.5 : 0);
        }
        return Math.max(bonus, best * MAX_PRIOR_BONUS * Math.min(1, Math.max(0, prior.weight)));
    };
    /** Overlapping or touching ranges describe one location, e.g. shifted spans of the same ayah. */
    const sameLocation = (a, b) => a.offset <= b.offset + b.length && b.offset <= a.offset + a.length;
    /** Phoneme offset where the ayah containing `offset` starts. */
    const ayahOrigin = (offset) => {
        let i = index.wordAt(Math.max(0, Math.min(offset, index.phonemes.length - 1)));
        const w = index.words[i];
        while (i > 0) {
            const prev = index.words[i - 1];
            if (prev.surah !== w.surah || prev.ayah !== w.ayah)
                break;
            i--;
        }
        return index.words[i].start;
    };
    /** Ayah start immediately before an ayah start, or -1 at the beginning of the mushaf. */
    const previousAyahOrigin = (origin) => {
        const i = index.wordAt(origin);
        if (i <= 0)
            return -1;
        return ayahOrigin(index.words[i - 1].start);
    };
    /**
     * Heard phonemes from the first Quran onset. Phrases the streaming matcher already cut are dropped via
     * `onsetCut`; anything still leading is stripped with the same phrase alignment.
     */
    const onsetSpeech = () => {
        const cut = leadingPhrases(raw.slice(onsetCut), phraseList);
        return { text: raw.slice(onsetCut + cut), conf: rawConf.slice(onsetCut + cut) };
    };
    /**
     * Where each phrase ends when it leads the speech `rest[0, hi)` (0 when it does not): `leadingPhrases` asks again with
     * the same speech on every phoneme heard before the first lock, so the answers are kept (a bounded memo, cleared
     * at each lock: `startLocal`).
     */
    const phraseLeads = new Map();
    const leadEnd = (phrase, rest, hi) => {
        const key = `${phrase}\u0000${rest.slice(0, hi)}`;
        const known = phraseLeads.get(key);
        if (known !== undefined)
            return known;
        // Same alignment as `hear`: the phrase is the query, any reference offset may start it, and the cost cap is
        // PHRASE_MAX_COST. Only a match that begins at the onset is a leading phrase.
        const n = phrase.length;
        const a = alignSubstring(rest, 0, hi, phrase, () => true);
        const end = !a || a.start !== 0 || a.cost / UNIT / n > PHRASE_MAX_COST ||
            a.path.filter((o) => o.op === "match" && o.obsAt >= n - 2).length < 2 ? 0 : a.end;
        if (phraseLeads.size >= 4096)
            phraseLeads.clear();
        phraseLeads.set(key, end);
        return end;
    };
    /** How many leading phonemes of `text` are finished phrases of `list`, said one after another. */
    const leadingPhrases = (text, list) => {
        let total = 0;
        for (let guard = 0; guard < 6 && total < text.length; guard++) {
            const rest = text.slice(total);
            let cut = 0;
            for (const phrase of list) {
                const n = phrase.p.length;
                if (n < 2 || rest.length < 2)
                    continue;
                const end = leadEnd(phrase.p, rest, Math.min(rest.length, Math.ceil(n * 1.6) + 4));
                if (end > cut)
                    cut = end;
            }
            if (!cut)
                break;
            total += cut;
        }
        return total;
    };
    /**
     * Alignment of every onset phone against the contiguous ayahs ending at this candidate. The run walks back an ayah
     * at a time until it covers that speech, so a look-alike tail has to match the heard opening with its own
     * preceding ayah.
     */
    const contiguousRunCost = (m, speech, conf) => {
        const refEnd = Math.min(index.phonemes.length, m.offset + Math.max(m.length, 0));
        if (refEnd <= 0 || !speech)
            return Infinity;
        let lo = ayahOrigin(Math.min(m.offset, refEnd - 1));
        for (let guard = 0; refEnd - lo < speech.length && guard < 30; guard++) {
            const prev = previousAyahOrigin(lo);
            if (prev < 0 || prev >= lo)
                break;
            lo = prev;
        }
        const a = alignSubstring(index.phonemes, lo, refEnd, speech, isWordStart, {
            strictStart: true,
            ...(conf.length === speech.length ? { conf } : {}),
        });
        return a ? a.cost : Infinity;
    };
    /** Global search over the observed phonemes: the event it supports, the lock if any, and its trace. */
    const assess = () => {
        const frames = posteriors;
        const self = frames ? frames.nll(toIds([...observed]), observedFrames[0].start, observedFrames.at(-1).end + 1) : 0;
        const matches = frames ? locate().map((m) => ({ ...m, cost: posteriorCost(frames, m, self), decodedCost: m.cost })) : locate();
        const scored = matches
            .map((m) => ({ m, score: m.cost - priorBonus(m) }))
            .sort((a, b) => a.score - b.score || a.m.offset - b.m.offset);
        const distinct = [];
        for (const c of scored)
            if (!distinct.some((k) => sameLocation(k.m, c.m)))
                distinct.push(c);
        let fitting = distinct.filter((c) => c.m.per <= maxPer && fitCost(c.m) <= maxCost);
        const n = observed.length;
        const required = UNIT * Math.max(minSeparation, separationScale / n);
        if (passage) {
            const inPassage = (c) => lastWord(c.m) >= passage.from && firstWord(c.m) <= passage.to;
            const best = fitting.find(inPassage);
            if (best)
                fitting = fitting.filter((c) => inPassage(c) || Math.abs(c.score - best.score) >= required);
        }
        const decide = (pool, resolved = false) => {
            // How far each candidate leads the best other fitting candidate; negative when it trails.
            const lead = (c) => Math.min(...pool.filter((o) => o !== c).map((o) => o.score - c.score), Infinity);
            const top = pool[0];
            const separated = top !== undefined && (resolved || lead(top) >= required);
            const terms = (c) => {
                const perFit = Math.max(0, 1 - c.m.per / maxPer);
                return {
                    fit: perFit * Math.max(0, 1 - fitCost(c.m) / maxCost),
                    separation: Math.min(1, Math.max(0, 0.5 + lead(c) / (2 * required))),
                };
            };
            const confidence = (c) => {
                const t = terms(c);
                return t.fit * t.separation;
            };
            const enough = n >= minPhonemes && top !== undefined && lastWord(top.m) - firstWord(top.m) + 1 >= minWords && confidence(top) >= minLockConfidence;
            const state = !top ? "lost" : !separated ? "ambiguous" : !enough ? "acquiring" : "locked";
            // Ambiguous lists every candidate within the margin of the best; otherwise only the best.
            const shown = !top ? [] : separated ? [top] : pool.filter((c) => c.score - top.score < required);
            const candidates = shown.map((c) => toCandidate(c.m, confidence(c)));
            const event = {
                type: "position",
                v: EVENT_SCHEMA_VERSION,
                timeMs: lastFrame * (frameMs ?? 0),
                referenceVersion: index.version,
                expected: state === "locked" ? candidates[0].word : null,
                observed: candidates,
                state,
            };
            const trace = (from) => ({
                shortlist: scored.map(({ m }) => ({
                    span: toCandidate(m, 0).span,
                    offset: m.offset,
                    length: m.length,
                    votes: m.votes,
                    cost: normCost(m),
                    per: m.per,
                })),
                transition: { from, to: state },
                path: scored[0]?.m.path ?? null,
                decision: top ? { ...terms(top), leadEdits: lead(top) / UNIT, requiredEdits: required / UNIT } : null,
            });
            return { event, lock: state === "locked" ? top.m : null, trace, top: top && n >= minPhonemes && confidence(top) > 0 ? top.m : null, state };
        };
        let decision = decide(fitting);
        if (hyps) {
            const { resolved } = hyps.update(fitting.map((c) => ({ firstWord: firstWord(c.m), lastWord: lastWord(c.m), score: c.score })), required);
            if (decision.state === "ambiguous" && resolved)
                decision = decide(fitting, true);
            if (decision.state === "ambiguous") {
                const shown = fitting.slice(0, hyps.retained.length || 1);
                decision.event.hypotheses = shown.map((c) => toCandidate(c.m, 0));
            }
            if (decision.state === "locked")
                hyps.reset();
        }
        // First lock only. A suffix window can prefer a look-alike whose own ayah matches the tail. Score each
        // candidate on the contiguous ayahs back to the speech onset, and drop the commit when that winner is beaten
        // by the same margin that would commit a lock. A winner that is not beaten is left exactly as ranked.
        // An opening that already starts on an ayah's first word is the clean case: the heard onset is that ayah, and
        // the candidate stays. The veto is for a tail match, whose own preceding ayah has to cover the onset.
        const ayahStart = decision.state === "locked" && index.words[firstWord(fitting[0].m)].word === 1;
        if (decision.state === "locked" && !everLocked && fitting.length > 1 && !ayahStart) {
            const speech = onsetSpeech();
            if (speech.text.length >= minPhonemes) {
                const costs = fitting.map((c) => contiguousRunCost(c.m, speech.text, speech.conf));
                const best = Math.min(...costs);
                if (costs[0] - best >= required) {
                    const kept = fitting.filter((_, i) => costs[i] - best < required);
                    if (kept.length)
                        decision = decide(kept);
                }
            }
        }
        return { event: decision.event, lock: decision.lock, trace: decision.trace, top: decision.top };
    };
    const marked = (event) => (arm ? { ...event, spanHold: true } : event);
    /** Word index of `r` (the words are in the mushaf's order). */
    const wordOf = (r) => {
        let [lo, hi] = [0, index.words.length - 1];
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (refOrder(index.words[mid], r) < 0)
                lo = mid + 1;
            else
                hi = mid;
        }
        return lo;
    };
    /** An event repeated (a hold, the take's end): what it withdrew was withdrawn when it was first sent. */
    const settled = (event) => {
        if (!event.withdrawn)
            return event;
        const { withdrawn: _, ...rest } = event;
        return rest;
    };
    const emit = (event, trace) => {
        const from = last?.state ?? null;
        const out = marked(event);
        if (openingContest)
            pageLit(openingContest, out);
        last = out;
        return options.trace ? { ...out, trace: trace(from) } : out;
    };
    const bare = (event) => {
        const { spanHold: _, timeMs: __, trace: ___, withdrawn: ____, ...rest } = event;
        return JSON.stringify(rest);
    };
    const unchanged = (event) => !!last && bare(last) === bare(event);
    const evaluate = (final) => {
        if (!observed)
            return [];
        const a = assessOutsidePhrases();
        if (a.lock && !everLocked && longestSpanAt(allSpans, lastWord(a.lock)) !== null)
            arm = true;
        if (unchanged(a.event) && !final)
            return [];
        if (a.lock && !final)
            lockedOn = a.lock;
        const out = emit(a.event, a.trace);
        // refinements.noLostBeforeLock: a memorization session has not lost its place before it first found it. Only the
        // report changes: `last` keeps the assessment, so trimming and re-emission work as before.
        if (noLostBeforeLock && !everLocked && out.state === "lost" && !final) {
            return [{ ...out, state: "acquiring", ...(out.trace && { trace: { ...out.trace, transition: { ...out.trace.transition, to: "acquiring" } } }) }];
        }
        return [out];
    };
    const quietTrace = (from, to, shortlist = []) => ({
        shortlist,
        transition: { from, to },
        path: null,
        decision: null,
    });
    const observe = (ph) => {
        breath = heardEnd >= 0 && isPause(heardEnd, ph.start) && ph.conf < BREATH_CONFIDENCE;
        heardEnd = ph.end;
        observedFrames.push({ start: ph.start, end: ph.end });
        observed += ph.p;
        observedConf.push(ph.conf);
        if (!everLocked) {
            raw += ph.p;
            for (let i = 0; i < ph.p.length; i++)
                rawConf.push(ph.conf);
        }
        lastFrame = Math.max(lastFrame, ph.end + 1);
        if (excursion) {
            excursion.phones += ph.p;
            if (excursion.phones.length > 480) {
                excursion.phones = excursion.phones.slice(-480);
                excursion.trimmed = true;
            }
        }
    };
    /** Keep only the latest `n` observed phonemes. */
    const keepLast = (n) => {
        const drop = observed.length - n;
        if (drop <= 0)
            return;
        observed = observed.slice(drop);
        observedConf = observedConf.slice(drop);
        observedFrames.splice(0, drop);
    };
    /**
     * Record one phoneme for phrase detection, with the local search's state before it and its cost; returns how many
     * of the latest phonemes form a whole phrase that ends here, and which.
     */
    const hear = (p, state, cost) => {
        if (!phraseList.length)
            return null;
        heard += p;
        heardCost.push(cost);
        heardState.push(state);
        if (heard.length > HEARD) {
            heard = heard.slice(1);
            heardCost = heardCost.slice(1);
            heardState = heardState.slice(1);
        }
        for (const phrase of phraseList) {
            const n = phrase.p.length;
            const lo = Math.max(0, heard.length - Math.ceil(n * 1.6) - 4);
            const a = alignSubstring(heard, lo, heard.length, phrase.p, () => true);
            if (!a || a.end < heard.length - 1 || a.cost / UNIT / n > PHRASE_MAX_COST)
                continue;
            // The phrase must be finished: its last two phonemes heard, not just cheap to leave out.
            const heardEnd = a.path.filter((o) => o.op === "match" && o.obsAt >= n - 2).length;
            if (heardEnd < 2)
                continue;
            return { name: phrase.name, length: heard.length - a.start };
        }
        return null;
    };
    /** The latest phonemes are a phrase still being said: hold off locking, a prefix like "a'udhu billahi" is Quran text too. */
    const phraseInProgress = () => {
        for (const phrase of phraseList) {
            const n = phrase.p.length;
            for (let k = Math.min(n - 2, heard.length); k >= PHRASE_PREFIX; k--) {
                const a = alignSubstring(phrase.p, 0, n - 2, heard.slice(-k), (o) => o === 0, { strictStart: true });
                if (a && a.cost / UNIT / k <= PHRASE_MAX_COST / 2)
                    return true;
            }
        }
        return false;
    };
    /** The window's latest phonemes restate its start: a restart still being said, not yet a repeat to collapse. */
    const repeatInProgress = () => {
        for (let k = Math.min(MAX_REPEAT, observed.length >> 1); k >= RESTART_PREFIX; k--) {
            const a = alignSubstring(observed, 0, observed.length - k, observed.slice(-k), (o) => o === 0, { strictStart: true });
            if (a && a.cost / UNIT / k <= REPEAT_MAX_COST)
                return true;
        }
        return false;
    };
    /** Assess, but never lock while a phrase or a repeat is in progress, or right after a phrase ended before new speech. */
    const assessOutsidePhrases = () => {
        const a = assess();
        const phraseJustEnded = phraseCut > 0 && observed.length - phraseCut < minPhonemes;
        if (!a.lock || !phraseList.length || (!phraseJustEnded && !phraseInProgress() && !repeatInProgress()))
            return a;
        const event = { ...a.event, state: "acquiring", expected: null };
        return { ...a, event, lock: null, top: null, trace: (from) => ({ ...a.trace(from), transition: { from, to: "acquiring" } }) };
    };
    /**
     * An immediately repeated block at the end of the window ("Alif Lam Mim" twice) is a repetition, not two ayahs: keep
     * one copy, so global search doesn't prefer passages that happen to continue like the repeat.
     */
    const collapseRepeat = () => {
        for (let n = Math.min(MAX_REPEAT, observed.length >> 1); n >= MIN_REPEAT; n--) {
            const tail = observed.slice(-n);
            const before = observed.slice(-2 * n, -n);
            const a = alignSubstring(before, 0, n, tail, (o) => o === 0, { strictStart: true });
            if (a && a.end >= n - 1 && a.cost / UNIT / n <= REPEAT_MAX_COST) {
                const at = observed.length - 2 * n;
                const collapsed = observed.slice(0, at) + tail;
                const conf = [...observedConf.slice(0, at), ...observedConf.slice(-n)];
                // Quran text can itself contain a near-repeat (من أجر إن أجري). Removing it would manufacture evidence
                // for a different passage. Keep the whole phrase whenever it fits the reference at least as well.
                const cost = (text, confidence) => Math.min(...fuzzyMatches(text, confidence).map((m) => m.cost));
                if (cost(observed, observedConf) <= cost(collapsed, conf))
                    continue;
                observed = collapsed;
                observedConf = [...observedConf.slice(0, at), ...observedConf.slice(-n)];
                observedFrames.splice(at, n);
                return;
            }
        }
    };
    const forget = () => {
        heard = "";
        heardCost = [];
        heardState = [];
    };
    /** Drop the latest `n` observed phonemes. */
    const dropLast = (n) => {
        const keep = Math.max(0, observed.length - n);
        observed = observed.slice(0, keep);
        observedConf = observedConf.slice(0, keep);
        observedFrames.length = keep;
    };
    /**
     * How a lock's match entered its last word: on a risky step (its first phoneme there deleted or not heard as
     * written, or one that may be a breath: heard after a pause, below `BREATH_CONFIDENCE`; `heardAt` gives an observed
     * phoneme's frames and confidence), and how many of that word's phonemes it heard as written.
     */
    const lockEntry = (m, heardAt) => {
        const w = index.words[lastWord(m)];
        const inWord = m.path.filter((o) => o.op !== "ins" && m.offset + o.refAt >= w.start && m.offset + o.refAt < w.end);
        const first = inWord[0];
        let risky = !first || first.op !== "match";
        if (first?.op === "match") {
            const [at, before] = [heardAt(first.obsAt), heardAt(first.obsAt - 1)];
            risky = !!at && !!before && isPause(before.end, at.start) && at.conf < BREATH_CONFIDENCE;
        }
        const once = (refAt, r) => m.offset + refAt === w.start || index.phonemes[m.offset + refAt - 1] !== r;
        const consonants = inWord.filter((o) => o.op === "match" && CONSONANTS.has(o.ref) && once(o.refAt, o.ref)).length;
        // refinements.consonantConfirm: the path's last `CONFIRM` heard phonemes up to the word's first, as the local
        // search's step costs read them: not all heard as written.
        let weak = !first;
        if (first) {
            let heard = 0;
            for (let k = m.path.indexOf(first); k >= 0 && heard < CONFIRM; k--) {
                const o = m.path[k];
                if (o.op !== "del")
                    heard++;
                if (o.op !== "match")
                    weak = true;
            }
        }
        return { matches: inWord.filter((o) => o.op === "match").length, consonants, weak: weak || risky };
    };
    /** An observed phoneme's frames and decoder confidence, by its index in the observed string. */
    const observedAt = (j) => (observedFrames[j] ? { ...observedFrames[j], conf: observedConf[j] } : undefined);
    /**
     * refinements.consonantConfirm, refinements.rivalHold: phonemes `heard` in word `wi` fit the opening of a word a
     * skip forward from it lands on (a later word of its ayah, or the next ayah's first word; with `passageWindow`, none
     * past the declared passage's end while the search is inside it) at no more cost than they fit the word itself: the
     * reciter may have left the word out and be saying that one. With `misheard`, only when the word itself does not fit
     * them as written: phonemes heard as written are the word's, the run's order decides, and the word shows at once. It
     * reads only what was heard in the word, so a lock and the run that follows it judge a word alike, wherever the
     * pushes fall.
     */
    const fitsElsewhere = (wi, heard, misheard) => {
        if (!heard)
            return false;
        const fit = (start) => {
            const f = growingFit(index.phonemes, start, Math.min(index.phonemes.length, start + 2 * heard.length + 2));
            for (const p of heard)
                f.push(p);
            return f.cost();
        };
        const own = fit(index.words[wi].start);
        if (own === null || (misheard && own === 0))
            return false;
        const end = ayahEndOf(wi);
        let last = end < index.words.length && index.words[end].surah === index.words[wi].surah ? spoken(end) : -1;
        if (last < 0)
            last = end - 1;
        if (boundedAt(index.words[wi].start))
            last = Math.min(last, bounds.to);
        for (let k = wi + 1; k <= last; k++) {
            if (index.words[k].end <= index.words[k].start)
                continue;
            const cost = fit(index.words[k].start);
            if (cost !== null && cost <= own)
                return true;
        }
        return false;
    };
    /** The phonemes a lock on `m` heard in word `wi`, from the first one its path placed there. */
    const heardIn = (m, wi) => {
        const w = index.words[wi];
        let heard = "";
        for (const op of m.path) {
            if (op.op === "del" || (op.op !== "ins" ? m.offset + op.refAt < w.start : !heard))
                continue;
            heard += op.op === "match" ? op.ref : op.obs;
        }
        return heard;
    };
    /**
     * The word a lock on `m` shows, on the terms the local search shows a word by once it takes over: unless it opens an
     * ayah, a later word the lock is still inside, while another word's opening fits what was heard of it as well
     * (`fitsElsewhere`), shows only once two of its consonants were heard as written if it was entered on weak evidence
     * (`consonantConfirm`), and four of its phonemes if what was heard of it is not all as written (`rivalHold`).
     */
    const lockWord = (m, heardAt) => {
        const last = lastWord(m);
        const before = spokenStep(last, -1);
        if ((consonantConfirm || rivalHold) && before >= firstWord(m) && !opensAyah(last) && m.offset + m.length < index.words[last].end) {
            const { matches, consonants, weak } = lockEntry(m, heardAt);
            const length = index.words[last].end - index.words[last].start;
            const heard = heardIn(m, last);
            if (consonantConfirm && weak && consonants < Math.min(CONFIRM_CONSONANTS, consonantsOf(last)) && fitsElsewhere(last, heard, false))
                return before;
            if (rivalHold && matches < Math.min(RIVAL_MATCHES, length) && fitsElsewhere(last, heard, true))
                return before;
        }
        return last;
    };
    const startLocal = (m, heardAt = observedAt) => {
        // refinements.declaredStart: a new lock (a relocation, a reacquisition) ends the take's opening contest, and the
        // second look a move waits for (refinements.declaredMove).
        openingContest = null;
        rejudge = null;
        // The run goes on counting the matches the lock heard in its last word, from how it entered it
        // (a relocation to a twin passage starts after a whole word, heard).
        const entry = (consonantConfirm || rivalHold) && m.length > 0 ? lockEntry(m, heardAt) : { matches: 0, consonants: 0, weak: false };
        runWord = m.length > 0 ? lastWord(m) : index.wordAt(Math.max(0, m.offset - 1));
        weakEntry = consonantConfirm && entry.weak;
        wordHeard = { word: runWord, heard: (consonantConfirm || rivalHold) && m.length > 0 ? heardIn(m, runWord) : "" };
        local = createLocalSearch(index, { offset: m.offset + m.length, origin: m.offset, edits: Math.round(m.per * m.length), wordMatches: entry.matches, consonantMatches: entry.consonants }, {
            countMatches: consonantConfirm || rivalHold,
            countConsonants: consonantConfirm || rivalHold,
            restartNoEntry,
            ...(bounds && { passage: bounds.phonemes }),
        });
        weak = false;
        pending = null;
        reacquiring = false;
        holding = null;
        if (everLocked)
            arm = false;
        everLocked = true;
        raw = "";
        rawConf = [];
        phraseLeads.clear();
        onsetCut = 0;
        surahStart = false;
        basmalaHeard = false;
        fatihaNext = false;
        takbirHeard = false;
        afterBasmala = null;
        afterPhrase = false;
        twin = null;
        keepLast(0);
    };
    /** Memorization holds the expected bookmark where a jump left it; free mode follows the reciter. */
    const expectedFor = (word) => frozen ?? word;
    /** Neither a jump nor a passage change happened, so the bookmark stays where local tracking last trusted it. */
    const expectedWhileLost = () => frozen ?? steady;
    const near = (m, offset) => {
        // refinements.passageWindow: the local search, inside the passage, does not jump past its end.
        if (boundedAt(offset) && lastWord(m) > bounds.to)
            return false;
        const a = index.words[lastWord(m)];
        const b = index.words[index.wordAt(Math.max(0, offset - 1))];
        return a.surah === b.surah && Math.abs(a.ayah - b.ayah) <= NEAR_AYAHS;
    };
    /** Same passage the local search would keep: not a relocation. */
    const nearWord = (a, b) => a.surah === b.surah && Math.abs(a.ayah - b.ayah) <= NEAR_AYAHS;
    const spokenStep = (wi, dir) => {
        if (wi < 0)
            return -1;
        for (let k = wi + dir; k >= 0 && k < index.words.length; k += dir) {
            if (index.words[k].end > index.words[k].start)
                return k;
        }
        return -1;
    };
    /** Heard words of a destination match: reference word, and the phonemes the alignment heard for it. */
    const destinationWords = (m) => {
        const groups = [];
        let cur = null;
        let lead = "";
        for (const op of m.path) {
            if (op.op === "ins") {
                if (cur)
                    cur.heard += op.obs;
                else
                    lead += op.obs;
                continue;
            }
            const wi = index.wordAt(Math.max(0, Math.min(index.phonemes.length - 1, m.offset + op.refAt)));
            if (!cur || cur.wi !== wi) {
                cur = { wi, heard: lead };
                lead = "";
                groups.push(cur);
            }
            if (op.op === "match")
                cur.heard += op.ref;
            else if (op.op === "sub")
                cur.heard += op.obs;
        }
        if (lead) {
            if (groups.length)
                groups[0].heard = lead + groups[0].heard;
            else
                groups.push({ wi: -1, heard: lead });
        }
        return groups.filter((g) => g.heard.length > 0 && g.wi >= 0).map((g) => ({
            destination: index.phonemes.slice(index.words[g.wi].start, index.words[g.wi].end),
            heard: g.heard,
        }));
    };
    const anchorWordsFrom = (wi, n) => {
        const out = [];
        for (let k = wi; k < index.words.length && out.length < n; k++) {
            const w = index.words[k];
            if (w.end > w.start)
                out.push(index.phonemes.slice(w.start, w.end));
        }
        return out;
    };
    /**
     * A distant lock relocates only when enough heard words fit it better than the anchor plus one inserted word.
     * The anchor start is whichever of the cursor and its neighbours that hypothesis explains cheapest: the cursor
     * sits on the word before a shared word as often as on the shared word itself.
     */
    const relocationCommits = (m, anchorWi) => {
        const heard = destinationWords(m);
        if (heard.length < minWords)
            return false;
        const seeds = [anchorWi, spokenStep(anchorWi, -1), spokenStep(anchorWi, 1), spokenStep(spokenStep(anchorWi, 1), 1)].filter((i) => i >= 0);
        let best = null;
        for (const seed of seeds) {
            const fit = relocationSupport(anchorWordsFrom(seed, heard.length + 1), heard, minSeparation, separationScale);
            if (fit && (!best || fit.total < best.total))
                best = fit;
        }
        return !!best && best.count >= minWords;
    };
    /**
     * The anchor stays locked and relocation search continues. One event tells the checker to downgrade issues open
     * now; `last` stays the plain lock, so later re-emits of the anchor compare unchanged.
     */
    const beginHold = () => {
        if (twin) {
            twinSettled.add(spanId(twin.span));
            twin = null;
        }
        if (memorization)
            frozen ??= steady;
        const anchor = settled(last);
        holding = anchor;
        local = null;
        weak = false;
        pending = null;
        reacquiring = true;
        const event = { ...anchor, timeMs: lastFrame * (frameMs ?? 0), hold: "start" };
        return options.trace ? { ...event, trace: quietTrace(anchor.state, "locked") } : event;
    };
    const lostEvent = (timeMs, trace) => emit({ type: "position", v: EVENT_SCHEMA_VERSION, timeMs, referenceVersion: index.version, expected: expectedWhileLost(), observed: [], state: "lost" }, trace);
    /** Next word that has its own phonemes. Assimilated words are skipped. */
    const spoken = (wi) => {
        let k = wi;
        while (k < index.words.length && index.words[k].end === index.words[k].start)
            k++;
        return k;
    };
    const ayahStartOf = (wi) => {
        let k = wi;
        const w = index.words[wi];
        while (k > 0 && index.words[k - 1].surah === w.surah && index.words[k - 1].ayah === w.ayah)
            k--;
        return k;
    };
    const ayahEndOf = (wi) => {
        let k = wi + 1;
        const w = index.words[wi];
        while (k < index.words.length && index.words[k].surah === w.surah && index.words[k].ayah === w.ayah)
            k++;
        return k;
    };
    const phonesBetween = (from, to) => {
        if (from < 0 || to <= from || to > index.words.length)
            return "";
        return index.phonemes.slice(index.words[from].start, index.words[to - 1].end);
    };
    const skeleton = (from, to) => {
        let s = "";
        for (let i = from; i < to; i++)
            s += `${letterSkeleton(index.wordText?.[i] ?? "")}\0`;
        return s;
    };
    /**
     * A jump off the in-order ayah onto a parallel copy. Closed when a later lock is that copy's in-order
     * continuation and the skipped-over text fits the excursion's phones no worse than the copy does.
     * Exact copies tie. A one-word variant pays that word's edits, so the heard copy is the cheaper one.
     */
    const beginExcursion = (fromWi, m) => {
        const destWi = firstWord(m);
        if (fromWi < 0 || destWi < 0)
            return;
        if (excursion && destWi >= excursion.dest && destWi < excursion.dest + excursion.length)
            return;
        const at = lastWord(m);
        const span = longestSpanAt(allSpans, destWi);
        if (span) {
            const dest = span.starts.find((st) => destWi >= st && destWi < st + span.length);
            const home = span.starts.find((st) => fromWi >= st && fromWi < st + span.length);
            if (dest !== undefined && home !== undefined && dest !== home) {
                excursion = { home, dest, length: span.length, entry: Math.max(0, Math.min(span.length - 1, at - dest)), phones: "", trimmed: false };
                return;
            }
        }
        const homeLo = fromWi < index.words.length ? ayahEndOf(fromWi) : -1;
        const destLo = destWi < index.words.length ? ayahStartOf(destWi) : -1;
        if (homeLo >= 0 && homeLo < index.words.length && destLo >= 0 && destLo !== homeLo) {
            const homeHi = ayahEndOf(homeLo);
            const destHi = ayahEndOf(destLo);
            const length = homeHi - homeLo;
            if (length > 0 && destHi - destLo === length && skeleton(homeLo, homeHi) === skeleton(destLo, destHi)) {
                excursion = { home: homeLo, dest: destLo, length, entry: Math.max(0, Math.min(length - 1, at - destLo)), phones: "", trimmed: false };
                return;
            }
        }
        excursion = null;
    };
    /** Retro locked event, or null when this lock does not close the excursion. */
    const finishExcursion = (destWi) => {
        const ex = excursion;
        if (!ex || ex.trimmed || destWi < 0)
            return null;
        if (destWi >= ex.dest && destWi < ex.dest + ex.length)
            return null;
        const cont = spoken(ex.home + ex.length);
        // Landing here is the commit: the search already preferred this continuation by the commit margin.
        if (destWi < cont || destWi >= cont + 4)
            return null;
        const from = ex.entry;
        const homeText = phonesBetween(ex.home + from, ex.home + ex.length);
        const destText = phonesBetween(ex.dest + from, ex.dest + ex.length);
        const homeCost = anchorFitCost(homeText, ex.phones);
        const destCost = anchorFitCost(destText, ex.phones);
        // Exact copies tie. A one-word variant pays that word, so the copy that was heard stays cheaper.
        if (homeCost === null || destCost === null || homeCost > destCost)
            return null;
        const end = ex.home + ex.length - 1;
        const event = {
            type: "position",
            v: EVENT_SCHEMA_VERSION,
            timeMs: lastFrame * (frameMs ?? 0),
            referenceVersion: index.version,
            expected: expectedFor(ref(ex.home)),
            observed: [{ word: ref(end), span: { start: ref(ex.home), end: ref(end) }, confidence: 1, cost: 0, per: 0 }],
            state: "locked",
            relocated: { from: ref(ex.dest), to: ref(ex.home) },
        };
        return emit(event, (fromState) => quietTrace(fromState, "locked"));
    };
    const takeJump = (fromWi, m) => {
        const closing = finishExcursion(firstWord(m));
        if (closing) {
            excursion = null;
            return closing;
        }
        beginExcursion(fromWi, m);
        return null;
    };
    /**
     * While the lock sits in a slot-differing span, score heard phones against each member's next word. The current
     * copy wins when its own continuation fits. Another copy wins only when the heard word fits that continuation and
     * beats every other member by the commit margin. Held slot accusations then follow that copy.
     */
    const considerTwin = (p, pos) => {
        const wi = index.wordAt(Math.max(0, pos.offset - 1));
        const outside = longestSpanAt(allSpans, wi) === null;
        if (!twin && !arm)
            return null;
        if (!twin) {
            if (outside) {
                arm = false;
                return null;
            }
            const span = longestSpanAt(allSpans, wi);
            if (!span || twinSettled.has(spanId(span)))
                return null;
            const memberStart = span.starts.find((st) => wi >= st && wi < st + span.length);
            if (memberStart === undefined)
                return null;
            const endWi = memberStart + span.length;
            if (endWi >= index.words.length)
                return null;
            twin = { span, memberStart, endPhone: index.words[endWi].start, buf: "" };
        }
        // A clean phone still inside the span belongs to the shared text, not to the continuation.
        if (pos.offset <= twin.endPhone && pos.stepCost < 1)
            twin.buf = "";
        else {
            twin.buf += p;
            if (twin.buf.length > 96)
                twin.buf = twin.buf.slice(-96);
        }
        const span = twin.span;
        const candidates = span.starts.map((st) => {
            const w = spoken(st + span.length);
            const word = index.words[w];
            return { id: st, phonemes: word ? index.phonemes.slice(word.start, word.end) : "" };
        });
        const pick = continuationDecision(twin.buf, candidates, twin.memberStart, (n) => commitMargin(n, minSeparation, separationScale), maxCost);
        // The continuation settled the copy. A later global return must not rebind it again.
        if (pick)
            excursion = null;
        // Past the first continuation word with no unique other copy: keep the locked one and let the window move on.
        // The continuation word itself sits outside the span; the open span still gets to judge it.
        if (!pick && wi < twin.memberStart + twin.span.length + 4)
            return null;
        if (!pick) {
            const fromWi = twin.memberStart;
            twinSettled.add(spanId(twin.span));
            twin = null;
            if (outside)
                arm = false;
            const word = ref(wi);
            emittedSinceLock = true;
            return emit({
                type: "position",
                v: EVENT_SCHEMA_VERSION,
                timeMs: lastFrame * (frameMs ?? 0),
                referenceVersion: index.version,
                expected: expectedFor(word),
                observed: [{ word, span: { start: ref(index.wordAt(pos.origin)), end: word }, confidence: 1, cost: pos.recentCost, per: 0 }],
                state: "locked",
                relocated: { from: ref(fromWi), to: ref(fromWi) },
            }, (from) => quietTrace(from, "locked"));
        }
        const fromWi = twin.memberStart;
        const toWi = pick.id;
        twinSettled.add(spanId(span));
        twin = null;
        if (outside)
            arm = false;
        const at = toWi === fromWi ? wi : spoken(toWi + span.length);
        const origin = toWi === fromWi ? index.wordAt(pos.origin) : toWi;
        const word = ref(at);
        const event = {
            type: "position",
            v: EVENT_SCHEMA_VERSION,
            timeMs: lastFrame * (frameMs ?? 0),
            referenceVersion: index.version,
            expected: expectedFor(word),
            observed: [{
                    word,
                    span: { start: ref(origin), end: word },
                    confidence: 1,
                    cost: pos.recentCost,
                    per: 0,
                }],
            state: "locked",
            relocated: { from: ref(fromWi), to: ref(toWi) },
        };
        emittedSinceLock = true;
        if (toWi !== fromWi) {
            const dest = index.words[at];
            if (!dest)
                return null;
            stepCosts.length = 0;
            startLocal({ offset: dest.end, length: 0, cost: 0, per: 0, votes: 0, path: [] });
        }
        return emit(event, (from) => quietTrace(from, "locked"));
    };
    /** Word `wi` is its ayah's first spoken word. */
    const opensAyah = (wi) => spoken(ayahStartOf(wi)) === wi;
    /** refinements.consonantConfirm: the consonants of word `wi`, a doubled one once (as the local search counts them). */
    const consonantsOf = (wi) => {
        const w = index.words[wi];
        let n = 0;
        for (let k = w.start; k < w.end; k++)
            if (CONSONANTS.has(index.phonemes[k]) && (k === w.start || index.phonemes[k - 1] !== index.phonemes[k]))
                n++;
        return n;
    };
    /**
     * refinements.consonantConfirm: the run's word `wi`, entered on weak evidence, has fewer than `CONFIRM_CONSONANTS` of
     * its consonants heard as written, and what was heard of it fits another word's opening as well (`fitsElsewhere`).
     */
    const unconfirmed = (wi, pos) => consonantConfirm && weakEntry && pos.consonantMatches < Math.min(CONFIRM_CONSONANTS, consonantsOf(wi)) && wordHeard.word === wi &&
        fitsElsewhere(wi, wordHeard.heard, false);
    /**
     * refinements.rivalHold: what was heard in word `wi`, not all as written, fits another word's opening in the window
     * as well (`fitsElsewhere`), and fewer than `RIVAL_MATCHES` of its phonemes (all of a shorter word's) were heard as
     * written.
     */
    const contested = (wi, pos) => rivalHold && pos.wordMatches < Math.min(RIVAL_MATCHES, index.words[wi].end - index.words[wi].start) && wordHeard.word === wi &&
        fitsElsewhere(wi, wordHeard.heard, true);
    /** The local search's position as an event, or null when its word and run start haven't changed. */
    const localEvent = (shortlist) => {
        const pos = local.position();
        const at = index.wordAt(pos.offset - 1);
        // refinements.declaredStart: while the take's speech may still be another ayah's opening, the declared opening's
        // words show only as far as every rival in play shares them.
        const shown = Math.min(at, openingContest ? openingContest.shows : Infinity);
        const word = ref(shown);
        const length = pos.offset - pos.origin;
        const per = length ? pos.edits / length : 0;
        const confidence = Math.max(0, 1 - per / maxPer) * Math.max(0, 1 - pos.recentCost / maxCost);
        const candidate = { word, span: { start: ref(index.wordAt(pos.origin)), end: word }, confidence, cost: pos.recentCost, per };
        const prev = last.observed[0];
        if (last.state === "locked" && JSON.stringify([prev.word, prev.span.start]) === JSON.stringify([word, candidate.span.start]))
            return null;
        const newRun = JSON.stringify(prev.span.start) !== JSON.stringify(candidate.span.start);
        // A weak local search jumps around chasing evidence that may belong elsewhere; only its current run may advance. So
        // too while near rivals hold the take's opening contest open (refinements.declaredMove): the speech is one of theirs.
        if ((weak || openingContest?.held) && newRun)
            return null;
        // A skip or restart shows once its landing fits: at a jump's onset, local skips chase audio that belongs elsewhere.
        if (newRun && stepCosts.length >= CONFIRM && stepCosts.slice(-CONFIRM).reduce((a, b) => a + b, 0) / CONFIRM > CONFIRM_COST)
            return null;
        if (at !== runWord) {
            runWord = at;
            // refinements.consonantConfirm: one of the run's last `CONFIRM` phonemes, this word's first among them, was not
            // heard as written (or may be a breath).
            weakEntry = consonantConfirm && (breath || pos.stepCost > 0 || stepCosts.some((c) => c > 0));
        }
        const later = !newRun && last.state === "locked" && shown === at && refOrder(word, prev.word) > 0;
        let observed = candidate;
        // refinements.consonantConfirm, refinements.rivalHold: a later word of the run that is not an ayah's first word
        // waits for its own evidence while the search is still inside it. Meanwhile the word before it, if the run has gone
        // past it without showing it and heard it as a visit counts a word read (`ADVANCE_MATCHES`), shows on its own: no
        // word that was heard is kept dark, and none shows with the next one. A word the path left out whole stays dark.
        if (later && !opensAyah(at) && pos.offset < index.words[at].end && (unconfirmed(at, pos) || contested(at, pos))) {
            const before = spokenStep(at, -1);
            if (before < 0 || refOrder(ref(before), prev.word) <= 0)
                return null;
            if (pos.previousMatches < Math.min(ADVANCE_MATCHES, index.words[before].end - index.words[before].start))
                return null;
            observed = { ...candidate, word: ref(before), span: { ...candidate.span, end: ref(before) } };
        }
        const event = {
            type: "position",
            v: EVENT_SCHEMA_VERSION,
            timeMs: lastFrame * (frameMs ?? 0),
            referenceVersion: index.version,
            expected: expectedFor(observed.word),
            observed: [observed],
            state: "locked",
        };
        emittedSinceLock = true;
        return emit(event, (from) => quietTrace(from, "locked", shortlist));
    };
    /**
     * Global search over the latest phonemes, until it locks somewhere. While `holding`, the anchor stays locked:
     * non-locked assessments are not emitted. A lock off the anchor emits `lost` and then the new place; a lock on
     * the same passage emits only that lock, so tokens heard in the gap stay in the checker's window.
     */
    const reacquire = () => {
        keepLast(WINDOW);
        if (phraseList.length)
            collapseRepeat();
        const a = assessOutsidePhrases();
        // After a basmala ends a surah, the next surah is the expected continuation: its opening on top is enough.
        // Al-Fatiha excepted: in prayer any surah follows it.
        if (!a.lock && afterBasmala && afterBasmala.from.surah !== 1 && a.top) {
            const first = index.words[firstWord(a.top)];
            if (first.surah === afterBasmala.from.surah + 1 && first.ayah === 1) {
                a.lock = a.top;
                const c = toCandidate(a.top, a.event.observed[0]?.confidence ?? 0);
                a.event = { ...a.event, state: "locked", observed: [c], expected: c.word };
            }
        }
        if (a.lock) {
            const anchorWord = holding?.observed[0]?.word;
            const dest = a.event.observed[0]?.word;
            const release = !!(holding && anchorWord && dest && !nearWord(anchorWord, dest));
            const anchorWi = anchorWord ? index.words.findIndex((w) => w.surah === anchorWord.surah && w.ayah === anchorWord.ayah && w.word === anchorWord.word) : -1;
            // A lookalike of the anchor plus one inserted word has not earned the move. Keep searching.
            if (!(release && anchorWi >= 0 && !relocationCommits(a.lock, anchorWi))) {
                if (memorization && afterBasmala) {
                    const first = index.words[firstWord(a.lock)];
                    if (!(first.surah === afterBasmala.from.surah + 1 && first.ayah === 1))
                        frozen ??= steady;
                }
                afterBasmala = null;
                const released = release ? [lostEvent(a.event.timeMs, (from) => quietTrace(from, "lost"))] : [];
                const fromWi = anchorWi >= 0 ? anchorWi : -1;
                const rebind = fromWi >= 0 ? takeJump(fromWi, a.lock) : null;
                startLocal(a.lock);
                return [...released, ...(rebind ? [rebind] : []), emit({ ...a.event, expected: expectedFor(a.event.observed[0].word) }, a.trace)];
            }
        }
        // Between surahs the last position stays on screen, unless nothing locks for a while.
        if (afterBasmala && ++afterBasmala.held < WINDOW)
            return [];
        // Junk that fits nowhere would otherwise favour passages with text before the recited phrase to absorb it.
        if (a.event.state === "lost")
            keepLast(LOOKBACK);
        if (holding) {
            const event = { ...holding, timeMs: lastFrame * (frameMs ?? 0) };
            return unchanged(event) ? [] : [emit(event, (from) => quietTrace(from, "locked"))];
        }
        const event = { ...a.event, expected: expectedWhileLost() };
        return unchanged(event) ? [] : [emit(event, a.trace)];
    };
    /**
     * Phoneme by phoneme after the first lock. Local tracking emits one event per change of word or run start. When its
     * fit degrades, global search over the latest phonemes runs alongside: a distant global lock that holds for
     * `jumpPhonemes` commits a jump, and nothing fitting anywhere for long enough holds the anchor while the search
     * continues. `lost` is emitted when that search locks off the anchor, or when the session ends still there.
     */
    const follow = (evidence) => {
        const events = [];
        for (const ph of evidence.phonemes) {
            const onset = heardEnd >= 0 && isPause(heardEnd, ph.start);
            observe(ph);
            // refinements.declaredMove: after a move, the first onset after a pause is judged again against the declared
            // opening and its rivals (`rejudge`); so is the onset after a pause while near rivals hold the contest open.
            if (onset && (rejudge === "after" || (openingContest?.held && declaredMove))) {
                if (openingContest?.held)
                    openingContest = null;
                rejudge = "on";
                opening = "";
                openingFrames = [];
                onsets = [];
                onsetFits = [];
                openingEnd = -1;
            }
            // refinements.declaredStart: the reciter started another ayah that opens like the declared one: the lock on the
            // declared opening is let go, and global search finds where they are; or, when that ayah is near the passage
            // (refinements.declaredMove), the lock moves there on the speech since the onset.
            if (openingContest) {
                const contest = openingContest;
                const rival = hearContest(ph);
                if (rival !== null) {
                    local = null;
                    weak = false;
                    pending = null;
                    reacquiring = true;
                    const moved = rival >= 0 ? rivalLock(rival, contest) : null;
                    if (moved) {
                        events.push(moved);
                        continue;
                    }
                }
            }
            if (rejudge === "on" && local) {
                const moved = rejudgeOnset(ph);
                if (moved) {
                    events.push(moved);
                    continue;
                }
            }
            if (!local) {
                const heardPhrase = hear(ph.p, null, NaN);
                if (heardPhrase) {
                    forget();
                    dropLast(heardPhrase.length);
                    if (heardPhrase.name === "basmala")
                        surahStart = true;
                    if (heardPhrase.name === "takbir")
                        fatihaNext = true;
                    continue;
                }
                events.push(...reacquire());
                continue;
            }
            const before = local.save();
            local.step(ph.p);
            if (consonantConfirm || rivalHold) {
                const w = index.wordAt(Math.max(0, local.position().offset - 1));
                wordHeard = w === wordHeard.word ? { word: w, heard: wordHeard.heard + ph.p } : { word: w, heard: ph.p };
            }
            stepCosts.push(local.position().stepCost);
            if (stepCosts.length > CONFIRM)
                stepCosts.shift();
            const heardPhrase = hear(ph.p, before, local.position().stepCost);
            if (heardPhrase) {
                const from = heardCost.length - heardPhrase.length;
                const cost = heardCost.slice(from).reduce((a, b) => a + b, 0) / heardPhrase.length;
                if (cost >= PHRASE_LOCAL_COST) {
                    // Not Quran text where we are: rewind the local search to before the phrase, as if it was never heard.
                    if (heardPhrase.name === "basmala") {
                        // A surah starts, not necessarily the next one: hand over to global search, favouring openings.
                        afterBasmala = { from: last.observed[0].word, held: 0 };
                        if (memorization)
                            steady = last.expected;
                        local = null;
                        reacquiring = true;
                        surahStart = true;
                        forget();
                        keepLast(0);
                        continue;
                    }
                    local.restore(heardState[from]);
                    wordHeard = { word: -1, heard: "" };
                    if (heardPhrase.name === "takbir")
                        fatihaNext = true;
                    afterPhrase = true;
                    forget();
                    // The phrase is a boundary: global search restarts after it.
                    keepLast(0);
                    const e = localEvent([]);
                    if (e)
                        events.push(e);
                    continue;
                }
            }
            const pos = local.position();
            const relocated = considerTwin(ph.p, pos);
            if (relocated) {
                events.push(relocated);
                continue;
            }
            if (!weak && pos.recentCost > WEAK_COST) {
                weak = true;
                steady = expectedHistory[0] ?? last.expected;
            }
            else if (weak && pos.recentCost <= WEAK_COST) {
                weak = false;
                pending = null;
                afterPhrase = false;
            }
            let shortlist = [];
            if (!weak)
                keepLast(LOOKBACK);
            else {
                keepLast(WINDOW);
                const a = assessOutsidePhrases();
                if (options.trace)
                    shortlist = a.trace(null).shortlist;
                if (a.lock && !near(a.lock, pos.offset)) {
                    pending = { m: a.lock, held: pending && sameLocation(pending.m, a.lock) ? pending.held + 1 : 1 };
                }
                else
                    pending = null;
                if (pending && pending.held >= (afterPhrase ? 1 : jumpPhonemes) && relocationCommits(pending.m, index.wordAt(Math.max(0, pos.offset - 1)))) {
                    if (memorization)
                        frozen ??= steady;
                    const fromWi = index.wordAt(Math.max(0, pos.offset - 1));
                    const rebind = takeJump(fromWi, pending.m);
                    if (rebind)
                        events.push(rebind);
                    startLocal(pending.m);
                }
                else if (!pending && a.event.state === "lost" && pos.recentCost > maxCost && observed.length >= LOST_AFTER) {
                    // Nothing has committed elsewhere. Keep this anchor until the search locks off it, or the session ends.
                    events.push(beginHold());
                    continue;
                }
            }
            const e = localEvent(shortlist);
            if (e)
                events.push(e);
            expectedHistory.push(last.expected);
            if (expectedHistory.length > WEAK_LAG)
                expectedHistory.shift();
        }
        return events;
    };
    /**
     * Trim older phonemes and their posterior rows before evaluation.
     */
    const trimHistory = () => {
        if (phraseCut) {
            if (!everLocked)
                onsetCut += phraseCut;
            keepLast(observed.length - phraseCut);
            phraseCut = 0;
        }
        if (basmalaHeard)
            surahStart = true;
        if (takbirHeard)
            fatihaNext = true;
        const keep = last?.state === "lost" ? LOOKBACK : MAX_HISTORY;
        if (observed.length <= keep)
            return;
        keepLast(keep);
        if (observedFrames.length)
            posteriors?.dropBefore(observedFrames[0].start);
    };
    /**
     * Leading junk (a takbir, a cough) costs every candidate the same insertions, which can hold a stream in
     * `acquiring` long after the recitation itself is clear. So when the history doesn't lock, try its latest phonemes.
     */
    const evaluateSuffix = (fresh) => {
        const keep = Math.max(WINDOW, fresh);
        if (observed.length <= keep)
            return [];
        const saved = { observed, observedConf, frames: [...observedFrames] };
        keepLast(keep);
        const a = assessOutsidePhrases();
        if (a.lock) {
            lockedOn = a.lock;
            if (!everLocked && longestSpanAt(allSpans, lastWord(a.lock)) !== null)
                arm = true;
            return [emit(a.event, a.trace)];
        }
        observed = saved.observed;
        observedConf = saved.observedConf;
        observedFrames.splice(0, observedFrames.length, ...saved.frames);
        return [];
    };
    /** One acquisition step: a push's phonemes, or one `acquireMs` cell's, searched globally. */
    const acquire = (phonemes) => {
        trimHistory();
        for (const ph of phonemes) {
            observe(ph);
            const heardPhrase = hear(ph.p, null, NaN);
            if (heardPhrase) {
                forget();
                phraseCut = observed.length;
                basmalaHeard ||= heardPhrase.name === "basmala";
                takbirHeard ||= heardPhrase.name === "takbir";
            }
        }
        if (pushes++ > 0 && phraseList.length)
            collapseRepeat();
        const events = evaluate(false);
        if (!lockedOn)
            events.push(...evaluateSuffix(phonemes.length));
        if (lockedOn) {
            lockEvent = events.at(-1);
            startLocal(lockedOn);
            posteriors = null;
        }
        return events;
    };
    const endLocal = () => {
        const timeMs = lastFrame * (frameMs ?? 0);
        // The search never committed. The anchor was held; give it up now.
        if (holding) {
            holding = null;
            return [lostEvent(timeMs, (from) => quietTrace(from, "lost"))];
        }
        // Nothing followed the lock: its event, with the global search's trace, is still the answer.
        if (local && !emittedSinceLock) {
            const e = { ...settled(lockEvent), timeMs };
            return [e.trace ? { ...e, trace: { ...e.trace, transition: { from: "locked", to: "locked" } } } : e];
        }
        const final = { ...settled(last), timeMs };
        return [options.trace ? { ...final, trace: quietTrace(final.state, final.state) } : final];
    };
    /** Phonemes of the current acquisition cell, held until a phoneme from a later cell shows the cell is complete. */
    let cell = [];
    let cellAt = 0;
    /** refinements.declaredStart: phoneme offset of the declared passage's first word, or -1 when the rule does not apply. */
    const declaredOffset = (() => {
        const p = options.passage?.from;
        if (!declaredStart || !p)
            return -1;
        const w = index.words.find((x) => x.surah === p.surah && x.ayah === p.ayah && x.word === p.word);
        return w && w.end > w.start ? w.start : -1;
    })();
    /** Phrases a reciter may say before the passage; a passage that opens al-Fatiha opens with the basmala itself. */
    const openingPhrases = declaredOffset === fatihaAyah1 ? phraseList.filter((ph) => ph.name !== "basmala") : phraseList;
    /** The longest of those phrases: a finished phrase can set at most this much speech aside. */
    const longestPhrase = Math.max(0, ...openingPhrases.map((ph) => ph.p.length));
    /** refinements.declaredStart: the opening of the declared passage's first ayah, which is no rival of its own. */
    const declaredAyah = (() => {
        const p = options.passage?.from;
        if (declaredOffset < 0 || !p)
            return -1;
        return index.words.find((x) => x.surah === p.surah && x.ayah === p.ayah && x.end > x.start)?.start ?? -1;
    })();
    /** refinements.declaredStart: the declared opening's first spoken word, or -1. */
    const declaredFirst = declaredOffset < 0 ? -1 : index.wordAt(declaredOffset);
    /**
     * refinements.declaredStart: the phonemes the declared opening locks on (`DECLARED_MIN`, or its whole first word when
     * that is shorter, never fewer than `CONFIRM`).
     */
    const declaredFloor = declaredFirst < 0 ? DECLARED_MIN
        : Math.max(CONFIRM, Math.min(DECLARED_MIN, index.words[declaredFirst].end - index.words[declaredFirst].start));
    /**
     * refinements.declaredStart: after a lock on the declared opening while rivals are in play (`contestLimit`), the fits
     * and the speech since its onset, grown with each phoneme heard; null otherwise. While it lasts, the declared
     * opening's words show only as far as every rival in play shares them (`shows`). It ends when no rival is in play
     * (the declared opening was said), when the speech has fitted both as far as a fit reads (`FIT_REACH`: the same
     * text, and the order the reciter was asked for decides), or when another lock is made. When the speech no longer
     * fits the declared opening as a landing must, or a rival fits it better by an edit, the reciter started that other
     * ayah: the lock is let go and the tracker's search finds them, as after any wrong lock.
     */
    let openingContest = null;
    /**
     * refinements.declaredMove: after a move, `"after"` until the first onset after a pause, `"on"` while that onset is
     * judged again (`rejudgeOnset`); null otherwise.
     */
    let rejudge = null;
    /** refinements.declaredMove: the run the last move started, from its first word to the word it locked on. */
    let moved = { start: -1, word: -1 };
    /**
     * refinements.declaredStart: the take's opening contest hears phoneme `ph`. Null while the lock holds; when it is to be
     * let go, the offset of the rival opening the reciter is saying, if the lock is to move there (`declaredMove`: a
     * rival near the passage, `nearDeclared`), else -1: global search finds them.
     */
    const hearContest = (ph) => {
        const c = openingContest;
        c.text += ph.p;
        for (let i = 0; i < ph.p.length; i++)
            c.frames.push({ start: ph.start, end: ph.end, conf: ph.conf });
        const n = c.text.length;
        const grow = (fit, bar = Infinity) => {
            for (let cost = fit.cost(); fit.heard < n; cost = fit.cost()) {
                if (cost === null || cost >= bar)
                    return cost;
                fit.push(c.text[fit.heard]);
            }
            return fit.cost();
        };
        const cost = grow(c.fits.declared);
        const fails = cost === null || cost / UNIT / n > CONFIRM_COST;
        // With declaredMove, a declared opening that no longer fits still yields to a near rival that fits as a landing must.
        const rival = !fails ? rivalAhead(c.fits, grow, cost, c.text)
            : declaredMove ? rivalAhead(c.fits, grow, Math.min(cost ?? Infinity, CONFIRM_COST * UNIT * n + minSeparation * UNIT), c.text) : -1;
        // Near rivals that fit alike: the contest stays open, the declared words shown as far as they all share them.
        c.held = rival === HELD;
        if (c.held)
            return null;
        if (fails || rival >= 0) {
            openingContest = null;
            return declaredMove && rival >= 0 && nearDeclared(rival) ? rival : -1;
        }
        const shared = n >= FIT_REACH ? Infinity : contestLimit(c.fits, grow, cost, c.text, -1);
        if (shared === Infinity)
            openingContest = null;
        else
            c.shows = Math.max(c.shows, declaredWord(shared - 1));
        return null;
    };
    /** The reference span a fit of an opening at `offset` reads (as `fitAt`). */
    const reachEnd = (offset) => Math.min(index.phonemes.length, offset + FIT_REACH);
    /**
     * refinements.declaredStart: a word as written, without the marks the mushaf's orthography adds to it (the tatweel,
     * the madd sign, the small high and low letters and the pause signs), with the dagger alif written as an alif: so
     * تَبَٰرَكَ and تَبَارَكَ, or ٱلَّذِىٓ before a hamza and ٱلَّذِى, are one word. An index without the text compares
     * phonemes alone.
     */
    const writtenAs = (wi) => index.wordText?.[wi]?.replace(/[\u0640\u0653\u06D6-\u06ED]/g, "").replace(/\u0670/g, "\u0627");
    const soundsOf = (wi) => index.phonemes.slice(index.words[wi].start, index.words[wi].end);
    /** refinements.declaredStart: how many of the declared opening's first words each rival opening shares, by offset. */
    const sharedWords = new Map();
    /**
     * refinements.declaredStart: how many of the declared opening's first spoken words the ayah opening at `offset`
     * shares with it, as far as a fit reads (`FIT_REACH`): word for word, the same word as written (`writtenAs`) or the
     * same sounds; or the same sounds split into other words, ending together at a word's end (وَإِن مَّا and وَإِمَّا).
     * 0 when their first words differ.
     */
    const sharedWith = (offset) => {
        let n = sharedWords.get(offset);
        if (n !== undefined)
            return n;
        const reach = reachEnd(declaredOffset);
        n = 0;
        for (let a = declaredFirst, b = index.wordAt(offset); a >= 0 && b >= 0 && index.words[a].start < reach; a = spokenStep(a, 1), b = spokenStep(b, 1)) {
            const text = writtenAs(a);
            if ((text === undefined || text !== writtenAs(b)) && soundsOf(a) !== soundsOf(b))
                break;
            n++;
        }
        let ours = "";
        let theirs = "";
        for (let a = declaredFirst, b = index.wordAt(offset), k = 0; a >= 0 && index.words[a].start < reach;) {
            if (ours.length <= theirs.length) {
                ours += soundsOf(a);
                a = spokenStep(a, 1);
                k++;
            }
            else if (b >= 0) {
                theirs += soundsOf(b);
                b = spokenStep(b, 1);
            }
            else
                break;
            const length = Math.min(ours.length, theirs.length);
            if (ours.slice(0, length) !== theirs.slice(0, length))
                break;
            if (ours.length === theirs.length)
                n = Math.max(n, k);
        }
        sharedWords.set(offset, n);
        return n;
    };
    /** refinements.declaredStart: the declared opening's spoken word `k` words after its first (its first for k <= 0). */
    const declaredWord = (k) => {
        let wi = declaredFirst;
        for (let i = 0; i < k && spokenStep(wi, 1) >= 0; i++)
            wi = spokenStep(wi, 1);
        return wi;
    };
    /**
     * refinements.declaredStart: the fewest of the declared opening's words that a rival in play shares with it
     * (`sharedWith`), or Infinity when no rival is in play. A rival is in play while its fit of an onset's speech `text`
     * is less than `DISTINCT` worse than the declared opening's fit (cost `cost`), or better. Every ayah's opening in the
     * mushaf is a rival (`ayahOpenings`): `fitBounds` finds the ones whose fit of the speech may come within the bar,
     * cheapest first, and each that shares fewer words than the fewest so far is then fitted as the declared opening is.
     * It stops at the first one in play that shares `floor` words or fewer. With `declaredLeadIn`, every word of the
     * lead-in tail inside its ayah (`leadStarts`) is a rival too, fitted from its first phoneme as an opening is, that
     * shares no word: the declared ayah is the one next in order only to an ayah that opens alike, while a reciter who
     * leads in says the tail's words first.
     *
     * Half an edit, not the commit margin global search needs for its own lock (30/n edits, six at the five phonemes a
     * declared lock needs at least): the passage is declared, so its opening needs only to fit the speech better than any
     * other ayah the reciter may be starting at, not to stand out from the whole Qur'an. A fit's cost only grows as it
     * hears more, so a rival whose fit of part of the speech already reaches the bar is grown no further.
     */
    const contestLimit = (fits, grow, cost, text, floor) => {
        const bar = cost + DISTINCT;
        let fewest = Infinity;
        const inPlay = (start, shared) => {
            if (start === declaredAyah || shared >= fewest)
                return false;
            const rival = grow(rivalFit(fits, start), bar);
            if (rival === null || rival >= bar)
                return false;
            fewest = shared;
            return fewest <= floor;
        };
        for (const { start } of fitBounds(index.phonemes, ayahOpenings(index), reachEnd, text, bar))
            if (inPlay(start, sharedWith(start)))
                return fewest;
        for (const start of leadStarts)
            if (inPlay(start, 0))
                return fewest;
        return fewest;
    };
    /** refinements.declaredStart: an onset's fit of the rival opening at `start`, made the first time it is sought. */
    const rivalFit = (fits, start) => {
        let fit = fits.rivals.get(start);
        if (!fit)
            fits.rivals.set(start, (fit = growingFit(index.phonemes, start, reachEnd(start))));
        return fit;
    };
    /**
     * refinements.declaredStart: the lead-in tail: the declared ayah's spoken words before the declared word, and every
     * spoken word of the `LEAD_AYAHS` ayahs before it, as word indices (`from` to the declared word), or null. A reciter
     * may begin a little before the passage, reading into it.
     */
    const leadTail = (() => {
        if (declaredFirst < 0)
            return null;
        const d = index.words[declaredFirst];
        let from = declaredFirst;
        let ayahs = 0;
        let ayah = `${d.surah}:${d.ayah}`;
        for (let wi = declaredFirst - 1; wi >= 0; wi--) {
            const w = index.words[wi];
            if (w.end <= w.start)
                continue;
            const at = `${w.surah}:${w.ayah}`;
            if (at !== ayah && ++ayahs > LEAD_AYAHS)
                break;
            ayah = at;
            from = wi;
        }
        return { from, to: declaredFirst };
    })();
    /**
     * refinements.declaredLeadIn: the first phoneme of every word of the lead-in tail (`leadTail`) inside its ayah: rivals
     * of the declared opening besides the ayah openings, which are rivals already.
     */
    const leadStarts = [];
    if (declaredLeadIn && leadTail) {
        for (let wi = leadTail.from; wi < leadTail.to; wi++)
            if (index.words[wi].end > index.words[wi].start && !opensAyah(wi))
                leadStarts.push(index.words[wi].start);
    }
    /**
     * refinements.declaredMove: the last word of the passage's surroundings: `NEAR_AYAHS` ayahs past the passage's last
     * ayah, in its surah.
     */
    const nearEnd = (() => {
        const to = options.passage?.to;
        if (!declaredMove || !to)
            return -1;
        let end = index.words.findIndex((w) => w.surah === to.surah && w.ayah === to.ayah && w.word === to.word);
        if (end < 0)
            return -1;
        while (end + 1 < index.words.length && index.words[end + 1].surah === to.surah && index.words[end + 1].ayah <= to.ayah + NEAR_AYAHS)
            end++;
        return end;
    })();
    /**
     * refinements.declaredMove: the rival opening at phoneme offset `offset` is near the passage: from the lead-in tail
     * (`leadTail`) to `NEAR_AYAHS` ayahs past the passage's end (`nearEnd`).
     */
    const nearDeclared = (offset) => {
        const wi = index.wordAt(offset);
        return !!leadTail && wi >= leadTail.from && wi <= nearEnd;
    };
    /**
     * refinements.declaredStart: another ayah's opening (or, with `declaredLeadIn`, a word of the lead-in tail) fits the
     * onset's speech `text` better than the declared opening's fit (`cost`) by at least an edit: the reciter is saying
     * that ayah. Gives its offset, or -1 for none. With `declaredMove`, a rival near the passage (`nearDeclared`) when
     * there is one, once it stands apart: the one near rival within `DISTINCT` of the best. While two or more fit alike,
     * the speech has not told them apart, and the order of the mushaf does not tell which one the reciter is saying (a
     * lead-in from before the passage, or a later start, opens alike): `HELD`, the contest stays open. Past what a fit
     * reads (`FIT_REACH`), the last before the declared ayah, else the first after it.
     */
    const rivalAhead = (fits, grow, cost, text) => {
        const bar = cost - minSeparation * UNIT;
        if (bar <= 0)
            return -1;
        let found = -1;
        const near = [];
        const ahead = (start) => {
            if (start === declaredAyah)
                return false;
            const rival = grow(rivalFit(fits, start), bar);
            if (rival === null || rival >= bar)
                return false;
            if (!declaredMove)
                return true;
            if (found < 0)
                found = start;
            if (nearDeclared(start))
                near.push({ start, cost: rival });
            return false;
        };
        for (const { start } of fitBounds(index.phonemes, ayahOpenings(index), reachEnd, text, bar))
            if (ahead(start))
                return start;
        for (const start of leadStarts)
            if (ahead(start))
                return start;
        if (!near.length)
            return found;
        const best = Math.min(...near.map((r) => r.cost));
        const alike = near.filter((r) => r.cost < best + DISTINCT).map((r) => r.start);
        if (alike.length === 1)
            return alike[0];
        if (text.length < FIT_REACH)
            return HELD;
        const before = alike.filter((start) => start < declaredOffset);
        return before.length ? Math.max(...before) : Math.min(...alike);
    };
    /**
     * refinements.declaredStart: phonemes heard before the first lock, from the oldest onset that can still fit the opening,
     * with their frames; and where each onset (the take's first phoneme, or the first after a pause) begins in them.
     */
    let opening = "";
    let openingFrames = [];
    let onsets = [];
    let onsetFits = [];
    /** The end frame of the latest phoneme heard before the first lock, for the pause test. */
    let openingEnd = -1;
    /** Fits the declared opening from its first phoneme, strictly, with the speech `text`. */
    const fitAt = (offset, text) => alignSubstring(index.phonemes, offset, reachEnd(offset), text, (o) => o === offset, { strictStart: true });
    /**
     * refinements.declaredStart: the declared opening, once the speech from some onset (leading phrases set aside) fits it from
     * its first phoneme as a landing must (`CONFIRM_COST` per phoneme), no phrase still being said fits it as well, and
     * every rival opening in play shares at least its first word (`contestLimit`). Onsets are tried oldest first: the
     * most speech that fits.
     */
    const declaredLock = () => {
        for (let k = 0; k < onsets.length; k++) {
            const said = opening.slice(onsets[k]);
            const cut = leadingPhrases(said, openingPhrases);
            const text = said.slice(cut);
            const n = text.length;
            if (n < declaredFloor || n > WINDOW)
                continue;
            // The onset's speech only grows while the leading phrases set aside stay the same.
            let fits = onsetFits[k];
            if (!fits || fits.cut !== cut) {
                fits = onsetFits[k] = {
                    cut, rivals: new Map(),
                    declared: growingFit(index.phonemes, declaredOffset, reachEnd(declaredOffset)),
                    phrases: openingPhrases.map((phrase) => growingFit(phrase.p, 0, phrase.p.length)),
                };
            }
            const grow = (fit, bar = Infinity) => {
                for (let c = fit.cost(); fit.heard < n; c = fit.cost()) {
                    if (c === null || c >= bar)
                        return c;
                    fit.push(text[fit.heard]);
                }
                return fit.cost();
            };
            // Speech said before a pause that does not fit the opening as a landing must (`DECLARED_MIN` phonemes or more) was
            // not the opening: if the reciter has begun it, they began after the pause, at an onset tried in its turn. Fitted
            // with it, that speech would count as insertions, and every rival within an edit of so poor a fit would be sought.
            if (k + 1 < onsets.length && fits.other === undefined) {
                const before = text.slice(0, Math.max(0, onsets[k + 1] - onsets[k] - cut));
                const lead = growingFit(index.phonemes, declaredOffset, reachEnd(declaredOffset));
                for (const p of before)
                    lead.push(p);
                const c = lead.cost();
                fits.other = before.length >= DECLARED_MIN && (c === null || c / UNIT / before.length > CONFIRM_COST);
            }
            if (fits.other)
                continue;
            const cost = grow(fits.declared);
            if (cost === null || cost / UNIT / n > CONFIRM_COST)
                continue;
            if (fits.phrases.some((fit) => {
                const b = grow(fit);
                return b !== null && b <= cost;
            }))
                continue;
            // The whole alignment, for the path a lock reports: only once the speech is about to lock.
            const a = fitAt(declaredOffset, text);
            if (!a || a.start !== declaredOffset || a.per > maxPer)
                continue;
            // A rival in play whose first word differs: the first word is not yet told apart.
            const shared = contestLimit(fits, grow, cost, text, 0);
            if (shared === 0)
                continue;
            const contest = shared === Infinity ? null
                : { fits, text, frames: openingFrames.slice(onsets[k] + cut), shows: declaredWord(shared - 1), lit: new Set(), held: false };
            return { m: { offset: a.start, length: a.end - a.start, cost: a.cost, per: a.per, votes: 0, path: a.path }, n, base: onsets[k] + cut, contest };
        }
        return null;
    };
    /**
     * refinements.declaredStart: one phoneme heard before the first lock. A pause before it opens a new onset. Onsets whose
     * speech (leading phrases set aside) can no longer fit within a window are dropped, with the speech before the
     * oldest one left, so the search before the first lock stays bounded however long the reciter speaks elsewhere.
     */
    const hearOpening = (ph) => {
        if (openingEnd < 0 || isPause(openingEnd, ph.start)) {
            onsets.push(opening.length);
            onsetFits.push(undefined);
        }
        openingEnd = ph.end;
        if (!onsets.length)
            return;
        opening += ph.p;
        for (let i = 0; i < ph.p.length; i++)
            openingFrames.push({ start: ph.start, end: ph.end, conf: ph.conf });
        while (onsets.length && opening.length - onsets[0] > WINDOW + longestPhrase) {
            onsets.shift();
            onsetFits.shift();
        }
        const keep = onsets[0] ?? opening.length;
        if (keep > 0) {
            opening = opening.slice(keep);
            openingFrames = openingFrames.slice(keep);
            onsets = onsets.map((o) => o - keep);
        }
    };
    /** refinements.declaredStart: lock on the declared opening, as an acquisition lock would, and hand over to local search. */
    const openingLock = ({ m, n, base, contest }, midTake = false) => {
        const heardAt = (j) => openingFrames[base + j];
        let word = lockWord(m, heardAt);
        // The phoneme that told the declared opening apart may be the first of its next word: the lock shows the word that
        // was heard, and the next one shows as the local search hears it, so each shows as it is said.
        if (word > declaredFirst && word === lastWord(m) && lockEntry(m, heardAt).matches < ADVANCE_MATCHES && spokenStep(word, -1) >= firstWord(m)) {
            word = spokenStep(word, -1);
        }
        const shown = contest ? Math.min(word, contest.shows) : word;
        const end = ref(shown);
        const cost = m.cost / UNIT / n;
        const confidence = Math.max(0, 1 - m.per / maxPer) * Math.max(0, 1 - cost / maxCost);
        const event = {
            type: "position",
            v: EVENT_SCHEMA_VERSION,
            timeMs: lastFrame * (frameMs ?? 0),
            referenceVersion: index.version,
            expected: expectedFor(end),
            observed: [{ word: end, span: { start: ref(firstWord(m)), end }, confidence, cost, per: m.per }],
            state: "locked",
        };
        if (longestSpanAt(allSpans, lastWord(m)) !== null)
            arm = true;
        hyps?.reset();
        const out = emit(event, (from) => quietTrace(from, "locked"));
        lockEvent = out;
        startLocal(m, heardAt);
        openingContest = contest;
        // What the lock put on the page, sent before the contest was the tracker's.
        if (contest)
            pageLit(contest, out);
        if (!midTake) {
            // The opening's phonemes never went through `observe`: the next phoneme's pause test is against the last of them.
            heardEnd = openingEnd;
            posteriors = null;
        }
        cell = [];
        opening = "";
        openingFrames = [];
        onsets = [];
        onsetFits = [];
        return out;
    };
    /**
     * refinements.declaredMove: the reciter is saying the rival opening at `offset`, near the passage, that the take's
     * opening `contest` let go for: lock there on the speech heard since the contest's onset, as `openingLock` locks the
     * declared opening, and hand over to local search. The lock names in `withdrawn` the declared words shown since the
     * declared lock that its run does not cover. Null when that speech does not fit the rival as a lock must: global
     * search finds the reciter, as after any wrong lock. The move withdraws only declared words the page showed, and the
     * first onset after a pause is judged again (`rejudgeOnset`).
     */
    const rivalLock = (offset, contest) => {
        const { text, frames } = contest;
        const a = fitAt(offset, text);
        if (!a || a.start !== offset || a.per > maxPer)
            return null;
        const m = { offset: a.start, length: a.end - a.start, cost: a.cost, per: a.per, votes: 0, path: a.path };
        const heardAt = (j) => frames[j];
        const word = lockWord(m, heardAt);
        const end = ref(word);
        const cost = m.cost / UNIT / text.length;
        const confidence = Math.max(0, 1 - m.per / maxPer) * Math.max(0, 1 - cost / maxCost);
        const withdrawn = [];
        for (const wi of [...contest.lit].sort((a, b) => a - b)) {
            if (wi >= firstWord(m) && wi <= word)
                continue;
            withdrawn.push(ref(wi));
        }
        const event = {
            type: "position",
            v: EVENT_SCHEMA_VERSION,
            timeMs: lastFrame * (frameMs ?? 0),
            referenceVersion: index.version,
            expected: expectedFor(end),
            observed: [{ word: end, span: { start: ref(firstWord(m)), end }, confidence, cost, per: m.per }],
            state: "locked",
            ...(withdrawn.length && { withdrawn }),
        };
        const out = emit(event, (from) => quietTrace(from, "locked"));
        lockEvent = out;
        // The speech heard is the rival's: none of it is a phrase to set aside from the run that reads it.
        forget();
        startLocal(m, heardAt);
        rejudge = "after";
        moved = { start: firstWord(m), word };
        return out;
    };
    /**
     * refinements.declaredMove: a move is made on one onset's speech, so the first onset after a pause that follows it is
     * judged again against the declared opening and its rivals, as the take's first is (`hearOpening`, `declaredLock`),
     * while the local search goes on from the move. When the declared opening locks on that onset, the run shown does not
     * already cover its first word, and the run the move started has not read on in order into that speech (an ayah the
     * same as the declared one may follow the moved-to one: 109:5 after 109:4, with 109:3 declared), the lock goes there
     * (`openingLock`): the reciter's run lights the declared ayah from its first word. The look ends with that lock, with
     * any other, or once the onset's speech is longer than a lock reads (`WINDOW`).
     */
    const rejudgeOnset = (ph) => {
        hearOpening(ph);
        const lock = declaredLock();
        if (!lock && opening.length <= WINDOW)
            return null;
        rejudge = null;
        const shown = last?.state === "locked" ? last.observed[0] : undefined;
        const covers = !!shown && wordOf(shown.span.start) <= declaredFirst && wordOf(shown.word) >= declaredFirst;
        const readOn = !!shown && wordOf(shown.span.start) === moved.start && wordOf(shown.word) > moved.word;
        if (lock && !covers && !readOn) {
            local = null;
            weak = false;
            pending = null;
            return openingLock(lock, true);
        }
        opening = "";
        openingFrames = [];
        onsets = [];
        onsetFits = [];
        return null;
    };
    /** refinements.declaredMove: the words a locked page `event` shows join the contest's (`OpeningContest.lit`). */
    function pageLit(contest, event) {
        const c = event.state === "locked" ? event.observed[0] : undefined;
        if (!c)
            return;
        for (let wi = wordOf(c.span.start); wi >= 0 && wi <= wordOf(c.word); wi = spokenStep(wi, 1))
            contest.lit.add(wi);
    }
    return {
        push: pushPhonemes,
        end: endTake,
    };
    function pushPhonemes(evidence) {
        validate(evidence);
        frameMs = evidence.frameMs;
        if (evidence.posteriors)
            withPosteriors = true;
        else
            decodedOnly = true;
        if (local || reacquiring)
            return follow(evidence);
        if (evidence.posteriors)
            (posteriors ??= new PosteriorFrames(index.tokens.size)).append(evidence.posteriors);
        const opens = declaredOffset >= 0 && !everLocked;
        const events = [];
        const phs = evidence.phonemes;
        // Phonemes in time order: the acquisition cells a phoneme closes are searched before the declared opening hears
        // it, so the events don't depend on how the caller chunks evidence.
        for (let i = 0; i < phs.length; i++) {
            if (options.acquireMs) {
                const at = Math.floor((phs[i].start * frameMs) / options.acquireMs);
                while (at > cellAt && !local) {
                    events.push(...acquire(cell));
                    cell = [];
                    cellAt++;
                }
                if (local)
                    return [...events, ...follow({ ...evidence, phonemes: phs.slice(i), posteriors: undefined })];
            }
            if (opens && !everLocked) {
                hearOpening(phs[i]);
                const lock = declaredLock();
                if (lock) {
                    lastFrame = Math.max(lastFrame, phs[i].end + 1);
                    const event = openingLock(lock);
                    return [...events, event, ...follow({ ...evidence, phonemes: phs.slice(i + 1), posteriors: undefined })];
                }
            }
            if (options.acquireMs)
                cell.push(phs[i]);
        }
        if (!options.acquireMs)
            return acquire(evidence.phonemes);
        const complete = evidence.decodedTo === undefined ? 0 : Math.floor((evidence.decodedTo * frameMs) / options.acquireMs);
        while (complete > cellAt && !local) {
            events.push(...acquire(cell));
            cell = [];
            cellAt++;
        }
        return events;
    }
    function endTake() {
        if (!local && !reacquiring) {
            const events = cell.length ? acquire(cell) : [];
            cell = [];
            return [...events, ...(local ? endLocal() : evaluate(true))];
        }
        return endLocal();
    }
}
Object.defineProperties(__e, { "MISFIT_MAX_COST": { enumerable: true, configurable: true, get: () => MISFIT_MAX_COST }, "COMMIT_MIN_SEPARATION": { enumerable: true, configurable: true, get: () => COMMIT_MIN_SEPARATION }, "COMMIT_SEPARATION_SCALE": { enumerable: true, configurable: true, get: () => COMMIT_SEPARATION_SCALE }, "commitMargin": { enumerable: true, configurable: true, get: () => commitMargin }, "anchorFitCost": { enumerable: true, configurable: true, get: () => anchorFitCost }, "issueDropFit": { enumerable: true, configurable: true, get: () => issueDropFit }, "insertionDropFit": { enumerable: true, configurable: true, get: () => insertionDropFit }, "relocationSupport": { enumerable: true, configurable: true, get: () => relocationSupport }, "trackerInput": { enumerable: true, configurable: true, get: () => trackerInput }, "TRACKER_ACQUIRE_MS": { enumerable: true, configurable: true, get: () => TRACKER_ACQUIRE_MS }, "createTracker": { enumerable: true, configurable: true, get: () => createTracker } });
return __e;
})();
// engine/checker-swap-tail.js
const m21 = (() => {
const __e = {};


/**
 * A split substitution can leave an added-word tail across an ordinary inter-phone blank. Adjacency is
 * structural: no labelled pause or counting word visit between the accusations, and together they spell
 * one whole non-neighbour word. Spell-rule additions keep their independent accusation.
 */
function swapTailUnion(wrong, added, context) {
    if (!wrong || wrong.cls !== "wrong_word" || added.cls !== "added_word" || added.lexicon ||
        context.nextWord(wrong.last) !== added.word || wrong.obsFrom < 0 || wrong.obsTo <= wrong.obsFrom ||
        added.obsTo <= added.obsFrom || wrong.obsTo > added.obsFrom)
        return null;
    if (context.visits.some(v => v.obsFrom < added.obsFrom && v.obsTo > wrong.obsTo))
        return null;
    for (let k = wrong.obsTo - 1; k < added.obsFrom; k++)
        if (context.labelledPause(k))
            return null;
    const span = { obsFrom: wrong.obsFrom, obsTo: added.obsTo };
    const observed = context.heard(span);
    return context.spellsWord(wrong.word, observed) === null ? null : { ...span, observed };
}
Object.defineProperties(__e, { "swapTailUnion": { enumerable: true, configurable: true, get: () => swapTailUnion } });
return __e;
})();
// engine/mushaf-marks.js
const m22 = (() => {
const __e = {};


/** Mushaf structure used by the inner-waqf seam. Not a threshold.
 *
 * `WAQF` is the word a pause sign follows: Uthmani ۖ ۗ ۚ (Tanzil), 4257 marks,
 * aligned onto the reference word index. `PROCLITIC` is a word whose first morph segment is a
 * one-letter prefix و ف ب ك ل (Quranic Arabic Corpus 0.4) and whose phonemes start
 * with that consonant. Bit `i` is reference word `i`, low bit first.
 */
const WAQF = "AAAAAAAAACAAABIAAAAEAAAAQAAAAAAAAAAAAEAgQBAAAABAAAAAAAgAAiARAAQEAAIAgAABAEAACAABAAAgIAAAAAAAACAEAAEBABAAAIAAAAAgBAAAAAAAAAIAAAAAAAAABAAAAIQAAIAAAAAIIQAAACAgCAggAAAAAABAAAAAACABgAAIQAAAAAAAIkBAAAACgUAAAAAAAAgAAAAAAQABAgAEEAAAAAAAAAAAQgCCAAQAAgIAAQAAIAAAIAIAAAEAAAABAQAAgAAEgAAAAABAAAIAAAAEAAQgIEAIIARAAAQAIAQAAgACABAAAACCAAICAAUAAAAAgQAAICAAQsAgCAAgQAABQBAAACAAAAAAQEgAQAAAAAggAAIABAAEgAggAAAAAAAAQQBCAAAAAACCQggAAAAhIEAQABABAAQAAkIAEoIAAYAIAQAQQECBACACQAAAAAAAAARAACAAgAABCAAAAEAAAAEEAAAAAAAAQAgAAAAABAEAAgAAQAAABAAAAAQIAAAAAAggAAAAAAAQJABBAEIAAAAEgACAAAAIQBBEACAEEAAACAEgCCAQACEIAQAACAGIAAiACEgAgAAQIAAAQBAIAAhAABIQQAAEIQABAgAEAAEAAAACAqAAAAAAAVAAAUAAAAAIgAAAAAIAAASAAAIAEAACAhAABAIBiAAgAgQACQAIBBACSCREgEAIRBAQiEAAKASAACCAAAACAAJCQggABEAIACAABABEEAIgAAAIIAIIQQiIAAJAAAABCAAQAAICAgAIEAAAICIAgAAAIACCAAAABAAAAAIAAAgQAAICQAAggBAAACAAAAAgBIAAQAAAACAAAAJAAgIAQAAAAAQQAoEgIBIIARAAARIAAEAAIAAABAkCEAQEACAhAIAAACACAAAAEAAAAgQBAAAQAAAAEAAAAQggBAIBAAECEQAhCAAAAAQAAAAAgRAAISAAAAAAAAgAiAABAIiAAAgAEAEAQYAAAZAQKgAEICEAAQQBIAASQBAIQEAIAAAABAQAAAEACAAhgAAAAQgAEEAIIEAAQgAAEAECAAIAAAACEAACAIIIAQAAAAAAACAAAAAAUAAICAABIAEgEAAAIAFAIAAACAAQAEAAAAJCCEBAAAAAAAEIEAAAAAgAAAAAACAIAAAEgEAgAAACIAAEAAABAAABAAAgAIAAAAAAABACAAAAIAAAAQABAAAgAAAAAAAAAAAgIBAAAEAAAAAAAAAAAAAAAAAAAAEAAIICAAAAAAAAAAAACAAAAAAAAAAIAAQAAAgAAAEAgAgQAAAAIAAAAAIAAAgAAAEABIAAAQAAEAABAIGAAAAABBAIAAAAEABIAAAEAACACAAAEgAEAkAAAggAIAAAEAAAAABBAAIAAAAQAAAAAAQAAAAAAiAAAAAAAAIBASAAAgAgAAAABAAQAKAAAkBAJAAAgABAAIEQCCAAAgQAiAAAAAAJAAAABARCAAEBAgEAEAQAAAAAIQCAACEIAiAAIAAAAAAAAgAAAAgAACEgAAAgBAAIAAkAIIIIAAAAAAAQAAAAhIAAACAAAIAAAAgEAAAAAEAAEAAAAQASAAAIAAgAIAAAgBAAAAAIAiIEACBAQAAAAAAgiBAEAEAAAAAAgCAChAAECAIBCQAEBAIEBAIAAQIkCIAAAAABAEIAAAgAAAQAAlAAAEAAAAABAAAAAACAAEgAAgECAEASAAEQIgAIAAABACQABAAAEBEBIAQAgEBAEAAABCAAgAAABAACAAggAAAAAAAACAAACAAAAgAABAAAAAAgAEAACAACAAAgAACAAAABAAQAEAEAhABAABAAAAAAAAAAAAAAIAAAAAAAgAAAAAAEAgAAAAAAAAQAAAAAAAgQAAAACEAAAAQEQgAIEiAAgAhBAAACIABAgQAQEAAEQCAACAKAAEEAACAIAABAAAQAAUAAAoAAAQAAAAAgIAAAAiIAASAEJAAAAgABAAEAIAAAAEAABAAKAEQABIIAQBCAAACAAAAAAAAEAAAARAABACAAAAACAAEAAAAQAAIAACQAAQAAAAAIQEAAAAAEAACUAABBACAAAQggAAEEAAIACAgBAAAEAAAAAIAAAACQAAAAgBAAAACAAAABAABAAAgAAgAAAAAgAEAACAABCAAAAIAAAABAICAQAAIAACAAAAUAQAAEgABAABUAAAAQABAQABAAkkQABIAAAAIAAAAAAAIgEAgQAgSAAAAASAAgFAAAAFCAAAQAAkBAAQECABAAAAARAAAgAAAABYBAFAAAAAAoABABACAAIECABAAAAgCAAAAAAAQAECQAIgRBAACIAAAAAAAAAAAAAYAAQAAQAAAIABAACAAABCAAAAAIAAAAACEABAAAAAACIAAEgAAAAgAAACFAAAERIBCEAIAAAQACBAAACAIAQAAACAAAIRACUAAAAAIICAAgBAAQAACAAAAAgCAAAAAAAARAAAAAAAEIACAACAABAhBAIIgAAACABIAgAgBAAAEAAAACAAAIAAICEABAAEAAQAIAQAAAAAAgAAEEAAAAgAABAIAAAAAAAQBAAAIABABBKAAAAAAQEAAAAAIAEAAIAAAAEQIgEAAQAAAABAACAAAgAAAACABAAAgCAAAAEAAAAAAAAACQAIgAAIAgACICAAAAAEAAAAAAIEAAAAACEAIEAARBgAAgQAgQAASABAgAAAIAAAAAAAAQAAAAAAAUgQAIAAQEACAAAiCgBAQSAAAAEAAAACBAgEAAgAAAACAAABAJgACAAEJAAACIAABAEAAAAgAAggAEAAAAAAAAAAAAAAIAIAAAAAEAAABBCAAAgAAAAARACAAAAAIAEKIAIIAQAAAAIAACABAAAAAAAAAEIBAACAAAAAQAACEAAAAACAICiIIEIAAAJAAEAEAAQBAEEAIARAAAREAREAgEBAABIABQCABAAEKgAABCAAAAARAAAIAAASCgAAIAASAAAAAABAEIAgEJRAQgIAkAIAIiACAAAAgBAAAAAAAAQgAAgAABEgACAAIAAACCAAEABAEAQAAgAAAgAAABEAABBAABIEAAAAARAAAIEABAAIEAAAKBAEAIAAAQAAgKACAAAAQoICAIAghAAIEABAAAACAAQABAAgAAQEAgAAJACACAKCQgIAAgQiABBAIAAAAAAIBAQAAAQAAAAoAAQAAAEAAQAAQhAAAQAAAAEAAAAEAQAAAgAACAAAAAAAAAAgQAAAAAAAACIAAAABAAAIgAABAQACAIIECAAAAQAAggAAAAAAQBAAAQAEIACAAAQgBAAAAAAEAAAYAAEABCAAAABQBAEAQAAAAAAQBAABAAACAAAIAAAACACAgAAUAAQACCAAAAAAAAAAAAICBAAAAAAAACIAAQAAiAAEAgQAghAAAQAAAgAAAAAAAAAAAEAAEgQIAQAAIAIAQAgAAACAAgACEBAAAABAAEAAAAAAAAAAAgAAACIAABCAAEAAABAAAAAEAAAAAAgABAAAAAgAABAAACABAABARAAAAABAIAAAAAgAAAAAAABAgAgIAAAABABAAIAAAEQIAAAAAAgAAAAIAAIABAAAAAAIAEAgAABAACAAACgACEAIQAIIgAAAAAQAAAAEEAAIAAQgiEAACAAAAAAAABAAQAAAAAACIQAgAAAYAQAAAAAAACAAABAAAAAQQBAARAACAEhAAAECIAABBAgBAiIgAABBAAQCAAAAEAAAFAACGEABAAgAAACAAAAAEBAAAAAECEAAAAAAEAAAAAAAAAAIAgAAAAAAIACAAAAABAIBACACEAAAAAAEAAIACAAAAAAAAAAAQACQAAAAAAAQAIAAgAAgEAEAAAAAEgAAAAIAAQAAACCCAAAAEAAAMABAAgAIAAEAAAAABBAAAACAgAAAAAgAACAAACACAAAQFAAIBAAAAIBAQAQQAABQAACAABABAAARAgAAAIAAEBAAAAAAiBAABAAAABAQACABACgAAgAAIgAAAAgAEAIAQAAAIAAQAAAQAgAgAIAAgAIAAAAIAAAAAAAARAAEAAAQAAAABIUAAAEQAAAAAAEAAACAAAIBEEEAAgAgAgBAAgAAAAAkAEQACAAAAAAAgAAAAAAAIAAIiAAAAgAAEIgAAAAEAAAAAAAAAAAAAAJIAACAAAAAgAAUAABAACCQAVAABAEABAAkAAJAAAIgAFAAgQAgQAAAAAAAAAAAAAEAIAAEIAAAAEACAAAQAAAAAAEgACgAAAgBAAAAAgAEAAAgCACiAAABAAEgBARAAAAAEJBQBAAIgAAAACAAgAIAQEIAQAAAgAEACCQAgBAAQAAAAABAAIQAEAAAABAABAAAAAIAAAAAIAAEAAAAAEAAQAAAAAAAgAAAAKAQAAAQBQIEICEAAAEAQAAAAAAAKAAAABAAAgAAABAABAgCAAgCAAAgAIQAACAAQAABGAAAAAAAAIEgAAAAAAAgAgSACCQAJAAQBACAAAQIEQAACCACIABAgEAAAAAQBACAACCIAABAAAQAAAAAIAAJAgAAACAEAIACEBBAAAAAAAAAEgAAAACAAAAABABCAAAgIABLBACAAAAAAAAABACAAQAAAEAAAAIAAAAAAAJAAAAAEAAAAAAAIACAAAABAAAAAQAAACAAABAAAAAAAAAAKAAAgAEIAAAAACAAACAEEQgBACIAJAAAAQgAAECAAIAIAAAAABAAAAAgAAABIQAAAAAQAAAgAACYQAgAAEAAAACAAAACBAAgACAAAAAAAAEEIAEAAAEAIAAAAABAIAAAAQAAEAAAAAARAAAAAEEACAAAAAEQgAIACAABBgIECAIAAAAABAAAIQCACBAAAgAEAIECCAAAgAAAAEAABAAIAAACGAAgACAAAECAIAACEAAACBIAAAAAACEAkAIECACAACAAIAIABAQBABACCAAEACgAAECAAAIACAAAIECAgABEAABABAAAAQAAABBAQgEIAACAAAgAgAAIAAAECgAAAEAAAAQQAAAAAAAAIAAAgAAAAAAAAAAAAAAAAgAAAQAEEBiAIAABAgABAASAQCIQAIACAAAACAQAFAAgBAAAAIAQACAAEACAJQACACAAQEAAAAQIQAQCAAAAAACIAAAAAAAAAAAAAAAoAACAgAAICAAAJAAEQAAAAIAAAAAAAAAJAAIgIBAAQAQCAKAAAEAAgAAAAAAAAAQABIACIACEQAIAAACAAgAAEAACCgIAAAAAAAAAIAAAgAIEQAAEACAAACAAgAAAgAABCAAACEABAQQAAAAgAAAAAQAgAEIAQAAkAAgAQAEIkAgEACAAAQACAiARAIAAkAAgAAAAggIAAAAAAEABAAABCAAAIEACAAIQIBAYAgAAQAAAAAAEAAAQAAAAEACAAIAAAAAgAARAACAAQAAhACEBAACUAkAggBAgIAAAQICAAACAEIAQQgAAAgAEAACAQACAAAQAAEAAAAIAAAAAIEAAAABAgAEQAIEAAAAAQEBAEQAAAACAEAIAARBAEACAAACAAAABIAQEAAAAAAAIGAAEEAACACAAAAgAAACCAAgAAQAIAAAAAAAAEIAAACAAgAEAAAAAAAAAAAEAAAAAAAAAAAAAAAgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAJAAAAAAAAAAgAABAAAAAASAAABAggAACAARAAkAAAAAAICAgAAAQCAAQAAAQAAAAAAGAQAAEKEgAEQAAQAgAAAAAQgCAAAEABIAAAAAAABIAECAAAAAAAAAAAAAARAABAgAwQAAAAAgEkAAAggAIAAAAAAAIQAAACAAAgAABBEAAAiAAgAAAAAEAACoAABAABAgAAAAQAAAAAABAAAAAAAAAAAEEAAAgBAAAAgAIAAAQAQAgAAACBEAEAEAAAAAAABAAABAAAAACAAAAAAACAAAAAAAAAAAAAABAAABAAAAQAAAAAAQIAAEIABABAQQQAAAAQAAACAAAAAQAkAAACAAAAACBAEAAAQAIIQAAAAEAAAAACEAAABAAAABAAAAQAAAAAAEkIAAEIAAoAAEIAAIAgAAAAgAAAAACCAAAEAAAAAAAAEBCEAAAESAQQBAAAAACAAgABAEQAAEAAAAAAAAEIAAEACEAAAAAAAAACAAAAAQAAAACQAAIAAAAgAAAgAAABAAAQAAAAAAAAAAAAACAAAAAAAAEEBBQAAAAAAAABAgAAAAAAAACACAAAAAQBAAAgAAAAAAACAEAAAAAAAAAAIAAABBACAAAAACACAEIEQBCEAAAAAAAACIBAERAAAAQAABAJACAAAACAgCCQCAAAAAAIAAAgAAAAAAAAAAAAAgAAAAAAAAACAAAAhAAAAACAABEAAACAgAAAAAAAgAAgEAAgAACIBAAAAAAAAAAgAACAAAAAAAAAIAAAAAAAAAABAAAAhAAAAAAAAAAgAhAAAAAEAAAABAAAAAAAAAAAAAIBAAAQQABAABAAAAAAAAAAAAAAIAAAAAAAACAAAAAAACAAABAIAAAAAAAAAAAQAgAAAAAQAAAAQAIAAAAAAACYAAIBEAAAAAQAAAAAAEAQIQEAACAAIAAAIAAAAgAAIAAgAAAIIAAAAQIgAAAAAAAAAgAAAAAAAQAgAAAgAAAIABAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAAgAAAAAAAAAAAEAAAAAAAAAAAAABAAEBAIAAAAAgABACAAAAAAEAAAgAAAAAAAAAIAAAAAEACAAAAARAAAhAAAgAgACAAAACAAAAAAAAIAAAAAAAAgEAAAAAAAAAAEAAAECAAAAAIRAABAAAYAAAQAAAAAQAAAAIAAAAIAAAQAAAAAAAAAAAoAEAAAAQAACAAEAAAgAAAKkgAAAACAAAAABAhAAAAgQAAAABAAAAAAAAACAAAEAAAgAkEAIAAADAAAACABBAAACEEBABAAAAgAAAAAAAARAAEBAEAAAgIAAAEAAAAAAAAAAAAAAAAAAAAAAACAAAACAAEAAEBAAAAIAgAgCBIAAEAAAASAIAAAABAAAAQEAAAIAAAAAAAAAIAAACAAAhAIAAAAIEAAAgAACAAAAAAAAAAAgAAgABAAAAAAAABABACAECAACCAAIAAAAAACAAAAARCCAAAAAAAAAEAAAAAEAAAAAAEAAACAQAAEAAAAAAEIAAAAhIAAQEBAAAQABABEAQAAAQQAAABAAEAAAAAAAAACAACAAgAAAABAAAAABAQABAAAAAIAABAAAIAACRAIAAEAEACAAEIQQEACBgAAEEAAAARIACAgAAAAAAAAAAAAAQAAAAEAAAABAAAAABAAAAAAAAABACAAAAAAAIAAAAAAAAAAAAAACACAIAQAAAAAAQABAAAAIAAAAACACAAAgAAAAAAgABIAAAAAAAAAgAIAAAAAAIAAEACAAgAACAAAACAAAACMAAAAAAAAAAAAAAAAAAAIAAgBAAAAABIAAAAQAQAAAAAAAAAAAACICAQAAAQAAAAAAAAAIACAAAAQEAAQAUBAAAAAAEBEAIAAQEgAIAAkAQAQAAAAAQEAAIBAAAhAEQAAAACEBAJAQAQAAAAAgAABAAEAAAQBACAgAAACAAAEQAIgAAgAQAAAAIAAAAQCQAgiQAAAAgBAAABQAEAAShBAAhAAARAAAAAAAAAQEQAAAICAAARAIAEAAAgAAAAAAAAAIAAABAABAAAAAAAQAAAAABAgAAAAAAEAAACEAEAAAAAAAAQAAIAAAAkAEAAAAAAAEAAQgAQAAAgAAIgAAAAAAAgAAAAAAAIAACAAAAAgAIAAAAAAAAABAAAAAAAQAAAgAAAAAAAAIIAAAAAAAAAAEACAAAKAAAAAAAAAAAAgAACAAAAAAAAAAAAAAAAAAAAAAQCCAAAAAAAAAABCAAAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAAIAAAAABAAAAAIAAAABAAAAAAAAAgAgAAAAEAAAAAAAAAACIAAAAgAAAAQAAAAgEAAAAAgAAAAAAAIAAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABAIAAAAAAAAAAAAIEAAAAEEAAAEEgAACAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACAAAAAAAAQAAAASAEAAASAAIEggAAAEAAEQAAAAAAIAAAgACAABCAAACABACQACABAAkAEgAQIAQAAAAAAAAAAAAAAABAEAAAAgAAAAAAAAAEAIAABAEAAAAAASEABAAAABAAAABAAAEgAAQABAACAAAAAAABABAAIQAEAAACAAACAAAAIAAAACBBAAAAQEBAAABCCCAIAAAAAAAAAkQAgEAAACAACAAAAIAAAAAAAIAAAgQAAAAABAAAAAAAAACBAAAACBAAAAAAAAAAABCAAABAQABAACAEAAAAAAoAAQAAACIAgBAAAAIAQAAAAAAAQABAAEIIAQgAEEAAAAAAAAAAIBAAEBAAAAEAQABIABACACAABEBAAAAIQAAAAAAIAAAAgQAAAAAEAAEAAgQAASAEQAABAAAAEABAAAAgAEAAAAAEAAAAAkIAABAAAAAAAAAgAAJAAIAAAIQACAQIAEECAAIAhBAACIAACAAQAEIAAQAAAAACAAQACAACEAAACUAIAAAEQACAAAIACEJCAAAgAAEABIAAAAAAAAAAAAAAACAAAAABQAAIAAABIAAIgCAgAEAAhIAgAgAAAQAABAAgAIAAEAQAAgAQIAAAAAgAEARAAAAAAAEAgAAAACACAAAAAQAAJAACAAIAAAQAAAIAABAAIABAAEhAAAQAIABCAEAAAAAAEQIAABAAEAAEgAAAIAAAAAEABAgBAJAAAQBAAAIAAAAAAAAEAAABAAAiAABBEAAQAAAAAgIAAIAAAIQACAAAAAAAAAgAAAAAAEAAAAIAAAAIAAIQAABABAAIAAAAEIAAAQhEAiAggAAFAAgAICAAAAIAAAAAAAhAAAAAAgAAAAgAIBAAAgQBAiAAAAAABIBAABAAIgAAAAEAAAAAQAAAgAAAEAgAQAAAAAAAAAIAAAAEACAACAQAAgABAAACAQAAAAQAgAAAAAAAQAAQAIEAhAAAQAAAAEAgBCIACAAAAAAKAAEAAAAAEAQAAARAgBAAEAAAAAAAAQAEAAABgAAAAgAIEAQAAAgAAAAAAAAEAEAAAiACFEAEBABABAAIAIAIAgAAAgACAAQAAAAIgAAAAAQoQAEAAAAYAAAAAAACAAAABABAAAIAAAAAAAAAAAAgCABABAAAAABAAEAAgEAgAgBCAAAAggAAAAQAAgAIAYBAgAARIIAIIAACAAEhAAACBIIAICAAAQABAQAAIQCACCAAAAJAQAgAgBAACAAACAAIAAgCAAAEAAEQQAAQQAAAAEAAIEAAAoiAAAAAQAAgIAAgAIIQAgAgAAEAIAAAAAAAAAAAQAAEAAAAAAAAAlAAAAAAAABAAAAAAAIAAAAAABAAAAABAEAAAAAAAAAAAAAAAAAAAAgAAAAAAAAAEAQEAAAAAAAEBAAAAEAAAAAAgAAIAAAQAAAAAAAAgAAAAQAAAAAAAAAgAAAAICAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgBAAEAAAAIAAAAAAAAAAAAAAAACAAAAAAAAAAAAAAAAQAAAAAAEAAAAAAAAABAAABAiAAAEEAAAEAQAAAAAAEIAAASAAAAAAEAARAAAAgAAAiAAAAKAAABAAACAAAAAAAAQAgBQAACAEAAAACACABEgAAAAAIAAAAAAAAAABAgAAAAAAAAAAAAAAAAQAgAAADAhIBAAQgREBECAgAAAAiACAggCABAAAAAAECgBAAgQgAAIACAABAAEAQAAAQCAACAIAEAAAAUAAAgAAAAgAQAUAACAAAEkAAQEIAEEAABEAEgAAAAAAAAgAAAAgAAAIAIABACAAAAAAAAAAAAAAEAECAAAAAAABAAAABAAAAQAAABAABBAAAEAABAIAIAABCEAAAAAAAAEEQAAAAAIgAEAAAABAkQAIgACAQACAAAAABAABAAAgAAAAAQAgEAAABAACAAAAIAIAAAgCBAAAAAgIAAAACAAAAAAAAAIgAAQQAAAAAAABQAQBAAAAAAABQAAAAAQAIABAAAAIAAAkAAgAAAAAgBAgAABAAABBAAAAEBAAAAgQAAAAAAAIAAAAAAAIBAAAAAAAgAAAACAAAAACAEAAAIAAAEEAAQAIAAAAAAAEAAAAAgAAAAAgAAAARAAAAAAAIAAAABAAAAAEEAAAAgBAAApAAAiAACAAUBAhAIEACAoAAAAEAAACAAAAAAAAAAgABAAABAQEAAAAEABAAAQAIIKAEQgAACIIAAAQQAEkgiUgAAAABCAQAAiAAAEAIAIEQAAIEAgiCAACAAAABQAAIAAABAIAAAAAgAAAAAEAQAAAQAAACAEAAAgABAAgAREAASABEAAAQIAAgABAAAAAAAAAAAAAgAAAAAIAAAAAAQAFCAAAAAAAABAQAAAAAAAAQCBAAAACBAAAAAAAAAAAgIAAAAAAAAQAAACAAAAABAAAQAgAAQBAAQIBAAAAAAABAEAAAAAAIAAACAAAAIAAAAAABIIAABAECBAAIAAAgAAAECAAAAAEAAQAQAAAAAMAAAAAAEAAAAAAAAACAIAAAAAAAAAACAEAAgQAQAgAAAAQAACQAAAQQAAAAhAAAgAAAAAAgAAgBAAAAAAQQAAgABAAAAAAAAAAABABAAAAEAAABAAAAAAAAAUIIAAgAAAABAAKAAAAAAAgRAABAAAACAAAAAACBAAAAAAAAAAAAAACEACAAAAAAAACQAAABAAAAAAAgAAACAAkACMAAAAAAAAgAABBAAAAAAACABAAACAAAAAAgAAAEBAAAEAAAEgAIIAAAIQAAAAAAAAAEAAAAQAQAAAAAAAAAABAAABBEAAAAAABEAIAAQAJBAAAAggAABAGAAAAAAEAQAEJAAgAQBACAAAIAABAAAAAEAAAIAEAAgAAgCAAAAAQgAAIAQBAICCIAIAAABQAAAAACAIAAAAABABAIIAAEAQQAABCEAABBQAGAEAhAgAAABAACQgBACAAQIAAAAAAAAEAEAAgIAAQAABAQAAAAAAAAAAAAAAAABAAAAAAAAAAAAAFAQAQAAAAAAAAAAQAAAgAAEABAAgACAAAAAAAAAAAAAAAAIAAAEIAAAAgAAAAAAAAAAAAAAAAACAAAgAAAAQAAAAAAAQAAIBAAAAIAAQAAAQIAAAAAIAAAAAAAAAAAAAAAAAAQCAAAAACACAAAAgAAABABIAEAAAAAAAAAAAAAAQAAAAAAIAACAIAAAAAAAAAAAAAAAAAAAAAACAAAAAAhAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAIAAAAAQAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACBQAAEAAYAQEAABEAAAAEAAQIAAEQAAAEAAAAAAAgAAVAAAAAIIAAAQBABAAAQEAIAgAAACgAAEABAAAkABAAAAhAAAEAAAAgAIgBAEAJAAIIgEABFAAgACAAAEAQAAAEACAAIACAAQAAIAEQAEgAAAAAgAAEgARAAJAEAAAICAgJAAIAAQARABAAIIAAAAAAgAAICAAgAQAACAAAAAAAAAAAAAAAEAiQACAACAAFAABAgACAAJACBAggAAAAAECAAAEAEAAAAAAAIAAgACABQAAAEAEAASCEhAACkAgAAAAACAAAAAQAAAAAAAhAAAABAAQAAAAAAAAAEAEEIAACEQAAAAAAACBAACAQAAEIAAAAABAABAgAAEAAQAQCRSAAAABAAQACAAAAEAAAAEQARAAAIgAAAAChAQQEACAARAgBAQAAFAAASAAIAAAAlAAgEAgAABCCIAAIIAEACAACEBBAQCAAAAQQAABAABAAAAQAIUAAACAQggAAAAAABAAAAAgAAIgAIQAAAAAAAAAAAAAYEAAIAAAUAAAAAAAACAAABAAAAQAEAEAAEQAABAAAAAAAAAABAAIAAAAAAAAAAAAAAAAAAAAAAAAAASAAAAAAAAAAiAQAAAAAAAAAAAAAAAAAAAAAAAAAIAAAAAAAAAAAAAAAAAAEEAAAAAAAAAAAAAIAAAAgAAAAAAAAAAAAAAAEAAAAAAQAAAAAAQCAAAAAAAAAAAAAAAAAAAAAACAAAAAAAAAIAAAAAAAAAAgAAAAAIAIAAEACAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAAAAAAAgCAAAEQQAgCIgAAoAAAAAABAAAAAAAAAAAAAAEBAEAAAAAAAAAAAAAAIAAgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACAAAAAAAAAgAAAAAAAAEBAAAQQAAAAAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAIAAARAAAAAAAAAAAAAAAAAAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABAAAAAAAAAABAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABAAAAAEAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACAAAAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACAAEAAAIAQAAAAAAAAAAAAAAAAAAAAAAAAAACAAAAAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAA=";
const PROCLITIC = "IYAACJClREAAACVhpQhJCgCpEEgQAAMmIhgQYYACiRwAAinGKmACUmgSAMAiAEpIpBVAJGABCJBJANSBgAIEYBEmNSYKkUSKhAAiSQOAfYrlrAoLHyCACIhIAAU1BRBAJKFEghAKkARFCEkFBpIVgAgBEzwIkyOVQrMiSTCAmMAonQAIJIAQEgBIIAII4KTQCGAkKoWCAaAgEAOgQExgxgRAAGBBAQHqFSgIBAJH6AAEBYxEhiFUMIECYRABwKRClgRIUIIZERAgJA0BCgUjOX6GAkAgABBIEA1QZKNUQkIGAA0gQAlAAEAOAiEDAACNQBWQAABgkQRBAgECCEKEFgiimBpAAERDBCBACGADiIBIYiQQh8QFBKZAQYDGAoGGAJEITSgBCMgMkhCAYOIzgJUVhTBoDR5AQIEkAECBiAgEFCQGJCQRSghVAhAkhYggQMKUhKRAU8CGDoYCMnPAgCFCmACEIJxgMCABYEMCIxQXoBigALRQCQpACAcKAKAkRAAGWIsCAAMIBR5iCGDswa0mQwD84sJIAABHCBAoAAQQiCBNAGYMgqpQBB4BC1RxAkCBInHCgAsREQQSEdAUoQUqRSFK6CIQIlCJhECggKgIRgAiLAKCFAKGgEQkREpFQJBQo7ACCggJBAAWAAEhIkQQMwgAEQZAgBEAgC8KjUYLAHFBBAgLAxQQhCMkGGpICKEQgrgEEQWIcSkyQUoCRaIUgBXEhFkACEIUqUABiNLMJERoSQpIGJcQaoAdwYTAkiQTOCEAAgQEBgAUEUEFSAZBKxUkQQGkSABiIEIEwDQAWADAIAZ0EKQCiCEDIARGwpRgSNAAoDQolkxYAA6AhAWAkhAAgAoARYBQESYAejEAAgAAAESSSRABCACAJA0oQACYCAABEEAFAIqEIMChjQJCICVxIEIoMQFQwhBwDCRCQAZVYxBiECQAQIjCRgIEBClMClCAKhIQkFkokgiAgJghIxEANGJAggBwACGp1kSKSMpEAloCIQ+UgAQgAuFOAKAUQwmAAAAAFIJCCAEwAAEAIRIbSQQQFEwYG4IEoBQsPmACIABUlE1ViioZcAAgSECQCAGIJAARkQASQAJAJAAISAqyYAEWEEAIAtU0KgEgAAIEFFAOlAQEIA8MDhAgAAJYDIqA2gMhVa0FxjBMMQIAjsoCFAEQJJxUgECgiADxCSSUEiBUQEUkgMUKFIFVABEVWUEgEgAAQiSCRACBCAcKklDKRAgRYRKJhIQQoRMYEQiNic+AhQRAFIABAQYAggUqA4iCAOAICCLgBhGggAoIUAEACjUA0hTIghLBSQWDAiUCMEYCmqMEAUAykUoBQHaSqIAQAAJMAAAQBLQIEEEskMAAVRYEAYMQNiCQAEWUAEQsIYUlAQ4hEAhI4CsghEhEICigAgAiUkQQFChUAkoRCQAhQFEJIgEITCCiIQWAEAgQiAAIhCgAEgAaAAo6gUQkDOkUQAuqJIBAKagAYCMAABAqA6AoFINAABAmiAwYJASXJhKgCABEICQoCwKQBN5EICI5AUKFZIAEWCg4CFFBBkJD4DKBkpIMsINFIKAB2RIhYACg5AQQABAEQIwmEgLgAJAYg2SAIHEEiEICdYJIkjlaGALCTQAFAEGESANKVUGEAAKqgASqgAQiQkBAkADJICEKUDYACREFQCIgNOgiBAkqRAAwfCUFjAkBIIBBVEKAAIFiRWpAZDiUEAACCAiKCQASIiKQYAJAEJnMAkQEAFWdLgA0mNClYlFAhOCAKIAgEABIDgCIboCmiXcGSCBEAKMGAAIMgAdASgQAYTKGAAIFIAIQhACUSIwACRCDgkAEIaBDWNBiAEABAGEbkgEPDIQOAGGEBAyJQQYwBhAEgFSAUACoQAgIgAAUbUhRAFGGIAJGRIyAAAkkJOgAgEAYBaRQAZoICEBaSUCApCkKIoGwhCIJIiIHYAFEJAIQY0SAAwAASjASRAADESICAJJFJVTACAGEJCtAQAUBkwoEAIgABRCAAJCIQCmGiBgCgEAQgQIFjBpAYHgmEAZEAUAwYKGAkmARkRIIAJOOFBAoTYLihkBEAtFIRAYOIAZoCBoigUPoCwDAYwCoADwAECygICEBBQQgKQAQgMKbABkQBICAwx7AdIAAEEQBEjmGyCowhgDViEEgwoSAoeQAJeoAkfxPEMGCQGwIQDwggLQxgAAQPQQUGTAxqWQKASKPAUBFKBGDDBRAAJAK2ABkDLD6QRSglAkGUoCIgMImAKQJgHIyAJAcoiESQ6ABDEHVAABSBSHSI0GICMQAhUBMJEAgIIEwAhAAI0MoKlCygACUIQEUAIyAIAGgCgANwCIghEgIRBLAkTFBAEgAEESRAMEABEQACCABhAYEVE5IGACJBQCYKADMKAAiaCGpUAAFRYdkSRL+1yZJhDg8kSSFSiAmIxhJAhQUEQJCAgIgQiCIBJACEEAwVBYABApBAWAiCFCGiGYJFogiMCDABBIRJjEkCABJAACGAAOalYQgKAZSAQRiaAKCEMAAICAAqAAQUACIAgJIEDmISAlkAgDIjEAB0gAwEERICQASUAIcAsgotQACRgaFMQIUgQBAoIR0IABbIAUEiGAEAApEAIEqkIIAIADAAAAABIYiKAg4IgigAYIAIIJ5tHYGBghmAAAAFAEA3YAICChAGEEAIgyCQA1AAIQsiEUAQcQEoIQAgBEOwQEhIUUZAkAUAkgYwAIIAFCyNEQAjBMABAQJEEIAEECIIEEASFGQCkFz0ACpQAAIECaQlBBRIQTgJCAIAERIAFCBAACAIMEJGSJAJAwwIAAACJuUIFIAyICIMEAwGeAYAMIkAAACGCIBZgMxCAWZCEgEEEABMgIBAIAAFqYgkEBAhBkJBVAUgAJBAFxGnARMAhEmQBBIRIAApAiKABARSZAqAFgiP4+PHhAKcJUhAAMAIKMQICDVCEAEAgECkQgBEiAEkUEaUTAKRiDIArG5CakyAAxIQJtpACREBlKBmQwCTSIUCCkEhAUHBAEjMgFAADSgAQV0MEECLhMnoSJQFgAAUAIDICBQKAECIwAIISAgAWBRAiHAAiIw1DcaKJiwBCZAApMAoAAJzQIRJISAACASAICBAgAAQGgUgQJAXggAigAwhBSAEuYAVGBQIAlBg0ZIzBCALTEAIiDhKEAAAAAAAARAmEYAIPCwgAgCjBACBsEDAREEQNQkSVQMggYAgKgIABpRBUikiGwQAGhHQWACOSiCAhgACAgBEigIYKgQgAAOAENAAuiKAgkC0KQBAQIAgACAAEAEpUXBSIBEUgAIoCzEkAAICACtMKAAEIIAQQIAAKZQhQEAnAkIQAC4CghBgQCgjRAFKYQAQKCAAwB3JAQIABkUMAAGRCBhAAgiYcUECIBCEwgkASgABVUkKCqOhCCAADBICBCgERAlWAyhCQEKAgBAAQDQBGGBACoOAQYQljBsAAFCgAAmQDaCkiAPAQBIwKEoAYEYEgYGAuGCUFSIiEQqAkFAgRmFJhgIIIkhioFI7jwTKHEEoDSBCBRmgmgABIgACuJQGBlApCRBgJOBnQAUDASaBhAgEEWIEwBoAFXACUAkEApkhQEUIOEZAhKrANAsiR4AIMHDCQsBBZAERRFFBAwJABBKBIAiSAlEAtCCnAAaACCJBoLEECACACAkBZWOBgADDCrFGKNADhArGAgAQyDQAIAgAAgoiAQGpHBIIgJUCQCAA6WUICCBBAknDAAJJADgcsI4AAYuBUAQBGJhBKBgMEwFE2EBgHBkgAAJmeEAJAilSiSAQGpCAaYSAMIGUzABIQAPwEoBUI4SlgABAQTKohECEVhABEIIBUIUISsFhe0wQKClDCEUkAkFEgIY2kKhmJJoEABBICLASE5UIABGohNAACSGECBgiAwESA9EcAAIQACAAAERCAoJkIAQAgQAnISCR6EEImgCUKNQsSIIghAiAVgLCUAEiHiqIAQIIqCDQJYIAKVKBQkCFgK4SAgEoRQBEcAqAqQFBMYQOgCAQAJfgokhCJEAFAmAAIEEAC4MAIVAAAhJAGAQWAQwI8OAjQEABCIJQCiEBEiACABJIAAQxIQIDwIaE4mSYFywIosBiDYMKQYNAQZIIYoYABDgKCWM2gRQIQLBQOBqQiLoE/EB4ABAAEUGAESYCBgogX44MABXZgxTBSAgBMBKIhMkBhyKmHCBEGAAQohIUgciIwCUBIcgCQQvQSoMBJEQLwQgjgASwCBBQACQiAAQJDhGkVgCGCCBIbEgBIhFAxACABQBAIcBUCjHKZKYSUgIAAgggBEAIMDB4DIDMIsxICIooQRCSAeFAQAkQAlAAEIBiiiEwABRGKRAAgAJEUiFGABIAIAIQAoQQAARICAAAAKAtCigEiQYDuyAIAIgkWQCQghBEWgDkAAEBAAAoAEBQqCAEAmGEMgQIACA4EZIFAkEAAMxCAZQphBkBIQJACDEggmBEEAMkRKhAAAAASAAmABAAUIALACZEDK2BRGIQABRACiBgIQJoCBIAAAqAhLagkNDBMEAcx1AEiEAERECECARAEIhghCIBECgwgARCAAAIEFgKYAKEI4yAG4JIE9ACCGMTiIIApApQMqCIaCRLBUUAglgMBUAEkknGCQAEAhChAIQEAFAEgBFAZgQQEABQCCEFAEVWVohALVkRAAAGQChAAECRAEKERGBgECAKUBBCKlgACDACNAUAkIgRAAJWQoQAhAAoAEKBIEAQAF4EAQAAQhQAEBkARREgCJRgBA0QDQQIKAIgNKBAiAFAQGCQpLKBAEAIIkqlSABIAZAWAMVAQBCBggAAAFEYNFACAQQCIoiQEiRCiFAAgQUAAAMACSIKDQDCCkgIgAjRIEA9EAhQCAEBEAIFxGABUgYDACcAMAgQAwQySBHQCQAgACIACApAEAMAJgmICQAEiFFBJMxCSUCwBIAiCDAQEnApgQBJRAQQBhRaCSyJKEBIsBBAABBaYlAiQKKD0jGCgBAiBBYgJFEEghRhgiQAASAcHgyIrFBS4Cok5BCBdWIEKBEhDCBCoAOJhQBAkAAE0wAgCEAiLKQVAARwwAEWYAgAQRAAAQAJyYBBQAAEQQIkAYYECGABAg1wgBIACgAQABQBgIEQADAxCAMkAYAFJBIpSsDkhU8AASIgyAJAFQAYAwQiACyAABYIQClACighEgEoAxQAkBAEoWCCADAAABBCIOQKsRIEBQRAEACMgAItAVgEAIMiAJGwYIACYQABASBQCwAhQFCAIKQgaA0wJCkABAAFQGAQAKCBCEIOQgCBEogkQFgkaUAKwhGMKFSARAgJQHNQwBi6gCmaSIJFjUIPQRQEJIBgUYAYkWiktBSAAFKSAnFCeKAEohEQRcIAAQlyAKEAigiEoCEAABlBGgQhCQTMgAgJBKAUgQIhS0VmIAEEBMCSiADgoDIACIIHUkChkkAqCCNIQrgACMdAJoAABMIKFVDojKSQhoICQ1UAAAYiysKAIEEcIGLJUgCBIAIlCQQCCUAghZCiADBGJdbGwIKGEAVEFAQQAGRSJA4AgSgEEBAgrkkCQA4ARIAD4EArBBQIAIMeCAoMIIEhAOkBNNBSuwtEggIJECxACBgQAWEAE0AEFAJUAFAAiEQgIAYAgKAoACIP0UCBFQAKEnAw7GFEiTIbEAISBoChgVAoSUgIQCQAVEWCoh+RAUk7MH2YgUsIiIFZwgBRQEhkAQICoQIQAgBBAABAUjIQJAAIgAEgJCIKQAUhCBAERIgmAEQRkBoQAQkIHBGgABQKABoIQwkgGMwQQBtAzFJBAiAJIkgBE2EEkwSxoWBTUBMhAUoEACxCAIIJAiKMUQgqhAAISIEEBCNjAAEbAAAKwbUUoyRoAAFKCEJAGIIBCTAiB4nY4QACgAAB5JIhCikAIGIAJQigxBQoQCAeQAEhACFQFNEEAAHgIAQICQALCZWEIDVKAoKABKgQIIQKBSRAAJQAGwg2qwzAQgCEEgBAEEkEAl5sFERkIIEiVJTicgIBghaQhAoBQ4QEbICEYAEJAhQzZAQVCygAiaIQEkgCApMBUIwxCjGIEAAAEFgSBggQZCFASESJACKAKCJAoCABHAYACEgyiBACECBAAAiiksxMIYaAoQgIXYOyBChAEIQQIAwVGQCmEmIClkCCSkFgCIEWiBkSBAcwgEUAUGDASARpgIhCWIgGAEFAAEAgIAkqSIYoFEAwRAASRAmApowiVDFQgQABS4AaaNQFAlKCILADCAgwBhAAMEIEIFYiCAAFCgiRoAQgCqVEkkBABWxBSASAgRBICyEIBQgQgShtBACDMEEBEq0pAwhgAAQAo04ENlBFRARSgBQAQgMhEAdiKgghEZMBCIoGVFAhYCIqEGICSYEmyRChIAAhLkSFYBEBE0gLAEEIQmABAFEQAgACAJKQQIUACiEUCAAAgEJIlDASKDEQI1MCAEIQEIABAgQJGUAALEAAIAoCJgAABAFgghSAgQAhICAVqBCAgAFCgAhBQBASsgQQQgoQRBBACHEZEeUACKDAAYlgpYTQAIouJBiCEAEABSOIwoAAtSMGBggSKACKBQAAhDAgAyiIaSgmRFIaBCQHAEBILKAQcESIAARQIoS7BQCyIUASgEgAoICggEUCkG4ABgpjAEQAgKACChUgFABSTcBEEgQREoTJDAgCCQNsCAFW2ACgxCAAGjBQEEEAgApjyAIKgUwBxgAADgiEgAUAAJAZGIQRhGTVgiIQsCREFwIIECBAAQghBJFiQhQAC4UDAUDEMEBNSQgEiTRjQBSUAAAQDCYKQWqAjMAAIADRMiwHBiBAgACAgIDAiCARCCwAWhQVYhSBBQFIlg1wlEUBZAWJAqKVEyQyEQlAbBQMZQRBGUDJ4AkCGJIASACEDAADkAgEAQrIIgAISAgAwIyEYMIABhAABBQADCAg1IEEiADgkFEHAqCKwAGUACABJMyhAEECAQAMBCEFIFLxwgFYxCSIICEQQQUyAACkYAAIAMEyBpcyahlAAThEUIDWBmWSQQTY4FcCh+CEALASUDeQJdY0CDqAjAkAEBAQBIIEEAADSAAsAiQIgASgwEAQEgjKEABEAB0AJQgSBhEQhAEFSKC5EAMCICAUCAAAByDCOgBAIj8iQwACSAGgIAAMCEQETMU1CUBDYCiJsogIhsRRAQgAqSAKEVCaoGiIQCgIgTCDoIAnRSumkRRMDGCIyJGIFUBQYAACVEJeAUBAKTQEyBKSolIECECASAQKSBiIAswiEgJAEAAgdoEgCAgGEADBAQCKGARCAAUUVMAoQqQSAsAAgAkgYAghJh8jIJPiCaEIACQCGhQOAWBQKIgBAsEBMECQIJQCFiARqgNAAGQBo1TmyCFIAkNEpACQCkRwEIGCIIAgBAAYMRFYyAZkZVoA4A0QpkAqAmgIEAEUaA4CFIAAwhBQYkBAEAQUZIAAgaCQgBPCAIACABEAAIOyDAwKGABEIiglAAjRVSAQAWIgSAGImCBMkQGOCuCBAgVAGGJAYiOQEgIYzAABg4I/KEACAmxcgAYiYhGgYkAAAAAgIaAJCABBCEIiAIhGAkAEAIkB4iGUGBIlAGkCAAAogExWBkACAETELEghABABDqgMSgAIAAMk80UIFQkAShhDChSAShEAEKQAClhSAkEzEBEAAAAAABIgAQcAHDNAAQQAESQDTCZIgWqUgGREQEhCASIABoQYFxAA4AA0AAKAUCgSKUgUEoCIAJMEFAGQwCAQAUobICrDEARggWbi0oAQAAIBAAAIAAKgKQEhIkyFDKBpKAJFCIAEHwwgFUpIEWBQKgBwFAEAgsimBAVoiQYyVBCRAEAoAJQBACMEgBAScIoABAiSEwCCAZBgBhEkKEoRWAMKQMQDZSgU0KIRFEJAIGQQF9uCgRCUwowSjAYAAiooKyIoIcwBAS1AyAjCMWkglGAIA1AmQIoIAJqDIBRQJAGQEQ0eQAA6BgFBGkAACc0IAAGFI2FUYAgDQAkQISQARKMAoQ0AMQiJBAqABoAo4yQDIEQBUIJAAAhqYZBUhQCAgCgAAJKCCCjgYqEAYJEQAEUCAAgAUAIOEMqIEGQcQCAiQDFqIBoKRNEFJMQTAAAhQBgIACAFECUEwbEnEAAggIIAkQtCCAgCgCJACAJEBTAAALihiuBEpaSBBAAGCQMgGMQAMgCAAoABgAgAgAiAICgEQAhQQBEEUUhAMDDBCBQgIWABAwspIDCIgKJAIgJDQBAQmqhLAAcCAgCahqCpJAsEwZIYJBNQuCCQiQTCCSgAIAHkiFJIUECBAG4BBCAAAKADAkCxAIAAACkACASYiAgEACABCIACEEAEgTgUhJQRCkQxBiYUjghRAgBOAUiCZAiAogEJQAIKAOQEQIogEIA0BIWAKEBBCCCgASAUGQECkABAAHZoIhkIRIJBbEAAAIAENJSQUgGoGAIEIQRAAAAKAQgSEDFFYgIIhggaKYBQMAQgAyQCAAUQEIEAMhUUgnVLKYSBgrBiBIVLEEI1JokgACKUwgAAAQAkEoGVZgAAgsAMM0CbIyUIqgICIAIAKBBcIkAQEIRCYvLpGfSECkZgEgAkAyMgcBECJS2iLEEKgAlAAIAR8GOU7FBAjCgAgAJmLCFmASGCMGEQIENCBIgMBUQECUECCAAzKIQgKIZAA0gFAspchHFQUQBiCixWJyDhTGwMICoIGGEAKIEClMAIbCASABAG1RhAqBYjEhEBAIAgMAIIIACBEoJCNIUOAIUCgUEGACFFBEowAAARAIkBiSCFGggIARgNCBBlASBoYCQYIgAAQjWIkMqCBOyImAAAghwAmQAJAhEYlApAAChisIQIIwQQSAAIAFAFBQRBEDBJIoKEAhAFCiCBAAABAADCAEAAAEBgNgIQoAQwFBENJAQWQATQhBQJAEGBYgAEVRkACAABGBIACAFEgRIhhAIJkJkGEGKIADCTsQAkBRIMiSBBBxQCFgCBAABQFQITCAgREACBECgIEqAjQCRZABERAQEdQIESywBkpDDIDQkoYpQQMD/v0k1RGQUoaAIAkAACAgwDJAKoDAMBpw1ZBkADAMhUIUQCEAiICKgCUEkgQCAIFtQSHAhAIAEVFIEIEAQTibhAIqIDECAAiCAAQEoDAQkAkTLAKcgj6FIBCSSgAEkgqSCEIAQAAKCBEQEYAIOSaIJCiA8iAAQABQI0xgGRYGgUMGEUEgQAEDGCAVAQBKAAAwERENAoNAEACIEQEK4EAABVCxoqEBTBABxlBAAUNRAAQCCBIQgQkGKQACDAEFCFIiiQxmlAAkMAKSVAAChQgBRFIJUkUICimIEgSQRQGQEQEBCIkGUUACIGUBgMQQIsJqsSqAAGihwEIARqQkAKEJBQBigNQAwBQIgCoYIAKADElABAQAQCABIAExCAIWhFAhEQiACQpIEhEJACpkA0IMMBuABBAADZgAIADQECCIMqAQQEAABIBgpjASAMqQhhIgYGNIghQhAAQFAACiRAACBEAKAIAEBQEIAIFApVVIghSIg7EoCmECAWBAwhIBBAC2qyIICCIEEACMCKhQJIAwiAgEABYQRFIKKSQAigBARCCCiwoAJUVIAArBQEESIAGlEAAEkYkBFkkgGirICsgAIADoQskBgVBbHJIECRQg5BAgUASYFpkJwIZgEQQZBRokAQ5BsBeKSKkYTAzICAhMCUAgRAAAAyALALECBJEAAnKoABNAClaKIQIm6DcgEkMjAgIJQBkgA6QQ4gokM0hZgcbEdIJOUFg5BA1EcaQABMigUABAQYABIACAoFghQAIgKCAEDSwABA4BJAgIAABAAQ5QAYAAAgojKAEMBALAQAAkIAEEgQAMAFICAIMiQQhAAQAAAQBAEDIYBAAACkiEMEARBAQCAQiBAMLAjIChoMhkSBkAgAIAg4JYEIQQMAJJEgAGQAAoaDIwpAIAAQQQUKAYAABkgAASAAgIo8ASAEYGQBUCiwoRQSQQgqjehAjCAIAASQENFIIFaAAQAQIDkNwEgPXBFiKEoIIDQQVADI6QAgABIIECABGkQQABIC+Ig4xSgIASAGBQAlBQAEAQAIQA4MYCQCYMABEAgARGIlQQBQEAEChXxLACRCBkYBgyIogAARAAQA4WAEmHhDQRwKISsQIQIgIoIABRBWhBACQAgAQBSSJgKACsIIACAEApICBQglAqDKmEKCKAEKabQCgACQJZAKgDoMCgYhlAgdEAIGQoCAbRKAYAFgqQRSUGAcwBRoAJEqcVGAYhQhABCBYgAQAMUAgJFkoQQhCHnA8UThAgAAACCDAgQQomQDAKi0MA2BJEBBAqQAhqhKcIJgACIEAAICUQCaoCADClAkqAEkhACoghKUhFKjQAgAggoiJfCWIgCQoGDGAFCBEhgkKBUQAsBAAGIABCkFCQpE1MkoMQQRFIGhRAYSpBILDG0JIgGIgBJSjIEIICAAAUyAiKmgMAkCRkMFAAGASjCQAQICAEEQZEwyBBOMQkgqhwETiEIARgYAANEAIBAoAoZUABRsAAAECIEGykDGbQJkAIAoYEMfAEgGQoBJoqBQAIACUAh6gCBAFAFb0QSh8KIASAIEIbIKJEAQIqCFgIKCkJBSMpSAIsKVAIAAIABFBABQIEAQAiQQE0ORgAXExMABAGCDhDIYABAAEAkAAACREcAAZQA8EINjARGApAFBEEgVECZRsAkFCyEkwgAAGAACOEBisgpIDICgXEgAAIAhAwCAAikgIAJAkDHlNAIiUTEADALACAEIICIaAEBUBAZIA4EwIGBBGSEIQMSIIUGAqAYBBCAihAgAAARJQBHKMEgAMgAZASAgEIEOwo0BREAJSACAILAEmEGADYAAakMCgCBoEYgIZAilEDaECWgTggCSIggkGkACpQAEMQICSmAACgKZASfQQQAVtKAYAAAcQVIUCgA9EgYIggCBUFZKrCEQqSoAGRQEoDIKCBBF+TKwL8AFEUEFxRECBCR5EolgACEAAIgKAARCYQAkSTAogkMIghQQoGCCAlSQAAglC5hgEQAiyEACEByGEQAAwBdBAAWgKABxhCAIRmYUAioAQkAECAFCQAKwADYAICEBADjAIYMACDAEhAIQEgATglMWMUJeoUESApAABIEYZAEgAABAiQ0iYLgRBQgwEIZIoZaAIEBoBxVbAQAAEAQAJCckSoACLIQLIqAAAIGgUTQcQoAjIiKBPQKRAQiAAh1pCAAgwZDhQIpACBAAKCEAqsKyAFKBEACYA1CIAADAAIgSiEQQkCAAJAh9mhBAcAxBAABABQwBEAEEqQBgMI4EAgCQFQkJQQIQQhFiIAiIDIjREYsYAmAAOsUWQIkAAAAakwJopJkhgQAZIaBAgDwgE6wDAJE5KihmaAAAQiFAGCchIIAwCtoSjJgEBSAwAgDwoAgJAgYAyzSCAo+IBIhCAQIIAEoGCASAsGBgIACChACkoQQQAA4KFEEgoAqChESGAIhKhhASAQIAAohAqAEACAA8NQQACAikQDhghEkMmLSwAcCQCJhMiDKITM7AIQ2SIAAYwAHIQDAADUEkIOFgAhFIQVAMEwjbYDLQIgMQNVAAAGAUAEtZDYcQ8YCp2CACAHDPAEoBEACAGCsoICTQOIJFCIwBoAAhAggCIC8pCAEugfIVCAyQQwQOAFIqgUAJQIQgQDADUAAQFCAwQBgAQiASAAIgiBYggSZAFBBKBAA7gCZQRAWCQRSkcAMARBUaIYoBAQAQCIgUQACATFUAgRAkAAIAACAiAFiQQJilUA5CIYQEawIL6CgQREVQCgAggAgoQAygZmASkACAxEAVYpxAAACkSAAAEAqCCEAwqAQiCATWAQAjgkFAaGAEEAoJAIAbCQGCECAAkCEpEDggIiIJEIgQAHKiAAiiQQQSihEBAAgQ0QHEJIAAhMokQqo4QVTARIxF4AtniE0BECDQGWqAAroDoq4EeAh4AKhRAAyo8SiEAESkAQRIBhQEVpbiACAwCRBAgAkaAAQCAIRQgQpgYYUAJJYAAAEEUAAAAAEIBANYIUIGIQEhIwgNhQwAgABQLFTggIAYAAE4MGKBEGSgAIgIUAQEAAAAgBsAAVABCIQASwAyuiZg2gwUAACQFChAwyICAgQAAAFAkUoASMNSBBaYCDQioArMRoR3A0koNQJYAmalARADBBAIYYAQAChMAJUpDBAqAQfs6ECAgRhA+AJIA4QgHAFoACJtAoQCACoghYAAAAAIFgCAGDI0AAXwDcpAJGASoCQROoEVAgABI4DQMAVKBBEkAokhpEQkiAgYVMqLVJAQwBQUIAAcwAigBBASLAAAAKAhIRQZMKEAYQkgEAA4EgogIAQFQUU4J8jQKYBggHIABAkglBEGKKQIJrIAAEAEFGIAQAASICoAIAgFQBQEBoLICAIkkIVmAGAIwEAgIBoAIIhTBAgdAKUlIAAAoRgBAqwIHYgKCAIAChVgUmSAoESBEYwQgggGIQmrIRRhIIFAwCAShIJG4CqIEAELIYsCDCAQCEAIFQFAAEQBQQUmXFEDGAF5gCVRIgAAABABGERBQEBgCCAAMi3Az4AASBJkiRJoCQCoBVLMAQgCYQYwAIqZACgCgQQggJSAQAAEggKIACgQgAVhBEAwJMHjBFBAgDqEhNADUUagCiIDBAJCoAYCAQBOAACIGJKVBTAJgJ0IIAgoYQAAAKBAEAFREQQA7ADgQBiIIHBiQSECKAUwxAAiWoBAECXAACAR4GTbCsEMTwnSebnB/wAgwE0qCS2VUvBAtpLACiSBIgAAQAgEhmBQQAoAEAAEIAkFSAABACABJJIKAiqjXMBQRGoIqIAAEAiEnpBkAAAIBCyMCAYYYBwAIQQCgYWEIIAgApBCIEAAAE=";
const ALPHA = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
function decode(b64) {
    const out = new Uint8Array((b64.length * 3) >> 2);
    let n = 0, buf = 0, bits = 0;
    for (let i = 0; i < b64.length; i++) {
        const v = ALPHA.indexOf(b64[i]);
        if (v < 0)
            continue;
        buf = (buf << 6) | v;
        bits += 6;
        if (bits >= 8) {
            bits -= 8;
            out[n++] = (buf >> bits) & 255;
        }
    }
    return out.subarray(0, n);
}
const waqfBits = decode(WAQF);
const procliticBits = decode(PROCLITIC);
function bit(table, i) {
    if (i < 0)
        return false;
    const byte = i >> 3;
    if (byte >= table.length)
        return false;
    return ((table[byte] >> (i & 7)) & 1) === 1;
}
function waqfMarked(word) {
    return bit(waqfBits, word);
}
function procliticOnset(word) {
    return bit(procliticBits, word);
}
Object.defineProperties(__e, { "waqfMarked": { enumerable: true, configurable: true, get: () => waqfMarked }, "procliticOnset": { enumerable: true, configurable: true, get: () => procliticOnset } });
return __e;
})();
// engine/ayah-ledger.js
const m23 = (() => {
const __e = {};


/**
 * One closed hypothesis over stored posteriors: ayahs in mushaf order, each word a contiguous
 * repeat arc and each ayah one too. The same forward sum the parallel phrase graph uses, plus
 * those repeat arcs. There is no phone-loop filler.
 */
function hypothesis(ayahs, idOf) {
    const ids = [];
    const repeats = [];
    const span = (start) => {
        const end = ids.length - 1;
        if (end >= start)
            repeats.push([start, end]);
    };
    for (const words of ayahs) {
        const ayahStart = ids.length;
        for (const word of words) {
            if (!word)
                continue;
            const start = ids.length;
            for (const phone of word)
                ids.push(idOf(phone));
            if (ids.length > start)
                span(start);
        }
        if (ids.length > ayahStart)
            span(ayahStart);
    }
    return { ids, repeats };
}
/**
 * How many nats the in-order text with `ayahs[drop]` removed beats the text that keeps it,
 * on frames `[from, to)`. Positive means the ayah is absent. Null when either sum is impossible.
 */
function absenceMargin(frames, idOf, ayahs, drop, from, to) {
    if (drop < 0 || drop >= ayahs.length || to <= from)
        return null;
    const read = hypothesis(ayahs, idOf);
    const skip = hypothesis(ayahs.filter((_, i) => i !== drop), idOf);
    if (!read.ids.length || !skip.ids.length)
        return null;
    const readNll = frames.nll(read.ids, from, to, read.repeats);
    const skipNll = frames.nll(skip.ids, from, to, skip.repeats);
    // A read path the frames cannot carry at all still loses to a finite skip. Both impossible is no evidence.
    if (!Number.isFinite(skipNll))
        return Number.isFinite(readNll) ? -Infinity : null;
    if (!Number.isFinite(readNll))
        return Infinity;
    return readNll - skipNll;
}
Object.defineProperties(__e, { "hypothesis": { enumerable: true, configurable: true, get: () => hypothesis }, "absenceMargin": { enumerable: true, configurable: true, get: () => absenceMargin } });
return __e;
})();
// engine/seam-excision.js
const m24 = (() => {
const __e = {};

const hypothesis = m23.hypothesis;
/** A held nasal after phones tentatively excised as surplus is a stopped nun, not
 * the previous word's tail. A bare nasal at the span's edge still strips normally.
 * The counterfactual neighbour fit must establish that these phones are surplus. */
function surplusNasal(raw) {
    return raw.replace(/([^āīūŋɱ§])ŋ+/gu, "$1ن");
}
/** Closed read versus each neighbour omitted, on the same remaining frames.
 * Each word may use its canonical or pausal form. Both competitors get the same
 * choices and contiguous word-repeat arcs; neither has a filler path. The third
 * word is right context, not another neighbour being certified. */
function excisedNeighbourMargins(frames, idOf, forms, from, to, cut) {
    if (forms.length !== 3 || forms.some(f => !f.length) || from < frames.startFrame || to > frames.endFrame ||
        cut[0] < from || cut[1] > to || cut[1] <= cut[0])
        return null;
    const best = (drop) => {
        let nll = Infinity;
        const paths = [[]];
        for (let i = 0; i < forms.length; i++) {
            if (i === drop)
                continue;
            const prev = paths.splice(0);
            for (const path of prev)
                for (const form of forms[i])
                    paths.push([...path, form]);
        }
        for (const path of paths) {
            // Singleton groups give exactly the ledger's word-repeat arcs, without
            // inventing a repeat of a partial ayah across this seam.
            const h = hypothesis(path.map(p => [p]), idOf);
            nll = Math.min(nll, frames.nll(h.ids, from, to, h.repeats, cut));
        }
        return nll;
    };
    const read = best(-1);
    if (!Number.isFinite(read))
        return null;
    return [best(0) - read, best(1) - read];
}
Object.defineProperties(__e, { "surplusNasal": { enumerable: true, configurable: true, get: () => surplusNasal }, "excisedNeighbourMargins": { enumerable: true, configurable: true, get: () => excisedNeighbourMargins } });
return __e;
})();
// engine/madd-drops.js
const m25 = (() => {
const __e = {};

const wordSkeletons = m7.wordSkeletons;
/** Madd letters in the reference inventory. A run of these at a word end is the long vowel. */
const MADD = new Set(["ā", "ī", "ū"]);
const CONSONANTS = new Set("ءبتثجحخدذرزسشصضطظعغفقكلمنهويɫʀQTBJD");
const isMaddLetter = (p) => MADD.has(p);
function isMaddCode(c) {
    return c === 0x0101 || c === 0x012b || c === 0x016b;
}
/**
 * Last consonant of the word once its final madd run is set aside. The duration of a connected madd is measured
 * from this consonant's onset to the next word's hamza.
 */
function stemConsonant(phonemes, start, end) {
    let i = end - 1;
    while (i >= start && MADD.has(phonemes[i]))
        i--;
    while (i >= start && !CONSONANTS.has(phonemes[i]))
        i--;
    return i;
}
const cache = new WeakMap();
function maddSites(index) {
    const hit = cache.get(index);
    if (hit)
        return hit;
    const ws = wordSkeletons(index);
    const empty = { munfasil: new Map(), drops: new Map() };
    if (!ws) {
        cache.set(index, empty);
        return empty;
    }
    const { skels, ids, idBySkel } = ws;
    const words = index.words;
    const phonemes = index.phonemes;
    const nWords = words.length;
    const munfasil = new Map();
    const drops = new Map();
    const byShortId = new Map();
    let candidateCount = 0;
    for (let i = 0; i < nWords - 1; i++) {
        const w = words[i];
        if (w.end <= w.start || !isMaddCode(phonemes.charCodeAt(w.end - 1)))
            continue;
        const n = words[i + 1];
        if (n.surah !== w.surah || n.ayah !== w.ayah || n.end <= n.start || phonemes.charCodeAt(n.start) !== 0x0621)
            continue;
        munfasil.set(i, i + 1);
        const sk = skels[i] ?? "";
        if (sk.length < 2)
            continue;
        const last = sk.charCodeAt(sk.length - 1);
        if (last !== 0x0627 && last !== 0x0648 && last !== 0x064a)
            continue;
        const shortId = idBySkel.get(sk.slice(0, -1));
        if (shortId === undefined)
            continue;
        if (i + 3 >= nWords || words[i + 3].surah !== w.surah)
            continue;
        const cand = { i, surah: w.surah, ayah: w.ayah, s1: ids[i + 1], s2: ids[i + 2], s3: ids[i + 3] };
        const list = byShortId.get(shortId);
        if (list)
            list.push(cand);
        else
            byShortId.set(shortId, [cand]);
        candidateCount++;
    }
    if (candidateCount > 0) {
        for (let j = 0; j + 4 <= nWords; j++) {
            const cands = byShortId.get(ids[j]);
            if (!cands)
                continue;
            const there = words[j];
            if (there.surah !== words[j + 3].surah)
                continue;
            if (there.end <= there.start || isMaddCode(phonemes.charCodeAt(there.end - 1)))
                continue;
            const id1 = ids[j + 1], id2 = ids[j + 2], id3 = ids[j + 3];
            for (let c = 0; c < cands.length; c++) {
                const cand = cands[c];
                if (drops.has(cand.i))
                    continue;
                if (cand.s1 !== id1 || cand.s2 !== id2 || cand.s3 !== id3)
                    continue;
                if (there.surah === cand.surah && there.ayah === cand.ayah)
                    continue;
                drops.set(cand.i, { next: cand.i + 1, alt: phonemes.slice(there.start, there.end) });
            }
        }
    }
    const sites = { munfasil, drops };
    cache.set(index, sites);
    return sites;
}
Object.defineProperties(__e, { "isMaddLetter": { enumerable: true, configurable: true, get: () => isMaddLetter }, "stemConsonant": { enumerable: true, configurable: true, get: () => stemConsonant }, "maddSites": { enumerable: true, configurable: true, get: () => maddSites } });
return __e;
})();
// engine/formula-slots.js
const m26 = (() => {
const __e = {};

const ayahLayout = m18.ayahLayout;
const wordSkeletons = m7.wordSkeletons;
const cache = new WeakMap();
/**
 * Pausal fillers of an ayah's final word after the identical two-word lead. The ayah boundary closes
 * the choice. Phones come from final occurrences, where the reference already has the pausal ending.
 * Mid-ayah words and indexes without mushaf text have no slots.
 */
function formulaSlots(index) {
    const hit = cache.get(index);
    if (hit)
        return hit;
    const slots = new Map();
    const ws = wordSkeletons(index);
    if (!ws) {
        cache.set(index, slots);
        return slots;
    }
    const { ids, uniqueCount } = ws;
    const { ayahFirst, ayahLast } = ayahLayout(index);
    const words = index.words;
    const phonemes = index.phonemes;
    const stride = uniqueCount;
    const useIntKey = stride > 0 && stride * stride < Number.MAX_SAFE_INTEGER;
    const groups = new Map();
    const multi = [];
    for (let a = 0; a < ayahLast.length; a++) {
        const first = ayahFirst[a];
        const i = ayahLast[a];
        if (i - first < 2)
            continue;
        if (words[i - 2].start === words[i - 2].end || words[i - 1].start === words[i - 1].end || words[i].start === words[i].end)
            continue;
        const key = useIntKey ? ids[i - 2] * stride + ids[i - 1] : `${ids[i - 2]}\0${ids[i - 1]}`;
        const v = groups.get(key);
        if (v === undefined)
            groups.set(key, i);
        else if (typeof v === "number") {
            const arr = [v, i];
            groups.set(key, arr);
            multi.push(arr);
        }
        else
            v.push(i);
    }
    // In order of each group's first member, as the string-keyed groups were.
    multi.sort((x, y) => x[0] - y[0]);
    for (let g = 0; g < multi.length; g++) {
        const group = multi[g];
        for (let a = 0; a < group.length; a++) {
            const i = group[a];
            const ownId = ids[i];
            const forms = new Set();
            for (let b = 0; b < group.length; b++) {
                const j = group[b];
                if (ownId === ids[j])
                    continue;
                const w = words[j];
                forms.add(phonemes.slice(w.start, w.end));
            }
            if (forms.size)
                slots.set(i, [...forms]);
        }
    }
    cache.set(index, slots);
    return slots;
}
Object.defineProperties(__e, { "formulaSlots": { enumerable: true, configurable: true, get: () => formulaSlots } });
return __e;
})();
// engine/legal-forms.js
const m27 = (() => {
const __e = {};


/** Legal pronunciations of one word: connected, then pausal (waqf), joined across ayah (wasl), and isolated. */
function legalForms(index, wi) {
    const own = index.phonemes.slice(index.words[wi].start, index.words[wi].end);
    if (!index.capabilities?.legalVariants)
        return [own];
    const wasl = index.waslForms?.[wi];
    return [...new Set([own, ...(index.waqfForms?.[wi] ?? []), ...(wasl ? [wasl] : []), ...(index.wordForms?.[wi] ?? [])])];
}
/**
 * Readings of the words `ws` in order: the canonical one, each word in `vary` swapped to each of its legal forms, and
 * the first and last swapped together (a stop before the span and one after it). At most `cap`, canonical first.
 */
function legalReadings(index, ws, vary, cap = 12) {
    const base = ws.map((wi) => index.phonemes.slice(index.words[wi].start, index.words[wi].end));
    const out = new Set([base.join("")]);
    ws.forEach((wi, i) => {
        if (vary.has(wi))
            for (const f of legalForms(index, wi))
                out.add(base.map((b, j) => (j === i ? f : b)).join(""));
    });
    if (ws.length > 1 && vary.has(ws[0]) && vary.has(ws[ws.length - 1])) {
        for (const f of legalForms(index, ws[0]))
            for (const g of legalForms(index, ws[ws.length - 1])) {
                out.add(base.map((b, j) => (j === 0 ? f : j === ws.length - 1 ? g : b)).join(""));
            }
    }
    return [...out].slice(0, cap);
}
Object.defineProperties(__e, { "legalForms": { enumerable: true, configurable: true, get: () => legalForms }, "legalReadings": { enumerable: true, configurable: true, get: () => legalReadings } });
return __e;
})();
// engine/checker.js
const m10 = (() => {
const __e = {};

const editPath = m11.align;
const EVENT_SCHEMA_VERSION = m12.EVENT_SCHEMA_VERSION;
const PosteriorFrames = m4.PosteriorFrames;
const CONSONANTS = m8.CONSONANTS;
const UNIT = m8.UNIT;
const alignSubstring = m8.alignSubstring;
const collapseHeld = m8.collapseHeld;
const deletionCost = m8.deletionCost;
const insertionCost = m8.insertionCost;
const subCost = m8.subCost;
const channelFromCounts = m13.channelFromCounts;
const spanLogP = m13.spanLogP;
const LISTENER_CHANNEL = m14.LISTENER_CHANNEL;
const insertionDropFit = m15.insertionDropFit;
const issueDropFit = m15.issueDropFit;
const ayahLayout = m18.ayahLayout;
const fatihaMeta = m18.fatihaMeta;
const normalizePhonemesForReference = m18.normalizePhonemesForReference;
const wordStartFn = m18.wordStartFn;
const lexicalWords = m9.lexicalWords;
const swapTailUnion = m21.swapTailUnion;
const minGapFrames = m16.minGapFrames;
const procliticOnset = m22.procliticOnset;
const waqfMarked = m22.waqfMarked;
const absenceMargin = m23.absenceMargin;
const excisedNeighbourMargins = m24.excisedNeighbourMargins;
const surplusNasal = m24.surplusNasal;
const PHRASE_PEAK = m7.PHRASE_PEAK;
const PHRASE_SWITCH = m7.PHRASE_SWITCH;
const letterSkeleton = m7.letterSkeleton;
const parallelPaths = m7.parallelPaths;
const wordSkeletons = m7.wordSkeletons;
const isMaddLetter = m25.isMaddLetter;
const maddSites = m25.maddSites;
const stemConsonant = m25.stemConsonant;
const formulaSlots = m26.formulaSlots;
const spanId = m19.spanId;
const slotSpans = m19.slotSpans;
const legalReadings = m27.legalReadings;
/** Leaving the current place for any word start in the window: a restart or repeat (back) or a skip (ahead). */
const JUMP = 2 * UNIT;
/** Per phoneme of evidence before the lock span that the alignment may drop as leading junk. */
const LEAD = 1;
/**
 * Per phoneme of a non-Quran phrase, far below any edit: where the written words fit the same phonemes as well, they
 * are the words. A waqf ending like ٱلْعَـٰلَمِينَ passes for آمين, and a free phrase there lets a skip take the word.
 * Only between words: a phrase inside a word would let a false start and a clipped retake share one visit around it.
 */
const PHRASE = 1 / 64;
/** A word is wrong above this weighted cost per reference phoneme it covers, with at least `MIN_WRONG_EDITS` plain edits. */
const WRONG = 0.3;
/**
 * Memorization costs: a different word changes consonants (`CONSONANTS`). Vowels, madd and the marks for qalqalah and
 * ghunna cost `SOFT` to change; a sound held longer or shorter (beside the same sound) costs `HELD`. Consonant edits
 * are hard.
 */
const SOFT = 3;
const HELD = 2;
/** A wrong word needs this many hard edits, or one in a word with at most one consonant. */
const MIN_HARD = 2;
/** Inserted phonemes between two words that make an added word. */
const MIN_ADDED = 3;
/** A visit counts as reciting the word once it covers this share of it; less is a cut-off attempt. */
const MIN_COVERAGE = 0.5;
/** Matched phonemes past an error's word that make the next word's onset. */
const ONSET = 3;
/** Phonemes kept while not anchored, to align from the lock span's start. */
const HISTORY = 160;
/** Phonemes kept when the tracker leaves the window: about what a jump holds before it commits. */
const AFTER_DROP = 24;
/** Above this many phonemes the window commits its older part, keeping the latest `KEEP`. */
const MAX_WINDOW = 240;
const KEEP = 120;
/** The window spans one ayah before the anchor and this many after the furthest recited word. */
const AHEAD_AYAHS = 2;
const PHRASE_MAX_COST = 0.3;
/** Consecutive words a lock off the declared passage spans before it counts as a deliberate jump. */
const JUMP_WORDS = 4;
/**
 * Below this cost per phoneme the lock's words also fit the declared passage: a wrong word that forms another ayah
 * shares most of its words with the passage, a deliberate jump doesn't.
 */
const FITS_PASSAGE = 0.35;
/** Nats by which the decoded words must beat the written ones over the local window for the error to stand. */
const SUPPORT = 10;
/**
 * A wrong word whose changed sounds the decoder heard below this mean confidence must win by twice the margin: on
 * degraded audio a confusable sound (ن for م, ف for ك) is heard at even odds with blank, yet a few of them sum past it.
 */
const UNSURE = 0.8;
/**
 * Manner that a held pausal final still separates on a phone band. Nasal hum, liquid (trill or lateral),
 * obstruent (stop or fricative) and glide. ن/م are one nasal; ف/ك are one obstruent, so those channel
 * pairs are not a contradiction. Ghunna marks take the nasal of ن/م; qalqala is not a manner.
 */
const MANNER = {
    "ن": "nasal", "م": "nasal", "ŋ": "nasal", "ɱ": "nasal",
    "ر": "liquid", "ل": "liquid", "ʀ": "liquid", "ɫ": "liquid",
    "و": "glide", "ي": "glide",
    "ء": "obstruent", "ب": "obstruent", "ت": "obstruent", "ث": "obstruent", "ج": "obstruent", "ح": "obstruent",
    "خ": "obstruent", "د": "obstruent", "ذ": "obstruent", "ز": "obstruent", "س": "obstruent", "ش": "obstruent",
    "ص": "obstruent", "ض": "obstruent", "ط": "obstruent", "ظ": "obstruent", "ع": "obstruent", "غ": "obstruent",
    "ف": "obstruent", "ق": "obstruent", "ك": "obstruent", "ه": "obstruent",
    Q: "obstruent", T: "obstruent", B: "obstruent", J: "obstruent", D: "obstruent",
};
/** Non-speech token the listener can emit. A frame gap the pause test labels is the other pause. */
const PAUSE_TOKEN = new Set("§");
/**
 * A dropped consonant-bearing ending takes a consonant plus a long vowel. A brisk murattal phoneme is two frames of
 * the 40 ms stride, and a long vowel is a madd of two counts, so both need 240 ms. A shorter hole between the
 * remaining word and the next onset was not spoken; a longer one can be a phone channel that blanked speech.
 */
const SUFFIX_HOLD_MS = (1 + 2) * 2 * 40;
const INF = Infinity;
const OP_START = 0;
const OP_INS = 1;
const OP_DIAG = 2;
const OP_DEL = 3;
const OP_JUMP = 4;
const OP_LEAD = 5;
const copyTextCache = new WeakMap();
function copyTextOf(index) {
    const hit = copyTextCache.get(index);
    if (hit)
        return hit;
    const { ayahFirst, ayahLast } = ayahLayout(index);
    const words = index.words;
    const ref = index.phonemes;
    const ws = wordSkeletons(index);
    const copyText = new Set();
    const skel = new Array(ayahFirst.length);
    const copies = new Map();
    for (let a = 0; a < ayahFirst.length; a++) {
        const first = ayahFirst[a];
        const last = ayahLast[a];
        let t = "";
        if (ws) {
            const skels = ws.skels;
            for (let i = first; i <= last; i++)
                t += `${skels[i]}\0`;
        }
        else if (index.wordText) {
            for (let i = first; i <= last; i++)
                t += `${letterSkeleton(index.wordText[i] ?? "")}\0`;
        }
        else {
            t = ref.slice(words[first].start, words[last].end);
        }
        if (!t)
            t = ref.slice(words[first].start, words[last].end);
        skel[a] = t;
        copies.set(t, (copies.get(t) ?? 0) + 1);
    }
    for (let a = 0; a < skel.length; a++) {
        if ((copies.get(skel[a]) ?? 0) > 1) {
            for (let w = ayahFirst[a]; w <= ayahLast[a]; w++)
                copyText.add(w);
        }
    }
    for (const s of slotSpans(index)) {
        const slot = new Set(s.slots);
        for (const st of s.starts)
            for (let off = 0; off < s.length; off++)
                if (!slot.has(off))
                    copyText.add(st + off);
    }
    copyTextCache.set(index, copyText);
    return copyText;
}
function createChecker(index, options = {}) {
    const policy = options.policy ?? {};
    const confirm = policy.confirm ?? { after: "delay", ms: 2500 };
    const afterOmissionWords = policy.confirmOmission?.afterWords;
    if (policy.confirmOmission !== undefined &&
        (afterOmissionWords === undefined || !Number.isSafeInteger(afterOmissionWords) || afterOmissionWords < 1)) {
        throw new RangeError("confirmOmission.afterWords must be a positive integer");
    }
    const refine = policy.refinements ?? {};
    const omissionDue = refine.omissionDue !== false;
    const minConfidence = policy.minConfidence ?? 0.6;
    const tokenId = new Map([...index.tokens].map((t, i) => [t, i + 1]));
    const frames = (policy.localWindow ?? true) ? new PosteriorFrames(index.tokens.size) : null;
    const support = typeof policy.localWindow === "object" ? policy.localWindow.nats : SUPPORT;
    const feat = options.features ?? {};
    const modernRef = Boolean(index.capabilities?.legalVariants);
    const verifySkips = () => feat.verifySkips ?? modernRef;
    const flankAnchor = feat.declaredFlankAnchor ?? (index.capabilities?.declaredFlankAnchor ?? modernRef);
    const occurrencesOn = feat.occurrences ?? (index.capabilities?.occurrences ?? modernRef);
    let occurrence = 1;
    const omissionChannel = channelFromCounts(options.channel ?? LISTENER_CHANNEL);
    const rankOmission = omissionChannel.phones.length > 0;
    const ref = index.phonemes;
    const words = index.words;
    const lexical = lexicalWords(index);
    const insertionEvidence = new Map();
    const insertionKey = (word, observed, from, to) => JSON.stringify([word.surah, word.ayah, word.word, observed, from, to]);
    // A completed seam remains in the streaming window over many pushes. Its
    // immutable rows and tokens need only be certified once. Coordinates in a
    // cached result are relative to that window, so commits may trim obs safely.
    const seamExcisionCache = new Map();
    const parallels = parallelPaths(index);
    const madd = maddSites(index);
    const formulas = formulaSlots(index);
    const allSpans = slotSpans(index);
    const spanById = new Map(allSpans.map((s) => [spanId(s), s]));
    /** Spans whose continuation already picked a copy. Their slots are no longer held. */
    const resolvedSpans = new Set();
    /** Spans the lock has sat in and not yet resolved. */
    const watching = new Set();
    /** Latest locked word. A span that the cursor has left falls back to the copy it is on. */
    let cursor = -1;
    const readAyah = new Map();
    const lockedAyah = new Map();
    /** Last ayah the lock finished, or the alignment read through. A flash of the next ayah does not move it. */
    let settled = -1;
    let lockSurah = -1;
    let pendingGap = null;
    const ledgerDone = new Set();
    /** Skips the fit already accepted. Re-asserted each window so a later alignment does not resolve them. */
    const ledgerIssues = new Map();
    /**
     * Ayah span of each accepted ledger skip. The seam can open in a later window, after this one has confirmed
     * and the anchor has moved, so the span outlives `ledgerIssues`.
     */
    const ledgerSpans = new Map();
    /** Obs index where the current push's phonemes start, so a new lock can own that chunk's frames. */
    let chunkFrom = 0;
    /**
     * Held slot accusations whose phones commit already trimmed. A locked step would have decided them; they wait
     * for the copy. The same-copy release confirms them, a move to the other copy drops them.
     */
    const frozen = new Map();
    const isWordStart = wordStartFn(index);
    const { ayahOf, ayahFirst, ayahLast } = ayahLayout(index);
    const { basmala } = fatihaMeta(index);
    const phrases = [...(options.phrases?.phrases.map(({ p }) => normalizePhonemesForReference(p, index)) ?? []),
        basmala];
    const nextWord = (wi) => {
        let k = wi + 1;
        while (k < words.length && words[k].end === words[k].start)
            k++;
        return k;
    };
    const prevWord = (wi) => {
        let k = wi - 1;
        while (k > 0 && words[k].end === words[k].start)
            k--;
        return k;
    };
    const wordIndex = (r) => words.findIndex((w) => w.surah === r.surah && w.ayah === r.ayah && w.word === r.word);
    const toRef = (i) => ({ surah: words[i].surah, ayah: words[i].ayah, word: words[i].word });
    /**
     * Free recitation latches onto the tracker's first lock as if it were declared, growing it as the reciter goes on,
     * so a wrong word that forms another ayah is still wrong; only a deliberate jump moves it.
     */
    const latched = !options.passage;
    let passage = options.passage && { from: wordIndex(options.passage.from), to: wordIndex(options.passage.to) };
    /** Off the passage by more than an ayah either side. */
    const offPassage = (wi) => !!passage && (ayahOf[wi] < ayahOf[passage.from] - 1 || ayahOf[wi] > ayahOf[passage.to] + 1);
    const fitsPassage = (from, to) => {
        const text = ref.slice(words[from].start, words[to].end);
        const a = alignSubstring(ref, words[passage.from].start, words[passage.to].end, text, isWordStart);
        return !!a && a.cost / UNIT / text.length < FITS_PASSAGE;
    };
    let frameMs = 0;
    let nowMs = 0;
    let trackerLocked = false;
    /** Aligning against the declared passage; false while following a deliberate jump off it. */
    let declared = !!passage;
    /** Phonemes since the last anchor (or the latest `HISTORY` while not anchored). */
    let obs = [];
    /**
     * Matched madd-munfasil lengths already scrolled out of the window, in frames from the stem consonant to the
     * next hamza. The threshold for a vowel drop is the shortest of these, plus any still in the window.
     */
    const pastMadd = [];
    /** The same silence the inner-waqf path labels: a blank of `GAP_PAD_S` between two phones. */
    const labelledPause = (prev) => {
        if (frameMs <= 0 || prev < 0 || prev + 1 >= obs.length)
            return false;
        let a = obs[prev].end + 1;
        const b = obs[prev + 1].start;
        if (frames && frames.startFrame >= 0 && a >= frames.startFrame && b <= frames.endFrame) {
            const id = tokenId.get(obs[prev].p);
            if (id)
                while (a < b) {
                    const row = frames.row(a);
                    let best = 0;
                    for (let i = 1; i < row.length; i++)
                        if (row[i] > row[best])
                            best = i;
                    if (best !== id)
                        break;
                    a++;
                }
        }
        if (b - a < minGapFrames(frameMs))
            return false;
        if (!frames || frames.startFrame < 0 || a < frames.startFrame || b > frames.endFrame)
            return true;
        const owns = Math.log(0.5);
        for (let f = a; f < b; f++)
            if (frames.row(f)[0] < owns)
                return false;
        return true;
    };
    /** Connected madds the alignment has both edges for. A pause between the words is not one of them. */
    const measureMadd = (aligned) => {
        const exact = new Map();
        const seen = new Set();
        for (const s of aligned)
            if (s.op === "diag" && ref[s.ref] === obs[s.obs].p) {
                exact.set(s.ref, s.obs);
                seen.add(index.wordAt(s.ref));
            }
        const out = [];
        for (const wi of seen) {
            const next = madd.munfasil.get(wi);
            if (next === undefined)
                continue;
            const cons = stemConsonant(ref, words[wi].start, words[wi].end);
            const hamza = words[next].start;
            const consObs = exact.get(cons);
            const hamzaObs = exact.get(hamza);
            if (cons < words[wi].start || consObs === undefined || hamzaObs === undefined || hamzaObs <= consObs)
                continue;
            const span = obs[hamzaObs].start - obs[consObs].start;
            if (span <= 0)
                continue;
            let pause = false;
            for (let k = consObs; k < hamzaObs && !pause; k++)
                pause = labelledPause(k);
            let matched = false;
            if (!pause)
                for (const s of aligned) {
                    if (s.op !== "diag" || s.obs <= consObs || s.obs >= hamzaObs)
                        continue;
                    if (s.ref < words[wi].start || s.ref >= words[wi].end)
                        continue;
                    if (ref[s.ref] === obs[s.obs].p && isMaddLetter(ref[s.ref]))
                        matched = true;
                }
            out.push({ word: wi, frame: obs[consObs].start, span, consObs, hamzaObs, pause, matched });
        }
        return out;
    };
    /**
     * Vowel-drop candidates shorter than every earlier matched madd in this session. A matched madd that is not
     * that short joins the baseline; a flagged drop does not, so one miss cannot lower the bar for the next.
     */
    const maddNow = (aligned) => {
        const hits = measureMadd(aligned).sort((a, b) => a.frame - b.frame);
        const baseline = pastMadd.map((p) => ({ ...p }));
        const flags = [];
        for (const m of hits) {
            const earlier = baseline.filter((b) => b.frame < m.frame);
            const min = earlier.reduce((n, b) => Math.min(n, b.span), Infinity);
            if (madd.drops.has(m.word) && !m.pause && earlier.length > 0 && m.span < min)
                flags.push(m);
            else if (m.matched && !m.pause && !baseline.some((b) => b.frame === m.frame))
                baseline.push({ frame: m.frame, span: m.span });
        }
        return { flags, baseline };
    };
    /** Word the window's alignment starts from; null while not anchored. */
    let anchor = null;
    let lead = 0;
    /** The anchor came from a tracker lock rather than a commit, so its first word is an edge. */
    let fromLock = false;
    let lo = 0;
    let hi = 0;
    let furthest = -1;
    const open = new Map();
    /** Words whose error was confirmed or ended uncertain; never reopened. */
    const decided = new Set();
    /** Word spans of already-confirmed skipped_passage warnings, so a broader later realignment does not duplicate them. */
    const confirmedSkips = [];
    const overlapsConfirmedSkip = (word, last) => confirmedSkips.some((s) => word <= s.last && s.word <= last);
    const emitted = [];
    let seq = 0;
    const event = (o, state, confidence) => {
        const { issue } = o;
        const conf = confidence ?? clarity(issue);
        const e = {
            type: "checker",
            v: EVENT_SCHEMA_VERSION,
            id: o.id,
            timeMs: nowMs,
            state,
            errorClass: issue.cls,
            location: toRef(issue.word),
            expected: ref.slice(words[issue.word].start, words[issue.last].end),
            ...(issue.heardUnion ? { observed: issue.heardUnion.observed } : issue.observed !== undefined ? { observed: issue.observed } : {}),
            confidence: conf,
            ...(occurrencesOn ? { occurrence: o.occurrence ?? occurrence } : {}),
            ...(o.due && state === "suspected" && { due: true }),
        };
        emitted.push(e);
        return e;
    };
    /** Mean decoder confidence over an error's phonemes; for an omission, the phonemes either side of the gap. */
    const clarity = (issue) => {
        const from = Math.max(0, Math.min(issue.obsFrom, obs.length - 1));
        const to = Math.min(obs.length, Math.max(issue.obsTo, from + 1));
        const span = issue.cls === "omitted_word" || issue.cls === "skipped_passage" ? obs.slice(Math.max(0, from - 3), to + 3) : obs.slice(from, to);
        return span.length ? span.reduce((a, p) => a + p.conf, 0) / span.length : 0;
    };
    const decide = (o, out, state) => {
        open.delete(o.issue.word);
        decided.add(o.issue.word);
        if (o.issue.cls === "skipped_passage" && overlapsConfirmedSkip(o.issue.word, o.issue.last)) {
            out.push(event(o, "resolved"));
            return;
        }
        const finalState = state ?? (sureOf(o) ? "confirmed" : "uncertain");
        if (o.issue.cls === "skipped_passage" && finalState === "confirmed") {
            confirmedSkips.push({ word: o.issue.word, last: o.issue.last });
        }
        out.push(event(o, finalState));
    };
    /** The steps of the window's latest alignment. */
    let steps = [];
    /**
     * Whether the posteriors over the error's word and a recited word either side favour what was decoded over the
     * written words by `SUPPORT`; null when there's no telling (no posteriors there, or a skipped passage).
     */
    const supported = (issue, requireFinite = false, margin) => {
        // Spelled surplus is structural. A likelihood contest over the neighbours is what loses the word.
        if (issue.lexicon)
            return null;
        // The madd's length was already compared with this reciter's own. One vowel does not move the forward sum.
        if (issue.madd)
            return null;
        if (!frames || frames.startFrame < 0 || (issue.cls === "skipped_passage" && !verifySkips()))
            return null;
        const heardAt = (wi) => steps.filter((s) => s.op === "diag" && index.wordAt(s.ref) === wi).map((s) => s.obs);
        const before = prevWord(issue.word);
        const after = issue.cls === "added_word" ? issue.word : nextWord(issue.last);
        const left = before < issue.word ? heardAt(before) : [];
        const right = after < words.length ? heardAt(after) : [];
        const from = left.length ? before : issue.word;
        const to = right.length ? after : issue.cls === "added_word" ? issue.word : issue.last;
        const at = (issue.supportRange ? [issue.supportRange[0], issue.supportRange[1] - 1] :
            [...left, ...right, ...(issue.obsTo > issue.obsFrom ? [issue.obsFrom, issue.obsTo - 1] : [])]).filter((k) => k >= 0 && k < obs.length);
        if (!at.length && !issue.wordLocal)
            return null;
        const ids = (s) => [...s].map((p) => tokenId.get(p) ?? 0);
        // The ending is a few phones. Over the word plus its neighbours the next word's labels take those frames and
        // the written word looks almost as likely; on the word's own frames the consonant has to be accounted for.
        if (issue.wordLocal && issue.obsTo > issue.obsFrom) {
            const a0 = obs[issue.obsFrom].start, b0 = obs[issue.obsTo - 1].end + 1;
            if (a0 < frames.startFrame || b0 > frames.endFrame)
                return null;
            const word = ref.slice(words[issue.word].start, words[issue.last].end);
            const need = margin ?? supportNeed(issue);
            const expectedNll = frames.nll(ids(word), a0, b0), observedNll = frames.nll(ids(issue.observed ?? ""), a0, b0);
            if (requireFinite && (!Number.isFinite(expectedNll) || !Number.isFinite(observedNll)))
                return null;
            return expectedNll - observedNll >= need;
        }
        // Same joint span as the edit comparison. A wide window that leaves the next word out lets its onset consonant
        // explain the ending a second time.
        if (issue.pair && issue.supportRange && issue.supportRange[1] > issue.supportRange[0]) {
            const a0 = obs[issue.supportRange[0]].start, b0 = obs[issue.supportRange[1] - 1].end + 1;
            if (a0 < frames.startFrame || b0 > frames.endFrame)
                return null;
            const through = nextWord(issue.last);
            const writtenPair = ref.slice(words[issue.word].start, words[through].end);
            const need = margin ?? supportNeed(issue);
            const expectedNll = frames.nll(ids(writtenPair), a0, b0), observedNll = frames.nll(ids(issue.pair), a0, b0);
            if (requireFinite && (!Number.isFinite(expectedNll) || !Number.isFinite(observedNll)))
                return null;
            return expectedNll - observedNll >= need;
        }
        if (!at.length)
            return null;
        const f0 = obs[Math.min(...at)].start;
        const f1 = obs[Math.max(...at)].end + 1;
        if (f0 < frames.startFrame || f1 > frames.endFrame)
            return null;
        if (issue.phrase && issue.supportRange) {
            const collapse = (t) => collapseHeld([...t]).join("");
            const altNll = frames.nll(ids(collapse(issue.phrase.alt)), f0, f1);
            // A written phrase the frames cannot carry at all still loses to a finite parallel. NaN (both impossible)
            // is not evidence either way.
            if (!Number.isFinite(altNll))
                return requireFinite ? null : false;
            const writtenIds = ids(collapse(issue.phrase.written));
            return frames.nll(writtenIds, f0, f1) - altNll >= issue.phrase.need;
        }
        const span = (a, b) => (a < b ? ref.slice(words[a].start, words[b - 1].end) : "");
        const written = ref.slice(words[from].start, words[to].end);
        const observed = issue.observed ?? "";
        const decoded = issue.cls === "added_word"
            ? span(from, issue.word) + observed + span(issue.word, to + 1)
            : span(from, issue.word) + (issue.cls === "wrong_word" ? observed : "") + span(issue.last + 1, to + 1);
        const need = margin ?? supportNeed(issue);
        // A skip's written labels can outnumber the frames between its flanks: CTC cannot read them there at all.
        const nll = (labels, a, b) => issue.cls === "skipped_passage" && labels.length > b - a ? Infinity : frames.nll(labels, a, b);
        const expectedNll = nll(ids(written), f0, f1), observedNll = nll(ids(decoded), f0, f1);
        if (requireFinite && (!Number.isFinite(expectedNll) || !Number.isFinite(observedNll)))
            return null;
        if (!modernRef)
            return expectedNll - observedNll >= need;
        const leftWords = wordRange(from, issue.word);
        const rightWords = issue.cls === "added_word" ? wordRange(issue.word, to + 1) : wordRange(issue.last + 1, to + 1);
        const middle = issue.cls === "added_word" ? [] : wordRange(issue.word, issue.last + 1);
        const writtenForms = legalReadings(index, [...leftWords, ...middle, ...rightWords], new Set([...leftWords, ...rightWords, ...(middle.length === 1 ? middle : [])]), 8).map(ids);
        const leftForms = legalReadings(index, leftWords, new Set(leftWords), 3);
        const rightForms = legalReadings(index, rightWords, new Set(rightWords), 3);
        const middleSaid = issue.cls === "omitted_word" || issue.cls === "skipped_passage" ? "" : observed;
        const decodedForms = [...new Set(leftForms.flatMap((l) => rightForms.map((r) => l + middleSaid + r)))].map(ids);
        const e = Math.min(...writtenForms.map((w) => nll(w, f0, f1)));
        const o = Math.min(...decodedForms.map((d) => nll(d, f0, f1)));
        return e - o >= need;
    };
    const wordRange = (a, b) => Array.from({ length: Math.max(0, b - a) }, (_, i) => a + i);
    /**
     * Declared-mode flank anchoring: with no tracker lock, every flank word the passage has must be heard locally, at
     * least `ONSET` (or all, if shorter) of its phonemes matched exactly. An error between unanchored flanks is the
     * alignment drifting over other audio, not a mistake.
     */
    const flankHeld = (issue) => {
        if (!flankAnchor || trackerLocked || !declared || !passage)
            return true;
        const anchored = (wi) => {
            const need = Math.min(ONSET, words[wi].end - words[wi].start);
            let n = 0;
            for (const s of steps)
                if (s.op === "diag" && index.wordAt(s.ref) === wi && ref[s.ref] === obs[s.obs]?.p)
                    n++;
            return n >= need;
        };
        const before = prevWord(issue.word);
        const after = issue.cls === "added_word" ? issue.word : nextWord(issue.last);
        const inside = (wi) => wi >= passage.from && wi <= passage.to;
        const flanks = [before < issue.word ? before : -1, after < words.length ? after : -1].filter((wi) => wi >= 0 && inside(wi));
        return flanks.length > 0 && flanks.every(anchored);
    };
    /** Non-speech and concealed-nasal tokens at the edges of a heard span. They are not part of the word. */
    const waqfEdge = new Set("ŋɱ§");
    const stripEdge = (s) => {
        let a = 0, b = s.length;
        while (a < b && waqfEdge.has(s[a]))
            a++;
        while (b > a && waqfEdge.has(s[b - 1]))
            b--;
        return s.slice(a, b);
    };
    /** The heard word with phrase-labelled pauses removed and waqf tails stripped. */
    const heardSpan = (issue) => {
        const from = Math.max(0, issue.obsFrom);
        const to = Math.min(obs.length, issue.obsTo);
        const live = from < to ? obs.slice(from, to).filter((p) => !p.junk).map((p) => p.p).join("") : "";
        return stripEdge(live || issue.observed || "");
    };
    const consonantCount = (s) => collapseHeld([...s]).filter((p) => CONSONANTS.has(p)).length;
    /** Manner of the last consonant run after waqf tails are stripped. Null when no consonant remains. */
    const lastManner = (phones) => {
        const bare = stripEdge(phones);
        for (let i = bare.length - 1; i >= 0; i--) {
            const m = MANNER[bare[i]];
            if (m)
                return m;
        }
        return null;
    };
    /** The isolated pausal form's final consonant. Connected text when the index has no pause form. */
    const pausalManner = (wi) => lastManner(index.isolatedWordForms?.[wi] || ref.slice(words[wi].start, words[wi].end));
    /** A manner mismatch is sure without the 0.6 cut. The weak-evidence gate still reads the changed phones. */
    const heardSure = (issue) => issue.manner === true || clarity(issue) >= minConfidence;
    /**
     * Nats the decoded hypothesis must win by. A per-word substitution that does not spell another mushaf word
     * (not the written word, not a word or prefix within ±3) clears twice `SUPPORT`, unless the span has more
     * consonants than the written word: that extra speech is the next word's, and today's margin still owns it.
     * A manner mismatch replaces that lexical doubling. The weak-evidence gate still asks for twice `SUPPORT`.
     * A spelled word keeps today's margin.
     */
    const supportNeed = (issue) => {
        const weak = issue.cls === "wrong_word" && changedClarity(issue) < UNSURE;
        // The lexical doubling is the gate a manner mismatch replaces. Weak evidence still doubles.
        if (issue.manner)
            return weak ? 2 * support : support;
        if (issue.stringPath) {
            const heard = heardSpan(issue);
            const written = ref.slice(words[issue.word].start, words[issue.last].end);
            if (consonantCount(heard) <= consonantCount(written) && lexical.surplusWord(issue.word, heard) === null)
                return 2 * support;
        }
        return weak ? 2 * support : support;
    };
    /** Mean decoder confidence over a wrong word's decoded phonemes that differ from the written word. */
    const changedClarity = (issue) => {
        const heard = obs.slice(Math.max(0, issue.obsFrom), issue.obsTo);
        const changed = editPath(ref.slice(words[issue.word].start, words[issue.last].end), heard.map((p) => p.p).join(""))
            .flatMap((o) => (o.op === "sub" || o.op === "ins" ? [heard[o.obsAt].conf] : []));
        return changed.length ? changed.reduce((a, c) => a + c, 0) / changed.length : 1;
    };
    /** Heard phonemes after the issue, up to `to`, against the anchor with the word at `cutAt` removed. */
    const continuationFit = (issue, cutAt, to) => {
        const from = words[issue.word]?.start;
        if (from === undefined || cutAt <= from || from >= hi || cutAt > hi)
            return null;
        const heard = obs.slice(issue.obsTo, to).map((p) => p.p).join("");
        return issueDropFit(ref.slice(from, hi), ref.slice(cutAt, hi), heard);
    };
    /** An added word: delete its heard phones and align what follows to the anchor, which still contains that word. */
    const insertionFit = (issue, to) => {
        const from = words[issue.word]?.start;
        if (from === undefined || issue.obsTo <= issue.obsFrom || to <= issue.obsTo || from >= hi)
            return null;
        const heard = obs.slice(issue.obsFrom, to).map((p) => p.p).join("");
        const kept = obs.slice(issue.obsTo, to).map((p) => p.p).join("");
        return insertionDropFit(ref.slice(from, hi), heard, kept);
    };
    /** Every issue open now ends `uncertain` and is never reopened. A real lock loss still does this to all of them. */
    const sealAll = (out) => {
        for (const o of [...open.values()]) {
            open.delete(o.issue.word);
            decided.add(o.issue.word);
            out.push(event(o, "uncertain"));
        }
    };
    /**
     * A misfit hold. An issue stays open when its own edit makes the heard words up to the next open issue fit the
     * anchor again: the edited fit beats the unedited fit by the commit margin and falls below the misfit cost.
     * An omission or a wrong word deletes that written word. An added word deletes its heard phones instead and
     * keeps the phones that follow, against the anchor text those phones are. Anything else is downgraded as on a
     * lock loss.
     */
    const sealOpen = (out, skip) => {
        const ordered = [...open.values()].sort((a, b) => a.issue.obsFrom - b.issue.obsFrom);
        const keep = new Set();
        for (const o of ordered) {
            const next = ordered.find((x) => x.issue.obsFrom > o.issue.obsTo);
            const to = next ? next.issue.obsFrom : obs.length;
            const fit = continuationFit(o.issue, words[o.issue.word].end, to);
            const inserted = o.issue.cls === "added_word" ? insertionFit(o.issue, to) : null;
            if (fit?.explains || inserted?.explains)
                keep.add(o.issue.word);
        }
        for (const o of [...open.values()]) {
            if (keep.has(o.issue.word) || skip?.has(o.issue.word))
                continue;
            open.delete(o.issue.word);
            decided.add(o.issue.word);
            out.push(event(o, "uncertain"));
        }
    };
    const noteSpan = (wi) => {
        if (wi < 0)
            return;
        for (const s of allSpans) {
            const id = spanId(s);
            if (resolvedSpans.has(id) || watching.has(id))
                continue;
            if (s.starts.some((st) => wi >= st && wi < st + s.length))
                watching.add(id);
        }
    };
    /** A differing slot of a span the lock is still inside. Accusations there wait for the continuation. */
    const heldSlot = (wi) => {
        for (const id of watching) {
            if (resolvedSpans.has(id))
                continue;
            const s = spanById.get(id);
            if (!s)
                continue;
            for (const st of s.starts)
                for (const off of s.slots)
                    if (st + off === wi)
                        return true;
        }
        return false;
    };
    const slotWords = () => {
        const out = new Set();
        for (const id of watching) {
            if (resolvedSpans.has(id))
                continue;
            const s = spanById.get(id);
            if (!s)
                continue;
            for (const st of s.starts)
                for (const off of s.slots)
                    out.add(st + off);
        }
        return out;
    };
    const resolveWatching = () => {
        for (const id of watching)
            resolvedSpans.add(id);
        watching.clear();
    };
    const sureOf = (o) => ((declared && !latched) || trackerLocked) && heardSure(o.issue) && supported(o.issue) !== false && flankHeld(o.issue);
    /** Confirm frozen slot accusations, or drop the ones that named the copy the continuation rejected. */
    const releaseFrozen = (out, drop, from = -1, end = Infinity) => {
        for (const [wi, f] of [...frozen]) {
            if (wi < from || wi >= end)
                continue;
            frozen.delete(wi);
            decided.add(f.o.issue.word);
            out.push(event(f.o, drop ? "resolved" : (f.sure ? "confirmed" : "uncertain")));
        }
    };
    const freezeSlot = (wi, o) => {
        if (frozen.has(wi))
            return;
        frozen.set(wi, { o, sure: sureOf(o) });
        open.delete(wi);
    };
    /** True while the cursor is still inside a watched span or on its first few continuation words. */
    const spanStillOpen = (wi) => {
        for (const id of watching) {
            if (resolvedSpans.has(id))
                continue;
            const s = spanById.get(id);
            if (!s)
                continue;
            if (s.starts.some((st) => wi >= st && wi < st + s.length + 4))
                return true;
        }
        return false;
    };
    /**
     * The continuation picked the other member. Slot accusations named the old copy, so they drop. Every other
     * decision stays, and the phones stay in the window a locked step already committed: no fresh-lock `lead`, no
     * slice of the word-1 gap. The anchor slides onto the parallel text and the next step keeps appending.
     */
    const rebase = (from, to, out) => {
        const span = allSpans.find((s) => s.starts.includes(from) && s.starts.includes(to));
        if (!span || anchor === null)
            return;
        const delta = to - from;
        const end = from + span.length;
        const slotAt = new Set(span.slots.map((off) => from + off));
        for (const wi of [...open.keys()]) {
            if (wi < from || wi >= end)
                continue;
            const o = open.get(wi);
            open.delete(wi);
            if (slotAt.has(wi))
                out.push(event(o, "resolved"));
            else {
                const moved = o.issue.word + delta;
                // The in-order word was already accused (the real skip). Close the copy's duplicate instead of reopening it.
                if (decided.has(moved)) {
                    decided.add(o.issue.word);
                    out.push(event(o, "resolved"));
                }
                else {
                    const issue = { ...o.issue, word: moved, last: o.issue.last + delta };
                    open.set(issue.word, { ...o, issue });
                }
            }
        }
        releaseFrozen(out, true, from, end);
        for (const w of [...decided])
            if (w >= from && w < end && !slotAt.has(w))
                decided.add(w + delta);
        for (const [w, last] of [...ledgerSpans]) {
            if (w < from || w >= end)
                continue;
            ledgerSpans.delete(w);
            // A whole ayah sits inside the span, so the end slides with the start. A slot was the other copy.
            if (!slotAt.has(w))
                ledgerSpans.set(w + delta, last + delta);
        }
        for (const sk of [...confirmedSkips]) {
            if (sk.word >= from && sk.word < end && !slotAt.has(sk.word)) {
                confirmedSkips.push({ word: sk.word + delta, last: sk.last + delta });
            }
        }
        if (anchor >= from && anchor <= end)
            anchor += delta;
        else if (anchor < from)
            anchor = to;
        if (furthest >= from && furthest < end)
            furthest += delta;
        if (furthest < anchor)
            furthest = anchor;
        if (passage) {
            passage.from += delta;
            passage.to = Math.max(passage.from, passage.to + delta);
        }
        clearLedger();
        // The next lock in this same batch is the continuation. Score it against the slid window, not the copy's.
        const ayah = ayahOf[anchor];
        lo = words[ayahFirst[Math.max(0, ayah - 1)]].start;
        const far = ayahOf[Math.max(anchor, furthest)];
        hi = words[ayahLast[Math.min(ayahLast.length - 1, far + AHEAD_AYAHS)]].end;
    };
    const dropAnchor = (out) => {
        // A fit that already accepted a skip has its evidence. The lock leaving is the same as the passage ending.
        for (const wi of [...ledgerIssues.keys()]) {
            const o = open.get(wi);
            ledgerIssues.delete(wi);
            if (!o)
                continue;
            open.delete(wi);
            decided.add(wi);
            const finalState = sureOf(o) ? "confirmed" : "uncertain";
            if (o.issue.cls === "skipped_passage" && finalState === "confirmed") {
                confirmedSkips.push({ word: o.issue.word, last: o.issue.last });
            }
            out.push(event(o, finalState));
        }
        sealAll(out);
        anchor = null;
        furthest = -1;
        obs = obs.slice(-AFTER_DROP);
        // Ayahs already read stay read, so the next lock can still close a gap this jump opened.
    };
    const clearLedger = () => {
        readAyah.clear();
        lockedAyah.clear();
        settled = -1;
        lockSurah = -1;
        pendingGap = null;
        ledgerIssues.clear();
    };
    const growSpan = (map, ayah, word, frameFrom, frameTo) => {
        const h = map.get(ayah);
        if (!h)
            map.set(ayah, { wordFrom: word, wordTo: word, frameFrom, frameTo });
        else {
            h.wordFrom = Math.min(h.wordFrom, word);
            h.wordTo = Math.max(h.wordTo, word);
            h.frameFrom = Math.min(h.frameFrom, frameFrom);
            h.frameTo = Math.max(h.frameTo, frameTo);
        }
    };
    /** Letter identity of an ayah. A refrain copy occurs among its neighbours; a skipped unique ayah does not. */
    const ayahText = (ayah) => {
        const ws = wordSkeletons(index);
        let s = "";
        if (ws) {
            const skels = ws.skels;
            for (let i = ayahFirst[ayah]; i <= ayahLast[ayah]; i++)
                s += `${skels[i]}\0`;
        }
        else {
            for (let i = ayahFirst[ayah]; i <= ayahLast[ayah]; i++)
                s += `${letterSkeleton(index.wordText?.[i] ?? "")}\0`;
        }
        return s || ref.slice(words[ayahFirst[ayah]].start, words[ayahLast[ayah]].end);
    };
    /**
     * Refrain words (an ayah whose letter text occurs again) and the shared words of a near-duplicate span.
     * The word a span's members disagree on is the slot, not duplicate text.
     */
    const copyText = copyTextOf(index);
    const wordPhones = (from, to) => {
        const out = [];
        for (let i = from; i <= to; i++)
            out.push(ref.slice(words[i].start, words[i].end));
        return out;
    };
    const spanFrames = (ayah) => readAyah.get(ayah) ?? lockedAyah.get(ayah);
    /**
     * Frames still needed for an open gap: the left neighbour's speech, until the skip-versus-read sum runs.
     * Null when nothing is waiting, so the window drops frames as before.
     */
    const ledgerFloor = () => {
        if (!pendingGap || !frames)
            return null;
        const span = spanFrames(pendingGap.left);
        return span ? span.frameFrom : null;
    };
    /** The tracker locked on `right` having come from `left`. Score once the right ayah is in, or the passage moves on. */
    const closeGap = (out, issues, left, right, force) => {
        if (!frames || frames.startFrame < 0 || words[ayahFirst[left]].surah !== words[ayahFirst[right]].surah)
            return;
        const rightLock = lockedAyah.get(right);
        const rightRead = readAyah.get(right);
        const wordTo = Math.max(rightLock?.wordTo ?? -1, rightRead?.wordTo ?? -1);
        if (!force && wordTo < ayahLast[right] && settled <= right)
            return;
        if (pendingGap && pendingGap.left === left && pendingGap.right === right)
            pendingGap = null;
        const leftSpan = spanFrames(left);
        const rightTo = Math.max(rightLock?.frameTo ?? 0, rightRead?.frameTo ?? 0);
        if (!leftSpan || wordTo < ayahFirst[right] || rightTo <= leftSpan.frameFrom)
            return;
        if (leftSpan.frameFrom < frames.startFrame || rightTo > frames.endFrame)
            return;
        const leftTo = Math.max(leftSpan.wordTo, lockedAyah.get(left)?.wordTo ?? -1);
        const leftWords = wordPhones(Math.max(ayahFirst[left], leftSpan.wordFrom), Math.min(ayahLast[left], leftTo));
        const rightWords = wordPhones(ayahFirst[right], Math.min(ayahLast[right], wordTo));
        const idOf = (p) => tokenId.get(p) ?? 0;
        let at = 0;
        const boundary = rightLock?.frameFrom ?? rightRead?.frameFrom ?? rightTo;
        for (let i = 0; i < obs.length; i++)
            if (obs[i].start < boundary)
                at = i;
        for (let a = left + 1; a < right; a++) {
            if (ayahFinished(a) || ledgerDone.has(a))
                continue;
            if (ayahText(a) === ayahText(left) || ayahText(a) === ayahText(right))
                continue;
            const n = words.slice(ayahFirst[a], ayahLast[a] + 1).filter((w) => w.end > w.start).length;
            if (n < 3)
                continue;
            const margin = absenceMargin(frames, idOf, [leftWords, wordPhones(ayahFirst[a], ayahLast[a]), rightWords], 1, leftSpan.frameFrom, rightTo);
            ledgerDone.add(a);
            if (margin === null || margin < PHRASE_SWITCH)
                continue;
            const wi = ayahFirst[a];
            if (decided.has(wi) || heldSlot(wi) || overlapsConfirmedSkip(wi, ayahLast[a]))
                continue;
            const openIssue = open.get(wi);
            if (openIssue && openIssue.issue.cls !== "wrong_word" && openIssue.issue.cls !== "omitted_word") {
                // The seam already keyed this ayah. Remember the ayah so a later seam on the same run can be dropped.
                if (openIssue.issue.cls === "skipped_passage")
                    ledgerSpans.set(wi, ayahLast[a]);
                continue;
            }
            const existing = issues.get(wi);
            if (existing && existing.cls !== "wrong_word" && existing.cls !== "omitted_word") {
                if (existing.cls === "skipped_passage")
                    ledgerSpans.set(wi, ayahLast[a]);
                continue;
            }
            if (openIssue) {
                open.delete(wi);
                out.push(event(openIssue, "resolved"));
            }
            const issue = { cls: "skipped_passage", word: wi, last: ayahLast[a], obsFrom: at, obsTo: at };
            ledgerIssues.set(wi, issue);
            ledgerSpans.set(wi, issue.last);
            issues.set(wi, issue);
        }
    };
    const keepLedger = (issues) => {
        for (const [wi, issue] of [...ledgerIssues]) {
            if (decided.has(wi) || ayahFinished(ayahOf[wi])) {
                ledgerIssues.delete(wi);
                // Confirmed skips stay. A finished ayah was read, so the skip did not stand.
                if (!decided.has(wi))
                    ledgerSpans.delete(wi);
                continue;
            }
            // A wrong or omitted word on this ayah start is the skip misfiled. The fit already chose.
            const now = issues.get(wi);
            if (!now || now.cls === "wrong_word" || now.cls === "omitted_word")
                issues.set(wi, issue);
        }
    };
    const ayahFinished = (ayah) => (lockedAyah.get(ayah)?.wordTo ?? -1) >= ayahLast[ayah] || (readAyah.get(ayah)?.wordTo ?? -1) >= ayahLast[ayah];
    const noteLock = () => {
        if (cursor < 0 || !obs.length)
            return;
        const ayah = ayahOf[cursor];
        const surah = words[ayahFirst[ayah]].surah;
        const from = obs[Math.min(chunkFrom, obs.length - 1)];
        const to = obs.at(-1);
        growSpan(lockedAyah, ayah, cursor, from.start, to.end + 1);
        if (surah !== lockSurah) {
            settled = -1;
            lockSurah = surah;
            pendingGap = null;
        }
        if (settled < 0) {
            if (ayahFinished(ayah))
                settled = ayah;
            return;
        }
        if (ayah > settled + 1 && pendingGap?.right !== ayah && words[ayahFirst[settled]].surah === surah
            && ayah - settled <= AHEAD_AYAHS + 1) {
            pendingGap = { left: settled, right: ayah };
        }
        if (ayahFinished(ayah) && ayah > settled)
            settled = ayah;
    };
    const setWindow = () => {
        const a = ayahOf[anchor];
        lo = words[ayahFirst[Math.max(0, a - 1)]].start;
        const cursorAyah = cursor >= 0 && words[cursor].surah === words[anchor].surah && ayahOf[cursor] >= a && ayahOf[cursor] - a <= 6
            ? ayahOf[cursor]
            : a;
        const f = Math.max(ayahOf[Math.max(anchor, furthest)], cursorAyah);
        hi = words[ayahLast[Math.min(ayahLast.length - 1, f + AHEAD_AYAHS)]].end;
    };
    /** Per-window cost tables: every cell cost depends only on the window position and the heard phoneme. */
    let costLo = -1;
    let costHi = -1;
    let delCost = new Float64Array(0);
    const rowCosts = new Map();
    /** `align`'s table as the last call left it: the rows for its first `rows` heard phonemes (`heard`, `junk`). */
    const dp = {
        lo: -1, hi: -1, a0: -1, lead: -1, rows: 0,
        d: new Float64Array(0), op: new Uint8Array(0), jumpFrom: new Int32Array(0),
        heard: [], junk: [],
    };
    const costsFor = (p) => {
        let c = rowCosts.get(p);
        if (!c) {
            const n = hi - lo;
            c = { sub: new Float64Array(n), ins: new Float64Array(n + 1) };
            for (let i = 0; i < n; i++)
                c.sub[i] = subCost(ref[lo + i], p);
            for (let i = 0; i <= n; i++)
                c.ins[i] = insertionCost(ref, lo + i, p, hi);
            rowCosts.set(p, c);
        }
        return c;
    };
    /** Weighted alignment of the window's phonemes from the anchor, with jump arcs to every word start in the window. */
    const align = () => {
        if (lo !== costLo || hi !== costHi) {
            costLo = lo;
            costHi = hi;
            rowCosts.clear();
            delCost = new Float64Array(hi - lo);
            for (let i = 0; i < hi - lo; i++) {
                const at = lo + i;
                // The listener can shorten any doubled sound, including a shadda, without dropping the word.
                delCost[i] = ref[at] === ref[at - 1] || ref[at] === ref[at + 1] ? HELD : deletionCost(ref, at);
            }
        }
        const a0 = words[anchor].start - lo;
        const n = hi - lo;
        const m = obs.length;
        const w = n + 1;
        // Row j of the table depends only on the window (lo, hi), the anchor, `lead` and the heard phonemes up to j (each
        // phoneme's sound and junk mark, and the sound before it). The last alignment's rows are kept, and a call computes
        // only the rows after the longest prefix that is unchanged, the same values in the same order: the window's
        // phonemes grow by a cell at a time, so most rows are the previous call's.
        if (dp.lo !== lo || dp.hi !== hi || dp.a0 !== a0 || dp.lead !== lead) {
            dp.lo = lo;
            dp.hi = hi;
            dp.a0 = a0;
            dp.lead = lead;
            dp.rows = 0;
        }
        let kept = Math.min(dp.rows, m);
        for (let j = 0; j < kept; j++) {
            const h = obs[j];
            if (dp.heard[j] !== h || dp.junk[j] !== !!h.junk) {
                kept = j;
                break;
            }
        }
        if ((m + 1) * w > dp.d.length) {
            const size = 2 * (m + 1) * w;
            const d = new Float64Array(size);
            const op = new Uint8Array(size);
            d.set(dp.d.subarray(0, (kept + 1) * w));
            op.set(dp.op.subarray(0, (kept + 1) * w));
            dp.d = d;
            dp.op = op;
        }
        if (m + 1 > dp.jumpFrom.length) {
            const jumpFrom = new Int32Array(2 * (m + 1));
            jumpFrom.set(dp.jumpFrom.subarray(0, kept + 1));
            dp.jumpFrom = jumpFrom;
        }
        const { d, op, jumpFrom } = dp;
        // Indexed loops over typed arrays, and the per-row facts read once: the app runs this in JavaScriptCore
        // without a JIT, where every iterator, property read and call in the inner loop is paid in full.
        let startCount = 0;
        const starts = new Int32Array(n + 1);
        const between = new Uint8Array(n + 1);
        for (let i = 0; i <= n; i++) {
            if (isWordStart(lo + i)) {
                starts[startCount++] = i;
                between[i] = 1;
            }
        }
        between[n] = 1;
        const jumps = (j) => {
            const row = j * w;
            let k = 0;
            let low = d[row];
            for (let i = 1; i <= n; i++) {
                const v = d[row + i];
                if (v < low) {
                    low = v;
                    k = i;
                }
            }
            jumpFrom[j] = k;
            const via = low + JUMP;
            for (let x = 0; x < startCount; x++) {
                const at = row + starts[x];
                if (via < d[at]) {
                    d[at] = via;
                    op[at] = OP_JUMP;
                }
            }
        };
        if (dp.rows === 0 || kept === 0) {
            d.fill(INF, 0, w);
            op.fill(OP_START, 0, w);
            d[a0] = 0;
            op[a0] = OP_START;
            for (let i = a0 + 1; i <= n; i++) {
                d[i] = d[i - 1] + delCost[i - 1];
                op[i] = OP_DEL;
            }
            jumps(0);
        }
        for (let j = kept + 1; j <= m; j++) {
            const p = obs[j - 1].p;
            const { sub, ins: insCost } = costsFor(p);
            // A repeated decoded sound can be lengthening even at a word edge, where the reference has no matching run.
            // Use the same held-sound charge as judging; keep ordinary insertion costs for unrelated speech.
            const noise = p === obs[j - 2]?.p ? HELD : UNIT;
            const row = j * w;
            const prev = row - w;
            const junk = obs[j - 1].junk;
            const leadAt = j <= lead ? a0 : -1;
            // Column 0: no diagonal or deletion into it.
            {
                const ins = d[prev] + (junk && between[0] ? PHRASE : leadAt === 0 ? LEAD : insCost[0] < noise ? insCost[0] : noise);
                d[row] = ins < INF ? ins : INF;
                op[row] = ins < INF && leadAt === 0 ? OP_LEAD : OP_INS;
            }
            let left = d[row];
            for (let i = 1; i <= n; i++) {
                let best = d[prev + i - 1] + sub[i - 1];
                let o = OP_DIAG;
                let extra;
                if (junk && between[i])
                    extra = PHRASE;
                else if (i === leadAt)
                    extra = LEAD;
                else {
                    const c = insCost[i];
                    extra = c < noise ? c : noise;
                }
                const ins = d[prev + i] + extra;
                if (ins < best) {
                    best = ins;
                    o = i === leadAt ? OP_LEAD : OP_INS;
                }
                const del = left + delCost[i - 1];
                if (del < best) {
                    best = del;
                    o = OP_DEL;
                }
                d[row + i] = best;
                op[row + i] = o;
                left = best;
            }
            jumps(j);
        }
        dp.heard.length = m;
        dp.junk.length = m;
        for (let j = kept; j < m; j++) {
            dp.heard[j] = obs[j];
            dp.junk[j] = !!obs[j].junk;
        }
        dp.rows = m;
        let i = 0;
        for (let k = 1; k <= n; k++)
            if (d[m * w + k] < d[m * w + i])
                i = k;
        const steps = [];
        let j = m;
        for (;;) {
            const o = op[j * w + i];
            if (o === OP_START)
                break;
            if (o === OP_INS)
                steps.push({ op: "ins", at: lo + i, obs: --j });
            else if (o === OP_LEAD)
                steps.push({ op: "lead", obs: --j });
            else if (o === OP_DIAG)
                steps.push({ op: "diag", ref: lo + --i, obs: --j });
            else if (o === OP_DEL)
                steps.push({ op: "del", ref: lo + --i });
            else {
                steps.push({ op: "jump" });
                i = jumpFrom[j];
            }
        }
        return steps.reverse();
    };
    /**
     * Mark phrases that end at each phoneme from `from` on: the alignment consumes them for `PHRASE`. Once anchored, a run
     * the window's own text fits at least as well is that text (ءَامِنِينَ, not آمين).
     */
    const markPhrases = (from) => {
        for (let end = from + 1; end <= obs.length; end++) {
            for (const p of phrases) {
                const start = Math.max(0, end - Math.ceil(p.length * 1.6) - 4);
                const tail = obs.slice(start, end).map((x) => x.p).join("");
                const a = alignSubstring(tail, 0, tail.length, p, () => true);
                if (!a || a.end < tail.length - 1 || a.cost / UNIT / p.length > PHRASE_MAX_COST)
                    continue;
                if (anchor !== null) {
                    const text = alignSubstring(ref, lo, hi, tail.slice(a.start), () => true);
                    if (text && text.cost <= a.cost)
                        continue;
                }
                for (let k = start + a.start; k < end; k++)
                    obs[k].junk = true;
            }
        }
    };
    const charge = (v, cost) => {
        v.cost += cost;
        if (cost >= UNIT)
            v.hard++;
    };
    const subCharge = (r, p) => (r === p ? 0 : CONSONANTS.has(r) && CONSONANTS.has(p) ? subCost(r, p) : SOFT);
    const delCharge = (at) => (ref[at] === ref[at - 1] || ref[at] === ref[at + 1] ? HELD : CONSONANTS.has(ref[at]) ? UNIT : SOFT);
    /** Inserting `p` before `ref[at]`, after the heard `prev`. */
    const insCharge = (at, p, prev) => p === ref[at - 1] || p === ref[at] || p === prev ? HELD : CONSONANTS.has(p) ? UNIT : SOFT;
    /** Min-charge alignment of `obs[from, to)` onto word `wi`. The path is that alignment. */
    const chargeAlign = (wi, from, to) => {
        const start = words[wi].start;
        const n = words[wi].end - start;
        const m = Math.max(0, to - from);
        const W = m + 1;
        const cost = new Float64Array((n + 1) * W);
        const back = new Int32Array((n + 1) * W);
        const kind = new Uint8Array((n + 1) * W);
        for (let j = 1; j <= m; j++) {
            cost[j] = cost[j - 1] + insCharge(start, obs[from + j - 1].p, obs[from + j - 2]?.p);
            back[j] = j - 1;
            kind[j] = OP_INS;
        }
        for (let i = 1; i <= n; i++) {
            const at = start + i - 1;
            const del = delCharge(at);
            const row = i * W;
            const above = row - W;
            cost[row] = cost[above] + del;
            back[row] = above;
            kind[row] = OP_DEL;
            for (let j = 1; j <= m; j++) {
                const p = obs[from + j - 1].p;
                const sub = subCharge(ref[at], p);
                let best = cost[above + j - 1] + sub;
                let b = above + j - 1;
                let k = OP_DIAG;
                const dcost = cost[above + j] + del;
                if (dcost < best) {
                    best = dcost;
                    b = above + j;
                    k = OP_DEL;
                }
                const icost = cost[row + j - 1] + insCharge(at + 1, p, obs[from + j - 2]?.p);
                if (icost < best) {
                    best = icost;
                    b = row + j - 1;
                    k = OP_INS;
                }
                cost[row + j] = best;
                back[row + j] = b;
                kind[row + j] = k;
            }
        }
        const path = [];
        for (let cell = n * W + m; cell > 0;) {
            const i = Math.floor(cell / W);
            const j = cell % W;
            const how = kind[cell];
            if (how === OP_DIAG)
                path.push({ op: "diag", ref: start + i - 1, obs: from + j - 1 });
            else if (how === OP_DEL)
                path.push({ op: "del", ref: start + i - 1 });
            else
                path.push({ op: "ins", at: start + i, obs: from + j - 1 });
            cell = back[cell];
        }
        path.reverse();
        return path;
    };
    /** Whether a visit's cost makes the words `[v.word, last]` it covers a wrong word rather than a mispronounced one. */
    const wrong = (v, last = v.word) => {
        let weight = 0;
        let consonants = 0;
        for (let k = words[v.word].start; k < words[last].end; k++) {
            const hard = CONSONANTS.has(ref[k]);
            weight += hard ? UNIT : SOFT;
            if (hard)
                consonants++;
        }
        const length = words[last].end - words[v.word].start;
        return v.cost / ((weight * v.covered) / length) > WRONG && v.hard >= Math.max(1, Math.min(MIN_HARD, consonants));
    };
    const skeleton = (wi) => [...ref.slice(words[wi].start, words[wi].end)].filter((p) => CONSONANTS.has(p)).join("");
    const hasConsonant = (wi) => [...ref.slice(words[wi].start, words[wi].end)].some((p) => CONSONANTS.has(p));
    /** Score phonemes heard where the alignment skipped words `[from, to]`, as one visit over them. */
    const scoreGap = (from, to, said) => {
        const start = words[from].start;
        const end = words[to].end;
        const v = { word: from, covered: end - start, consumed: said.length, cost: 0, hard: 0, kept: 0, obsFrom: 0, obsTo: 0 };
        const a = alignSubstring(ref, start, end, said.map((p) => p.p).join(""), (o) => o === start, { strictStart: true });
        if (!a)
            return { ...v, cost: Infinity, hard: Infinity };
        let at = start;
        for (const o of a.path) {
            if (o.op === "ins")
                charge(v, insCharge(at, o.obs, said[o.obsAt - 1]?.p));
            else {
                at = a.start + o.refAt + 1;
                charge(v, o.op === "del" ? delCharge(at - 1) : subCharge(o.ref, o.op === "sub" ? o.obs : o.ref));
            }
        }
        for (let k = a.end; k < end; k++)
            charge(v, delCharge(k));
        return v;
    };
    /**
     * Costs of word `wi` read from its far edge (its start when `after`, else its end) against the first `j` of `heard`,
     * read the same way, for every `j`.
     */
    const edgeFit = (wi, heard, after, noise = false) => {
        const w = words[wi];
        const n = w.end - w.start;
        const r = (i) => (after ? w.start + i : w.end - 1 - i);
        const pos = (i) => (after ? w.start + i : w.end - i);
        const ins = (i, j) => {
            const cost = insertionCost(ref, pos(i), heard[j - 1], w.end);
            return noise ? Math.min(cost, heard[j - 1] === heard[j - 2] ? HELD : UNIT) : cost;
        };
        const del = (i) => noise && (ref[r(i)] === ref[r(i) - 1] || ref[r(i)] === ref[r(i) + 1]) ? HELD : deletionCost(ref, r(i));
        let row = new Float64Array(heard.length + 1);
        for (let j = 1; j <= heard.length; j++)
            row[j] = row[j - 1] + ins(0, j);
        for (let i = 1; i <= n; i++) {
            const next = new Float64Array(heard.length + 1);
            next[0] = row[0] + del(i - 1);
            for (let j = 1; j <= heard.length; j++) {
                next[j] = Math.min(row[j - 1] + subCost(ref[r(i - 1)], heard[j - 1]), row[j] + del(i - 1), next[j - 1] + ins(i, j));
            }
            row = next;
        }
        return row;
    };
    /**
     * An added word found inside a word can take the word's edge with it: وبنين كريم aligned as وبنِ[ينكر]يم, held sounds
     * being cheap to insert beside the word's own. Unless the word fits worse on its own, split the visit's heard phonemes
     * again where it fits best, the added word keeping the rest on its side: it was said between the words.
     */
    const resplit = (issue, v, after) => {
        if (v.obsFrom < 0)
            return;
        const at = [];
        for (let k = v.obsFrom; k < v.obsTo; k++)
            if (!obs[k].junk)
                at.push(k);
        if (!after)
            at.reverse();
        const heard = at.map((k) => obs[k].p);
        const keep = at.filter((k) => k < issue.obsFrom || k >= issue.obsTo).map((k) => obs[k].p);
        const now = edgeFit(v.word, keep, after)[keep.length];
        const fit = edgeFit(v.word, heard, after);
        let best = -1;
        for (let s = 0; s + MIN_ADDED + 1 <= heard.length; s++) {
            if (heard.slice(s).filter((p) => CONSONANTS.has(p)).length < 2)
                continue;
            if (best < 0 || fit[s] < fit[best])
                best = s;
        }
        if (best < 0 || fit[best] > now)
            return;
        const rest = at.slice(best).sort((a, b) => a - b);
        issue.obsFrom = rest[0];
        issue.obsTo = rest.at(-1) + 1;
        issue.observed = rest.map((k) => obs[k].p).join("");
    };
    /** Rebuild a whole-word fit after choosing an insertion between two intact neighboring words. */
    const wordSteps = (wi, from, to) => {
        const word = words[wi], n = word.end - word.start, m = to - from, width = m + 1;
        const d = new Float64Array((n + 1) * width);
        const op = new Uint8Array(d.length);
        const ins = (at, j) => Math.min(insertionCost(ref, at, obs[from + j - 1].p, word.end), obs[from + j - 1].p === obs[from + j - 2]?.p ? HELD : UNIT);
        const del = (at) => ref[at] === ref[at - 1] || ref[at] === ref[at + 1] ? HELD : deletionCost(ref, at);
        for (let j = 1; j <= m; j++) {
            d[j] = d[j - 1] + ins(word.start, j);
            op[j] = OP_INS;
        }
        for (let i = 1; i <= n; i++) {
            const row = i * width, prev = row - width, at = word.start + i - 1;
            d[row] = d[prev] + del(at);
            op[row] = OP_DEL;
            for (let j = 1; j <= m; j++) {
                const p = obs[from + j - 1].p;
                d[row + j] = d[prev + j - 1] + subCost(ref[at], p);
                op[row + j] = OP_DIAG;
                const deletion = d[prev + j] + del(at);
                if (deletion < d[row + j]) {
                    d[row + j] = deletion;
                    op[row + j] = OP_DEL;
                }
                const insertion = d[row + j - 1] + ins(at + 1, j);
                if (insertion < d[row + j]) {
                    d[row + j] = insertion;
                    op[row + j] = OP_INS;
                }
            }
        }
        const path = [];
        let i = n, j = m;
        while (i || j) {
            const o = op[i * width + j];
            if (o === OP_DIAG)
                path.push({ op: "diag", ref: word.start + --i, obs: from + --j });
            else if (o === OP_DEL)
                path.push({ op: "del", ref: word.start + --i });
            else
                path.push({ op: "ins", at: word.start + i, obs: from + --j });
        }
        return path.reverse();
    };
    /**
     * One insertion/deletion alignment of `reference` against `obs[from, to)`, the same DP as `wordSteps`. Each heard
     * phoneme is consumed once, so a consonant on the next word cannot also satisfy a suffix.
     */
    const fitSpan = (reference, from, to) => {
        const n = reference.length, m = to - from;
        if (!n || m < 0 || from < 0 || to > obs.length)
            return null;
        const width = m + 1;
        const d = new Float64Array((n + 1) * width);
        const op = new Uint8Array(d.length);
        // The heard phonemes' facts, read once: their sounds, the held-sound charge, and the insertion charge away from a
        // reference run of the same sound (where `insertionCost` is the plain charge: `insertionCost("", 0, p, 0)`). Each
        // cell reads the same costs as `Math.min(insertionCost(reference, at, p, n), noise)` and `subCost`, from tables:
        // the app runs this in JavaScriptCore without a JIT, where a call and a string key per cell are paid in full.
        const ps = new Array(m + 1);
        const noise = new Float64Array(m + 1);
        const plain = new Float64Array(m + 1);
        for (let j = 1; j <= m; j++) {
            const p = obs[from + j - 1].p;
            ps[j] = p;
            noise[j] = p === obs[from + j - 2]?.p ? HELD : UNIT;
            const c = insertionCost("", 0, p, 0);
            plain[j] = c < noise[j] ? c : noise[j];
        }
        const ins = (at, j) => {
            const p = ps[j];
            if (!((at > 0 && reference[at - 1] === p) || (at < n && reference[at] === p)))
                return plain[j];
            return Math.min(insertionCost(reference, at, p, n), noise[j]);
        };
        const del = (at) => reference[at] === reference[at - 1] || reference[at] === reference[at + 1] ? HELD : deletionCost(reference, at);
        const subRows = new Map();
        for (let j = 1; j <= m; j++) {
            d[j] = d[j - 1] + ins(0, j);
            op[j] = OP_INS;
        }
        for (let i = 1; i <= n; i++) {
            const row = i * width, prev = row - width, at = i - 1;
            const r = reference[at];
            let sub = subRows.get(r);
            if (!sub) {
                sub = new Float64Array(m + 1);
                for (let j = 1; j <= m; j++)
                    sub[j] = subCost(r, ps[j]);
                subRows.set(r, sub);
            }
            const removal = del(at);
            d[row] = d[prev] + removal;
            op[row] = OP_DEL;
            for (let j = 1; j <= m; j++) {
                let best = d[prev + j - 1] + sub[j];
                let o = OP_DIAG;
                const deletion = d[prev + j] + removal;
                if (deletion < best) {
                    best = deletion;
                    o = OP_DEL;
                }
                const insertion = d[row + j - 1] + ins(at + 1, j);
                if (insertion < best) {
                    best = insertion;
                    o = OP_INS;
                }
                d[row + j] = best;
                op[row + j] = o;
            }
        }
        const matches = [];
        let i = n, j = m;
        while (i || j) {
            const o = op[i * width + j];
            if (o === OP_DIAG)
                matches.push({ refAt: --i, obs: from + --j });
            else if (o === OP_DEL)
                i--;
            else if (j)
                j--;
            else
                break;
        }
        return { cost: d[n * width + m], matches };
    };
    /**
     * The hole between the remaining word's last confident phone and the next word's confident onset cannot hold the
     * dropped consonant and a long vowel. No confident edge on either side is not evidence the ending was unspoken.
     */
    const suffixUnspoken = (formLength, matches) => {
        if (frameMs <= 0)
            return false;
        let stemEnd = -1, onsetStart = Infinity;
        for (const m of matches) {
            const ph = obs[m.obs];
            if (ph.conf < minConfidence)
                continue;
            if (m.refAt < formLength)
                stemEnd = Math.max(stemEnd, ph.end);
            else
                onsetStart = Math.min(onsetStart, ph.start);
        }
        return stemEnd >= 0 && onsetStart < Infinity && (onsetStart - stemEnd - 1) * frameMs < SUFFIX_HOLD_MS;
    };
    /** The errors the current alignment shows, by word; and where it stands. `bound` is the words a counting visit holds. */
    const judge = (steps, recoverAdditions = true) => {
        const visits = [];
        const added = [];
        let cur = null;
        let block = [];
        /** Insertions inside the current word, with where they sit. */
        let inner = [];
        let head = -1;
        /** Added words found inside a visit, re-split once the visit is complete. */
        const within = [];
        // A long run inside a word is another word said there, before it or after it by which half it sits in.
        const flushInner = () => {
            const v = cur;
            if (!v || !inner.length)
                return void (inner = []);
            if (inner.length >= MIN_ADDED + 1 && inner.filter((k) => CONSONANTS.has(obs[k.obs].p)).length >= 2) {
                const w = words[v.word];
                const after = inner[0].at - w.start >= (w.end - w.start) / 2;
                const word = after ? nextWord(v.word) : v.word;
                const text = inner.map((k) => obs[k.obs].p).join("");
                const issue = { cls: "added_word", word, last: word, obsFrom: inner[0].obs, obsTo: inner.at(-1).obs + 1, observed: text };
                added.push(issue);
                within.push({ issue, v, after });
            }
            else
                for (const k of inner)
                    charge(v, insCharge(k.at, obs[k.obs].p, obs[k.obs - 1]?.p));
            inner = [];
        };
        let stepAt = 0;
        const close = () => {
            flushInner();
            if (cur)
                visits.push(cur);
            cur = null;
        };
        for (; stepAt < steps.length; stepAt++) {
            const s = steps[stepAt];
            if (s.op === "jump") {
                close();
                block = [];
                continue;
            }
            if (s.op === "lead")
                continue;
            if (s.op === "ins") {
                const inside = cur && !isWordStart(s.at) && s.at > words[cur.word].start && s.at < words[cur.word].end;
                if (obs[s.obs].junk)
                    continue;
                if (inside) {
                    inner.push({ at: s.at, obs: s.obs });
                    cur.obsTo = s.obs + 1;
                    cur.stepTo = stepAt + 1;
                }
                else if (cur || visits.length)
                    block.push(s.obs);
                continue;
            }
            const wi = index.wordAt(s.ref);
            if (!cur || cur.word !== wi) {
                const prev = cur;
                close();
                // Only between two consecutive words of one run: elsewhere an insertion is junk around a jump or the lock edge.
                if (block.length >= MIN_ADDED && block.filter((k) => CONSONANTS.has(obs[k].p)).length >= 2 && prev && nextWord(prev.word) === wi) {
                    const text = block.map((k) => obs[k].p).join("");
                    added.push({ cls: "added_word", word: wi, last: wi, obsFrom: block[0], obsTo: block.at(-1) + 1, observed: text });
                }
                block = [];
                cur = { word: wi, covered: 0, consumed: 0, cost: 0, hard: 0, kept: 0, obsFrom: s.op === "diag" ? s.obs : -1, obsTo: -1, stepFrom: stepAt };
            }
            flushInner();
            const v = cur;
            v.stepTo = stepAt + 1;
            v.covered++;
            if (s.op === "diag") {
                if (v.obsFrom < 0)
                    v.obsFrom = s.obs;
                v.obsTo = s.obs + 1;
                v.consumed++;
                charge(v, subCharge(ref[s.ref], obs[s.obs].p));
                if (ref[s.ref] === obs[s.obs].p && CONSONANTS.has(ref[s.ref]))
                    v.kept++;
                head = wi;
            }
            else
                charge(v, delCharge(s.ref));
        }
        close();
        for (const x of within)
            resplit(x.issue, x.v, x.after);
        const length = (wi) => words[wi].end - words[wi].start;
        // Vowels alone or one isolated consonant aren't a multi-phoneme word: a neighbour's noisy onset can land on it.
        const counts = (v) => v.consumed > 0 && v.covered / length(v.word) >= MIN_COVERAGE &&
            (hasConsonant(v.word) ? v.kept > 0 && v.consumed >= Math.min(2, length(v.word)) : true);
        /** Each word's last counting visit, and whether any counting visit got it right. */
        const last = new Map();
        const right = new Set();
        for (const v of visits) {
            if (!counts(v) || v.word < anchor)
                continue;
            last.set(v.word, v);
            if (!wrong(v))
                right.add(v.word);
        }
        for (const v of visits) {
            if (!counts(v) || wrong(v) || v.word < anchor || v.obsFrom < 0 || v.obsTo <= v.obsFrom)
                continue;
            growSpan(readAyah, ayahOf[v.word], v.word, obs[v.obsFrom].start, obs[v.obsTo - 1].end + 1);
        }
        if (recoverAdditions) {
            // Use whole-word pronunciations here: a cheap one-consonant substitution is tolerated by the
            // ordinary checker, but cannot prove that an intervening word was actually repeated.
            const original = visits.filter(v => counts(v) && !wrong(v));
            const intact = original.filter(v => lexical.matches(v.word, obs.slice(v.obsFrom, v.obsTo).map(p => p.p).join("")));
            const repairs = [];
            const weight = (wi) => [...ref.slice(words[wi].start, words[wi].end)].reduce((n, p) => n + (CONSONANTS.has(p) ? UNIT : SOFT), 0);
            // Preserve the existing repairs first; stricter extra candidates cannot replace their evidence.
            const pairs = original.slice(1).map((v, i) => [original[i], v, false]);
            for (let i = 1; i < intact.length; i++) {
                pairs.push([intact[i - 1], intact[i], true]);
                // An isolated forward detour cannot be a repeat of earlier speech. Backward detours
                // remain protected, as do multiword excursions and attempts at either neighbor.
                if (i >= 2) {
                    const left = intact[i - 2], detour = intact[i - 1], right = intact[i];
                    if (nextWord(left.word) === right.word && detour.word > nextWord(right.word) &&
                        !visits.some(v => v.word === detour.word && v.obsTo <= left.obsFrom && v.obsFrom >= 0 &&
                            lexical.matches(v.word, obs.slice(v.obsFrom, v.obsTo).map(p => p.p).join("")))) {
                        pairs.push([left, right, true]);
                    }
                }
            }
            for (const [left, right, strict] of pairs) {
                if (nextWord(left.word) !== right.word || left.obsTo > right.obsFrom || left.stepFrom === undefined || right.stepTo === undefined)
                    continue;
                if (repairs.some(r => left.stepFrom < r.to && right.stepTo > r.from))
                    continue;
                // New segmentation candidates must establish an addition while its following word
                // is still current or just completed. Later realignment cannot open a stale warning;
                // an already suspected addition keeps its evidence until confirmation.
                if (strict && open.get(right.word)?.issue.cls !== "added_word" &&
                    intact.filter(v => v.obsFrom >= right.obsTo).length > 1)
                    continue;
                // A tolerated repeat of the preceding word stays a repeat even if its pronunciation
                // is not an exact lexical form. Only the new strict candidates need this protection.
                if (strict && visits.some(v => v.word === left.word && v.obsFrom >= left.obsTo &&
                    v.obsTo <= right.obsFrom && counts(v) && !wrong(v)))
                    continue;
                // A wrong attempt at the following word, then that word read correctly, is a self-correction.
                if (open.get(right.word)?.issue.cls === "wrong_word" || visits.some(v => v.word === right.word && v.obsFrom >= left.obsTo && v.obsFrom < right.obsFrom))
                    continue;
                if (added.some(a => a.word === right.word && a.obsFrom >= left.obsFrom && a.obsTo <= right.obsTo))
                    continue;
                const from = left.obsFrom, to = right.obsTo;
                // A visit can start with deletions and insertions before its first diagonal match. Its obsFrom then
                // excludes that leading evidence; only replace a path whose observed indices are covered exactly.
                const represented = steps.slice(left.stepFrom, right.stepTo).flatMap(s => "obs" in s ? [s.obs] : []);
                if (represented.length !== to - from || represented.some((oi, j) => oi !== from + j))
                    continue;
                const heard = obs.slice(from, to);
                if (heard.some(p => p.junk))
                    continue;
                const phones = heard.map(p => p.p), n = phones.length;
                const leftLength = words[left.word].end - words[left.word].start, rightLength = words[right.word].end - words[right.word].start;
                if (n < leftLength + rightLength + MIN_ADDED)
                    continue;
                const leftNow = phones.slice(0, left.obsTo - from), rightNow = phones.slice(right.obsFrom - from).reverse();
                const leftLimit = Math.min(WRONG * weight(left.word), edgeFit(left.word, leftNow, true, true)[leftNow.length]);
                const rightLimit = Math.min(WRONG * weight(right.word), edgeFit(right.word, rightNow, false, true)[rightNow.length]);
                const l = edgeFit(left.word, phones, true, true), r = edgeFit(right.word, [...phones].reverse(), false, true);
                let joined = Infinity;
                for (let a = 0; a <= n; a++)
                    joined = Math.min(joined, l[a] + r[n - a]);
                const consonants = [0];
                for (const p of phones)
                    consonants.push(consonants.at(-1) + Number(CONSONANTS.has(p)));
                let best = null;
                for (let a = 1; a + MIN_ADDED < n; a++) {
                    if (l[a] > leftLimit)
                        continue;
                    for (let b = a + MIN_ADDED; b < n; b++) {
                        if (consonants[b] - consonants[a] < 2 || r[n - b] > rightLimit)
                            continue;
                        const cost = l[a] + r[n - b];
                        if (joined - cost < MIN_HARD * UNIT)
                            continue;
                        if (!best || cost < best.cost || (cost === best.cost && b - a < best.b - best.a))
                            best = { a, b, cost };
                    }
                }
                if (!best || new Set(phones.slice(best.a, best.b).filter(p => CONSONANTS.has(p))).size < 2)
                    continue;
                const a = from + best.a, b = from + best.b;
                const insertion = Array.from({ length: b - a }, (_, j) => ({ op: "ins", at: words[right.word].start, obs: a + j }));
                repairs.push({ from: left.stepFrom, to: right.stepTo, path: [...wordSteps(left.word, from, a), ...insertion, ...wordSteps(right.word, b, to)] });
            }
            if (repairs.length) {
                const repaired = [...steps];
                for (const r of repairs.sort((a, b) => b.from - a.from))
                    repaired.splice(r.from, r.to - r.from, ...r.path);
                return judge(repaired, false);
            }
        }
        const stepEdits = [];
        const seen = [...last.keys()];
        const issues = new Map();
        if (!seen.length)
            return null;
        // The lock span's first word can be a cut-off tail or leading junk: span edges are only good to a word.
        const first = Math.min(...seen) + (fromLock ? 1 : 0);
        // A wrong visit far ahead can be junk aligned to a short word; only correct visits show how far the reciter got.
        const reached = Math.max(...seen.filter((wi) => right.has(wi)), first);
        let gap = null;
        const flush = (after) => {
            if (!gap)
                return;
            // Evidence inside the gap means the words were said, differently: a wrong word, not an omission. Phrase marks
            // don't count against that, a garbled word can look like "amin".
            const said = after ? obs.slice(gap.obsFrom, after.obsFrom) : [];
            const expected = words[gap.last].end - words[gap.word].start;
            if (said.length >= Math.max(MIN_ADDED, expected / 2) && said.some((p) => CONSONANTS.has(p.p))) {
                if (wrong(scoreGap(gap.word, gap.last, said), gap.last)) {
                    issues.set(gap.word, { ...gap, cls: "wrong_word", obsTo: after.obsFrom, observed: said.map((p) => p.p).join(""), stringPath: true });
                }
                gap = null;
                return;
            }
            // Words past the head may still be coming: a gap is an omission once the reciter is past it, or already suspected.
            const was = open.get(gap.word)?.issue.cls;
            if (!(gap.last < head || was === "omitted_word" || was === "skipped_passage"))
                return void (gap = null);
            // One heard stretch, two adjacent words, the outer neighbour already accepted. The alignment kept the
            // stretch on the word its hand costs prefer. Rank the two survivors by the listener channel instead,
            // and move the omission onto the other word when that survivor explains the stretch. The omission
            // count does not change. A tie, or an empty channel, leaves the alignment's placement.
            if (rankOmission && gap.word === gap.last && after && !said.length && !issues.has(prevWord(gap.word))) {
                const y = gap.word;
                const x = prevWord(y);
                const left = prevWord(x);
                const seg = last.get(x);
                const leftV = last.get(left);
                if (ayahOf[x] === ayahOf[y] && seg && right.has(x) && seg.obsTo === gap.obsFrom && seg.obsFrom >= 0
                    && seg.stepFrom !== undefined && seg.stepTo !== undefined
                    && leftV && right.has(left) && leftV.obsTo >= 0
                    && after.word === nextWord(y)) {
                    const from = leftV.obsTo;
                    const to = seg.obsTo;
                    // More phones than the two words is other speech, not one segment shared by them.
                    const budget = words[x].end - words[x].start + (words[y].end - words[y].start);
                    const heard = to > from && to - from <= budget ? collapseHeld(obs.slice(from, to).filter((p) => !p.junk).map((p) => p.p)) : [];
                    const written = (wi) => collapseHeld([...ref.slice(words[wi].start, words[wi].end)]);
                    if (heard.length && spanLogP(heard, written(y), omissionChannel) > spanLogP(heard, written(x), omissionChannel)) {
                        const dels = [];
                        for (let k = words[x].start; k < words[x].end; k++)
                            dels.push({ op: "del", ref: k });
                        let lo = seg.stepFrom;
                        let hi = seg.stepTo;
                        for (let k = 0; k < steps.length; k++) {
                            const s = steps[k];
                            const o = s.op === "diag" || s.op === "ins" || s.op === "lead" ? s.obs : -1;
                            const at = s.op === "diag" || s.op === "del" ? s.ref : s.op === "ins" ? s.at : -1;
                            const w = at >= 0 ? index.wordAt(at) : -1;
                            if ((o >= from && o < to) || w === x || w === y) {
                                lo = Math.min(lo, k);
                                hi = Math.max(hi, k + 1);
                            }
                        }
                        if (hi < steps.length && steps[hi].op === "jump") {
                            let k = hi + 1;
                            while (k < steps.length && (steps[k].op === "jump" || steps[k].op === "lead"))
                                k++;
                            const s = steps[k];
                            const at = s && (s.op === "diag" || s.op === "del") ? s.ref : s && s.op === "ins" ? s.at : -1;
                            if (at >= 0 && index.wordAt(at) === after.word)
                                hi++;
                        }
                        stepEdits.push({ lo, hi, path: [...dels, ...chargeAlign(y, from, to)] });
                        right.delete(x);
                        issues.set(x, { cls: "omitted_word", word: x, last: x, obsFrom: from, obsTo: from });
                        gap = null;
                        return;
                    }
                }
            }
            // A word either side of a skip can recur on the other side (برب الناس [ملك الناس] إله الناس), so the alignment
            // can place the gap a word off. Of the equal placements, take the one on an ayah's start: reciters skip ayahs.
            // A look-alike ending (one leading consonant, the article heard erased) is the same slide, but only when that
            // jump sits on a blank run the pause test already labels, or on a cut-off visit. Nothing anchored: the lexical
            // placement stands, so a skip is never created or removed.
            const onStart = (i) => ayahFirst[ayahOf[i.word]] === i.word;
            const alike = (a, b) => {
                const x = skeleton(a), y = skeleton(b);
                if (!x || !y || x === y)
                    return false;
                const [longer, shorter] = x.length >= y.length ? [x, y] : [y, x];
                return longer.length === shorter.length + 1 && longer.endsWith(shorter);
            };
            const slide = (match) => {
                const out = [];
                let r = gap;
                for (let v = after; v && nextWord(r.last) === v.word && match(r.word, v.word); v = last.get(nextWord(v.word))) {
                    r = { ...r, word: nextWord(r.word), last: v.word, obsFrom: v.obsTo, obsTo: v.obsTo };
                    out.push(r);
                }
                let l = gap;
                for (let v = last.get(prevWord(l.word)); v && match(v.word, l.last); v = last.get(prevWord(v.word))) {
                    l = { ...l, word: v.word, last: prevWord(l.last), obsFrom: v.obsFrom, obsTo: v.obsFrom };
                    out.push(l);
                }
                return out;
            };
            // Frames between two phonemes that the blank already owns. Missing posteriors leave the greedy blank run.
            const blankOwned = (from, to) => {
                if (!frames || frames.startFrame < 0 || from < frames.startFrame || to > frames.endFrame)
                    return true;
                const owns = Math.log(0.5);
                for (let f = from; f < to; f++)
                    if (frames.row(f)[0] < owns)
                        return false;
                return true;
            };
            const anchored = (i) => {
                const at = i.obsFrom;
                if (at > 0 && at < obs.length && frameMs > 0) {
                    const a = obs[at - 1].end + 1, b = obs[at].start;
                    if (b - a >= minGapFrames(frameMs) && blankOwned(a, b))
                        return true;
                }
                return visits.some((v) => v.consumed > 0 && v.obsFrom >= 0 && v.covered / length(v.word) < MIN_COVERAGE && v.obsFrom <= at && at <= v.obsTo);
            };
            if (!onStart(gap)) {
                const today = slide((a, b) => skeleton(a) === skeleton(b)).find(onStart) ?? gap;
                const pauseSeam = onStart(today) ? undefined : slide(alike).find((i) => onStart(i) && anchored(i));
                gap = pauseSeam ?? today;
            }
            const n = words.slice(gap.word, gap.last + 1).filter((x) => x.end > x.start).length;
            issues.set(gap.word, { ...gap, cls: n >= 3 ? "skipped_passage" : "omitted_word" });
            gap = null;
        };
        for (let wi = first, top = Math.max(...seen); wi <= top; wi++) {
            if (length(wi) === 0)
                continue;
            const v = last.get(wi);
            if (!v) {
                // The phonemes either side of the gap: the last one before it in the evidence is where the skip happened.
                const before = [...last.values()].filter((x) => x.word < wi).reduce((a, x) => Math.max(a, x.obsTo), 0);
                if (gap)
                    gap.last = wi;
                else
                    gap = { cls: "omitted_word", word: wi, last: wi, obsFrom: before, obsTo: before };
                continue;
            }
            flush(v);
            // The word being recited is judged only once it reaches the word's end: before that it may still come right.
            if (wi === head && v.covered < length(wi))
                continue;
            // Once recited right, a later wrong visit is a repeat that went astray; a wrong one then a right one is a correction.
            if (!right.has(wi)) {
                issues.set(wi, { cls: "wrong_word", word: wi, last: wi, obsFrom: v.obsFrom, obsTo: v.obsTo, observed: obs.slice(v.obsFrom, v.obsTo).map((p) => p.p).join(""), stringPath: true });
            }
        }
        flush();
        for (const a of added)
            if (a.word >= first && !issues.has(a.word))
                issues.set(a.word, a);
        const candidates = [];
        const heard = (v) => obs.slice(v.obsFrom, v.obsTo).map(p => p.p).join("");
        const complete = (v) => v.covered === length(v.word) && v.obsFrom >= 0 &&
            v.stepFrom !== undefined && v.stepTo !== undefined && lexical.matches(v.word, heard(v));
        const intact = visits.filter(v => counts(v) && !wrong(v) && complete(v));
        for (let i = 1; i < intact.length; i++) {
            const left = intact[i - 1], right = intact[i], wi = nextWord(left.word);
            if (wi < first || nextWord(wi) !== right.word || left.obsTo >= right.obsFrom || issues.has(wi))
                continue;
            // Equal sounds straddling a boundary admit another split, especially madd and ghunna.
            if ([left.obsTo, right.obsFrom].some(at => obs[at - 1]?.p === obs[at]?.p))
                continue;
            // A genuinely correct visit elsewhere protects repeats and self-corrections. The old soft `right` set alone
            // cannot establish that: it includes the consonant changes this separate candidate path is meant to catch.
            if (visits.some(v => v.word === wi && complete(v)))
                continue;
            if (added.some(a => a.obsFrom < right.obsTo && a.obsTo > left.obsFrom))
                continue;
            const path = steps.slice(left.stepFrom, right.stepTo);
            if (path.some(s => s.op === "jump" || s.op === "lead" ||
                ("ref" in s && (index.wordAt(s.ref) < left.word || index.wordAt(s.ref) > right.word))))
                continue;
            const represented = path.flatMap(s => "obs" in s ? [s.obs] : []);
            if (represented.length !== right.obsTo - left.obsFrom || represented.some((oi, j) => oi !== left.obsFrom + j))
                continue;
            if (obs.slice(left.obsFrom, right.obsTo).some(p => p.junk))
                continue;
            const observed = obs.slice(left.obsTo, right.obsFrom).map(p => p.p).join("");
            if (lexical.alternative(wi, observed, {
                before: ayahOf[left.word] === ayahOf[wi] ? heard(left) : undefined,
                after: ayahOf[right.word] === ayahOf[wi] ? heard(right) : undefined,
            }))
                candidates.push({
                    cls: "wrong_word", word: wi, last: wi, obsFrom: left.obsTo, obsTo: right.obsFrom, observed,
                    supportRange: [left.obsFrom, right.obsTo],
                });
        }
        // A pronoun or dual ending rides in the tail, where a pause or a held vowel is cheap and no consonant was
        // substituted. The insertion gap before the next visited word supplies the complete heard form.
        const settled = visits.filter(v => counts(v) && !wrong(v) && v.word >= first && v.obsFrom >= 0 &&
            v.stepFrom !== undefined && v.stepTo !== undefined);
        for (let i = 0; i < settled.length - 1; i++) {
            const left = settled[i], right = settled[i + 1];
            if (nextWord(left.word) !== right.word || left.obsTo > right.obsFrom || right.stepFrom < left.stepTo)
                continue;
            if (issues.has(left.word))
                continue;
            // Another visit that is this word keeps a repeat or a self-correction. The tail may sit past the last matched
            // phone, so this visit's own slice can still be the written form.
            if (settled.some(v => v !== left && v.word === left.word && lexical.matches(v.word, heard(v))))
                continue;
            const between = steps.slice(left.stepTo, right.stepFrom);
            if (between.some(s => s.op !== "ins"))
                continue;
            const gap = between.flatMap(s => s.op === "ins" ? [s.obs] : []);
            if (gap.length !== right.obsFrom - left.obsTo || gap.some((oi, j) => oi !== left.obsTo + j))
                continue;
            if (obs.slice(left.obsFrom, right.obsFrom).some(p => p.junk))
                continue;
            if (added.some(a => a.obsFrom < right.obsFrom && a.obsTo > left.obsFrom))
                continue;
            const observed = obs.slice(left.obsFrom, right.obsFrom).map(p => p.p).join("");
            const ending = lexical.ending(left.word, observed);
            // An observed suffix has decoded consonant frames whose confidence and posteriors can corroborate it. A missing
            // suffix has no such local anchor; the ordinary omission path remains responsible for that evidence.
            if (!ending?.observedConsonant)
                continue;
            candidates.push({
                cls: "wrong_word", word: left.word, last: left.word, obsFrom: left.obsFrom, obsTo: right.obsFrom, observed,
                wordLocal: true,
            });
        }
        // The other direction: the ending consonant was not said. A jump to the next word is cheaper than deleting it,
        // and held-sound tolerance can lend that word's onset to the suffix, so the two words are fit as one span.
        for (let i = 0; i < settled.length - 1; i++) {
            const left = settled[i], right = settled[i + 1];
            if (nextWord(left.word) !== right.word || left.obsTo > right.obsFrom || right.stepFrom < left.stepTo)
                continue;
            if (issues.has(left.word) || candidates.some(c => c.word === left.word))
                continue;
            if (settled.some(v => v !== left && v.word === left.word && lexical.matches(v.word, heard(v))))
                continue;
            const alts = lexical.droppedSuffixes(left.word);
            if (!alts.length)
                continue;
            const from = left.obsFrom, to = right.obsTo;
            if (to <= from || obs.slice(from, to).some(p => p.junk))
                continue;
            if (visits.some(v => v !== left && v !== right && v.obsFrom < to && v.obsTo > from))
                continue;
            if (added.some(a => a.obsFrom < to && a.obsTo > from))
                continue;
            const next = ref.slice(words[right.word].start, words[right.word].end);
            const written = fitSpan(ref.slice(words[left.word].start, words[left.word].end) + next, from, to);
            if (!written)
                continue;
            let best = null;
            for (const form of alts) {
                const fit = fitSpan(form + next, from, to);
                if (fit && (!best || fit.cost < best.cost))
                    best = { form, cost: fit.cost, matches: fit.matches };
            }
            // The same margin as an added ending: the shorter pair beats the written pair by a consonant.
            if (!best || written.cost - best.cost < UNIT)
                continue;
            if (!suffixUnspoken(best.form.length, best.matches))
                continue;
            candidates.push({
                cls: "wrong_word", word: left.word, last: left.word, obsFrom: from,
                obsTo: right.obsFrom > from ? right.obsFrom : left.obsTo, observed: best.form,
                supportRange: [from, to], pair: best.form + next,
            });
        }
        // No visit of the next word: its phones were matched as the ending. The span is this visit plus whatever was
        // heard before the following settled word, so the onset consonant is inside the fit and cannot also be the suffix.
        for (const left of settled) {
            if (left.covered !== length(left.word))
                continue;
            if (issues.has(left.word) || candidates.some(c => c.word === left.word))
                continue;
            if (settled.some(v => v !== left && v.word === left.word && lexical.matches(v.word, heard(v))))
                continue;
            const partner = nextWord(left.word);
            if (partner >= words.length || settled.some(v => v.word === partner))
                continue;
            const alts = lexical.droppedSuffixes(left.word);
            if (!alts.length)
                continue;
            const later = settled.find(v => v.obsFrom >= left.obsTo && v.word > left.word);
            const from = left.obsFrom, to = later ? later.obsFrom : left.obsTo;
            if (to <= from || obs.slice(from, to).some(p => p.junk))
                continue;
            if (visits.some(v => v !== left && v.word !== partner && v.obsFrom < to && v.obsTo > from && counts(v)))
                continue;
            if (added.some(a => a.obsFrom < to && a.obsTo > from))
                continue;
            const next = ref.slice(words[partner].start, words[partner].end);
            if (!next)
                continue;
            const written = fitSpan(ref.slice(words[left.word].start, words[left.word].end) + next, from, to);
            if (!written)
                continue;
            let best = null;
            for (const form of alts) {
                const fit = fitSpan(form + next, from, to);
                if (fit && (!best || fit.cost < best.cost))
                    best = { form, cost: fit.cost, matches: fit.matches };
            }
            if (!best || written.cost - best.cost < UNIT)
                continue;
            const seq = best.form + next;
            let need = 0, got = 0;
            for (let k = 0; k < next.length; k++)
                if (CONSONANTS.has(next[k])) {
                    need++;
                    const at = best.form.length + k;
                    if (best.matches.some(m => m.refAt === at && obs[m.obs].p === seq[at]))
                        got++;
                }
            if (!need || got < need)
                continue;
            if (!suffixUnspoken(best.form.length, best.matches))
                continue;
            let onsetObs = to;
            for (const m of best.matches)
                if (m.refAt >= best.form.length)
                    onsetObs = Math.min(onsetObs, m.obs);
            candidates.push({
                cls: "wrong_word", word: left.word, last: left.word, obsFrom: from,
                obsTo: onsetObs > from ? onsetObs : left.obsTo, observed: best.form,
                supportRange: [from, to], pair: seq, pairOnset: true,
            });
        }
        // An added word at an ayah start sits in the greedy phones before word 1, after both seam words already
        // have a complete in-order visit. Pauses and waqf tails are not part of that word. Neighbours, their
        // prefixes and non-Quran phrases are not an addition.
        const phraseSpan = (s) => phrases.some((p) => {
            if (Math.abs(p.length - s.length) > Math.ceil(p.length * 0.6) + 4)
                return false;
            const hit = alignSubstring(s, 0, s.length, p, () => true);
            return !!hit && hit.start === 0 && hit.end >= s.length - 1 && hit.cost / UNIT / p.length <= PHRASE_MAX_COST;
        });
        for (const w1 of new Set(visits.map((v) => v.word))) {
            if (w1 < first || words[w1].end === words[w1].start || ayahFirst[ayahOf[w1]] !== w1)
                continue;
            const prev = prevWord(w1);
            if (prev < 0 || ayahOf[prev] === ayahOf[w1])
                continue;
            const lefts = visits.filter((v) => v.word === prev && complete(v));
            const rights = visits.filter((v) => v.word === w1 && complete(v));
            let best = null;
            for (const right of rights)
                for (const left of lefts) {
                    if (left.obsTo > right.obsFrom)
                        continue;
                    if (left.stepTo !== undefined && right.stepFrom !== undefined && right.stepFrom < left.stepTo)
                        continue;
                    if (!best || right.obsFrom < best.right.obsFrom || (right.obsFrom === best.right.obsFrom && left.obsTo > best.left.obsTo))
                        best = { left, right };
                }
            if (!best || best.right.obsFrom <= best.left.obsTo)
                continue;
            const raw = obs.slice(best.left.obsTo, best.right.obsFrom).filter((p) => !p.junk).map((p) => p.p).join("");
            const said = stripEdge(raw);
            if (!said || phraseSpan(said))
                continue;
            const spelled = lexical.surplusWord(w1, said);
            if (!spelled)
                continue;
            const existing = issues.get(w1);
            if (existing && existing.cls !== "added_word")
                continue;
            issues.set(w1, {
                cls: "added_word", word: w1, last: w1, obsFrom: best.left.obsTo, obsTo: best.right.obsFrom, observed: said, lexicon: true,
            });
        }
        // A mushaf waqf sign inside an ayah, where the reciter actually stops. The previous word is read in its
        // pausal form and the pause is measured from the end of that token's own run, so one held frame of the
        // same class does not eat the silence. Ayah seams stay on the loop above.
        const formed = (s) => collapseHeld([...s]).join("");
        const vowel = new Set("aiuāīū");
        const residueConsonant = new Set([...CONSONANTS, "ŋ", "ɱ"]);
        const inventory = [...index.tokens];
        const gapBlank = (from, to) => {
            if (!frames || frames.startFrame < 0 || from < frames.startFrame || to > frames.endFrame)
                return true;
            const owns = Math.log(0.5);
            for (let f = from; f < to; f++)
                if (frames.row(f)[0] < owns)
                    return false;
            return true;
        };
        const argmax = (frame) => {
            const row = frames.row(frame);
            let best = 0;
            for (let i = 1; i < row.length; i++)
                if (row[i] > row[best])
                    best = i;
            return best;
        };
        /** The silence after `prev`, starting once that token's class is no longer the argmax. */
        const runEndPause = (prev) => {
            if (frameMs <= 0 || prev < 0 || prev + 1 >= obs.length)
                return false;
            let a = obs[prev].end + 1;
            const b = obs[prev + 1].start;
            if (frames && frames.startFrame >= 0 && a >= frames.startFrame && b <= frames.endFrame) {
                const id = tokenId.get(obs[prev].p);
                if (id)
                    while (a < b && argmax(a) === id)
                        a++;
            }
            return b - a >= minGapFrames(frameMs) && gapBlank(a, b);
        };
        const pausalVisit = (v) => {
            const iso = index.isolatedWordForms?.[v.word];
            if (!iso || v.obsFrom < 0 || v.obsTo <= v.obsFrom || v.stepFrom === undefined || v.stepTo === undefined)
                return false;
            return formed(heard(v)) === formed(iso) || formed(stripEdge(heard(v))) === formed(stripEdge(iso));
        };
        // Obs index where the stem (and its proclitic vowel, if heard) begins. Phones before that in the
        // visit were glued on from the surplus. Null when the visit is not this word minus its proclitic.
        const residueClear = (at) => {
            if (!frames || frames.startFrame < 0)
                return true;
            const a = obs[at].start, b = obs[at].end + 1;
            if (a < frames.startFrame || b > frames.endFrame)
                return true;
            for (let f = a; f < b; f++) {
                const id = argmax(f);
                if (id !== 0 && residueConsonant.has(inventory[id - 1] ?? ""))
                    return false;
            }
            return true;
        };
        const procliticCut = (v) => {
            if (!procliticOnset(v.word) || v.obsFrom < 0 || v.obsTo <= v.obsFrom || v.stepFrom === undefined || v.stepTo === undefined)
                return null;
            const heardRaw = heard(v);
            const tails = [];
            for (const full of [ref.slice(words[v.word].start, words[v.word].end), index.isolatedWordForms?.[v.word] ?? ""]) {
                if (full && "وفبكل".includes(full[0]) && formed(heardRaw) !== formed(full))
                    tails.push(full.slice(1));
            }
            for (const tail of tails) {
                const stem = vowel.has(tail[0] ?? "") ? tail.slice(1) : tail;
                const wantTail = formed(tail), wantStem = formed(stem);
                if (!wantStem)
                    continue;
                for (let i = 0; i < heardRaw.length; i++) {
                    const suf = formed(heardRaw.slice(i));
                    if (suf !== wantTail && suf !== wantStem)
                        continue;
                    const keepsVowel = suf === wantTail && vowel.has(tail[0] ?? "");
                    if (keepsVowel && !residueClear(v.obsFrom + i))
                        return null;
                    return v.obsFrom + i;
                }
            }
            return null;
        };
        for (const rightWord of new Set(visits.map((v) => v.word))) {
            if (rightWord < first || words[rightWord].end === words[rightWord].start || ayahFirst[ayahOf[rightWord]] === rightWord)
                continue;
            const prev = prevWord(rightWord);
            if (prev < 0 || ayahOf[prev] !== ayahOf[rightWord] || !waqfMarked(prev))
                continue;
            const lefts = visits.filter((v) => v.word === prev && (complete(v) || pausalVisit(v)));
            const rights = visits.filter((v) => v.word === rightWord && (complete(v) || procliticCut(v) !== null));
            let best = null;
            for (const right of rights)
                for (const left of lefts) {
                    if (left.obsTo > right.obsFrom)
                        continue;
                    if (left.stepTo !== undefined && right.stepFrom !== undefined && right.stepFrom < left.stepTo)
                        continue;
                    if (!best || right.obsFrom < best.right.obsFrom || (right.obsFrom === best.right.obsFrom && left.obsTo > best.left.obsTo))
                        best = { left, right };
                }
            if (!best)
                continue;
            // A waqf-tail phone can sit just outside the pausal visit. The silence is after that phone.
            const cut = complete(best.right) ? best.right.obsFrom : procliticCut(best.right);
            let pauseAt = best.left.obsTo - 1;
            while (pauseAt + 1 < cut && waqfEdge.has(obs[pauseAt + 1].p))
                pauseAt++;
            if (cut <= best.left.obsTo || !runEndPause(pauseAt))
                continue;
            const raw = obs.slice(best.left.obsTo, cut).filter((p) => !p.junk).map((p) => p.p).join("");
            const said = stripEdge(raw);
            if (!said || phraseSpan(said))
                continue;
            const spelled = lexical.surplusWord(rightWord, said);
            if (!spelled)
                continue;
            const existing = issues.get(rightWord);
            if (existing && existing.cls !== "added_word")
                continue;
            issues.set(rightWord, {
                cls: "added_word", word: rightWord, last: rightWord, obsFrom: best.left.obsTo, obsTo: cut, observed: said, lexicon: true,
            });
        }
        // A spelled span can be lent to either neighbour by the greedy alignment.
        // Use visits only to bound the seam, then certify presence on the posteriors
        // left after excision. No complete visit or initial ownership is required.
        // Without certificates or a discovery callback, this path cannot emit.
        const inspectSeams = !!options.seamInsertion || insertionEvidence.size > 0;
        const seamPauses = [0], seamJunk = [0];
        const seamUtterances = [];
        let utteranceFrom = -1;
        for (const [key, value] of seamExcisionCache)
            if (value.until < obs[0].start)
                seamExcisionCache.delete(key);
        if (inspectSeams && frames && frames.startFrame >= 0)
            for (let i = 0; i < obs.length; i++) {
                seamPauses.push(seamPauses[i] + Number(runEndPause(i)));
                seamJunk.push(seamJunk[i] + Number(!!obs[i].junk));
                if (seamPauses[i + 1] > seamPauses[i]) {
                    if (utteranceFrom >= 0)
                        seamUtterances.push({ from: utteranceFrom, to: i + 1 });
                    utteranceFrom = i + 1;
                }
            }
        seamUtterances.sort((a, b) => (b.to - b.from) - (a.to - a.from) || a.from - b.from);
        if (inspectSeams && frames && frames.startFrame >= 0)
            for (const w1 of new Set(visits.map(v => v.word))) {
                if (w1 < first || !length(w1) || decided.has(w1) || issues.get(w1)?.lexicon)
                    continue;
                const prev = prevWord(w1), w2 = nextWord(w1);
                if (prev < 0 || w2 >= words.length || words[prev].surah !== words[w1].surah)
                    continue;
                const inner = ayahOf[prev] === ayahOf[w1];
                if (inner ? !waqfMarked(prev) : ayahFirst[ayahOf[w1]] !== w1)
                    continue;
                const lefts = visits.filter(v => v.word === prev && v.obsFrom >= 0 && v.obsTo > v.obsFrom);
                const ends = visits.filter(v => v.word === w2 && v.obsFrom >= 0 && v.obsTo > v.obsFrom);
                let found;
                for (const left of lefts)
                    for (const end of ends) {
                        if (found || left.obsTo > end.obsFrom)
                            continue;
                        const from = left.obsFrom, to = end.obsTo;
                        const f0 = obs[from].start, f1 = obs[to - 1].end + 1;
                        if (f0 < frames.startFrame || f1 > frames.endFrame)
                            continue;
                        if (inner && seamPauses[end.obsFrom] === seamPauses[from])
                            continue;
                        if (!seamUtterances.some(s => s.from >= from && s.to <= end.obsFrom))
                            continue;
                        const key = JSON.stringify([w1, f0, f1, obs.slice(from, end.obsFrom).map(p => [p.p, p.start, p.end, !!p.junk])]);
                        const cached = seamExcisionCache.get(key);
                        if (cached) {
                            if (cached.span)
                                found = {
                                    cls: "added_word", word: w1, last: w1, obsFrom: from + cached.span.from,
                                    obsTo: from + cached.span.to, observed: cached.span.said, lexicon: true,
                                };
                            continue;
                        }
                        const forms = [prev, w1, w2].map(wi => [...new Set([
                                ref.slice(words[wi].start, words[wi].end), index.isolatedWordForms?.[wi] ?? "",
                            ].filter(Boolean))]);
                        // Longer spans first: a whole word takes precedence over its lexical tail.
                        for (const { from: a, to: b } of seamUtterances) {
                            if (found)
                                break;
                            if (a < from || b > end.obsFrom)
                                continue;
                            if (seamJunk[b] !== seamJunk[a])
                                continue;
                            // Excision must take an entire pause-bounded utterance, not a fragment
                            // of a word or a held run that the remaining frames can still explain.
                            const said = stripEdge(surplusNasal(obs.slice(a, b).map(p => p.p).join("")));
                            if (!said || !lexical.surplusWord(w1, said) || phraseSpan(said))
                                continue;
                            if (lexical.fragmentOfSeam(w1, said))
                                continue;
                            const margins = excisedNeighbourMargins(frames, p => tokenId.get(p) ?? 0, forms, f0, f1, [obs[a].start, obs[b - 1].end + 1]);
                            if (!margins || margins.some(m => m < PHRASE_SWITCH))
                                continue;
                            const preceding = prevWord(prev);
                            const prefix = visits.filter(v => v.word === preceding && ayahOf[preceding] === ayahOf[prev] &&
                                v.obsFrom >= 0 && v.obsTo <= left.obsFrom).sort((a, b) => b.obsTo - a.obsTo)[0];
                            const candidate = { word: w1, said,
                                fromFrame: obs[a].start, toFrame: obs[b - 1].end + 1, seamFromFrame: f0, seamToFrame: f1,
                                prefixFrame: prefix && obs[prefix.obsFrom].start };
                            const permitted = options.seamInsertion ? options.seamInsertion(candidate) :
                                (insertionEvidence.get(insertionKey(words[w1], said, candidate.fromFrame, candidate.toFrame)) ?? 0) > 0.5;
                            if (!permitted)
                                continue;
                            found = { cls: "added_word", word: w1, last: w1, obsFrom: a, obsTo: b, observed: said, lexicon: true };
                            break;
                        }
                        seamExcisionCache.set(key, { until: f1, span: found ? {
                                from: found.obsFrom - from, to: found.obsTo - from, said: found.observed,
                            } : null });
                    }
                if (found)
                    issues.set(w1, found);
            }
        for (const e of stepEdits.sort((a, b) => b.lo - a.lo))
            steps.splice(e.lo, e.hi - e.lo, ...e.path);
        // The identical two-word lead plus a locked ayah end closes this choice. Score only the greedy
        // phones before its labelled pause, treating waqf tails and held sounds identically on both sides.
        // These candidates still need affirmative posterior support and the unchanged weak-evidence gate.
        if (rankOmission && trackerLocked)
            for (const slot of visits) {
                const wi = slot.word;
                const fillers = formulas.get(wi);
                if (!fillers || slot.obsFrom < 0 || slot.obsTo <= slot.obsFrom || slot.stepFrom === undefined)
                    continue;
                if (wi < first || decided.has(wi))
                    continue;
                if (cursor !== wi && (lockedAyah.get(ayahOf[wi])?.wordTo ?? -1) < wi)
                    continue;
                const left = visits.find((v) => v.word === wi - 1 && v.obsTo <= slot.obsFrom && counts(v) && !wrong(v));
                const lead = left && visits.find((v) => v.word === wi - 2 && v.obsTo <= left.obsFrom && counts(v) && !wrong(v));
                if (!left || !lead)
                    continue;
                const from = slot.obsFrom;
                const next = visits.find((v) => v.obsFrom >= slot.obsTo && v.word > wi);
                const limit = next?.obsFrom ?? obs.length;
                let to = slot.obsTo;
                while (to < limit && !labelledPause(to - 1))
                    to++;
                if (!labelledPause(to - 1))
                    continue;
                if (obs.slice(from, to).some((p) => p.junk))
                    continue;
                const path = steps.slice(slot.stepFrom).filter((s) => "obs" in s && s.obs >= from && s.obs < to);
                if (path.length !== to - from || path.some((s) => (s.op !== "diag" && s.op !== "ins") || index.wordAt(s.op === "ins" ? s.at : s.ref) !== wi))
                    continue;
                const said = stripEdge(obs.slice(from, to).map((p) => p.p).join(""));
                const phones = (s) => collapseHeld([...stripEdge(s)]);
                if (!said)
                    continue;
                const written = ref.slice(words[wi].start, words[wi].end);
                let best = spanLogP(phones(said), phones(written), omissionChannel);
                let alternative = null;
                for (const filler of fillers) {
                    const score = spanLogP(phones(said), phones(filler), omissionChannel);
                    if (score > best) {
                        best = score;
                        alternative = filler;
                    }
                }
                if (!alternative)
                    continue;
                candidates.push({
                    cls: "wrong_word", word: wi, last: wi, obsFrom: from, obsTo: to, observed: said,
                });
            }
        // A twin that only drops the madd before a hamza. Waqf still removes that vowel, so a labelled pause stays
        // quiet. Everywhere else the span has to be shorter than this reciter's own matched madd munfasil.
        for (const m of maddNow(steps).flags) {
            if (issues.has(m.word) || decided.has(m.word))
                continue;
            const drop = madd.drops.get(m.word);
            const visit = visits.find((v) => v.word === m.word && v.obsFrom >= 0 && v.obsFrom <= m.consObs && v.obsTo > m.consObs);
            issues.set(m.word, {
                cls: "wrong_word", word: m.word, last: m.word, obsFrom: visit?.obsFrom ?? m.consObs, obsTo: m.hamzaObs,
                observed: drop.alt, madd: true,
            });
            right.delete(m.word);
        }
        // Phones from the previous word's last in-order visit up to the first labelled pause.
        // A gap inside that previous word is already before `start`.
        const closingSlot = (wi, fallbackFrom) => {
            if (ayahLast[ayahOf[wi]] !== wi)
                return null;
            const ayah = ayahOf[wi];
            const prev = prevWord(wi);
            let anchored = -1;
            for (const v of visits) {
                if (v.word !== prev || v.obsFrom < 0 || v.obsTo <= anchored)
                    continue;
                // A repeat after a later word is not the in-order visit.
                if (visits.some((u) => u.obsFrom >= 0 && u.word > prev && u.obsTo > 0 && u.obsTo <= v.obsFrom))
                    continue;
                anchored = v.obsTo;
            }
            const start = anchored >= 0 ? anchored : fallbackFrom;
            if (start < 0 || start > obs.length)
                return null;
            let limit = obs.length;
            for (const v of visits) {
                if (v.obsFrom < start || ayahOf[v.word] === ayah)
                    continue;
                if (v.obsFrom < limit)
                    limit = v.obsFrom;
            }
            if (limit <= start)
                return null;
            // The first labelled pause after the previous word. Speech before it is the slot; a pause
            // earlier than that word is already outside `start`. Unowned phones after the pause (the
            // next ayah's onset, not yet a visit) stay out.
            let to = -1;
            for (let i = start; i < limit; i++) {
                if (PAUSE_TOKEN.has(obs[i].p)) {
                    to = i;
                    break;
                }
                if (i + 1 < obs.length && runEndPause(i)) {
                    to = i + 1;
                    break;
                }
            }
            return to > start ? { from: start, to } : null;
        };
        const slotText = (from, to) => obs.slice(from, to).filter((p) => !p.junk && !PAUSE_TOKEN.has(p.p)).map((p) => p.p);
        const mannerContradicts = (wi, phones) => {
            const heard = lastManner(phones.join(""));
            const written = pausalManner(wi);
            return !!heard && !!written && heard !== written;
        };
        for (const [wi, issue] of [...issues]) {
            if (issue.phrase || issue.word !== wi)
                continue;
            if (issue.cls !== "wrong_word" && issue.cls !== "omitted_word")
                continue;
            const slot = closingSlot(wi, issue.obsFrom);
            if (!slot)
                continue;
            const phones = slotText(slot.from, slot.to);
            if (!mannerContradicts(wi, phones))
                continue;
            if (issue.cls === "wrong_word" && issue.last === wi) {
                issue.manner = true;
                continue;
            }
            // An omission already raised on this word. Speech in the slot (two non-blank tokens, one a
            // consonant) that contradicts the pausal final becomes that same accusation as a wrong word.
            if (issue.cls !== "omitted_word" || issue.word !== wi)
                continue;
            const consonant = phones.some((p) => CONSONANTS.has(p) || MANNER[p] === "nasal");
            if (phones.length < 2 || !consonant)
                continue;
            issues.set(wi, {
                cls: "wrong_word", word: wi, last: wi, obsFrom: slot.from, obsTo: slot.to,
                observed: phones.join(""), stringPath: true, manner: true,
            });
        }
        return { issues, lexical: candidates, head, furthest: reached, steps, right, bound: new Set(last.keys()), visits: visits.filter(counts) };
    };
    /** Matched phonemes on the word after an error, heard after it: the next word has begun. */
    const onset = (steps, issue) => {
        // A parallel phrase is only raised once its shared exit word has matched, which is already past the
        // interior word. The immediate next word can be the suffix the two phrases disagree on, so exact
        // phoneme hits there are the wrong test.
        if (issue.phrase)
            return true;
        const next = nextWord(issue.last);
        // After the Quran's last word there is no next word to begin: decide at the passage end instead.
        if (next >= words.length)
            return false;
        let n = 0;
        for (const s of steps)
            if (s.op === "diag" && s.obs >= issue.obsTo && index.wordAt(s.ref) === next && ref[s.ref] === obs[s.obs].p)
                n++;
        return n >= Math.min(ONSET, words[next].end - words[next].start);
    };
    /**
     * refinements.omissionDue: the reciter has read on past a suspected omission. For a skipped passage (3+ words),
     * alert as soon as 2 words after the gap are heard right and `sureOf(o)` passes (no extra timer when the tracker
     * itself is already locked past the gap; 500 ms otherwise). For a single omitted word, wait up to 300 ms once 2
     * words after it are heard right (with at least 1 begun after suspicion, or the tracker past it) and `sureOf(o)`.
     */
    const readOnPast = (o, visits, minimumWords = 2) => {
        const skip = o.issue.cls === "skipped_passage";
        const tail = visits.at(-1);
        if (!tail || tail.word <= o.issue.last)
            return false;
        const after = new Set();
        const afterSince = new Set();
        for (const v of visits) {
            if (v.word <= o.issue.last || v.obsFrom < 0 || wrong(v))
                continue;
            after.add(v.word);
            if (obs[v.obsFrom].start * frameMs >= o.sinceMs)
                afterSince.add(v.word);
        }
        const trackerPast = trackerLocked && cursor > o.issue.last;
        if (skip) {
            const delay = confirm.after === "delay" && !trackerPast ? Math.min(confirm.ms, 500) : 0;
            if (nowMs - o.sinceMs < delay)
                return false;
            return after.size >= minimumWords && sureOf(o);
        }
        const delay = confirm.after === "delay" ? Math.min(confirm.ms, 300) : 0;
        if (nowMs - o.sinceMs < delay)
            return false;
        return after.size >= minimumWords && (afterSince.size >= 1 || trackerPast) && sureOf(o);
    };
    /**
     * Parallel phrases the alignment has entered and left: the written phonemes against each attested substitute,
     * over the frames from the shared entry word to the shared exit word. Suffix frames sit in that one span, so
     * they cannot be lent to a neighbour and counted again. The best path that clears `PHRASE_SWITCH` is a wrong word.
     */
    const parallelCandidates = (aligned) => {
        if (!frames || frames.startFrame < 0 || !parallels.size)
            return [];
        let loW = Infinity;
        let hiW = -1;
        for (const s of aligned)
            if (s.op === "diag") {
                const wi = index.wordAt(s.ref);
                if (wi < loW)
                    loW = wi;
                if (wi > hiW)
                    hiW = wi;
            }
        if (hiW < loW)
            return [];
        const ids = (s) => [...s].map((p) => tokenId.get(p) ?? 0);
        const covered = (start, length) => {
            const w0 = words[start].start;
            const w1 = words[start + length - 1].end;
            const entry = start;
            const exit = start + length - 1;
            let from = -1;
            let to = -1;
            let entryDiag = false;
            let exitDiag = false;
            let run = false;
            const reset = () => { from = -1; to = -1; entryDiag = false; exitDiag = false; run = false; };
            for (const s of aligned) {
                if (s.op === "jump" || s.op === "lead") {
                    if (exitDiag)
                        break;
                    reset();
                    continue;
                }
                const refAt = s.op === "ins" ? s.at : s.ref;
                if (refAt < w0 || refAt >= w1) {
                    if (exitDiag)
                        break;
                    if (run)
                        reset();
                    continue;
                }
                run = true;
                const wi = index.wordAt(Math.min(refAt, w1 - 1));
                if (s.op === "diag" && wi === entry)
                    entryDiag = true;
                if (s.op === "diag" && wi === exit)
                    exitDiag = true;
                if ("obs" in s && entryDiag) {
                    if (from < 0)
                        from = s.obs;
                    to = s.obs + 1;
                }
            }
            return entryDiag && exitDiag && to > from ? { from, to } : null;
        };
        const collapse = (t) => collapseHeld([...t]).join("");
        /** Mean decoder confidence over the heard phones that miss the written phrase and match the parallel. */
        const switchedClarity = (path, span) => {
            const heard = obs.slice(span.from, span.to);
            const said = heard.map((p) => p.p).join("");
            const wCol = collapse(path.written), aCol = collapse(path.alt), sCol = collapse(said);
            const off = new Set(editPath(path.written, said).flatMap((o) => (o.op === "sub" || o.op === "ins" ? [o.obsAt] : [])));
            const on = editPath(path.alt, said).flatMap((o) => (o.op === "match" && off.has(o.obsAt) ? [heard[o.obsAt].conf] : []));
            if (on.length)
                return on.reduce((a, c) => a + c, 0) / on.length;
            // Pure-deletion parallel (e.g. alayhima -> alayhi) has no substituted phones; require the decode to prefer alt.
            const edits = (a, b) => editPath(a, b).filter((o) => o.op !== "match").length;
            return edits(aCol, sCol) < edits(wCol, sCol) ? 1 : 0;
        };
        const out = [];
        const taken = new Set();
        for (let w = loW; w <= hiW; w++) {
            const paths = parallels.get(w);
            if (!paths || taken.has(w) || decided.has(w))
                continue;
            let best = null;
            for (const path of paths) {
                const span = covered(path.start, 4);
                if (!span)
                    continue;
                const f0 = obs[span.from].start;
                const f1 = obs[span.to - 1].end + 1;
                if (f1 - f0 < 4 || f0 < frames.startFrame || f1 > frames.endFrame)
                    continue;
                const altNll = frames.nll(ids(collapse(path.alt)), f0, f1);
                if (!Number.isFinite(altNll))
                    continue;
                // Blank-owned frames say nothing about which phrase was said. A flat phone frame (the whole inventory
                // sharing the mass) is not a heard word either.
                let speech = 0;
                let heard = 0;
                const blankOwns = Math.log(0.5);
                for (let f = f0; f < f1; f++) {
                    const row = frames.row(f);
                    if (row[0] >= blankOwns)
                        continue;
                    let top = row[1];
                    for (let i = 2; i < row.length; i++)
                        if (row[i] > top)
                            top = row[i];
                    speech += Math.exp(top);
                    heard++;
                }
                if (heard < 4 || speech / heard < PHRASE_PEAK)
                    continue;
                const margin = frames.nll(ids(collapse(path.written)), f0, f1) - altNll;
                // The attested-parallel discount is for a substitute heard surely. Where the phones that leave the written
                // phrase for this one were decoded below `UNSURE` (ل heard as ن on a phone band), it is the confusable
                // sound `supportNeed` doubles for, and it takes that same bar.
                const need = switchedClarity(path, span) < UNSURE ? 2 * support : PHRASE_SWITCH;
                if (!(margin >= need) || (best && margin <= best.margin))
                    continue;
                best = { path, span, margin, need };
            }
            if (!best)
                continue;
            taken.add(w);
            out.push({
                cls: "wrong_word", word: w, last: w, obsFrom: best.span.from, obsTo: best.span.to, observed: best.path.altWord,
                supportRange: [best.span.from, best.span.to], phrase: { written: best.path.written, alt: best.path.alt, need: best.need },
            });
        }
        return out;
    };
    const evaluate = (out, final) => {
        // The session ended, or the cursor left the span, before a unique continuation arrived.
        // Frozen slot accusations were judged on the committed window; this copy is the one they name.
        if (watching.size && (final || (cursor >= 0 && !spanStillOpen(cursor)))) {
            resolveWatching();
            releaseFrozen(out, false);
        }
        if (anchor === null || !obs.length)
            return;
        setWindow();
        steps = align();
        const judged = judge(steps);
        const beforeGap = pendingGap;
        noteLock();
        const issues = judged?.issues ?? new Map();
        if (beforeGap && (!pendingGap || beforeGap.left !== pendingGap.left || beforeGap.right !== pendingGap.right)) {
            closeGap(out, issues, beforeGap.left, beforeGap.right, true);
        }
        if (pendingGap)
            closeGap(out, issues, pendingGap.left, pendingGap.right, final);
        keepLedger(issues);
        // One unread run, two emitters. The seam starts after the ledger ayah and the words between them are bound
        // refrain or shared duplicate-span text (or there are none). The ledger key is the earlier one, so the seam
        // is dropped. A unique word between them keeps both. The span is the one the fit already accepted, including
        // a skip confirmed before this window's anchor.
        const bound = judged?.bound ?? new Set();
        if (ledgerSpans.size)
            for (const [wi, issue] of [...issues]) {
                if (issue.cls !== "skipped_passage" || ledgerSpans.has(wi))
                    continue;
                for (const [, last] of ledgerSpans) {
                    if (issue.word <= last)
                        continue;
                    let same = true;
                    for (let w = last + 1; w < issue.word; w++) {
                        if (words[w].end === words[w].start)
                            continue;
                        if (!bound.has(w) || !copyText.has(w)) {
                            same = false;
                            break;
                        }
                    }
                    if (same) {
                        issues.delete(wi);
                        break;
                    }
                }
            }
        if (!judged && !issues.size)
            return;
        if (judged)
            steps = judged.steps;
        const head = judged?.head ?? cursor;
        const reached = judged?.furthest ?? cursor;
        const right = judged?.right ?? new Set();
        // Use the final (possibly repaired) path and identical frames/context for both acoustic hypotheses. Unlike the
        // legacy path, a lexical candidate needs affirmative support; absent or indeterminate posteriors mean abstain.
        if (judged) {
            for (const candidate of judged.lexical) {
                if (supported(candidate, true) !== true)
                    continue;
                issues.set(candidate.word, candidate);
                right.delete(candidate.word);
            }
        }
        for (const candidate of parallelCandidates(steps)) {
            const existing = [...issues.values()].find((i) => i.word <= candidate.word && candidate.word <= i.last);
            if (existing && !(existing.cls === "omitted_word" && existing.word === candidate.word && existing.last === candidate.word))
                continue;
            if (supported(candidate, true) !== true)
                continue;
            issues.set(candidate.word, candidate);
            right.delete(candidate.word);
        }
        // Only the support-path addition is removed. Keep the wrong word's decision evidence and report the
        // combined heard span, so absorbing a tail cannot promote an uncertain wrong word into a warning.
        if (judged)
            for (const [wi, added] of [...issues]) {
                if (added.cls !== "added_word" || added.lexicon || decided.has(wi))
                    continue;
                const wrong = issues.get(prevWord(wi));
                if (!wrong || wrong.cls !== "wrong_word")
                    continue;
                const location = toRef(wrong.word);
                const confirmed = decided.has(wrong.word) ? emitted.find(e => e.state === "confirmed" && e.errorClass === "wrong_word" &&
                    e.location.surah === location.surah && e.location.ayah === location.ayah && e.location.word === location.word) : undefined;
                // An uncertain decision is not an accusation that can own another word's speech.
                if (decided.has(wrong.word) && !confirmed)
                    continue;
                const union = swapTailUnion(wrong, added, {
                    nextWord, visits: judged.visits, labelledPause,
                    heard: span => heardSpan({ ...wrong, ...span }), spellsWord: lexical.surplusWord,
                });
                if (!union)
                    continue;
                issues.set(wrong.word, { ...wrong, heardUnion: union });
                issues.delete(wi);
                if (confirmed)
                    confirmed.observed = union.observed;
            }
        // An addition after the Quran's last word (past the end of An-Nas) has no following word to sit before, so it
        // cannot be located or reported; without this its index is out of range and the session dies.
        for (const wi of [...issues.keys()])
            if (wi >= words.length)
                issues.delete(wi);
        furthest = Math.max(furthest, reached);
        for (const [wi, o] of [...open]) {
            const now = issues.get(wi);
            if (!now) {
                // Commit moved the anchor past a held slot. The accusation was made on the locked-step window;
                // keep it until the continuation, instead of dropping it because this window no longer covers it.
                if (heldSlot(wi) && wi < anchor) {
                    freezeSlot(wi, o);
                    continue;
                }
                open.delete(wi);
                out.push(event(o, "resolved"));
                ledgerSpans.delete(wi);
            }
            else {
                const moved = now.cls !== o.issue.cls;
                o.issue = now;
                if (moved)
                    out.push(event(o, "suspected"));
            }
        }
        for (const [wi, issue] of issues) {
            if (open.has(wi) || decided.has(wi))
                continue;
            if (issue.cls === "skipped_passage" &&
                (overlapsConfirmedSkip(issue.word, issue.last) ||
                    [...open.values()].some((o) => o.issue.cls === "skipped_passage" && issue.word <= o.issue.last && o.issue.word <= issue.last))) {
                continue;
            }
            const o = { id: `${words[wi].surah}:${words[wi].ayah}:${words[wi].word}#${++seq}`, issue, sinceMs: nowMs, ...(occurrencesOn ? { occurrence } : {}) };
            open.set(wi, o);
            out.push(event(o, "suspected"));
        }
        for (const o of [...open.values()]) {
            const { issue } = o;
            const omission = issue.cls === "omitted_word" || issue.cls === "skipped_passage";
            // The swallowed next word never advances `head`. The joint fit already heard it; wait until a later word or
            // the passage end so earlier audio can still resolve the suspicion.
            const followed = issue.pairOnset || onset(steps, issue);
            const past = head !== issue.word || (issue.pairOnset === true && final);
            const due = omission
                ? final || ayahOf[reached] >= ayahOf[issue.last] + 2
                : past &&
                    followed &&
                    (confirm.after === "next-word" || nowMs - o.sinceMs >= confirm.ms || (final && declared && (!latched || (policy.finaliseFree ?? true)) && [...right].some((wi) => wi > issue.last)));
            // A slot the two copies disagree on stays open until the continuation picks a copy.
            if (heldSlot(issue.word))
                continue;
            if (due)
                decide(o, out);
            // The session ended first. A declared passage (or a latched free one, with `finaliseFree`) confirms once a later
            // word was recited right; otherwise it ends uncertain.
            else if (final)
                decide(o, out, "uncertain");
            else if (omission && declared && !latched && judged) {
                if (afterOmissionWords !== undefined && readOnPast(o, judged.visits, afterOmissionWords)) {
                    decide(o, out);
                }
                else if (omissionDue && !o.due && readOnPast(o, judged.visits)) {
                    // The reader has read on past the omission. Send the early signal while the decision stays open.
                    o.due = true;
                    out.push(event(o, "suspected"));
                }
            }
        }
        if (latched && passage) {
            passage.from = Math.max(passage.from, ayahFirst[Math.max(0, ayahOf[anchor] - 1)]);
            passage.to = Math.max(passage.to, furthest, anchor);
        }
        // Same commit a locked step uses, including while a span is held. Skipping it left `lead` set and the
        // whole opening in one alignment, so the word-1 gap the spelled-surplus rule reads was no longer that gap.
        if (!final && obs.length > MAX_WINDOW)
            commit(steps, out);
    };
    /** Freeze the window's older part at a word boundary, deciding errors left behind it. */
    const commit = (steps, out) => {
        const limit = obs.length - KEEP;
        let cut = -1;
        let at = -1;
        for (let k = 0; k < steps.length; k++) {
            const s = steps[k];
            if (s.op !== "diag" || s.obs >= limit)
                continue;
            const next = steps[k + 1];
            if (isWordStart(s.ref + 1) && next?.op === "diag" && next.ref === s.ref + 1) {
                cut = s.obs + 1;
                at = s.ref + 1;
            }
        }
        if (cut < 0)
            return;
        const floor = obs[cut].start;
        for (const b of maddNow(steps).baseline)
            if (b.frame < floor && !pastMadd.some((p) => p.frame === b.frame))
                pastMadd.push(b);
        const word = index.wordAt(at);
        for (const o of [...open.values()])
            if (o.issue.word < word && heldSlot(o.issue.word))
                freezeSlot(o.issue.word, o);
        for (const o of [...open.values()])
            if (o.issue.word < word && !heldSlot(o.issue.word))
                decide(o, out);
        for (const o of open.values()) {
            const range = o.issue.supportRange;
            const union = o.issue.heardUnion;
            o.issue = { ...o.issue, obsFrom: Math.max(0, o.issue.obsFrom - cut), obsTo: Math.max(0, o.issue.obsTo - cut),
                ...(union ? { heardUnion: { ...union, obsFrom: Math.max(0, union.obsFrom - cut), obsTo: Math.max(0, union.obsTo - cut) } } : {}),
                ...(range ? { supportRange: [Math.max(0, range[0] - cut), Math.max(0, range[1] - cut)] } : {}) };
        }
        obs = obs.slice(cut);
        anchor = word;
        lead = 0;
        fromLock = false;
    };
    const track = (events, out) => {
        let next = null;
        for (const e of events) {
            if (e.type !== "position")
                continue;
            const p = e;
            // The continuation picked a copy. Held slots are judged against that member, not sealed here.
            if (p.relocated) {
                trackerLocked = true;
                const from = wordIndex(p.relocated.from);
                const to = wordIndex(p.relocated.to);
                resolveWatching();
                if (from >= 0 && to >= 0 && from !== to)
                    rebase(from, to, out);
                else
                    releaseFrozen(out, false);
                continue;
            }
            if (p.state === "locked" && p.observed[0]) {
                cursor = wordIndex(p.observed[0].word);
                // Only the first lock, before it has heard a location-unique word, holds differing slots.
                if (p.spanHold) {
                    noteSpan(cursor);
                    noteSpan(wordIndex(p.observed[0].span.start));
                }
            }
            // A misfit hold keeps this lock and keeps delivering tokens. An open issue stays only when its edit
            // explains the drop; the rest end uncertain. Slot accusations fall back to this copy instead of being sealed.
            if (p.hold === "start") {
                const skip = slotWords();
                resolveWatching();
                releaseFrozen(out, false);
                sealOpen(out, skip);
            }
            if (p.state !== "locked") {
                trackerLocked = false;
                // Lost, it latches again on the next lock.
                if (latched && passage) {
                    passage = undefined;
                    declared = false;
                }
                if (declared)
                    continue;
                if (anchor !== null)
                    dropAnchor(out);
                next = null;
                continue;
            }
            trackerLocked = true;
            const start = wordIndex(p.observed[0].span.start);
            const end = wordIndex(p.observed[0].word);
            if (latched && !passage) {
                passage = { from: start, to: end };
                declared = true;
                next = start;
                continue;
            }
            if (declared) {
                if (end - start + 1 < JUMP_WORDS || !offPassage(start) || !offPassage(end) || fitsPassage(start, end))
                    continue;
                if (latched)
                    passage = { from: start, to: end };
                else
                    declared = false;
                if (anchor !== null)
                    dropAnchor(out);
                next = start;
                continue;
            }
            if (passage && !offPassage(end)) {
                // Back on the declared passage after a jump.
                declared = true;
                if (anchor !== null)
                    dropAnchor(out);
                next = start;
                continue;
            }
            if (anchor === null)
                next ??= start;
            else if (words[end].start < lo || words[end].start >= hi) {
                // A jump the window can't follow: start over where the tracker went.
                dropAnchor(out);
                next = start;
            }
        }
        return next;
    };
    /**
     * Occurrence-aware: an anchor at or before words already decided starts a new recitation of them (a repeat pass,
     * a review loop in a long session). Those words are judged afresh, and their old skip spans no longer dedupe.
     */
    const newOccurrencePass = (from) => {
        let again = false;
        for (const wi of [...decided])
            if (wi >= from)
                (decided.delete(wi), (again = true));
        if (!again)
            return;
        occurrence++;
        for (let i = confirmedSkips.length - 1; i >= 0; i--)
            if (confirmedSkips[i].last >= from)
                confirmedSkips.splice(i, 1);
        for (const a of [...ledgerDone])
            if (a >= ayahOf[from])
                ledgerDone.delete(a);
    };
    /** Start aligning: from the declared passage, or where the tracker locked. */
    const anchorOn = (next, events) => {
        if (anchor === null && next === null && declared && obs.length) {
            anchor = passage.from;
            lead = obs.length;
            fromLock = false;
            furthest = -1;
        }
        else if (anchor === null && next !== null) {
            if (occurrencesOn)
                newOccurrencePass(next);
            anchor = next;
            const end = events.filter((e) => e.type === "position").at(-1).observed[0].word;
            const endWord = wordIndex(end);
            const span = words[endWord].end - words[next].start;
            lead = Math.max(0, obs.length - span - 4);
            fromLock = true;
            furthest = modernRef ? Math.max(next, endWord) : -1;
        }
    };
    return {
        push(evidence, events) {
            for (const p of evidence.phonemes)
                for (const m of p.seamInsertions ?? []) {
                    if (Number.isFinite(m.marginal) && m.marginal >= 0 && m.marginal <= 1 &&
                        Number.isInteger(m.fromFrame) && m.toFrame > m.fromFrame) {
                        const key = insertionKey(m.word, m.observed, m.fromFrame, m.toFrame);
                        insertionEvidence.set(key, Math.max(insertionEvidence.get(key) ?? 0, m.marginal));
                    }
                }
            const out = [];
            frameMs = evidence.frameMs;
            if (frames && evidence.posteriors)
                frames.append(evidence.posteriors);
            const next = track(events, out);
            const before = obs.length;
            obs.push(...evidence.phonemes.map((p) => ({ ...p })));
            chunkFrom = before;
            markPhrases(before);
            const lastPh = obs.at(-1);
            if (lastPh)
                nowMs = Math.max(nowMs, (lastPh.end + 1) * frameMs);
            anchorOn(next, events);
            if (anchor === null) {
                if (obs.length > HISTORY)
                    obs = obs.slice(-HISTORY);
            }
            else {
                evaluate(out, false);
            }
            if (frames && obs.length) {
                const floor = ledgerFloor();
                frames.dropBefore(floor === null ? obs[0].start : Math.min(obs[0].start, floor));
            }
            return out;
        },
        end(events = []) {
            const out = [];
            const next = track(events, out);
            anchorOn(next, events);
            evaluate(out, true);
            return out;
        },
        mistakes() {
            return emitted.filter((e) => e.state === "confirmed" || (policy.countResolved && e.state === "resolved"));
        },
    };
}
Object.defineProperties(__e, { "createChecker": { enumerable: true, configurable: true, get: () => createChecker } });
return __e;
})();
// engine/v6-gate.js
const m28 = (() => {
const __e = {};


/**
 * Tilawa v6 Calibrated Confirmation Gate (`V6-010`).
 *
 * Independently designed from first principles:
 * - Neyman-Pearson (1933) / Platt (1999) L2-regularized logistic calibration over
 *   multi-signal acoustic & prosodic features fitted on contributor-disjoint calibration splits.
 * - Single unified per-occurrence decision: `confirmed` | `uncertain` | `pass`.
 * - Physical `signalQuality` comes strictly from channel/SNR/clipping quality, NEVER text agreement.
 */
const sigmoid = (x) => (x >= 0 ? 1 / (1 + Math.exp(-x)) : Math.exp(x) / (1 + Math.exp(x)));
/** Default uncalibrated priors (overridden by `tools/v6_calibrate_gate.py` on disjoint calibration splits). */
function defaultV6GateConfig() {
    const memBase = {
        bias: -4.2,
        wVerifierLlr: 0.42,
        wStreamLlr: 0.18,
        wHoldDurationDeficit: 0.0,
        wHoldAbsence: 0.0,
        wVadRecitation: 0.35,
        wVadNonSpeech: -2.2,
        wSignalQuality: 1.4,
        wVerifierEditRatio: 2.0,
        wDeclaredBonus: 0.35,
        confirmThreshold: 0.72,
        uncertainThreshold: 0.35,
        minSignalQuality: 0.25,
    };
    const phoneBase = {
        bias: -4.5,
        wVerifierLlr: 0.55,
        wStreamLlr: 0.08,
        wHoldDurationDeficit: 0.0,
        wHoldAbsence: 0.0,
        wVadRecitation: 0.4,
        wVadNonSpeech: -2.5,
        wSignalQuality: 1.5,
        wVerifierEditRatio: 1.2,
        wDeclaredBonus: 0.25,
        confirmThreshold: 0.78,
        uncertainThreshold: 0.40,
        minSignalQuality: 0.30,
    };
    const holdBase = {
        bias: -3.8,
        wVerifierLlr: 0.15,
        wStreamLlr: 0.05,
        wHoldDurationDeficit: 2.6,
        wHoldAbsence: 3.2,
        wVadRecitation: 0.3,
        wVadNonSpeech: -2.5,
        wSignalQuality: 1.4,
        wVerifierEditRatio: 0.0,
        wDeclaredBonus: 0.2,
        confirmThreshold: 0.80,
        uncertainThreshold: 0.42,
        minSignalQuality: 0.32,
    };
    return {
        schema: "tilawa.v6.gate/1",
        classes: {
            wrong_word: { ...memBase },
            omitted_word: { ...memBase, wVadRecitation: -0.45, bias: -3.6 },
            added_word: { ...memBase, wVadRecitation: 1.2, bias: -4.6 },
            skipped_passage: { ...memBase, bias: -3.4 },
            makharij: { ...phoneBase },
            short_vowel: { ...phoneBase, bias: -4.3 },
            long_vowel: { ...phoneBase, bias: -4.3 },
            tafkheem: { ...phoneBase, bias: -4.1 },
            qalqalah: { ...phoneBase, bias: -4.1 },
            shadda: { ...holdBase },
            ghunna: { ...holdBase },
            madd_natural: { ...holdBase, wHoldDurationDeficit: 3.4, wHoldAbsence: 1.8 },
        },
    };
}
/** Evaluate calibrated logistic gate for one candidate site. */
function evaluateV6Gate(errorClass, f, cfg = defaultV6GateConfig()) {
    const p = cfg.classes[errorClass];
    const deficit = Math.max(0, 1 - f.holdDurationRatio);
    const absence = Math.max(0, Math.min(1, 1 - f.holdPeakProb));
    const llrCap = p.maxVerifierLlr ?? 30;
    const llr = Math.max(-20, Math.min(llrCap, f.verifierLlr));
    const er = Math.max(0, Math.min(2, f.verifierEditRatio));
    const errFit = Math.max(0, Math.min(2, f.errorHypEditRatio ?? 0));
    const flankFit = Math.max(0, Math.min(1, f.flankFitRatio ?? 1));
    const llrPerPh = Math.max(-10, Math.min(15, f.llrPerPhoneme ?? 0));
    const logit = p.bias +
        p.wVerifierLlr * llr +
        p.wStreamLlr * f.streamLlr +
        p.wHoldDurationDeficit * deficit +
        p.wHoldAbsence * absence +
        p.wVadRecitation * f.vadRecitationProb +
        p.wVadNonSpeech * f.vadNonSpeechProb +
        p.wSignalQuality * f.signalQuality +
        p.wVerifierEditRatio * er +
        (f.declaredMode ? p.wDeclaredBonus : 0) +
        (p.wErrorHypEditRatio ?? 0) * errFit +
        (p.wFlankFitRatio ?? 0) * flankFit +
        (p.wLlrPerPhoneme ?? 0) * llrPerPh;
    const probability = sigmoid(logit);
    if (probability >= p.confirmThreshold) {
        if (f.signalQuality < p.minSignalQuality) {
            return { state: "uncertain", probability, logit, reason: "low_signal_quality" };
        }
        return { state: "confirmed", probability, logit, reason: "confirmed" };
    }
    if (probability >= p.uncertainThreshold) {
        return { state: "uncertain", probability, logit, reason: "below_confirm_threshold" };
    }
    return { state: "pass", probability, logit, reason: "pass" };
}
Object.defineProperties(__e, { "defaultV6GateConfig": { enumerable: true, configurable: true, get: () => defaultV6GateConfig }, "evaluateV6Gate": { enumerable: true, configurable: true, get: () => evaluateV6Gate } });
return __e;
})();
// engine/v6-word-align.js
const m29 = (() => {
const __e = {};

const PosteriorFrames = m4.PosteriorFrames;
/**
 * Tilawa v6 CTC Viterbi forced aligner for exact acoustic word spans (`[start10ms, end10ms]`).
 *
 * Maps a sequence of reference word indices onto 40 ms streaming `PosteriorFrames` so
 * `TilawaV6Verifier` receives exact acoustic word boundaries (to ±40 ms) rather than
 * tracker lock-emission timestamps.
 */

/**
 * Forced-align `wordIndices` onto `posteriors` over 40 ms frame window `[frameFrom, frameTo)`.
 * Returns exact acoustic spans for each word in `wordIndices`, or null if alignment is infeasible.
 */
function alignWordsCtc40ms(pf, index, wordIndices, frameFrom, frameTo, options) {
    const f0 = Math.max(pf.startFrame, frameFrom);
    const f1 = Math.min(pf.endFrame, frameTo);
    const T = f1 - f0;
    if (T <= 0 || wordIndices.length === 0)
        return null;
    const tokMap = options.tokenToId;
    const labels = [];
    const wordLabelRanges = [];
    for (const wi of wordIndices) {
        const w = index.words[wi];
        if (!w || w.end <= w.start)
            continue;
        const lo = labels.length;
        for (let p = w.start; p < w.end; p++) {
            const id = tokMap.get(index.phonemes[p]);
            if (id !== undefined && id > 0)
                labels.push(id);
        }
        if (labels.length > lo) {
            wordLabelRanges.push({ wi, lo, hi: labels.length });
        }
    }
    const L = labels.length;
    if (L === 0)
        return null;
    // Standard CTC expanded state sequence: [0, l_0, 0, l_1, ..., 0], length S = 2*L + 1
    const S = 2 * L + 1;
    if (T < L)
        return null; // Too few frames to emit every label (strict CTC feasibility)
    const stateTok = new Int32Array(S);
    for (let i = 0; i < L; i++)
        stateTok[2 * i + 1] = labels[i];
    const NEG_INF = -1e30;
    let prev = new Float64Array(S).fill(NEG_INF);
    let cur = new Float64Array(S).fill(NEG_INF);
    // Backpointer stores delta in {0, 1, 2} (s - prevS) using Uint8Array (tiny memory!)
    const bp = new Uint8Array(T * S);
    const row0 = pf.row(f0);
    prev[0] = row0[0];
    prev[1] = row0[stateTok[1]];
    for (let t = 1; t < T; t++) {
        const row = pf.row(f0 + t);
        const bpOff = t * S;
        cur.fill(NEG_INF);
        for (let s = 0; s < S; s++) {
            let best = prev[s];
            let delta = 0;
            if (s >= 1 && prev[s - 1] > best) {
                best = prev[s - 1];
                delta = 1;
            }
            if (s >= 2 && stateTok[s] !== 0 && stateTok[s] !== stateTok[s - 2] && prev[s - 2] > best) {
                best = prev[s - 2];
                delta = 2;
            }
            if (best > NEG_INF * 0.5) {
                cur[s] = best + row[stateTok[s]];
                bp[bpOff + s] = delta;
            }
        }
        const tmp = prev;
        prev = cur;
        cur = tmp;
    }
    let s = prev[S - 1] >= prev[S - 2] ? S - 1 : S - 2;
    if (prev[s] <= NEG_INF * 0.5)
        return null;
    const path = new Int32Array(T);
    for (let t = T - 1; t >= 0; t--) {
        path[t] = s;
        s -= bp[t * S + s];
    }
    // Extract first & last 40 ms frame for each label index 0..L-1
    const lblFirst = new Int32Array(L).fill(-1);
    const lblLast = new Int32Array(L).fill(-1);
    const lblSumLp = new Float64Array(L);
    const lblCnt = new Int32Array(L);
    for (let t = 0; t < T; t++) {
        const st = path[t];
        if ((st & 1) === 1) {
            const li = st >> 1;
            const absF = f0 + t;
            if (lblFirst[li] === -1)
                lblFirst[li] = absF;
            lblLast[li] = absF;
            lblSumLp[li] += pf.row(absF)[stateTok[st]];
            lblCnt[li]++;
        }
    }
    const shift10 = options.shift10ms ?? 0;
    const spans = [];
    for (const r of wordLabelRanges) {
        let wStart = -1;
        let wEnd = -1;
        let sumLp = 0;
        let cnt = 0;
        for (let li = r.lo; li < r.hi; li++) {
            if (lblFirst[li] !== -1) {
                if (wStart === -1 || lblFirst[li] < wStart)
                    wStart = lblFirst[li];
                if (lblLast[li] + 1 > wEnd)
                    wEnd = lblLast[li] + 1;
                sumLp += lblSumLp[li];
                cnt += lblCnt[li];
            }
        }
        if (wStart === -1 || wEnd <= wStart)
            continue;
        // Expand word edge symmetrically by 1 half-frame (20 ms) so CTC peak spikes cover the full phoneme body
        const s10 = Math.max(0, wStart * 4 + shift10 - 2);
        const e10 = Math.max(s10 + 8, wEnd * 4 + shift10 + 2);
        spans.push({
            wi: r.wi,
            start40: wStart,
            end40: wEnd,
            start10: s10,
            end10: e10,
            meanLogProb: cnt > 0 ? sumLp / cnt : -10,
        });
    }
    return spans;
}
/** Convenience wrapper that constructs `PosteriorFrames` from a `PhonemeEvidence` object. */
function buildPosteriorFrames(evidence, vocabSize) {
    if (!evidence.posteriors || evidence.posteriors.nFrames <= 0)
        return null;
    const pf = new PosteriorFrames(vocabSize);
    pf.append(evidence.posteriors);
    return pf;
}
/**
 * When a tracker acquires mid-phrase (e.g., on word 2 or 3 of a short clip or ayah),
 * test prepending `k = 0..maxBackfill` preceding words from the same ayah before `lockedWords[0]`
 * and pick the prefix minimizing total CTC NLL over `[frameFrom, frameTo)`.
 *
 * This both (a) stops CTC forced alignment from swallowing unspoken/un-locked lead-in audio
 * into `lockedWords[0]`, and (b) brings early acquisition words (e.g. word 1 of Al-Fatihah or
 * word 2 of a 3-word clip) cleanly into full-coverage verification without any oracle info!
 */
function backfillPrefixWordsCtc(pf, index, lockedWordIndices, frameFrom, frameTo, options) {
    if (lockedWordIndices.length === 0)
        return [];
    const firstWi = lockedWordIndices[0];
    const firstW = index.words[firstWi];
    if (!firstW)
        return [...lockedWordIndices];
    const maxK = options.maxBackfill ?? 3;
    const minWi = options.minWi ?? 0;
    const f0 = Math.max(pf.startFrame, frameFrom);
    const f1 = Math.min(pf.endFrame, frameTo);
    if (f1 <= f0)
        return [...lockedWordIndices];
    const encodeWord = (wi) => {
        const w = index.words[wi];
        if (!w || w.end <= w.start)
            return [];
        const ids = [];
        for (let p = w.start; p < w.end; p++) {
            const id = options.tokenToId.get(index.phonemes[p]);
            if (id !== undefined && id > 0)
                ids.push(id);
        }
        return ids;
    };
    // Bound scoring strictly to the acoustic end of `tailWis` (never past `tailWis` into later words of a chunk!).
    const tailWis = lockedWordIndices.slice(0, Math.min(6, lockedWordIndices.length));
    const tailIds = tailWis.flatMap(encodeWord);
    if (!tailIds.length)
        return [...lockedWordIndices];
    const fullBaseAligned = alignWordsCtc40ms(pf, index, lockedWordIndices, f0, f1, { tokenToId: options.tokenToId });
    const tailEnd = fullBaseAligned && fullBaseAligned.length >= tailWis.length
        ? Math.min(f1, fullBaseAligned[tailWis.length - 1].end40 + 2)
        : f1;
    const baseTailAligned = alignWordsCtc40ms(pf, index, tailWis, f0, tailEnd, { tokenToId: options.tokenToId });
    const baseFirstLp = baseTailAligned?.[0]?.meanLogProb ?? -10;
    let bestK = 0;
    let bestNll = pf.nll(tailIds, f0, tailEnd);
    const prefWis = [];
    for (let k = 1; k <= maxK; k++) {
        const candWi = firstWi - k;
        if (candWi < minWi)
            break;
        const cw = index.words[candWi];
        if (!cw || cw.surah !== firstW.surah || cw.ayah !== firstW.ayah)
            break;
        const candWordIds = encodeWord(candWi);
        if (!candWordIds.length)
            break;
        prefWis.unshift(candWi);
        const candWis = [...prefWis, ...tailWis];
        const fullIds = [...prefWis.flatMap(encodeWord), ...tailIds];
        if (tailEnd - f0 < fullIds.length)
            break;
        const nll = pf.nll(fullIds, f0, tailEnd);
        const minGain = Math.max(8.0, 2.0 * candWordIds.length);
        if (nll >= bestNll - minGain)
            break;
        // Acoustic verification: every prepended prefix word must have strong acoustic evidence (meanLogProb >= -1.25,
        // duration >= 80 ms) and must NOT degrade the original first locked word's alignment quality!
        const candAligned = alignWordsCtc40ms(pf, index, candWis, f0, tailEnd, { tokenToId: options.tokenToId });
        if (!candAligned || candAligned.length !== candWis.length)
            break;
        let prefixValid = true;
        for (let pi = 0; pi < k; pi++) {
            const sp = candAligned[pi];
            if (sp.meanLogProb < -1.25 || sp.end40 - sp.start40 < 2) {
                prefixValid = false;
                break;
            }
        }
        if (!prefixValid || candAligned[k].meanLogProb < baseFirstLp - 0.35)
            break;
        bestNll = nll;
        bestK = k;
    }
    if (bestK === 0)
        return [...lockedWordIndices];
    const added = [];
    for (let k = bestK; k >= 1; k--)
        added.push(firstWi - k);
    return [...added, ...lockedWordIndices];
}
/**
 * Fill 1-word interior tracker skips (e.g., `wi -> wi+2`) ONLY when the intermediate word `wi+1`
 * improves CTC NLL by at least 3.0 nats (meaning the word WAS actually recited and merely skipped
 * by the tracker's lock cadence — never filling genuinely omitted words!).
 */
function fillSpokenGapsCtc(pf, index, wordIndices, frameFrom, frameTo, options) {
    if (wordIndices.length < 2)
        return [...wordIndices];
    const f0 = Math.max(pf.startFrame, frameFrom);
    const f1 = Math.min(pf.endFrame, frameTo);
    if (f1 <= f0)
        return [...wordIndices];
    const minGain = options.minGainNats ?? 3.0;
    const encodeWord = (wi) => {
        const w = index.words[wi];
        if (!w || w.end <= w.start)
            return [];
        const ids = [];
        for (let p = w.start; p < w.end; p++) {
            const id = options.tokenToId.get(index.phonemes[p]);
            if (id !== undefined && id > 0)
                ids.push(id);
        }
        return ids;
    };
    let cur = [...wordIndices];
    let curIds = cur.flatMap(encodeWord);
    if (f1 - f0 < curIds.length)
        return cur;
    let curNll = pf.nll(curIds, f0, f1);
    for (let i = 0; i < cur.length - 1; i++) {
        if (cur[i + 1] === cur[i] + 2) {
            const midWi = cur[i] + 1;
            const wA = index.words[cur[i]];
            const wM = index.words[midWi];
            const wB = index.words[cur[i + 1]];
            if (!wA || !wM || !wB || wM.surah !== wA.surah || wM.ayah !== wA.ayah)
                continue;
            const cand = [...cur.slice(0, i + 1), midWi, ...cur.slice(i + 1)];
            const candIds = cand.flatMap(encodeWord);
            if (f1 - f0 < candIds.length)
                continue;
            const candNll = pf.nll(candIds, f0, f1);
            if (candNll < curNll - minGain) {
                cur = cand;
                curNll = candNll;
                i++; // skip past newly inserted word
            }
        }
    }
    return cur;
}
Object.defineProperties(__e, { "alignWordsCtc40ms": { enumerable: true, configurable: true, get: () => alignWordsCtc40ms }, "buildPosteriorFrames": { enumerable: true, configurable: true, get: () => buildPosteriorFrames }, "backfillPrefixWordsCtc": { enumerable: true, configurable: true, get: () => backfillPrefixWordsCtc }, "fillSpokenGapsCtc": { enumerable: true, configurable: true, get: () => fillSpokenGapsCtc } });
return __e;
})();
// engine/pronunciation.js
const m30 = (() => {
const __e = {};


/** Classical Arabic articulation-point confusion groups (makharij). */
const MAKHARIJ_TABLE = [
    { sounds: "قك", errorClass: "consonant_qaf_kaf" },
    { sounds: "صس", errorClass: "consonant_sad_sin" },
    { sounds: "ضد", errorClass: "consonant_dad_dal" },
    { sounds: "طت", errorClass: "consonant_ta_ta" },
    { sounds: "حه", errorClass: "consonant_h_ha" },
    { sounds: "عء", errorClass: "consonant_ain_hamza" },
    { sounds: "ذزد", errorClass: "consonant_dhal_zay" },
    { sounds: "ثست", errorClass: "consonant_tha_sin" },
    { sounds: "ظذزض", errorClass: "consonant_zha_dhal" },
    { sounds: "خحغ", errorClass: "consonant_kha_ha" },
    { sounds: "شس", errorClass: "consonant_shin_sin" },
    { sounds: "aiu", errorClass: "short_vowel" },
    { sounds: "āīū", errorClass: "long_vowel" },
    { sounds: "āa", errorClass: "vowel_length" },
    { sounds: "īi", errorClass: "vowel_length" },
    { sounds: "ūu", errorClass: "vowel_length" },
];
const CONFUSION = new Map();
for (const { sounds, errorClass } of MAKHARIJ_TABLE) {
    for (const a of sounds) {
        for (const b of sounds) {
            if (a !== b && !CONFUSION.has(a + b))
                CONFUSION.set(a + b, errorClass);
        }
    }
}
const PRON_ALLOPHONE_BASE = {
    "ɫ": "ل", "ʀ": "ر", "ŋ": "ن", "ɱ": "م",
    Q: "ق", T: "ط", B: "ب", J: "ج", D: "د",
};
/** The class of hearing `heard` for `expected`; null for a pair outside the table. */
const confusionClass = (expected, heard) => {
    const direct = CONFUSION.get(expected + heard);
    if (direct)
        return direct;
    const eb = PRON_ALLOPHONE_BASE[expected] ?? expected;
    const hb = PRON_ALLOPHONE_BASE[heard] ?? heard;
    return eb === hb ? null : (CONFUSION.get(eb + hb) ?? null);
};
/** Hafs 'an 'Asim lengths, in harakat, per madd rule class; munfasil includes its permitted qasr. */
const MADD_HARAKAT = {
    1: { name: "tabii", min: 2, max: 2 },
    2: { name: "munfasil", min: 2, max: 5 },
    3: { name: "muttasil", min: 4, max: 5 },
    4: { name: "lazim", min: 6, max: 6 },
    5: { name: "aarid", min: 2, max: 6 },
    6: { name: "leen", min: 2, max: 6 },
    7: { name: "muttasil_waqf", min: 4, max: 6 },
};
Object.defineProperties(__e, { "MAKHARIJ_TABLE": { enumerable: true, configurable: true, get: () => MAKHARIJ_TABLE }, "confusionClass": { enumerable: true, configurable: true, get: () => confusionClass }, "MADD_HARAKAT": { enumerable: true, configurable: true, get: () => MADD_HARAKAT } });
return __e;
})();
// engine/index.js
const m3 = (() => {
const __e = {};
Object.defineProperties(__e, Object.getOwnPropertyDescriptors(m10));
Object.defineProperties(__e, Object.getOwnPropertyDescriptors(m12));
Object.defineProperties(__e, Object.getOwnPropertyDescriptors(m5));
Object.defineProperties(__e, Object.getOwnPropertyDescriptors(m16));
Object.defineProperties(__e, Object.getOwnPropertyDescriptors(m18));
Object.defineProperties(__e, Object.getOwnPropertyDescriptors(m15));
Object.defineProperties(__e, Object.getOwnPropertyDescriptors(m28));
Object.defineProperties(__e, Object.getOwnPropertyDescriptors(m29));
Object.defineProperties(__e, Object.getOwnPropertyDescriptors(m30));
Object.defineProperties(__e, Object.getOwnPropertyDescriptors(m20));
Object.defineProperties(__e, Object.getOwnPropertyDescriptors(m27));


Object.defineProperties(__e, { "PosteriorFrames": { enumerable: true, configurable: true, get: () => m4.PosteriorFrames }, "seamInsertionMarginal": { enumerable: true, configurable: true, get: () => m6.seamInsertionMarginal }, "PHRASE_SWITCH": { enumerable: true, configurable: true, get: () => m7.PHRASE_SWITCH }, "collapseHeld": { enumerable: true, configurable: true, get: () => m8.collapseHeld }, "lexicalWords": { enumerable: true, configurable: true, get: () => m9.lexicalWords }, "ctcNll": { enumerable: true, configurable: true, get: () => m4.ctcNll } });
return __e;
})();
// runtime/capabilities.js
const m31 = (() => {
const __e = {};


const MEMORIZATION_CLASSES = ["wrong_word", "omitted_word", "added_word", "skipped_passage"];
const ALL_CLASSES = [
    ...MEMORIZATION_CLASSES,
    "short_vowel",
    "long_vowel",
    "vowel_length",
    "consonant_h_ha",
    "consonant_ain_hamza",
    "consonant_sad_sin",
    "consonant_dad_dal",
    "consonant_ta_ta",
    "consonant_qaf_kaf",
    "consonant_dhal_zay",
    "consonant_tha_sin",
    "consonant_zha_dhal",
    "consonant_kha_ha",
    "consonant_shin_sin",
    "consonant_other",
    "missing_shadda",
    "madd_natural",
    "tafkheem",
    "ghunna",
    "qalqalah",
];
/** Every class the model's metadata doesn't list as supported is `unsupported`. */
function capabilities(supported) {
    const s = new Set(supported);
    return { supported: ALL_CLASSES.filter((c) => s.has(c)), unsupported: ALL_CLASSES.filter((c) => !s.has(c)) };
}
Object.defineProperties(__e, { "MEMORIZATION_CLASSES": { enumerable: true, configurable: true, get: () => MEMORIZATION_CLASSES }, "ALL_CLASSES": { enumerable: true, configurable: true, get: () => ALL_CLASSES }, "capabilities": { enumerable: true, configurable: true, get: () => capabilities } });
return __e;
})();
// runtime/fbank.js
const m34 = (() => {
const __e = {};


/**
 * Streaming 80-dim log-mel fbank at 16 kHz, identical to the student's training features:
 * `torchaudio.compliance.kaldi.fbank(w, num_mel_bins=80, dither=0, energy_floor=1e-10, high_freq=-400)` on float
 * samples in [-1, 1]: 25 ms povey window, 10 ms shift, snip_edges, per-frame DC removal, pre-emphasis 0.97.
 */
const SAMPLE_RATE = 16000;
const WIN = 400;
const HOP = 160;
const NFFT = 512;
const MELS = 80;
const EPS = 1.1920928955078125e-7;
const mel = (hz) => 1127 * Math.log(1 + hz / 700);
const povey = Float64Array.from({ length: WIN }, (_, i) => Math.pow(0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (WIN - 1)), 0.85));
const makeMelBank = (highFrequency) => {
    const lo = mel(20);
    const hi = mel(highFrequency);
    const step = (hi - lo) / (MELS + 1);
    return Array.from({ length: MELS }, (_, m) => {
        const [l, c, r] = [lo + m * step, lo + (m + 1) * step, lo + (m + 2) * step];
        const bins = [];
        const weights = [];
        for (let k = 0; k < NFFT / 2; k++) {
            const f = mel((k * SAMPLE_RATE) / NFFT);
            const v = Math.min((f - l) / (c - l), (r - f) / (r - c));
            if (v > 0) {
                bins.push(k);
                weights.push(v);
            }
        }
        return { start: bins[0] ?? 0, weights: Float64Array.from(weights) };
    });
};
const melBank = makeMelBank(SAMPLE_RATE / 2 - 400);
const cos = Float64Array.from({ length: NFFT / 2 }, (_, k) => Math.cos((-2 * Math.PI * k) / NFFT));
const sin = Float64Array.from({ length: NFFT / 2 }, (_, k) => Math.sin((-2 * Math.PI * k) / NFFT));
const reversed = Uint16Array.from({ length: NFFT }, (_, i) => {
    let r = 0;
    for (let b = 1, x = i; b < NFFT; b <<= 1, x >>= 1)
        r = (r << 1) | (x & 1);
    return r;
});
/**
 * In-place radix-2 FFT. Only bins 0 to NFFT / 2 - 1 are read afterwards (the mel bank's), so the last stage leaves
 * the upper half as it was. Every value read is computed exactly as the textbook loop computes it, butterfly for
 * butterfly; only the loop order (each twiddle read once a stage) and the twiddle 1 + 0i (k = 0, a plain sum and
 * difference: the same numbers, a zero's sign aside, which the power spectrum squares away) and the real input's zero
 * imaginary parts in the first two stages are cheaper. The app runs
 * this in JavaScriptCore without a JIT, where each array read and multiplication in the inner loop is paid in full.
 */
/** `im` must be all +0 on the way in (a real input). */
function fft(re, im) {
    for (let i = 0; i < NFFT; i++) {
        const j = reversed[i];
        if (i < j) {
            // Plain temporaries: a destructuring swap allocates two arrays a call in an interpreter without a JIT.
            // The imaginary parts are all +0 here: nothing to swap.
            const r = re[i];
            re[i] = re[j];
            re[j] = r;
        }
    }
    // The input is real: the imaginary parts are +0 and stay +0 through the first stage (sums and differences of +0),
    // and the second stage's odd twiddle (k = 1) multiplies a real value.
    for (let a = 0; a < NFFT; a += 2) {
        const xr = re[a + 1];
        re[a + 1] = re[a] - xr;
        re[a] += xr;
    }
    {
        const wr = cos[NFFT / 4];
        const wi = sin[NFFT / 4];
        for (let a = 0; a < NFFT; a += 4) {
            const b = a + 2;
            const xr = re[b];
            re[b] = re[a] - xr;
            re[a] += xr;
            const c = a + 1, e = a + 3;
            const yr = re[e] * wr;
            const yi = re[e] * wi;
            re[e] = re[c] - yr;
            im[e] = -yi;
            re[c] += yr;
            im[c] = yi;
        }
    }
    for (let len = 8; len < NFFT; len <<= 1) {
        const half = len >> 1;
        const stride = NFFT / len;
        for (let a = 0; a < NFFT; a += len) {
            const b = a + half;
            const xr = re[b];
            const xi = im[b];
            re[b] = re[a] - xr;
            im[b] = im[a] - xi;
            re[a] += xr;
            im[a] += xi;
        }
        for (let k = 1; k < half; k++) {
            const wr = cos[k * stride];
            const wi = sin[k * stride];
            for (let a = k; a < NFFT; a += len) {
                const b = a + half;
                const xr = re[b] * wr - im[b] * wi;
                const xi = re[b] * wi + im[b] * wr;
                re[b] = re[a] - xr;
                im[b] = im[a] - xi;
                re[a] += xr;
                im[a] += xi;
            }
        }
    }
    // The last stage (len = NFFT): one butterfly per bin, whose lower output alone is read.
    const half = NFFT >> 1;
    re[0] += re[half];
    im[0] += im[half];
    for (let a = 1; a < half; a++) {
        const b = a + half;
        const wr = cos[a];
        const wi = sin[a];
        re[a] += re[b] * wr - im[b] * wi;
        im[a] += re[b] * wi + im[b] * wr;
    }
}
class Fbank {
    bank;
    /** The bank's weights end to end, and each filter's first and last-plus-one bin: one array read a weight. */
    flat;
    constructor(options = {}) {
        this.bank = options.highFrequency === undefined ? melBank : makeMelBank(options.highFrequency);
        const starts = Int32Array.from(this.bank, (b) => b.start);
        const ends = Int32Array.from(this.bank, (b) => b.start + b.weights.length);
        const weights = new Float64Array(this.bank.reduce((n, b) => n + b.weights.length, 0));
        let at = 0;
        for (const b of this.bank) {
            weights.set(b.weights, at);
            at += b.weights.length;
        }
        this.flat = { starts, ends, weights };
    }
    pending = new Float32Array(0);
    re = new Float64Array(NFFT);
    im = new Float64Array(NFFT);
    /** Accepts 16 kHz float samples in [-1, 1]; returns every newly complete frame. */
    push(samples) {
        const buf = new Float32Array(this.pending.length + samples.length);
        buf.set(this.pending);
        buf.set(samples, this.pending.length);
        const { re, im } = this;
        const out = [];
        let off = 0;
        for (; off + WIN <= buf.length; off += HOP) {
            // Samples 0 to WIN - 1 are written below; the rest of the FFT's input is zero.
            re.fill(0, WIN);
            im.fill(0);
            let mean = 0;
            for (let i = 0; i < WIN; i++)
                mean += buf[off + i];
            mean /= WIN;
            // Each centred sample once, as the one before the next (the first is its own).
            let prev = buf[off] - mean;
            for (let i = 0; i < WIN; i++) {
                const x = buf[off + i] - mean;
                re[i] = (x - 0.97 * prev) * povey[i];
                prev = x;
            }
            fft(re, im);
            const frame = new Float32Array(MELS);
            const { starts, ends, weights } = this.flat;
            for (let m = 0, w = 0; m < MELS; m++) {
                let e = 0;
                for (let k = starts[m], end = ends[m]; k < end; k++, w++)
                    e += weights[w] * (re[k] * re[k] + im[k] * im[k]);
                frame[m] = Math.log(Math.max(e, EPS));
            }
            out.push(frame);
        }
        this.pending = buf.slice(off);
        return out;
    }
}
Object.defineProperties(__e, { "SAMPLE_RATE": { enumerable: true, configurable: true, get: () => SAMPLE_RATE }, "Fbank": { enumerable: true, configurable: true, get: () => Fbank } });
return __e;
})();
// runtime/v6-cmvn.js
const m35 = (() => {
const __e = {};


/**
 * Tilawa v6 streaming speech-only running CMVN + 2 energy channels (82-dim) for TilawaV6Verifier.
 * Provenance (`V6-009` in `.scratch/v6/provenance.md`): exact runtime match to `tools/v6_features.py`.
 *
 * - Maintains a causal 10 s (1000-frame @ 10 ms) sliding buffer of SPEECH-ONLY frames.
 * - Uses cold-start global prior (weight = 50 frames, mean = -8.0, var = 16.0) + variance floor 1e-2.
 * - Appends [log_energy_centered, delta_energy] as channels 80..81 so qalqalah bursts and
 *   tafkheem spectral tilt are never normalized away.
 */
const MEL_BINS = 80;
const VERIFIER_FEAT_DIM = 82;
const RUNNING_CMVN_WINDOW_FRAMES = 1000;
const CMVN_PRIOR_WEIGHT = 50.0;
const CMVN_VAR_FLOOR = 1e-2;
const GLOBAL_PRIOR_MEAN = -8.0;
const GLOBAL_PRIOR_VAR = 16.0;
class RunningCmvnBuffer {
    maxFrames;
    windowFrames;
    raw;
    speech;
    sumX = new Float64Array(MEL_BINS);
    sumX2 = new Float64Array(MEL_BINS);
    speechCount = 0;
    totalFrames = 0;
    // Store pre-computed normalized 82-dim frames in a ring/growable buffer for O(1) crop slicing!
    norm82;
    capacity;
    prevLogE = 0;
    constructor(options = {}) {
        this.windowFrames = options.windowFrames ?? RUNNING_CMVN_WINDOW_FRAMES;
        this.maxFrames = this.windowFrames;
        this.raw = new Float32Array(this.maxFrames * MEL_BINS);
        this.speech = new Uint8Array(this.maxFrames);
        this.capacity = options.initialCapacity ?? 4096;
        this.norm82 = new Float32Array(this.capacity * VERIFIER_FEAT_DIM);
    }
    get length() {
        return this.totalFrames;
    }
    ensureCapacity(needed) {
        if (needed <= this.capacity)
            return;
        let next = this.capacity;
        while (next < needed)
            next *= 2;
        const grown = new Float32Array(next * VERIFIER_FEAT_DIM);
        grown.set(this.norm82.subarray(0, this.totalFrames * VERIFIER_FEAT_DIM));
        this.norm82 = grown;
        this.capacity = next;
    }
    /**
     * Push one or more 10 ms 80-dim fbank frames (`fbank.length === nFrames * 80`)
     * with optional per-frame speech mask (`isSpeech[t] === 1` updates running CMVN).
     */
    push(fbank80, isSpeech) {
        const nFrames = Math.floor(fbank80.length / MEL_BINS);
        if (nFrames <= 0)
            return;
        this.ensureCapacity(this.totalFrames + nFrames);
        const priorX = CMVN_PRIOR_WEIGHT * GLOBAL_PRIOR_MEAN;
        const priorX2 = CMVN_PRIOR_WEIGHT * (GLOBAL_PRIOR_VAR + GLOBAL_PRIOR_MEAN * GLOBAL_PRIOR_MEAN);
        for (let t = 0; t < nFrames; t++) {
            const srcOff = t * MEL_BINS;
            const slot = this.totalFrames % this.maxFrames;
            // Evict frame leaving the 10 s sliding window if it was counted as speech.
            if (this.totalFrames >= this.maxFrames && this.speech[slot] === 1) {
                const oldOff = slot * MEL_BINS;
                for (let m = 0; m < MEL_BINS; m++) {
                    const v = this.raw[oldOff + m];
                    this.sumX[m] -= v;
                    this.sumX2[m] -= v * v;
                }
                this.speechCount--;
            }
            // Compute frame energy for channel 80/81 and fallback speech detection.
            let eSum = 0;
            for (let m = 0; m < MEL_BINS; m++)
                eSum += fbank80[srcOff + m];
            const frameMean = eSum / MEL_BINS;
            const spFlag = isSpeech !== undefined ? (isSpeech[t] ? 1 : 0) : (frameMean >= -13.5 ? 1 : 0);
            // Write new frame into circular window buffer.
            const dstRawOff = slot * MEL_BINS;
            for (let m = 0; m < MEL_BINS; m++) {
                const v = fbank80[srcOff + m];
                this.raw[dstRawOff + m] = v;
                if (spFlag === 1) {
                    this.sumX[m] += v;
                    this.sumX2[m] += v * v;
                }
            }
            this.speech[slot] = spFlag;
            if (spFlag === 1)
                this.speechCount++;
            // Normalize current frame using causal sliding speech-only stats + cold-start prior.
            const totN = this.speechCount + CMVN_PRIOR_WEIGHT;
            const outOff = this.totalFrames * VERIFIER_FEAT_DIM;
            for (let m = 0; m < MEL_BINS; m++) {
                const mean = (this.sumX[m] + priorX) / totN;
                const ex2 = (this.sumX2[m] + priorX2) / totN;
                const variance = Math.max(CMVN_VAR_FLOOR, ex2 - mean * mean);
                this.norm82[outOff + m] = (fbank80[srcOff + m] - mean) / Math.sqrt(variance);
            }
            const logE = (frameMean - GLOBAL_PRIOR_MEAN) * 0.25;
            const deltaE = this.totalFrames > 0 ? logE - this.prevLogE : 0;
            this.prevLogE = logE;
            this.norm82[outOff + 80] = logE;
            this.norm82[outOff + 81] = deltaE;
            this.totalFrames++;
        }
    }
    /** Slice a pre-normalized `[start10, end10)` crop with padding if shorter than `minFrames`. */
    slice(start10, end10, minFrames = 16, maxFrames = 420) {
        if (this.totalFrames === 0)
            return null;
        const s = Math.max(0, Math.min(start10, this.totalFrames - 1));
        let e = Math.max(s + 1, Math.min(end10, this.totalFrames));
        if (e - s > maxFrames)
            e = s + maxFrames;
        const rawFrames = e - s;
        const outFrames = Math.max(minFrames, rawFrames);
        const out = new Float32Array(outFrames * VERIFIER_FEAT_DIM);
        out.set(this.norm82.subarray(s * VERIFIER_FEAT_DIM, e * VERIFIER_FEAT_DIM));
        return { data: out, frames: outFrames };
    }
    /**
     * Slice `[start10, end10)` capped at `maxFrames` (default 600 = 6.0 s).
     * Whenever the raw span exceeds `trimAboveFrames` (default 350 = 3.5 s) and 20 ms VAD is supplied,
     * compresses contiguous non-speech runs (`vadRec < 0.30`) longer than `maxSilenceRun10`
     * (default 30 = 300 ms) down to `maxSilenceRun10`, keeping cross-ayah pauses inside the verifier's
     * reliable training horizon without truncating flanking speech.
     */
    sliceWithSilenceTrim(start10, end10, maskStart10, maskEnd10, vad20, total20 = 0, minFrames = 16, maxFrames = 600, maxSilenceRun10 = 30, trimAboveFrames = 350) {
        if (this.totalFrames === 0)
            return null;
        const s = Math.max(0, Math.min(start10, this.totalFrames - 1));
        const e = Math.max(s + 1, Math.min(end10, this.totalFrames));
        const rawFrames = e - s;
        if (rawFrames <= trimAboveFrames || !vad20 || total20 <= 0) {
            const exceededMaxFrames = rawFrames > maxFrames;
            const effEnd = exceededMaxFrames ? s + maxFrames : e;
            const keepFrames = effEnd - s;
            const outFrames = Math.max(minFrames, keepFrames);
            const out = new Float32Array(outFrames * VERIFIER_FEAT_DIM);
            out.set(this.norm82.subarray(s * VERIFIER_FEAT_DIM, effEnd * VERIFIER_FEAT_DIM));
            const relLo = Math.max(0, Math.min(outFrames, maskStart10 - s));
            const relHi = Math.max(relLo, Math.min(outFrames, maskEnd10 - s));
            return { data: out, frames: outFrames, rawFrames, trimmedFrames: rawFrames, relLo, relHi, exceededMaxFrames };
        }
        const kept = [];
        let silenceRun = 0;
        let relLo = -1;
        let relHi = 0;
        for (let t = s; t < e; t++) {
            const f20 = Math.min(total20 - 1, Math.max(0, Math.floor(t / 2)));
            const isSpeech = vad20[f20 * 3 + 1] >= 0.30;
            if (isSpeech) {
                silenceRun = 0;
            }
            else {
                silenceRun++;
                if (silenceRun > maxSilenceRun10)
                    continue;
            }
            const outIdx = kept.length;
            if (relLo < 0 && t >= maskStart10)
                relLo = outIdx;
            if (t < maskEnd10)
                relHi = outIdx + 1;
            kept.push(t);
        }
        const trimmedFrames = kept.length;
        const exceededMaxFrames = trimmedFrames > maxFrames;
        const keepCount = exceededMaxFrames ? maxFrames : trimmedFrames;
        const outFrames = Math.max(minFrames, keepCount);
        const out = new Float32Array(outFrames * VERIFIER_FEAT_DIM);
        for (let i = 0; i < keepCount; i++) {
            const srcOff = kept[i] * VERIFIER_FEAT_DIM;
            out.set(this.norm82.subarray(srcOff, srcOff + VERIFIER_FEAT_DIM), i * VERIFIER_FEAT_DIM);
        }
        const finalLo = relLo < 0 ? 0 : Math.min(outFrames, relLo);
        const finalHi = Math.max(finalLo, Math.min(outFrames, relHi));
        return { data: out, frames: outFrames, rawFrames, trimmedFrames, relLo: finalLo, relHi: finalHi, exceededMaxFrames };
    }
}
Object.defineProperties(__e, { "MEL_BINS": { enumerable: true, configurable: true, get: () => MEL_BINS }, "VERIFIER_FEAT_DIM": { enumerable: true, configurable: true, get: () => VERIFIER_FEAT_DIM }, "RUNNING_CMVN_WINDOW_FRAMES": { enumerable: true, configurable: true, get: () => RUNNING_CMVN_WINDOW_FRAMES }, "CMVN_PRIOR_WEIGHT": { enumerable: true, configurable: true, get: () => CMVN_PRIOR_WEIGHT }, "CMVN_VAR_FLOOR": { enumerable: true, configurable: true, get: () => CMVN_VAR_FLOOR }, "GLOBAL_PRIOR_MEAN": { enumerable: true, configurable: true, get: () => GLOBAL_PRIOR_MEAN }, "GLOBAL_PRIOR_VAR": { enumerable: true, configurable: true, get: () => GLOBAL_PRIOR_VAR }, "RunningCmvnBuffer": { enumerable: true, configurable: true, get: () => RunningCmvnBuffer } });
return __e;
})();
// runtime/v6-listener.js
const m33 = (() => {
const __e = {};

const Resampler = m1.Resampler;
const Fbank = m34.Fbank;
const SAMPLE_RATE = m34.SAMPLE_RATE;
const RunningCmvnBuffer = m35.RunningCmvnBuffer;
/**
 * Tilawa v6 Streaming Listener (`V6-005`, `V6-006`, `V6-009`).
 *
 * Streams 16 kHz audio through a `schema: 3` (`tilawa.v6.stream/1`) ONNX model
 * (`c16_l128_r0`, 4 independently designed output heads:
 * `stream_phonemes`, `vad_probs`, `prosody_holds`, `signal_quality`) and maintains a
 * synchronized `RunningCmvnBuffer` (82-dim speech-only running CMVN) for `TilawaV6Verifier`.
 */



function makeZeroTensor(shape, dtype) {
    const n = shape.reduce((a, b) => a * b, 1);
    if (dtype === "int64")
        return { type: "int64", data: new BigInt64Array(n), dims: shape };
    return { type: "float32", data: new Float32Array(n), dims: shape };
}
function createV6StreamListener(manifest, backend, options = {}) {
    const topK = options.topK ?? 5;
    const resetOnPauseMs = options.resetOnPauseMs ?? 0;
    const pauseFrames40 = resetOnPauseMs > 0 ? Math.max(4, Math.round(resetOnPauseMs / 40)) : 0;
    const blankFallbackFrames40 = resetOnPauseMs > 0 ? Math.max(16, pauseFrames40 + 6) : 0;
    const V = manifest.vocabSize;
    const win10 = manifest.inputWindow10ms;
    const stride10 = manifest.stride10ms;
    const chunk20 = manifest.chunkFrames20ms;
    const chunk40 = chunk20 >> 1;
    const idToChar = [""];
    let nsId = -1;
    for (let i = 0; i < manifest.tokens.length; i++) {
        const ch = manifest.tokens[i];
        idToChar.push(ch);
        if (ch === "§")
            nsId = i + 1;
    }
    let fbank = new Fbank();
    let resampler = null;
    let cmvn = new RunningCmvnBuffer();
    let states = [];
    let pending10 = []; // flat float32 buffer of 80-dim 10 ms fbank frames
    let pendingCount = 0;
    let frame40 = 0;
    let frame20 = 0;
    let prevTok = 0;
    let prevStart = 0;
    let prevPeak = 0;
    let consecPause40 = 0;
    let consecBlank40 = 0;
    let speechSinceReset = false;
    const initStates = () => {
        states = manifest.stateShapes.map((sh, i) => makeZeroTensor(sh, manifest.stateDtypes[i] ?? "float32"));
    };
    initStates();
    const reset = () => {
        fbank = new Fbank();
        resampler = null;
        cmvn = new RunningCmvnBuffer();
        pending10 = [];
        pendingCount = 0;
        frame40 = 0;
        frame20 = 0;
        prevTok = 0;
        prevStart = 0;
        prevPeak = 0;
        consecPause40 = 0;
        consecBlank40 = 0;
        speechSinceReset = false;
        initStates();
    };
    async function runOneChunk(window80, emit40 = chunk40) {
        const emit20 = emit40 * 2;
        const emit10 = Math.min(stride10, emit40 * 4);
        const feeds = {
            fbank: { type: "float32", data: window80, dims: [1, win10, 80] },
        };
        for (let i = 0; i < states.length; i++) {
            feeds[manifest.inputNames[i + 1]] = states[i];
        }
        const out = await backend.run(feeds);
        const streamLp = out.stream_phonemes.data;
        const vadLp = out.vad_probs.data;
        const holds = out.prosody_holds.data;
        const sigQ = out.signal_quality.data;
        // Advance cached streaming states
        for (let i = 0; i < states.length; i++) {
            states[i] = out[manifest.outputNames[i + 4]];
        }
        // Convert 20 ms VAD log-probs -> probabilities and update speech-only RunningCmvnBuffer for the committed stride!
        const vadProbs = new Float32Array(emit20 * 3);
        const speechMask10 = new Uint8Array(emit10);
        for (let t = 0; t < emit20; t++) {
            const p0 = Math.exp(vadLp[t * 3 + 0]);
            const p1 = Math.exp(vadLp[t * 3 + 1]);
            const p2 = Math.exp(vadLp[t * 3 + 2]);
            vadProbs[t * 3 + 0] = p0;
            vadProbs[t * 3 + 1] = p1;
            vadProbs[t * 3 + 2] = p2;
            const isRec = p1 >= 0.5 ? 1 : 0;
            if (t * 2 < emit10)
                speechMask10[t * 2] = isRec;
            if (t * 2 + 1 < emit10)
                speechMask10[t * 2 + 1] = isRec;
        }
        cmvn.push(window80.subarray(0, emit10 * 80), speechMask10);
        // Greedy CTC collapse + top-k posteriors on `stream_phonemes`
        const phonemes = [];
        const ids = new Uint16Array(emit40 * topK);
        const probs = new Float32Array(emit40 * topK);
        for (let t = 0; t < emit40; t++) {
            const off = t * V;
            let bestId = 0;
            let bestLp = streamLp[off];
            // Simple top-k scan (V <= 45)
            const topIds = new Int32Array(topK).fill(0);
            const topLps = new Float32Array(topK).fill(-Infinity);
            for (let v = 0; v < V; v++) {
                const lp = streamLp[off + v];
                if (lp > bestLp) {
                    bestLp = lp;
                    bestId = v;
                }
                if (lp > topLps[topK - 1]) {
                    let pos = topK - 1;
                    while (pos > 0 && lp > topLps[pos - 1]) {
                        topLps[pos] = topLps[pos - 1];
                        topIds[pos] = topIds[pos - 1];
                        pos--;
                    }
                    topLps[pos] = lp;
                    topIds[pos] = v;
                }
            }
            for (let k = 0; k < topK; k++) {
                ids[t * topK + k] = topIds[k];
                probs[t * topK + k] = Math.exp(topLps[k]);
            }
            const absF = frame40 + t;
            const prob = Math.exp(bestLp);
            // Treat non-speech sink `<ns>` (`§`) as silence so breaths/coughs never pollute the phoneme stream.
            const effId = bestId === nsId ? 0 : bestId;
            const vadRec = 0.5 * (vadProbs[t * 6 + 1] + vadProbs[t * 6 + 4]);
            if (effId === 0) {
                consecBlank40++;
                if (vadRec < 0.35)
                    consecPause40++;
                else
                    consecPause40 = 0;
            }
            else {
                consecBlank40 = 0;
                consecPause40 = 0;
                speechSinceReset = true;
            }
            if (effId !== prevTok) {
                if (prevTok !== 0) {
                    phonemes.push({ p: idToChar[prevTok], start: prevStart, end: absF - 1, conf: prevPeak });
                }
                prevTok = effId;
                prevStart = absF;
                prevPeak = prob;
            }
            else if (effId !== 0 && prob > prevPeak) {
                prevPeak = prob;
            }
        }
        // Reset Zipformer2 encoder attention caches across genuine inter-ayah pauses (>=400ms VAD silence
        // or >=640ms blank) while preserving fbank, timestamps, and RunningCmvnBuffer. Eliminates multi-ayah
        // end-of-utterance blank suppression without ever resetting mid-word or mid-madd.
        if (pauseFrames40 > 0 &&
            speechSinceReset &&
            (consecPause40 >= pauseFrames40 || consecBlank40 >= blankFallbackFrames40)) {
            initStates();
            consecPause40 = 0;
            consecBlank40 = 0;
            speechSinceReset = false;
        }
        const evidence = {
            inventory: manifest.inventory,
            frameMs: 40,
            phonemes,
            posteriors: { k: topK, startFrame: frame40, nFrames: emit40, ids: Array.from(ids), probs: Array.from(probs) },
        };
        const chunk = {
            evidence,
            vadProbs20ms: vadProbs,
            prosodyHolds20ms: Float32Array.from(holds.subarray(0, emit20 * 3)),
            signalQuality40ms: Float32Array.from(sigQ.subarray(0, emit40 * 2)),
            startFrame20ms: frame20,
            nFrames20ms: emit20,
        };
        frame40 += emit40;
        frame20 += emit20;
        return chunk;
    }
    async function drainAvailable(flushAll) {
        const out = [];
        while (pendingCount >= win10) {
            const win = Float32Array.from(pending10.slice(0, win10 * 80));
            pending10 = pending10.slice(stride10 * 80);
            pendingCount -= stride10;
            out.push(await runOneChunk(win, chunk40));
        }
        if (flushAll) {
            // Drain all remaining buffered 10ms frames in chunks of stride10 so zero tail audio is dropped
            // and total emitted duration matches the recording duration within 1 frame (40 ms).
            while (pendingCount > 0) {
                const padded = new Float32Array(win10 * 80).fill(-15.0);
                const take = Math.min(pendingCount, win10);
                padded.set(pending10.slice(0, take * 80));
                const emit40 = pendingCount >= stride10 ? chunk40 : Math.max(1, Math.round(pendingCount / 4));
                if (pendingCount > stride10) {
                    pending10 = pending10.slice(stride10 * 80);
                    pendingCount -= stride10;
                }
                else {
                    pending10 = [];
                    pendingCount = 0;
                }
                out.push(await runOneChunk(padded, emit40));
            }
            if (prevTok !== 0) {
                const last = out.at(-1);
                if (last) {
                    last.evidence.phonemes.push({ p: idToChar[prevTok], start: prevStart, end: Math.max(prevStart, frame40 - 1), conf: prevPeak });
                }
                else {
                    out.push({
                        evidence: {
                            inventory: manifest.inventory,
                            frameMs: 40,
                            phonemes: [{ p: idToChar[prevTok], start: prevStart, end: Math.max(prevStart, frame40 - 1), conf: prevPeak }],
                        },
                        vadProbs20ms: new Float32Array(0),
                        prosodyHolds20ms: new Float32Array(0),
                        signalQuality40ms: new Float32Array(0),
                        startFrame20ms: frame20,
                        nFrames20ms: 0,
                    });
                }
                prevTok = 0;
            }
        }
        return out;
    }
    return {
        manifest,
        get cmvn() {
            return cmvn;
        },
        async pushAudio(samples, sampleRate) {
            let pcm = samples;
            if (sampleRate !== SAMPLE_RATE) {
                if (!resampler || resampler.from !== sampleRate)
                    resampler = new Resampler(sampleRate, SAMPLE_RATE);
                pcm = resampler.push(samples);
            }
            const frames = fbank.push(pcm);
            for (const f of frames) {
                for (let m = 0; m < 80; m++)
                    pending10.push(f[m]);
                pendingCount++;
            }
            return drainAvailable(false);
        },
        async end() {
            if (resampler) {
                const tail = resampler.flush();
                if (tail.length) {
                    const frames = fbank.push(tail);
                    for (const f of frames) {
                        for (let m = 0; m < 80; m++)
                            pending10.push(f[m]);
                        pendingCount++;
                    }
                }
            }
            // Append 120 ms (12 fbank frames) of trailing silence at end-of-clip so delayed causal
            // CTC spikes (~80 ms latency) of the final word flush cleanly before tracker.end().
            if (pendingCount > 0 || frame40 > 0) {
                for (let t = 0; t < 12; t++) {
                    for (let m = 0; m < 80; m++)
                        pending10.push(-15.0);
                    pendingCount++;
                }
            }
            return drainAvailable(true);
        },
        reset,
    };
}
Object.defineProperties(__e, { "createV6StreamListener": { enumerable: true, configurable: true, get: () => createV6StreamListener } });
return __e;
})();
// runtime/v6-session.js
const m32 = (() => {
const __e = {};

const EVENT_SCHEMA_VERSION = m3.EVENT_SCHEMA_VERSION;
const PosteriorFrames = m3.PosteriorFrames;
const TRACKER_ACQUIRE_MS = m3.TRACKER_ACQUIRE_MS;
const alignWordsCtc40ms = m3.alignWordsCtc40ms;
const backfillPrefixWordsCtc = m3.backfillPrefixWordsCtc;
const buildPosteriorFrames = m3.buildPosteriorFrames;
const confusionClass = m3.confusionClass;
const createChecker = m3.createChecker;
const createTracker = m3.createTracker;
const defaultV6GateConfig = m3.defaultV6GateConfig;
const fillSpokenGapsCtc = m3.fillSpokenGapsCtc;
const trackerInput = m3.trackerInput;
const createV6StreamListener = m33.createV6StreamListener;
/**
 * Unified Independently Redesigned Tilawa v6 Session & Verification Engine (`V6-005`..`V6-019`).
 *
 * Single shared implementation used by:
 *   1. Real SDK `createEngine()` (`packages/sdk/src/session.ts`) when `model.v6Stream` is installed
 *   2. Real-phone dev/eval replays (`tools/v6_eval_realphone_dev.mjs`)
 *   3. Integrated lab/pronunciation/parallel harnesses (`tools/v6_eval_dev_integrated.mjs`)
 *
 * Enforces:
 *   - Exact acoustic CTC forced alignment (`alignWordsCtc40ms` + `backfillPrefixWordsCtc`)
 *   - Vetted-only memorization verification (blind rescue disabled by default)
 *   - Memorization-over-pronunciation precedence (one primary alert per word occurrence)
 *   - Context-conditioned *wasl* / *waqf* / *hamzat al-wasl* legal forms on target and flanking words
 */


const v6WordKey = (w) => `${w.surah}:${w.ayah}:${w.word}`;
function v6StreamConfToLlr(conf) {
    const p = Math.max(0.05, Math.min(0.995, Number.isFinite(conf) ? conf : 0.75));
    return 2.0 + Math.log(p / (1 - p));
}
function v6VadStats(vad20, total20, s10, e10) {
    if (total20 <= 0)
        return { rec: 0.9, nonSpeech: 0.05 };
    const s20 = Math.max(0, Math.min(total20 - 1, Math.floor(s10 / 2)));
    const e20 = Math.max(s20 + 1, Math.min(total20, Math.ceil(e10 / 2)));
    let rec = 0;
    let ns = 0;
    let n = 0;
    for (let t = s20; t < e20; t++) {
        rec += vad20[t * 3 + 1];
        ns += vad20[t * 3 + 2];
        n++;
    }
    return { rec: n ? rec / n : 0.9, nonSpeech: n ? ns / n : 0.05 };
}
function v6PauseProbAfter(vad20, total20, end10, nextStart10 = null) {
    if (nextStart10 !== null) {
        const gap10 = nextStart10 - end10;
        if (gap10 >= 30)
            return true;
        if (gap10 < 18)
            return false;
        if (total20 <= 0)
            return false;
        const s20 = Math.max(0, Math.min(total20 - 1, Math.floor(end10 / 2)));
        const e20 = Math.max(s20 + 1, Math.min(total20, Math.ceil(nextStart10 / 2)));
        let pause = 0;
        for (let t = s20; t < e20; t++)
            pause += vad20[t * 3 + 0];
        return pause / (e20 - s20) >= 0.7;
    }
    if (total20 <= 0)
        return true;
    const s20 = Math.max(0, Math.min(total20 - 1, Math.floor(end10 / 2)));
    const e20 = Math.min(total20, s20 + 16);
    if (e20 <= s20)
        return true;
    let pause = 0;
    for (let t = s20; t < e20; t++)
        pause += vad20[t * 3 + 0];
    return pause / (e20 - s20) >= 0.65;
}
function v6PhraseWindowFor(timeline, idx) {
    const cur = timeline[idx];
    const prev = idx > 0 ? timeline[idx - 1] : null;
    const next = idx + 1 < timeline.length ? timeline[idx + 1] : null;
    const usePrev = Boolean(prev && prev.wi === cur.wi - 1 && cur.start10 - prev.end10 <= 25 && cur.end10 - prev.start10 <= 380);
    const useNext = Boolean(next && next.wi === cur.wi + 1 && next.start10 - cur.end10 <= 25 && next.end10 - cur.start10 <= 380);
    const pStart = usePrev ? prev.start10 : cur.start10;
    const pEnd = useNext ? next.end10 : cur.end10;
    if (pEnd - pStart > 400) {
        if (usePrev && cur.end10 - prev.start10 <= 400) {
            return { prevWi: prev.wi, nextWi: null, phraseStart10ms: prev.start10, phraseEnd10ms: cur.end10 };
        }
        if (useNext && next.end10 - cur.start10 <= 400) {
            return { prevWi: null, nextWi: next.wi, phraseStart10ms: cur.start10, phraseEnd10ms: next.end10 };
        }
        return { prevWi: null, nextWi: null };
    }
    return {
        prevWi: usePrev ? prev.wi : null,
        nextWi: useNext ? next.wi : null,
        phraseStart10ms: usePrev || useNext ? pStart : undefined,
        phraseEnd10ms: usePrev || useNext ? pEnd : undefined,
    };
}
function extractRawV6Timeline(events, wordMap) {
    const rawTimeline = [];
    for (const ev of events) {
        if (ev.type === "position" && ev.state === "locked" && ev.expected) {
            const wi = wordMap.get(v6WordKey(ev.expected));
            if (wi === undefined)
                continue;
            const t10 = Math.round((ev.timeMs ?? 0) / 10);
            const prev = rawTimeline.at(-1);
            if (!prev || prev.wi !== wi) {
                rawTimeline.push({ wi, t10, start10: Math.max(0, t10 - 60), end10: t10 + 10, ref: ev.expected, aligned: false });
            }
            else {
                prev.t10 = Math.max(prev.t10, t10);
                prev.end10 = Math.max(prev.end10, t10 + 10);
            }
        }
    }
    return rawTimeline;
}
/** Calibrated default 10 ms shift mapping causal c16_l128_r0 40 ms CTC spikes to CMVN audio frames (-80 ms). */
const DEFAULT_V6_SHIFT_10MS = -8;
function refineV6TimelineFromPosteriorFrames(pf, rawTimeline, index, tokenToId, opts = {}) {
    if (!rawTimeline.length || !pf || pf.endFrame <= pf.startFrame)
        return [...rawTimeline];
    const minWi = opts.minWi ?? 0;
    const maxWi = opts.maxWi ?? Infinity;
    const fillGaps = Boolean(opts.fillGaps);
    const shift10ms = opts.shift10ms ?? DEFAULT_V6_SHIFT_10MS;
    const chunks = [];
    let cur = [];
    for (const node of rawTimeline) {
        const prev = cur.at(-1);
        if (prev && (node.wi < prev.wi || node.wi - prev.wi > 4 || cur.length >= 25)) {
            chunks.push(cur);
            cur = [node];
        }
        else {
            cur.push(node);
        }
    }
    if (cur.length)
        chunks.push(cur);
    const refined = [];
    for (let ci = 0; ci < chunks.length; ci++) {
        const ch = chunks[ci];
        const prevChunk = ci > 0 ? chunks[ci - 1] : null;
        const nextChunk = ci + 1 < chunks.length ? chunks[ci + 1] : null;
        const fStart = prevChunk
            ? Math.max(pf.startFrame, Math.floor((prevChunk.at(-1).t10 - 10) / 4))
            : Math.max(pf.startFrame, Math.floor((ch[0].t10 - 400) / 4));
        const fEnd = nextChunk
            ? Math.min(pf.endFrame, Math.ceil((nextChunk[0].t10 + 40) / 4))
            : pf.endFrame;
        let chWis = ci === 0
            ? backfillPrefixWordsCtc(pf, index, ch.map((x) => x.wi), fStart, fEnd, { maxBackfill: 5, minWi, tokenToId })
            : ch.map((x) => x.wi);
        if (fillGaps) {
            chWis = fillSpokenGapsCtc(pf, index, chWis, fStart, fEnd, { tokenToId });
        }
        const aligned = alignWordsCtc40ms(pf, index, chWis, fStart, fEnd, { shift10ms, tokenToId });
        if (aligned && aligned.length === chWis.length) {
            for (let i = 0; i < aligned.length; i++) {
                const wi = aligned[i].wi;
                if (wi < minWi || wi > maxWi)
                    continue;
                const wRef = index.words[wi];
                refined.push({
                    wi,
                    t10: aligned[i].end10,
                    start10: aligned[i].start10,
                    end10: aligned[i].end10,
                    ref: { surah: wRef.surah, ayah: wRef.ayah, word: wRef.word },
                    aligned: true,
                });
            }
        }
        else {
            for (const node of ch) {
                if (node.wi >= minWi && node.wi <= maxWi)
                    refined.push({ ...node, aligned: false });
            }
        }
    }
    return refined;
}
function refineV6Timeline(evidence, rawTimeline, index, tokenToId, vocabSize, opts = {}) {
    if (!rawTimeline.length || !evidence.posteriors)
        return [...rawTimeline];
    const pf = buildPosteriorFrames(evidence, vocabSize);
    return refineV6TimelineFromPosteriorFrames(pf, rawTimeline, index, tokenToId, opts);
}
function mergeV6Chunks(chunks, inventory) {
    const cells = chunks.map((c) => c.evidence);
    const rows = cells.map((c) => c.posteriors).filter((p) => Boolean(p));
    const last = rows.at(-1);
    const evidence = {
        inventory,
        frameMs: 40,
        phonemes: cells.flatMap((c) => c.phonemes),
        posteriors: last
            ? {
                k: last.k,
                startFrame: rows[0]?.startFrame ?? 0,
                nFrames: last.startFrame + last.nFrames - (rows[0]?.startFrame ?? 0),
                ids: rows.flatMap((r) => Array.from(r.ids)),
                probs: rows.flatMap((r) => Array.from(r.probs)),
            }
            : undefined,
    };
    const total20 = chunks.reduce((n, c) => n + c.nFrames20ms, 0);
    const vad20 = new Float32Array(total20 * 3);
    const holds20 = new Float32Array(total20 * 3);
    let off = 0;
    for (const c of chunks) {
        if (c.nFrames20ms > 0) {
            vad20.set(c.vadProbs20ms, off);
            holds20.set(c.prosodyHolds20ms, off);
            off += c.nFrames20ms * 3;
        }
    }
    return { evidence, vad20, holds20, total20 };
}
function buildV6WordSpanIndex(timeline) {
    const byWi = new Map();
    for (let i = 0; i < timeline.length; i++) {
        const wi = timeline[i].wi;
        const list = byWi.get(wi);
        if (list)
            list.push({ node: timeline[i], idx: i });
        else
            byWi.set(wi, [{ node: timeline[i], idx: i }]);
    }
    return byWi;
}
function nearestWordSpan(wordSpanByWi, wi, t10, maxDelta10 = Infinity) {
    const list = wordSpanByWi.get(wi);
    if (!list || !list.length)
        return undefined;
    let best;
    let bestDist = Infinity;
    for (const entry of list) {
        const mid = 0.5 * (entry.node.start10 + entry.node.end10);
        const d = Math.abs(mid - t10);
        if (d <= maxDelta10 && d < bestDist) {
            bestDist = d;
            best = entry;
        }
    }
    return best;
}
/** Resolve exact inclusive last word index `[wi..last]` from the checker's `expected` phoneme span. */
function resolveExactEndWi(index, wi, expected) {
    let last = wi;
    if (expected && expected.length > 0 && wi >= 0 && wi < index.words.length) {
        const endP = index.words[wi].start + expected.length;
        while (last + 1 < index.words.length && index.words[last].end < endP)
            last++;
    }
    return last;
}
function wordPhonemeCount(index, wi) {
    const w = index.words[wi];
    return w && w.end > w.start ? w.end - w.start : 0;
}
function totalPhonemesInRange(index, wis) {
    let n = 0;
    for (const wi of wis)
        n += wordPhonemeCount(index, wi);
    return n;
}
/** Count 10 ms speech frames (`vadRec >= 0.35`) inside `[from10, to10)`. */
function v6SpeechFrames10ms(vad20, total20, from10, to10) {
    const f0 = Math.max(0, Math.floor(from10 / 2));
    const f1 = Math.min(total20, Math.ceil(to10 / 2));
    let speech20 = 0;
    for (let f = f0; f < f1; f++) {
        if (vad20[f * 3 + 1] >= 0.35)
            speech20++;
    }
    return speech20 * 2;
}
/** Local reciter median 10 ms frames per phoneme from recent timeline nodes near `nearIdx`. */
function localFramesPerPhoneme(timeline, index, nearIdx) {
    const lo = Math.max(0, nearIdx - 12);
    const hi = Math.min(timeline.length, nearIdx + 12);
    const rates = [];
    for (let i = lo; i < hi; i++) {
        const n = timeline[i];
        const ph = wordPhonemeCount(index, n.wi);
        const dur = n.end10 - n.start10;
        if (ph >= 3 && dur > 0)
            rates.push(dur / ph);
    }
    if (rates.length < 3)
        return 8.0;
    rates.sort((a, b) => a - b);
    const med = rates[Math.floor(rates.length / 2)];
    return Math.max(4.0, Math.min(18.0, med));
}
/**
 * Unified chronological two-sided anchor finder for `omitted_word`, `skipped_passage`, and `added_word`.
 * - Missing/target range is `[first..last]` (for `added_word`, pass `first = wi, last = wi - 1`).
 * - Picks an ordered pair `(L, R)` from the timeline (`L.idx < R.idx`, `L.wi` in `[first-4..first-1]`,
 *   `R.wi` in `[last+1..last+4]`), expands flanks under 4 phonemes by one adjacent locked word when available,
 *   and refines `[...leftWis, ...rightWis]` in one shared 40 ms CTC window when `pf` is available.
 */
function findTwoSidedAnchors(timeline, index, first, last, t10, pf, tokenToId, shift10ms = DEFAULT_V6_SHIFT_10MS, maxRadius = 4, minWi = 0, maxWi = Infinity) {
    const leftLo = Math.max(minWi, first - maxRadius);
    const leftHi = first - 1;
    const rightLo = last + 1;
    const rightHi = Math.min(index.words.length - 1, maxWi, last + maxRadius);
    if (leftHi < minWi || rightLo > Math.min(index.words.length - 1, maxWi))
        return null;
    const buildRange = (lo, hi) => {
        const out = [];
        for (let k = lo; k <= hi; k++) {
            if (wordPhonemeCount(index, k) > 0)
                out.push(k);
        }
        return out;
    };
    const encodeWis = (wis) => {
        if (!tokenToId)
            return [];
        const ids = [];
        for (const wIdx of wis) {
            const w = index.words[wIdx];
            if (!w || w.end <= w.start)
                continue;
            for (let p = w.start; p < w.end; p++) {
                const id = tokenToId.get(index.phonemes[p]);
                if (id !== undefined && id > 0)
                    ids.push(id);
            }
        }
        return ids;
    };
    const leftCands = [];
    const rightCands = [];
    for (let i = 0; i < timeline.length; i++) {
        const n = timeline[i];
        if (n.wi >= leftLo && n.wi <= leftHi && n.start10 <= t10 + 200) {
            leftCands.push({ node: n, idx: i });
        }
        if (n.wi >= rightLo && n.wi <= rightHi) {
            rightCands.push({ node: n, idx: i });
        }
    }
    let bestL = null;
    let bestR = null;
    let bestScore = Infinity;
    for (const l of leftCands) {
        for (const r of rightCands) {
            if (r.idx <= l.idx)
                continue;
            if (r.node.end10 < l.node.start10)
                continue;
            if (r.node.start10 - l.node.end10 > 2500)
                continue;
            const wordGap = (leftHi - l.node.wi) + (r.node.wi - rightLo);
            const mid10 = 0.5 * (l.node.end10 + r.node.start10);
            const timeDist = Math.abs(mid10 - t10);
            // Prefer tight word anchors around the exact occurrence near `t10`.
            const score = wordGap * 400 + timeDist;
            if (score < bestScore) {
                bestScore = score;
                bestL = l;
                bestR = r;
            }
        }
    }
    // Acoustic pre-lock / post-restart left-anchor recovery: when no valid chronological `(L, R)` pair
    // exists (e.g. mistake in the first ~2 s before tracker lock, or after a restart where an older
    // copy of L sits > 25 s back), back-align and acoustically verify the immediate left flank in `pf`
    // strictly before the unexpanded inner right anchor (matching backfillPrefixWordsCtc rules).
    if ((!bestL || !bestR) && rightCands.length > 0 && pf && tokenToId) {
        let pickR = rightCands[0];
        let pickRScore = Infinity;
        for (const r of rightCands) {
            const s = (r.node.wi - rightLo) * 400 + Math.abs(r.node.start10 - t10);
            if (s < pickRScore) {
                pickRScore = s;
                pickR = r;
            }
        }
        const innerR = pickR;
        let rEntry = innerR;
        let rightWis = buildRange(rightLo, rEntry.node.wi);
        if (totalPhonemesInRange(index, rightWis) < 4 && rEntry.node.wi + 1 < index.words.length && rEntry.idx + 1 < timeline.length) {
            const next = timeline[rEntry.idx + 1];
            if (next.wi === rEntry.node.wi + 1 && next.start10 - rEntry.node.end10 <= 250) {
                rEntry = { node: next, idx: rEntry.idx + 1 };
                rightWis = buildRange(rightLo, rEntry.node.wi);
            }
        }
        const rightIds = encodeWis(rightWis);
        const refSurah = index.words[first]?.surah;
        // Always compute `prevNode` from the UNEXPANDED inner anchor so short-flank expansion never cuts out L!
        const prevNode = innerR.idx > 0 ? timeline[innerR.idx - 1] : null;
        const lower10 = prevNode ? Math.max(0, prevNode.end10 - 16) : 0;
        const searchStart10 = Math.max(lower10, innerR.node.start10 - 600);
        const f0 = Math.max(pf.startFrame, Math.floor((searchStart10 - shift10ms) / 4));
        const f1 = Math.min(pf.endFrame, Math.ceil((rEntry.node.end10 + 20 - shift10ms) / 4));
        if (rightIds.length > 0 && f1 > f0 + 4 && rEntry.node.end10 - searchStart10 <= 1500) {
            const nllRight = pf.nll(rightIds, f0, f1);
            const baseRightAligned = alignWordsCtc40ms(pf, index, rightWis, f0, f1, { tokenToId, shift10ms });
            const baseRightLp = baseRightAligned?.[0]?.meanLogProb ?? -10;
            // Candidate left flanks ending at `leftHi` (prefer 2-word flank when `leftHi` < 4 phonemes).
            let effLeftHi = leftHi;
            while (effLeftHi >= leftLo && wordPhonemeCount(index, effLeftHi) === 0)
                effLeftHi--;
            const candLeftLists = [];
            if (effLeftHi >= leftLo && index.words[effLeftHi]?.surah === refSurah) {
                if (wordPhonemeCount(index, effLeftHi) < 4 &&
                    effLeftHi - 1 >= leftLo &&
                    index.words[effLeftHi - 1]?.surah === refSurah) {
                    const two = buildRange(effLeftHi - 1, effLeftHi);
                    if (two.length >= 2)
                        candLeftLists.push(two);
                }
                candLeftLists.push([effLeftHi]);
            }
            for (const leftWis of candLeftLists) {
                const leftIds = encodeWis(leftWis);
                if (!leftIds.length || f1 - f0 < leftIds.length + rightIds.length)
                    continue;
                const nllBoth = pf.nll([...leftIds, ...rightIds], f0, f1);
                const minGain = Math.max(8.0, 2.0 * leftIds.length);
                if (!(nllBoth < nllRight - minGain))
                    continue;
                const flankWis = [...leftWis, ...rightWis];
                const aligned = alignWordsCtc40ms(pf, index, flankWis, f0, f1, { tokenToId, shift10ms });
                if (!aligned || aligned.length !== flankWis.length)
                    continue;
                let leftOk = true;
                for (let pi = 0; pi < leftWis.length; pi++) {
                    if (aligned[pi].meanLogProb < -1.25 || aligned[pi].end40 - aligned[pi].start40 < 2) {
                        leftOk = false;
                        break;
                    }
                }
                if (!leftOk)
                    continue;
                const aLeftFirst = aligned[0];
                const aLeftLast = aligned[leftWis.length - 1];
                const aRightFirst = aligned[leftWis.length];
                const aRightLast = aligned[aligned.length - 1];
                // Must not degrade the locked right flank's alignment quality and gap must stay <= 3.5 s.
                if (aRightFirst.meanLogProb < baseRightLp - 0.5)
                    continue;
                if (aLeftLast.end10 > aRightFirst.start10 + 16)
                    continue;
                if (aRightFirst.start10 - aLeftLast.end10 > 350)
                    continue;
                const phraseStart10 = aLeftFirst.start10;
                const phraseEnd10 = Math.min(rEntry.node.end10 + 20, Math.max(innerR.node.start10, aRightLast.end10));
                if (phraseEnd10 <= phraseStart10)
                    continue;
                const gapStart10 = Math.max(phraseStart10, aLeftLast.end10);
                const gapEnd10 = Math.max(gapStart10 + 4, Math.min(phraseEnd10, aRightFirst.start10));
                const lw = index.words[leftWis[0]];
                const leftNode = {
                    wi: leftWis[0],
                    t10: aLeftLast.end10,
                    start10: aLeftFirst.start10,
                    end10: aLeftLast.end10,
                    ref: { surah: lw.surah, ayah: lw.ayah, word: lw.word },
                    aligned: true,
                };
                return {
                    leftNode,
                    leftIdx: prevNode ? innerR.idx : 0,
                    rightNode: rEntry.node,
                    rightIdx: rEntry.idx,
                    leftWis,
                    rightWis,
                    phraseStart10,
                    phraseEnd10,
                    gapStart10,
                    gapEnd10,
                };
            }
        }
    }
    // Symmetric acoustic post-lock right-anchor recovery when a clip ends right after a mistake
    // before the final word emits a locked position event (or after a tracking jump).
    if ((!bestL || !bestR) && leftCands.length > 0 && pf && tokenToId) {
        let pickL = leftCands[0];
        let pickLScore = Infinity;
        for (const l of leftCands) {
            const s = (leftHi - l.node.wi) * 400 + Math.abs(l.node.end10 - t10);
            if (s < pickLScore) {
                pickLScore = s;
                pickL = l;
            }
        }
        const innerL = pickL;
        let lEntry = innerL;
        let leftWis = buildRange(lEntry.node.wi, leftHi);
        if (totalPhonemesInRange(index, leftWis) < 4 && lEntry.node.wi > 0 && lEntry.idx > 0) {
            const prev = timeline[lEntry.idx - 1];
            if (prev.wi === lEntry.node.wi - 1 && lEntry.node.start10 - prev.end10 <= 250) {
                lEntry = { node: prev, idx: lEntry.idx - 1 };
                leftWis = buildRange(lEntry.node.wi, leftHi);
            }
        }
        const leftIds = encodeWis(leftWis);
        const refSurah = index.words[last]?.surah ?? index.words[first]?.surah;
        // Always compute `nextNode` from the UNEXPANDED inner anchor so short-flank expansion never cuts out R!
        const nextNode = innerL.idx + 1 < timeline.length ? timeline[innerL.idx + 1] : null;
        const upper10 = nextNode ? nextNode.start10 + 16 : innerL.node.end10 + 600;
        const searchEnd10 = Math.min(upper10, innerL.node.end10 + 600);
        const f0 = Math.max(pf.startFrame, Math.floor((lEntry.node.start10 - 20 - shift10ms) / 4));
        const f1 = Math.min(pf.endFrame, Math.ceil((searchEnd10 - shift10ms) / 4));
        if (leftIds.length > 0 && f1 > f0 + 4 && searchEnd10 - lEntry.node.start10 <= 1500) {
            const nllLeft = pf.nll(leftIds, f0, f1);
            const baseLeftAligned = alignWordsCtc40ms(pf, index, leftWis, f0, f1, { tokenToId, shift10ms });
            const baseLeftLp = baseLeftAligned?.[leftWis.length - 1]?.meanLogProb ?? -10;
            let effRightLo = rightLo;
            while (effRightLo <= rightHi && wordPhonemeCount(index, effRightLo) === 0)
                effRightLo++;
            const candRightLists = [];
            if (effRightLo <= rightHi && index.words[effRightLo]?.surah === refSurah) {
                if (wordPhonemeCount(index, effRightLo) < 4 &&
                    effRightLo + 1 <= rightHi &&
                    index.words[effRightLo + 1]?.surah === refSurah) {
                    const two = buildRange(effRightLo, effRightLo + 1);
                    if (two.length >= 2)
                        candRightLists.push(two);
                }
                candRightLists.push([effRightLo]);
            }
            for (const rightWis of candRightLists) {
                const rightIds = encodeWis(rightWis);
                if (!rightIds.length || f1 - f0 < leftIds.length + rightIds.length)
                    continue;
                const nllBoth = pf.nll([...leftIds, ...rightIds], f0, f1);
                const minGain = Math.max(8.0, 2.0 * rightIds.length);
                if (!(nllBoth < nllLeft - minGain))
                    continue;
                const flankWis = [...leftWis, ...rightWis];
                const aligned = alignWordsCtc40ms(pf, index, flankWis, f0, f1, { tokenToId, shift10ms });
                if (!aligned || aligned.length !== flankWis.length)
                    continue;
                let rightOk = true;
                for (let pi = leftWis.length; pi < flankWis.length; pi++) {
                    if (aligned[pi].meanLogProb < -1.25 || aligned[pi].end40 - aligned[pi].start40 < 2) {
                        rightOk = false;
                        break;
                    }
                }
                if (!rightOk)
                    continue;
                const aLeftFirst = aligned[0];
                const aLeftLast = aligned[leftWis.length - 1];
                const aRightFirst = aligned[leftWis.length];
                const aRightLast = aligned[aligned.length - 1];
                if (aLeftLast.meanLogProb < baseLeftLp - 0.5)
                    continue;
                if (aLeftLast.end10 > aRightFirst.start10 + 16)
                    continue;
                if (aRightFirst.start10 - aLeftLast.end10 > 350)
                    continue;
                const phraseStart10 = Math.max(lEntry.node.start10 - 20, Math.min(innerL.node.end10, aLeftFirst.start10));
                const phraseEnd10 = aRightLast.end10;
                if (phraseEnd10 <= phraseStart10)
                    continue;
                const gapStart10 = Math.max(phraseStart10, aLeftLast.end10);
                const gapEnd10 = Math.max(gapStart10 + 4, Math.min(phraseEnd10, aRightFirst.start10));
                const rw = index.words[rightWis[0]];
                const rightNode = {
                    wi: rightWis[0],
                    t10: aRightLast.end10,
                    start10: aRightFirst.start10,
                    end10: aRightLast.end10,
                    ref: { surah: rw.surah, ayah: rw.ayah, word: rw.word },
                    aligned: true,
                };
                return {
                    leftNode: lEntry.node,
                    leftIdx: lEntry.idx,
                    rightNode,
                    rightIdx: nextNode ? innerL.idx : timeline.length,
                    leftWis,
                    rightWis,
                    phraseStart10,
                    phraseEnd10,
                    gapStart10,
                    gapEnd10,
                };
            }
        }
    }
    if (!bestL || !bestR)
        return null;
    let lEntry = bestL;
    let rEntry = bestR;
    let leftWis = buildRange(lEntry.node.wi, leftHi);
    let rightWis = buildRange(rightLo, rEntry.node.wi);
    // Expand a short (< 4 phonemes) flank by one adjacent locked word on that side when chronologically nearby.
    if (totalPhonemesInRange(index, leftWis) < 4 && lEntry.node.wi > 0 && lEntry.idx > 0) {
        const prev = timeline[lEntry.idx - 1];
        if (prev.wi === lEntry.node.wi - 1 && lEntry.node.start10 - prev.end10 <= 250) {
            lEntry = { node: prev, idx: lEntry.idx - 1 };
            leftWis = buildRange(lEntry.node.wi, leftHi);
        }
    }
    if (totalPhonemesInRange(index, rightWis) < 4 && rEntry.node.wi + 1 < index.words.length && rEntry.idx + 1 < timeline.length) {
        const next = timeline[rEntry.idx + 1];
        if (next.wi === rEntry.node.wi + 1 && next.start10 - rEntry.node.end10 <= 250) {
            rEntry = { node: next, idx: rEntry.idx + 1 };
            rightWis = buildRange(rightLo, rEntry.node.wi);
        }
    }
    if (!leftWis.length || !rightWis.length)
        return null;
    let phraseStart10 = lEntry.node.start10;
    let phraseEnd10 = rEntry.node.end10;
    let gapStart10 = Math.max(0, lEntry.node.end10);
    let gapEnd10 = Math.max(gapStart10 + 4, rEntry.node.start10);
    // Re-align `[...leftWis, ...rightWis]` in one shared 40 ms CTC window so boundaries across
    // > 4-word jumps and unlocked short function words are mutually consistent.
    if (pf && tokenToId && phraseEnd10 - phraseStart10 <= 1500) {
        const flankWis = [...leftWis, ...rightWis];
        const f0 = Math.max(pf.startFrame, Math.floor((phraseStart10 - 20 - shift10ms) / 4));
        const f1 = Math.min(pf.endFrame, Math.ceil((phraseEnd10 + 20 - shift10ms) / 4));
        const aligned = alignWordsCtc40ms(pf, index, flankWis, f0, f1, { tokenToId, shift10ms });
        if (aligned && aligned.length === flankWis.length) {
            const aLeftFirst = aligned[0];
            const aLeftLast = aligned[leftWis.length - 1];
            const aRightFirst = aligned[leftWis.length];
            const aRightLast = aligned[aligned.length - 1];
            // Clamp outer edges near the locked flanks so alignment on false skips cannot drift far outside.
            phraseStart10 = Math.max(lEntry.node.start10 - 20, Math.min(lEntry.node.end10, aLeftFirst.start10));
            phraseEnd10 = Math.min(rEntry.node.end10 + 20, Math.max(rEntry.node.start10, aRightLast.end10));
            if (phraseEnd10 <= phraseStart10) {
                phraseStart10 = lEntry.node.start10;
                phraseEnd10 = rEntry.node.end10;
            }
            else {
                gapStart10 = Math.max(phraseStart10, aLeftLast.end10);
                gapEnd10 = Math.max(gapStart10 + 4, Math.min(phraseEnd10, aRightFirst.start10));
            }
        }
    }
    return {
        leftNode: lEntry.node,
        leftIdx: lEntry.idx,
        rightNode: rEntry.node,
        rightIdx: rEntry.idx,
        leftWis,
        rightWis,
        phraseStart10,
        phraseEnd10,
        gapStart10,
        gapEnd10,
    };
}
/** Build a 40 ms streaming CTC scorer + greedy token-ID decode over `[start10, end10]` for > 4.0 s speech crops. */
function makeStreamPhraseScorer(pf, start10, end10, tokenToId, shift10ms = DEFAULT_V6_SHIFT_10MS) {
    if (!pf || pf.endFrame <= pf.startFrame)
        return {};
    const f0 = Math.max(pf.startFrame, Math.floor((start10 - shift10ms) / 4));
    const f1 = Math.min(pf.endFrame, Math.ceil((end10 - shift10ms) / 4));
    if (f1 <= f0)
        return {};
    const nsId = tokenToId?.get("§") ?? -1;
    const hyp = [];
    let prev = 0;
    for (let f = f0; f < f1; f++) {
        const row = pf.row(f);
        let bestId = 0;
        let bestLp = row[0];
        for (let v = 1; v < row.length; v++) {
            if (row[v] > bestLp) {
                bestLp = row[v];
                bestId = v;
            }
        }
        const eff = bestId === nsId ? 0 : bestId;
        if (eff !== prev) {
            if (eff > 0)
                hyp.push(eff);
            prev = eff;
        }
    }
    return {
        seqNll: (ids, repeats) => pf.nll(ids, f0, f1, repeats),
        hyp,
    };
}
async function vetSingleV6MemorizationEvent(opts) {
    const { ev, timeline, wordSpanByWi, vad20, total20, cmvn, verifier, index, wordMap, gateCfg, declaredMode, pf, tokenToId, shift10ms = DEFAULT_V6_SHIFT_10MS, minWi = 0, maxWi = Infinity, onCandidate, } = opts;
    const wi = ev.location ? wordMap.get(v6WordKey(ev.location)) : undefined;
    const t10 = Math.round((ev.timeMs ?? 0) / 10);
    if (wi !== undefined && ev.errorClass === "wrong_word") {
        const hit = nearestWordSpan(wordSpanByWi, wi, t10);
        let s10;
        let e10;
        let pw = { prevWi: null, nextWi: null };
        let leftWis;
        let rightWis;
        let pausedBefore;
        let pausedAfter;
        let prevPausedBefore;
        let nextPausedAfter;
        if (hit) {
            s10 = hit.node.start10;
            e10 = hit.node.end10;
            pw = v6PhraseWindowFor(timeline, hit.idx);
            const prevNode = hit.idx > 0 ? timeline[hit.idx - 1] : null;
            const nextNode = hit.idx + 1 < timeline.length ? timeline[hit.idx + 1] : null;
            const nextNextNode = hit.idx + 2 < timeline.length ? timeline[hit.idx + 2] : null;
            pausedBefore = !prevNode || v6PauseProbAfter(vad20, total20, prevNode.end10, hit.node.start10);
            pausedAfter = v6PauseProbAfter(vad20, total20, hit.node.end10, nextNode?.start10 ?? null);
            if (pw.prevWi != null && hit.idx > 0) {
                const prevPrev = hit.idx > 1 ? timeline[hit.idx - 2] : null;
                prevPausedBefore = !prevPrev || v6PauseProbAfter(vad20, total20, prevPrev.end10, prevNode.start10);
            }
            if (pw.nextWi != null && nextNode) {
                nextPausedAfter = v6PauseProbAfter(vad20, total20, nextNode.end10, nextNextNode?.start10 ?? null);
            }
        }
        else {
            // Word missing from aligned timeline: NEVER crop around checker confirmation time `t10`
            // (which sits several words later!). Anchor chronologically between flanking locked words,
            // and fail closed if no two-sided anchor exists.
            const anchor = findTwoSidedAnchors(timeline, index, wi, wi, t10, pf, tokenToId, shift10ms, 4, minWi, maxWi);
            if (!anchor) {
                if (onCandidate) {
                    onCandidate("wrong_word", ev.location, ev.timeMs ?? 0, {
                        verifierLlr: -60,
                        streamLlr: v6StreamConfToLlr(ev.confidence),
                        holdDurationRatio: 1,
                        holdPeakProb: 1,
                        vadRecitationProb: 0,
                        vadNonSpeechProb: 0,
                        signalQuality: 0,
                        verifierEditRatio: 0,
                        declaredMode,
                    }, { unanchored: true, reason: "wrong_word_no_anchor" });
                }
                return { keep: false, vetted: true };
            }
            s10 = anchor.gapStart10;
            e10 = anchor.gapEnd10;
            leftWis = anchor.leftWis;
            rightWis = anchor.rightWis;
            pw = {
                prevWi: anchor.leftWis[anchor.leftWis.length - 1],
                nextWi: anchor.rightWis[0],
                phraseStart10ms: anchor.phraseStart10,
                phraseEnd10ms: anchor.phraseEnd10,
            };
            const prevPrev = anchor.leftIdx > 0 ? timeline[anchor.leftIdx - 1] : null;
            const nextNext = anchor.rightIdx + 1 < timeline.length ? timeline[anchor.rightIdx + 1] : null;
            prevPausedBefore = !prevPrev || v6PauseProbAfter(vad20, total20, prevPrev.end10, anchor.leftNode.start10);
            nextPausedAfter = v6PauseProbAfter(vad20, total20, anchor.rightNode.end10, nextNext?.start10 ?? null);
        }
        const vs = v6VadStats(vad20, total20, s10, e10);
        const findings = await verifier.verifyCandidate({
            kind: "aligned_word",
            wi,
            prevWi: pw.prevWi,
            nextWi: pw.nextWi,
            leftWis,
            rightWis,
            start10ms: s10,
            end10ms: e10,
            phraseStart10ms: pw.phraseStart10ms,
            phraseEnd10ms: pw.phraseEnd10ms,
            vad20,
            total20,
            streamLlr: v6StreamConfToLlr(ev.confidence),
            vadRecitationProb: vs.rec,
            vadNonSpeechProb: vs.nonSpeech,
            declaredMode,
            pausedBefore,
            pausedAfter,
            prevPausedBefore,
            nextPausedAfter,
        }, cmvn, index, gateCfg, { includePass: true });
        const match = findings.find((f) => f.errorClass === "wrong_word");
        if (match && onCandidate) {
            onCandidate("wrong_word", ev.location, ev.timeMs ?? 0, match.features, {
                anchorLeftWis: leftWis,
                anchorRightWis: rightWis,
                cropFrames: Math.max(0, (pw.phraseEnd10ms ?? e10) - (pw.phraseStart10ms ?? s10)),
                observed: match.observedTokens,
            });
        }
        if (match) {
            // Require positive verifier support: never confirm `wrong_word` when verifier prefers the expected legal form!
            return { keep: match.gate.state === "confirmed" && match.features.verifierLlr > 0, vetted: true };
        }
        return { keep: false, vetted: true };
    }
    if (wi !== undefined && (ev.errorClass === "omitted_word" || ev.errorClass === "skipped_passage" || ev.errorClass === "added_word")) {
        const isAdded = ev.errorClass === "added_word";
        const isSkip = ev.errorClass === "skipped_passage";
        const endWi = isAdded ? wi - 1 : resolveExactEndWi(index, wi, ev.expected);
        const spanCount = isAdded ? 0 : endWi - wi + 1;
        const anchor = findTwoSidedAnchors(timeline, index, wi, endWi, t10, pf, tokenToId, shift10ms, isSkip ? 6 : 4, minWi, maxWi);
        if (!anchor) {
            // Fail closed when no chronological two-sided anchor exists!
            if (onCandidate) {
                onCandidate(ev.errorClass, ev.location, ev.timeMs ?? 0, {
                    verifierLlr: -60,
                    streamLlr: v6StreamConfToLlr(ev.confidence),
                    holdDurationRatio: 1,
                    holdPeakProb: 1,
                    vadRecitationProb: 0,
                    vadNonSpeechProb: 0,
                    signalQuality: 0,
                    verifierEditRatio: 0,
                    declaredMode,
                }, { spanCount, unanchored: true, reason: "no_two_sided_anchor" });
            }
            return { keep: false, vetted: true };
        }
        const prevPrev = anchor.leftIdx > 0 ? timeline[anchor.leftIdx - 1] : null;
        const nextNext = anchor.rightIdx + 1 < timeline.length ? timeline[anchor.rightIdx + 1] : null;
        const prevPausedBefore = !prevPrev || v6PauseProbAfter(vad20, total20, prevPrev.end10, anchor.leftNode.start10);
        const nextPausedAfter = v6PauseProbAfter(vad20, total20, anchor.rightNode.end10, nextNext?.start10 ?? null);
        const vs = v6VadStats(vad20, total20, anchor.gapStart10, anchor.gapEnd10);
        let occ;
        if (isSkip) {
            const fpp = localFramesPerPhoneme(timeline, index, anchor.leftIdx);
            const leftPh = totalPhonemesInRange(index, anchor.leftWis);
            const rightPh = totalPhonemesInRange(index, anchor.rightWis);
            const skipWis = [];
            for (let k = wi; k <= endWi; k++)
                skipWis.push(k);
            const skipPh = totalPhonemesInRange(index, skipWis);
            const denom = Math.max(8, skipPh * fpp);
            const outerSpeech10 = v6SpeechFrames10ms(vad20, total20, anchor.phraseStart10, anchor.phraseEnd10);
            const innerSpeech10 = v6SpeechFrames10ms(vad20, total20, anchor.gapStart10, anchor.gapEnd10);
            const occOuter = Math.max(0, Math.min(2, (outerSpeech10 - (leftPh + rightPh) * fpp) / denom));
            const occInner = Math.max(0, Math.min(2, innerSpeech10 / denom));
            // Use min(outer, inner) so an elongated slow flank cannot falsely inflate `occ` on a true skip!
            occ = Math.min(occOuter, occInner);
        }
        const kind = ev.errorClass === "omitted_word"
            ? "word_gap"
            : ev.errorClass === "skipped_passage"
                ? "skipped_span"
                : "unassigned_speech";
        const streamPhrase = makeStreamPhraseScorer(pf, anchor.phraseStart10, anchor.phraseEnd10, tokenToId, shift10ms);
        const findings = await verifier.verifyCandidate({
            kind,
            wi,
            endWi: isAdded ? undefined : endWi,
            prevWi: anchor.leftWis[anchor.leftWis.length - 1],
            nextWi: anchor.rightWis[0],
            leftWis: anchor.leftWis,
            rightWis: anchor.rightWis,
            observedHint: isAdded ? ev.observed : undefined,
            occupancyRatio: occ,
            vad20,
            total20,
            start10ms: anchor.gapStart10,
            end10ms: anchor.gapEnd10,
            phraseStart10ms: anchor.phraseStart10,
            phraseEnd10ms: anchor.phraseEnd10,
            streamLlr: v6StreamConfToLlr(ev.confidence),
            streamSeqNll: streamPhrase.seqNll,
            streamPhraseHyp: streamPhrase.hyp,
            vadRecitationProb: vs.rec,
            vadNonSpeechProb: vs.nonSpeech,
            declaredMode,
            prevPausedBefore,
            nextPausedAfter,
        }, cmvn, index, gateCfg, { includePass: true });
        const targetCls = ev.errorClass;
        const match = findings.find((f) => f.errorClass === targetCls);
        if (match && onCandidate) {
            onCandidate(targetCls, ev.location, ev.timeMs ?? 0, match.features, {
                anchorLeftWis: anchor.leftWis,
                anchorRightWis: anchor.rightWis,
                spanCount,
                cropFrames: Math.max(0, anchor.phraseEnd10 - anchor.phraseStart10),
                occ,
                observed: match.observedTokens,
            });
        }
        if (match) {
            // Require positive verifier support for `added_word`: never confirm when verifier prefers L+R/repeat/Basmalah!
            const verifierAgrees = !isAdded || match.features.verifierLlr > 0;
            return { keep: match.gate.state === "confirmed" && verifierAgrees, vetted: true };
        }
        // Fail closed when verifier returns no valid finding (e.g. > 6.0 s speech crop or no interior added phonemes).
        if (onCandidate) {
            onCandidate(targetCls, ev.location, ev.timeMs ?? 0, {
                verifierLlr: -60,
                streamLlr: v6StreamConfToLlr(ev.confidence),
                holdDurationRatio: occ !== undefined ? Math.max(0, Math.min(1, occ)) : 1,
                holdPeakProb: 1,
                vadRecitationProb: vs.rec,
                vadNonSpeechProb: vs.nonSpeech,
                signalQuality: 0,
                verifierEditRatio: 0,
                declaredMode,
            }, {
                anchorLeftWis: anchor.leftWis,
                anchorRightWis: anchor.rightWis,
                spanCount,
                cropFrames: Math.max(0, anchor.phraseEnd10 - anchor.phraseStart10),
                occ,
                unanchored: true,
                reason: "verifier_no_finding",
            });
        }
        return { keep: false, vetted: true };
    }
    return { keep: true, vetted: false };
}
async function vetV6MemorizationEvents(opts) {
    const { events, timeline, vad20, total20, cmvn, verifier, index, wordMap, gateCfg, declaredMode, pf, tokenToId, shift10ms = DEFAULT_V6_SHIFT_10MS, minWi = 0, maxWi = Infinity, onCandidate, } = opts;
    const wordSpanByWi = buildV6WordSpanIndex(timeline);
    const finalEvents = [];
    const noOmissionVetoEvents = [];
    const confirmedMemWords = new Set();
    let vettedKept = 0;
    let vettedRejected = 0;
    for (const ev of events) {
        if (ev.type !== "checker" || ev.state !== "confirmed") {
            finalEvents.push(ev);
            noOmissionVetoEvents.push(ev);
            continue;
        }
        const res = await vetSingleV6MemorizationEvent({
            ev,
            timeline,
            wordSpanByWi,
            vad20,
            total20,
            cmvn,
            verifier,
            index,
            wordMap,
            gateCfg,
            declaredMode,
            pf,
            tokenToId,
            shift10ms,
            minWi,
            maxWi,
            onCandidate,
        });
        if (res.keep) {
            if (res.vetted)
                vettedKept++;
            finalEvents.push(ev);
            noOmissionVetoEvents.push(ev);
            if (ev.location)
                confirmedMemWords.add(v6WordKey(ev.location));
        }
        else {
            if (res.vetted)
                vettedRejected++;
            finalEvents.push({ ...ev, state: "uncertain" });
            noOmissionVetoEvents.push(ev.errorClass === "omitted_word" ? ev : { ...ev, state: "uncertain" });
        }
    }
    return { finalEvents, noOmissionVetoEvents, vettedKept, vettedRejected, confirmedMemWords };
}
/**
 * Acoustic stream CTC log-likelihood ratio for a single aligned word `[start10, end10]`.
 * Compares the best legal reading of `wi` against the stream's own greedy decode on the same
 * 40 ms posterior window (`pf.nll(bestLegal) - pf.nll(streamHeard)`), clamped to `[0, 30]`.
 * Returns `0` whenever the stream heard any legal form of the word (or when posteriors are absent).
 */
function computeStreamWordLlr(pf, index, wi, start10, end10, tokenToId, shift10ms = DEFAULT_V6_SHIFT_10MS) {
    if (!pf || pf.endFrame <= pf.startFrame)
        return 0;
    const w = index.words[wi];
    if (!w || w.end <= w.start)
        return 0;
    const f0 = Math.max(pf.startFrame, Math.floor((start10 - shift10ms) / 4));
    const f1 = Math.min(pf.endFrame, Math.ceil((end10 - shift10ms) / 4));
    if (f1 <= f0)
        return 0;
    const nsId = tokenToId.get("§") ?? -1;
    const heardIds = [];
    let prev = 0;
    for (let f = f0; f < f1; f++) {
        const row = pf.row(f);
        let bestId = 0;
        let bestLp = row[0];
        for (let v = 1; v < row.length; v++) {
            if (row[v] > bestLp) {
                bestLp = row[v];
                bestId = v;
            }
        }
        const eff = bestId === nsId ? 0 : bestId;
        if (eff !== prev) {
            if (eff > 0)
                heardIds.push(eff);
            prev = eff;
        }
    }
    if (heardIds.length === 0)
        return 0;
    const heardNll = pf.nll(heardIds, f0, f1);
    if (!Number.isFinite(heardNll))
        return 0;
    const formSet = new Set();
    const base = index.phonemes.slice(w.start, w.end);
    if (base)
        formSet.add(base);
    for (const s of index.waqfForms?.[wi] ?? [])
        if (s)
            formSet.add(s);
    for (const s of index.waslForms?.[wi] ?? [])
        if (s)
            formSet.add(s);
    const iso = index.isolatedWordForms?.[wi];
    if (iso)
        formSet.add(iso);
    let bestExpNll = Infinity;
    for (const form of formSet) {
        const ids = [];
        for (const ch of form) {
            const id = tokenToId.get(ch);
            if (id !== undefined && id > 0 && id !== nsId)
                ids.push(id);
        }
        if (ids.length === 0)
            continue;
        const nll = pf.nll(ids, f0, f1);
        if (Number.isFinite(nll) && nll < bestExpNll)
            bestExpNll = nll;
    }
    if (!Number.isFinite(bestExpNll))
        return 0;
    return Math.max(0, Math.min(30, bestExpNll - heardNll));
}
/**
 * Site-local stream CTC NLL scorer over the aligned 40 ms frames `[f0, f1)` of a single word.
 * Passing this callback to `V6CandidateSpan.streamSeqNll` scores exact minimal-pair contrasts
 * (`NLL(expected) - NLL(swapped)`) so neighbor-word boundary spillover cancels out cleanly!
 */
function makeStreamWordSeqNll(pf, start10, end10, shift10ms = DEFAULT_V6_SHIFT_10MS) {
    if (!pf || pf.endFrame <= pf.startFrame)
        return undefined;
    const f0 = Math.max(pf.startFrame, Math.floor((start10 - shift10ms) / 4) - 1);
    const f1 = Math.min(pf.endFrame, Math.ceil((end10 - shift10ms) / 4) + 1);
    if (f1 <= f0)
        return undefined;
    return (ids) => pf.nll(ids, f0, f1);
}
async function verifyV6PronunciationNode(opts) {
    const { timeline, idx, vad20, total20, cmvn, verifier, index, gateCfg, declaredMode, confirmedMemWords, includePass, pf, tokenToId, shift10ms, nextSeq, allowedClasses } = opts;
    const sp = timeline[idx];
    const w = index.words[sp.wi];
    const wk = v6WordKey(w);
    if (confirmedMemWords?.has(wk))
        return { findings: [], events: [] };
    const prevSp = idx > 0 ? timeline[idx - 1] : null;
    const nextSp = idx + 1 < timeline.length ? timeline[idx + 1] : null;
    const nextNextSp = idx + 2 < timeline.length ? timeline[idx + 2] : null;
    const pw = v6PhraseWindowFor(timeline, idx);
    const vs = v6VadStats(vad20, total20, sp.start10, sp.end10);
    const pausedBefore = !prevSp || v6PauseProbAfter(vad20, total20, prevSp.end10, sp.start10);
    const pausedAfter = v6PauseProbAfter(vad20, total20, sp.end10, nextSp?.start10 ?? null);
    let prevPausedBefore;
    if (pw.prevWi != null && prevSp) {
        const prevPrev = idx > 1 ? timeline[idx - 2] : null;
        prevPausedBefore = !prevPrev || v6PauseProbAfter(vad20, total20, prevPrev.end10, prevSp.start10);
    }
    let nextPausedAfter;
    if (pw.nextWi != null && nextSp) {
        nextPausedAfter = v6PauseProbAfter(vad20, total20, nextSp.end10, nextNextSp?.start10 ?? null);
    }
    const streamLlr = pf && tokenToId ? computeStreamWordLlr(pf, index, sp.wi, sp.start10, sp.end10, tokenToId, shift10ms) : 0;
    const streamSeqNll = makeStreamWordSeqNll(pf, sp.start10, sp.end10, shift10ms);
    const findings = await verifier.verifyCandidate({
        kind: "aligned_word",
        wi: sp.wi,
        prevWi: pw.prevWi,
        nextWi: pw.nextWi,
        start10ms: sp.start10,
        end10ms: sp.end10,
        phraseStart10ms: pw.phraseStart10ms,
        phraseEnd10ms: pw.phraseEnd10ms,
        streamLlr,
        streamSeqNll,
        vadRecitationProb: vs.rec,
        vadNonSpeechProb: vs.nonSpeech,
        declaredMode,
        pausedBefore,
        pausedAfter,
        prevPausedBefore,
        nextPausedAfter,
    }, cmvn, index, gateCfg, { includePass: Boolean(includePass) });
    const outFindings = [];
    const outEvents = [];
    const lexicalSwap = findings.find((f) => f.errorClass === "wrong_word" && f.lexicalWordSwap && f.gate.state === "confirmed");
    if (lexicalSwap) {
        outFindings.push(lexicalSwap);
        outEvents.push({
            type: "checker",
            v: EVENT_SCHEMA_VERSION,
            id: `v6-lex-${nextSeq()}`,
            state: "confirmed",
            errorClass: "wrong_word",
            location: { surah: w.surah, ayah: w.ayah, word: w.word },
            timeMs: sp.end10 * 10,
            confidence: lexicalSwap.gate.probability,
            expected: index.phonemes.slice(w.start, w.end),
            observed: lexicalSwap.observedTokens,
        });
        return { findings: outFindings, events: outEvents };
    }
    for (const f of findings) {
        if (f.errorClass === "wrong_word")
            continue;
        outFindings.push(f);
        if (f.gate.state === "confirmed" || f.gate.state === "uncertain") {
            const errorClass = mapV6FindingToErrorClass(f);
            if (allowedClasses && !allowedClasses.has(errorClass))
                continue;
            outEvents.push({
                type: "checker",
                v: EVENT_SCHEMA_VERSION,
                id: `v6-pron-${nextSeq()}`,
                state: f.gate.state,
                errorClass,
                location: { surah: w.surah, ayah: w.ayah, word: w.word },
                timeMs: sp.end10 * 10,
                confidence: f.gate.probability,
                expected: index.phonemes.slice(w.start, w.end),
                observed: f.observedTokens,
            });
        }
    }
    return { findings: outFindings, events: outEvents };
}
async function verifyV6PronunciationTimeline(opts) {
    const { timeline, vad20, total20, cmvn, verifier, index, gateCfg, declaredMode, confirmedMemWords, includePass, evidence, tokenToId, vocabSize, shift10ms = DEFAULT_V6_SHIFT_10MS, allowedClasses = null, } = opts;
    const pf = evidence && vocabSize ? buildPosteriorFrames(evidence, vocabSize) : null;
    const allFindings = [];
    const events = [];
    let seq = 0;
    const nextSeq = () => ++seq;
    for (let idx = 0; idx < timeline.length; idx++) {
        const res = await verifyV6PronunciationNode({
            timeline,
            idx,
            vad20,
            total20,
            cmvn,
            verifier,
            index,
            gateCfg,
            declaredMode,
            confirmedMemWords,
            includePass,
            pf,
            tokenToId,
            shift10ms,
            nextSeq,
            allowedClasses,
        });
        allFindings.push(...res.findings);
        events.push(...res.events);
    }
    return { findings: allFindings, events };
}
function mapV6FindingToErrorClass(f) {
    const cls = f.errorClass;
    if (cls === "shadda")
        return "missing_shadda";
    if (cls === "madd_natural")
        return "madd_natural";
    if (cls === "makharij") {
        const mapped = f.expectedToken && f.observedToken ? confusionClass(f.expectedToken, f.observedToken) : null;
        return mapped && mapped.startsWith("consonant_") ? mapped : "consonant_other";
    }
    if (cls === "long_vowel") {
        const mapped = f.expectedToken && f.observedToken ? confusionClass(f.expectedToken, f.observedToken) : null;
        return mapped === "vowel_length" ? "vowel_length" : "long_vowel";
    }
    return cls;
}
/**
 * Full SDK `Session` implementation backed by `TilawaV6StreamListener` + `TilawaV6Verifier` + `refineV6Timeline`.
 */
function createV6Session(opts) {
    const { index, phrases, model, streamManifest, verifier, mode, passage, policy, capabilities } = opts;
    const gateCfg = opts.gate ?? defaultV6GateConfig();
    const pronAllowedClasses = policy.pronunciation && typeof policy.pronunciation === "object" && Array.isArray(policy.pronunciation.classes)
        ? new Set(policy.pronunciation.classes)
        : null;
    const pronEnabled = Boolean(policy.pronunciation) && (pronAllowedClasses === null || pronAllowedClasses.size > 0);
    // Alignment shift (default -80 ms for causal c16_l128_r0) converts 40 ms streaming CTC spikes to
    // audio-aligned 10 ms CMVN frames. Never conflate with `verifier.manifest.streamShift10ms` (0).
    const shift10ms = opts.shift10ms ?? streamManifest.shift10ms ?? DEFAULT_V6_SHIFT_10MS;
    const listener = createV6StreamListener(streamManifest, model.backend, { topK: 5 });
    const wordMap = new Map();
    for (let i = 0; i < index.words.length; i++) {
        wordMap.set(v6WordKey(index.words[i]), i);
    }
    const tokenToId = new Map();
    for (let i = 0; i < streamManifest.tokens.length; i++) {
        tokenToId.set(streamManifest.tokens[i], i + 1);
    }
    const pMinWi = passage ? (wordMap.get(v6WordKey(passage.from)) ?? 0) : 0;
    const pMaxWi = passage ? (wordMap.get(v6WordKey(passage.to)) ?? Infinity) : Infinity;
    const tracker = createTracker(index, {
        mode,
        phrases,
        acquireMs: TRACKER_ACQUIRE_MS,
        refinements: policy.refinements,
        ...(passage && { passage }),
    });
    const checker = createChecker(index, {
        phrases,
        policy: {
            countResolved: policy.countSelfCorrections ?? false,
            confirm: policy.confirm,
            confirmOmission: policy.confirmOmission,
            minConfidence: policy.minConfidence,
            refinements: policy.refinements,
        },
        ...(passage && { passage }),
    });
    const subscribers = new Set();
    // Incremental O(1)-amortized buffers (eliminates O(N^2) chunk re-merging on every pushAudio!).
    const pf = new PosteriorFrames(streamManifest.vocabSize);
    let vad20Buf = new Float32Array(3000);
    let total20 = 0;
    const rawTimeline = [];
    const recorded = [];
    const pendingVet = [];
    const latestChecker = new Map();
    const confirmedMemWords = new Set();
    const verifiedPronStartsByWi = new Map();
    const wasPronVerified = (wi, start10) => {
        const prev = verifiedPronStartsByWi.get(wi);
        return prev !== undefined && prev.some((t) => Math.abs(t - start10) <= 80);
    };
    const markPronVerified = (wi, start10) => {
        let prev = verifiedPronStartsByWi.get(wi);
        if (!prev) {
            prev = [];
            verifiedPronStartsByWi.set(wi, prev);
        }
        prev.push(start10);
    };
    let pronSeq = 0;
    const nextPronSeq = () => ++pronSeq;
    let lastPronRawLen = 0;
    let alignedPrefixFrozen = [];
    let frozenRawStart = 0;
    let usedAudio = false;
    let finalMistakes = [];
    let queue = Promise.resolve();
    // Opening-speech buffer for free mode: retains up to the first 5 s of evidence before initial
    // tracker lock so early word-2/3 mistakes made during acquisition can be recovered & acoustically vetted.
    const openingChunks = [];
    let openingReplayed = mode !== "free";
    let openingReplaySeq = 0;
    const OPENING_BUFFER_MAX_MS = 5000;
    const LIVE_VET_LOOKAHEAD_10MS = 50; // 500 ms lookahead for flanking word onset + ±160 ms verifier context
    const LIVE_PRON_PAD_10MS = 30; // 300 ms trailing audio after next word before live pronunciation check
    const appendChunkBuffers = (ch) => {
        if (ch.evidence.posteriors)
            pf.append(ch.evidence.posteriors);
        if (ch.nFrames20ms > 0) {
            const need = (total20 + ch.nFrames20ms) * 3;
            if (need > vad20Buf.length) {
                let cap = vad20Buf.length;
                while (cap < need)
                    cap *= 2;
                const next = new Float32Array(cap);
                next.set(vad20Buf.subarray(0, total20 * 3));
                vad20Buf = next;
            }
            vad20Buf.set(ch.vadProbs20ms, total20 * 3);
            total20 += ch.nFrames20ms;
        }
    };
    const emit = (events) => {
        for (const e of events) {
            if (e.type === "checker")
                latestChecker.set(e.id, e);
            for (const s of subscribers)
                s(e);
        }
        if (events.some((e) => e.type === "checker")) {
            finalMistakes = [...latestChecker.values()].filter((e) => e.state === "confirmed" || (policy.countSelfCorrections && e.state === "resolved"));
        }
        return events;
    };
    const stepEvidence = (ev) => {
        if (opts.recordEvidence)
            recorded.push(ev);
        if (!openingReplayed) {
            const endMs = (ev.posteriors ? ev.posteriors.startFrame + ev.posteriors.nFrames : (ev.phonemes.at(-1)?.end ?? 0)) * ev.frameMs;
            if (endMs <= OPENING_BUFFER_MAX_MS) {
                openingChunks.push(ev);
            }
            else {
                openingReplayed = true;
                openingChunks.length = 0;
            }
        }
        const te = tracker.push(trackerInput(ev));
        const ce = checker.push(ev, te);
        const out = [...te, ...ce];
        const wasEmpty = rawTimeline.length === 0;
        for (const e of te) {
            if (e.type === "position" && e.state === "locked" && e.expected) {
                const wi = wordMap.get(v6WordKey(e.expected));
                if (wi !== undefined) {
                    const t10 = Math.round((e.timeMs ?? 0) / 10);
                    const prev = rawTimeline.at(-1);
                    if (!prev || prev.wi !== wi) {
                        rawTimeline.push({ wi, t10, start10: Math.max(0, t10 - 60), end10: t10 + 10, ref: e.expected, aligned: false });
                    }
                    else {
                        prev.t10 = Math.max(prev.t10, t10);
                        prev.end10 = Math.max(prev.end10, t10 + 10);
                    }
                }
            }
        }
        // One-shot opening replay in free mode: when the tracker first locks mid-ayah (word 2..6),
        // replay the buffered opening audio declared from word 1 of that ayah to recover early mistakes
        // on words 2..(firstLock-1), then send every candidate through the exact same acoustic verifier!
        if (!openingReplayed && wasEmpty && rawTimeline.length > 0 && verifier && usedAudio) {
            openingReplayed = true;
            const firstNode = rawTimeline[0];
            const replayBuf = openingChunks.splice(0);
            if (firstNode.ref.word >= 2 && firstNode.ref.word <= 6 && replayBuf.length >= 2) {
                const startWi = firstNode.wi - (firstNode.ref.word - 1);
                const startWord = index.words[startWi];
                if (startWord && startWord.surah === firstNode.ref.surah && startWord.ayah === firstNode.ref.ayah && startWord.word === 1) {
                    const endWi = Math.min(index.words.length - 1, firstNode.wi + 2);
                    const openingPassage = { from: startWord, to: index.words[endWi] };
                    const rTracker = createTracker(index, {
                        mode: "memorization",
                        phrases,
                        acquireMs: TRACKER_ACQUIRE_MS,
                        refinements: policy.refinements,
                        passage: openingPassage,
                    });
                    const rChecker = createChecker(index, {
                        phrases,
                        policy: {
                            countResolved: policy.countSelfCorrections ?? false,
                            confirm: policy.confirm,
                            confirmOmission: policy.confirmOmission,
                            minConfidence: policy.minConfidence,
                            refinements: policy.refinements,
                        },
                        passage: openingPassage,
                    });
                    const prefixNodes = [];
                    const replayChecks = [];
                    for (const chunk of replayBuf) {
                        const rte = rTracker.push(trackerInput(chunk));
                        const rce = rChecker.push(chunk, rte);
                        for (const re of rte) {
                            if (re.type === "position" && re.state === "locked" && re.expected) {
                                const rwi = wordMap.get(v6WordKey(re.expected));
                                if (rwi !== undefined && rwi >= startWi && rwi < firstNode.wi) {
                                    const rt10 = Math.round((re.timeMs ?? 0) / 10);
                                    const rprev = prefixNodes.at(-1);
                                    if (!rprev || rprev.wi !== rwi) {
                                        prefixNodes.push({ wi: rwi, t10: rt10, start10: Math.max(0, rt10 - 60), end10: rt10 + 10, ref: re.expected, aligned: false });
                                    }
                                    else {
                                        rprev.t10 = Math.max(rprev.t10, rt10);
                                        rprev.end10 = Math.max(rprev.end10, rt10 + 10);
                                    }
                                }
                            }
                        }
                        replayChecks.push(...rce);
                    }
                    const rteEnd = rTracker.end();
                    replayChecks.push(...rChecker.end(rteEnd));
                    // Only keep prefix/candidates if word 1 itself was actually heard (prevents false alarms when
                    // a user intentionally starts mid-ayah at word 3 or 4!).
                    const heardWord1 = prefixNodes.some((n) => n.wi === startWi);
                    if (heardWord1) {
                        rawTimeline.unshift(...prefixNodes);
                        const seenLoc = new Set();
                        for (const rce of replayChecks) {
                            if (rce.state === "confirmed" &&
                                (rce.errorClass === "wrong_word" || rce.errorClass === "omitted_word" || rce.errorClass === "added_word") &&
                                rce.location.surah === firstNode.ref.surah &&
                                rce.location.ayah === firstNode.ref.ayah &&
                                rce.location.word >= 2 &&
                                rce.location.word < firstNode.ref.word) {
                                const lk = `${rce.errorClass}@${v6WordKey(rce.location)}`;
                                if (seenLoc.has(lk))
                                    continue;
                                seenLoc.add(lk);
                                pendingVet.push({ ...rce, id: `v6-open-${++openingReplaySeq}` });
                            }
                        }
                    }
                }
            }
        }
        if (verifier && usedAudio) {
            // Stream position events AND suspected/resolved checker updates live immediately!
            // Queue `confirmed` checker alerts for low-latency (~500 ms) live mid-session verifier vetting.
            const live = [];
            for (const e of out) {
                if (e.type === "checker" && e.state === "confirmed") {
                    pendingVet.push(e);
                }
                else {
                    if (e.type === "checker" && e.state === "resolved" && pendingVet.length) {
                        for (let i = pendingVet.length - 1; i >= 0; i--) {
                            if (pendingVet[i].id === e.id)
                                pendingVet.splice(i, 1);
                        }
                    }
                    live.push(e);
                }
            }
            return emit(live);
        }
        return emit(out);
    };
    // Effective upper word bound: honour declared passage, while expanding if the tracker follows past `toAyah`.
    const effectiveMaxWi = () => {
        if (!Number.isFinite(pMaxWi))
            return pMaxWi;
        let hi = pMaxWi;
        for (let i = rawTimeline.length - 1; i >= 0 && i >= rawTimeline.length - 12; i--) {
            if (rawTimeline[i].wi > hi)
                hi = rawTimeline[i].wi;
        }
        return hi;
    };
    // Aligns only the active tail of rawTimeline (keeping finalized earlier 25-word chunks frozen so
    // incremental pushAudio alignment stays O(1) even on 30-minute continuous recitations!).
    const getAlignedTimeline = (fillGaps) => {
        if (!rawTimeline.length)
            return [];
        const curMaxWi = effectiveMaxWi();
        if (fillGaps) {
            // Split rawTimeline into the same deterministic chunks as refineV6TimelineFromPosteriorFrames
            // and freeze completed prefix chunks once >2 chunks exist.
            const tailRaw = rawTimeline.slice(frozenRawStart);
            const tailAligned = refineV6TimelineFromPosteriorFrames(pf, tailRaw, index, tokenToId, {
                minWi: pMinWi,
                maxWi: curMaxWi,
                fillGaps: true,
                shift10ms,
            });
            return alignedPrefixFrozen.length ? [...alignedPrefixFrozen, ...tailAligned] : tailAligned;
        }
        // For memorization vetting, align the recent 80-word tail so delayed skip confirmations keep their left anchor.
        const tailStart = Math.max(0, rawTimeline.length - 80);
        return refineV6TimelineFromPosteriorFrames(pf, rawTimeline.slice(tailStart), index, tokenToId, {
            minWi: pMinWi,
            maxWi: curMaxWi,
            fillGaps: false,
            shift10ms,
        });
    };
    const flushPendingVet = async (forceAll) => {
        if (!verifier || !pendingVet.length)
            return [];
        const audioEnd10 = total20 * 2;
        const ready = [];
        const keepPending = [];
        for (const ev of pendingVet) {
            const t10 = Math.round((ev.timeMs ?? 0) / 10);
            if (forceAll || audioEnd10 >= t10 + LIVE_VET_LOOKAHEAD_10MS) {
                ready.push(ev);
            }
            else {
                keepPending.push(ev);
            }
        }
        if (!ready.length)
            return [];
        pendingVet.length = 0;
        pendingVet.push(...keepPending);
        const alignedTimeline = getAlignedTimeline(false);
        const wordSpanByWi = buildV6WordSpanIndex(alignedTimeline);
        const vettedOut = [];
        for (const ev of ready) {
            const res = await vetSingleV6MemorizationEvent({
                ev,
                timeline: alignedTimeline,
                wordSpanByWi,
                vad20: vad20Buf,
                total20,
                cmvn: listener.cmvn,
                verifier,
                index,
                wordMap,
                gateCfg,
                declaredMode: mode === "memorization",
                pf,
                tokenToId,
                shift10ms,
                minWi: pMinWi,
                maxWi: effectiveMaxWi(),
                onCandidate: opts.onCandidate,
            });
            if (res.keep) {
                vettedOut.push(ev);
                if (ev.location)
                    confirmedMemWords.add(v6WordKey(ev.location));
            }
            else {
                vettedOut.push({ ...ev, state: "uncertain" });
            }
        }
        return emit(vettedOut);
    };
    const flushIncrementalPronunciation = async (forceAll) => {
        if (!verifier || !pronEnabled || !rawTimeline.length)
            return [];
        if (!forceAll && rawTimeline.length === lastPronRawLen) {
            return [];
        }
        lastPronRawLen = rawTimeline.length;
        const audioEnd10 = total20 * 2;
        // Freeze any completed 25-word prefix chunk directly from the current tail alignment once
        // >= 30 tail words exist so long sessions stay O(1) per word without re-emitting earlier words.
        if (!forceAll && rawTimeline.length - frozenRawStart >= 30) {
            const cutRawIdx = frozenRawStart + 25;
            const cutNode = rawTimeline[cutRawIdx - 1];
            const tailRaw = rawTimeline.slice(frozenRawStart);
            const tailAligned = refineV6TimelineFromPosteriorFrames(pf, tailRaw, index, tokenToId, {
                minWi: pMinWi,
                maxWi: effectiveMaxWi(),
                fillGaps: true,
                shift10ms,
            });
            let splitIdx = -1;
            for (let i = tailAligned.length - 1; i >= 0; i--) {
                if (tailAligned[i].wi === cutNode.wi && tailAligned[i].start10 <= cutNode.end10 + 40) {
                    splitIdx = i;
                    break;
                }
            }
            if (splitIdx >= 0) {
                alignedPrefixFrozen = [...alignedPrefixFrozen, ...tailAligned.slice(0, splitIdx + 1)];
                frozenRawStart = cutRawIdx;
            }
        }
        const aligned = getAlignedTimeline(true);
        const pendingMemWis = new Set();
        for (const ev of pendingVet) {
            if (ev.location) {
                const w = wordMap.get(v6WordKey(ev.location));
                if (w !== undefined)
                    pendingMemWis.add(w);
            }
        }
        // Verify word `idx` only once `idx + 1` is complete and `idx + 2` has locked (so `nextWi` and
        // `nextPausedAfter` are settled, matching batch!), unless `forceAll` at session end.
        const maxIdx = forceAll ? aligned.length : Math.max(0, aligned.length - 2);
        const pronEvents = [];
        for (let idx = 0; idx < maxIdx; idx++) {
            const sp = aligned[idx];
            if (wasPronVerified(sp.wi, sp.start10))
                continue;
            if (!forceAll) {
                const nextSp = aligned[idx + 1];
                if (!nextSp || audioEnd10 < nextSp.end10 + LIVE_PRON_PAD_10MS)
                    break;
                if (pendingMemWis.has(sp.wi))
                    continue;
            }
            markPronVerified(sp.wi, sp.start10);
            const res = await verifyV6PronunciationNode({
                timeline: aligned,
                idx,
                vad20: vad20Buf,
                total20,
                cmvn: listener.cmvn,
                verifier,
                index,
                gateCfg,
                declaredMode: mode === "memorization",
                confirmedMemWords,
                pf,
                tokenToId,
                shift10ms,
                nextSeq: nextPronSeq,
                allowedClasses: pronAllowedClasses,
            });
            if (res.events.length) {
                for (const ev of res.events) {
                    if (ev.errorClass === "wrong_word" && ev.location)
                        confirmedMemWords.add(v6WordKey(ev.location));
                }
                pronEvents.push(...res.events);
            }
        }
        return pronEvents.length ? emit(pronEvents) : [];
    };
    const serial = (f) => {
        const run = queue.then(f);
        queue = run.then(() => undefined, () => undefined);
        return run;
    };
    return {
        mode,
        passage,
        capabilities,
        subscribe(fn) {
            subscribers.add(fn);
            fn(capabilities);
            return () => subscribers.delete(fn);
        },
        pushAudio: (samples, sampleRate) => serial(async () => {
            usedAudio = true;
            const outChunks = await listener.pushAudio(samples, sampleRate);
            const emitted = [];
            for (const ch of outChunks) {
                appendChunkBuffers(ch);
                emitted.push(...stepEvidence(ch.evidence));
            }
            if (verifier && pendingVet.length) {
                emitted.push(...(await flushPendingVet(false)));
            }
            if (verifier && pronEnabled) {
                emitted.push(...(await flushIncrementalPronunciation(false)));
            }
            return emitted;
        }),
        end: () => serial(async () => {
            const tailChunks = await listener.end();
            const emitted = [];
            for (const ch of tailChunks) {
                appendChunkBuffers(ch);
                emitted.push(...stepEvidence(ch.evidence));
            }
            const teEnd = tracker.end();
            const ceEnd = checker.end(teEnd);
            for (const e of teEnd) {
                if (e.type === "position" && e.state === "locked" && e.expected) {
                    const wi = wordMap.get(v6WordKey(e.expected));
                    if (wi !== undefined) {
                        const t10 = Math.round((e.timeMs ?? 0) / 10);
                        const prev = rawTimeline.at(-1);
                        if (!prev || prev.wi !== wi) {
                            rawTimeline.push({ wi, t10, start10: Math.max(0, t10 - 60), end10: t10 + 10, ref: e.expected, aligned: false });
                        }
                        else {
                            prev.t10 = Math.max(prev.t10, t10);
                            prev.end10 = Math.max(prev.end10, t10 + 10);
                        }
                    }
                }
            }
            emitted.push(...emit(teEnd));
            if (!verifier) {
                emitted.push(...emit(ceEnd));
                finalMistakes = checker.mistakes();
                return emitted;
            }
            const nonConfirmedEnd = [];
            for (const e of ceEnd) {
                if (e.state === "confirmed")
                    pendingVet.push(e);
                else
                    nonConfirmedEnd.push(e);
            }
            if (nonConfirmedEnd.length)
                emitted.push(...emit(nonConfirmedEnd));
            emitted.push(...(await flushPendingVet(true)));
            if (pronEnabled) {
                emitted.push(...(await flushIncrementalPronunciation(true)));
            }
            return emitted;
        }),
        pushEvidence: (e) => {
            if (usedAudio)
                throw new Error("Cannot mix pushEvidence() with pushAudio() in the same session");
            return stepEvidence(e);
        },
        endEvidence: () => {
            if (usedAudio)
                throw new Error("Cannot call endEvidence() after pushAudio(); use await session.end() for acoustic verification");
            const te = tracker.end();
            const ce = checker.end(te);
            finalMistakes = checker.mistakes();
            return emit([...te, ...ce]);
        },
        mistakes: () => finalMistakes,
        evidence: () => (opts.recordEvidence ? recorded : []),
    };
}
Object.defineProperties(__e, { "v6WordKey": { enumerable: true, configurable: true, get: () => v6WordKey }, "v6StreamConfToLlr": { enumerable: true, configurable: true, get: () => v6StreamConfToLlr }, "v6VadStats": { enumerable: true, configurable: true, get: () => v6VadStats }, "v6PauseProbAfter": { enumerable: true, configurable: true, get: () => v6PauseProbAfter }, "v6PhraseWindowFor": { enumerable: true, configurable: true, get: () => v6PhraseWindowFor }, "extractRawV6Timeline": { enumerable: true, configurable: true, get: () => extractRawV6Timeline }, "DEFAULT_V6_SHIFT_10MS": { enumerable: true, configurable: true, get: () => DEFAULT_V6_SHIFT_10MS }, "refineV6TimelineFromPosteriorFrames": { enumerable: true, configurable: true, get: () => refineV6TimelineFromPosteriorFrames }, "refineV6Timeline": { enumerable: true, configurable: true, get: () => refineV6Timeline }, "mergeV6Chunks": { enumerable: true, configurable: true, get: () => mergeV6Chunks }, "resolveExactEndWi": { enumerable: true, configurable: true, get: () => resolveExactEndWi }, "vetSingleV6MemorizationEvent": { enumerable: true, configurable: true, get: () => vetSingleV6MemorizationEvent }, "vetV6MemorizationEvents": { enumerable: true, configurable: true, get: () => vetV6MemorizationEvents }, "computeStreamWordLlr": { enumerable: true, configurable: true, get: () => computeStreamWordLlr }, "makeStreamWordSeqNll": { enumerable: true, configurable: true, get: () => makeStreamWordSeqNll }, "verifyV6PronunciationTimeline": { enumerable: true, configurable: true, get: () => verifyV6PronunciationTimeline }, "mapV6FindingToErrorClass": { enumerable: true, configurable: true, get: () => mapV6FindingToErrorClass }, "createV6Session": { enumerable: true, configurable: true, get: () => createV6Session } });
return __e;
})();
// runtime/session.js
const m2 = (() => {
const __e = {};

const EVENT_SCHEMA_VERSION = m3.EVENT_SCHEMA_VERSION;
const capabilities = m31.capabilities;
const createV6Session = m32.createV6Session;
function createEngine(options) {
    const { reference: index, phrases, model } = options;
    const streamManifest = model.v6Stream?.manifest ?? model.manifest;
    const verifier = model.verifier ?? model.v6Stream?.verifier;
    const gate = model.gate ?? model.v6Stream?.gate;
    const shift10ms = model.shift10ms ?? model.v6Stream?.shift10ms;
    if (streamManifest.schema !== 3) {
        throw new Error(`Unsupported model manifest schema ${String(streamManifest.schema)}: Tilawa v6 requires schema 3`);
    }
    if (streamManifest.inventory !== index.inventoryId) {
        throw new Error(`Model inventory ${streamManifest.inventory} does not match reference ${index.inventoryId}`);
    }
    if (streamManifest.tokens.length !== streamManifest.vocabSize - 1) {
        throw new Error(`Model token length ${streamManifest.tokens.length} does not match vocabSize - 1 (${streamManifest.vocabSize - 1})`);
    }
    const expectedTokens = [...index.tokens].join("");
    if (streamManifest.tokens !== expectedTokens) {
        throw new Error(`Model token ordering does not match reference ${index.inventoryId}`);
    }
    if (verifier) {
        if (verifier.manifest.inventory !== index.inventoryId || verifier.manifest.vocabSize !== streamManifest.vocabSize) {
            throw new Error(`Verifier inventory ${verifier.manifest.inventory}/${verifier.manifest.vocabSize} does not match stream ${streamManifest.inventory}/${streamManifest.vocabSize}`);
        }
        if (verifier.manifest.tokens !== expectedTokens) {
            throw new Error(`Verifier token ordering does not match reference ${index.inventoryId}`);
        }
    }
    if (options.requireVerifier) {
        if (!verifier)
            throw new Error("Tilawa v6 requires a loaded acoustic verifier");
        if (!gate)
            throw new Error("Tilawa v6 requires a calibrated confirmation gate");
    }
    const caps = {
        type: "capabilities",
        v: EVENT_SCHEMA_VERSION,
        modelVersion: streamManifest.id,
        referenceVersion: index.version,
        ...capabilities(model.supported),
    };
    function declare(p) {
        const legacy = "surah" in p;
        const { from, to } = legacy ? {
            from: { surah: p.surah, ayah: p.fromAyah },
            to: { surah: p.surah, ayah: p.toAyah },
        } : p;
        if (!from || !to)
            throw new RangeError("A memorization range needs both ayah endpoints");
        const words = (ayah) => index.words.filter((w) => w.surah === ayah.surah && w.ayah === ayah.ayah && w.end > w.start);
        const first = words(from)[0];
        const last = words(to).at(-1);
        if (!first || !last || to.surah < from.surah || (to.surah === from.surah && to.ayah < from.ayah)) {
            const label = legacy ? `${p.surah}:${p.fromAyah}-${p.toAyah}` : `${from.surah}:${from.ayah}-${to.surah}:${to.ayah}`;
            throw new RangeError(`No passage ${label}`);
        }
        const ref = (w) => ({ surah: w.surah, ayah: w.ayah, word: w.word });
        return { from: ref(first), to: ref(last) };
    }
    function start(mode, passage, policy = {}) {
        return createV6Session({
            index,
            phrases,
            model,
            streamManifest,
            verifier,
            gate,
            shift10ms,
            mode,
            passage,
            policy,
            capabilities: caps,
            recordEvidence: options.recordEvidence,
        });
    }
    return {
        startMemorization(passage, policy) {
            return start("memorization", declare(passage), policy);
        },
        startFreeRecitation(policy) {
            return start("free", null, policy);
        },
    };
}
Object.defineProperties(__e, { "createEngine": { enumerable: true, configurable: true, get: () => createEngine } });
return __e;
})();
// defaults.js
const m36 = (() => {
const __e = {};


/** The reference each v6 model inventory is built against. */
const REFERENCES = Object.freeze({
    "tilawa-hafs-v6-45": Object.freeze({
        version: "ref-v6-45",
        path: "reference/ref-v6-45.json",
        bytes: 2_274_422,
        sha256: "09d628ac59dde4dd5f2c6cb159a3019f1ac95761c012d2eea347991aadc8ee08",
    }),
});
/** The default v6 reference (`ref-v6-45`). */
const REFERENCE = REFERENCES["tilawa-hafs-v6-45"];
/** What `createTilawa` and sessions use when an option is left out. */
const DEFAULTS = Object.freeze({
    /** Models at `models/<id>/<version>/...`, reference at `reference/ref-v6-45.json`, ORT wasm at `runtime/ort/<ortVersion>/`. */
    assetBase: "https://tilawa.dev/v6/",
    tier: "lite",
    /** Cache API cache (web) holding model, verifier and reference bytes. */
    cacheName: "tilawa-models-v6",
    /** `listen()` gates audio with the VAD only when asked. */
    vad: false,
    policy: Object.freeze({
        countSelfCorrections: false,
        confirm: Object.freeze({ after: "delay", ms: 2500 }),
        minConfidence: 0.6,
    }),
});
Object.defineProperties(__e, { "REFERENCES": { enumerable: true, configurable: true, get: () => REFERENCES }, "REFERENCE": { enumerable: true, configurable: true, get: () => REFERENCE }, "DEFAULTS": { enumerable: true, configurable: true, get: () => DEFAULTS } });
return __e;
})();
// runtime/models.js
const m38 = (() => {
const __e = {};


/** Device storage budget for cached Tilawa model files (200 MB). */
const MODEL_BUDGET_BYTES = 200 * 1024 * 1024;
class ModelBudgetError extends Error {
}
class ModelIntegrityError extends Error {
}
const modelKey = (t) => `${t.id}@${t.version}/${t.manifest.file}`;
const verifierKey = (v) => `${v.id}@${v.version}/${v.file}`;
async function fetchModel(o) {
    const tier = o.registry.tiers.find((t) => t.tier === o.tier);
    if (!tier)
        throw new Error(`No ${o.tier} tier in the model registry`);
    const key = modelKey(tier);
    const budget = o.budgetBytes ?? MODEL_BUDGET_BYTES;
    const others = o.registry.tiers.filter((t) => t.tier !== o.tier);
    const held = (await o.storage.keys()).filter((k) => k !== key);
    const heldOther = others.filter((t) => held.includes(modelKey(t))).reduce((n, t) => n + t.bytes, 0);
    if (!o.allowOverBudget && tier.bytes + heldOther > budget)
        throw new ModelBudgetError(`${tier.id}@${tier.version} (${mb(tier.bytes)}) plus cached tiers (${mb(heldOther)}) exceeds the ${mb(budget)} model budget`);
    const cached = await o.storage.get(key);
    if (cached && cached.length === tier.bytes) {
        const cachedDigest = await sha256(cached);
        if (cachedDigest === null || cachedDigest === tier.sha256)
            return { tier, bytes: cached, fromCache: true };
    }
    if (cached)
        await o.storage.delete(key);
    const fetchFn = o.fetch ?? ((u) => fetch(u));
    const res = await fetchFn(tier.base + tier.manifest.file);
    if (!res.ok)
        throw new Error(`${res.status} fetching ${tier.base + tier.manifest.file}`);
    const bytes = await readAll(res, tier.bytes, o.onProgress);
    if (bytes.length !== tier.bytes)
        throw new ModelIntegrityError(`Truncated ${key}: ${bytes.length} of ${tier.bytes} bytes`);
    const digest = await sha256(bytes);
    if (digest !== null && digest !== tier.sha256)
        throw new ModelIntegrityError(`Checksum mismatch for ${key}`);
    for (const k of held)
        if (k.startsWith(`${tier.id}@`))
            await o.storage.delete(k);
    await o.storage.put(key, bytes);
    return { tier, bytes, fromCache: false };
}
/** Fetches and SHA-256-verifies the Tilawa v6 local acoustic verifier ONNX into `storage`. */
async function fetchV6Verifier(o) {
    const v = o.verifier;
    const key = verifierKey(v);
    const cached = await o.storage.get(key);
    if (cached && cached.length === v.bytes) {
        const cachedDigest = await sha256(cached);
        if (cachedDigest === null || cachedDigest === v.sha256)
            return { verifier: v, bytes: cached, fromCache: true };
    }
    if (cached)
        await o.storage.delete(key);
    const fetchFn = o.fetch ?? ((u) => fetch(u));
    const res = await fetchFn(v.base + v.file);
    if (!res.ok)
        throw new Error(`${res.status} fetching ${v.base + v.file}`);
    const bytes = await readAll(res, v.bytes, o.onProgress);
    if (bytes.length !== v.bytes)
        throw new ModelIntegrityError(`Truncated ${key}: ${bytes.length} of ${v.bytes} bytes`);
    const digest = await sha256(bytes);
    if (digest !== null && digest !== v.sha256)
        throw new ModelIntegrityError(`Checksum mismatch for ${key}`);
    const held = (await o.storage.keys()).filter((k) => k !== key && k.startsWith(`${v.id}@`));
    for (const k of held)
        await o.storage.delete(k);
    await o.storage.put(key, bytes);
    return { verifier: v, bytes, fromCache: false };
}
const mb = (n) => `${(n / 1024 / 1024).toFixed(1)} MB`;
async function readAll(res, total, onProgress) {
    if (!res.body || !onProgress)
        return new Uint8Array(await res.arrayBuffer());
    const out = new Uint8Array(total);
    let n = 0;
    const reader = res.body.getReader();
    for (;;) {
        const { done, value } = await reader.read();
        if (done)
            break;
        if (n + value.length > total)
            throw new ModelIntegrityError(`Download larger than the expected ${total} bytes`);
        out.set(value, n);
        n += value.length;
        onProgress(n, total);
    }
    return out.subarray(0, n);
}
/** Null where WebCrypto is missing (plain-http LAN pages, React Native); the length check still applies. */
async function sha256(bytes) {
    const subtle = globalThis.crypto?.subtle;
    if (!subtle)
        return null;
    const d = new Uint8Array(await subtle.digest("SHA-256", bytes));
    return Array.from(d, (b) => b.toString(16).padStart(2, "0")).join("");
}
function memoryStorage() {
    const m = new Map();
    return {
        get: async (k) => m.get(k) ?? null,
        put: async (k, b) => void m.set(k, b),
        delete: async (k) => void m.delete(k),
        keys: async () => [...m.keys()],
    };
}
Object.defineProperties(__e, { "MODEL_BUDGET_BYTES": { enumerable: true, configurable: true, get: () => MODEL_BUDGET_BYTES }, "ModelBudgetError": { enumerable: true, configurable: true, get: () => ModelBudgetError }, "ModelIntegrityError": { enumerable: true, configurable: true, get: () => ModelIntegrityError }, "modelKey": { enumerable: true, configurable: true, get: () => modelKey }, "verifierKey": { enumerable: true, configurable: true, get: () => verifierKey }, "fetchModel": { enumerable: true, configurable: true, get: () => fetchModel }, "fetchV6Verifier": { enumerable: true, configurable: true, get: () => fetchV6Verifier }, "memoryStorage": { enumerable: true, configurable: true, get: () => memoryStorage } });
return __e;
})();
// errors.js
const m37 = (() => {
const __e = {};


/** `pushAudio`, `pushEvidence` or `end` on a session that has ended or been disposed. */
class SessionEndedError extends Error {
    name = "SessionEndedError";
    constructor(message = "The session has ended") {
        super(message);
    }
}
/** `createTilawa` could not load its model or reference. `cause` is the underlying error. */
class TilawaLoadError extends Error {
    stage;
    cause;
    name = "TilawaLoadError";
    constructor(stage, cause) {
        super(`Could not load the ${stage}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
        this.stage = stage;
        this.cause = cause;
    }
}
/** `listen()` could not open the microphone. */
class MicrophoneError extends Error {
    reason;
    name = "MicrophoneError";
    constructor(reason, message, options) {
        super(message, options);
        this.reason = reason;
    }
}
function abortError(signal) {
    if (signal?.reason instanceof Error)
        return signal.reason;
    if (typeof DOMException === "function")
        return new DOMException("The operation was aborted", "AbortError");
    return Object.assign(new Error("The operation was aborted"), { name: "AbortError" });
}
const isAbortError = (e) => e instanceof Error && e.name === "AbortError";
Object.defineProperties(__e, { "ModelBudgetError": { enumerable: true, configurable: true, get: () => m38.ModelBudgetError }, "ModelIntegrityError": { enumerable: true, configurable: true, get: () => m38.ModelIntegrityError }, "SessionEndedError": { enumerable: true, configurable: true, get: () => SessionEndedError }, "TilawaLoadError": { enumerable: true, configurable: true, get: () => TilawaLoadError }, "MicrophoneError": { enumerable: true, configurable: true, get: () => MicrophoneError }, "abortError": { enumerable: true, configurable: true, get: () => abortError }, "isAbortError": { enumerable: true, configurable: true, get: () => isAbortError } });
return __e;
})();
// util.js
const m39 = (() => {
const __e = {};


/** RFC 4122 v4. `crypto.randomUUID` is missing in insecure browser contexts and some React Native runtimes. */
function uuid() {
    const c = globalThis.crypto;
    if (typeof c?.randomUUID === "function") {
        try {
            return c.randomUUID();
        }
        catch {
            // Insecure context: fall through.
        }
    }
    const b = new Uint8Array(16);
    if (typeof c?.getRandomValues === "function")
        c.getRandomValues(b);
    else
        for (let i = 0; i < 16; i++)
            b[i] = Math.floor(Math.random() * 256);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    const h = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
/** Hex sha256, or null where WebCrypto is unavailable (plain-http pages, React Native). */
async function sha256Hex(bytes) {
    const subtle = globalThis.crypto?.subtle;
    if (!subtle)
        return null;
    const d = new Uint8Array(await subtle.digest("SHA-256", bytes));
    return Array.from(d, (x) => x.toString(16).padStart(2, "0")).join("");
}
Object.defineProperties(__e, { "uuid": { enumerable: true, configurable: true, get: () => uuid }, "sha256Hex": { enumerable: true, configurable: true, get: () => sha256Hex } });
return __e;
})();
// version.js
const m40 = (() => {
const __e = {};


/** Package version; kept in sync with package.json (checked by tests). */
const SDK_VERSION = "3.0.0";
Object.defineProperties(__e, { "SDK_VERSION": { enumerable: true, configurable: true, get: () => SDK_VERSION } });
return __e;
})();
// session.js
const m0 = (() => {
const __e = {};

const Resampler = m1.Resampler;
const createResearchEngine = m2.createEngine;
const DEFAULTS = m36.DEFAULTS;
const SessionEndedError = m37.SessionEndedError;
const uuid = m39.uuid;
const SDK_VERSION = m40.SDK_VERSION;
/** Internal: the hooks `listen()` and the Tilawa instance use. */
const internals = new WeakMap();
function resolvePolicy(p = {}, frameMs) {
    return {
        countSelfCorrections: p.countSelfCorrections ?? DEFAULTS.policy.countSelfCorrections,
        confirm: p.confirm ? { ...p.confirm } : { ...DEFAULTS.policy.confirm },
        minConfidence: p.minConfidence ?? DEFAULTS.policy.minConfidence,
        evidenceMs: p.evidenceMs ?? frameMs,
    };
}
function createEngine(options) {
    const inner = createResearchEngine(options);
    const { model } = options;
    const info = options.info ?? {};
    const backend = info.backend ?? model.backend.name;
    const modelSha256 = info.modelSha256 ?? model.manifest.sha256;
    let caps = null;
    const capsOf = (s) => (caps ??= {
        ...s.capabilities,
        sdkVersion: SDK_VERSION,
        ...(info.modelRelease && { modelRelease: info.modelRelease }),
        ...(modelSha256 && { modelSha256 }),
        ...(info.tier && { tier: info.tier }),
        ...(backend && { backend }),
    });
    const frameMs = model.manifest.frameMs;
    const rate = model.manifest.sampleRate;
    const engine = {
        get capabilities() {
            return caps ?? capsOf(inner.startFreeRecitation());
        },
        startMemorization(passage, policy) {
            const s = inner.startMemorization(passage, policy);
            const p = s.passage;
            const declared = {
                surah: p.from.surah,
                fromAyah: p.from.ayah,
                ...(p.to.surah !== p.from.surah ? { toSurah: p.to.surah } : {}),
                toAyah: p.to.ayah,
                from: p.from,
                to: p.to,
            };
            return wrap(s, declared, resolvePolicy(policy, frameMs), capsOf(s), rate);
        },
        startFreeRecitation(policy) {
            const s = inner.startFreeRecitation(policy);
            return wrap(s, null, resolvePolicy(policy, frameMs), capsOf(s), rate);
        },
    };
    return engine;
}
/** Rethrown outside the engine loop, so one failing subscriber can't stop the others or the session. */
const raise = (e) => queueMicrotask(() => {
    throw e;
});
function wrap(research, passage, policy, capabilities, rate) {
    let inner = research;
    let state = "active";
    let failed = false;
    let vad = false;
    let startedAt = null;
    /** Samples at `rate` delivered to the listener. */
    let delivered = 0;
    const subscribers = new Set();
    const taps = new Set();
    const closers = [];
    const jobs = [];
    let running = false;
    const idlers = [];
    let ending = null;
    let onFail = () => { };
    // The research session calls a new subscriber with its capabilities at once; ours get the V1 ones instead.
    let attached = false;
    research.subscribe((e) => {
        if (!attached)
            return;
        for (const s of [...subscribers]) {
            try {
                s(e);
            }
            catch (err) {
                raise(err);
            }
        }
    });
    attached = true;
    // The listener resamples anything not at the model rate with its own Resampler; the tap mirrors it exactly
    // (same class, same input, the same swap on a rate change, the same flush at end) on a second instance.
    let resampler = null;
    const tapIn = (samples, sampleRate) => {
        let pcm = samples;
        if (sampleRate !== rate) {
            if (!resampler || resampler.from !== sampleRate)
                resampler = new Resampler(sampleRate, rate);
            pcm = resampler.push(samples);
        }
        deliver(pcm);
    };
    const deliver = (pcm) => {
        const startMs = (delivered * 1000) / rate;
        delivered += pcm.length;
        if (!taps.size || !pcm.length)
            return;
        const copy = Float32Array.from(pcm);
        for (const t of [...taps]) {
            try {
                t(copy, startMs);
            }
            catch (err) {
                raise(err);
            }
        }
    };
    const close = () => {
        for (const f of closers.splice(0))
            f();
    };
    const pump = async () => {
        if (running)
            return;
        running = true;
        while (jobs.length) {
            const job = jobs.shift();
            try {
                job.resolve(await job.run());
            }
            catch (e) {
                job.reject(e);
            }
        }
        running = false;
        for (const f of idlers.splice(0))
            f();
    };
    const enqueue = (run) => new Promise((resolve, reject) => {
        jobs.push({ run, resolve, reject });
        void pump();
    });
    const ended = (why) => new SessionEndedError(why);
    const session = {
        id: uuid(),
        mode: research.mode,
        passage,
        policy: Object.freeze(policy),
        capabilities,
        get state() {
            return state;
        },
        get startedAt() {
            return startedAt;
        },
        get vad() {
            return vad;
        },
        now: () => (delivered * 1000) / rate,
        subscribe(fn) {
            if (state === "disposed")
                return () => { };
            subscribers.add(fn);
            fn(capabilities);
            return () => void subscribers.delete(fn);
        },
        onAudio(fn) {
            if (state === "disposed")
                return () => { };
            taps.add(fn);
            return () => void taps.delete(fn);
        },
        pushAudio(samples, sampleRate) {
            if (state !== "active")
                return Promise.reject(ended(`pushAudio after the session ${state === "disposed" ? "was disposed" : "ended"}`));
            if (startedAt === null && samples.length)
                startedAt = new Date().toISOString();
            return enqueue(async () => {
                if (failed || !inner)
                    throw ended("The session ended after an earlier inference failure");
                tapIn(samples, sampleRate);
                try {
                    return await inner.pushAudio(samples, sampleRate);
                }
                catch (e) {
                    failed = true;
                    if (state !== "disposed")
                        state = "ended";
                    onFail(e);
                    close();
                    throw e;
                }
            });
        },
        end() {
            if (ending)
                return ending;
            if (state === "disposed")
                return Promise.reject(ended("end() after the session was disposed"));
            if (state === "ended")
                return (ending = Promise.resolve([]));
            state = "ending";
            ending = enqueue(async () => {
                if (failed || !inner)
                    return [];
                // The listener flushes its resampler's tail into the model at end; so does the tap.
                if (resampler)
                    deliver(resampler.flush());
                try {
                    return await inner.end();
                }
                catch (e) {
                    onFail(e);
                    throw e;
                }
            });
            ending.then(() => {
                if (state !== "disposed")
                    state = "ended";
                close();
            }, () => {
                if (state !== "disposed")
                    state = "ended";
                close();
            });
            return ending;
        },
        dispose() {
            if (state === "disposed")
                return;
            state = "disposed";
            subscribers.clear();
            taps.clear();
            for (const job of jobs.splice(0))
                job.reject(ended("The session was disposed"));
            if (!running)
                for (const f of idlers.splice(0))
                    f();
            inner = null;
            close();
        },
        pushEvidence(e) {
            if (state !== "active" || !inner)
                throw ended("pushEvidence after the session ended");
            return inner.pushEvidence(e);
        },
        endEvidence() {
            if (state !== "active" || !inner)
                throw ended("endEvidence after the session ended");
            const events = inner.endEvidence();
            state = "ended";
            ending = Promise.resolve(events);
            close();
            return events;
        },
        idle: () => (running || jobs.length ? new Promise((r) => void idlers.push(r)) : Promise.resolve()),
        onEnded(fn) {
            if (state === "ended" || state === "disposed") {
                fn();
                return () => { };
            }
            let on = true;
            closers.push(() => on && fn());
            return () => void (on = false);
        },
        mistakes: () => inner?.mistakes() ?? [],
        evidence: () => inner?.evidence() ?? [],
    };
    internals.set(session, {
        setVad: (on) => void (vad = on),
        onClose: (fn) => (state === "ended" || state === "disposed" ? fn() : void closers.push(fn)),
        onFail: (fn) => void (onFail = fn),
    });
    return session;
}
Object.defineProperties(__e, { "internals": { enumerable: true, configurable: true, get: () => internals }, "resolvePolicy": { enumerable: true, configurable: true, get: () => resolvePolicy }, "createEngine": { enumerable: true, configurable: true, get: () => createEngine } });
return __e;
})();
const m42 = { default: {"schema":2,"tiers":[{"tier":"lite","id":"tilawa-v6-lite-int8","version":"2","base":"models/tilawa-v6-lite-int8/2/","bytes":25730001,"sha256":"fa3afec750979740f4477cee9837f9fbe07290eea239e11743baddb06f19d8a0","supported":["wrong_word","omitted_word","added_word","skipped_passage","short_vowel","long_vowel","vowel_length","consonant_h_ha","consonant_ain_hamza","consonant_sad_sin","consonant_dad_dal","consonant_ta_ta","consonant_qaf_kaf","consonant_dhal_zay","consonant_tha_sin","consonant_zha_dhal","consonant_kha_ha","consonant_shin_sin","consonant_other","missing_shadda","madd_natural","tafkheem","ghunna","qalqalah"],"manifest":{"schema":3,"id":"tilawa-v6-lite-int8","file":"model.onnx","sha256":"fa3afec750979740f4477cee9837f9fbe07290eea239e11743baddb06f19d8a0","bytes":25730001,"checkpointFile":"latest.pt","checkpointSha256":"54e0ebf87fda55a7ffc25f100046706beebf7aae1ef9b214e5a5ec1be1280edc","inventory":"tilawa-hafs-v6-45","vocabSize":45,"tokens":"ءهعحغخقكجشيضلɫرʀنمتدطسزصثذظفبوŋɱaiuāīū§QTBJD","sampleRate":16000,"frameMs":40,"auxFrameMs":20,"chunkFrames20ms":16,"leftContextFrames20ms":128,"rightContextFrames20ms":0,"inputWindow10ms":45,"stride10ms":32,"shift10ms":-8,"inputNames":["fbank","state_in_0","state_in_1","state_in_2","state_in_3","state_in_4","state_in_5","state_in_6","state_in_7","state_in_8","state_in_9","state_in_10","state_in_11","state_in_12","state_in_13","state_in_14","state_in_15","state_in_16","state_in_17","state_in_18","state_in_19","state_in_20","state_in_21","state_in_22","state_in_23","state_in_24","state_in_25","state_in_26","state_in_27","state_in_28","state_in_29","state_in_30","state_in_31","state_in_32","state_in_33","state_in_34","state_in_35","state_in_36","state_in_37","state_in_38","state_in_39","state_in_40","state_in_41","state_in_42","state_in_43","state_in_44","state_in_45","state_in_46","state_in_47","state_in_48","state_in_49","state_in_50","state_in_51","state_in_52","state_in_53","state_in_54","state_in_55","state_in_56","state_in_57","state_in_58","state_in_59","state_in_60","state_in_61","state_in_62","state_in_63","state_in_64","state_in_65","state_in_66","state_in_67","state_in_68","state_in_69","state_in_70","state_in_71","state_in_72","state_in_73","state_in_74","state_in_75","state_in_76","state_in_77","state_in_78","state_in_79"],"outputNames":["stream_phonemes","vad_probs","prosody_holds","signal_quality","state_out_0","state_out_1","state_out_2","state_out_3","state_out_4","state_out_5","state_out_6","state_out_7","state_out_8","state_out_9","state_out_10","state_out_11","state_out_12","state_out_13","state_out_14","state_out_15","state_out_16","state_out_17","state_out_18","state_out_19","state_out_20","state_out_21","state_out_22","state_out_23","state_out_24","state_out_25","state_out_26","state_out_27","state_out_28","state_out_29","state_out_30","state_out_31","state_out_32","state_out_33","state_out_34","state_out_35","state_out_36","state_out_37","state_out_38","state_out_39","state_out_40","state_out_41","state_out_42","state_out_43","state_out_44","state_out_45","state_out_46","state_out_47","state_out_48","state_out_49","state_out_50","state_out_51","state_out_52","state_out_53","state_out_54","state_out_55","state_out_56","state_out_57","state_out_58","state_out_59","state_out_60","state_out_61","state_out_62","state_out_63","state_out_64","state_out_65","state_out_66","state_out_67","state_out_68","state_out_69","state_out_70","state_out_71","state_out_72","state_out_73","state_out_74","state_out_75","state_out_76","state_out_77","state_out_78","state_out_79"],"stateShapes":[[128,1,96],[1,1,128,120],[128,1,48],[128,1,48],[1,160,15],[1,160,15],[128,1,96],[1,1,128,120],[128,1,48],[128,1,48],[1,160,15],[1,160,15],[64,1,96],[1,1,64,144],[64,1,48],[64,1,48],[1,192,15],[1,192,15],[64,1,96],[1,1,64,144],[64,1,48],[64,1,48],[1,192,15],[1,192,15],[32,1,96],[1,1,32,192],[32,1,48],[32,1,48],[1,256,7],[1,256,7],[32,1,96],[1,1,32,192],[32,1,48],[32,1,48],[1,256,7],[1,256,7],[16,1,192],[1,1,16,240],[16,1,96],[16,1,96],[1,320,7],[1,320,7],[16,1,192],[1,1,16,240],[16,1,96],[16,1,96],[1,320,7],[1,320,7],[16,1,192],[1,1,16,240],[16,1,96],[16,1,96],[1,320,7],[1,320,7],[32,1,96],[1,1,32,192],[32,1,48],[32,1,48],[1,256,7],[1,256,7],[32,1,96],[1,1,32,192],[32,1,48],[32,1,48],[1,256,7],[1,256,7],[64,1,96],[1,1,64,144],[64,1,48],[64,1,48],[1,192,15],[1,192,15],[64,1,96],[1,1,64,144],[64,1,48],[64,1,48],[1,192,15],[1,192,15],[1,128,3,19],[1]],"stateDtypes":["float32","float32","float32","float32","float32","float32","float32","float32","float32","float32","float32","float32","float32","float32","float32","float32","float32","float32","float32","float32","float32","float32","float32","float32","float32","float32","float32","float32","float32","float32","float32","float32","float32","float32","float32","float32","float32","float32","float32","float32","float32","float32","float32","float32","float32","float32","float32","float32","float32","float32","float32","float32","float32","float32","float32","float32","float32","float32","float32","float32","float32","float32","float32","float32","float32","float32","float32","float32","float32","float32","float32","float32","float32","float32","float32","float32","float32","float32","float32","int64"],"heads":{"stream_phonemes":["B",8,45],"vad_probs":["B",16,3],"prosody_holds":["B",16,3],"signal_quality":["B",8,2]},"trainingManifestSha256":"a592cf0af403ca8d4e6fe3ba2c8a30cc9fe1e69cedd63e931f7850f5a039bb01","augNoiseSha256":"edf6f6f1e9a81df08d854f3a41dbfb38885ccc7ed868eb3dc5acc8534fcb02f9","augRirSha256":"5d935410f0bfe95ff782ebbf6ed2e506b35a0cd8450b22bb166098610344a2b7","trainingSources":[{"id":"MBZUAI/ArVoice","license":"cc-by-4.0","manifestSha256":"98ade23b24851329f0a528dac4edc0f453f71121"},{"id":"Salama1429/tarteel-ai-everyayah-Quran","license":"cc-by-4.0","manifestSha256":"f52cc1f0daadb3b69ac1aea519717f4a449b13cd"},{"id":"fawazahmed0/quran-audio","license":"cc0-1.0","manifestSha256":"9d5921942a8358b46ebfe7a32f95522fa96b50c1"},{"id":"obadx/muaalem-annotated-v3","license":"mit","manifestSha256":"8e3fe50ec5efcc4beab054acdbd0178bc690c246"},{"id":"rabah2026/Quran-Ayah-Corpus","license":"apache-2.0","manifestSha256":"80cad1ab411c2e54ba3411553c8bb7fab5f47042"},{"id":"tarteel-ai/tlog","license":"cc-by-4.0","manifestSha256":"9fe4f7e6d1b372c2c11157d6d2f0f91ca344eb51"},{"id":"zaibihassan/Quranic-Recitation-Data","license":"apache-2.0","manifestSha256":"38cd909ac076"},{"id":"field-dev-v2","license":"consented","manifestSha256":"field-dev-v2-2026-11-24"},{"id":"help/v1","license":"consented","manifestSha256":"help-v1-2026-09-30"}]}}],"verifier":{"id":"tilawa-v6-verifier-int8","version":"2","base":"models/tilawa-v6-verifier-int8/2/","file":"verifier.onnx","bytes":13692713,"sha256":"292b3eb01361e3d6c43b4ab07f68770026708e74abd0f9b0a91fc95057299a2a","manifest":{"schema":"tilawa.v6.verifier/1","id":"tilawa-v6-verifier-int8","inventory":"tilawa-hafs-v6-45","vocabSize":45,"tokens":"ءهعحغخقكجشيضلɫرʀنمتدطسزصثذظفبوŋɱaiuāīū§QTBJD","frameMs":20,"inDim":83,"streamShift10ms":0}},"gate":{"schema":"tilawa.v6.gate/1","calibrationSplit":"practice_dual_domain_channel_invariant_5fold_cv_1703.5min","classes":{"skipped_passage":{"bias":-9.92574,"wVerifierLlr":0.04371,"wStreamLlr":0.6,"wHoldDurationDeficit":2.57153,"wHoldAbsence":0,"wVadRecitation":0,"wVadNonSpeech":0,"wSignalQuality":0,"wVerifierEditRatio":3.19684,"wDeclaredBonus":0,"wErrorHypEditRatio":0,"wFlankFitRatio":0,"wLlrPerPhoneme":0.50217,"confirmThreshold":0.2324,"uncertainThreshold":0.12782,"minSignalQuality":0.25,"maxVerifierLlr":60},"wrong_word":{"bias":-6.49171,"wVerifierLlr":0.03404,"wStreamLlr":0.77275,"wHoldDurationDeficit":0,"wHoldAbsence":0,"wVadRecitation":0,"wVadNonSpeech":0,"wSignalQuality":0,"wVerifierEditRatio":0,"wDeclaredBonus":0,"wErrorHypEditRatio":-0.86905,"wFlankFitRatio":0.55161,"wLlrPerPhoneme":0.16317,"confirmThreshold":0.51833,"uncertainThreshold":0.28508,"minSignalQuality":0.25,"maxVerifierLlr":60},"omitted_word":{"bias":-7.04964,"wVerifierLlr":0.01143,"wStreamLlr":0.67683,"wHoldDurationDeficit":0,"wHoldAbsence":0,"wVadRecitation":0,"wVadNonSpeech":0,"wSignalQuality":0,"wVerifierEditRatio":3.58618,"wDeclaredBonus":0,"wErrorHypEditRatio":-3.40884,"wFlankFitRatio":0.00003,"wLlrPerPhoneme":0.39032,"confirmThreshold":0.2112,"uncertainThreshold":0.11616,"minSignalQuality":0.25,"maxVerifierLlr":60},"added_word":{"bias":-2.96169,"wVerifierLlr":0.08632,"wStreamLlr":0.30602,"wHoldDurationDeficit":0,"wHoldAbsence":0,"wVadRecitation":0,"wVadNonSpeech":0,"wSignalQuality":0,"wVerifierEditRatio":0.00023,"wDeclaredBonus":0,"confirmThreshold":0.39412,"uncertainThreshold":0.25,"minSignalQuality":0.25},"short_vowel":{"bias":-1.64498,"wVerifierLlr":0.02384,"wStreamLlr":0.13311,"wHoldDurationDeficit":0,"wHoldAbsence":0,"wVadRecitation":0.05865,"wVadNonSpeech":-0.00044,"wSignalQuality":0,"wVerifierEditRatio":0,"wDeclaredBonus":0.00005,"confirmThreshold":0.32835,"uncertainThreshold":0.25,"minSignalQuality":0.3},"makharij":{"bias":-4.5,"wVerifierLlr":0.55,"wStreamLlr":0.08,"wHoldDurationDeficit":0,"wHoldAbsence":0,"wVadRecitation":0.4,"wVadNonSpeech":-2.5,"wSignalQuality":1.5,"wVerifierEditRatio":1.2,"wDeclaredBonus":0.25,"confirmThreshold":0.98411,"uncertainThreshold":0.54126,"minSignalQuality":0.3},"madd_natural":{"bias":-2.50182,"wVerifierLlr":0.42891,"wStreamLlr":0.04468,"wHoldDurationDeficit":1.31879,"wHoldAbsence":1.66513,"wVadRecitation":0.16895,"wVadNonSpeech":-0.00064,"wSignalQuality":0.00572,"wVerifierEditRatio":1.25663,"wDeclaredBonus":0.10148,"confirmThreshold":0.76733,"uncertainThreshold":0.42203,"minSignalQuality":0.3},"long_vowel":{"bias":-0.90227,"wVerifierLlr":0.05765,"wStreamLlr":0.26213,"wHoldDurationDeficit":0,"wHoldAbsence":0,"wVadRecitation":0,"wVadNonSpeech":-0.00003,"wSignalQuality":0.13764,"wVerifierEditRatio":-0.1436,"wDeclaredBonus":0,"confirmThreshold":0.84604,"uncertainThreshold":0.46532,"minSignalQuality":0.3},"shadda":{"bias":-3.8,"wVerifierLlr":0.15,"wStreamLlr":0.05,"wHoldDurationDeficit":2.6,"wHoldAbsence":3.2,"wVadRecitation":0.3,"wVadNonSpeech":-2.5,"wSignalQuality":1.4,"wVerifierEditRatio":0,"wDeclaredBonus":0.2,"confirmThreshold":0.86606,"uncertainThreshold":0.47633,"minSignalQuality":0.32},"ghunna":{"bias":-3.8,"wVerifierLlr":0.15,"wStreamLlr":0.05,"wHoldDurationDeficit":2.6,"wHoldAbsence":3.2,"wVadRecitation":0.3,"wVadNonSpeech":-2.5,"wSignalQuality":1.4,"wVerifierEditRatio":0,"wDeclaredBonus":0.2,"confirmThreshold":0.95753,"uncertainThreshold":0.52664,"minSignalQuality":0.32},"tafkheem":{"bias":-4.1,"wVerifierLlr":0.55,"wStreamLlr":0.08,"wHoldDurationDeficit":0,"wHoldAbsence":0,"wVadRecitation":0.4,"wVadNonSpeech":-2.5,"wSignalQuality":1.5,"wVerifierEditRatio":1.2,"wDeclaredBonus":0.25,"confirmThreshold":0.78,"uncertainThreshold":0.429,"minSignalQuality":0.3},"qalqalah":{"bias":-4.1,"wVerifierLlr":0.55,"wStreamLlr":0.08,"wHoldDurationDeficit":0,"wHoldAbsence":0,"wVadRecitation":0.4,"wVadNonSpeech":-2.5,"wSignalQuality":1.5,"wVerifierEditRatio":1.2,"wDeclaredBonus":0.25,"confirmThreshold":0.78,"uncertainThreshold":0.429,"minSignalQuality":0.3}}}} };
// registry.js
const m41 = (() => {
const __e = {};

const v6 = m42.default;
/** The v6 Lite stream + verifier + calibrated gate (`tilawa-hafs-v6-45`, `ref-v6-45`). Resolve `base` with `withBase`. */
const MODEL_REGISTRY = v6;
Object.defineProperties(__e, { "MODEL_REGISTRY": { enumerable: true, configurable: true, get: () => MODEL_REGISTRY } });
return __e;
})();
// runtime/ort.js
const m43 = (() => {
const __e = {};


async function ortBackend(ort, model, name, options = {}) {
    const session = await ort.InferenceSession.create(model, { graphOptimizationLevel: "all", ...options });
    return {
        name,
        async run(feeds) {
            const input = {};
            for (const [k, t] of Object.entries(feeds))
                input[k] = new ort.Tensor(t.type, t.data, t.dims);
            const out = await session.run(input);
            const res = {};
            for (const [k, t] of Object.entries(out))
                res[k] = { type: t.type, data: t.data, dims: t.dims };
            return res;
        },
        async release() {
            await session.release?.();
        },
    };
}
Object.defineProperties(__e, { "ortBackend": { enumerable: true, configurable: true, get: () => ortBackend } });
return __e;
})();
// runtime/v6-verifier.js
const m44 = (() => {
const __e = {};

const confusionClass = m3.confusionClass;
const ctcNll = m3.ctcNll;
const evaluateV6Gate = m3.evaluateV6Gate;
const defaultV6GateConfig = m3.defaultV6GateConfig;
/**
 * Tilawa v6 local acoustic verifier ONNX runtime wrapper (`V6-007`, `V6-015`, `V6-018`).
 *
 * Implements full-coverage candidate generation & verification:
 * 1. Every aligned word (including confidently accepted words!) -> catches BOTH pronunciation
 *    mistakes AND auto-corrected memorization `wrong_word` mistakes.
 * 2. Every neighboring word gap (including zero-duration gaps!) -> catches missed `omitted_word`s
 *    and distinguishes true omissions from pauses/coughs.
 * 3. Every unassigned speech span (between locked words or outside expected words) -> catches
 *    missed `added_word`s while respecting repeats/restarts.
 *
 * Uses 83-dim streaming speech-only running CMVN (`RunningCmvnBuffer`), 3 v6 heads ONLY
 * (`verifier_phonemes`, `verifier_holds`, `verifier_quality`), and `evaluateV6Gate`.
 */

const CROP_PAD_10MS = 12; // ±120 ms context around word/gap edges
const SHORT_VOWELS = new Set(["a", "i", "u"]);
const LONG_VOWELS = new Set(["ā", "ī", "ū"]);
const LONG_TO_SHORT = { "ā": "a", "ī": "i", "ū": "u" };
const TAFKHEEM_PAIR = new Set(["ل:ɫ", "ɫ:ل", "ر:ʀ", "ʀ:ر"]);
const QALQALAH_PAIR = new Set(["ق:Q", "Q:ق", "ط:T", "T:ط", "ب:B", "B:ب", "ج:J", "J:ج", "د:D", "D:د"]);
const QALQALAH_CHARS = new Set(["Q", "T", "B", "J", "D"]);
const LEXICAL_ALLOPHONE_BASE = {
    "ɫ": "ل", "ʀ": "ر", "ŋ": "ن", "ɱ": "م",
    Q: "ق", T: "ط", B: "ب", J: "ج", D: "د",
};
/** Allophone-folded, trailing-haraka-stripped lexical key for whole-Quran word lookup. */
function lexicalWordKey(phonemes) {
    let out = "";
    for (let i = 0; i < phonemes.length; i++) {
        const raw = phonemes[i];
        if (raw === "§")
            continue;
        const ch = LEXICAL_ALLOPHONE_BASE[raw] ?? raw;
        if (LONG_VOWELS.has(ch) && out.endsWith(ch))
            continue;
        out += ch;
    }
    if (out.length > 1 && SHORT_VOWELS.has(out[out.length - 1])) {
        out = out.slice(0, -1);
    }
    return out;
}
const knownQuranWordsCache = new WeakMap();
/** Lazily indexed set of every attested Quran word form in `index` (allophone-folded, waqf/wasl invariant). */
function knownQuranLexicalKeys(index) {
    let cached = knownQuranWordsCache.get(index);
    if (cached)
        return cached;
    cached = new Set();
    const add = (raw) => {
        if (!raw)
            return;
        const k = lexicalWordKey(raw);
        if (k.length >= 2)
            cached.add(k);
    };
    for (let wi = 0; wi < index.words.length; wi++) {
        const w = index.words[wi];
        add(index.phonemes.slice(w.start, w.end));
        for (const f of index.wordForms?.[wi] ?? [])
            add(f);
        for (const f of index.waqfForms?.[wi] ?? [])
            add(f);
        add(index.waslForms?.[wi]);
        for (const f of index.isolatedWordForms?.[wi] ?? [])
            add(f);
    }
    knownQuranWordsCache.set(index, cached);
    return cached;
}
function ownWordLexicalKeys(index, wi) {
    const out = new Set();
    const w = index.words[wi];
    const add = (raw) => {
        if (!raw)
            return;
        const k = lexicalWordKey(raw);
        if (k)
            out.add(k);
    };
    add(index.phonemes.slice(w.start, w.end));
    for (const f of index.wordForms?.[wi] ?? [])
        add(f);
    for (const f of index.waqfForms?.[wi] ?? [])
        add(f);
    add(index.waslForms?.[wi]);
    for (const f of index.isolatedWordForms?.[wi] ?? [])
        add(f);
    return out;
}
function isAttestedLexicalWordSwap(index, wi, pClass, expCh, obsCh, altWordStr) {
    if (!expCh || !obsCh || !altWordStr)
        return false;
    // Promote written-letter swaps that produce a different attested Quran word:
    // - long-vowel letter swaps (ā ↔ ī ↔ ū, e.g. الظالمون → الظالمين), never vowel-length shortening;
    // - non-makharij consonant swaps (e.g. تعلمون → يعلمون, ربهم → ربكم), preserving classic makharij pairs (ق/ك, ص/س, ع/ء) as pronunciation notes.
    const eligible = (pClass === "long_vowel" && LONG_VOWELS.has(expCh) && LONG_VOWELS.has(obsCh)) ||
        (pClass === "makharij" && confusionClass(expCh, obsCh) === null);
    if (!eligible)
        return false;
    const altKey = lexicalWordKey(altWordStr);
    if (altKey.length < 2)
        return false;
    if (ownWordLexicalKeys(index, wi).has(altKey))
        return false;
    return knownQuranLexicalKeys(index).has(altKey);
}
const MAX_VERIFIER_FRAMES_10MS = 600; // Verifier hard max (6.0 s)
const RELIABLE_SKIP_VERIFIER_FRAMES_10MS = 400; // Above 4.0 s of solid speech, local verifier collapses middle phonemes -> use streaming posteriors!
const RELIABLE_ADDED_VERIFIER_FRAMES_10MS = 450; // Above 4.5 s of solid speech (multi-word added phrase) -> use streaming posteriors!
function safeLlr(a, b) {
    if (!Number.isFinite(a) && !Number.isFinite(b))
        return 0;
    if (!Number.isFinite(a))
        return 60;
    if (!Number.isFinite(b))
        return -60;
    return Math.max(-60, Math.min(60, a - b));
}
function dedupeIdSeqs(seqs, maxCount = 4) {
    const out = [];
    const seen = new Set();
    for (const s of seqs) {
        if (!s.length)
            continue;
        const k = s.join(",");
        if (seen.has(k))
            continue;
        seen.add(k);
        out.push(s);
        if (out.length >= maxCount)
            break;
    }
    return out;
}
function greedyDecode(logProbs, t20, V, ignoreId = -1) {
    const out = [];
    let prev = -1;
    for (let t = 0; t < t20; t++) {
        const off = t * V;
        let best = 0;
        let bestV = logProbs[off];
        for (let v = 1; v < V; v++) {
            if (logProbs[off + v] > bestV) {
                bestV = logProbs[off + v];
                best = v;
            }
        }
        if (best !== prev && best !== 0 && best !== ignoreId)
            out.push(best);
        prev = best;
    }
    return out;
}
function editDistanceIds(a, b) {
    let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
    let cur = new Array(b.length + 1);
    for (let i = 1; i <= a.length; i++) {
        cur[0] = i;
        for (let j = 1; j <= b.length; j++) {
            cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
        }
        [prev, cur] = [cur, prev];
    }
    return prev[b.length];
}
function computeFlankFit(leftIds, rightIds, hyp) {
    const denom = leftIds.length + rightIds.length;
    if (denom === 0)
        return 1.0;
    const leftHyp = leftIds.length ? hyp.slice(0, Math.min(hyp.length, leftIds.length + 2)) : [];
    const rightHyp = rightIds.length ? hyp.slice(Math.max(0, hyp.length - rightIds.length - 2)) : [];
    const edL = leftIds.length ? editDistanceIds(leftIds, leftHyp) : 0;
    const edR = rightIds.length ? editDistanceIds(rightIds, rightHyp) : 0;
    return Math.max(0, Math.min(1, 1 - (edL + edR) / denom));
}
function editBacktrace(a, b) {
    const n = a.length;
    const m = b.length;
    const dp = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
    for (let i = 0; i <= n; i++)
        dp[i][0] = i;
    for (let j = 0; j <= m; j++)
        dp[0][j] = j;
    for (let i = 1; i <= n; i++) {
        for (let j = 1; j <= m; j++) {
            const sub = dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1);
            dp[i][j] = Math.min(sub, dp[i - 1][j] + 1, dp[i][j - 1] + 1);
        }
    }
    const ops = [];
    let i = n;
    let j = m;
    while (i > 0 || j > 0) {
        if (i > 0 && j > 0 && dp[i][j] === dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)) {
            if (a[i - 1] !== b[j - 1]) {
                ops.push({ op: "sub", expIdx: i - 1, expId: a[i - 1], hypId: b[j - 1] });
            }
            i--;
            j--;
        }
        else if (i > 0 && dp[i][j] === dp[i - 1][j] + 1) {
            ops.push({ op: "del", expIdx: i - 1, expId: a[i - 1], hypId: 0 });
            i--;
        }
        else {
            ops.push({ op: "ins", expIdx: i, expId: 0, hypId: b[j - 1] });
            j--;
        }
    }
    return ops.reverse();
}
function classifyPhonemeEdit(expCh, hypCh) {
    if (expCh && hypCh) {
        const pair = `${expCh}:${hypCh}`;
        if (TAFKHEEM_PAIR.has(pair))
            return "tafkheem";
        if (QALQALAH_PAIR.has(pair))
            return "qalqalah";
        if (LONG_VOWELS.has(expCh) || LONG_VOWELS.has(hypCh))
            return "long_vowel";
        if (SHORT_VOWELS.has(expCh) && SHORT_VOWELS.has(hypCh))
            return "short_vowel";
        return "makharij";
    }
    const ch = expCh || hypCh;
    if (QALQALAH_CHARS.has(ch))
        return "qalqalah";
    if (LONG_VOWELS.has(ch))
        return "long_vowel";
    if (SHORT_VOWELS.has(ch))
        return "short_vowel";
    return "makharij";
}
function applySingleEdit(expIds, e) {
    if (e.op === "sub") {
        const alt = expIds.slice();
        alt[e.expIdx] = e.hypId;
        return alt;
    }
    if (e.op === "del") {
        return [...expIds.slice(0, e.expIdx), ...expIds.slice(e.expIdx + 1)];
    }
    return [...expIds.slice(0, e.expIdx), e.hypId, ...expIds.slice(e.expIdx)];
}
function createV6Verifier(manifest, backend) {
    const charToId = new Map();
    const idToChar = [""];
    for (let i = 0; i < manifest.tokens.length; i++) {
        const ch = manifest.tokens[i];
        charToId.set(ch, i + 1);
        idToChar.push(ch);
    }
    const V = manifest.vocabSize;
    const shift10 = manifest.streamShift10ms ?? 0;
    const nsId = charToId.get("§") ?? -1;
    const encode = (s) => {
        const out = [];
        for (const ch of s) {
            const id = charToId.get(ch);
            if (id !== undefined && id > 0 && id !== nsId)
                out.push(id);
        }
        return out;
    };
    const isAyahEndWord = (index, wi) => {
        const w = index.words[wi];
        const next = index.words[wi + 1];
        return !next || next.ayah !== w.ayah || next.surah !== w.surah;
    };
    /**
     * Wasl/Waqf-conditioned legal forms:
     * - In continuous *wasl* (`isWaqf === false`): NEVER include vowel-less *waqf* forms (prevents masking
     *   final-vowel errors like `مَـٰلِكُ`, `أَنْعَمْتُ`, `ٱلرَّحْمَـٰنُ`, `تَذْكِرَةٌ`); for ayah-final words
     *   joined into the next ayah, include `waslForms[wi]` (`we`).
     * - In pausal *waqf* (`isWaqf === true`): use exact `waqfForms[wi]` (plus ayah-final `base`, which is
     *   already pausal in `ref-v6`), preventing *wasl* expectations from causing false flags at stops.
     */
    const legalFormsOf = (index, wi, isWaqf, isPhraseStart = false) => {
        const w = index.words[wi];
        const base = index.phonemes.slice(w.start, w.end);
        const ayahEnd = isAyahEndWord(index, wi);
        const out = [];
        const add = (s) => {
            if (s && !out.includes(s))
                out.push(s);
        };
        const iso = index.isolatedWordForms?.[wi];
        const hamzaPrefix = isPhraseStart &&
            iso &&
            iso.length >= 2 &&
            iso[0] === "ء" &&
            SHORT_VOWELS.has(iso[1]) &&
            !base.startsWith("ء")
            ? iso.slice(0, 2)
            : "";
        if (isWaqf === true) {
            const wq = index.waqfForms?.[wi];
            if (wq && wq.length) {
                for (const f of wq) {
                    add(f);
                    if (hamzaPrefix && !f.startsWith("ء"))
                        add(hamzaPrefix + f);
                }
            }
            if (hamzaPrefix) {
                add(iso);
                add(hamzaPrefix + base);
            }
            // At an ayah-end stop, `base` in ref-v6 is already pausal; mid-ayah, a brief breath
            // pause may leave a reader with either the pausal or connected ending, so allow `base`
            // as well on mid-ayah pauses to avoid false warnings on natural phrasing pauses.
            add(base);
            return out;
        }
        if (isWaqf === false) {
            if (ayahEnd) {
                const ws = index.waslForms?.[wi];
                add(ws);
                if (hamzaPrefix && ws && !ws.startsWith("ء"))
                    add(hamzaPrefix + ws);
            }
            if (hamzaPrefix)
                add(hamzaPrefix + base);
            add(base);
            return out;
        }
        // Unspecified (e.g. word_gap check): allow all legal forms
        add(base);
        if (hamzaPrefix)
            add(hamzaPrefix + base);
        const forms = index.wordForms?.[wi];
        if (forms) {
            for (const f of forms)
                add(f);
        }
        return out;
    };
    const pushIfEmit = (findings, includePass, kind, wi, errorClass, features, gateCfg, observedTokens) => {
        const gate = evaluateV6Gate(errorClass, features, gateCfg);
        if (includePass || gate.state !== "pass") {
            findings.push({
                kind,
                wi,
                errorClass,
                gate,
                features,
                verifierLlr: features.verifierLlr,
                verifierEditRatio: features.verifierEditRatio,
                holdPeakProb: features.holdPeakProb,
                holdDurationRatio: features.holdDurationRatio,
                signalQuality: features.signalQuality,
                observedTokens,
            });
        }
    };
    const bInputs = backend.inputNames;
    const useCtxMask = manifest.inDim === 83 || Boolean(bInputs?.includes("feats_83"));
    const pad10 = useCtxMask ? 16 : CROP_PAD_10MS;
    /**
     * Build up to `maxCands` legal phoneme-ID realizations for a contiguous flank word list `wis`.
     * Skips zero-length reference words, keeps interior words canonical, and allows pause/hamza
     * variation on boundary words without combinatorial explosion.
     */
    const encodeFlankCands = (index, wis, opts) => {
        const valid = wis.filter((i) => i >= 0 && i < index.words.length && index.words[i].end > index.words[i].start);
        if (!valid.length)
            return [];
        const maxCands = opts.maxCands ?? 4;
        if (valid.length === 1) {
            const wi = valid[0];
            const forms = opts.allowEndWaqf
                ? legalFormsOf(index, wi, undefined, Boolean(opts.allowStartHamza))
                : legalFormsOf(index, wi, false, Boolean(opts.allowStartHamza));
            return dedupeIdSeqs(forms.map(encode), maxCands);
        }
        const firstForms = dedupeIdSeqs(legalFormsOf(index, valid[0], false, Boolean(opts.allowStartHamza)).map(encode), 2);
        const midIds = [];
        for (let k = 1; k < valid.length - 1; k++) {
            const w = index.words[valid[k]];
            midIds.push(...encode(index.phonemes.slice(w.start, w.end)));
        }
        const lastWi = valid[valid.length - 1];
        const lastForms = dedupeIdSeqs((opts.allowEndWaqf ? legalFormsOf(index, lastWi, undefined, false) : legalFormsOf(index, lastWi, false, false)).map(encode), 2);
        const out = [];
        for (const f of firstForms) {
            for (const l of lastForms) {
                out.push([...f, ...midIds, ...l]);
            }
        }
        return dedupeIdSeqs(out, maxCands);
    };
    /** Encode Surah 1 Ayah 1 (Basmalah) phoneme IDs if present in the reference index. */
    const basmalahIdsOf = (index) => {
        const ids = [];
        for (let i = 0; i < Math.min(8, index.words.length); i++) {
            const w = index.words[i];
            if (w.surah !== 1 || w.ayah !== 1)
                break;
            ids.push(...encode(index.phonemes.slice(w.start, w.end)));
        }
        return ids;
    };
    return {
        manifest,
        backend,
        async verifyCandidate(span, cmvn, index, gateCfg = defaultV6GateConfig(), opts = {}) {
            const includePass = Boolean(opts.includePass);
            const tgtStart = Math.max(0, span.start10ms - shift10);
            const tgtEnd = Math.max(tgtStart + 4, span.end10ms - shift10);
            const resolvedLeftWis = span.leftWis && span.leftWis.length
                ? [...span.leftWis]
                : span.prevWi != null && span.prevWi >= 0 && span.prevWi < index.words.length
                    ? [span.prevWi]
                    : [];
            const resolvedRightWis = span.rightWis && span.rightWis.length
                ? [...span.rightWis]
                : span.nextWi != null && span.nextWi >= 0 && span.nextWi < index.words.length
                    ? [span.nextWi]
                    : [];
            const usePhraseCtx = (span.kind === "aligned_word" ||
                span.kind === "word_gap" ||
                span.kind === "skipped_span" ||
                span.kind === "unassigned_speech") &&
                span.phraseStart10ms != null &&
                span.phraseEnd10ms != null &&
                span.phraseEnd10ms > span.phraseStart10ms &&
                (resolvedLeftWis.length > 0 || resolvedRightWis.length > 0);
            const cropMaskStart = usePhraseCtx ? Math.max(0, span.phraseStart10ms - shift10) : tgtStart;
            const cropMaskEnd = usePhraseCtx ? Math.max(cropMaskStart + 4, span.phraseEnd10ms - shift10) : tgtEnd;
            const s10 = Math.max(0, cropMaskStart - pad10);
            const e10 = Math.max(s10 + 16, cropMaskEnd + pad10);
            // Cap verifier crops at 600 frames (6.0 s). Compress interior pauses > 300 ms on multi-word
            // memorization spans (`word_gap`, `skipped_span`, `unassigned_speech`), NEVER on `aligned_word`
            // so prosodic hold frame indices `(tgtStart - s10) / 2` always stay exact.
            const crop = cmvn.sliceWithSilenceTrim(s10, e10, cropMaskStart, cropMaskEnd, span.vad20, span.total20 ?? 0, 16, MAX_VERIFIER_FRAMES_10MS, 30, span.kind === "aligned_word" ? Infinity : 350);
            if (!crop)
                return [];
            // Long solid-speech spans (> 4.0 s on skipped_span, > 4.5 s on unassigned_speech) exceed the local
            // verifier's reliable multi-word decoding horizon (causing middle-phoneme collapse). Score exact
            // symmetric contrast directly on the streaming 40 ms posteriors (`streamSeqNll`), which never collapse!
            if (span.kind === "skipped_span" && crop.trimmedFrames > RELIABLE_SKIP_VERIFIER_FRAMES_10MS) {
                if (!usePhraseCtx || !resolvedLeftWis.length || !resolvedRightWis.length)
                    return [];
                const occ = span.occupancyRatio ?? 1.0;
                const endWi = Math.max(span.wi, Math.min(index.words.length - 1, span.endWi ?? span.wi + 1));
                const skipIds = [];
                for (let k = span.wi; k <= endWi; k++) {
                    const w = index.words[k];
                    if (w && w.end > w.start)
                        skipIds.push(...encode(index.phonemes.slice(w.start, w.end)));
                }
                if (!skipIds.length)
                    return [];
                let verifierLlr = occ >= 0.5 ? -20.0 : 0.0;
                let editRatio = Math.max(0, Math.min(1, 1.0 - occ));
                let obsStr = "";
                if (span.streamSeqNll) {
                    const leftCands = encodeFlankCands(index, resolvedLeftWis, {
                        allowStartHamza: Boolean(span.prevPausedBefore ?? index.words[resolvedLeftWis[0]]?.word === 1),
                        allowEndWaqf: true,
                        maxCands: 4,
                    });
                    const rightCands = encodeFlankCands(index, resolvedRightWis, {
                        allowStartHamza: true,
                        allowEndWaqf: true,
                        maxCands: 4,
                    });
                    if (leftCands.length && rightCands.length) {
                        let bestWithoutNll = Infinity;
                        let bestWithoutIds = [...leftCands[0], ...rightCands[0]];
                        for (const pIds of leftCands) {
                            for (const nIds of rightCands) {
                                const cand = [...pIds, ...nIds];
                                const nll = span.streamSeqNll(cand);
                                if (nll < bestWithoutNll) {
                                    bestWithoutNll = nll;
                                    bestWithoutIds = cand;
                                }
                            }
                        }
                        let bestWithNll = Infinity;
                        let bestWithIds = [...leftCands[0], ...skipIds, ...rightCands[0]];
                        for (const pIds of leftCands) {
                            for (const nIds of rightCands) {
                                const cand = [...pIds, ...skipIds, ...nIds];
                                const nll = span.streamSeqNll(cand);
                                if (nll < bestWithNll) {
                                    bestWithNll = nll;
                                    bestWithIds = cand;
                                }
                            }
                        }
                        verifierLlr = safeLlr(bestWithNll, bestWithoutNll);
                        const sHyp = span.streamPhraseHyp ? [...span.streamPhraseHyp] : [];
                        obsStr = sHyp.map((id) => idToChar[id] ?? "").join("");
                        if (!Number.isFinite(bestWithNll) && Number.isFinite(bestWithoutNll)) {
                            editRatio = 1.0;
                        }
                        else if (sHyp.length > 0) {
                            editRatio = Math.max(0, Math.min(1, (editDistanceIds(bestWithIds, sHyp) - editDistanceIds(bestWithoutIds, sHyp)) / Math.max(1, skipIds.length)));
                        }
                    }
                }
                const features = {
                    verifierLlr,
                    streamLlr: span.streamLlr,
                    holdDurationRatio: Math.max(0, Math.min(1, occ)),
                    holdPeakProb: 1,
                    vadRecitationProb: span.vadRecitationProb,
                    vadNonSpeechProb: span.vadNonSpeechProb,
                    signalQuality: 1.0,
                    verifierEditRatio: editRatio,
                    declaredMode: span.declaredMode,
                };
                const findings = [];
                pushIfEmit(findings, includePass, span.kind, span.wi, "skipped_passage", features, gateCfg, obsStr);
                return findings;
            }
            if (span.kind === "unassigned_speech" && crop.trimmedFrames > RELIABLE_ADDED_VERIFIER_FRAMES_10MS) {
                if (!usePhraseCtx || !resolvedLeftWis.length || !resolvedRightWis.length || !span.streamSeqNll)
                    return [];
                const leftCands = encodeFlankCands(index, resolvedLeftWis, {
                    allowStartHamza: Boolean(span.prevPausedBefore ?? index.words[resolvedLeftWis[0]]?.word === 1),
                    allowEndWaqf: true,
                    maxCands: 4,
                });
                const rightCands = encodeFlankCands(index, resolvedRightWis, {
                    allowStartHamza: true,
                    allowEndWaqf: true,
                    maxCands: 4,
                });
                if (!leftCands.length || !rightCands.length)
                    return [];
                const targetW = index.words[span.wi];
                const allowBasmalah = Boolean(targetW) && targetW.ayah === 1 && targetW.word === 1 && targetW.surah !== 1 && targetW.surah !== 9;
                const basmalahIds = allowBasmalah ? basmalahIdsOf(index) : [];
                // Multi-word restart protection: build local ±3 word phrase sequences in the same ayah so a
                // reciter restarting a 2–3 word phrase before `wi` is recognized in expected `E` rather than flagged as `added_word`.
                const restartSeqs = [];
                if (targetW) {
                    for (let back = 2; back <= 3; back++) {
                        const startW = span.wi - back;
                        if (startW >= 0 && index.words[startW]?.surah === targetW.surah && index.words[startW]?.ayah === targetW.ayah) {
                            const seq = [];
                            for (let k = startW; k < span.wi; k++) {
                                const w = index.words[k];
                                if (w && w.end > w.start)
                                    seq.push(...encode(index.phonemes.slice(w.start, w.end)));
                            }
                            if (seq.length >= 4)
                                restartSeqs.push(seq);
                        }
                    }
                }
                let bestENll = Infinity;
                let bestL = leftCands[0];
                let bestR = rightCands[0];
                let bestEIds = [...bestL, ...bestR];
                for (const lIds of leftCands) {
                    for (const rIds of rightCands) {
                        const lr = [...lIds, ...rIds];
                        const repeats = [];
                        if (lIds.length > 0)
                            repeats.push([0, lIds.length - 1]);
                        if (rIds.length > 0)
                            repeats.push([lIds.length, lr.length - 1]);
                        const nll = span.streamSeqNll(lr, repeats);
                        if (nll < bestENll) {
                            bestENll = nll;
                            bestL = lIds;
                            bestR = rIds;
                            bestEIds = lr;
                        }
                        if (basmalahIds.length > 0) {
                            const withBasm = [...lIds, ...basmalahIds, ...rIds];
                            const bNll = span.streamSeqNll(withBasm);
                            if (bNll < bestENll) {
                                bestENll = bNll;
                                bestL = lIds;
                                bestR = rIds;
                                bestEIds = withBasm;
                            }
                        }
                        for (const rSeq of restartSeqs) {
                            const withRestart = [...lIds, ...rSeq, ...rIds];
                            const rNll = span.streamSeqNll(withRestart);
                            if (rNll < bestENll) {
                                bestENll = rNll;
                                bestL = lIds;
                                bestR = rIds;
                                bestEIds = withRestart;
                            }
                        }
                    }
                }
                const sHyp = span.streamPhraseHyp ? [...span.streamPhraseHyp] : [];
                const xCands = [];
                const hintIds = span.observedHint ? encode(span.observedHint) : [];
                if (hintIds.length >= 2)
                    xCands.push(hintIds);
                if (sHyp.length > 0) {
                    const baseLR = [...bestL, ...bestR];
                    const bPos = bestL.length;
                    const ops = editBacktrace(baseLR, sHyp);
                    const insAtBoundary = [];
                    for (const op of ops) {
                        if (op.op === "ins" && op.expIdx >= Math.max(0, bPos - 1) && op.expIdx <= Math.min(baseLR.length, bPos + 1)) {
                            insAtBoundary.push(op.hypId);
                        }
                    }
                    if (insAtBoundary.length && bestL.length && insAtBoundary[0] === bestL[bestL.length - 1])
                        insAtBoundary.shift();
                    if (insAtBoundary.length && bestR.length && insAtBoundary[insAtBoundary.length - 1] === bestR[0])
                        insAtBoundary.pop();
                    if (insAtBoundary.length >= 2)
                        xCands.push(insAtBoundary);
                }
                const uniqueX = dedupeIdSeqs(xCands, 3);
                if (!uniqueX.length)
                    return [];
                let bestANll = Infinity;
                let bestAIds = [...bestL, ...uniqueX[0], ...bestR];
                let bestXLen = uniqueX[0].length;
                for (const xIds of uniqueX) {
                    for (const lIds of leftCands) {
                        for (const rIds of rightCands) {
                            const cand = [...lIds, ...xIds, ...rIds];
                            const nll = span.streamSeqNll(cand);
                            if (Number.isFinite(nll) && nll < bestANll) {
                                bestANll = nll;
                                bestAIds = cand;
                                bestXLen = xIds.length;
                            }
                        }
                    }
                }
                if (!Number.isFinite(bestANll))
                    return [];
                const verifierLlr = safeLlr(bestENll, bestANll);
                const editRatio = !Number.isFinite(bestENll)
                    ? 1.0
                    : sHyp.length > 0
                        ? Math.max(0, Math.min(1, (editDistanceIds(bestEIds, sHyp) - editDistanceIds(bestAIds, sHyp)) / Math.max(1, bestXLen)))
                        : 0.5;
                const features = {
                    verifierLlr,
                    streamLlr: span.streamLlr,
                    holdDurationRatio: 1,
                    holdPeakProb: 1,
                    vadRecitationProb: span.vadRecitationProb,
                    vadNonSpeechProb: span.vadNonSpeechProb,
                    signalQuality: 1.0,
                    verifierEditRatio: editRatio,
                    declaredMode: span.declaredMode,
                };
                const findings = [];
                pushIfEmit(findings, includePass, span.kind, span.wi, "added_word", features, gateCfg, sHyp.map((id) => idToChar[id] ?? "").join(""));
                return findings;
            }
            if (crop.exceededMaxFrames && span.kind === "word_gap") {
                return [];
            }
            let feedKey = "feats_82";
            let feedData = crop.data;
            let feedDim = 82;
            if (useCtxMask) {
                feedKey = "feats_83";
                feedDim = 83;
                feedData = new Float32Array(crop.frames * 83);
                const relLo = crop.relLo;
                const relHi = crop.relHi;
                for (let t = 0; t < crop.frames; t++) {
                    feedData.set(crop.data.subarray(t * 82, (t + 1) * 82), t * 83);
                    feedData[t * 83 + 82] = t >= relLo && t < relHi ? 1.0 : 0.0;
                }
            }
            const out = await backend.run({
                [feedKey]: { type: "float32", data: feedData, dims: [1, crop.frames, feedDim] },
                lengths_10ms: { type: "int64", data: BigInt64Array.from([BigInt(crop.frames)]), dims: [1] },
            });
            const logProbs = out.verifier_phonemes?.data;
            const holds = out.verifier_holds?.data; // [1, T_20, 3] sigmoid probs
            const quality = out.verifier_quality?.data; // [1, T_20, 1] sigmoid probs
            const l20Arr = out.lengths_20ms?.data;
            if (!logProbs || !holds || !quality)
                return [];
            const t20 = l20Arr ? Number(l20Arr[0]) : Math.floor((crop.frames + 1) / 2);
            if (t20 <= 0)
                return [];
            let qSum = 0;
            for (let t = 0; t < t20; t++)
                qSum += quality[t];
            const signalQuality = qSum / t20;
            const rowAt = (f) => logProbs.subarray(f * V, (f + 1) * V);
            const hyp = greedyDecode(logProbs, t20, V, nsId);
            const observedTokens = hyp.map((id) => idToChar[id] ?? "").join("");
            const findings = [];
            if (span.kind === "word_gap") {
                // Exact symmetric two-sided phrase contrast for 1–2 missing words `[wi..endWi]`:
                //   LLR = min_{L,M,R} NLL(L + M + R) - min_{L,R} NLL(L + R)
                // Fails closed without reliable two-sided anchors (no unanchored blank/hyp fallback).
                if (!usePhraseCtx || !resolvedLeftWis.length || !resolvedRightWis.length)
                    return [];
                const endWi = Math.max(span.wi, Math.min(index.words.length - 1, span.endWi ?? span.wi));
                const missingWis = [];
                for (let k = span.wi; k <= endWi; k++) {
                    if (index.words[k] && index.words[k].end > index.words[k].start)
                        missingWis.push(k);
                }
                if (!missingWis.length)
                    return [];
                const leftCands = encodeFlankCands(index, resolvedLeftWis, {
                    allowStartHamza: Boolean(span.prevPausedBefore ?? index.words[resolvedLeftWis[0]]?.word === 1),
                    allowEndWaqf: true,
                    maxCands: 4,
                });
                const rightCands = encodeFlankCands(index, resolvedRightWis, {
                    allowStartHamza: true,
                    allowEndWaqf: true,
                    maxCands: 4,
                });
                const missingCands = encodeFlankCands(index, missingWis, {
                    allowStartHamza: true,
                    allowEndWaqf: true,
                    maxCands: 4,
                });
                if (!leftCands.length || !rightCands.length || !missingCands.length)
                    return [];
                let bestWithoutNll = Infinity;
                let bestWithoutL = leftCands[0];
                let bestWithoutR = rightCands[0];
                let bestWithoutIds = [...leftCands[0], ...rightCands[0]];
                for (const pIds of leftCands) {
                    for (const nIds of rightCands) {
                        const cand = [...pIds, ...nIds];
                        const nll = ctcNll(rowAt, cand, 0, t20);
                        if (nll < bestWithoutNll) {
                            bestWithoutNll = nll;
                            bestWithoutL = pIds;
                            bestWithoutR = nIds;
                            bestWithoutIds = cand;
                        }
                    }
                }
                let bestWithNll = Infinity;
                let bestWithIds = [...leftCands[0], ...missingCands[0], ...rightCands[0]];
                let bestMissingLen = missingCands[0].length;
                for (const pIds of leftCands) {
                    for (const mIds of missingCands) {
                        for (const nIds of rightCands) {
                            const cand = [...pIds, ...mIds, ...nIds];
                            const nll = ctcNll(rowAt, cand, 0, t20);
                            if (nll < bestWithNll) {
                                bestWithNll = nll;
                                bestWithIds = cand;
                                bestMissingLen = mIds.length;
                            }
                        }
                    }
                }
                const verifierLlr = safeLlr(bestWithNll, bestWithoutNll);
                const editRatio = !Number.isFinite(bestWithNll) && Number.isFinite(bestWithoutNll)
                    ? 1.0
                    : Math.max(0, Math.min(1, (editDistanceIds(bestWithIds, hyp) - editDistanceIds(bestWithoutIds, hyp)) / Math.max(1, bestMissingLen)));
                const errorHypEditRatio = Math.min(2, editDistanceIds(bestWithoutIds, hyp) / Math.max(1, bestWithoutIds.length));
                const flankFitRatio = computeFlankFit(bestWithoutL, bestWithoutR, hyp);
                const llrPerPhoneme = Math.max(-10, Math.min(15, verifierLlr / Math.max(1, bestMissingLen)));
                const features = {
                    verifierLlr,
                    streamLlr: span.streamLlr,
                    holdDurationRatio: 1,
                    holdPeakProb: 1,
                    vadRecitationProb: span.vadRecitationProb,
                    vadNonSpeechProb: span.vadNonSpeechProb,
                    signalQuality,
                    verifierEditRatio: editRatio,
                    declaredMode: span.declaredMode,
                    errorHypEditRatio,
                    flankFitRatio,
                    llrPerPhoneme,
                };
                pushIfEmit(findings, includePass, span.kind, span.wi, "omitted_word", features, gateCfg, observedTokens);
                return findings;
            }
            if (span.kind === "unassigned_speech") {
                // Exact symmetric two-sided contrast for `added_word` (zero free-hyp bias):
                //   E = min_{L,R} NLL(L + R) with single-flank repeat allowance (+ Basmalah at surah word 1)
                //   A = min_{X,L,R} NLL(L + X + R) for interior insertion X at the L|R boundary
                // Fails closed without reliable two-sided anchors or genuine interior insertion phonemes.
                if (!usePhraseCtx || !resolvedLeftWis.length || !resolvedRightWis.length)
                    return [];
                const leftCands = encodeFlankCands(index, resolvedLeftWis, {
                    allowStartHamza: Boolean(span.prevPausedBefore ?? index.words[resolvedLeftWis[0]]?.word === 1),
                    allowEndWaqf: true,
                    maxCands: 4,
                });
                const rightCands = encodeFlankCands(index, resolvedRightWis, {
                    allowStartHamza: true,
                    allowEndWaqf: true,
                    maxCands: 4,
                });
                if (!leftCands.length || !rightCands.length)
                    return [];
                const targetW = index.words[span.wi];
                const allowBasmalah = Boolean(targetW) && targetW.ayah === 1 && targetW.word === 1 && targetW.surah !== 1 && targetW.surah !== 9;
                const basmalahIds = allowBasmalah ? basmalahIdsOf(index) : [];
                // Multi-word restart protection inside the same ayah (2–3 word phrase restart before `wi`)
                // plus 1-word ayah-crossing restart when `wi` begins a new ayah.
                const restartSeqs = [];
                if (targetW) {
                    for (let back = 2; back <= 3; back++) {
                        const startW = span.wi - back;
                        if (startW >= 0 && index.words[startW]?.surah === targetW.surah && index.words[startW]?.ayah === targetW.ayah) {
                            const seq = [];
                            for (let k = startW; k < span.wi; k++) {
                                const w = index.words[k];
                                if (w && w.end > w.start)
                                    seq.push(...encode(index.phonemes.slice(w.start, w.end)));
                            }
                            if (seq.length >= 4)
                                restartSeqs.push(seq);
                        }
                    }
                    if (targetW.word === 1 && span.wi >= 1) {
                        const prevAyahEnd = index.words[span.wi - 1];
                        if (prevAyahEnd && prevAyahEnd.end > prevAyahEnd.start) {
                            const seq = encode(index.phonemes.slice(prevAyahEnd.start, prevAyahEnd.end));
                            if (seq.length >= 2)
                                restartSeqs.push(seq);
                        }
                    }
                }
                let bestENll = Infinity;
                let bestL = leftCands[0];
                let bestR = rightCands[0];
                let bestEIds = [...bestL, ...bestR];
                for (const lIds of leftCands) {
                    for (const rIds of rightCands) {
                        const lr = [...lIds, ...rIds];
                        const repeats = [];
                        if (lIds.length > 0)
                            repeats.push([0, lIds.length - 1]);
                        if (rIds.length > 0)
                            repeats.push([lIds.length, lr.length - 1]);
                        const nll = ctcNll(rowAt, lr, 0, t20, repeats);
                        if (nll < bestENll) {
                            bestENll = nll;
                            bestL = lIds;
                            bestR = rIds;
                            bestEIds = lr;
                        }
                        // Cut-off false-start / stumble prefix of right flank `R` (e.g. "la tu— la nukallifu"):
                        // only genuine prefixes of `R` (2..min(5, |R|-1) phonemes) so unrelated added words still fire.
                        if (rIds.length >= 4) {
                            const maxPref = Math.min(5, rIds.length - 1);
                            for (let k = 2; k <= maxPref; k++) {
                                const withStumble = [...lIds, ...rIds.slice(0, k), ...rIds];
                                const sNll = ctcNll(rowAt, withStumble, 0, t20);
                                if (sNll < bestENll) {
                                    bestENll = sNll;
                                    bestL = lIds;
                                    bestR = rIds;
                                    bestEIds = withStumble;
                                }
                            }
                        }
                        if (basmalahIds.length > 0) {
                            const withBasm = [...lIds, ...basmalahIds, ...rIds];
                            const bNll = ctcNll(rowAt, withBasm, 0, t20);
                            if (bNll < bestENll) {
                                bestENll = bNll;
                                bestL = lIds;
                                bestR = rIds;
                                bestEIds = withBasm;
                            }
                        }
                        for (const rSeq of restartSeqs) {
                            const withRestart = [...lIds, ...rSeq, ...rIds];
                            const rNll = ctcNll(rowAt, withRestart, 0, t20);
                            if (rNll < bestENll) {
                                bestENll = rNll;
                                bestL = lIds;
                                bestR = rIds;
                                bestEIds = withRestart;
                            }
                        }
                    }
                }
                // Build interior insertion candidates X strictly between L and R (flank substitutions alone never qualify).
                const xCands = [];
                const hintIds = span.observedHint ? encode(span.observedHint) : [];
                if (hintIds.length >= 2)
                    xCands.push(hintIds);
                const baseLR = [...bestL, ...bestR];
                const bPos = bestL.length;
                const ops = editBacktrace(baseLR, hyp);
                const insAtBoundary = [];
                for (const op of ops) {
                    if (op.op === "ins" && op.expIdx >= Math.max(0, bPos - 1) && op.expIdx <= Math.min(baseLR.length, bPos + 1)) {
                        insAtBoundary.push(op.hypId);
                    }
                }
                // Trim single-phoneme echoes of flank edges before requiring >= 2 genuine inserted phonemes.
                if (insAtBoundary.length && bestL.length && insAtBoundary[0] === bestL[bestL.length - 1]) {
                    insAtBoundary.shift();
                }
                if (insAtBoundary.length && bestR.length && insAtBoundary[insAtBoundary.length - 1] === bestR[0]) {
                    insAtBoundary.pop();
                }
                if (insAtBoundary.length >= 2)
                    xCands.push(insAtBoundary);
                const uniqueX = dedupeIdSeqs(xCands, 3);
                if (!uniqueX.length)
                    return [];
                let bestANll = Infinity;
                let bestAL = bestL;
                let bestAR = bestR;
                let bestAIds = [...bestL, ...uniqueX[0], ...bestR];
                let bestXLen = uniqueX[0].length;
                for (const xIds of uniqueX) {
                    for (const lIds of leftCands) {
                        for (const rIds of rightCands) {
                            const cand = [...lIds, ...xIds, ...rIds];
                            const nll = ctcNll(rowAt, cand, 0, t20);
                            if (Number.isFinite(nll) && nll < bestANll) {
                                bestANll = nll;
                                bestAL = lIds;
                                bestAR = rIds;
                                bestAIds = cand;
                                bestXLen = xIds.length;
                            }
                        }
                    }
                }
                if (!Number.isFinite(bestANll))
                    return [];
                const verifierLlr = safeLlr(bestENll, bestANll);
                const editRatio = !Number.isFinite(bestENll) && Number.isFinite(bestANll)
                    ? 1.0
                    : Math.max(0, Math.min(1, (editDistanceIds(bestEIds, hyp) - editDistanceIds(bestAIds, hyp)) / Math.max(1, bestXLen)));
                const errorHypEditRatio = Math.min(2, editDistanceIds(bestAIds, hyp) / Math.max(1, bestAIds.length));
                const flankFitRatio = computeFlankFit(bestAL, bestAR, hyp);
                const llrPerPhoneme = Math.max(-10, Math.min(15, verifierLlr / Math.max(1, bestXLen)));
                const features = {
                    verifierLlr,
                    streamLlr: span.streamLlr,
                    holdDurationRatio: 1,
                    holdPeakProb: 1,
                    vadRecitationProb: span.vadRecitationProb,
                    vadNonSpeechProb: span.vadNonSpeechProb,
                    signalQuality,
                    verifierEditRatio: editRatio,
                    declaredMode: span.declaredMode,
                    errorHypEditRatio,
                    flankFitRatio,
                    llrPerPhoneme,
                };
                pushIfEmit(findings, includePass, span.kind, span.wi, "added_word", features, gateCfg, observedTokens);
                return findings;
            }
            if (span.kind === "skipped_span") {
                // Exact symmetric two-sided contrast for `skipped_passage` `[wi..endWi]` (any word count fitting <= 6.0 s)
                // paired with physical speech occupancy ratio `occ` in `holdDurationRatio` (`~0` true skip -> deficit ~1,
                // `~1` false skip -> deficit ~0). Fails closed without reliable two-sided anchors.
                if (!usePhraseCtx || !resolvedLeftWis.length || !resolvedRightWis.length)
                    return [];
                const endWi = Math.max(span.wi, Math.min(index.words.length - 1, span.endWi ?? span.wi + 1));
                const skipIds = [];
                for (let k = span.wi; k <= endWi; k++) {
                    const w = index.words[k];
                    if (w && w.end > w.start)
                        skipIds.push(...encode(index.phonemes.slice(w.start, w.end)));
                }
                if (!skipIds.length)
                    return [];
                const leftCands = encodeFlankCands(index, resolvedLeftWis, {
                    allowStartHamza: Boolean(span.prevPausedBefore ?? index.words[resolvedLeftWis[0]]?.word === 1),
                    allowEndWaqf: true,
                    maxCands: 4,
                });
                const rightCands = encodeFlankCands(index, resolvedRightWis, {
                    allowStartHamza: true,
                    allowEndWaqf: true,
                    maxCands: 4,
                });
                if (!leftCands.length || !rightCands.length)
                    return [];
                let bestWithoutNll = Infinity;
                let bestWithoutL = leftCands[0];
                let bestWithoutR = rightCands[0];
                let bestWithoutIds = [...leftCands[0], ...rightCands[0]];
                for (const pIds of leftCands) {
                    for (const nIds of rightCands) {
                        const cand = [...pIds, ...nIds];
                        const nll = ctcNll(rowAt, cand, 0, t20);
                        if (nll < bestWithoutNll) {
                            bestWithoutNll = nll;
                            bestWithoutL = pIds;
                            bestWithoutR = nIds;
                            bestWithoutIds = cand;
                        }
                    }
                }
                let bestWithNll = Infinity;
                let bestWithIds = [...leftCands[0], ...skipIds, ...rightCands[0]];
                for (const pIds of leftCands) {
                    for (const nIds of rightCands) {
                        const cand = [...pIds, ...skipIds, ...nIds];
                        const nll = ctcNll(rowAt, cand, 0, t20);
                        if (nll < bestWithNll) {
                            bestWithNll = nll;
                            bestWithIds = cand;
                        }
                    }
                }
                const verifierLlr = safeLlr(bestWithNll, bestWithoutNll);
                const editRatio = !Number.isFinite(bestWithNll) && Number.isFinite(bestWithoutNll)
                    ? 1.0
                    : Math.max(0, Math.min(1, (editDistanceIds(bestWithIds, hyp) - editDistanceIds(bestWithoutIds, hyp)) / Math.max(1, skipIds.length)));
                const occ = span.occupancyRatio ?? 1.0;
                const errorHypEditRatio = Math.min(2, editDistanceIds(bestWithoutIds, hyp) / Math.max(1, bestWithoutIds.length));
                const flankFitRatio = computeFlankFit(bestWithoutL, bestWithoutR, hyp);
                const llrPerPhoneme = Math.max(-10, Math.min(15, verifierLlr / Math.max(1, skipIds.length)));
                const features = {
                    verifierLlr,
                    streamLlr: span.streamLlr,
                    holdDurationRatio: Math.max(0, Math.min(1, occ)),
                    holdPeakProb: 1,
                    vadRecitationProb: span.vadRecitationProb,
                    vadNonSpeechProb: span.vadNonSpeechProb,
                    signalQuality,
                    verifierEditRatio: editRatio,
                    declaredMode: span.declaredMode,
                    errorHypEditRatio,
                    flankFitRatio,
                    llrPerPhoneme,
                };
                pushIfEmit(findings, includePass, span.kind, span.wi, "skipped_passage", features, gateCfg, observedTokens);
                return findings;
            }
            // Aligned word: condition legal forms on *wasl* vs *waqf* (stopping at ayah-end or breath pause)
            // and phrase-start hamzat al-wasl onset (`pausedBefore` / clip start)!
            // When 3-word phrase context (`prevWi`..`nextWi`) is supplied, score `NLL(prev + target + next) - NLL(prev + alt + next)`
            // using legal onset/pausal forms for flanking words so flanking hamzat-al-wasl or stops never corrupt the middle word!
            const ayahEnd = isAyahEndWord(index, span.wi);
            const isWaqf = span.pausedAfter ?? ayahEnd;
            const isPhraseStart = span.pausedBefore ?? (span.prevWi == null || index.words[span.wi].word === 1);
            const legal = legalFormsOf(index, span.wi, isWaqf, isPhraseStart).map(encode).filter((ids) => ids.length > 0);
            if (!legal.length)
                return [];
            const prevCands = usePhraseCtx && span.leftWis && span.leftWis.length
                ? encodeFlankCands(index, span.leftWis, {
                    allowStartHamza: Boolean(span.prevPausedBefore ?? index.words[span.leftWis[0]]?.word === 1),
                    allowEndWaqf: true,
                    maxCands: 4,
                })
                : usePhraseCtx && span.prevWi != null && span.prevWi >= 0 && span.prevWi < index.words.length
                    ? legalFormsOf(index, span.prevWi, false, Boolean(span.prevPausedBefore ?? index.words[span.prevWi].word === 1))
                        .map(encode)
                        .filter((ids) => ids.length > 0)
                    : [[]];
            const nextCands = usePhraseCtx && span.rightWis && span.rightWis.length
                ? encodeFlankCands(index, span.rightWis, {
                    allowStartHamza: true,
                    allowEndWaqf: true,
                    maxCands: 4,
                })
                : usePhraseCtx && span.nextWi != null && span.nextWi >= 0 && span.nextWi < index.words.length
                    ? legalFormsOf(index, span.nextWi, span.nextPausedAfter ?? isAyahEndWord(index, span.nextWi), false)
                        .map(encode)
                        .filter((ids) => ids.length > 0)
                    : [[]];
            if (!prevCands.length)
                prevCands.push([]);
            if (!nextCands.length)
                nextCands.push([]);
            let prevIds = prevCands[0] ?? [];
            let nextIds = nextCands[0] ?? [];
            let bestExpIds = legal[0];
            let bestPhraseIds = [...prevIds, ...legal[0], ...nextIds];
            let bestExpNll = Infinity;
            for (const pIds of prevCands) {
                for (const ids of legal) {
                    for (const nIds of nextCands) {
                        const phr = pIds.length || nIds.length ? [...pIds, ...ids, ...nIds] : ids;
                        const nll = ctcNll(rowAt, phr, 0, t20);
                        if (nll < bestExpNll) {
                            bestExpNll = nll;
                            prevIds = pIds;
                            nextIds = nIds;
                            bestExpIds = ids;
                            bestPhraseIds = phr;
                        }
                    }
                }
            }
            const midLo = prevIds.length;
            const midHi = prevIds.length + bestExpIds.length;
            let midOps = [];
            let midHypIds = hyp;
            if (prevIds.length || nextIds.length) {
                const fullOps = editBacktrace(bestPhraseIds, hyp);
                // Reconstruct the exact middle-word hypothesis tokens aligned to `[midLo, midHi)` via DP ops
                const byPos = new Map();
                for (const op of fullOps) {
                    const list = byPos.get(op.expIdx) ?? [];
                    list.push(op);
                    byPos.set(op.expIdx, list);
                }
                midHypIds = [];
                for (let p = midLo; p < midHi; p++) {
                    const opsAt = byPos.get(p) ?? [];
                    for (const op of opsAt) {
                        if (op.op === "ins") {
                            // Ignore an insertion right at the left boundary if it echoes the last phoneme of prevIds
                            if (p === midLo && prevIds.length && op.hypId === prevIds[prevIds.length - 1])
                                continue;
                            midHypIds.push(op.hypId);
                            midOps.push({ ...op, expIdx: p - midLo });
                        }
                    }
                    const subOrDel = opsAt.find((o) => o.op === "sub" || o.op === "del");
                    if (!subOrDel) {
                        midHypIds.push(bestPhraseIds[p]);
                    }
                    else if (subOrDel.op === "sub") {
                        midHypIds.push(subOrDel.hypId);
                        midOps.push({ ...subOrDel, expIdx: p - midLo });
                    }
                    else {
                        midOps.push({ ...subOrDel, expIdx: p - midLo });
                    }
                }
                // Check insertions right after the last phoneme of the middle word (ignore if echoing first phoneme of nextIds)
                for (const op of byPos.get(midHi) ?? []) {
                    if (op.op === "ins") {
                        if (nextIds.length && op.hypId === nextIds[0])
                            continue;
                        midHypIds.push(op.hypId);
                        midOps.push({ ...op, expIdx: bestExpIds.length });
                    }
                }
            }
            else {
                midOps = editBacktrace(bestExpIds, hyp);
                midHypIds = hyp;
            }
            const midObsTokens = midHypIds.map((id) => idToChar[id] ?? "").join("");
            const hypPhrase = prevIds.length || nextIds.length ? [...prevIds, ...midHypIds, ...nextIds] : midHypIds;
            const hypNll = ctcNll(rowAt, hypPhrase, 0, t20);
            const verifierLlr = safeLlr(bestExpNll, hypNll);
            const editDist = editDistanceIds(bestExpIds, midHypIds);
            const editRatio = editDist / Math.max(1, bestExpIds.length);
            // 1. Memorization verification: `wrong_word`
            // Guard only against catastrophic alignment corruption (`editRatio <= 1.8`); never hard-zero
            // near-minimal-pair wrong words (`0.14 <= editRatio < 0.35`) when the checker already flagged them!
            const wwValid = editRatio <= 1.8;
            if (includePass || (wwValid && editRatio >= 0.35 && verifierLlr > 0)) {
                const effLlr = wwValid ? verifierLlr : 0;
                const errorHypEditRatio = Math.min(2, editDistanceIds(hypPhrase, hyp) / Math.max(1, hypPhrase.length));
                const flankFitRatio = computeFlankFit(prevIds, nextIds, hyp);
                const llrPerPhoneme = Math.max(-10, Math.min(15, effLlr / Math.max(1, bestExpIds.length)));
                const features = {
                    verifierLlr: effLlr,
                    streamLlr: wwValid ? span.streamLlr : 0,
                    holdDurationRatio: 1,
                    holdPeakProb: 1,
                    vadRecitationProb: span.vadRecitationProb,
                    vadNonSpeechProb: span.vadNonSpeechProb,
                    signalQuality,
                    verifierEditRatio: Math.min(editRatio, 2.0),
                    declaredMode: span.declaredMode,
                    errorHypEditRatio,
                    flankFitRatio,
                    llrPerPhoneme,
                };
                pushIfEmit(findings, includePass, span.kind, span.wi, "wrong_word", features, gateCfg, midObsTokens);
            }
            // 2. Phoneme-level pronunciation verification (`short_vowel`, `long_vowel`, `makharij`, `tafkheem`, `qalqalah`)
            // Guard `editRatio <= 0.67`: allows 3-phoneme words with 1 vowel swap + 1 boundary edit while blocking
            // full wrong-word substitutions.
            if (editRatio <= 0.67) {
                const streamBestExpNll = span.streamSeqNll ? span.streamSeqNll(bestExpIds) : NaN;
                const pairStreamLlrFor = (altIds) => {
                    if (span.streamSeqNll && Number.isFinite(streamBestExpNll)) {
                        const altNll = span.streamSeqNll(altIds);
                        if (Number.isFinite(altNll)) {
                            return Math.max(0, Math.min(30, streamBestExpNll - altNll));
                        }
                    }
                    return span.streamLlr;
                };
                const bestByClass = new Map();
                const recordBest = (pClass, siteLlr, pStreamLlr, expCh, hypCh, altWordIds) => {
                    const prev = bestByClass.get(pClass);
                    if (!prev || siteLlr + 0.25 * pStreamLlr > prev.siteLlr + 0.25 * prev.streamLlr) {
                        bestByClass.set(pClass, {
                            siteLlr,
                            streamLlr: pStreamLlr,
                            expCh,
                            hypCh,
                            altWordStr: altWordIds ? altWordIds.map((id) => idToChar[id] ?? "").join("") : undefined,
                        });
                    }
                };
                if (editDist >= 1 && verifierLlr > 0) {
                    for (const op of midOps) {
                        const expCh = op.expId ? (idToChar[op.expId] ?? "") : "";
                        const hypCh = op.hypId ? (idToChar[op.hypId] ?? "") : "";
                        const pClass = classifyPhonemeEdit(expCh, hypCh);
                        const altWordIds = applySingleEdit(bestExpIds, op);
                        if (altWordIds.length === 0)
                            continue;
                        const altPhraseIds = prevIds.length || nextIds.length ? [...prevIds, ...altWordIds, ...nextIds] : altWordIds;
                        let siteLlr = bestExpNll - ctcNll(rowAt, altPhraseIds, 0, t20);
                        // At ayah-final *waqf* stops, final `r/ʀ` and final `qalqalah kubra` before silence have weaker
                        // release cues and classical dual-ruling *ra* cases; apply a +2.5 nat waqf-edge margin to prevent
                        // false alarms on clean ayah-end stops without blinding real letter/vowel mistakes.
                        if (isWaqf && ayahEnd && op.expIdx >= bestExpIds.length - 1 && (pClass === "tafkheem" || pClass === "qalqalah")) {
                            siteLlr -= 2.5;
                        }
                        recordBest(pClass, siteLlr, pairStreamLlrFor(altWordIds), expCh || undefined, hypCh || undefined, altWordIds);
                    }
                }
                // Direct CTC Forward-Backward minimal-pair contrast over `{a, i, u}` (short_vowel) and
                // `{ā, ī, ū}` (long_vowel, e.g. `-ūn` vs `-īn` ayah endings) so subtle vowel swaps are always
                // scored by full CTC mass rather than 1-best greedy argmax.
                // Never score a word-final short vowel during a pausal *waqf* stop (dropping final harakah is legal).
                const svIds = ["a", "i", "u"].map((c) => charToId.get(c)).filter((id) => id !== undefined && id > 0);
                if (svIds.length === 3 && bestExpIds.length >= 2) {
                    for (let vi = 0; vi < bestExpIds.length; vi++) {
                        const expId = bestExpIds[vi];
                        if (!svIds.includes(expId))
                            continue;
                        const isFinalVowel = vi === bestExpIds.length - 1;
                        if (isWaqf && isFinalVowel)
                            continue;
                        for (const altId of svIds) {
                            if (altId === expId)
                                continue;
                            const altWordIds = bestExpIds.slice();
                            altWordIds[vi] = altId;
                            const altPhraseIds = prevIds.length || nextIds.length ? [...prevIds, ...altWordIds, ...nextIds] : altWordIds;
                            const siteLlr = bestExpNll - ctcNll(rowAt, altPhraseIds, 0, t20);
                            const pStreamLlr = pairStreamLlrFor(altWordIds);
                            if (siteLlr > 0 || (pStreamLlr >= 1.5 && siteLlr > -1.5) || (includePass && pStreamLlr >= 0.5 && siteLlr > -2.5)) {
                                recordBest("short_vowel", siteLlr, pStreamLlr, idToChar[expId], idToChar[altId], altWordIds);
                            }
                        }
                    }
                }
                const lvIds = ["ā", "ī", "ū"].map((c) => charToId.get(c)).filter((id) => id !== undefined && id > 0);
                if (lvIds.length === 3 && bestExpIds.length >= 2) {
                    for (let vi = 0; vi < bestExpIds.length; vi++) {
                        const expId = bestExpIds[vi];
                        if (!lvIds.includes(expId))
                            continue;
                        for (const altId of lvIds) {
                            if (altId === expId)
                                continue;
                            const altWordIds = bestExpIds.slice();
                            altWordIds[vi] = altId;
                            const altPhraseIds = prevIds.length || nextIds.length ? [...prevIds, ...altWordIds, ...nextIds] : altWordIds;
                            const siteLlr = bestExpNll - ctcNll(rowAt, altPhraseIds, 0, t20);
                            const pStreamLlr = pairStreamLlrFor(altWordIds);
                            if (siteLlr > 0 || (pStreamLlr >= 1.5 && siteLlr > -1.5)) {
                                recordBest("long_vowel", siteLlr, pStreamLlr, idToChar[expId], idToChar[altId], altWordIds);
                            }
                        }
                    }
                }
                const classResults = [];
                for (const [pClass, best] of bestByClass.entries()) {
                    if (!includePass && best.siteLlr <= 0 && best.streamLlr < 1.5)
                        continue;
                    const features = {
                        verifierLlr: best.siteLlr,
                        streamLlr: best.streamLlr,
                        holdDurationRatio: 1,
                        holdPeakProb: 1,
                        vadRecitationProb: span.vadRecitationProb,
                        vadNonSpeechProb: span.vadNonSpeechProb,
                        signalQuality,
                        verifierEditRatio: Math.max(editRatio, 1 / Math.max(1, bestExpIds.length)),
                        declaredMode: span.declaredMode,
                    };
                    classResults.push({
                        pClass,
                        features,
                        gate: evaluateV6Gate(pClass, features, gateCfg),
                        expectedToken: best.expCh,
                        observedToken: best.hypCh,
                        altWordStr: best.altWordStr,
                    });
                }
                // General whole-Quran lexical rule: if a confirmed written-letter swap (long vowel `ā/ī/ū`
                // or non-makharij consonant) produces a different real word attested in the Quran (e.g.
                // الظالمون → الظالمين, تعلمون → يعلمون), report it as `wrong_word` rather than a pronunciation note.
                const lexicalPromotion = !includePass
                    ? classResults.find((r) => r.gate.state === "confirmed" &&
                        isAttestedLexicalWordSwap(index, span.wi, r.pClass, r.expectedToken, r.observedToken, r.altWordStr))
                    : undefined;
                if (lexicalPromotion) {
                    findings.push({
                        kind: span.kind,
                        wi: span.wi,
                        errorClass: "wrong_word",
                        gate: lexicalPromotion.gate,
                        features: lexicalPromotion.features,
                        verifierLlr: lexicalPromotion.features.verifierLlr,
                        verifierEditRatio: lexicalPromotion.features.verifierEditRatio,
                        holdPeakProb: lexicalPromotion.features.holdPeakProb,
                        holdDurationRatio: lexicalPromotion.features.holdDurationRatio,
                        signalQuality: lexicalPromotion.features.signalQuality,
                        observedTokens: lexicalPromotion.altWordStr || midObsTokens,
                        lexicalWordSwap: true,
                        ...(lexicalPromotion.expectedToken ? { expectedToken: lexicalPromotion.expectedToken } : {}),
                        ...(lexicalPromotion.observedToken ? { observedToken: lexicalPromotion.observedToken } : {}),
                    });
                }
                else {
                    // Root-cause precedence: in Arabic phonology, *tafkheem* of r/l is conditioned by the vowel.
                    // If a root phonemic error (`short_vowel`, `long_vowel`, or `makharij`) is confirmed on the word,
                    // suppress secondary `tafkheem` on that word so e.g. `رَبِّ -> رَبَّ` reports `short_vowel`, not `tafkheem`.
                    const hasConfirmedPhonemic = classResults.some((r) => r.gate.state === "confirmed" && (r.pClass === "short_vowel" || r.pClass === "long_vowel" || r.pClass === "makharij"));
                    for (const r of classResults) {
                        if (hasConfirmedPhonemic && r.pClass === "tafkheem" && !includePass)
                            continue;
                        if (includePass || r.gate.state !== "pass") {
                            findings.push({
                                kind: span.kind,
                                wi: span.wi,
                                errorClass: r.pClass,
                                gate: r.gate,
                                features: r.features,
                                verifierLlr: r.features.verifierLlr,
                                verifierEditRatio: r.features.verifierEditRatio,
                                holdPeakProb: r.features.holdPeakProb,
                                holdDurationRatio: r.features.holdDurationRatio,
                                signalQuality: r.features.signalQuality,
                                observedTokens: r.altWordStr || midObsTokens,
                                ...(r.expectedToken ? { expectedToken: r.expectedToken } : {}),
                                ...(r.observedToken ? { observedToken: r.observedToken } : {}),
                            });
                        }
                    }
                }
            }
            // 3. Overlapping prosodic holds verification (`shadda` ch 0, `ghunna` ch 1, `madd_natural` ch 2)
            if (index.holds) {
                const w = index.words[span.wi];
                const gemSlice = index.holds.gem.slice(w.start, w.end);
                const nasalSlice = index.holds.nasal.slice(w.start, w.end);
                const maddSlice = index.holds.madd.slice(w.start, w.end);
                // In *waqf* (stopped), a word-final geminate before silence has no following vowel release, and
                // word-final cross-word *wasl* ghunna (idgham/ikhfaa into the next word) does not apply.
                const gemInterior = isWaqf ? gemSlice.slice(0, Math.max(0, gemSlice.length - 1)) : gemSlice;
                const nasalEffective = isWaqf ? nasalSlice.slice(0, Math.max(0, nasalSlice.length - 1)) : nasalSlice;
                const hasGem = gemInterior.includes("1");
                const hasNasal = nasalEffective.includes("1");
                let maxMaddClass = 0;
                for (let k = 0; k < maddSlice.length; k++) {
                    const d = maddSlice.charCodeAt(k) - 48;
                    if (d > maxMaddClass && d <= 5)
                        maxMaddClass = d;
                }
                // Restrict hold measurements to the middle word's 20 ms span inside the crop (±40 ms margin)
                const holdLo20 = usePhraseCtx ? Math.max(0, Math.floor((tgtStart - s10) / 2) - 2) : 0;
                const holdHi20 = usePhraseCtx ? Math.min(t20, Math.ceil((tgtEnd - s10) / 2) + 2) : t20;
                let peakGem = 0, sumGem = 0;
                let peakNasal = 0, sumNasal = 0;
                let peakMadd = 0, sumMadd = 0;
                for (let t = holdLo20; t < holdHi20; t++) {
                    const g = holds[t * 3 + 0];
                    const n = holds[t * 3 + 1];
                    const m = holds[t * 3 + 2];
                    if (g > peakGem)
                        peakGem = g;
                    if (n > peakNasal)
                        peakNasal = n;
                    if (m > peakMadd)
                        peakMadd = m;
                    sumGem += g;
                    sumNasal += n;
                    sumMadd += m;
                }
                if (hasGem) {
                    const holdDurationRatio = Math.min(2.0, sumGem / 7.0);
                    const features = {
                        verifierLlr: 0,
                        streamLlr: 0,
                        holdDurationRatio,
                        holdPeakProb: peakGem,
                        vadRecitationProb: span.vadRecitationProb,
                        vadNonSpeechProb: span.vadNonSpeechProb,
                        signalQuality,
                        verifierEditRatio: editRatio,
                        declaredMode: span.declaredMode,
                    };
                    pushIfEmit(findings, includePass, span.kind, span.wi, "shadda", features, gateCfg, observedTokens);
                }
                if (hasNasal) {
                    const holdDurationRatio = Math.min(2.0, sumNasal / 10.0);
                    const features = {
                        verifierLlr: 0,
                        streamLlr: 0,
                        holdDurationRatio,
                        holdPeakProb: peakNasal,
                        vadRecitationProb: span.vadRecitationProb,
                        vadNonSpeechProb: span.vadNonSpeechProb,
                        signalQuality,
                        verifierEditRatio: editRatio,
                        declaredMode: span.declaredMode,
                    };
                    pushIfEmit(findings, includePass, span.kind, span.wi, "ghunna", features, gateCfg, observedTokens);
                }
                if (maxMaddClass > 0) {
                    // Expected hold-head mass (20ms frames): calibrated so clean studio medians sit near ~0.9-1.0
                    // rather than saturating at the cap, keeping `deficit = max(0, 1 - ratio)` sensitive to shortened madds.
                    const minFrames = maxMaddClass === 4 ? 24.0 : maxMaddClass === 3 ? 18.0 : 10.0;
                    const holdDurationRatio = Math.min(2.0, sumMadd / minFrames);
                    // Also score vowel-shortening CTC LLR if the word has a long vowel token
                    let maddLlr = 0;
                    for (let pos = 0; pos < bestExpIds.length; pos++) {
                        const ch = idToChar[bestExpIds[pos]] ?? "";
                        const shortCh = LONG_TO_SHORT[ch];
                        if (!shortCh)
                            continue;
                        const shortId = charToId.get(shortCh);
                        if (!shortId)
                            continue;
                        const shortAlt = bestExpIds.slice();
                        shortAlt[pos] = shortId;
                        const shortPhrase = prevIds.length || nextIds.length ? [...prevIds, ...shortAlt, ...nextIds] : shortAlt;
                        const llr = bestExpNll - ctcNll(rowAt, shortPhrase, 0, t20);
                        if (llr > maddLlr)
                            maddLlr = llr;
                    }
                    const features = {
                        verifierLlr: maddLlr,
                        streamLlr: span.streamLlr,
                        holdDurationRatio,
                        holdPeakProb: peakMadd,
                        vadRecitationProb: span.vadRecitationProb,
                        vadNonSpeechProb: span.vadNonSpeechProb,
                        signalQuality,
                        verifierEditRatio: editRatio,
                        declaredMode: span.declaredMode,
                    };
                    pushIfEmit(findings, includePass, span.kind, span.wi, "madd_natural", features, gateCfg, observedTokens);
                }
            }
            return findings;
        },
        release: () => backend.release(),
    };
}
Object.defineProperties(__e, { "createV6Verifier": { enumerable: true, configurable: true, get: () => createV6Verifier } });
return __e;
})();
export const createEngine = m0.createEngine, MODEL_REGISTRY = m41.MODEL_REGISTRY, ortBackend = m43.ortBackend, createV6Verifier = m44.createV6Verifier, loadReferenceIndex = m3.loadReferenceIndex;
