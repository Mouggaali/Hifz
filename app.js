'use strict';
(() => {
  /* ---------- Bronnen ---------- */
  const API = 'https://api.alquran.cloud/v1';
  const AUDIO = 'https://cdn.islamic.network/quran/audio/128/';
  const $ = s => document.querySelector(s);
  const AR_DIGITS = '٠١٢٣٤٥٦٧٨٩';
  const arNum = n => String(n).replace(/\d/g, d => AR_DIGITS[d]);
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

  /* ---------- Opslag (alleen in deze browser) ---------- */
  const store = {
    get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch { return false; } },
    del(k) { try { localStorage.removeItem(k); } catch { /* niets */ } }
  };

  /* ---------- Arabische tekst vergelijken ---------- */
  // Verwijdert tashkeel, Koranische tekens en tatweel, en maakt varianten van letters gelijk.
  const MARKS = /[ؐ-ًؚ-ٰٟۖ-ۭـ࣓-ࣿ﻿]/g;
  function norm(s) {
    return s.replace(MARKS, '')
      .replace(/[إأآٱ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه')
      .replace(/ؤ/g, 'و').replace(/ئ/g, 'ي').replace(/ء/g, '')
      .replace(/[^ء-ي]/g, '');
  }
  function lev(a, b) {
    if (a === b) return 0;
    const m = a.length, n = b.length;
    if (!m) return n; if (!n) return m;
    let prev = Array.from({ length: n + 1 }, (_, j) => j);
    for (let i = 1; i <= m; i++) {
      const cur = [i];
      for (let j = 1; j <= n; j++) {
        cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      }
      prev = cur;
    }
    return prev[n];
  }
  function close(a, b) {
    if (a === b) return true;
    const L = Math.max(a.length, b.length);
    if (L <= 2) return false;
    const d = lev(a, b);
    return L <= 4 ? d <= 1 : d / L <= 0.3;
  }
  // De Uthmani-spelling laat vaak een alif weg (ٱلْكِتَٰبُ ↔ الكتاب), dus vergelijk ook zonder alif.
  const noAlef = s => s.length > 2 ? s[0] + s.slice(1).replace(/ا/g, '') : s;
  const same = (a, b) => !!a && !!b && (close(a, b) || close(noAlef(a), noAlef(b)));

  const BISM = ['بسم', 'الله', 'الرحمن', 'الرحيم'];
  const ISTIADHA = ['اعوذ', 'بالله', 'من', 'الشيطان', 'الرجيم'];
  const SADAQ = ['صدق', 'الله', 'العظيم'];

  function tokenize(text) {
    const out = [];
    for (const t of text.split(/\s+/)) {
      if (!t) continue;
      const n = norm(t);
      if (!n) { if (out.length) out[out.length - 1].mark = ((out[out.length - 1].mark || '') + ' ' + t).trim(); continue; }
      out.push({ d: t, n });
    }
    return out;
  }

  /* ---------- Gegevens ophalen ---------- */
  async function getJSON(url) {
    const r = await fetch(url);
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json();
    if (j.code !== 200) throw new Error(j.status || 'API-fout');
    return j.data;
  }
  async function loadSurahList() {
    const cached = store.get('hifz:surahs');
    if (cached && cached.length === 114) return cached;
    const d = await getJSON(API + '/surah');
    const l = d.map(s => ({ n: s.number, ar: s.name, en: s.englishName, tr: s.englishNameTranslation, count: s.numberOfAyahs }));
    store.set('hifz:surahs', l);
    return l;
  }
  async function loadSurahText(n) {
    const key = 'hifz:text:' + n;
    const hit = store.get(key);
    if (hit) return hit;
    const d = await getJSON(`${API}/surah/${n}/quran-uthmani`);
    const ayat = d.ayahs.map(a => ({ num: a.numberInSurah, g: a.number, t: a.text.replace(/﻿/g, '') }));
    // Bewaar maximaal 6 surahs, zodat er altijd ruimte blijft voor je voortgang.
    const lru = store.get('hifz:lru', []).filter(x => x !== n);
    lru.push(n);
    while (lru.length > 6) store.del('hifz:text:' + lru.shift());
    store.set('hifz:lru', lru);
    store.set(key, ayat);
    return ayat;
  }

  /* ---------- Toestand ---------- */
  const settings = Object.assign(
    { surah: 1, from: 1, to: 7, vis: 'visible', reciter: 'ar.alafasy', repeat: '1', speed: '1', loop: false, lang: 'ar-SA', goal: 10, engine: 'google' },
    store.get('hifz:settings', {})
  );
  const saveSettings = () => store.set('hifz:settings', settings);

  const S = {
    list: [], surah: null, ayat: [], from: 1, to: 7,
    words: [],   // { d, n, ai, el, peek }
    ayahs: [],   // { num, g, start, end, el, done, peeks }
    status: [],  // 'pending' | 'ok' | 'err' | 'hint'
    p: 0, mism: 0, finished: false, listening: false
  };

  /* ---------- Opbouwen van de tekst ---------- */
  function setStatus(msg, isError) {
    $('#mushaf').innerHTML = '';
    const d = document.createElement('div');
    d.className = 'status' + (isError ? ' error' : '');
    d.textContent = msg;
    $('#mushaf').appendChild(d);
  }

  function build() {
    const m = $('#mushaf');
    m.innerHTML = '';
    S.words = []; S.ayahs = [];
    const sn = S.surah.n;
    const hasBism = sn !== 1 && sn !== 9;
    if (S.from === 1 && hasBism) {
      const b = document.createElement('div');
      b.className = 'bismillah';
      b.textContent = 'بِسْمِ ٱللَّهِ ٱلرَّحْمَٰنِ ٱلرَّحِيمِ';
      m.appendChild(b);
    }
    for (const a of S.ayat) {
      if (a.num < S.from || a.num > S.to) continue;
      let toks = tokenize(a.t);
      if (a.num === 1 && hasBism && toks.length > 4 && BISM.every((b, i) => toks[i].n === b)) toks = toks.slice(4);
      const span = document.createElement('span');
      span.className = 'ayah';
      const ai = S.ayahs.length;
      const A = { num: a.num, g: a.g, start: S.words.length, end: 0, el: span, done: false, peeks: 0 };
      for (const t of toks) {
        const w = document.createElement('span');
        w.className = 'w';
        w.textContent = t.d;
        w.dataset.i = S.words.length;
        span.appendChild(w);
        if (t.mark) {
          span.appendChild(document.createTextNode(' '));
          const mk = document.createElement('span');
          mk.className = 'mk';
          mk.textContent = t.mark;
          span.appendChild(mk);
        }
        span.appendChild(document.createTextNode(' '));
        S.words.push({ d: t.d, n: t.n, ai, el: w, peek: false });
      }
      A.end = S.words.length;
      const end = document.createElement('button');
      end.type = 'button';
      end.className = 'ayah-end';
      end.textContent = arNum(a.num);
      end.title = `Ayah ${a.num}: begin hier`;
      end.dataset.ai = ai;
      span.appendChild(end);
      m.appendChild(span);
      m.appendChild(document.createTextNode(' '));
      S.ayahs.push(A);
    }
    S.status = S.words.map(() => 'pending');
    S.p = 0; S.mism = 0; S.finished = false;
    render();
  }

  let lastScrolled = -1;
  const effVis = () => S.visOverride || settings.vis;
  function render(st = S.status, p = S.p, tent = null) {
    const vis = effVis();
    for (let i = 0; i < S.words.length; i++) {
      const w = S.words[i], s = st[i];
      let cls = 'w';
      if (s !== 'pending') cls += ' ' + s;
      if (tent && tent[i]) cls += ' tent';
      const hidden = s === 'pending' && !w.peek &&
        (vis === 'hidden' || (vis === 'hints' && i !== S.ayahs[w.ai].start));
      if (hidden) cls += ' hid';
      if (i === p && !S.finished) cls += ' cur';
      w.el.className = cls;
    }
    if (S.listening && p !== lastScrolled && S.words[p]) {
      lastScrolled = p;
      S.words[p].el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  }

  /* ---------- Uitlijnen van wat je zegt met de tekst ---------- */
  function align(words, st, p, mism, commit) {
    const E = S.words, N = E.length;
    let i = 0;
    while (i < words.length && p < N) {
      const w = words[i];
      // 1. het verwachte woord
      if (same(w, E[p].n)) { st[p] = 'ok'; p++; i++; mism = 0; continue; }
      // 2. de herkenning knipte één woord in tweeën
      if (i + 1 < words.length && same(w + words[i + 1], E[p].n)) { st[p] = 'ok'; p++; i += 2; mism = 0; continue; }
      // 3. de herkenning plakte twee woorden aan elkaar
      if (p + 1 < N && same(w, E[p].n + E[p + 1].n)) { st[p] = st[p + 1] = 'ok'; p += 2; i++; mism = 0; continue; }
      // 4. herhaling van het vorige woord: negeren
      if (p > 0 && same(w, E[p - 1].n)) { i++; continue; }
      // 5. woorden overgeslagen of verkeerd gezegd
      let k = 0;
      if (w.length >= 3) {
        for (let j = 1; j <= 3 && p + j < N; j++) {
          if (same(w, E[p + j].n)) {
            const confirmed = j === 1 || (i + 1 < words.length && p + j + 1 < N && same(words[i + 1], E[p + j + 1].n));
            if (confirmed) k = j;
            break;
          }
        }
      }
      if (k) {
        for (let j = 0; j < k; j++) st[p + j] = 'err';
        st[p + k] = 'ok'; p += k + 1; i++; mism = 0; continue;
      }
      // 6. onbekend woord
      i++;
      if (commit && ++mism >= 3) { st[p] = 'err'; p++; mism = 0; }
    }
    return { p, mism };
  }

  function removeSeq(w, seq) {
    for (let i = 0; i + seq.length <= w.length; i++) {
      if (seq.every((x, j) => same(x, w[i + j]))) { w.splice(i, seq.length); i--; }
    }
  }
  function cleanWords(t) {
    const w = t.split(/\s+/).map(norm).filter(Boolean);
    removeSeq(w, ISTIADHA);
    removeSeq(w, SADAQ);
    const next = S.words[S.p];
    if (!(next && next.n === 'بسم')) removeSeq(w, BISM);
    return w;
  }

  let heardFinal = '';
  function showHeard(final, interim) {
    if (final) heardFinal = (heardFinal + ' ' + final).trim().split(/\s+/).slice(-14).join(' ');
    const h = $('#heard');
    h.innerHTML = '';
    if (!heardFinal && !interim) {
      const loadingModel = isModel() && M.state === 'loading';
      const msg = !S.listening ? 'Wat de app hoort verschijnt hier.'
        : loadingModel ? ($('#modelStatus').textContent || 'Tarteel-model laden…') + ' Even geduld, daarna kun je beginnen.'
        : 'Ik luister… begin met reciteren.';
      h.innerHTML = '<span class="ph" dir="ltr"></span>';
      h.firstChild.textContent = msg;
    } else {
      h.appendChild(document.createTextNode(heardFinal + ' '));
      if (interim) { const s = document.createElement('span'); s.className = 'int'; s.textContent = interim; h.appendChild(s); }
    }
    updateProcessing();
  }

  function commit(t) {
    if (!S.words.length || S.finished) return;
    showHeard(t, '');
    const r = align(cleanWords(t), S.status, S.p, S.mism, true);
    S.p = r.p; S.mism = r.mism;
    afterProgress();
    render();
  }
  function preview(t) {
    if (!S.words.length || S.finished) return;
    showHeard('', t.trim());
    if (!t.trim()) { render(); return; }
    const st = S.status.slice();
    const r = align(cleanWords(t), st, S.p, 0, false);
    render(st, r.p, st.map((s, i) => s !== S.status[i]));
  }
  function afterProgress() {
    S.ayahs.forEach((a, ai) => { if (!a.done && S.p >= a.end) { a.done = true; recordAyah(ai); } });
    if (S.p >= S.words.length && S.words.length) finish();
  }

  function hint() {
    if (S.finished || S.p >= S.words.length) return;
    S.status[S.p] = 'hint'; S.p++; S.mism = 0;
    afterProgress(); render();
  }
  function startAt(ai) {
    const a = S.ayahs[ai];
    if (!a) return;
    for (let i = a.start; i < S.words.length; i++) S.status[i] = 'pending';
    for (let j = ai; j < S.ayahs.length; j++) { S.ayahs[j].done = false; S.ayahs[j].peeks = 0; }
    S.p = a.start; S.mism = 0; S.finished = false;
    heardFinal = ''; showHeard('', '');
    render();
  }
  const reset = () => startAt(0);

  /* ---------- Voortgang ---------- */
  const dkey = d => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  const today = () => dkey(new Date());
  const getProgress = () => store.get('hifz:progress', { days: {}, ayat: {} });

  function recordAyah(ai) {
    const a = S.ayahs[ai];
    const st = S.status.slice(a.start, a.end);
    const err = st.filter(s => s === 'err').length;
    const hints = st.filter(s => s === 'hint').length + a.peeks;
    const perfect = err + hints === 0;
    const P = getProgress();
    const key = S.surah.n + ':' + a.num;
    const r = P.ayat[key] || { c: 0, e: 0, le: 0, m: 0 };
    r.c++; r.e += err; r.le = err + hints; r.l = today();
    const hidden = effVis() === 'hidden';
    if (hidden && perfect) r.m = 1; else if (!perfect) r.m = 0;
    // Alleen opzeggen uit het hoofd telt mee voor het herhaalschema.
    if (hidden) srsUpdate(r, err, hints);
    P.ayat[key] = r;
    const d = P.days[today()] || { a: 0, w: 0, e: 0 };
    d.a++; d.w += st.length; d.e += err;
    P.days[today()] = d;
    store.set('hifz:progress', P);
    a.result = { err, hints };
    renderStats();
    if (G) return; // de leermodus geeft zelf feedback per stap
    if (perfect) toast(`Ayah ${a.num} foutloos ✓`);
    else toast(`Ayah ${a.num}: ${err} fout${err === 1 ? '' : 'en'}${hints ? `, ${hints} hint${hints === 1 ? '' : 's'}` : ''}`, 'warn');
  }

  function streak(days) {
    const d = new Date();
    if (!(days[dkey(d)] && days[dkey(d)].a)) d.setDate(d.getDate() - 1);
    let n = 0;
    while (days[dkey(d)] && days[dkey(d)].a) { n++; d.setDate(d.getDate() - 1); }
    return n;
  }

  /* ---------- Herhaalschema (spaced repetition) ---------- */
  // Per ayah: learned, int (dagen tot volgende herhaling), ease (groeifactor), due (datum), lr (laatst herhaald).
  const addDays = n => { const d = new Date(); d.setDate(d.getDate() + n); return dkey(d); };
  function srsUpdate(r, err, hints) {
    const t = today();
    const q = err + hints === 0 ? 2 : err + hints <= 1 ? 1 : 0; // 2 = foutloos, 1 = bijna, 0 = moeilijk
    if (!r.learned) {
      Object.assign(r, { learned: 1, since: t, int: 1, ease: q === 0 ? 2.1 : 2.3, lr: t, due: addDays(1) });
      return;
    }
    if (q === 0) { r.int = 1; r.ease = Math.max(1.3, r.ease - 0.2); }
    else if (r.lr !== t) { // vaker op dezelfde dag herhalen verlengt de pauze niet nog eens
      if (q === 2) { r.int = Math.max(r.int + 1, Math.round(r.int * r.ease)); r.ease = Math.min(3, r.ease + 0.05); }
      else { r.int = Math.max(1, Math.round(r.int * 1.2)); r.ease = Math.max(1.3, r.ease - 0.15); }
    }
    r.int = Math.min(r.int, 180);
    r.lr = t;
    r.due = addDays(r.int);
  }

  // Ayat die je al kent toevoegen, verspreid over de komende week zodat niet alles morgen terugkomt.
  function markKnown(n, from, to) {
    const P = getProgress();
    let added = 0;
    for (let a = from; a <= to; a++) {
      const key = n + ':' + a;
      const r = P.ayat[key] || { c: 0, e: 0, le: 0, m: 0 };
      if (r.learned) continue;
      Object.assign(r, { learned: 1, since: today(), int: 3, ease: 2.5, lr: today(), due: addDays(1 + (added % 7)) });
      P.ayat[key] = r; added++;
    }
    store.set('hifz:progress', P);
    renderStats();
    toast(added ? `${added} ayat toegevoegd aan je herhaalschema` : 'Deze ayat staan al in je herhaalschema');
  }

  // Ayat die vandaag herhaald moeten worden, samengevoegd tot aaneengesloten stukken.
  function dueRuns() {
    const P = getProgress(), t = today(), due = [];
    for (const [k, r] of Object.entries(P.ayat)) {
      if (r.learned && r.due <= t) { const [s, a] = k.split(':').map(Number); due.push({ s, a, kind: r.int < 7 ? 'sabqi' : 'manzil' }); }
    }
    due.sort((x, y) => x.s - y.s || x.a - y.a);
    const runs = [];
    for (const d of due) {
      const last = runs[runs.length - 1];
      if (last && last.s === d.s && last.to === d.a - 1 && last.kind === d.kind && last.to - last.from < 9) last.to = d.a;
      else runs.push({ s: d.s, from: d.a, to: d.a, kind: d.kind });
    }
    return runs;
  }

  function newRange() {
    const p = settings.plan;
    if (!p || p.done) return null;
    const meta = S.list[p.surah - 1];
    if (!meta) return null;
    return { s: p.surah, from: p.ayah, to: Math.min(meta.count, p.ayah + p.perDay - 1) };
  }
  function advancePlan(to) {
    const p = settings.plan;
    if (!p) return;
    const meta = S.list[p.surah - 1];
    if (to < meta.count) p.ayah = to + 1;
    else {
      const next = p.surah + (p.dir === 'down' ? -1 : 1);
      if (next < 1 || next > 114) p.done = true;
      else { p.surah = next; p.ayah = 1; }
    }
    saveSettings();
  }

  const rangeName = (s, from, to) => `${S.list[s - 1] ? S.list[s - 1].en : 'Surah ' + s} ${from === to ? from : from + '–' + to}`;

  function planButton(label, sub, onClick) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'plan-item';
    b.innerHTML = '<span class="pi-t"></span><span class="pi-s"></span>';
    b.firstChild.textContent = label;
    b.lastChild.textContent = sub;
    b.onclick = onClick;
    return b;
  }

  function renderPlan() {
    if (!S.list.length) return;
    const P = getProgress();
    const t = P.days[today()] || {};
    // Nieuw
    const box = $('#planNew');
    box.innerHTML = '';
    const nr = newRange();
    if (!settings.plan) {
      box.appendChild(planButton('Maak je plan', 'Kies waar je begint en hoeveel ayat per dag', openPlanDialog));
    } else if (!nr) {
      box.innerHTML = '<p class="note">Je plan is helemaal af. Mashallah!</p>';
    } else {
      const doneToday = (t.n || 0) >= settings.plan.perDay;
      const cnt = nr.to - nr.from + 1;
      box.appendChild(planButton(rangeName(nr.s, nr.from, nr.to),
        doneToday ? `Klaar voor vandaag ✓ · toch verder` : `${cnt} nieuwe ayat · stap voor stap leren`,
        () => startGuide(nr.s, nr.from, nr.to, true)));
      if (doneToday) box.firstChild.classList.add('done');
    }
    // Herhalen
    const runs = dueRuns();
    for (const kind of ['sabqi', 'manzil']) {
      const ul = $(kind === 'sabqi' ? '#planSabqi' : '#planManzil');
      ul.innerHTML = '';
      const list = runs.filter(r => r.kind === kind);
      if (!list.length) { ul.innerHTML = '<li class="empty">Niets te herhalen ✓</li>'; continue; }
      for (const r of list) {
        const li = document.createElement('li');
        const n = r.to - r.from + 1;
        li.appendChild(planButton(rangeName(r.s, r.from, r.to), `${n} ayah${n === 1 ? '' : 's'} · uit je hoofd opzeggen`, () => {
          setVis('hidden');
          loadRange(r.s, r.from, r.to);
        }));
        ul.appendChild(li);
      }
    }
    const total = Object.values(P.ayat).filter(r => r.learned).length;
    $('#planTotal').textContent = total ? `${total} ayat in je herhaalschema` : '';
  }

  function openPlanDialog() {
    const p = settings.plan || { surah: settings.surah, ayah: 1, perDay: 3, dir: 'up' };
    const sel = $('#planSurah');
    if (!sel.options.length) for (const s of S.list) { const o = document.createElement('option'); o.value = s.n; o.textContent = `${s.n}. ${s.en}`; sel.appendChild(o); }
    sel.value = p.surah; $('#planAyah').value = p.ayah; $('#planPer').value = p.perDay; $('#planDir').value = p.dir;
    $('#planDlg').showModal();
  }
  function savePlan() {
    const s = clamp(+$('#planSurah').value || 1, 1, 114);
    const meta = S.list[s - 1];
    settings.plan = {
      surah: s,
      ayah: clamp(+$('#planAyah').value || 1, 1, meta.count),
      perDay: clamp(+$('#planPer').value || 3, 1, 20),
      dir: $('#planDir').value === 'down' ? 'down' : 'up'
    };
    saveSettings();
    $('#planDlg').close();
    renderPlan();
    toast('Je plan is opgeslagen');
  }

  /* ---------- Leermodus: stap voor stap ---------- */
  let G = null; // { s, from, to, steps, i, tries, isPlan }
  function buildSteps(from, to) {
    const st = [];
    for (let a = from; a <= to; a++) {
      st.push({ t: 'listen', from: a, to: a, times: 3, label: `Luister 3× naar ayah ${a}` });
      st.push({ t: 'recite', from: a, to: a, vis: 'visible', max: 2, label: `Reciteer ayah ${a} terwijl je meeleest` });
      st.push({ t: 'recite', from: a, to: a, vis: 'hints', max: 1, label: `Reciteer ayah ${a} met alleen het eerste woord` });
      st.push({ t: 'recite', from: a, to: a, vis: 'hidden', max: 1, label: `Reciteer ayah ${a} uit je hoofd` });
      if (a > from) st.push({ t: 'recite', from, to: a, vis: 'hidden', max: a - from + 1, label: `Reciteer ayah ${from} t/m ${a} achter elkaar uit je hoofd` });
    }
    return st;
  }
  function startGuide(s, from, to, isPlan) {
    G = { s, from, to, steps: buildSteps(from, to), i: 0, tries: 0, isPlan: !!isPlan };
    runStep();
  }
  async function runStep() {
    if (!G) return;
    const g = G, step = g.steps[g.i];
    renderGuide();
    await loadRange(g.s, step.from, step.to, true);
    if (G !== g) return;
    S.visOverride = step.t === 'listen' ? 'visible' : step.vis;
    render();
    if (step.t === 'listen') startAudio(0, step.times);
    else startListening();
  }
  function guideNext() {
    if (!G) return;
    stopListening(); stopAudio();
    G.i++; G.tries = 0;
    if (G.i >= G.steps.length) guideDone();
    else runStep();
  }
  function guideStepFinished() {
    const g = G, step = g.steps[g.i], idx = g.i;
    const err = S.status.filter(s => s === 'err').length;
    const hints = S.status.filter(s => s === 'hint').length + S.ayahs.reduce((t, a) => t + a.peeks, 0);
    const score = err + (step.vis === 'visible' ? 0 : hints);
    if (score <= step.max) {
      toast(err + hints === 0 ? 'Foutloos! Volgende stap.' : 'Goed zo! Volgende stap.');
      setTimeout(() => { if (G === g && g.i === idx) guideNext(); }, 1200);
    } else {
      g.tries++;
      toast(g.tries >= 3 ? 'Nog niet goed. Probeer opnieuw, of kies Overslaan.' : 'Nog niet helemaal. Probeer het nog een keer.', 'warn');
      setTimeout(() => { if (G === g && g.i === idx) { reset(); startListening(); } }, 1500);
    }
    renderGuide();
  }
  function guideDone() {
    const g = G;
    endGuide();
    const cnt = g.to - g.from + 1;
    const P = getProgress();
    const d = P.days[today()] || { a: 0, w: 0, e: 0 };
    d.n = (d.n || 0) + cnt;
    P.days[today()] = d;
    store.set('hifz:progress', P);
    if (g.isPlan) advancePlan(g.to);
    loadRange(g.s, g.from, g.to);
    showDialog('Goed gedaan!',
      [[cnt, cnt === 1 ? 'ayah geleerd' : 'ayat geleerd'], [g.steps.length, 'stappen'], ['morgen', 'eerste herhaling']],
      [`Je hebt ${rangeName(g.s, g.from, g.to)} geleerd. Ze staan nu in je herhaalschema.`],
      [{ label: 'Sluiten', primary: true, fn: () => {} }]);
  }
  function endGuide() {
    G = null;
    S.visOverride = null;
    renderGuide();
    render();
  }
  function renderGuide() {
    const el = $('#guide');
    if (!G) { el.hidden = true; return; }
    el.hidden = false;
    const step = G.steps[G.i];
    $('#gStep').textContent = `Stap ${G.i + 1} van ${G.steps.length} · ${rangeName(G.s, G.from, G.to)}`;
    $('#gTitle').textContent = step.label;
    $('#gHint').textContent = step.t === 'listen'
      ? 'Luister goed en lees mee. De volgende stap begint vanzelf.'
      : `De microfoon gaat vanzelf aan. Maximaal ${step.max} fout${step.max === 1 ? '' : 'en'} om door te gaan.${G.tries ? ` Poging ${G.tries + 1}.` : ''}`;
    $('#gBar').style.width = (100 * G.i / G.steps.length) + '%';
  }

  /* ---------- Back-up ---------- */
  const isDay = k => typeof k === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(k);
  const isAyahKey = k => /^\d{1,3}:\d{1,3}$/.test(k);
  const daysSince = k => Math.round((new Date(today()) - new Date(k)) / 864e5);
  const fmtDay = k => k.split('-').reverse().join('-');

  function exportBackup() {
    const data = { app: 'hifz-trainer', version: 1, exportedAt: new Date().toISOString(), progress: getProgress(), settings };
    const blob = new Blob([JSON.stringify(data, null, 1)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `hifz-backup-${today()}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    store.set('hifz:lastBackup', today());
    renderBackup();
    toast('Back-up gedownload. Bewaar het bestand op een veilige plek.');
  }

  // Neemt alleen bekende velden over, zodat een kapot of vreemd bestand niets kan verstoren.
  function cleanRecord(r) {
    if (!r || typeof r !== 'object') return null;
    const o = {};
    for (const k of ['c', 'e', 'le', 'm', 'int', 'ease', 'learned']) if (Number.isFinite(r[k])) o[k] = r[k];
    for (const k of ['l', 'lr', 'due', 'since']) if (isDay(r[k])) o[k] = r[k];
    return o;
  }
  // Samenvoegen: per ayah wint de versie die het laatst is geoefend; per dag de hoogste aantallen.
  function mergeProgress(cur, inc) {
    let ayat = 0;
    const last = x => (x && (x.lr || x.l)) || '';
    for (const [k, r] of Object.entries(inc.ayat || {})) {
      if (!isAyahKey(k)) continue;
      const c = cleanRecord(r);
      if (!c) continue;
      const mine = cur.ayat[k];
      if (!mine || last(c) > last(mine) || (last(c) === last(mine) && (c.c || 0) > (mine.c || 0))) { cur.ayat[k] = c; ayat++; }
    }
    for (const [k, v] of Object.entries(inc.days || {})) {
      if (!isDay(k) || !v || typeof v !== 'object') continue;
      const m = cur.days[k] || {}, o = {};
      for (const f of ['a', 'w', 'e', 'n']) { const x = Math.max(+m[f] || 0, +v[f] || 0); if (x) o[f] = x; }
      cur.days[k] = o;
    }
    return ayat;
  }
  function validPlan(p) {
    return p && typeof p === 'object' && Number.isInteger(p.surah) && p.surah >= 1 && p.surah <= 114 &&
      Number.isInteger(p.ayah) && p.ayah >= 1 && Number.isInteger(p.perDay) && p.perDay >= 1 && p.perDay <= 20;
  }
  async function importBackup(file) {
    let data;
    try { data = JSON.parse(await file.text()); }
    catch { toast('Dit bestand kan ik niet lezen.', 'warn'); return; }
    if (!data || data.app !== 'hifz-trainer' || !data.progress || typeof data.progress !== 'object') {
      toast('Dit is geen back-up van de Hifz-trainer.', 'warn'); return;
    }
    const cur = getProgress();
    const n = mergeProgress(cur, data.progress);
    if (!store.set('hifz:progress', cur)) { toast('Opslaan is mislukt.', 'warn'); return; }
    const s = data.settings || {};
    // Plan uit de back-up overnemen als hier nog geen plan is (bijv. op een nieuwe computer).
    if (!settings.plan && validPlan(s.plan)) settings.plan = { surah: s.plan.surah, ayah: s.plan.ayah, perDay: s.plan.perDay, dir: s.plan.dir === 'down' ? 'down' : 'up', done: !!s.plan.done };
    if (Number.isFinite(s.goal) && s.goal >= 1 && s.goal <= 1000) settings.goal = s.goal;
    saveSettings();
    $('#goal').value = settings.goal;
    store.set('hifz:lastBackup', today());
    renderStats();
    toast(`Back-up teruggezet: ${n} ayat bijgewerkt.`);
  }

  function renderBackup() {
    const last = store.get('hifz:lastBackup', '');
    const learned = Object.values(getProgress().ayat).filter(r => r.learned).length;
    const el = $('#bkInfo');
    const old = last ? daysSince(last) : Infinity;
    el.textContent = !last
      ? (learned ? 'Je hebt nog nooit een back-up gemaakt. Je voortgang staat alleen in deze browser.' : 'Je voortgang staat alleen in deze browser. Maak af en toe een back-up.')
      : `Laatste back-up: ${old === 0 ? 'vandaag' : old === 1 ? 'gisteren' : fmtDay(last) + ` (${old} dagen geleden)`}.`;
    el.classList.toggle('warn', learned > 0 && old > 7);
    return { learned, old };
  }
  function backupReminder() {
    const { learned, old } = renderBackup();
    if (learned > 0 && old > 7 && store.get('hifz:remindedOn', '') !== today()) {
      store.set('hifz:remindedOn', today());
      toast(`Tijd voor een back-up: ${learned} ayat in je schema. Klik rechts onderaan op Downloaden.`, 'warn');
    }
  }

  function renderStats() {
    const P = getProgress();
    const t = P.days[today()] || { a: 0, w: 0, e: 0 };
    const goal = Math.max(1, +settings.goal || 10);
    $('#goalNum').textContent = t.a;
    $('#goalOf').textContent = `van ${goal} ayat`;
    $('#ringFg').style.strokeDashoffset = 326.73 * (1 - Math.min(1, t.a / goal));
    $('#streak').textContent = streak(P.days);
    $('#acc').textContent = t.w ? Math.round(100 * (1 - t.e / t.w)) + '%' : '–';
    if (S.surah) {
      let m = 0;
      for (let i = 1; i <= S.surah.count; i++) if ((P.ayat[S.surah.n + ':' + i] || {}).m) m++;
      $('#spName').textContent = S.surah.en;
      $('#spVal').textContent = `${m}/${S.surah.count}`;
      $('#spBar').style.width = (100 * m / S.surah.count) + '%';
    }
    const weak = Object.entries(P.ayat).filter(([, r]) => r.le > 0)
      .sort((x, y) => (y[1].e / y[1].c) - (x[1].e / x[1].c) || y[1].le - x[1].le).slice(0, 5);
    renderPlan();
    renderBackup();
    const ul = $('#weak');
    ul.innerHTML = '';
    if (!weak.length) { ul.innerHTML = '<li class="empty">Nog niets. Fouten die je maakt komen hier te staan.</li>'; return; }
    for (const [key, r] of weak) {
      const [s, n] = key.split(':').map(Number);
      const meta = S.list[s - 1];
      const li = document.createElement('li');
      const b = document.createElement('button');
      b.type = 'button';
      b.innerHTML = `<span></span><span class="cnt"></span>`;
      b.firstChild.textContent = `${meta ? meta.en : 'Surah ' + s} ${s}:${n}`;
      b.lastChild.textContent = `${r.le} laatst`;
      b.title = `${r.c}× gereciteerd, ${r.e} fouten in totaal`;
      b.onclick = () => loadRange(s, n, n);
      li.appendChild(b); ul.appendChild(li);
    }
  }

  // lines: tekst (string) of { l, v, cls } voor een regel met label en waarde
  function showDialog(title, kpis, lines, actions) {
    $('#sumTitle').textContent = title;
    $('#sumKpis').innerHTML = '';
    for (const [v, l] of kpis) {
      const d = document.createElement('div');
      d.innerHTML = '<strong></strong><span></span>';
      d.firstChild.textContent = v; d.lastChild.textContent = l;
      $('#sumKpis').appendChild(d);
    }
    const ul = $('#sumList');
    ul.innerHTML = '';
    for (const x of lines) {
      const li = document.createElement('li');
      if (typeof x === 'string') { li.className = 'txt'; li.textContent = x; }
      else {
        li.innerHTML = '<span></span><span></span>';
        li.firstChild.textContent = x.l;
        li.lastChild.textContent = x.v;
        li.lastChild.className = x.cls || '';
      }
      ul.appendChild(li);
    }
    const act = $('#sumActions');
    act.innerHTML = '';
    for (const a of actions) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'btn' + (a.primary ? ' primary' : '');
      b.textContent = a.label;
      b.onclick = () => { $('#summary').close(); a.fn(); };
      act.appendChild(b);
    }
    const dlg = $('#summary');
    if (typeof dlg.showModal === 'function' && !dlg.open) dlg.showModal();
  }

  function finish() {
    S.finished = true;
    stopListening();
    render();
    if (G) { guideStepFinished(); return; }
    const words = S.words.length;
    const err = S.status.filter(s => s === 'err').length;
    const hints = S.status.filter(s => s === 'hint').length + S.ayahs.reduce((t, a) => t + a.peeks, 0);
    const lines = S.ayahs.map(a => {
      const r = a.result || { err: 0, hints: 0 };
      const ok = !r.err && !r.hints;
      return { l: `Ayah ${a.num}`, cls: ok ? 'good' : 'bad',
        v: ok ? 'foutloos' : `${r.err} fout${r.err === 1 ? '' : 'en'}${r.hints ? `, ${r.hints} hint${r.hints === 1 ? '' : 's'}` : ''}` };
    });
    if (effVis() === 'hidden') {
      const P = getProgress();
      const r = P.ayat[S.surah.n + ':' + S.ayahs[S.ayahs.length - 1].num];
      if (r && r.due) lines.push(`Volgende herhaling: ${r.due === addDays(1) ? 'morgen' : 'over ' + r.int + ' dagen'}.`);
    }
    const atEnd = S.to >= S.surah.count;
    const size = S.to - S.from + 1;
    const next = () => {
      if (!atEnd) loadRange(S.surah.n, S.to + 1, Math.min(S.surah.count, S.to + size));
      else if (S.surah.n < 114) { const nx = S.list[S.surah.n]; loadRange(nx.n, 1, Math.min(nx.count, 7)); }
    };
    showDialog('Reeks afgerond',
      [[Math.round(100 * (1 - err / words)) + '%', 'nauwkeurig'], [err, 'fouten'], [hints, 'hints']],
      lines,
      [
        { label: 'Opnieuw', fn: reset },
        { label: 'Opnieuw, verborgen', fn: () => { setVis('hidden'); reset(); } },
        { label: atEnd ? (S.surah.n < 114 ? 'Volgende surah' : 'Sluiten') : 'Volgende ayat', primary: true, fn: next }
      ]);
  }

  /* ---------- Spraakherkenning ---------- */
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  let rec = null, nextFinal = 0;

  function startListening() {
    if (isModel()) { startModelListening(); return; }
    if (!SR) { toast('Spraakherkenning van Google werkt in deze browser niet. Gebruik Chrome of Edge, of kies bij Herkenning het Tarteel-model.', 'warn'); return; }
    if (!S.words.length) return;
    if (S.finished) reset();
    stopAudio();
    if (rec) { rec.onend = rec.onresult = rec.onerror = null; try { rec.abort(); } catch { /* niets */ } }
    rec = new SR();
    rec.lang = settings.lang;
    rec.continuous = true;
    rec.interimResults = true;
    rec.maxAlternatives = 1;
    nextFinal = 0;
    rec.onresult = e => {
      let interim = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i];
        if (r.isFinal) { if (i >= nextFinal) { nextFinal = i + 1; commit(r[0].transcript); } }
        else interim += r[0].transcript + ' ';
      }
      if (S.listening) preview(interim);
    };
    rec.onerror = e => {
      if (e.error === 'no-speech' || e.error === 'aborted') return;
      if (e.error === 'not-allowed' || e.error === 'service-not-allowed') { toast('Geen toegang tot de microfoon. Sta de microfoon toe in je browser.', 'warn'); stopListening(); return; }
      if (e.error === 'network') { toast('Geen verbinding met de spraakdienst. Controleer je internet.', 'warn'); stopListening(); return; }
      if (e.error === 'language-not-supported') { toast('Deze taalinstelling wordt niet ondersteund. Kies een andere bij Herkenning.', 'warn'); stopListening(); return; }
      toast('Spraakfout: ' + e.error, 'warn');
    };
    rec.onend = () => { if (S.listening) { nextFinal = 0; try { rec.start(); } catch { /* niets */ } } };
    S.listening = true;
    lastScrolled = -1;
    try { rec.start(); } catch { /* al gestart */ }
    showHeard('', '');
    updateDock();
    render();
  }
  function stopListening() {
    S.listening = false;
    if (rec) { try { rec.stop(); } catch { /* niets */ } }
    stopCapture();
    updateDock();
  }

  /* ---------- Tarteel-model (proef): herkenning op je eigen apparaat ---------- */
  // De modellen (whisper-tiny/base-ar-quran van Tarteel, Apache-2.0) draaien in asr-worker.js.
  // Hier: microfoon opnemen, omzetten naar 16 kHz, knippen bij pauzes en de stukjes laten herkennen.
  const MODELS = {
    'tarteel': { name: 'whisper-tiny-ar-quran', label: 'Tarteel-model (snel)' },
    'tarteel-base': { name: 'whisper-base-ar-quran', label: 'Tarteel-model (nauwkeurig)' }
  };
  function isModel() { return Object.prototype.hasOwnProperty.call(MODELS, settings.engine); }
  const curModel = () => (MODELS[settings.engine] || MODELS.tarteel).name;
  const curLabel = () => (MODELS[settings.engine] || MODELS.tarteel).label;
  const M = {
    worker: null, state: 'idle', model: null, // state: idle | loading | ready | error
    files: {}, waiters: [], queue: [], busy: false, nextId: 1,
    stream: null, ctx: null, node: null, sink: null, starting: false,
    vad: null, carry: new Float32Array(0), stats: []
  };

  function modelStatus(msg, kind) {
    const el = $('#modelStatus');
    el.textContent = msg || '';
    el.className = 'note' + (kind ? ' ' + kind : '');
  }

  function ensureWorker() {
    if (M.worker) return;
    M.worker = new Worker('asr-worker.js', { type: 'module' });
    M.worker.onmessage = e => {
      const m = e.data;
      if (m.type === 'progress') {
        if (m.model !== M.model) return;
        const p = m.p;
        if (p.file && p.total) M.files[p.file] = { loaded: p.loaded || 0, total: p.total };
        if (p.status === 'done' && p.file && M.files[p.file]) M.files[p.file].loaded = M.files[p.file].total;
        const f = Object.values(M.files);
        const tot = f.reduce((t, x) => t + x.total, 0), got = f.reduce((t, x) => t + x.loaded, 0);
        if (tot > 2e6) {
          const msg = `${curLabel()} downloaden… ${Math.round(100 * got / tot)}% (${Math.round(got / 1e6)} van ${Math.round(tot / 1e6)} MB)`;
          modelStatus(msg);
          if (S.listening) showHeard('', '');
        }
      } else if (m.type === 'ready') {
        if (m.model !== M.model) return; // antwoord voor een model dat intussen niet meer gekozen is
        M.state = 'ready';
        modelStatus(`${curLabel()} staat klaar op dit apparaat ✓`, 'ok');
        M.waiters.splice(0).forEach(w => w.ok());
      } else if (m.type === 'error') {
        if (m.model && m.model !== M.model) return;
        M.state = 'error';
        modelStatus('Het model kon niet geladen worden: ' + m.message, 'warn');
        M.waiters.splice(0).forEach(w => w.fail(new Error(m.message)));
      } else if (m.type === 'result') {
        M.busy = false;
        if (m.error) toast('Herkenning mislukt: ' + m.error, 'warn');
        else {
          M.stats.push({ secs: m.secs, ms: m.ms });
          if (M.stats.length > 20) M.stats.shift();
          // Doorgedraaide herhalingen (zelfde letter 4× of vaker) weghalen.
          const text = m.text.replace(/([ء-ي])(?:[ً-ْٰ]*\1){3,}[ً-ْٰ]*/g, '').trim();
          if (text) commit(text);
          else showHeard('', '');
        }
        pumpQueue();
      }
    };
    M.worker.onerror = e => {
      M.state = 'error';
      modelStatus('De achtergrondtaak voor het model is mislukt' + (e.message ? ': ' + e.message : '.'), 'warn');
      M.waiters.splice(0).forEach(w => w.fail(new Error('worker')));
    };
  }

  function loadModel() {
    const want = curModel();
    if (M.model !== want) { M.model = want; M.state = 'idle'; } // ander model gekozen
    if (M.state === 'ready') return Promise.resolve();
    ensureWorker();
    const p = new Promise((ok, fail) => M.waiters.push({ ok, fail }));
    if (M.state !== 'loading') {
      M.state = 'loading';
      M.files = {};
      modelStatus(`${curLabel()} laden…`);
      M.worker.postMessage({ type: 'load', model: want });
    }
    return p;
  }

  function pumpQueue() {
    if (M.busy || !M.queue.length || M.state !== 'ready') { updateProcessing(); return; }
    const audio = M.queue.shift();
    M.busy = true;
    M.worker.postMessage({ type: 'transcribe', id: M.nextId++, audio, model: M.model }, [audio.buffer]);
    updateProcessing();
  }
  function updateProcessing() {
    if (!isModel()) return;
    const n = M.queue.length + (M.busy ? 1 : 0);
    const h = $('#heard');
    let tag = h.querySelector ? h.querySelector('.proc') : null;
    if (!n) { if (tag) tag.remove(); return; }
    if (!tag) { tag = document.createElement('span'); tag.className = 'proc'; tag.dir = 'ltr'; h.appendChild(tag); }
    tag.textContent = n > 1 ? `bezig met herkennen… (${n} stukjes)` : 'bezig met herkennen…';
  }

  // Opname-processor: geeft blokken ruwe microfoonsamples door aan de app.
  const WORKLET = `class Grab extends AudioWorkletProcessor{constructor(){super();this.b=new Float32Array(4096);this.n=0}
  process(i){const c=i[0]&&i[0][0];if(c){for(let k=0;k<c.length;k++){this.b[this.n++]=c[k];if(this.n===4096){this.port.postMessage(this.b.slice());this.n=0}}}return true}}
  registerProcessor('grab',Grab);`;

  async function startModelListening() {
    if (!S.words.length || M.starting) return;
    if (!navigator.mediaDevices || !window.AudioWorkletNode) { toast('Deze browser kan geen geluid opnemen.', 'warn'); return; }
    if (S.finished) reset();
    stopAudio();
    S.listening = true;
    updateDock();
    showHeard('', '');
    M.starting = true;
    try {
      await loadModel();
      if (!S.listening) return; // gebruiker heeft intussen gestopt
      M.stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      if (!S.listening) { stopCapture(); return; }
      M.ctx = new AudioContext();
      const url = URL.createObjectURL(new Blob([WORKLET], { type: 'text/javascript' }));
      await M.ctx.audioWorklet.addModule(url);
      URL.revokeObjectURL(url);
      const src = M.ctx.createMediaStreamSource(M.stream);
      M.node = new AudioWorkletNode(M.ctx, 'grab');
      M.sink = M.ctx.createGain();
      M.sink.gain.value = 0; // niets hoorbaar terugspelen
      src.connect(M.node); M.node.connect(M.sink); M.sink.connect(M.ctx.destination);
      M.vad = newVad();
      M.carry = new Float32Array(0);
      M.node.port.onmessage = e => feed(e.data, M.ctx.sampleRate);
      lastScrolled = -1;
      render();
    } catch (err) {
      stopListening();
      if (err && (err.name === 'NotAllowedError' || err.name === 'SecurityError')) toast('Geen toegang tot de microfoon. Sta de microfoon toe in je browser.', 'warn');
      else if (M.state === 'error') toast('Het Tarteel-model kon niet geladen worden. Probeer het later opnieuw of kies Google.', 'warn');
      else toast('Opnemen lukt niet: ' + ((err && err.message) || err), 'warn');
    } finally {
      M.starting = false;
    }
  }

  function stopCapture() {
    if (M.vad && M.vad.speaking) flushSegment(true);
    if (M.node) { M.node.port.onmessage = null; try { M.node.disconnect(); } catch { /* niets */ } }
    if (M.stream) M.stream.getTracks().forEach(t => t.stop());
    if (M.ctx) M.ctx.close().catch(() => {});
    M.node = M.stream = M.ctx = M.sink = null;
    M.vad = null;
  }

  // Omzetten naar 16 kHz door te middelen over elk blokje (werkt ook als een eenvoudig filter).
  function feed(block, rate) {
    const ratio = rate / 16000;
    const data = new Float32Array(M.carry.length + block.length);
    data.set(M.carry); data.set(block, M.carry.length);
    const outLen = Math.floor(data.length / ratio);
    const out = new Float32Array(outLen);
    for (let i = 0; i < outLen; i++) {
      const a = Math.floor(i * ratio), b = Math.max(a + 1, Math.floor((i + 1) * ratio));
      let s = 0;
      for (let k = a; k < b; k++) s += data[k];
      out[i] = s / (b - a);
    }
    M.carry = data.slice(Math.floor(outLen * ratio));
    vadPush(out);
  }

  // Spraakdetectie op energie: een stukje eindigt na een pauze van 0,55 s, of na 8 s op het stilste moment.
  // Korte stukjes = korte wachttijd: het vorige stukje wordt al herkend terwijl je doorreciteert.
  const FRAME = 480; // 30 ms bij 16 kHz
  const PAUSE_MS = 500, MAX_MS = 10000, OVERLAP_FRAMES = 20; // overlap 0,6 s bij knippen zonder pauze
  function newVad() { return { noise: 0.004, speaking: false, pre: [], seg: [], silent: 0, voiced: 0, rest: new Float32Array(0) }; }
  function vadPush(samples) {
    const v = M.vad;
    if (!v) return;
    const all = new Float32Array(v.rest.length + samples.length);
    all.set(v.rest); all.set(samples, v.rest.length);
    let off = 0;
    for (; off + FRAME <= all.length; off += FRAME) {
      const f = all.subarray(off, off + FRAME);
      let e = 0;
      for (let i = 0; i < FRAME; i++) e += f[i] * f[i];
      const rms = Math.sqrt(e / FRAME);
      const thr = Math.max(v.noise * 3, 0.008);
      const speech = rms > thr;
      const frame = f.slice();
      frame.rms = rms;
      if (!v.speaking) {
        v.noise = Math.max(0.001, v.noise * 0.95 + rms * 0.05);
        v.pre.push(frame);
        if (v.pre.length > 10) v.pre.shift();
        if (speech) { v.speaking = true; v.seg = v.pre.splice(0); v.silent = 0; v.voiced = 1; }
      } else {
        v.seg.push(frame);
        if (speech) { v.silent = 0; v.voiced++; } else v.silent++;
        if (v.silent * 30 >= PAUSE_MS) flushSegment(false);
        else if (v.seg.length * 30 >= MAX_MS) splitAtQuietest(thr);
      }
    }
    v.rest = all.slice(off);
  }
  // Te lang zonder pauze: knip op het stilste moment van de laatste 2 s. Het volgende stukje begint
  // 0,6 s eerder (overlap), zodat een doorgeknipt woord daar heel in staat; herhaalde woorden en
  // losse brokjes negeert de vergelijking al.
  function splitAtQuietest(thr) {
    const v = M.vad, seg = v.seg;
    let k = seg.length - 1;
    for (let i = Math.max(1, seg.length - 67); i < seg.length; i++) if (seg[i].rms < seg[k].rms) k = i;
    const rest = seg.slice(Math.max(0, k + 1 - OVERLAP_FRAMES));
    emitFrames(seg.splice(0, k + 1), v.voiced);
    v.seg = rest;
    v.voiced = rest.filter(f => f.rms > thr).length;
    v.overlapVoiced = v.voiced; // deze spraak zat al in het vorige stukje
    v.silent = 0;
  }
  function flushSegment(final) {
    const v = M.vad;
    if (!v || !v.speaking) return;
    v.speaking = false;
    const frames = v.seg.splice(0);
    v.silent = 0;
    const voiced = v.voiced, fresh = v.voiced - (v.overlapVoiced || 0);
    v.voiced = 0; v.overlapVoiced = 0;
    // Restbrokje na knippen met (bijna) alleen de overlap: niets nieuws, en het model verzint er vaak iets bij.
    if (fresh * 30 < 400) return;
    emitFrames(frames, voiced);
    if (!final) showHeard('', '');
  }
  function emitFrames(frames, voiced) {
    if (voiced * 30 < 300) return; // te kort: geen spraak
    const audio = new Float32Array(frames.length * FRAME);
    frames.forEach((f, i) => audio.set(f, i * FRAME));
    M.queue.push(audio);
    pumpQueue();
  }

  // Voor testen: audio in blokken door de 16 kHz-omzetting en spraakdetectie halen; geeft de stukjes terug.
  function vadTest(samples, rate) {
    M.vad = newVad(); M.carry = new Float32Array(0);
    const before = M.queue.length;
    for (let i = 0; i < samples.length; i += 4096) feed(samples.subarray(i, i + 4096), rate);
    flushSegment(true);
    M.vad = null;
    return M.queue.splice(before);
  }

  // Voor testen zonder microfoon: een audiobestand door het model halen.
  async function modelTestUrl(url) {
    await loadModel();
    const buf = await fetch(url).then(r => r.arrayBuffer());
    const ctx = new OfflineAudioContext(1, 16000 * 60, 16000);
    const dec = await ctx.decodeAudioData(buf);
    const audio = dec.getChannelData(0).slice();
    return new Promise(res => {
      const prev = M.worker.onmessage;
      const id = M.nextId++;
      M.worker.onmessage = e => { if (e.data.type === 'result' && e.data.id === id) { M.worker.onmessage = prev; res(e.data); } else prev(e); };
      M.worker.postMessage({ type: 'transcribe', id, audio, model: M.model }, [audio.buffer]);
    });
  }

  /* ---------- Audio ---------- */
  const audio = new Audio();
  let play = { on: false, ai: 0, rep: 0 };
  const currentAyah = () => { const w = S.words[Math.min(S.p, S.words.length - 1)]; return w ? w.ai : 0; };

  // times: vast aantal herhalingen (leermodus); anders geldt de instelling "Herhaal per ayah"
  function startAudio(ai, times) {
    if (!S.ayahs.length) return;
    if (S.listening) stopListening();
    play = { on: true, ai, rep: 0, times };
    playCurrent();
    updateDock();
  }
  function playCurrent() {
    const a = S.ayahs[play.ai];
    if (!a) { stopAudio(); return; }
    audio.src = AUDIO + settings.reciter + '/' + a.g + '.mp3';
    audio.defaultPlaybackRate = audio.playbackRate = +settings.speed;
    audio.play().catch(err => { if (play.on && err.name !== 'AbortError') { toast('Audio kon niet starten.', 'warn'); stopAudio(); } });
    markPlaying();
  }
  audio.addEventListener('ended', () => {
    if (!play.on) return;
    play.rep++;
    const rep = play.times || +settings.repeat;
    if (rep === 0 || play.rep < rep) { audio.currentTime = 0; audio.play(); return; }
    play.rep = 0; play.ai++;
    if (play.ai >= S.ayahs.length) {
      if (settings.loop && !play.times) play.ai = 0;
      else {
        stopAudio();
        if (G && G.steps[G.i].t === 'listen') { const g = G, idx = g.i; setTimeout(() => { if (G === g && g.i === idx) guideNext(); }, 700); }
        return;
      }
    }
    playCurrent();
  });
  audio.addEventListener('error', () => { if (play.on) { toast('Deze audio is niet beschikbaar. Probeer een andere reciteur.', 'warn'); stopAudio(); } });
  function stopAudio() {
    play.on = false;
    audio.pause();
    markPlaying();
    updateDock();
  }
  function markPlaying() {
    S.ayahs.forEach((a, i) => a.el.classList.toggle('playing', play.on && i === play.ai));
    if (play.on && S.ayahs[play.ai]) S.ayahs[play.ai].el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }

  /* ---------- Interface ---------- */
  function updateDock() {
    $('#micBtn').classList.toggle('on', S.listening);
    $('#micBtn').setAttribute('aria-pressed', S.listening);
    $('#micLbl').textContent = S.listening ? 'Ik luister… tik om te stoppen' : 'Tik op de microfoon en reciteer';
    $('#playBtn').classList.toggle('on', play.on);
    $('#playLbl').textContent = play.on ? 'Pauze' : 'Luister';
  }
  function toast(msg, kind) {
    const t = document.createElement('div');
    t.className = 'toast' + (kind ? ' ' + kind : '');
    t.textContent = msg;
    $('#toasts').appendChild(t);
    setTimeout(() => t.remove(), 3200);
    while ($('#toasts').children.length > 3) $('#toasts').firstChild.remove();
  }
  function setVis(v) {
    settings.vis = v; saveSettings();
    S.visOverride = null;
    document.querySelectorAll('#visSeg button').forEach(b => b.setAttribute('aria-checked', b.dataset.v === v));
    render();
  }

  // keepGuide: aangeroepen door de leermodus zelf; anders stopt de leermodus
  async function loadRange(n, from, to, keepGuide) {
    if (!keepGuide && G) endGuide();
    stopListening(); stopAudio();
    const meta = S.list[n - 1];
    if (!meta) return;
    from = clamp(from | 0 || 1, 1, meta.count);
    to = clamp(to | 0 || from, from, meta.count);
    Object.assign(settings, { surah: n, from, to }); saveSettings();
    $('#surahSel').value = n;
    $('#fromAyah').max = $('#toAyah').max = meta.count;
    $('#fromAyah').value = from; $('#toAyah').value = to;
    $('#surahAr').textContent = meta.ar;
    $('#surahMeta').textContent = `${meta.n}. ${meta.en} · ${meta.tr} · ayat ${from}–${to} van ${meta.count}`;
    setStatus('Tekst laden…');
    try { S.ayat = await loadSurahText(n); }
    catch (e) { setStatus(`De tekst kon niet geladen worden. Controleer je internetverbinding. (${e.message})`, true); return; }
    S.surah = meta; S.from = from; S.to = to;
    heardFinal = ''; showHeard('', '');
    build();
    renderStats();
  }

  function wire() {
    $('#surahSel').addEventListener('change', e => {
      const meta = S.list[e.target.value - 1];
      loadRange(meta.n, 1, Math.min(meta.count, 7));
    });
    $('#loadBtn').addEventListener('click', () => loadRange(+$('#surahSel').value, +$('#fromAyah').value, +$('#toAyah').value));
    for (const id of ['#fromAyah', '#toAyah']) $(id).addEventListener('keydown', e => { if (e.key === 'Enter') $('#loadBtn').click(); });
    document.querySelectorAll('#visSeg button').forEach(b => b.addEventListener('click', () => setVis(b.dataset.v)));
    for (const k of ['reciter', 'repeat', 'speed', 'lang', 'engine']) {
      $('#' + k).value = settings[k];
      $('#' + k).addEventListener('change', e => {
        const wasListening = S.listening;
        if (k === 'engine' || k === 'lang') stopListening();
        settings[k] = e.target.value; saveSettings();
        if (k === 'speed') audio.playbackRate = +settings.speed;
        if (k === 'reciter' && play.on) playCurrent();
        if (k === 'engine') updateEngineUi();
        if (k === 'engine' && isModel()) loadModel().catch(() => {});
        if ((k === 'lang' || k === 'engine') && wasListening) startListening();
      });
    }
    updateEngineUi();
    if (isModel()) loadModel().catch(() => {});
    $('#loop').checked = !!settings.loop;
    $('#loop').addEventListener('change', e => { settings.loop = e.target.checked; saveSettings(); });
    $('#goal').value = settings.goal;
    $('#goal').addEventListener('change', e => { settings.goal = clamp(+e.target.value || 10, 1, 1000); e.target.value = settings.goal; saveSettings(); renderStats(); });

    $('#micBtn').addEventListener('click', () => S.listening ? stopListening() : startListening());
    $('#playBtn').addEventListener('click', () => play.on ? stopAudio() : startAudio(S.finished ? 0 : currentAyah()));
    $('#hintBtn').addEventListener('click', hint);
    $('#resetBtn').addEventListener('click', () => { stopAudio(); reset(); });

    $('#mushaf').addEventListener('click', e => {
      const end = e.target.closest('.ayah-end');
      if (end) {
        const ai = +end.dataset.ai;
        startAt(ai);
        if (play.on) startAudio(ai);
        return;
      }
      const el = e.target.closest('.w.hid');
      if (el) {
        const w = S.words[+el.dataset.i];
        w.peek = true; S.ayahs[w.ai].peeks++;
        render();
        setTimeout(() => { w.peek = false; render(); }, 1500);
      }
    });

    // Leermodus en herhaalschema
    $('#learnBtn').addEventListener('click', () => { if (S.surah) startGuide(S.surah.n, S.from, S.to, false); });
    $('#knownBtn').addEventListener('click', () => { if (S.surah) markKnown(S.surah.n, S.from, S.to); });
    $('#gSkip').addEventListener('click', guideNext);
    $('#gStop').addEventListener('click', () => { stopListening(); stopAudio(); endGuide(); });
    $('#planEdit').addEventListener('click', openPlanDialog);
    $('#planSave').addEventListener('click', savePlan);
    $('#planCancel').addEventListener('click', () => $('#planDlg').close());
    $('#bkSave').addEventListener('click', exportBackup);
    $('#bkLoad').addEventListener('click', () => $('#bkFile').click());
    $('#bkFile').addEventListener('change', e => { const f = e.target.files && e.target.files[0]; if (f) importBackup(f); e.target.value = ''; });

    document.addEventListener('keydown', e => {
      if (e.target.closest('input, select, textarea, dialog') || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.code === 'Space') { e.preventDefault(); $('#micBtn').click(); }
      else if (e.key === 'h' || e.key === 'H') hint();
      else if (e.key === 'p' || e.key === 'P') $('#playBtn').click();
    });

  }

  function updateEngineUi() {
    const t = isModel();
    $('#langFld').hidden = t;
    $('#srNote').textContent = t
      ? `Proef: het Koran-spraakmodel van Tarteel draait op je eigen apparaat; je stem verlaat je apparaat niet. De eerste keer wordt het eenmalig gedownload (${settings.engine === 'tarteel-base' ? 'ongeveer 110 MB' : 'ongeveer 65 MB'}, liefst via wifi). De woorden verschijnen per stukje, na een korte pauze.`
      : SR ? 'Je stem wordt via de spraakdienst van je browser (Google of Microsoft) omgezet naar tekst.'
        : 'Deze browser ondersteunt de spraakdienst van Google niet. Gebruik Chrome of Edge, of kies hierboven het Tarteel-model.';
    if (!t) modelStatus('');
    else if (M.state === 'ready' && M.model === curModel()) modelStatus(`${curLabel()} staat klaar op dit apparaat ✓`, 'ok');
    const banner = document.querySelector('.banner');
    if (banner) banner.hidden = t;
  }

  async function init() {
    wire();
    if (!SR) {
      const b = document.createElement('div');
      b.className = 'banner';
      b.textContent = 'Deze browser kan de spraakdienst van Google niet gebruiken. Open de app in Chrome of Edge, of kies links bij Herkenning het Tarteel-model.';
      b.hidden = isModel();
      document.body.prepend(b);
    }
    setVis(settings.vis);
    updateDock();
    setStatus('Surahs laden…');
    try { S.list = await loadSurahList(); }
    catch (e) { setStatus(`De lijst met surahs kon niet geladen worden. Controleer je internetverbinding. (${e.message})`, true); return; }
    const sel = $('#surahSel');
    for (const s of S.list) {
      const o = document.createElement('option');
      o.value = s.n;
      o.textContent = `${s.n}. ${s.en} (${s.count})`;
      sel.appendChild(o);
    }
    renderStats();
    backupReminder();
    loadRange(settings.surah, settings.from, settings.to);
  }

  // Voor testen in de console: hifz.say('بسم الله الرحمن الرحيم')
  window.hifz = { say: t => commit(t), hear: t => preview(t), state: S, guide: () => G, startGuide, markKnown, dueRuns, audio, settings, importBackup, exportBackup, modelTestUrl, vadTest, model: M };
  init();

  // Installeerbaar en offline (alleen als de app via een website draait, niet als los bestand).
  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    navigator.serviceWorker.register('sw.js').catch(() => { /* app werkt ook zonder */ });
    // De eerste keer neemt de service worker pas na laden de controle over; één keer herladen
    // maakt de pagina "cross-origin isolated", zodat het spraakmodel meerdere kernen kan gebruiken.
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      let done = false;
      try { done = sessionStorage.getItem('hifz:isoReload') === '1'; sessionStorage.setItem('hifz:isoReload', '1'); } catch { done = true; }
      if (!window.crossOriginIsolated && !done && !S.listening && !play.on) location.reload();
    });
  }
})();
