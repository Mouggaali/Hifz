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
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); if (store.onSet) store.onSet(k); return true; } catch { return false; } },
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

  // Schrijfwijze van het spraakmodel: zonder pauzetekens, kleine Koranische tekens en alif khanjariya.
  const MODEL_STRIP = /[ۖ-ۭ۞۩﻿ٰ]/g;
  function modelWords(text, stripBism) {
    let w = text.replace(MODEL_STRIP, '').split(/\s+/).filter(Boolean).map(d => ({ d, n: norm(d) })).filter(x => x.n);
    if (stripBism && w.length > 4 && BISM.every((b, i) => w[i].n === b)) w = w.slice(4);
    return w;
  }
  // Koppel twee woordenlijsten (genormaliseerd) aan elkaar: 1-op-1, 1-op-2 of 2-op-1
  // (bijv. Uthmani يَٰٓأَيُّهَا = simple يَا أَيُّهَا). Geeft groepen { u: [indexen], s: [indexen] }.
  function alignWords(U, W) {
    const n = U.length, m = W.length, INF = 1e9;
    const D = Array.from({ length: n + 1 }, () => new Float64Array(m + 1).fill(INF));
    const B = Array.from({ length: n + 1 }, () => new Array(m + 1));
    const d = (a, b) => { const x = noAlef(a), y = noAlef(b); return lev(x, y) / (Math.max(x.length, y.length) || 1); };
    D[0][0] = 0;
    const relax = (i, j, di, dj, c) => { if (i + di <= n && j + dj <= m && D[i][j] + c < D[i + di][j + dj]) { D[i + di][j + dj] = D[i][j] + c; B[i + di][j + dj] = [di, dj]; } };
    for (let i = 0; i <= n; i++) for (let j = 0; j <= m; j++) {
      if (D[i][j] >= INF) continue;
      if (i < n && j < m) relax(i, j, 1, 1, d(U[i], W[j]));
      if (i < n && j + 1 < m) relax(i, j, 1, 2, d(U[i], W[j] + W[j + 1]) + 0.05);
      if (i + 1 < n && j < m) relax(i, j, 2, 1, d(U[i] + U[i + 1], W[j]) + 0.05);
      if (i < n) relax(i, j, 1, 0, 1);
      if (j < m) relax(i, j, 0, 1, 1);
    }
    const groups = [];
    let i = n, j = m, extra = [];
    while (i > 0 || j > 0) {
      const [di, dj] = B[i][j];
      const s = []; for (let k = j - dj; k < j; k++) s.push(k);
      if (di === 0) { extra = s.concat(extra); j -= dj; continue; } // los simple-woord: bij de groep ervoor
      const u = []; for (let k = i - di; k < i; k++) u.push(k);
      groups.unshift({ u, s: s.concat(extra) });
      extra = [];
      i -= di; j -= dj;
    }
    if (extra.length && groups.length) groups[0].s = extra.concat(groups[0].s);
    return groups;
  }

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
  // Per ayah: t = Uthmani-tekst (die je ziet), s = "simple"-tekst (de schrijfwijze van het spraakmodel).
  async function loadSurahText(n) {
    const key = 'hifz:text3:' + n;
    const hit = store.get(key);
    if (hit) return hit;
    const [u, s] = await getJSON(`${API}/surah/${n}/editions/quran-uthmani,quran-simple`);
    // pg/juz: pagina en juz in de Madani-mushaf (voor oefenen per pagina)
    const ayat = u.ayahs.map((a, i) => ({ num: a.numberInSurah, g: a.number, pg: a.page, juz: a.juz, t: a.text.replace(/﻿/g, ''), s: s.ayahs[i].text.replace(/﻿/g, '') }));
    // Bewaar een beperkt aantal surahs, zodat er altijd ruimte blijft voor je voortgang.
    const lru = store.get('hifz:lru', []).filter(x => x !== n);
    lru.push(n);
    for (let k = 1; k <= 114; k++) { store.del('hifz:text:' + k); store.del('hifz:text2:' + k); } // oude opslag opruimen
    while (lru.length > 8) store.del('hifz:text3:' + lru.shift());
    store.set('hifz:lru', lru);
    store.set(key, ayat);
    return ayat;
  }

  // Nederlandse vertaling per surah (alleen geladen als de vertaling aan staat). -> [tekst per ayah]
  const TR_EDS = { 'nl.siregar': 'Siregar', 'nl.keyzer': 'Keyzer', 'nl.leemhuis': 'Leemhuis' };
  async function loadTranslation(n, ed) {
    const key = `hifz:tr:${ed}:${n}`;
    const hit = store.get(key);
    if (hit) return hit;
    const d = await getJSON(`${API}/surah/${n}/${ed}`);
    const t = d.ayahs.map(a => a.text);
    const id = ed + ':' + n, lru = store.get('hifz:trlru', []).filter(x => x !== id);
    lru.push(id);
    while (lru.length > 8) store.del('hifz:tr:' + lru.shift());
    store.set('hifz:trlru', lru);
    store.set(key, t);
    return t;
  }
  const trOn = () => !!TR_EDS[settings.tr];
  // Vertaling in de getekende ayat invullen (na build of bij aanzetten). Zonder internet: geen vertaling.
  let trGen = 0;
  async function fillTranslation() {
    const m = $('#mushaf');
    if (m.classList) m.classList.toggle('with-tr', trOn());
    if (!trOn() || !S.ayahs.length) return;
    const gen = ++trGen, ed = settings.tr, ayahs = S.ayahs;
    const texts = {};
    for (const sn of new Set(ayahs.map(A => A.sn))) {
      try { texts[sn] = await loadTranslation(sn, ed); } catch { /* niet erg */ }
      if (gen !== trGen || ayahs !== S.ayahs) return; // intussen iets anders geladen
    }
    for (const A of ayahs) {
      const t = (texts[A.sn] || [])[A.num - 1] || '';
      for (const el of A.trEls || []) el.textContent = t;
    }
  }
  function setTranslation(ed) {
    settings.tr = TR_EDS[ed] ? ed : 'off'; saveSettings();
    fillTranslation();
  }

  /* ---------- Tajweed-kleuren ---------- */
  // Bron: alquran.cloud, editie quran-tajweed. Daarin staat bijv. "[h:11[ٱ]" voor regel h op ٱ.
  // De woordgrenzen wijken af van onze Uthmani-tekst, dus koppelen we letter voor letter.
  const TJ_RULES = {
    h: ['Hamzat al-wasl', 'Verbindingshamza: niet uitgesproken als je doorleest.', 'ٱلْحَمْدُ'],
    l: ['Lam shamsiyyah', 'De lam van "al" wordt niet uitgesproken; de volgende letter krijgt een shadda.', 'ٱلشَّمْسِ'],
    s: ['Stil', 'Letter die je niet uitspreekt.', 'أُو۟لَٰٓئِكَ'],
    n: ['Madd tabi\'i', 'Gewone verlenging: 2 tellen.', 'قَالَ'],
    p: ['Madd ja\'iz', 'Toegestane verlenging: 2, 4 of 6 tellen.', 'يَٰٓأَيُّهَا'],
    o: ['Madd wajib', 'Verplichte verlenging: 4 of 5 tellen.', 'جَآءَ'],
    m: ['Madd lazim', 'Noodzakelijke verlenging: 6 tellen.', 'ٱلضَّآلِّينَ'],
    q: ['Qalqalah', 'Stuitering op ق ط ب ج د met sukun.', 'ٱلْفَلَقِ'],
    g: ['Ghunnah', 'Neusklank op een nun of mim met shadda: 2 tellen.', 'إِنَّ'],
    f: ['Ikhfa\'', 'Verbergen: de nun klinkt half, met neusklank.', 'مِن قَبْلِ'],
    c: ['Ikhfa\' shafawi', 'Verbergen van de mim voor een ba.', 'تَرْمِيهِم بِحِجَارَةٍ'],
    i: ['Iqlab', 'De nun wordt een mim voor een ba.', 'مِنۢ بَعْدِ'],
    a: ['Idgham met ghunnah', 'Invoegen in de volgende letter (ي ن م و), met neusklank.', 'مَن يَقُولُ'],
    u: ['Idgham zonder ghunnah', 'Invoegen in ل of ر, zonder neusklank.', 'مِن رَّبِّهِمْ'],
    w: ['Idgham shafawi', 'Een mim invoegen in de volgende mim.', 'لَهُم مَّا'],
    d: ['Idgham mutajanisayn', 'Invoegen van letters met dezelfde uitspraakplaats.', 'قَد تَّبَيَّنَ'],
    b: ['Idgham mutaqaribayn', 'Invoegen van letters met een nabije uitspraakplaats.', 'أَلَمْ نَخْلُقكُّم']
  };
  async function loadTajweed(n) {
    const key = 'hifz:tj:' + n;
    const hit = store.get(key);
    if (hit) return hit;
    const d = await getJSON(`${API}/surah/${n}/quran-tajweed`);
    const t = d.ayahs.map(a => a.text.replace(/﻿/g, ''));
    const lru = store.get('hifz:tjlru', []).filter(x => x !== n);
    lru.push(n);
    while (lru.length > 6) store.del('hifz:tj:' + lru.shift());
    store.set('hifz:tjlru', lru);
    store.set(key, t);
    return t;
  }
  // "[h:11[ٱ]لْ…" -> [[teken, regel], …] (regel '' = geen)
  function parseTajweed(s) {
    const out = [];
    let rule = '';
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (c === '[') {
        const m = /^\[([a-z])(?::\d+)?\[/.exec(s.slice(i, i + 12));
        if (m) { rule = m[1]; i += m[0].length - 1; continue; }
      }
      if (c === ']' && rule) { rule = ''; continue; }
      out.push([c, rule]);
    }
    return out;
  }
  // Regel per teken van elk woord: basisletters koppelen (langste gemeenschappelijke reeks), daarna
  // de tekens erachter (tashkeel) aan hetzelfde teken bij de tajweed-letter. Niet te koppelen: geen kleur.
  function tjAssign(wordsD, tj) {
    const ours = [], theirs = [];
    wordsD.forEach((d, w) => { for (let i = 0; i < d.length; i++) { const k = norm(d[i]); if (k) ours.push({ w, i, k }); } });
    tj.forEach(([c], j) => { const k = norm(c); if (k) theirs.push({ j, k }); });
    const n = ours.length, m = theirs.length, W = m + 1;
    const L = new Uint16Array((n + 1) * W);
    for (let a = n - 1; a >= 0; a--) for (let b = m - 1; b >= 0; b--) {
      L[a * W + b] = ours[a].k === theirs[b].k ? L[(a + 1) * W + b + 1] + 1 : Math.max(L[(a + 1) * W + b], L[a * W + b + 1]);
    }
    const res = wordsD.map(d => new Array(d.length).fill(''));
    let a = 0, b = 0, matched = 0;
    while (a < n && b < m) {
      if (ours[a].k === theirs[b].k && L[a * W + b] === L[(a + 1) * W + b + 1] + 1) {
        const o = ours[a], j = theirs[b].j, d = wordsD[o.w], r = res[o.w];
        r[o.i] = tj[j][1];
        const stop = b + 1 < m ? theirs[b + 1].j : tj.length, used = new Set();
        for (let i = o.i + 1; i < d.length && !norm(d[i]); i++) {
          let hit = -1;
          for (let x = j + 1; x < stop; x++) if (tj[x][0] === d[i] && !used.has(x)) { hit = x; break; }
          if (hit >= 0) { used.add(hit); r[i] = tj[hit][1]; } else r[i] = r[i - 1];
          // het maddah-teken hoort bij de verlenging, ook als de bron het buiten de markering zet
          if (d[i] === 'ٓ' && !r[i] && 'npom'.includes(r[i - 1] || '-')) r[i] = r[i - 1];
        }
        matched++; a++; b++;
      } else if (L[(a + 1) * W + b] >= L[a * W + b + 1]) a++; else b++;
    }
    res.matched = matched; res.total = n;
    return res;
  }
  function paintWord(w, r) {
    const d = w.d;
    if (!r || !r.some(Boolean)) { if (w.tj) { w.el.textContent = d; w.tj = false; } return; }
    w.el.textContent = '';
    for (let i = 0; i < d.length;) {
      let j = i;
      while (j < d.length && r[j] === r[i]) j++;
      const t = d.slice(i, j);
      if (r[i]) {
        const s = document.createElement('span');
        s.className = 'tj tj-' + r[i];
        s.textContent = t;
        w.el.appendChild(s);
      } else w.el.appendChild(document.createTextNode(t));
      i = j;
    }
    w.tj = true;
  }
  let tjGen = 0;
  async function fillTajweed() {
    const gen = ++tjGen, ayahs = S.ayahs;
    if (!settings.tj) { for (const w of S.words) paintWord(w, null); return; }
    const texts = {};
    for (const sn of new Set(ayahs.map(A => A.sn))) {
      try { texts[sn] = await loadTajweed(sn); } catch { /* zonder internet: gewone tekst */ }
      if (gen !== tjGen || ayahs !== S.ayahs) return;
    }
    for (const A of ayahs) {
      const tj = (texts[A.sn] || [])[A.num - 1];
      if (!tj) continue;
      const ws = S.words.slice(A.start, A.end);
      const rules = tjAssign(ws.map(w => w.d), parseTajweed(tj));
      ws.forEach((w, k) => paintWord(w, rules[k]));
    }
    if (S.view === 'page') fitPage();
  }
  function setTajweed(on) {
    settings.tj = !!on; saveSettings();
    fillTajweed();
  }
  function showTajweedLegend() {
    const body = $('#wpBody');
    $('#wpTitle').textContent = 'Tajweed-kleuren';
    body.innerHTML = '';
    const ul = document.createElement('ul');
    ul.className = 'tj-legend';
    for (const [code, [name, info, ex]] of Object.entries(TJ_RULES)) {
      if (code === 'd' || code === 'b') continue; // zeldzaam; zelfde grijs als h/l/s
      const li = document.createElement('li');
      const sw = document.createElement('span');
      sw.className = 'tj-ex';
      sw.dir = 'rtl';
      const exRules = tjAssign([ex], parseTajweed(TJ_EXAMPLES[code] || ex));
      paintWord({ d: ex, el: sw }, exRules[0].some(Boolean) ? exRules[0] : new Array(ex.length).fill(code));
      const t = document.createElement('div');
      const b = document.createElement('b');
      b.className = 'tj tj-' + code;
      b.textContent = name;
      const p = document.createElement('span');
      p.textContent = ' ' + info;
      t.appendChild(b); t.appendChild(p);
      li.appendChild(sw); li.appendChild(t);
      ul.appendChild(li);
    }
    body.appendChild(ul);
    const note = document.createElement('p');
    note.className = 'note';
    note.textContent = 'Kleuren volgens de tajweed-editie van alquran.cloud. Bij verborgen tekst en bij woorden die rood of geel gemarkeerd zijn, zie je geen tajweed-kleuren.';
    body.appendChild(note);
    const act = $('#wpActions');
    act.innerHTML = '';
    const close = document.createElement('button');
    close.type = 'button'; close.className = 'btn'; close.textContent = 'Sluiten';
    close.onclick = () => $('#wordsDlg').close();
    act.appendChild(close);
    $('#wordsDlg').showModal();
  }
  // Voorbeelden met de markering erbij, zodat alleen het juiste deel gekleurd wordt.
  const TJ_EXAMPLES = {
    h: '[h[ٱ]لْحَمْدُ', l: '[h[ٱ][l[ل]شَّمْسِ', s: 'أُ[s[و۟]لَٰٓئِكَ', n: 'قَ[n[ا]لَ', p: 'يَ[p[ٰٓ]أَيُّهَا', o: 'جَ[o[آ]ءَ',
    m: 'ٱلضَّ[m[آ]لِّينَ', q: 'ٱلْفَلَ[q[قِ]', g: 'إِ[g[نَّ]', f: 'مِ[f[ن] قَبْلِ', c: 'تَرْمِيهِ[c[م] بِحِجَارَةٍ', i: 'مِ[i[نۢ] بَعْدِ',
    a: 'مَ[a[ن] يَقُولُ', u: 'مِ[u[ن] رَّبِّهِمْ', w: 'لَهُ[w[م] مَّا'
  };

  // Begin-ayah van elke mushaf-pagina (604), voor "op welke pagina staat deze ayah?".
  let PAGE_STARTS = store.get('hifz:pagestarts', null);
  let JUZ_STARTS = store.get('hifz:juzstarts', null);
  async function loadPageStarts() {
    if (PAGE_STARTS && JUZ_STARTS) return PAGE_STARTS;
    const d = await getJSON(API + '/meta');
    PAGE_STARTS = d.pages.references.map(r => [r.surah, r.ayah]);
    JUZ_STARTS = d.juzs.references.map(r => [r.surah, r.ayah]);
    store.set('hifz:pagestarts', PAGE_STARTS);
    store.set('hifz:juzstarts', JUZ_STARTS);
    return PAGE_STARTS;
  }
  function startIndexOf(starts, s, a) {
    let lo = 0, hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      const [ms, ma] = starts[mid];
      if (ms < s || (ms === s && ma <= a)) lo = mid; else hi = mid - 1;
    }
    return lo + 1;
  }
  const pageOf = (s, a) => startIndexOf(PAGE_STARTS, s, a);
  const juzOf = (s, a) => startIndexOf(JUZ_STARTS, s, a);

  // Regelindeling van een mushaf-pagina (Madani, 15 regels) van quran.com: per ayah de regel van elk woord.
  const QC = 'https://api.quran.com/api/v4';
  async function loadPageData(p) {
    const key = 'hifz:pg:' + p;
    const hit = store.get(key);
    if (hit) return hit;
    const r = await fetch(`${QC}/verses/by_page/${p}?words=true&word_fields=line_number,text_uthmani&fields=verse_key&per_page=50`);
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const d = await r.json();
    const data = {
      juz: d.verses[0] && d.verses[0].juz_number,
      v: d.verses.map(v => ({ k: v.verse_key, w: v.words.filter(w => w.char_type_name === 'word').map(w => [w.line_number, norm(w.text_uthmani || '')]) }))
    };
    store.set(key, data);
    return data;
  }

  /* ---------- Toestand ---------- */
  const settings = Object.assign(
    { surah: 1, from: 1, to: 7, vis: 'visible', reciter: 'ar.alafasy', repeat: '1', speed: '1', loop: false, lang: 'ar-SA', goal: 10, maxRev: 30, engine: 'fc', fcMigrated: true },
    store.get('hifz:settings', {})
  );
  if (settings.engine === 'tarteel-base') settings.engine = 'tarteel';
  if (settings.engine === 'tilawa') settings.engine = 'fc'; // proefmodel uit v47, weer verwijderd
  // Eenmalig: wie het Tarteel-model gebruikte, gaat over op het betere FastConformer-model.
  let movedToFc = false;
  if (!settings.fcMigrated) {
    if (settings.engine === 'tarteel') { settings.engine = 'fc'; movedToFc = true; }
    settings.fcMigrated = true;
    store.set('hifz:settings', settings);
  }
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

  // S.items: de ayat die getoond worden, elk met sn (surah). In pagina-weergave heeft elke ayah ook
  // qc: [regel, genormaliseerd woord] per woord (van quran.com) en pg (pagina).
  const BISM_TEXT = 'بِسْمِ ٱللَّهِ ٱلرَّحْمَٰنِ ٱلرَّحِيمِ';
  function build() {
    const m = $('#mushaf');
    m.innerHTML = '';
    const pageView = S.view === 'page';
    m.classList.toggle('page-view', pageView);
    S.words = []; S.ayahs = []; S.units = [];
    let frame = null, framePg = null, lineEl = null, lineKey = null;
    const newFrame = pg => {
      frame = document.createElement('div');
      frame.className = 'mpage';
      frame.dataset.pg = pg;
      const foot = document.createElement('div');
      foot.className = 'mpage-foot';
      foot.textContent = arNum(pg);
      frame.appendChild(foot);
      m.appendChild(frame);
      framePg = pg; lineEl = null; lineKey = null;
    };
    const addBlock = el => {
      if (pageView) { frame.insertBefore(el, frame.lastChild); lineEl = null; lineKey = null; } else m.appendChild(el);
    };
    const lineFor = (pg, ln) => {
      if (pg !== framePg) newFrame(pg);
      const k = pg + ':' + ln;
      if (k !== lineKey) {
        lineEl = document.createElement('div');
        lineEl.className = 'line';
        frame.insertBefore(lineEl, frame.lastChild);
        lineKey = k;
      }
      return lineEl;
    };

    S.items.forEach((a, idx) => {
      const sn = a.sn, hasBism = sn !== 1 && sn !== 9;
      if (pageView && a.pg !== framePg) newFrame(a.pg);
      // Surah-kop en bismillah: in pagina-weergave bij elk begin van een surah; in ayat-weergave
      // alleen de bismillah als je bij ayah 1 begint.
      if (a.num === 1) {
        if (pageView) {
          const h = document.createElement('div');
          h.className = 'surah-head';
          h.textContent = (S.list[sn - 1] || {}).ar || ('سورة ' + sn);
          addBlock(h);
        }
        if (hasBism) {
          const b = document.createElement('div');
          b.className = 'bismillah';
          b.textContent = BISM_TEXT;
          addBlock(b);
        }
      }
      let toks = tokenize(a.t);
      if (a.num === 1 && hasBism && toks.length > 4 && BISM.every((b, i) => toks[i].n === b)) toks = toks.slice(4);
      // regel per woord (pagina-weergave): koppelen aan de woorden van quran.com
      let lines = null;
      if (pageView && a.qc && a.qc.length) {
        lines = new Array(toks.length).fill(a.qc[0][0]);
        if (a.qc.length === toks.length) toks.forEach((t, i) => { lines[i] = a.qc[i][0]; });
        else for (const g of alignWords(toks.map(t => t.n), a.qc.map(q => q[1]))) {
          const ln = g.s.length ? a.qc[g.s[g.s.length - 1]][0] : null;
          for (const i of g.u) lines[i] = ln != null ? ln : (i > 0 ? lines[i - 1] : a.qc[0][0]);
        }
      }
      const ai = S.ayahs.length;
      const A = { sn, num: a.num, g: a.g, pg: a.pg, start: S.words.length, end: 0, els: [], done: false, peeks: 0 };
      let part = null, partLine = null;
      const partFor = i => {
        const host = lines ? lineFor(a.pg, lines[i]) : m;
        if (!part || host !== partLine) {
          part = document.createElement('span');
          part.className = 'ayah';
          host.appendChild(part);
          A.els.push(part);
          partLine = host;
        }
        return part;
      };
      toks.forEach((t, i) => {
        const span = partFor(i);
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
      });
      A.end = S.words.length;
      A.el = A.els[0];
      // Koppel de Uthmani-woorden aan de "simple"-woorden die het spraakmodel verwacht.
      const sw = modelWords(a.s || a.t, a.num === 1 && hasBism);
      for (const g of alignWords(toks.map(t => t.n), sw.map(x => x.n))) {
        const unit = S.units.length;
        const text = g.s.length ? g.s.map(j => sw[j].d).join(' ') : g.u.map(i => toks[i].d).join(' ').replace(MODEL_STRIP, '');
        S.units.push({ start: A.start + g.u[0], end: A.start + g.u[g.u.length - 1] + 1, text });
        for (const i of g.u) S.words[A.start + i].unit = unit;
      }
      const end = document.createElement('button');
      end.type = 'button';
      end.className = 'ayah-end';
      end.textContent = arNum(a.num);
      end.title = `${(S.list[sn - 1] || {}).en || sn} ${a.num}: begin hier`;
      end.dataset.ai = ai;
      (part || partFor(0)).appendChild(end);
      A.trEls = [];
      if (!pageView) {
        m.appendChild(document.createTextNode(' '));
        const tr = document.createElement('div');
        tr.className = 'tr';
        tr.dir = 'ltr';
        m.appendChild(tr);
        A.trEls.push(tr);
      }
      S.ayahs.push(A);
    });
    if (pageView) {
      const box = document.createElement('details');
      box.className = 'tr-page';
      box.dir = 'ltr';
      const sum = document.createElement('summary');
      sum.textContent = 'Vertaling van deze pagina';
      box.appendChild(sum);
      for (const A of S.ayahs) {
        const p = document.createElement('p');
        const b = document.createElement('b');
        b.textContent = `${A.sn}:${A.num} `;
        const t = document.createElement('span');
        p.appendChild(b); p.appendChild(t);
        box.appendChild(p);
        A.trEls.push(t);
      }
      m.appendChild(box);
    }
    S.status = S.words.map(() => 'pending');
    S.wordScore = [];
    S.heardAt = [];
    S.p = 0; S.mism = 0; S.finished = false; S.stopAt = 0;
    refreshWeak();
    if (typeof M !== 'undefined') M.utt = null;
    render();
    if (pageView) fitPage();
    fillTranslation();
    if (settings.tj) fillTajweed();
    if (Q.ayat) decorateSimilar(); else loadQuranIndex().then(decorateSimilar).catch(() => { /* zonder index geen ≈ */ });
  }

  // Pagina passend maken: lettergrootte zo dat elke regel op de breedte past; regels die veel korter
  // zijn dan de breedte (einde van een surah, eerste pagina's) gecentreerd in plaats van uitgevuld.
  function fitPage() {
    const m = $('#mushaf');
    if (!m.classList || !m.classList.contains('page-view') || !m.querySelectorAll) return;
    const lines = [...m.querySelectorAll('.line')];
    if (!lines.length || !lines[0].getBoundingClientRect) return;
    m.style.fontSize = '';
    const width = l => [...l.querySelectorAll('.w, .mk, .ayah-end')].reduce((t, e) => t + e.getBoundingClientRect().width, 0);
    const avail = lines[0].clientWidth || 1;
    let fs = parseFloat(getComputedStyle(m).fontSize) || 28;
    for (let k = 0; k < 4; k++) {
      const worst = Math.max(...lines.map(l => width(l) / avail));
      if (worst <= 0.94) break;
      fs = fs * 0.92 / worst;
      m.style.fontSize = fs + 'px';
    }
    for (const l of lines) l.classList.toggle('short', width(l) / avail < 0.72);
  }
  let fitTimer = null;
  if (window.addEventListener) window.addEventListener('resize', () => { clearTimeout(fitTimer); fitTimer = setTimeout(fitPage, 150); });

  let lastScrolled = -1;
  const effVis = () => S.visOverride || settings.vis;
  function render(st = S.status, p = S.p, tent = null) {
    recTouch();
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
      if (w.diff && !hidden) cls += ' diff';
      if (w.weak && !hidden) cls += ' weakw';
      w.el.className = cls;
    }
    if (S.listening && p !== lastScrolled && S.words[p]) {
      lastScrolled = p;
      S.words[p].el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  }

  /* ---------- Uitlijnen van wat je zegt met de tekst ---------- */
  // near: (FastConformer, definitief) een woord dat er duidelijk op lijkt maar niet goed genoeg is,
  // telt als een fout uitgesproken poging: rood, en door naar het volgende woord.
  const nearly = (a, b) => !!a && !!b && Math.max(a.length, b.length) >= 3 && Math.min(a.length, b.length) / Math.max(a.length, b.length) >= 0.7 && lev(noAlef(a), noAlef(b)) / Math.max(a.length, b.length) <= 0.5;
  // Geleerd van jouw correcties (FastConformer): fcAlias = [[verwacht, wat het model schreef], …]
  // telt voortaan als goed; fcStrict = [verwacht, …] wordt alleen bij (bijna) exact gelijk goedgekeurd.
  let LEARN = null;
  function learnMaps() {
    if (!LEARN) {
      const alias = new Map();
      for (const [n, h] of settings.fcAlias || []) { if (!alias.has(n)) alias.set(n, new Set()); alias.get(n).add(h); }
      LEARN = { alias, strict: new Set(settings.fcStrict || []) };
    }
    return LEARN;
  }
  // Is het gehoorde woord w het verwachte woord n?
  function eq(w, n) {
    if (!w || !n) return false;
    const L = learnMaps();
    if (L.strict.has(n)) return w === n || noAlef(w) === noAlef(n);
    return same(w, n) || (L.alias.has(n) && L.alias.get(n).has(w));
  }
  // heard (optioneel): per verwacht woord het gehoorde woord dat eraan gekoppeld werd
  function align(words, st, p, mism, commit, near, heard) {
    const E = S.words, N = E.length;
    const hear = (k, w) => { if (heard) heard[k] = w; };
    let i = 0;
    while (i < words.length && p < N) {
      const w = words[i];
      // 1. het verwachte woord
      if (eq(w, E[p].n)) { hear(p, w); st[p] = 'ok'; p++; i++; mism = 0; continue; }
      // 2. de herkenning knipte één woord in tweeën
      if (i + 1 < words.length && eq(w + words[i + 1], E[p].n)) { hear(p, w + words[i + 1]); st[p] = 'ok'; p++; i += 2; mism = 0; continue; }
      // 3. de herkenning plakte twee woorden aan elkaar
      // 3b. niet als het alleen het volgende woord is: dan is het huidige woord overgeslagen of verkeerd
      if (p + 1 < N && !eq(w, E[p + 1].n) && same(w, E[p].n + E[p + 1].n) && !learnMaps().strict.has(E[p].n) && !learnMaps().strict.has(E[p + 1].n)) { hear(p, w); hear(p + 1, w); st[p] = st[p + 1] = 'ok'; p += 2; i++; mism = 0; continue; }
      // 4. herhaling van het vorige woord: negeren
      if (p > 0 && same(w, E[p - 1].n)) { i++; continue; }
      // 5. woorden overgeslagen of verkeerd gezegd
      let k = 0;
      if (w.length >= 3) {
        for (let j = 1; j <= 3 && p + j < N; j++) {
          if (eq(w, E[p + j].n)) {
            const confirmed = j === 1 || (i + 1 < words.length && p + j + 1 < N && eq(words[i + 1], E[p + j + 1].n));
            if (confirmed) k = j;
            break;
          }
        }
      }
      if (k) {
        for (let j = 0; j < k; j++) st[p + j] = 'err';
        hear(p + k, w);
        st[p + k] = 'ok'; p += k + 1; i++; mism = 0; continue;
      }
      // 5b. bijna het verwachte woord: verkeerd uitgesproken
      if (near && nearly(w, E[p].n) && !(i + 1 < words.length && eq(words[i + 1], E[p].n))) { hear(p, w); st[p] = 'err'; p++; i++; mism = 0; continue; }
      // 6. onbekend woord
      i++;
      if (commit && ++mism >= 3) { hear(p, w); st[p] = 'err'; p++; mism = 0; }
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
    const words = cleanWords(t), before = S.p;
    const r = align(words, S.status, S.p, S.mism, true);
    S.p = r.p; S.mism = r.mism;
    // Meeste woorden pasten niet: misschien reciteer je een gelijkende ayah elders (mutashabiha).
    if (words.length >= 3 && S.p - before < words.length / 2) checkElsewhere(words);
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
    if (S.words.length && S.p >= (S.stopAt || S.words.length)) finish();
  }

  function hint() {
    if (S.finished || S.p >= S.words.length) return;
    M.utt = null; // de app schoof zelf door: een nieuwe zin begint
    S.status[S.p] = 'hint'; S.p++; S.mism = 0;
    afterProgress(); render();
  }
  function startAt(ai) {
    const a = S.ayahs[ai];
    if (!a) return;
    recCut();
    for (let i = a.start; i < S.words.length; i++) S.status[i] = 'pending';
    for (let j = ai; j < S.ayahs.length; j++) { S.ayahs[j].done = false; S.ayahs[j].peeks = 0; }
    for (let i = a.start; i < S.words.length; i++) S.words[i].peeked = false;
    S.p = a.start; S.mism = 0; S.finished = false;
    if (D && D.wait) { D.wait = false; renderGuide(); }
    if (S.heardAt) S.heardAt.length = Math.min(S.heardAt.length, a.start);
    M.utt = null;
    if (isModel()) prefetchBaseline();
    heardFinal = ''; showHeard('', '');
    render();
  }
  const reset = () => startAt(0);

  /* ---------- Voortgang ---------- */
  const dkey = d => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  const today = () => dkey(new Date());
  const getProgress = () => store.get('hifz:progress', { days: {}, ayat: {} });

  // Vastleggen per ayah. Wat er vóór stond wordt bewaard (a.snap), zodat een correctie ("Dit was
  // goed" / "Dit was fout") het precies kan terugdraaien en opnieuw berekenen.
  function commitRecord(a, P, hidden, day) {
    const st = S.status.slice(a.start, a.end);
    const err = st.filter(s => s === 'err').length;
    const hints = st.filter(s => s === 'hint').length + a.peeks;
    const perfect = err + hints === 0;
    const key = a.sn + ':' + a.num;
    const prev = P.ayat[key] ? JSON.parse(JSON.stringify(P.ayat[key])) : null;
    const r = P.ayat[key] || { c: 0, e: 0, le: 0, m: 0 };
    r.c++; r.e += err; r.le = err + hints; r.l = day;
    if (hidden && perfect) r.m = 1; else if (!perfect) r.m = 0;
    // Alleen opzeggen uit het hoofd telt mee voor het herhaalschema.
    // Voorgezegde woorden (overhoren) tellen niet mee in de lengte.
    r.n = st.filter(s => s !== 'prompt').length;
    if (hidden) { srsUpdate(r, err, hints, r.n); markWeak(r, a, a.start, a.end); }
    P.ayat[key] = r;
    const d = P.days[day] || { a: 0, w: 0, e: 0 };
    d.a++; d.w += st.length; d.e += err;
    P.days[day] = d;
    a.snap = { key, prev, day, hidden, w: st.length, e: err };
    a.result = { err, hints };
    return { err, hints, perfect };
  }
  // Zwakke woorden: r.ww = { plaats van het woord in de ayah: teller }, r.wa = wanneer bijgewerkt.
  // Fout, hint of gespiekt: +2 (hooguit 4); goed uit het hoofd: -1. Bij 0 is het woord niet meer zwak.
  function markWeak(r, a, from, to) {
    const ww = { ...(r.ww || {}) };
    for (let i = from; i < to; i++) {
      const s = S.status[i], k = i - a.start;
      if (s === 'err' || s === 'hint' || (s === 'ok' && S.words[i].peeked)) ww[k] = Math.min(4, (ww[k] || 0) + 2);
      else if (s === 'ok' && ww[k] && --ww[k] <= 0) delete ww[k];
    }
    if (Object.keys(ww).length) r.ww = ww; else delete r.ww;
    r.wa = Date.now();
  }
  function refreshWeak() {
    const P = getProgress();
    for (const a of S.ayahs) {
      const ww = (P.ayat[a.sn + ':' + a.num] || {}).ww || {};
      for (let i = a.start; i < a.end; i++) S.words[i].weak = !!ww[i - a.start];
    }
  }
  function undoRecord(a, P) {
    const sn = a.snap;
    if (!sn) return;
    if (sn.prev) P.ayat[sn.key] = sn.prev; else delete P.ayat[sn.key];
    const d = P.days[sn.day];
    if (d) { d.a = Math.max(0, d.a - 1); d.w = Math.max(0, d.w - sn.w); d.e = Math.max(0, d.e - sn.e); }
    a.snap = null;
  }
  function recordAyah(ai) {
    const a = S.ayahs[ai];
    // Een ayah die helemaal is voorgezegd heb je niet zelf opgezegd; en bij lastige plekken zeg je
    // maar een stukje op. Dat telt niet als herhaling van de ayah.
    if ((T && T.weak) || S.status.slice(a.start, a.end).every(s => s === 'prompt')) return;
    const P = getProgress();
    const { err, hints, perfect } = commitRecord(a, P, effVis() === 'hidden', today());
    store.set('hifz:progress', P);
    refreshWeak();
    renderStats();
    if (G || T || MD) return; // de leermodus, toets en mutashabihat-oefening geven zelf feedback
    if (perfect) toast(`Ayah ${a.num} foutloos ✓`);
    else toast(`Ayah ${a.num}: ${err} fout${err === 1 ? '' : 'en'}${hints ? `, ${hints} hint${hints === 1 ? '' : 's'}` : ''}`, 'warn');
  }

  // "Dit was goed" / "Dit was fout": een al beoordeeld woord omzetten en de ayah opnieuw vastleggen.
  function correctWord(i, to, { learn = true } = {}) {
    const w = S.words[i];
    if (!w) return;
    const from = S.status[i];
    S.status[i] = to;
    recCorrect(i, from);
    const a = S.ayahs[w.ai];
    if (a.done && a.snap) {
      const P = getProgress();
      const { hidden, day } = a.snap;
      undoRecord(a, P);
      commitRecord(a, P, hidden, day);
      store.set('hifz:progress', P);
      refreshWeak();
    }
    // Tarteel-model: leren van correcties (drempel voorzichtig persoonlijk maken)
    let learned = null;
    if (learn && isModel() && S.wordScore && S.wordScore[i] != null) {
      const list = to === 'ok' ? 'tCorr' : 'tMiss';
      settings[list] = (settings[list] || []).concat(S.wordScore[i]).slice(-30);
      learned = list;
      updatePersonalThr();
      saveSettings();
    }
    // FastConformer: onthouden hoe het model jouw uitspraak schrijft, of dit woord strenger beoordelen.
    let fcUndo = null;
    if (learn && settings.engine === 'fc') fcUndo = learnFromCorrection(i, to);
    render();
    renderStats();
    const mem = fcUndo ? '; de app onthoudt dit voor de volgende keer' : '';
    toast(to === 'ok' ? `"${w.d}" goed gerekend${mem}` : `"${w.d}" als fout gemarkeerd${mem}`, to === 'ok' ? '' : 'warn', {
      label: 'Ongedaan maken',
      fn: () => {
        if (learned) { settings[learned].pop(); updatePersonalThr(); saveSettings(); }
        if (fcUndo) fcUndo();
        correctWord(i, from, { learn: false });
      }
    });
  }

  const LEARN_MAX = 300, ALIAS_PER_WORD = 4;
  function saveLearn() { LEARN = null; saveSettings(); renderLearn(); }
  // Geeft een functie die het leren terugdraait, of null als er niets te leren viel.
  function learnFromCorrection(i, to) {
    const n = S.words[i].n, h = S.heardAt && S.heardAt[i];
    const oldAlias = (settings.fcAlias || []).slice(), oldStrict = (settings.fcStrict || []).slice();
    const undo = () => { settings.fcAlias = oldAlias; settings.fcStrict = oldStrict; saveLearn(); };
    if (to === 'ok') {
      if (!h || h === n || same(h, n)) return null; // niets nieuws (of geen uitschrift bekend)
      // Niet leren als het gehoorde woord een ander woord van deze ayah is (dan sloeg je dit woord over),
      // of als het er helemaal niet op lijkt (dan hoorde het model iets anders).
      const A = S.ayahs[S.words[i].ai];
      for (let k = A.start; k < A.end; k++) if (k !== i && same(h, S.words[k].n)) return null;
      const x = noAlef(h), y = noAlef(n);
      if (lev(x, y) / Math.max(x.length, y.length) > 0.6) return null;
      let al = (settings.fcAlias || []).filter(([a, b]) => !(a === n && b === h));
      al.push([n, h]);
      const mine = al.filter(([a]) => a === n);
      if (mine.length > ALIAS_PER_WORD) { const drop = mine[0]; al = al.filter(e => e !== drop); }
      settings.fcAlias = al.slice(-LEARN_MAX);
      settings.fcStrict = (settings.fcStrict || []).filter(a => a !== n);
    } else {
      if (S.status[i] !== 'err') return null;
      settings.fcStrict = (settings.fcStrict || []).filter(a => a !== n).concat(n).slice(-LEARN_MAX);
      settings.fcAlias = (settings.fcAlias || []).filter(([a]) => a !== n);
    }
    saveLearn();
    return undo;
  }
  function renderLearn() {
    const el = $('#learnInfo');
    if (!el) return;
    const a = (settings.fcAlias || []).length, s = (settings.fcStrict || []).length;
    el.hidden = settings.engine !== 'fc' || !(a + s);
    $('#learnSum').textContent = `Geleerd van jouw correcties: ${a} uitspra${a === 1 ? 'ak' : 'ken'} goedgekeurd, ${s} woord${s === 1 ? '' : 'en'} streng.`;
  }
  function showLearned() {
    $('#wpTitle').textContent = 'Geleerd van jouw correcties';
    const body = $('#wpBody');
    body.innerHTML = '';
    const draw = () => {
      body.innerHTML = '';
      const sec = (title, items, txt, del) => {
        const h = document.createElement('h4'); h.textContent = title; body.appendChild(h);
        const ul = document.createElement('ul'); ul.className = 'learn-list';
        if (!items.length) { const li = document.createElement('li'); li.className = 'empty'; li.textContent = 'Nog niets.'; ul.appendChild(li); }
        for (const it of items) {
          const li = document.createElement('li');
          const t = document.createElement('span'); t.dir = 'rtl'; t.textContent = txt(it);
          const x = document.createElement('button'); x.type = 'button'; x.className = 'link'; x.textContent = '✕'; x.title = 'Weghalen';
          x.onclick = () => { del(it); saveLearn(); draw(); };
          li.appendChild(t); li.appendChild(x); ul.appendChild(li);
        }
        body.appendChild(ul);
      };
      sec('Goedgekeurd (verwacht ← wat het model schreef)', (settings.fcAlias || []).slice().reverse(), ([n, h]) => `${n}  ←  ${h}`,
        it => { settings.fcAlias = settings.fcAlias.filter(e => e !== it); });
      sec('Streng beoordeeld', (settings.fcStrict || []).slice().reverse(), n => n,
        it => { settings.fcStrict = settings.fcStrict.filter(e => e !== it); });
      const p = document.createElement('p'); p.className = 'note';
      p.textContent = 'Tik tijdens het reciteren op een rood woord als je het wél goed zei: de app keurt die uitspraak dan voortaan goed. Tik op een groen woord als je het fout zei: dat woord wordt daarna strenger beoordeeld.';
      body.appendChild(p);
    };
    draw();
    const act = $('#wpActions');
    act.innerHTML = '';
    const forget = document.createElement('button');
    forget.type = 'button'; forget.className = 'btn ghost'; forget.textContent = 'Alles vergeten';
    forget.onclick = () => { settings.fcAlias = []; settings.fcStrict = []; saveLearn(); draw(); toast('De app is vergeten wat hij van je correcties leerde.'); };
    const close = document.createElement('button');
    close.type = 'button'; close.className = 'btn'; close.textContent = 'Sluiten';
    close.onclick = () => $('#wordsDlg').close();
    act.appendChild(forget); act.appendChild(close);
    $('#wordsDlg').showModal();
  }
  // uit een back-up: alleen korte Arabische woorden overnemen
  const okArWord = s => typeof s === 'string' && s.length > 0 && s.length <= 40 && /^[ء-ي]+$/.test(s);
  function mergeLearn(s) {
    const al = (settings.fcAlias || []).slice(), st = (settings.fcStrict || []).slice();
    for (const e of Array.isArray(s.fcAlias) ? s.fcAlias : []) {
      if (Array.isArray(e) && okArWord(e[0]) && okArWord(e[1]) && !al.some(([a, b]) => a === e[0] && b === e[1]) && !st.includes(e[0])) al.push([e[0], e[1]]);
    }
    for (const n of Array.isArray(s.fcStrict) ? s.fcStrict : []) if (okArWord(n) && !st.includes(n) && !al.some(([a]) => a === n)) st.push(n);
    settings.fcAlias = al.slice(-LEARN_MAX); settings.fcStrict = st.slice(-LEARN_MAX);
    LEARN = null;
  }

  function streak(days) {
    const d = new Date();
    if (!(days[dkey(d)] && days[dkey(d)].a)) d.setDate(d.getDate() - 1);
    let n = 0;
    while (days[dkey(d)] && days[dkey(d)].a) { n++; d.setDate(d.getDate() - 1); }
    return n;
  }

  /* ---------- Herhaalschema (spaced repetition) ---------- */
  // Per ayah: learned, int (dagen tot volgende herhaling), ease (groeifactor), due (datum), lr (laatst herhaald), di (pauze waarmee die dag begon).
  const addDays = n => { const d = new Date(); d.setDate(d.getDate() + n); return dkey(d); };
  // Hoe ging het, gemeten naar de lengte van de ayah? 4 = foutloos, 3 = bijna (1 misser, of hooguit 5%
  // van de woorden), 2 = matig (tot 15%), 1 = zwak (tot 35%), 0 = kwijt. Zonder lengte (Mijn woorden)
  // is het alles of niets.
  function srsGrade(miss, words) {
    if (!miss) return 4;
    if (miss <= 1) return 3;
    const part = words ? miss / words : 1;
    return part <= 0.05 ? 3 : part <= 0.15 ? 2 : part <= 0.35 ? 1 : 0;
  }
  function srsUpdate(r, err, hints, words) {
    const t = today();
    const q = srsGrade(err + hints, words);
    if (!r.learned) {
      Object.assign(r, { learned: 1, since: t, int: 1, ease: q <= 1 ? 2.1 : 2.3, lr: t, due: addDays(1) });
      return;
    }
    if (r.lr !== t) r.od = r.due && r.due <= t ? 1 : 0; // stond vandaag op het programma (voor het dagmaximum)
    const again = r.lr === t; // vaker op dezelfde dag herhalen verlengt de pauze niet nog eens
    if (q <= 2) {
      // Terugzetten vanaf de pauze waarmee de dag begon: twee keer matig op één dag telt niet dubbel.
      const base = again && r.di ? r.di : r.int;
      const next = Math.max(1, Math.round(base * [0, 0.25, 0.5][q]));
      if (!again || next < r.int) r.ease = Math.max(1.3, r.ease - (q === 2 ? 0.15 : 0.2));
      if (!again) r.di = r.int;
      r.int = Math.min(r.int, next);
    } else if (!again) {
      r.di = r.int;
      if (q === 4) { r.int = Math.max(r.int + 1, Math.round(r.int * r.ease)); r.ease = Math.min(3, r.ease + 0.05); }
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
    toast(added ? `${added} ${added === 1 ? 'ayah' : 'ayat'} toegevoegd aan je herhaalschema` : 'Deze ayat staan al in je herhaalschema');
  }

  // Wat staat er open, en wat daarvan doe je vandaag? Is het meer dan je maximum per dag, dan eerst de
  // zwakste ayat, en daarna de ayat die het langst over tijd zijn vergeleken met hun pauze.
  const daysLate = due => Math.max(0, Math.round((new Date(today() + 'T12:00') - new Date(due + 'T12:00')) / 864e5));
  function reviewToday() {
    const P = getProgress(), t = today(), open = [];
    let done = 0;
    for (const [k, r] of Object.entries(P.ayat)) {
      if (!r.learned) continue;
      if (r.due <= t) {
        const [s, a] = k.split(':').map(Number);
        open.push({ s, a, kind: r.int < 7 ? 'sabqi' : 'manzil', weak: strength(r) === 'weak' ? 1 : 0, late: (daysLate(r.due) + 1) / Math.max(1, r.int || 1) });
      } else if (r.lr === t && r.od) done++;
    }
    const max = +settings.maxRev || 0; // 0 = geen maximum
    const extra = settings.revExtra && settings.revExtra.day === t ? settings.revExtra.n : 0;
    const left = max ? Math.max(0, max + extra - done) : Infinity;
    const behind = max > 0 && open.length > 0 && open.length + done > max;
    let pick = open;
    if (open.length > left) {
      open.sort((x, y) => y.weak - x.weak || y.late - x.late || x.s - y.s || x.a - y.a);
      if (S.view === 'page' && PAGE_STARTS) {
        // per pagina oefenen: hele pagina's kiezen, anders krijg je veel pagina's voor één ayah
        const pages = new Map();
        for (const d of open) { const pg = pageOf(d.s, d.a); if (!pages.has(pg)) pages.set(pg, []); pages.get(pg).push(d); }
        pick = [];
        for (const list of pages.values()) { if (pick.length >= left) break; pick.push(...list); }
      } else pick = open.slice(0, left);
    }
    return { pick, open: open.length, done, max, behind };
  }
  // Ayat die vandaag herhaald moeten worden, samengevoegd tot aaneengesloten stukken.
  const MAX_REV = [0, 10, 20, 30, 50, 100];
  const dueRuns = () => mergeRuns(reviewToday().pick);
  function mergeRuns(list) {
    const due = list.slice();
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
    if (!p || p.done || p.unit === 'page') return null;
    const meta = S.list[p.surah - 1];
    if (!meta) return null;
    return { s: p.surah, from: p.ayah, to: Math.min(meta.count, p.ayah + p.perDay - 1) };
  }
  // Plan een stap verder zetten na het leren van een deel (ayat: na de laatste ayah; pagina: volgend deel).
  function advancePlan(g) {
    const p = settings.plan;
    if (!p) return;
    if (p.unit === 'page') {
      p.part = (p.part || 0) + 1;
      if (p.part >= p.parts) {
        p.part = 0;
        p.page += p.dir === 'down' ? -1 : 1;
        if (p.page < 1 || p.page > 604) p.done = true;
      }
    } else {
      const [sn, to] = g.keys[g.keys.length - 1];
      if (sn !== p.surah) { saveSettings(); return; }
      const meta = S.list[p.surah - 1];
      if (to < meta.count) p.ayah = to + 1;
      else {
        const next = p.surah + (p.dir === 'down' ? -1 : 1);
        if (next < 1 || next > 114) p.done = true;
        else { p.surah = next; p.ayah = 1; }
      }
    }
    settings.planAt = Date.now();
    saveSettings();
  }

  // Deel van een mushaf-pagina: de pagina wordt op ayah-grenzen in `parts` stukken van ongeveer
  // evenveel woorden verdeeld. Geeft [[surah, ayah], ...].
  async function portionKeys(page, part, parts) {
    const data = await loadPageData(page);
    const lens = data.v.map(v => v.w.length || 1);
    const total = lens.reduce((t, x) => t + x, 0);
    let before = 0;
    const keys = [];
    data.v.forEach((v, i) => {
      const mid = (before + lens[i] / 2) / total;
      before += lens[i];
      if (Math.min(parts - 1, Math.floor(mid * parts)) === part) keys.push(v.k.split(':').map(Number));
    });
    return keys;
  }
  const PART_NAMES = { 2: ['1e helft', '2e helft'], 4: ['1e kwart', '2e kwart', '3e kwart', '4e kwart'] };
  const planPageLabel = p => `Pagina ${p.page}${p.parts > 1 ? ' · ' + PART_NAMES[p.parts][p.part || 0] : ''}`;

  const rangeName = (s, from, to) => `${S.list[s - 1] ? S.list[s - 1].en : 'Surah ' + s} ${from === to ? from : from + '–' + to}`;
  const surahEn = s => (S.list[s - 1] ? S.list[s - 1].en : 'Surah ' + s);
  const keysName = keys => {
    const [s1, a1] = keys[0], [s2, a2] = keys[keys.length - 1];
    return s1 === s2 ? rangeName(s1, a1, a2) : `${surahEn(s1)} ${a1} – ${surahEn(s2)} ${a2}`;
  };
  const rangeKeys = (s, from, to) => { const k = []; for (let a = from; a <= to; a++) k.push([s, a]); return k; };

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

  const PAUSE = 'Even pauze: eerst je achterstand · toch leren';
  // Uitleg boven het dagplan als er meer openstaat dan je maximum per dag.
  function renderBacklog(R) {
    const box = $('#backlog');
    box.hidden = !R.behind;
    box.innerHTML = '';
    if (!R.behind) return;
    const p = document.createElement('p'), n = R.pick.length, rest = R.open - n;
    const days = Math.ceil(rest / R.max);
    p.textContent = n
      ? `Er staan ${R.open} ayat open. Vandaag ${n === 1 ? 'doe je er nog 1' : `doe je er nog ${n}`}, de zwakste eerst.${rest ? ` De rest verdeelt de app over ongeveer ${days} ${days === 1 ? 'dag' : 'dagen'}.` : ''}`
      : `Klaar voor vandaag ✓ De andere ${R.open} ayat verdeelt de app over ongeveer ${days} ${days === 1 ? 'dag' : 'dagen'}.`;
    box.appendChild(p);
    if (!n) {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'btn sm';
      b.textContent = `Nog ${Math.min(R.max, R.open)} herhalen`;
      b.onclick = () => {
        const e = settings.revExtra, t = today();
        settings.revExtra = { day: t, n: (e && e.day === t ? e.n : 0) + R.max };
        saveSettings(); renderPlan();
      };
      box.appendChild(b);
    }
  }
  function setMaxRev(v) {
    settings.maxRev = MAX_REV.includes(+v) ? +v : 30;
    settings.maxRevAt = Date.now();
    delete settings.revExtra;
    $('#maxRev').value = String(settings.maxRev);
    saveSettings(); renderStats();
  }

  function renderPlan() {
    if (!S.list.length) return;
    const P = getProgress(), R = reviewToday();
    renderBacklog(R);
    renderToday(P, R);
    const t = P.days[today()] || {};
    // Nieuw
    const box = $('#planNew');
    box.innerHTML = '';
    const nr = newRange();
    const pp = settings.plan;
    if (!settings.plan) {
      box.appendChild(planButton('Maak je plan', 'Kies waar je begint en hoeveel ayat of pagina per dag', openPlanDialog));
    } else if (pp.unit === 'page' && !pp.done) {
      const doneToday = (t.np || 0) >= 1;
      box.appendChild(planButton(planPageLabel(pp),
        doneToday ? 'Klaar voor vandaag ✓ · toch verder' : R.behind ? PAUSE : 'nieuw stuk · stap voor stap leren',
        async () => {
          let keys = [];
          try { keys = await portionKeys(pp.page, pp.part || 0, pp.parts); }
          catch (e) { toast('De pagina kon niet geladen worden. Controleer je internet.', 'warn'); return; }
          if (!keys.length) { advancePlan(null); renderPlan(); return; } // leeg deel (lange ayah): door naar het volgende
          startGuideKeys(keys, true, { page: pp.page });
        }));
      if (doneToday || R.behind) box.firstChild.classList.add('done');
    } else if (!nr) {
      box.innerHTML = '<p class="note">Je plan is helemaal af. Mashallah!</p>';
    } else {
      const doneToday = (t.n || 0) >= settings.plan.perDay;
      const cnt = nr.to - nr.from + 1;
      box.appendChild(planButton(rangeName(nr.s, nr.from, nr.to),
        doneToday ? `Klaar voor vandaag ✓ · toch verder` : R.behind ? PAUSE : `${cnt} nieuwe ayat · stap voor stap leren`,
        () => startGuideKeys(rangeKeys(nr.s, nr.from, nr.to), true)));
      if (doneToday || R.behind) box.firstChild.classList.add('done');
    }
    // Herhalen
    const runs = dueRuns();
    for (const kind of ['sabqi', 'manzil']) {
      const ul = $(kind === 'sabqi' ? '#planSabqi' : '#planManzil');
      ul.innerHTML = '';
      const list = runs.filter(r => r.kind === kind);
      if (!list.length) { ul.innerHTML = `<li class="empty">${R.behind ? 'Vandaag niets meer ✓' : 'Niets te herhalen ✓'}</li>`; continue; }
      // Bij oefenen per pagina: herhalen per mushaf-pagina in plaats van per reeks ayat.
      if (S.view === 'page' && PAGE_STARTS) {
        const pages = new Map();
        for (const r of list) for (let a = r.from; a <= r.to; a++) { const pg = pageOf(r.s, a); pages.set(pg, (pages.get(pg) || 0) + 1); }
        for (const [pg, n] of [...pages].sort((x, y) => x[0] - y[0])) {
          const li = document.createElement('li');
          li.appendChild(planButton(`Pagina ${pg}`, `${n} ayah${n === 1 ? '' : 's'} te herhalen · hele pagina uit je hoofd`, () => {
            setVis('hidden');
            loadPages(pg, pg);
          }));
          ul.appendChild(li);
        }
        continue;
      }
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
    const p = settings.plan || { unit: settings.view === 'page' ? 'page' : 'ayah', surah: settings.surah, ayah: 1, perDay: 3, page: settings.page || 1, parts: 2, dir: 'up' };
    const sel = $('#planSurah');
    if (!sel.options.length) for (const s of S.list) { const o = document.createElement('option'); o.value = s.n; o.textContent = `${s.n}. ${s.en}`; sel.appendChild(o); }
    $('#planUnit').value = p.unit === 'page' ? 'page' : 'ayah';
    sel.value = p.surah || settings.surah; $('#planAyah').value = p.ayah || 1; $('#planPer').value = p.perDay || 3;
    $('#planPage').value = p.page || settings.page || 1; $('#planParts').value = String(p.parts || 2);
    $('#planDir').value = p.dir || 'up';
    updatePlanDialog();
    $('#planDlg').showModal();
  }
  function updatePlanDialog() {
    const page = $('#planUnit').value === 'page';
    $('#planAyahFields').hidden = page;
    $('#planPageFields').hidden = !page;
    const o = $('#planDir').options;
    if (o && o.length >= 2) {
      o[0].textContent = page ? 'de volgende pagina (bijv. 1 → 2 → 3)' : 'de volgende surah (bijv. 2 → 3 → 4)';
      o[1].textContent = page ? 'de vorige pagina (bijv. 604 → 603 → 602)' : 'de vorige surah (bijv. 114 → 113 → 112)';
    }
    $('#planDirLbl').textContent = page ? 'Als de pagina af is, verder met' : 'Als de surah af is, verder met';
  }
  function savePlan() {
    const dir = $('#planDir').value === 'down' ? 'down' : 'up';
    if ($('#planUnit').value === 'page') {
      const parts = [1, 2, 4].includes(+$('#planParts').value) ? +$('#planParts').value : 2;
      settings.plan = { unit: 'page', page: clamp(+$('#planPage').value || 1, 1, 604), part: 0, parts, dir };
    } else {
      const s = clamp(+$('#planSurah').value || 1, 1, 114);
      const meta = S.list[s - 1];
      settings.plan = {
        unit: 'ayah', surah: s,
        ayah: clamp(+$('#planAyah').value || 1, 1, meta.count),
        perDay: clamp(+$('#planPer').value || 3, 1, 20),
        dir
      };
    }
    settings.planAt = Date.now();
    saveSettings();
    $('#planDlg').close();
    renderPlan();
    toast('Je plan is opgeslagen');
  }

  /* ---------- Vandaag: één knop door je dagplan ---------- */
  // Volgorde: herhalen, nieuwe stof, lastige plekken. Wat er nog te doen is, wordt telkens opnieuw
  // bepaald; stop je halverwege, dan gaat Start later vanzelf verder waar je was.
  const dayMarks = () => (settings.dayDone && settings.dayDone.day === today() ? settings.dayDone : { day: today() });
  function markDay(k) { settings.dayDone = { ...dayMarks(), [k]: 1 }; saveSettings(); }
  function dayState(P = getProgress(), R = reviewToday()) {
    const t = P.days[today()] || {}, m = dayMarks(), p = settings.plan;
    let nw; // geen | af | klaar | pauze | open
    if (!p) nw = 'geen';
    else if (p.done) nw = 'af';
    else if (m.nw || (p.unit === 'page' ? (t.np || 0) >= 1 : (t.n || 0) >= p.perDay)) nw = 'klaar';
    else nw = R.behind ? 'pauze' : 'open';
    const spots = weakSpots().length;
    return { rev: R.pick.length, revDone: R.done, nw, spots: m.weak ? 0 : Math.min(5, spots), weakDone: !!m.weak };
  }
  function newLabel() {
    const p = settings.plan;
    if (p.unit === 'page') return p.parts === 1 ? '1 pagina' : p.parts === 2 ? '½ pagina' : '¼ pagina';
    const r = newRange(), n = r ? r.to - r.from + 1 : 0;
    return `${n} ${n === 1 ? 'ayah' : 'ayat'}`;
  }
  function renderToday(P, R) {
    const st = dayState(P, R), n = streak(P.days);
    $('#dayStreak').textContent = `${n} ${n === 1 ? 'dag' : 'dagen'} op rij`;
    const learned = Object.values(P.ayat).some(r => r.learned);
    const rows = [
      ['Herhalen', st.rev ? `${st.rev} ${st.rev === 1 ? 'ayah' : 'ayat'}` : st.revDone ? 'klaar' : 'niets te herhalen', !st.rev],
      ['Nieuw leren', st.nw === 'open' ? newLabel() : { geen: 'nog geen plan', af: 'je plan is af', klaar: 'klaar', pauze: 'wacht op je achterstand' }[st.nw], st.nw === 'klaar' || st.nw === 'af'],
      ['Lastige plekken', st.spots ? `${st.spots} ${st.spots === 1 ? 'plek' : 'plekken'}` : st.weakDone ? 'klaar' : 'geen', !st.spots]
    ];
    const ul = $('#dayRows');
    ul.innerHTML = '';
    rows.forEach(([l, v, ok], i) => {
      const li = document.createElement('li');
      li.className = ok ? 'ok' : '';
      li.innerHTML = '<i aria-hidden="true"></i><span></span><span class="v"></span>';
      li.children[0].textContent = ok ? '✓' : String(i + 1);
      li.children[1].textContent = l; li.children[2].textContent = v;
      ul.appendChild(li);
    });
    $('#dayPlanBtn').hidden = st.nw !== 'geen' || !learned;
    // de knop
    const todo = [st.rev && `${st.rev} herhalen`, st.nw === 'open' && `${newLabel()} nieuw`, st.spots && `${st.spots} lastige ${st.spots === 1 ? 'plek' : 'plekken'}`].filter(Boolean);
    const empty = !learned && st.nw === 'geen';
    $('#dayBtn').classList.toggle('done', !todo.length && !empty);
    $('#dayBtnT').textContent = empty ? 'Maak je plan' : !todo.length ? 'Klaar voor vandaag ✓' : D || st.revDone || st.nw === 'klaar' || st.weakDone ? 'Ga verder' : 'Start';
    $('#dayBtnS').textContent = empty ? 'Kies waar je begint en hoeveel je per dag leert' : todo.length ? todo.join(' · ') : 'Tik om je nog te laten overhoren';
  }
  function startDay() {
    if (S.list.length !== 114) return;
    if (D) { showTab('reciteer'); return; }
    const st = dayState();
    if (!st.rev && st.nw !== 'open' && !st.spots) {
      if (st.nw === 'geen' && !Object.values(getProgress().ayat).some(r => r.learned)) openPlanDialog(); else startQuiz(0);
      return;
    }
    if (G) endGuide();
    stopDrills();
    D = { skip: new Set(), page: S.view === 'page', cur: null, wait: false, newDone: false };
    dayNext();
  }
  async function dayNext() {
    const d = D;
    if (!d) return;
    d.cur = null; d.wait = false;
    const R = reviewToday(), st = dayState(getProgress(), R);
    // 1. herhalen
    const due = R.pick.filter(x => !d.skip.has(x.s + ':' + x.a));
    if (due.length) {
      let load, name, keys;
      if (d.page && PAGE_STARTS) {
        const pg = Math.min(...due.map(x => pageOf(x.s, x.a)));
        keys = due.filter(x => pageOf(x.s, x.a) === pg).map(x => x.s + ':' + x.a);
        name = `Pagina ${pg}`; load = () => loadPages(pg, pg, true);
      } else {
        const runs = mergeRuns(due), r = runs.find(x => x.kind === 'sabqi') || runs[0];
        keys = rangeKeys(r.s, r.from, r.to).map(k => k.join(':'));
        name = rangeName(r.s, r.from, r.to); load = () => loadRange(r.s, r.from, r.to, true);
      }
      d.cur = { name, keys, left: due.length, done: R.done };
      const cur = d.cur, before = S.items;
      S.visOverride = 'hidden';
      renderGuide();
      await load();
      if (D !== d || d.cur !== cur) return;
      if (S.items === before) { endDay(); return; } // laden mislukt: de melding staat in beeld
      startListening();
      return;
    }
    S.visOverride = null;
    // 2. nieuwe stof
    if (st.nw === 'open' && !d.newDone) {
      const p = settings.plan;
      let keys = [], page = 0;
      if (p.unit === 'page') {
        try {
          // een leeg deel (lange ayah) overslaan
          for (let i = 0; i < 8 && !keys.length && !p.done; i++) { page = p.page; keys = await portionKeys(p.page, p.part || 0, p.parts); if (!keys.length) advancePlan(null); }
        } catch { toast('De pagina kon niet geladen worden. Controleer je internet.', 'warn'); if (D === d) stopDay(); return; }
        if (D !== d) return;
      } else { const r = newRange(); if (r) keys = rangeKeys(r.s, r.from, r.to); }
      if (keys.length) { startGuideKeys(keys, true, page ? { page } : undefined, true); return; }
    }
    // 3. lastige plekken
    if (st.spots) { startWeakDrill(true); return; }
    dayDone();
  }
  function dayReviewFinished() {
    const d = D, cur = d.cur, { err, hints } = errHints();
    for (const k of cur.keys) d.skip.add(k); // in deze ronde niet nog eens
    d.wait = true;
    if (!err && !hints) {
      toast(`${cur.name} foutloos ✓`);
      setTimeout(() => { if (D === d && d.cur === cur && S.finished) dayNext(); }, 1200);
    } else {
      toast(`${cur.name}: ${resultText({ err, hints })}`, 'warn');
    }
    renderGuide();
  }
  function daySkip() {
    for (const k of D.cur.keys) D.skip.add(k);
    stopListening(); stopAudio();
    dayNext();
  }
  function endDay() {
    if (!D) return;
    D = null;
    S.visOverride = null;
    renderGuide(); render(); renderPlan();
  }
  // Stoppen of klaar: terug naar Vandaag, en naar de mushaf-pagina's als je per pagina oefent.
  function stopDay() {
    const page = D && D.page;
    stopDrills();
    if (G) endGuide();
    endDay();
    showTab('vandaag');
    if (page && S.view !== 'page') { stayOnTab = true; loadPages(settings.page || 1, settings.pageTo || settings.page || 1); }
  }
  function dayDone() {
    stopDay();
    const P = getProgress(), st = dayState(P), t = P.days[today()] || {}, n = streak(P.days);
    showDialog(st.rev ? 'Bijna klaar' : 'Klaar voor vandaag!',
      [[st.revDone, 'herhaald'], [t.n || 0, 'nieuw geleerd'], [n, n === 1 ? 'dag op rij' : 'dagen op rij']],
      [st.rev ? `Je hebt ${st.rev} ${st.rev === 1 ? 'ayah' : 'ayat'} overgeslagen. Die blijven klaarstaan bij Vandaag.` : 'Mashallah, je hebt alles van vandaag gedaan.'],
      [{ label: 'Sluiten', primary: true, fn: () => {} }]);
  }

  /* ---------- Leermodus: stap voor stap ---------- */
  let G = null; // { keys, steps, i, tries, isPlan, plan }
  let T = null;  // overhoren: { qs, i, res, surah }; lastige plekken: ook weak: true, en per vraag from/to
  let MD = null; // gelijkende ayat oefenen: { pair, list, steps, i, res }
  let D = null;  // de dagoefening (Vandaag): { skip, page, cur, wait, newDone }
  function buildSteps(keys) {
    const multi = new Set(keys.map(k => k[0])).size > 1;
    const name = ([sn, a]) => multi ? `${surahEn(sn)} ${a}` : `ayah ${a}`;
    const st = [];
    keys.forEach((k, i) => {
      st.push({ t: 'listen', keys: [k], times: 3, label: `Luister 3× naar ${name(k)}` });
      st.push({ t: 'recite', keys: [k], vis: 'visible', max: 2, label: `Reciteer ${name(k)} terwijl je meeleest` });
      st.push({ t: 'recite', keys: [k], vis: 'hints', max: 1, label: `Reciteer ${name(k)} met alleen het eerste woord` });
      st.push({ t: 'recite', keys: [k], vis: 'hidden', max: 1, label: `Reciteer ${name(k)} uit je hoofd` });
      if (i > 0) st.push({ t: 'recite', keys: keys.slice(0, i + 1), vis: 'hidden', max: i + 1, label: `Reciteer ${name(keys[0])} t/m ${name(k)} achter elkaar uit je hoofd` });
    });
    return st;
  }
  function startGuide(s, from, to, isPlan) { startGuideKeys(rangeKeys(s, from, to), isPlan); }
  function startGuideKeys(keys, isPlan, plan, fromDay) {
    if (fromDay !== true) endDay();
    G = { keys, steps: buildSteps(keys), i: 0, tries: 0, isPlan: !!isPlan, plan: plan || null };
    runStep();
  }
  // Ayat laden in de ayat-weergave; mag over meerdere surahs gaan.
  async function loadKeys(keys, keepGuide) {
    toRecite();
    const sn = keys[0][0];
    if (keys.every(k => k[0] === sn)) return loadRange(sn, keys[0][1], keys[keys.length - 1][1], keepGuide);
    if (!keepGuide && G) endGuide();
    stopListening(); stopAudio();
    setStatus('Tekst laden…');
    const items = [];
    try {
      for (const [s2, a] of keys) { const ayat = await loadSurahText(s2); if (ayat[a - 1]) items.push({ ...ayat[a - 1], sn: s2 }); }
    } catch (e) { setStatus(`De tekst kon niet geladen worden. Controleer je internetverbinding. (${e.message})`, true); return; }
    S.view = 'ayah'; settings.view = 'ayah'; saveSettings(); updateUnitUi();
    S.items = items; S.surah = S.list[sn - 1];
    S.from = keys[0][1]; S.to = keys.filter(k => k[0] === sn).slice(-1)[0][1];
    $('#surahSel').value = sn;
    $('#surahAr').textContent = [...new Set(keys.map(k => k[0]))].map(n => S.list[n - 1].ar).join(' · ');
    $('#surahMeta').textContent = keysName(keys);
    heardFinal = ''; showHeard('', '');
    build();
    renderStats();
  }
  async function runStep() {
    if (!G) return;
    const g = G, step = g.steps[g.i];
    renderGuide();
    await loadKeys(step.keys, true);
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
    const cnt = g.keys.length;
    const P = getProgress();
    const d = P.days[today()] || { a: 0, w: 0, e: 0 };
    d.n = (d.n || 0) + cnt;
    if (g.isPlan && g.plan && g.plan.page) d.np = (d.np || 0) + 1; // deel van een pagina geleerd
    P.days[today()] = d;
    store.set('hifz:progress', P);
    if (g.isPlan) { advancePlan(g); markDay('nw'); }
    if (D) { renderStats(); toast(`${keysName(g.keys)} geleerd ✓`); D.newDone = true; dayNext(); return; }
    if (g.plan && g.plan.page) loadPages(g.plan.page, g.plan.page); else loadKeys(g.keys);
    showDialog('Goed gedaan!',
      [[cnt, cnt === 1 ? 'ayah geleerd' : 'ayat geleerd'], [g.steps.length, 'stappen'], ['morgen', 'eerste herhaling']],
      [`Je hebt ${keysName(g.keys)} geleerd. Ze staan nu in je herhaalschema.`],
      [{ label: 'Sluiten', primary: true, fn: () => {} }]);
  }
  function endGuide() {
    G = null;
    S.visOverride = null;
    renderGuide();
    render();
  }
  function renderGuide() {
    updateFocus();
    const el = $('#guide');
    $('#gSkip').textContent = D && D.wait && !G && !T ? 'Volgende' : 'Overslaan';
    if (D && D.cur && !G && !T && !MD) {
      el.hidden = false;
      $('#gStep').textContent = 'Vandaag · herhalen';
      $('#gTitle').textContent = D.cur.name;
      $('#gHint').textContent = D.wait ? 'Bekijk waar het misging. Tik op Volgende om verder te gaan, of op Opnieuw om het nog eens te proberen.'
        : `Reciteer uit je hoofd. Nog ${D.cur.left} ${D.cur.left === 1 ? 'ayah' : 'ayat'} te herhalen.`;
      $('#gBar').style.width = Math.round(100 * D.cur.done / Math.max(1, D.cur.done + D.cur.left)) + '%';
      return;
    }
    if (T || MD) {
      el.hidden = false;
      if (T) {
        const q = T.qs[T.i];
        $('#gStep').textContent = `${T.weak ? 'Lastige plekken' : 'Overhoren'} · vraag ${T.i + 1} van ${T.qs.length}`;
        $('#gTitle').textContent = `${surahEn(q.s)} ${q.s}:${q.a}`;
        $('#gHint').textContent = !T.weak ? 'Luister naar het begin en reciteer verder uit je hoofd, tot het einde van de volgende ayah.'
          : q.a === 1 && q.from < 3 ? 'Begin bij het begin van de surah. De app stopt vanzelf na de lastige plek.'
          : 'Luister naar de woorden ervoor en reciteer verder. De app stopt vanzelf na de lastige plek.';
        $('#gBar').style.width = (100 * T.i / T.qs.length) + '%';
      } else {
        const st = MD.steps[MD.i];
        $('#gStep').textContent = `Gelijkende ayat · ${MD.i + 1} van 2`;
        $('#gTitle').textContent = `Reciteer ${surahEn(st.target[0])} ${st.target[0]}:${st.target[1]}`;
        $('#gHint').textContent = st.keys.length > 1 ? 'De ayah ervoor staat er al. Reciteer daarna de juiste variant uit je hoofd.' : 'Dit is de eerste ayah van de surah. Reciteer hem uit je hoofd.';
        $('#gBar').style.width = (50 * MD.i) + '%';
      }
      return;
    }
    if (!G) { el.hidden = true; return; }
    el.hidden = false;
    const step = G.steps[G.i];
    $('#gStep').textContent = `Stap ${G.i + 1} van ${G.steps.length} · ${keysName(G.keys)}`;
    $('#gTitle').textContent = step.label;
    $('#gHint').textContent = step.t === 'listen'
      ? 'Luister goed en lees mee. De volgende stap begint vanzelf.'
      : `De microfoon gaat vanzelf aan. Maximaal ${step.max} fout${step.max === 1 ? '' : 'en'} om door te gaan.${G.tries ? ` Poging ${G.tries + 1}.` : ''}`;
    $('#gBar').style.width = (100 * G.i / G.steps.length) + '%';
  }

  /* ---------- Mutashabihat: ayat die op elkaar lijken ---------- */
  // Index van woordparen over de hele Koran (quran-simple-clean, zonder tashkeel). Gelijkenis tussen
  // twee ayat = aantal gedeelde woordparen / woordparen van de kortste.
  const Q = { ayat: null, index: null, byKey: null, p: null };
  const bigramsOf = words => { const w = words.map(noAlef), b = new Set(); for (let i = 0; i + 1 < w.length; i++) b.add(w[i] + ' ' + w[i + 1]); return b; };
  function loadQuranIndex() {
    if (Q.p) return Q.p;
    Q.p = (async () => {
      const d = await getJSON(`${API}/quran/quran-simple-clean`);
      const ayat = [], index = new Map();
      for (const su of d.surahs) for (const a of su.ayahs) {
        let w = a.text.replace(/﻿/g, '').split(/\s+/).map(norm).filter(Boolean);
        if (a.numberInSurah === 1 && su.number !== 1 && su.number !== 9 && w.length > 4 && BISM.every((b, i) => w[i] === b)) w = w.slice(4);
        const id = ayat.length, bg = bigramsOf(w);
        ayat.push({ s: su.number, a: a.numberInSurah, w, bg });
        for (const b of bg) { let l = index.get(b); if (!l) index.set(b, l = []); l.push(id); }
      }
      Q.ayat = ayat; Q.index = index; Q.byKey = new Map(ayat.map((x, i) => [x.s + ':' + x.a, i]));
      return Q;
    })().catch(e => { Q.p = null; throw e; });
    return Q.p;
  }
  function sharedCounts(bg) {
    const n = new Map();
    for (const b of bg) for (const id of (Q.index.get(b) || [])) n.set(id, (n.get(id) || 0) + 1);
    return n;
  }
  // Langste reeks woorden die twee ayat letterlijk gemeen hebben (op genormaliseerde woorden).
  function longestRun(x, y) {
    const a = x.map(noAlef), b = y.map(noAlef);
    let best = 0, prev = new Array(b.length + 1).fill(0);
    for (let i = 1; i <= a.length; i++) {
      const cur = new Array(b.length + 1).fill(0);
      for (let j = 1; j <= b.length; j++) if (a[i - 1] === b[j - 1]) { cur[j] = prev[j - 1] + 1; if (cur[j] > best) best = cur[j]; }
      prev = cur;
    }
    return best;
  }
  // Mutashabihat: ayat die letterlijk gelijk zijn, of een zin van minstens 5 woorden delen die ≥ 40%
  // van de kortste ayah is (een gangbaar slot als "الحمد لله رب العالمين" telt dus niet).
  function similarAyat(s, a) {
    if (!Q.ayat) return [];
    const id = Q.byKey.get(s + ':' + a), x = Q.ayat[id];
    if (!x || x.w.length < 3) return [];
    const out = [];
    for (const [j, n] of sharedCounts(x.bg)) {
      if (j === id || n < 2) continue;
      const y = Q.ayat[j], run = longestRun(x.w, y.w);
      const same = run === x.w.length && run === y.w.length; // letterlijk dezelfde ayah (bijv. 55:13 en 55:16)
      if (same || (run >= 5 && run / Math.min(x.w.length, y.w.length) >= 0.4)) out.push({ s: y.s, a: y.a, run, score: run / Math.min(x.w.length, y.w.length) });
    }
    return out.sort((p, q) => q.run - p.run || q.score - p.score).slice(0, 5);
  }
  // Waar in de Koran passen deze (gehoorde) woorden het best? -> [{ id, s, a, score }]
  function searchWords(words) {
    const bg = bigramsOf(words);
    if (!Q.ayat || bg.size < 2) return { bg, res: [] };
    const res = [...sharedCounts(bg)].map(([id, n]) => ({ id, s: Q.ayat[id].s, a: Q.ayat[id].a, score: n / bg.size })).sort((p, q) => q.score - p.score);
    return { bg, res };
  }
  // Afgedwaald naar een andere (gelijkende) ayah? Vergelijk met de verwachte ayah en de volgende.
  let lastMutWarn = 0;
  function checkElsewhere(words) {
    if (!Q.ayat || !S.words.length || words.length < 3 || Date.now() - lastMutWarn < 10000) return false;
    const { bg, res } = searchWords(words);
    if (!res.length) return false;
    const cur = S.words[Math.min(S.p, S.words.length - 1)];
    const ai = cur ? cur.ai : 0;
    const expected = [S.ayahs[ai], S.ayahs[ai + 1]].filter(Boolean).map(A => Q.byKey.get(A.sn + ':' + A.num));
    const expScore = Math.max(0, ...res.filter(r => expected.includes(r.id)).map(r => r.score));
    const best = res.find(r => !expected.includes(r.id));
    if (!best || best.score < 0.6 || best.score - expScore < 0.25) return false;
    lastMutWarn = Date.now();
    const here = S.ayahs[ai];
    toast(`Let op: dit is ${surahEn(best.s)} ${best.s}:${best.a}. Je zit in ${surahEn(here.sn)} ${here.sn}:${here.num}; ga verder bij het omlijnde woord.`, 'warn', {
      label: 'Toon beide',
      fn: () => showSimilarDialog(here.sn, here.num, [{ s: best.s, a: best.a, score: best.score }], true)
    });
    return true;
  }
  async function showSimilarDialog(s, a, list, fromRecitation) {
    // met vertaling aan: de betekenis van beide ayat erbij, zodat je het verschil ziet
    const trLines = [];
    if (trOn()) {
      for (const x of [{ s, a }, ...list.slice(0, 3)]) {
        try { const t = (await loadTranslation(x.s, settings.tr))[x.a - 1]; if (t) trLines.push(`${x.s}:${x.a} — ${t}`); } catch { /* zonder vertaling */ }
      }
    }
    showDialog(fromRecitation ? 'Mutashabiha' : `Lijkt op ${surahEn(s)} ${s}:${a}`, [],
      [fromRecitation ? `Je reciteerde iets dat bijna gelijk is aan een andere ayah. Je bent nu bij ${surahEn(s)} ${s}:${a}.` : 'Deze ayat lijken sterk op elkaar. Let op waar ze verschillen.',
       ...list.map(x => ({ l: `${surahEn(x.s)} ${x.s}:${x.a}`, v: x.run ? `zelfde zin van ${x.run} woorden` : `${Math.round(100 * x.score)}% gelijk` })),
       ...trLines],
      [...list.slice(0, 2).map(x => ({ label: `Open ${x.s}:${x.a}`, fn: () => loadRange(x.s, Math.max(1, x.a - 1), Math.min(S.list[x.s - 1].count, x.a + 1)) })),
       { label: 'Verschillen oefenen', fn: () => { const pr = [s + ':' + a, list[0].s + ':' + list[0].a].sort(cmpKey); showMutPair({ key: pr.join('|'), A: pr[0].split(':').map(Number), B: pr[1].split(':').map(Number), run: list[0].run }, null); } },
       { label: 'Sluiten', primary: true, fn: () => {} }]);
  }
  // ≈-knopjes bij ayat die op een andere ayah lijken.
  function decorateSimilar() {
    if (!Q.ayat || !S.ayahs.length || !document.createElement) return;
    for (const A of S.ayahs) {
      const list = similarAyat(A.sn, A.num);
      if (!list.length || A.simEl) continue;
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'sim-mark';
      b.textContent = '≈';
      b.title = 'Lijkt op: ' + list.map(x => `${x.s}:${x.a}`).join(', ');
      b.onclick = ev => { ev.stopPropagation && ev.stopPropagation(); showSimilarDialog(A.sn, A.num, list, false); };
      const host = A.els[A.els.length - 1];
      if (host) host.appendChild(b);
      A.simEl = b;
    }
  }


  /* ---------- Opstapwoorden ---------- */
  // Woorden die al klaarstaan (zichtbaar, tellen niet als fout): het begin van een toetsvraag, of de
  // ayah vóór een gelijkende ayah. De herkenning begint pas na deze woorden.
  function presetPrompt(n) {
    n = Math.min(n, S.words.length);
    for (let i = 0; i < n; i++) S.status[i] = 'prompt';
    S.p = n; S.mism = 0;
    if (typeof M !== 'undefined') M.utt = null;
    render();
  }
  function stopDrills() {
    if (!T && !MD) return;
    T = null; MD = null;
    S.visOverride = null; S.stopAt = 0;
    for (const w of S.words) w.diff = false;
    renderGuide();
    render();
  }
  const errHints = () => ({
    err: S.status.filter(x => x === 'err').length,
    hints: S.status.filter(x => x === 'hint').length + S.ayahs.reduce((t, a) => t + a.peeks, 0)
  });
  const resultText = r => r.skipped ? 'overgeslagen' : !r.err && !r.hints ? 'foutloos'
    : `${r.err} fout${r.err === 1 ? '' : 'en'}${r.hints ? `, ${r.hints} hint${r.hints === 1 ? '' : 's'}` : ''}`;

  /* ---------- Overhoren ---------- */
  // Zoals een leraar: de app geeft het begin van een ayah die je kent, jij reciteert verder (die ayah
  // en de volgende). Zwakke en vandaag te herhalen ayat komen vaker aan de beurt.
  function quizCandidates(onlySurah) {
    const P = getProgress(), td = today(), out = [];
    for (const [k, r] of Object.entries(P.ayat)) {
      if (!r.learned) continue;
      const [sn, a] = k.split(':').map(Number);
      if (!S.list[sn - 1] || (onlySurah && sn !== onlySurah)) continue;
      out.push({ s: sn, a, w: strength(r) === 'weak' ? 3 : r.due <= td ? 2 : 1 });
    }
    return out;
  }
  function pickQuiz(n, onlySurah) {
    const cands = quizCandidates(onlySurah), out = [];
    while (out.length < n && cands.length) {
      const tot = cands.reduce((t, c) => t + c.w, 0);
      let x = Math.random() * tot, j = 0;
      while (j < cands.length - 1 && (x -= cands[j].w) > 0) j++;
      const c = cands.splice(j, 1)[0];
      // liever geen twee vragen vlak na elkaar in dezelfde surah (als er genoeg keus is)
      if (out.some(o => o.s === c.s && Math.abs(o.a - c.a) <= 1) && cands.length >= n - out.length) continue;
      out.push(c);
    }
    return out;
  }
  function startQuiz(onlySurah) {
    if (S.list.length !== 114) return;
    const qs = pickQuiz(5, onlySurah);
    if (qs.length < (onlySurah ? 1 : 2)) {
      toast(onlySurah ? 'Je kent nog geen ayat uit deze surah. Leer er eerst een paar.' : 'Leer eerst een paar ayat, dan kan de app je overhoren.', 'warn');
      return;
    }
    endDay();
    if (G) endGuide();
    MD = null;
    T = { qs, i: 0, res: [], surah: onlySurah || 0 };
    runQuizStep();
  }
  // Het begin van de ayah laten horen: woord voor woord (woordaudio van quran.com).
  const promptAudio = typeof Audio === 'function' ? new Audio() : null;
  function playWords(locs) {
    return locs.reduce((pr, loc) => pr.then(() => new Promise(res => {
      if (!promptAudio || !T) return res();
      let done = false;
      const end = () => { if (!done) { done = true; res(); } };
      promptAudio.onended = end; promptAudio.onerror = end;
      setTimeout(end, 4000);
      promptAudio.src = wordAudioUrl(loc);
      const pl = promptAudio.play && promptAudio.play();
      if (pl && pl.catch) pl.catch(end);
    })), Promise.resolve());
  }
  async function runQuizStep() {
    const t = T;
    if (!t) return;
    if (t.weak) { runWeakStep(t); return; }
    const idx = t.i, q = t.qs[idx], meta = S.list[q.s - 1];
    const keys = [[q.s, q.a]];
    if (q.a < meta.count) keys.push([q.s, q.a + 1]);
    renderGuide();
    await loadKeys(keys, true);
    if (T !== t || t.i !== idx) return;
    S.visOverride = 'hidden';
    const A = S.ayahs[0], len = A.end - A.start;
    const k = Math.max(1, Math.min(3, len - 1, Math.ceil(len / 3)));
    presetPrompt(A.start + k);
    if (S.p >= S.words.length) { quizStepFinished(true); return; } // niets meer te reciteren
    renderGuide();
    const locs = [];
    for (let j = 1; j <= k; j++) locs.push(`${q.s}:${q.a}:${j}`);
    await playWords(locs);
    if (T === t && t.i === idx && !S.finished) startListening();
  }
  function quizStepFinished(skipped) {
    const t = T;
    if (!t) return;
    stopListening(); stopAudio();
    const q = t.qs[t.i], { err, hints } = errHints();
    const r = { s: q.s, a: q.a, err, hints, skipped: !!skipped };
    t.res.push(r);
    if (t.weak && !skipped) saveWeakStep(q);
    if (!skipped) toast(!err && !hints ? 'Foutloos! ✓' : resultText(r), err + hints ? 'warn' : '');
    const idx = t.i;
    setTimeout(() => {
      if (T !== t || t.i !== idx) return;
      t.i++;
      if (t.i >= t.qs.length) quizDone(); else runQuizStep();
    }, skipped ? 0 : 1200);
  }
  function quizDone() {
    const t = T;
    if (t.weak) { weakDone(); return; }
    stopDrills();
    const done = t.res.filter(r => !r.skipped), perfect = done.filter(r => !r.err && !r.hints).length;
    const P = getProgress();
    P.quiz = P.quiz || { n: 0, perfect: 0, rounds: 0 };
    P.quiz.n += done.length; P.quiz.perfect += perfect; P.quiz.rounds += 1;
    store.set('hifz:progress', P);
    renderStats();
    showDialog('Overhoring klaar',
      [[done.length ? Math.round(100 * perfect / done.length) + '%' : '–', 'foutloos'], [perfect, 'goed'], [done.length - perfect, 'met fouten']],
      t.res.map(r => ({ l: `${surahEn(r.s)} ${r.s}:${r.a}`, cls: r.skipped ? '' : !r.err && !r.hints ? 'good' : 'bad', v: resultText(r) })),
      [{ label: 'Sluiten', fn: () => {} }, { label: 'Nog een ronde', primary: true, fn: () => startQuiz(t.surah) }]);
  }

  /* ---------- Lastige plekken ---------- */
  // Zwakke woorden die dicht bij elkaar staan, vormen samen één plek.
  function weakSpots() {
    const out = [];
    for (const [k, r] of Object.entries(getProgress().ayat)) {
      if (!r.ww) continue;
      const [s, a] = k.split(':').map(Number);
      let cur = null;
      for (const i of Object.keys(r.ww).map(Number).sort((x, y) => x - y)) {
        if (cur && i - cur.to <= 2 && i - cur.from < 8) { cur.to = i; cur.w = Math.max(cur.w, r.ww[i]); }
        else out.push(cur = { s, a, from: i, to: i, w: r.ww[i] });
      }
    }
    return out;
  }
  function startWeakDrill(fromDay) {
    if (S.list.length !== 114) return;
    if (fromDay !== true) endDay();
    // zwakste eerst, gelijke in willekeurige volgorde
    const qs = weakSpots().map(q => ({ q, x: Math.random() })).sort((x, y) => y.q.w - x.q.w || x.x - y.x).slice(0, 5).map(x => x.q);
    if (!qs.length) { toast('Nog geen lastige plekken. Reciteer met verborgen tekst, dan onthoudt de app waar je hapert.'); return; }
    if (G) endGuide();
    MD = null;
    T = { qs, i: 0, res: [], weak: true };
    runQuizStep();
  }
  // Voorgezegd wordt alles tot twee woorden vóór de plek; begint de plek vooraan, dan de ayah ervoor.
  async function runWeakStep(t) {
    const idx = t.i, q = t.qs[idx];
    const withPrev = q.from < 3 && q.a > 1;
    renderGuide();
    await loadKeys(withPrev ? [[q.s, q.a - 1], [q.s, q.a]] : [[q.s, q.a]], true);
    if (T !== t || t.i !== idx) return;
    S.visOverride = 'hidden';
    const A = S.ayahs[S.ayahs.length - 1];
    if (!A || A.start + q.from >= A.end) { quizStepFinished(true); return; }
    S.stopAt = Math.min(A.end, A.start + q.to + 3);
    const n = Math.max(A.start, A.start + q.from - 2);
    presetPrompt(n);
    const locs = [];
    for (let i = Math.max(0, n - 3); i < n; i++) {
      const B = S.ayahs[S.words[i].ai];
      let qw = null;
      try { qw = await loadQcWords(B.sn, B.num); } catch { /* zonder internet: eigen telling */ }
      if (T !== t || t.i !== idx) return;
      locs.push(`${B.sn}:${B.num}:${qcIndexOf(i, qw)}`);
    }
    await playWords(locs);
    if (T === t && t.i === idx && !S.finished) startListening();
  }
  function saveWeakStep(q) {
    const A = S.ayahs[S.ayahs.length - 1], P = getProgress(), r = P.ayat[q.s + ':' + q.a];
    if (!r) return;
    markWeak(r, A, A.start, Math.min(A.end, S.p));
    store.set('hifz:progress', P);
    refreshWeak(); render(); renderStats();
  }
  function weakDone() {
    const t = T;
    stopDrills();
    markDay('weak');
    if (D) { renderStats(); dayNext(); return; }
    const done = t.res.filter(r => !r.skipped), good = done.filter(r => !r.err && !r.hints).length, left = weakSpots().length;
    showDialog('Lastige plekken geoefend',
      [[good, 'goed'], [done.length - good, 'nog lastig'], [left, left === 1 ? 'plek over' : 'plekken over']],
      [...t.res.map(r => ({ l: `${surahEn(r.s)} ${r.s}:${r.a}`, cls: r.skipped ? '' : !r.err && !r.hints ? 'good' : 'bad', v: resultText(r) })),
       'Een plek verdwijnt als je hem een paar keer goed uit je hoofd zegt.'],
      [{ label: 'Sluiten', primary: !left, fn: () => {} }, ...(left ? [{ label: 'Nog een ronde', primary: true, fn: () => startWeakDrill() }] : [])]);
  }

  /* ---------- Gelijkende ayat (mutashabihat) oefenen ---------- */
  const cmpKey = (x, y) => { const [a1, b1] = x.split(':').map(Number), [a2, b2] = y.split(':').map(Number); return a1 - a2 || b1 - b2; };
  // Welke woorden hebben twee ayat gemeen (langste gemeenschappelijke reeks)? -> [maskA, maskB]
  function lcsMask(x, y) {
    const a = x.map(noAlef), b = y.map(noAlef), n = a.length, m = b.length;
    const L = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = a[i] === b[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
    const ma = new Array(n).fill(false), mb = new Array(m).fill(false);
    let i = 0, j = 0;
    while (i < n && j < m) {
      if (a[i] === b[j]) { ma[i] = mb[j] = true; i++; j++; }
      else if (L[i + 1][j] >= L[i][j + 1]) i++; else j++;
    }
    return [ma, mb];
  }
  // Ruimer dan similarAyat (de ≈-tekens): ook ayat die op meerdere plekken net anders zijn, zoals 2:58 en
  // 7:161. Gelijk = woorden die in dezelfde volgorde in beide ayat staan (≥ 5 woorden en ≥ 60% van de kortste).
  function mutSimilar(sn, a) {
    if (!Q.ayat) return [];
    const id = Q.byKey.get(sn + ':' + a), x = Q.ayat[id];
    if (!x || x.w.length < 4) return [];
    const out = [];
    for (const [j, n] of sharedCounts(x.bg)) {
      if (j === id || n < 2) continue;
      const y = Q.ayat[j], short = Math.min(x.w.length, y.w.length);
      const [m] = lcsMask(x.w, y.w), l = m.filter(Boolean).length;
      if (l >= 5 && l / short >= 0.6) out.push({ s: y.s, a: y.a, run: l, same: l === x.w.length && l === y.w.length, score: l / short });
    }
    return out.sort((p1, p2) => p2.score - p1.score || p2.run - p1.run).slice(0, 5);
  }
  // Paren gelijkende ayat waarvan je er minstens één kent (letterlijk gelijke ayat tellen niet: daar valt
  // geen verschil te oefenen).
  let mutCache = null;
  function mutPairs() {
    if (!Q.ayat) return [];
    const P = getProgress();
    const learned = Object.keys(P.ayat).filter(k => P.ayat[k].learned);
    const sig = learned.length + ':' + Object.keys(P.mut || {}).length;
    if (mutCache && mutCache.sig === sig) return mutCache.list;
    const L = new Set(learned), seen = new Set(), out = [];
    for (const k of learned) {
      const [sn, a] = k.split(':').map(Number);
      for (const y of mutSimilar(sn, a)) {
        const k2 = y.s + ':' + y.a, pair = [k, k2].sort(cmpKey), key = pair.join('|');
        if (seen.has(key)) continue;
        seen.add(key);
        if (y.same) continue; // letterlijk gelijk: geen verschil om te oefenen
        out.push({ key, A: pair[0].split(':').map(Number), B: pair[1].split(':').map(Number), run: y.run, both: L.has(pair[0]) && L.has(pair[1]), done: (P.mut || {})[key] || '' });
      }
    }
    out.sort((p1, p2) => (p2.both - p1.both) || ((p1.done ? 1 : 0) - (p2.done ? 1 : 0)) || p2.run - p1.run);
    mutCache = { sig, list: out };
    return out;
  }
  async function ayahTokens(sn, a) {
    const ayat = await loadSurahText(sn);
    let toks = tokenize(ayat[a - 1].t);
    if (a === 1 && sn !== 1 && sn !== 9 && toks.length > 4 && BISM.every((b, i) => toks[i].n === b)) toks = toks.slice(4);
    return toks;
  }
  function wpButtons(list) {
    const act = $('#wpActions');
    act.innerHTML = '';
    for (const [label, primary, fn] of list) {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'btn' + (primary ? ' primary' : ''); b.textContent = label;
      b.onclick = fn;
      act.appendChild(b);
    }
  }
  async function showMutList() {
    $('#wpTitle').textContent = 'Gelijkende ayat';
    const body = $('#wpBody');
    body.innerHTML = '<p class="note">Gelijkende ayat zoeken…</p>';
    wpButtons([['Sluiten', true, () => $('#wordsDlg').close()]]);
    if (!$('#wordsDlg').open) $('#wordsDlg').showModal();
    try { await loadQuranIndex(); } catch { body.innerHTML = '<p class="note">De Koran-index kon niet geladen worden. Controleer je internet.</p>'; return; }
    const list = mutPairs();
    body.innerHTML = '';
    const p = document.createElement('p');
    p.className = 'note';
    p.textContent = list.length
      ? 'Ayat uit wat je kent die bijna gelijk zijn aan een andere ayah. Tik op een paar om de verschillen te zien en ze te oefenen.'
      : 'Nog geen gelijkende ayat gevonden in wat je kent. Leer meer ayat, of open een ayah met een ≈-teken.';
    body.appendChild(p);
    const ul = document.createElement('ul');
    ul.className = 'mut-list';
    for (const x of list.slice(0, 60)) {
      const li = document.createElement('li');
      const b = document.createElement('button');
      b.type = 'button';
      const t = document.createElement('span'); t.className = 'ml-t'; t.textContent = `${surahEn(x.A[0])} ${x.A.join(':')}  ≈  ${surahEn(x.B[0])} ${x.B.join(':')}`;
      const sb = document.createElement('span'); sb.className = 'ml-s';
      sb.textContent = `${x.run} woorden gelijk${x.both ? '' : ' · één ervan ken je nog niet'}${x.done ? ` · geoefend ${fmtDay(x.done)}` : ''}`;
      b.appendChild(t); b.appendChild(sb);
      if (x.done) b.classList.add('done');
      b.onclick = () => showMutPair(x, list);
      li.appendChild(b);
      ul.appendChild(li);
    }
    body.appendChild(ul);
  }
  async function showMutPair(pair, list) {
    $('#wpTitle').textContent = 'Zoek de verschillen';
    const body = $('#wpBody');
    body.innerHTML = '<p class="note">Laden…</p>';
    if (!$('#wordsDlg').open) $('#wordsDlg').showModal();
    let ta, tb;
    try { [ta, tb] = await Promise.all([ayahTokens(...pair.A), ayahTokens(...pair.B)]); }
    catch { body.innerHTML = '<p class="note">De tekst kon niet geladen worden. Controleer je internet.</p>'; return; }
    const [ma, mb] = lcsMask(ta.map(t => t.n), tb.map(t => t.n));
    body.innerHTML = '';
    const block = (key, toks, mask) => {
      const d = document.createElement('div');
      d.className = 'mut-ayah';
      const h = document.createElement('div'); h.className = 'mut-h'; h.textContent = `${surahEn(key[0])} ${key[0]}:${key[1]}`;
      const ar = document.createElement('div'); ar.className = 'mut-ar'; ar.dir = 'rtl'; ar.lang = 'ar';
      toks.forEach((tk, i) => {
        const w = document.createElement('span');
        w.textContent = tk.d;
        if (!mask[i]) w.className = 'mut-diff';
        ar.appendChild(w); ar.appendChild(document.createTextNode(' '));
      });
      d.appendChild(h); d.appendChild(ar);
      return d;
    };
    body.appendChild(block(pair.A, ta, ma));
    body.appendChild(block(pair.B, tb, mb));
    if (trOn()) {
      for (const key of [pair.A, pair.B]) {
        try {
          const t = (await loadTranslation(key[0], settings.tr))[key[1] - 1];
          if (t) { const q = document.createElement('p'); q.className = 'mut-tr'; q.textContent = `${key[0]}:${key[1]} — ${t}`; body.appendChild(q); }
        } catch { /* zonder vertaling */ }
      }
    }
    const note = document.createElement('p');
    note.className = 'note';
    note.textContent = 'Geel = woorden die verschillen. Bij het oefenen zie je eerst de ayah ervoor, en dan reciteer je de juiste variant uit je hoofd.';
    body.appendChild(note);
    const btns = [['Sluiten', false, () => $('#wordsDlg').close()]];
    if (list) btns.unshift(['Terug', false, () => showMutList()]);
    btns.push(['Oefen dit paar', true, () => { $('#wordsDlg').close(); startMutDrill(pair, list); }]);
    wpButtons(btns);
  }
  function startMutDrill(pair, list) {
    endDay();
    if (G) endGuide();
    T = null;
    const steps = [pair.A, pair.B].map(([sn, a]) => ({ target: [sn, a], keys: a > 1 ? [[sn, a - 1], [sn, a]] : [[sn, a]] }));
    MD = { pair, list: list || null, steps, i: 0, res: [] };
    runMutStep();
  }
  async function runMutStep() {
    const d = MD;
    if (!d) return;
    const idx = d.i, step = d.steps[idx];
    renderGuide();
    const other = d.steps[1 - idx].target;
    let otherToks = [];
    try { otherToks = await ayahTokens(...other); } catch { /* zonder markering */ }
    await loadKeys(step.keys, true);
    if (MD !== d || d.i !== idx) return;
    S.visOverride = 'hidden';
    const T0 = S.ayahs[S.ayahs.length - 1];
    const tw = S.words.slice(T0.start, T0.end);
    const [mask] = lcsMask(tw.map(w => w.n), otherToks.map(t => t.n));
    tw.forEach((w, i) => { w.diff = otherToks.length > 0 && !mask[i]; });
    presetPrompt(step.keys.length > 1 ? S.ayahs[0].end : 0);
    renderGuide();
    startListening();
  }
  function mutStepFinished(skipped) {
    const d = MD;
    if (!d) return;
    stopListening(); stopAudio();
    const step = d.steps[d.i], { err, hints } = errHints();
    const diffErr = S.words.filter((w, i) => w.diff && (S.status[i] === 'err' || S.status[i] === 'hint')).length;
    const diffAll = S.words.filter(w => w.diff).length;
    const r = { s: step.target[0], a: step.target[1], err, hints, diffErr, diffAll, skipped: !!skipped };
    d.res.push(r);
    render(); // na afloop: de verschillende woorden zichtbaar onderstreept
    if (!skipped) toast(!err && !hints ? 'Foutloos! ✓' : resultText(r), err + hints ? 'warn' : '');
    const idx = d.i;
    setTimeout(() => {
      if (MD !== d || d.i !== idx) return;
      d.i++;
      if (d.i >= d.steps.length) mutDone(); else runMutStep();
    }, skipped ? 0 : 1400);
  }
  function mutDone() {
    const d = MD;
    MD = null; T = null;
    S.visOverride = 'visible'; // laat beide varianten na afloop zien
    renderGuide(); render();
    const P = getProgress();
    if (d.res.some(r => !r.skipped)) {
      P.mut = P.mut || {};
      P.mut[d.pair.key] = today();
      store.set('hifz:progress', P);
      mutCache = null;
      renderStats();
    }
    const list = d.list || [];
    const pos = list.findIndex(x => x.key === d.pair.key);
    const next = pos >= 0 ? list[pos + 1] : null;
    const actions = [{ label: 'Sluiten', fn: () => { S.visOverride = null; render(); } }, { label: 'Nog eens', fn: () => startMutDrill(d.pair, d.list) }];
    if (next) actions.push({ label: 'Volgend paar', primary: true, fn: () => showMutPair(next, list) });
    else actions[1].primary = true;
    showDialog('Gelijkende ayat geoefend', [],
      d.res.map(r => ({ l: `${surahEn(r.s)} ${r.s}:${r.a}`, cls: r.skipped ? '' : !r.err && !r.hints ? 'good' : 'bad',
        v: r.skipped ? 'overgeslagen' : `${resultText(r)}${r.diffAll ? ` · verschillende woorden ${r.diffAll - r.diffErr}/${r.diffAll} goed` : ''}` })),
      actions);
  }

  /* ---------- Woordvenster: betekenis en wortel van een woord ---------- */
  // Wortels en grondvormen: Quranic Arabic Corpus (data/morph.json, zie data/README.md).
  // Betekenis per woord, uitspraak en audio: quran.com (Engels; Nederlands per woord bestaat niet).
  const MORPH = { p: null, d: null, byRoot: null };
  function loadMorph() {
    if (!MORPH.p) {
      MORPH.p = fetch('data/morph.json').then(r => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); }).then(d => {
        MORPH.d = d;
        // per wortel: [grondvorm -> [plaatsen]]
        const byRoot = new Map();
        d.s.forEach((ayat, si) => ayat.forEach((ws, ai) => ws.forEach((c, wi) => {
          const r = Math.floor(c / 4 / 8192);
          if (!r) return;
          const l = Math.floor(c / 4) % 8192;
          let m = byRoot.get(r); if (!m) byRoot.set(r, m = new Map());
          let a = m.get(l); if (!a) m.set(l, a = []);
          a.push([si + 1, ai + 1, wi + 1]);
        })));
        MORPH.byRoot = byRoot;
        return MORPH;
      }).catch(e => { MORPH.p = null; throw e; });
    }
    return MORPH.p;
  }
  const POS_NL = { 1: 'zelfstandig naamwoord of bijvoeglijk naamwoord', 2: 'werkwoord', 3: 'partikel, voorzetsel of voornaamwoord' };
  function morphOf(s, a, w) {
    const c = MORPH.d && MORPH.d.s[s - 1] && MORPH.d.s[s - 1][a - 1] && MORPH.d.s[s - 1][a - 1][w - 1];
    if (c == null) return null;
    const pos = c % 4, l = Math.floor(c / 4) % 8192, r = Math.floor(c / 4 / 8192);
    return { pos, r, l, root: r ? MORPH.d.roots[r - 1] : '', lemma: l ? MORPH.d.lemmas[l - 1] : '' };
  }
  // Woorden van een ayah bij quran.com (betekenis, uitspraak, audio), een tijdje in het geheugen.
  const qcWords = new Map();
  function loadQcWords(s, a) {
    const k = s + ':' + a;
    if (!qcWords.has(k)) {
      qcWords.set(k, fetch(`${QC}/verses/by_key/${k}?words=true&word_fields=text_uthmani,location,audio_url`)
        .then(r => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
        .then(d => d.verse.words.filter(w => w.char_type_name === 'word'))
        .catch(e => { qcWords.delete(k); throw e; }));
      if (qcWords.size > 60) qcWords.delete(qcWords.keys().next().value);
    }
    return qcWords.get(k);
  }
  // Welk woord (1, 2, …) bij quran.com/het corpus hoort bij woord i in de app?
  function qcIndexOf(i, qw) {
    const w = S.words[i], A = S.ayahs[w.ai];
    const toks = S.words.slice(A.start, A.end).map(x => x.n);
    const k = i - A.start;
    if (qw && qw.length) {
      for (const g of alignWords(toks, qw.map(x => norm(x.text_uthmani || x.text || '')))) {
        if (g.u.includes(k) && g.s.length) return g.s[0] + 1;
      }
    }
    return k + 1;
  }
  const spaced = r => [...r].join(' ');
  let wordAudio = null;
  async function openWordInfo(i) {
    const w = S.words[i];
    if (!w) return;
    const A = S.ayahs[w.ai], s = A.sn, a = A.num;
    const dlg = $('#wordDlg'), body = $('#wordBody');
    body.innerHTML = '';
    const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
    const head = el('div', 'wd-head');
    head.appendChild(el('div', 'wd-ar', w.d));
    const sub = el('div', 'wd-sub', `${surahEn(s)} ${s}:${a}`);
    head.appendChild(sub);
    body.appendChild(head);
    const mean = el('div', 'wd-mean', 'Betekenis laden…');
    body.appendChild(mean);
    const info = el('div', 'wd-info');
    body.appendChild(info);
    const rootBox = el('div', 'wd-root');
    body.appendChild(rootBox);
    const trBox = el('div', 'wd-tr');
    body.appendChild(trBox);
    // knoppen: luisteren, goed/fout (bij een beoordeeld woord), sluiten
    const act = $('#wordActions');
    act.innerHTML = '';
    const btn = (label, primary, fn) => { const b = el('button', 'btn' + (primary ? ' primary' : ''), label); b.type = 'button'; b.onclick = fn; act.appendChild(b); return b; };
    const listen = btn('▶ Woord beluisteren', false, () => { if (wordAudio) { audio.pause(); new Audio(wordAudio).play().catch(() => toast('Audio kon niet starten.', 'warn')); } });
    listen.disabled = true;
    const saveBtn = btn('＋ Bewaar in Mijn woorden', false, () => {});
    saveBtn.disabled = true;
    const st = S.status[i];
    if (st === 'ok' || st === 'err') btn(st === 'err' ? 'Dit was goed' : 'Dit was fout', false, () => { dlg.close(); correctWord(i, st === 'err' ? 'ok' : 'err'); });
    btn('Sluiten', true, () => dlg.close());
    if (typeof dlg.showModal === 'function' && !dlg.open) dlg.showModal();

    let qw = null;
    try { qw = await loadQcWords(s, a); } catch { /* zonder internet: geen betekenis */ }
    const wi = qcIndexOf(i, qw);
    const q = qw && qw[wi - 1];
    wordAudio = q && q.audio_url ? 'https://audio.qurancdn.com/' + q.audio_url : null;
    listen.disabled = !wordAudio;
    if (q) {
      mean.textContent = '';
      mean.appendChild(el('span', 'wd-tl', q.transliteration && q.transliteration.text ? q.transliteration.text : ''));
      mean.appendChild(el('span', 'wd-en', q.translation && q.translation.text ? '“' + q.translation.text + '”' : ''));
      mean.appendChild(el('span', 'wd-lang', 'Engels'));
    } else mean.textContent = 'De betekenis kon niet geladen worden (geen internet?).';

    try { await loadMorph(); } catch { rootBox.textContent = 'De wortelgegevens konden niet geladen worden.'; }
    const m = MORPH.d ? morphOf(s, a, wi) : null;
    // bewaren in Mijn woorden (ook zonder wortelgegevens)
    const rec = { f: w.d, loc: `${s}:${a}:${wi}`, tl: q && q.transliteration ? q.transliteration.text || '' : '', en: q && q.translation ? q.translation.text || '' : '', lem: m ? m.lemma : w.n, root: m ? m.root : '' };
    const isSaved = () => !!(getProgress().words || {})[wordKey(rec.lem, rec.root)];
    const label = () => { saveBtn.textContent = isSaved() ? '✓ In Mijn woorden' : '＋ Bewaar in Mijn woorden'; };
    label();
    saveBtn.disabled = false;
    saveBtn.onclick = () => { const ok = toggleWord(rec); label(); toast(ok ? 'Bewaard in Mijn woorden.' : 'Uit Mijn woorden gehaald.'); };
    if (m) {
      const rows = [['Grondvorm', m.lemma || '—'], ['Woordsoort', POS_NL[m.pos] || '—']];
      for (const [k, v] of rows) { const r = el('div', 'wd-row'); r.appendChild(el('span', 'wd-k', k)); r.appendChild(el('span', k === 'Grondvorm' ? 'wd-v ar' : 'wd-v', v)); info.appendChild(r); }
      if (m.r) {
        const fam = MORPH.byRoot.get(m.r);
        const total = [...fam.values()].reduce((t, x) => t + x.length, 0);
        const h = el('div', 'wd-root-h');
        h.appendChild(el('span', 'wd-k', 'Wortel'));
        h.appendChild(el('span', 'wd-rootl', spaced(m.root)));
        rootBox.appendChild(h);
        rootBox.appendChild(el('p', 'note', `Deze wortel komt ${total}× voor in de Koran, in ${fam.size} ${fam.size === 1 ? 'vorm' : 'vormen'}. Woorden met dezelfde wortel hebben een verwante betekenis:`));
        const list = el('ul', 'wd-fam');
        const forms = [...fam.entries()].sort((x, y) => y[1].length - x[1].length).slice(0, 10);
        for (const [l, locs] of forms) {
          const li = el('li', l === m.l ? 'cur' : '');
          li.appendChild(el('span', 'wd-lem', MORPH.d.lemmas[l - 1] || '—'));
          const en = el('span', 'wd-fen', '');
          li.appendChild(en);
          li.appendChild(el('span', 'wd-cnt', locs.length + '×'));
          const ex = locs.find(x => !(x[0] === s && x[1] === a)) || locs[0];
          const go = el('button', 'link', `${ex[0]}:${ex[1]}`);
          go.type = 'button';
          go.title = 'Open deze ayah';
          go.onclick = () => { dlg.close(); loadRange(ex[0], ex[1], ex[1]); };
          li.appendChild(go);
          list.appendChild(li);
          // Engelse betekenis van deze vorm (uit een voorbeeld-ayah)
          loadQcWords(ex[0], ex[1]).then(ws => { const x = ws[ex[2] - 1]; if (x && x.translation) en.textContent = x.translation.text; }).catch(() => {});
        }
        rootBox.appendChild(list);
        if (fam.size > forms.length) rootBox.appendChild(el('p', 'note', `en nog ${fam.size - forms.length} andere vormen.`));
      } else rootBox.appendChild(el('p', 'note', 'Dit woord heeft geen wortel (bijvoorbeeld een voorzetsel, voornaamwoord of eigennaam).'));
    }
    // Nederlandse vertaling van de hele ayah
    const ed = trOn() ? settings.tr : 'nl.siregar';
    try {
      const t = (await loadTranslation(s, ed))[a - 1];
      if (t) { trBox.appendChild(el('span', 'wd-k', `Ayah ${a} (Nederlands, ${TR_EDS[ed]})`)); trBox.appendChild(el('p', '', t)); }
    } catch { /* zonder vertaling */ }
  }

  /* ---------- Mijn woorden: bewaarde woorden overhoren ---------- */
  // Bewaard in de voortgang (P.words), dus ook in de back-up. Eén kaartje per grondvorm + wortel.
  const wordKey = (lem, root) => (root || '-') + '|' + (lem || '');
  const wordAudioUrl = loc => { const [s, a, w] = loc.split(':').map(Number); return `https://audio.qurancdn.com/wbw/${String(s).padStart(3, '0')}_${String(a).padStart(3, '0')}_${String(w).padStart(3, '0')}.mp3`; };
  function playWord(loc) { audio.pause(); new Audio(wordAudioUrl(loc)).play().catch(() => toast('Audio kon niet starten.', 'warn')); }
  function wordsList() { return Object.entries(getProgress().words || {}); }
  function wordsDue() { const t = today(); return wordsList().filter(([, r]) => r.learned && r.due <= t); }
  function toggleWord(rec) {
    const P = getProgress();
    P.words = P.words || {};
    const k = wordKey(rec.lem, rec.root);
    let saved;
    if (P.words[k]) { removeWord(P, k); saved = false; }
    else { P.words[k] = { ...rec, added: today(), at: Date.now() }; if (P.wordsDel) delete P.wordsDel[k]; saved = true; }
    store.set('hifz:progress', P);
    renderWords();
    return saved;
  }
  function removeWord(P, k) {
    if (P.words) delete P.words[k];
    P.wordsDel = P.wordsDel || {};
    P.wordsDel[k] = Date.now();
  }
  function renderWords() {
    const all = wordsList();
    if (!$('#wordsSum')) return;
    const due = wordsDue().length, fresh = all.filter(([, r]) => !r.learned).length;
    $('#wordsSum').textContent = all.length
      ? `${all.length} ${all.length === 1 ? 'woord' : 'woorden'} · ${due} te herhalen${fresh ? ` · ${fresh} nieuw` : ''}`
      : 'Nog leeg. Tik op een woord in de tekst en kies "Bewaar in Mijn woorden".';
    $('#wordsPractice').disabled = !(due || fresh);
    $('#wordsListBtn').hidden = !all.length;
  }
  const W = { queue: [], i: 0, known: 0, done: 0 };
  function wEl(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
  function openWordsDlg(title) {
    $('#wpTitle').textContent = title;
    $('#wpBody').innerHTML = ''; $('#wpActions').innerHTML = '';
    const d = $('#wordsDlg');
    if (typeof d.showModal === 'function' && !d.open) d.showModal();
  }
  function wpButton(label, primary, fn) { const b = wEl('button', 'btn' + (primary ? ' primary' : ''), label); b.type = 'button'; b.onclick = fn; $('#wpActions').appendChild(b); return b; }
  // Oefenen: eerst wat aan de beurt is, dan nieuwe woorden; maximaal 10 per keer.
  function practiceWords() {
    const t = today();
    const due = wordsDue().sort((a, b) => (a[1].due < b[1].due ? -1 : 1));
    const fresh = wordsList().filter(([, r]) => !r.learned).sort((a, b) => (a[1].added < b[1].added ? -1 : 1));
    W.queue = due.concat(fresh).slice(0, 10).map(([k]) => k);
    W.i = 0; W.known = 0; W.done = 0;
    if (!W.queue.length) { toast('Er zijn nu geen woorden te herhalen.'); return; }
    loadMorph().catch(() => {});
    showCard(false);
  }
  function showCard(back) {
    const k = W.queue[W.i];
    const r = (getProgress().words || {})[k];
    if (!r) { nextCard(); return; }
    openWordsDlg(`Mijn woorden · ${W.i + 1} van ${W.queue.length}`);
    const body = $('#wpBody');
    const [s, a] = r.loc.split(':').map(Number);
    body.appendChild(wEl('div', 'wd-ar', r.f));
    body.appendChild(wEl('div', 'wd-sub', `uit ${surahEn(s)} ${s}:${a}`));
    if (back) {
      const m = wEl('div', 'wd-mean');
      m.appendChild(wEl('span', 'wd-tl', r.tl || ''));
      m.appendChild(wEl('span', 'wd-en', r.en ? '“' + r.en + '”' : '—'));
      body.appendChild(m);
      const rows = [['Grondvorm', r.lem || '—']];
      if (r.root) rows.push(['Wortel', [...r.root].join(' ')]);
      for (const [kk, v] of rows) { const row = wEl('div', 'wd-row'); row.appendChild(wEl('span', 'wd-k', kk)); row.appendChild(wEl('span', 'wd-v ar', v)); body.appendChild(row); }
      // een paar verwante vormen uit dezelfde wortel
      if (r.root && MORPH.d) {
        const ri = MORPH.d.roots.indexOf(r.root) + 1, fam = ri ? MORPH.byRoot.get(ri) : null;
        if (fam && fam.size > 1) {
          const forms = [...fam.entries()].sort((x, y) => y[1].length - x[1].length).map(([l]) => MORPH.d.lemmas[l - 1]).filter(l => l && l !== r.lem).slice(0, 3);
          if (forms.length) body.appendChild(wEl('p', 'note', 'Uit dezelfde wortel: ' + forms.join(' · ')));
        }
      }
    }
    wpButton('▶', false, () => playWord(r.loc)).title = 'Woord beluisteren';
    if (!back) wpButton('Toon betekenis', true, () => showCard(true));
    else {
      wpButton('Wist ik niet', false, () => gradeWord(k, false));
      wpButton('Wist ik', true, () => gradeWord(k, true));
    }
  }
  function gradeWord(k, known) {
    const P = getProgress();
    const r = P.words && P.words[k];
    if (r) { srsUpdate(r, known ? 0 : 2, 0); store.set('hifz:progress', P); }
    W.done++; if (known) W.known++;
    // niet geweten: aan het eind van deze ronde nog een keer
    if (!known && W.queue.filter(x => x === k).length < 2) W.queue.push(k);
    nextCard();
  }
  function nextCard() {
    W.i++;
    if (W.i < W.queue.length) { showCard(false); return; }
    $('#wordsDlg').close();
    renderWords();
    showDialog('Woorden geoefend', [[W.done, 'kaartjes'], [W.known, 'wist je'], [wordsDue().length, 'nog te herhalen']], [],
      [{ label: 'Sluiten', primary: true, fn: () => {} }]);
  }
  // Lijst van alle bewaarde woorden, per wortel.
  function listWords() {
    const all = wordsList();
    openWordsDlg(`Mijn woorden (${all.length})`);
    const groups = new Map();
    for (const [k, r] of all) { const g = r.root || ''; if (!groups.has(g)) groups.set(g, []); groups.get(g).push([k, r]); }
    const body = $('#wpBody');
    for (const [root, items] of [...groups.entries()].sort((a, b) => b[1].length - a[1].length)) {
      body.appendChild(wEl('div', 'wl-root', root ? [...root].join(' ') : 'zonder wortel'));
      const ul = wEl('ul', 'wd-fam');
      for (const [k, r] of items) {
        const li = wEl('li');
        li.appendChild(wEl('span', 'wd-lem', r.f));
        li.appendChild(wEl('span', 'wd-fen', r.en || ''));
        const [s, a] = r.loc.split(':').map(Number);
        const go = wEl('button', 'link', `${s}:${a}`); go.type = 'button'; go.title = 'Open deze ayah';
        go.onclick = () => { $('#wordsDlg').close(); loadRange(s, a, a); };
        li.appendChild(go);
        const del = wEl('button', 'link', '✕'); del.type = 'button'; del.title = 'Weghalen uit Mijn woorden';
        del.onclick = () => { const P = getProgress(); removeWord(P, k); store.set('hifz:progress', P); renderWords(); li.remove(); };
        li.appendChild(del);
        ul.appendChild(li);
      }
      body.appendChild(ul);
    }
    wpButton('Sluiten', true, () => $('#wordsDlg').close());
  }
  // Back-up: alleen bekende velden overnemen.
  function cleanWord(r) {
    if (!r || typeof r !== 'object' || typeof r.loc !== 'string' || !/^\d{1,3}:\d{1,3}:\d{1,3}$/.test(r.loc)) return null;
    const o = { loc: r.loc };
    for (const k of ['f', 'tl', 'en', 'lem', 'root']) if (typeof r[k] === 'string') o[k] = r[k].slice(0, 200);
    for (const k of ['int', 'di', 'ease', 'learned', 'at']) if (Number.isFinite(r[k])) o[k] = r[k];
    for (const k of ['lr', 'due', 'since', 'added']) if (isDay(r[k])) o[k] = r[k];
    return o;
  }

  /* ---------- Overzicht van je voortgang ---------- */
  // Sterkte per ayah: zwak (laatst meer dan een enkele misser voor zijn lengte, of lage groeifactor), sterk (lange pauze, geen fout), bezig.
  function strength(r) {
    if (!r || !r.learned) return 'new';
    if (srsGrade(r.le || 0, r.n) <= 2 || (r.ease && r.ease < 2.0)) return 'weak';
    if ((r.int || 0) >= 14) return 'strong';
    return 'busy';
  }
  // Globale index (0..6235) van een ayah, en omgekeerd, op basis van de aantallen per surah.
  function cumCounts() { const c = [0]; for (const x of S.list) c.push(c[c.length - 1] + x.count); return c; }
  function overviewData() {
    const P = getProgress();
    const cum = cumCounts(), total = cum[cum.length - 1];
    const gidx = (sn, a) => cum[sn - 1] + a - 1;
    const st = new Array(total).fill('new');
    for (const [k, r] of Object.entries(P.ayat)) {
      const [sn, a] = k.split(':').map(Number);
      if (sn >= 1 && sn <= 114 && a >= 1 && a <= S.list[sn - 1].count) st[gidx(sn, a)] = strength(r);
    }
    const group = starts => starts.map((x, i) => {
      const from = gidx(x[0], x[1]), to = i + 1 < starts.length ? gidx(starts[i + 1][0], starts[i + 1][1]) : total;
      const c = { new: 0, busy: 0, strong: 0, weak: 0, total: to - from, from, to };
      for (let g = from; g < to; g++) c[st[g]]++;
      return c;
    });
    const surahs = S.list.map(x => {
      const c = { new: 0, busy: 0, strong: 0, weak: 0, total: x.count, m: 0 };
      for (let a = 1; a <= x.count; a++) { c[st[gidx(x.n, a)]]++; if ((P.ayat[x.n + ':' + a] || {}).m) c.m++; }
      return c;
    });
    return { P, st, total, surahs, juzs: JUZ_STARTS ? group(JUZ_STARTS) : null, pages: PAGE_STARTS ? group(PAGE_STARTS) : null };
  }
  const learnedOf = c => c.busy + c.strong + c.weak;

  function bar(c) {
    const el = document.createElement('div');
    el.className = 'ov-bar';
    for (const k of ['strong', 'busy', 'weak']) {
      if (!c[k]) continue;
      const i = document.createElement('i');
      i.className = 'ov-' + k;
      i.style.width = (100 * c[k] / c.total) + '%';
      el.appendChild(i);
    }
    return el;
  }
  function row(title, sub, c, onClick) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'ov-row';
    b.innerHTML = '<span class="ov-t"></span><span class="ov-s"></span>';
    b.firstChild.textContent = title;
    b.children[1].textContent = sub;
    b.appendChild(bar(c));
    if (onClick) b.onclick = onClick; else b.disabled = true;
    return b;
  }

  // Prognose: tempo = gemiddeld aantal nieuw geleerde ayat per dag (laatste 14 dagen), anders het plan.
  function forecast(D) {
    let sum = 0;
    for (let k = 0; k < 14; k++) { const d = new Date(); d.setDate(d.getDate() - k); sum += ((D.P.days[dkey(d)] || {}).n || 0); }
    let rate = sum / 14, basis = 'je tempo van de afgelopen 2 weken';
    const p = settings.plan;
    if (rate < 0.1 && p) {
      rate = p.unit === 'page' ? (D.total / 604) / p.parts : p.perDay;
      basis = 'je plan';
    }
    const left = D.total - D.st.filter(x => x !== 'new').length;
    const when = n => { if (rate < 0.1) return null; const d = new Date(); d.setDate(d.getDate() + Math.ceil(n / rate)); return d; };
    const fmt = d => d ? d.toLocaleDateString('nl-NL', { day: 'numeric', month: 'long', year: 'numeric' }) : '—';
    const out = [];
    let jz = null;
    if (D.juzs) {
      const a = S.items && S.items[0];
      jz = a ? juzOf(a.sn, a.num) : null;
      if (jz) { const c = D.juzs[jz - 1]; const n = c.new; out.push([`Juz ${jz}`, n ? `nog ${n} ayat${when(n) ? ' · klaar rond ' + fmt(when(n)) : ''}` : 'helemaal geleerd ✓']); }
    }
    out.push(['Hele Koran', left ? `nog ${left} ayat${when(left) ? ' · klaar rond ' + fmt(when(left)) : ''}` : 'helemaal geleerd ✓']);
    return { rate, basis, out };
  }

  let ovTab = 'kalender';
  async function openOverview() {
    try { await loadPageStarts(); } catch { /* zonder juz/pagina-indeling: alleen kalender en surahs */ }
    renderOverview();
    const dlg = $('#overview');
    if (typeof dlg.showModal === 'function' && !dlg.open) dlg.showModal();
  }
  function renderOverview() {
    const D = overviewData();
    const learned = D.st.filter(x => x !== 'new').length, strong = D.st.filter(x => x === 'strong').length, weak = D.st.filter(x => x === 'weak').length;
    $('#ovKpis').innerHTML = '';
    for (const [v, l] of [[learned, `van ${D.total} ayat geleerd`], [strong, 'sterk'], [weak, 'zwak'], [streak(D.P.days), 'dagen op rij']]) {
      const d = document.createElement('div');
      d.innerHTML = '<strong></strong><span></span>';
      d.firstChild.textContent = v; d.lastChild.textContent = l;
      $('#ovKpis').appendChild(d);
    }
    const f = forecast(D);
    const fc = $('#ovForecast');
    fc.innerHTML = '';
    for (const [t, v] of f.out) { const li = document.createElement('li'); li.innerHTML = '<b></b> <span></span>'; li.firstChild.textContent = t + ':'; li.lastChild.textContent = v; fc.appendChild(li); }
    const note = document.createElement('li');
    note.className = 'ov-note';
    note.textContent = f.rate >= 0.1 ? `Op basis van ${f.basis}: ongeveer ${f.rate.toFixed(1).replace('.', ',')} nieuwe ayat per dag.` : 'Nog geen tempo bekend: leer een paar dagen of maak een plan.';
    fc.appendChild(note);
    document.querySelectorAll('#ovTabs button').forEach(b => b.setAttribute('aria-checked', b.dataset.t === ovTab));
    const box = $('#ovBody');
    box.innerHTML = '';
    if (ovTab === 'kalender') renderCalendar(box, D);
    else if (ovTab === 'juz') renderJuzs(box, D);
    else if (ovTab === 'surah') renderSurahs(box, D);
    else renderPagesGrid(box, D);
  }
  function renderCalendar(box, D) {
    const weeks = 20, grid = document.createElement('div');
    grid.className = 'ov-cal';
    const start = new Date(); start.setDate(start.getDate() - (weeks * 7 - 1) - ((start.getDay() + 6) % 7));
    let best = 0, run = 0;
    for (let k = 0; k < weeks * 7 + 7; k++) {
      const d = new Date(start); d.setDate(start.getDate() + k);
      if (d > new Date()) break;
      const v = D.P.days[dkey(d)] || {};
      const n = v.a || 0;
      run = n ? run + 1 : 0; best = Math.max(best, run);
      const c = document.createElement('i');
      c.className = 'lv' + (n === 0 ? 0 : n < 5 ? 1 : n < 15 ? 2 : n < 30 ? 3 : 4);
      c.title = `${d.toLocaleDateString('nl-NL', { weekday: 'short', day: 'numeric', month: 'short' })}: ${n} ayat gereciteerd${v.n ? `, ${v.n} nieuw` : ''}`;
      grid.appendChild(c);
    }
    box.appendChild(grid);
    const p = document.createElement('p');
    p.className = 'note';
    p.textContent = `Elk vakje is een dag (kolommen = weken). Hoe donkerder, hoe meer ayat je die dag reciteerde. Langste reeks in deze periode: ${best} dagen.`;
    box.appendChild(p);
  }
  function renderJuzs(box, D) {
    if (!D.juzs) { box.innerHTML = '<p class="note">De juz-indeling kon niet geladen worden. Controleer je internet.</p>'; return; }
    D.juzs.forEach((c, i) => {
      const jz = i + 1;
      box.appendChild(row(`Juz ${jz}`, `${learnedOf(c)}/${c.total}${c.weak ? ` · ${c.weak} zwak` : ''}`, c, () => {
        // surahs in deze juz tonen
        const list = document.createElement('div');
        list.className = 'ov-sub';
        const seen = new Set();
        for (let g = c.from; g < c.to; g++) {
          let sn = 1; const cum = cumCounts(); while (cum[sn] <= g) sn++;
          if (seen.has(sn)) continue; seen.add(sn);
          const sc = D.surahs[sn - 1], meta = S.list[sn - 1];
          list.appendChild(row(`${sn}. ${meta.en}`, `${learnedOf(sc)}/${sc.total}`, sc, () => { $('#overview').close(); loadRange(sn, 1, Math.min(meta.count, 7)); }));
        }
        const prev = box.querySelector && box.querySelector('.ov-sub');
        if (prev) prev.remove();
        const btn = box.children[i];
        if (btn && btn.after) btn.after(list); else box.appendChild(list);
      }));
    });
  }
  function renderSurahs(box, D) {
    S.list.forEach((meta, i) => {
      const c = D.surahs[i];
      box.appendChild(row(`${meta.n}. ${meta.en}`, `${learnedOf(c)}/${c.total}${c.m ? ` · ${c.m} foutloos` : ''}${c.weak ? ` · ${c.weak} zwak` : ''}`, c, () => {
        $('#overview').close();
        loadRange(meta.n, 1, Math.min(meta.count, 7));
      }));
    });
  }
  function renderPagesGrid(box, D) {
    if (!D.pages) { box.innerHTML = '<p class="note">De pagina-indeling kon niet geladen worden. Controleer je internet.</p>'; return; }
    const grid = document.createElement('div');
    grid.className = 'ov-pages';
    D.pages.forEach((c, i) => {
      const b = document.createElement('button');
      b.type = 'button';
      const l = learnedOf(c);
      b.className = 'pg ' + (l === 0 ? 'pg-new' : c.weak ? 'pg-weak' : c.strong === c.total ? 'pg-strong' : l === c.total ? 'pg-done' : 'pg-part');
      b.title = `Pagina ${i + 1}: ${l}/${c.total} geleerd${c.weak ? `, ${c.weak} zwak` : ''}`;
      b.textContent = i + 1;
      b.onclick = () => { $('#overview').close(); loadPages(i + 1, i + 1); };
      grid.appendChild(b);
    });
    box.appendChild(grid);
    const p = document.createElement('p');
    p.className = 'note';
    p.textContent = 'Grijs: nog niet · licht: deels · groen: helemaal geleerd · donkergroen: helemaal sterk · rood: met zwakke ayat. Klik om de pagina te openen.';
    box.appendChild(p);
  }

  /* ---------- Opnames ---------- */
  // Staat Opnemen aan, dan bewaart de app precies het geluid dat het spraakmodel hoort (16 kHz, mono),
  // samen met het oordeel per woord. Alles blijft in deze browser, tot je het zelf opslaat of deelt.
  const REC_MAX = 20 * 60, REC_MIN = 1.5; // seconden
  const REC = { on: store.get('hifz:rec', false) === true, cur: null, last: null, timer: null, all: false, open: null, url: null };
  let recDbP = null;
  function recDb() {
    if (!recDbP) {
      recDbP = new Promise((ok, no) => {
        const q = indexedDB.open('hifz-opnames', 1);
        q.onupgradeneeded = () => { q.result.createObjectStore('meta', { keyPath: 'id' }); q.result.createObjectStore('audio'); };
        q.onsuccess = () => ok(q.result);
        q.onerror = () => no(q.error);
      }).catch(e => { recDbP = null; throw e; });
    }
    return recDbP;
  }
  async function recTx(mode, fn) {
    const db = await recDb();
    return new Promise((ok, no) => {
      const t = db.transaction(['meta', 'audio'], mode);
      const r = fn(t.objectStore('meta'), t.objectStore('audio'));
      t.oncomplete = () => ok(r && r.result);
      t.onerror = t.onabort = () => no(t.error || new Error('opslaan mislukt'));
    });
  }
  const recList = async () => (await recTx('readonly', m => m.getAll())).sort((x, y) => y.id - x.id);

  function recStart() {
    recFreeze();
    // Vaste verwijzingen: zo klopt het oordeel ook nog als er intussen andere tekst geladen wordt.
    REC.cur = { id: Date.now(), words: S.words, status: S.status, ayahs: S.ayahs, heard: S.heardAt || [], from: S.p, orig: {}, chunks: [], n: 0, engine: curModel(), hidden: effVis() === 'hidden' };
    recUi();
  }
  function recPush(x) {
    let r = REC.cur;
    if (!r) return;
    if (r.words !== S.words) { recStop(); recStart(); r = REC.cur; }
    const o = new Int16Array(x.length);
    for (let i = 0; i < x.length; i++) o[i] = Math.max(-1, Math.min(1, x[i])) * 32767;
    r.chunks.push(o); r.n += o.length;
    if (r.n >= REC_MAX * 16000) { recStop(); toast('De opname is gestopt na 20 minuten. De app luistert nog wel verder.', 'warn'); }
  }
  function recMeta(r) {
    let end = r.from;
    for (let i = r.from; i < r.words.length; i++) if (r.status[i] !== 'pending') end = i + 1;
    const w = [];
    for (let i = r.from; i < end; i++) {
      const a = r.ayahs[r.words[i].ai];
      const o = { k: `${a.sn}:${a.num}:${i - a.start + 1}`, d: r.words[i].d, s: r.status[i] };
      if (r.heard[i] != null) o.h = r.heard[i];
      if (r.orig[i] != null && r.orig[i] !== r.status[i]) o.was = r.orig[i]; // door jou verbeterd
      w.push(o);
    }
    const f = r.ayahs[r.words[r.from] ? r.words[r.from].ai : 0];
    return { id: r.id, sec: Math.round(r.n / 1600) / 10, engine: r.engine, hidden: r.hidden, start: f ? `${f.sn}:${f.num}` : '', w };
  }
  function recStop() {
    const r = REC.cur;
    if (!r) return;
    REC.cur = null;
    recUi();
    if (r.n < REC_MIN * 16000) return;
    const audio = new Blob(r.chunks);
    r.chunks = [];
    REC.last = r;
    const meta = recMeta(r);
    r.saved = recTx('readwrite', (m, a) => { m.put(meta); a.put(audio, r.id); })
      .then(() => { renderRecs(); if (!G && !T && !MD && !D) toast('Opname bewaard bij Voortgang'); return true; })
      .catch(() => { toast('De opname kon niet bewaard worden. Misschien is de opslag vol: wis oude opnames.', 'warn'); return false; });
  }
  // Het oordeel over de laatste woorden komt soms pas na het stoppen; ook verbeteringen komen er nog bij.
  function recTouch() {
    for (const r of [REC.cur, REC.last]) if (r && r.words === S.words) { r.status = S.status; r.heard = S.heardAt || r.heard; }
    if (!REC.last || REC.timer) return;
    REC.timer = setTimeout(recSync, 600);
  }
  function recSync() {
    clearTimeout(REC.timer); REC.timer = null;
    const r = REC.last;
    if (!r) return;
    const meta = recMeta(r);
    r.saved.then(ok => ok && recTx('readwrite', m => { const q = m.getKey(r.id); q.onsuccess = () => { if (q.result != null) m.put(meta); }; }).then(renderRecs)).catch(() => { /* de opname zelf is al bewaard */ });
  }
  function recFreeze() { if (REC.last) { recSync(); REC.last = null; } }
  // Opnieuw beginnen: wat er was afronden en, als de app nog luistert, een nieuwe opname starten.
  function recCut() {
    const going = !!REC.cur;
    recStop(); recFreeze();
    if (going) setTimeout(() => { if (S.listening && REC.on && !REC.cur && M.ctx) recStart(); }, 0);
  }
  function recCorrect(i, from) {
    const r = REC.cur || REC.last;
    if (r && r.words === S.words && i >= r.from && r.orig[i] == null) r.orig[i] = from;
  }
  function recPause() { const p = $('#recList audio'); if (p && !p.paused) p.pause(); }
  function recUi() {
    const b = $('#recBtn');
    b.setAttribute('aria-pressed', String(REC.on));
    b.classList.toggle('live', !!REC.cur);
    $('#recLbl').textContent = REC.on ? 'Aan' : 'Opnemen';
    updateDock();
  }
  function toggleRec() {
    if (!REC.on && !isModel()) { toast('Opnemen werkt niet met Google. Kies bij Instellingen > Herkenning voor FastConformer.', 'warn'); return; }
    REC.on = !REC.on;
    store.set('hifz:rec', REC.on);
    if (REC.on && S.listening && M.ctx) recStart();
    else if (!REC.on) recStop();
    recUi();
    if (REC.on && !S.listening) toast('Opname staat aan. Tik op de microfoon en reciteer.');
  }

  // Een gewoon WAV-bestand; het oordeel per woord zit er als extra blok achteraan in.
  async function recFile(id) {
    const [meta, audio] = await Promise.all([recTx('readonly', m => m.get(id)), recTx('readonly', (m, a) => a.get(id))]);
    if (!meta || !audio) throw new Error('opname niet gevonden');
    let info = new TextEncoder().encode(JSON.stringify({ app: 'hifz-trainer', version: 1, ...meta }));
    if (info.length % 2) { const p = new Uint8Array(info.length + 1).fill(32); p.set(info); info = p; }
    const h = new DataView(new ArrayBuffer(44)), t = (o, s) => { for (let i = 0; i < 4; i++) h.setUint8(o + i, s.charCodeAt(i)); };
    t(0, 'RIFF'); h.setUint32(4, 36 + audio.size + 8 + info.length, true); t(8, 'WAVE'); t(12, 'fmt ');
    h.setUint32(16, 16, true); h.setUint16(20, 1, true); h.setUint16(22, 1, true); h.setUint32(24, 16000, true); h.setUint32(28, 32000, true); h.setUint16(32, 2, true); h.setUint16(34, 16, true);
    t(36, 'data'); h.setUint32(40, audio.size, true);
    const x = new DataView(new ArrayBuffer(8));
    for (let i = 0; i < 4; i++) x.setUint8(i, 'hifz'.charCodeAt(i));
    x.setUint32(4, info.length, true);
    const d = new Date(id), z = n => String(n).padStart(2, '0');
    return new File([h.buffer, audio, x.buffer, info], `hifz-${(meta.start || 'opname').replace(':', '-')}-${dkey(d)}-${z(d.getHours())}${z(d.getMinutes())}${z(d.getSeconds())}.wav`, { type: 'audio/wav' });
  }
  const recTouchDevice = () => !!(window.matchMedia && matchMedia('(pointer: coarse)').matches && navigator.canShare);
  async function recShare(id) {
    try {
      const f = await recFile(id);
      if (recTouchDevice() && navigator.canShare({ files: [f] })) { await navigator.share({ files: [f] }); return; }
      const a = document.createElement('a');
      a.href = URL.createObjectURL(f);
      a.download = f.name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      toast('Opgeslagen bij je downloads.');
    } catch (e) { if (!e || e.name !== 'AbortError') toast('Opslaan lukt niet: ' + ((e && e.message) || e), 'warn'); }
  }
  function recTitle(m) {
    const first = m.w.length ? m.w[0].k : m.start + ':1', last = m.w.length ? m.w[m.w.length - 1].k : first;
    const [s1, a1] = first.split(':').map(Number), [s2, a2] = last.split(':').map(Number);
    const nm = n => (S.list[n - 1] || {}).en || 'Surah ' + n;
    return s1 !== s2 ? `${nm(s1)} ${a1} – ${nm(s2)} ${a2}` : `${nm(s1)} ${a1}${a2 !== a1 ? '–' + a2 : ''}`;
  }
  const recDur = s => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
  function recClose() { REC.open = null; if (REC.url) { URL.revokeObjectURL(REC.url); REC.url = null; } }
  let recDraw = 0;
  async function renderRecs() {
    const turn = ++recDraw;
    let list;
    try { list = await recList(); } catch { $('#recSum').textContent = 'Opnames bewaren lukt niet in deze browser.'; return; }
    if (turn !== recDraw) return;
    const player = $('#recList audio');
    if (player && !player.paused) return; // niet onder het luisteren opnieuw opbouwen
    const mb = list.reduce((t, m) => t + m.sec * 0.032, 0);
    $('#recSum').textContent = list.length
      ? `${list.length} opname${list.length === 1 ? '' : 's'}, ${mb < 10 ? mb.toFixed(1).replace('.', ',') : Math.round(mb)} MB. Ze staan alleen op dit apparaat en zitten niet in je back-up.`
      : 'Nog geen opnames. Zet boven de tekst "Opnemen" aan en reciteer; hier luister je het terug. Opnames blijven op dit apparaat.';
    const all = $('#recAll');
    all.hidden = list.length <= 5;
    all.textContent = REC.all ? 'Minder' : 'Alle opnames';
    const ul = $('#recList');
    ul.innerHTML = '';
    for (const m of REC.all ? list : list.slice(0, 5)) {
      const li = document.createElement('li'), b = document.createElement('button');
      b.type = 'button'; b.className = 'rec-row';
      b.setAttribute('aria-expanded', String(REC.open === m.id));
      b.innerHTML = '<span><b></b><small></small></span><span class="cnt"></span>';
      const d = new Date(m.id), err = m.w.filter(x => x.s === 'err').length;
      b.querySelector('b').textContent = recTitle(m);
      b.querySelector('small').textContent = `${fmtDay(dkey(d))} om ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')} · ${recDur(m.sec)}`;
      const c = b.querySelector('.cnt');
      c.textContent = !m.w.length ? 'niets herkend' : err ? `${err} fout${err === 1 ? '' : 'en'}` : 'geen fouten';
      if (err || !m.w.length) c.classList.add('bad');
      b.onclick = () => { const same = REC.open === m.id; recPause(); recClose(); if (!same) REC.open = m.id; renderRecs(); };
      li.appendChild(b);
      if (REC.open === m.id) li.appendChild(recDetail(m));
      ul.appendChild(li);
    }
  }
  function recDetail(m) {
    const box = document.createElement('div');
    box.className = 'rec-open';
    const p = document.createElement('audio');
    p.controls = true;
    p.addEventListener('play', () => { if (S.listening) stopListening(); if (play.on) { play.on = false; audio.pause(); markPlaying(); updateDock(); } });
    if (REC.url) p.src = REC.url;
    else recFile(m.id).then(f => { if (REC.open === m.id) { REC.url = REC.url || URL.createObjectURL(f); p.src = REC.url; } }).catch(() => toast('Deze opname kan niet worden afgespeeld.', 'warn'));
    const t = document.createElement('div');
    t.className = 'rec-text'; t.lang = 'ar';
    for (const x of m.w) { const s = document.createElement('span'); s.className = x.s; s.textContent = x.d; t.append(s, ' '); }
    const acts = document.createElement('div');
    acts.className = 'rec-acts';
    const save = document.createElement('button'), del = document.createElement('button');
    save.type = del.type = 'button'; save.className = del.className = 'btn sm';
    save.textContent = recTouchDevice() ? 'Delen' : 'Opslaan als bestand';
    save.onclick = () => recShare(m.id);
    del.textContent = 'Wissen';
    del.onclick = () => {
      if (!del.dataset.sure) { del.dataset.sure = '1'; del.textContent = 'Zeker weten?'; setTimeout(() => { delete del.dataset.sure; del.textContent = 'Wissen'; }, 4000); return; }
      p.pause(); recClose();
      if (REC.last && REC.last.id === m.id) REC.last = null;
      recTx('readwrite', (a, b) => { a.delete(m.id); b.delete(m.id); }).then(renderRecs).catch(() => toast('Wissen lukt niet.', 'warn'));
    };
    acts.append(save, del);
    box.append(p, t, acts);
    return box;
  }
  function initRec() {
    $('#recBtn').addEventListener('click', toggleRec);
    $('#recAll').addEventListener('click', () => { REC.all = !REC.all; renderRecs(); });
    audio.addEventListener('play', recPause);
    window.addEventListener('pagehide', () => { if (REC.cur) recStop(); }); // zo veel mogelijk redden als je de app sluit
    recUi();
    renderRecs();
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
    for (const k of ['c', 'e', 'le', 'm', 'n', 'wa', 'od', 'int', 'di', 'ease', 'learned']) if (Number.isFinite(r[k])) o[k] = r[k];
    if (r.ww && typeof r.ww === 'object') {
      const ww = {};
      for (const [k, v] of Object.entries(r.ww)) if (/^\d{1,3}$/.test(k) && Number.isInteger(v) && v > 0) ww[k] = Math.min(4, v);
      if (Object.keys(ww).length) o.ww = ww;
    }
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
      // zwakke woorden: de laatst bijgewerkte lijst wint (oefenen van lastige plekken is geen herhaling)
      const o = cur.ayat[k], w = mine && (mine.wa || 0) > (c.wa || 0) ? mine : c;
      if ((w.wa || 0) !== (o.wa || 0)) { o.wa = w.wa; if (w.ww) o.ww = w.ww; else delete o.ww; }
    }
    for (const [k, r] of Object.entries(inc.words || {})) {
      const c = cleanWord(r);
      if (!c || typeof k !== 'string' || k.length > 200) continue;
      cur.words = cur.words || {};
      const mine = cur.words[k];
      const newer = !mine || (c.lr || c.added || '') > (mine.lr || mine.added || '') ||
        ((c.lr || c.added || '') === (mine.lr || mine.added || '') && (c.at || 0) > (mine.at || 0));
      if (newer) cur.words[k] = c;
    }
    // weggehaalde woorden: weg als ze niet ná het weghalen opnieuw bewaard zijn
    for (const [k, t] of Object.entries(inc.wordsDel || {})) {
      if (typeof k !== 'string' || k.length > 200 || !Number.isFinite(t)) continue;
      cur.wordsDel = cur.wordsDel || {};
      cur.wordsDel[k] = Math.max(cur.wordsDel[k] || 0, t);
    }
    for (const [k, t] of Object.entries(cur.wordsDel || {})) {
      if (cur.words && cur.words[k] && (cur.words[k].at || 0) <= t) delete cur.words[k];
    }
    for (const [k, v] of Object.entries(inc.ach && typeof inc.ach === 'object' ? inc.ach : {})) {
      if (!ACH.some(a => a[0] === k) || !isDay(v)) continue;
      cur.ach = cur.ach || {};
      if (!cur.ach[k] || v < cur.ach[k]) cur.ach[k] = v;
    }
    if (inc.quiz && typeof inc.quiz === 'object') {
      const q = cur.quiz || {};
      for (const f of ['n', 'perfect', 'rounds']) { const x = Math.max(+q[f] || 0, +inc.quiz[f] || 0); if (Number.isFinite(x)) q[f] = Math.min(x, 1e7); }
      cur.quiz = q;
    }
    for (const [k, v] of Object.entries(inc.mut && typeof inc.mut === 'object' ? inc.mut : {})) {
      if (!/^\d{1,3}:\d{1,3}\|\d{1,3}:\d{1,3}$/.test(k) || !isDay(v)) continue;
      cur.mut = cur.mut || {};
      if (!cur.mut[k] || v > cur.mut[k]) cur.mut[k] = v;
    }
    for (const [k, v] of Object.entries(inc.days || {})) {
      if (!isDay(k) || !v || typeof v !== 'object') continue;
      const m = cur.days[k] || {}, o = {};
      for (const f of ['a', 'w', 'e', 'n', 'np', 't']) { const x = Math.max(+m[f] || 0, +v[f] || 0); if (x) o[f] = x; }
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
    if (MAX_REV.includes(s.maxRev)) { settings.maxRev = s.maxRev; $('#maxRev').value = String(s.maxRev); }
    mergeLearn(s);
    renderLearn();
    saveSettings();
    $('#goal').value = settings.goal;
    store.set('hifz:lastBackup', today());
    renderStats();
    toast(`Back-up teruggezet: ${n} ayat bijgewerkt.`);
  }

  /* ---------- Synchroniseren tussen apparaten (Supabase) ---------- */
  // Eén rij per gebruiker (tabel hifz_sync, zie supabase/hifz_sync.sql) met je ayat, Mijn woorden,
  // dagtellingen per apparaat en een paar instellingen. Elke keer: ophalen, samenvoegen, terugschrijven.
  // De publishable key mag openbaar zijn: de database laat alleen ingelogde gebruikers hun eigen rij zien.
  const SB_URL = 'https://kupsumlgmlbpamdejjav.supabase.co';
  const SB_KEY = 'sb_publishable_b_oY6MpQiWumcpCP4cpYww_yuhprKPT';
  const SB_LIB = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.119.0/dist/umd/supabase.js';
  const SB = { client: null, user: null, busy: false, again: false, timer: null, applying: false };
  const syncOn = () => !!(SB_URL && SB_KEY);
  function deviceId() {
    let d = store.get('hifz:dev', '');
    if (!/^[a-z0-9]{8,20}$/.test(d)) { d = Math.random().toString(36).slice(2, 12) + Date.now().toString(36).slice(-4); store.set('hifz:dev', d); }
    return d;
  }
  const DAY_F = ['a', 'w', 'e', 'n', 'np', 't'];
  function cleanDays(days) {
    const o = {};
    for (const [k, v] of Object.entries(days && typeof days === 'object' ? days : {})) {
      if (!isDay(k) || !v || typeof v !== 'object') continue;
      const d = {};
      for (const f of DAY_F) { const x = +v[f]; if (Number.isFinite(x) && x > 0) d[f] = Math.min(x, 1e6); }
      if (Object.keys(d).length) o[k] = d;
    }
    return o;
  }
  function sumDays(into, days) {
    for (const [k, v] of Object.entries(days)) {
      const d = into[k] || (into[k] = {});
      for (const f of DAY_F) if (v[f]) d[f] = (d[f] || 0) + v[f];
    }
    return into;
  }
  // Voegt wat er online staat samen met wat hier staat. Past de voortgang en instellingen hier aan en
  // geeft terug wat er online moet komen te staan.
  function mergeRemote(remote) {
    remote = remote && typeof remote === 'object' ? remote : {};
    const P = getProgress();
    const dev = deviceId();
    // Dagtellingen: per apparaat apart bewaard en opgeteld, zodat oefenen op twee apparaten op
    // dezelfde dag allebei meetelt. P.days = eigen tellingen + die van de andere apparaten.
    const daysBy = {};
    for (const [d, days] of Object.entries(remote.daysBy && typeof remote.daysBy === 'object' ? remote.daysBy : {})) {
      if (/^[a-z0-9]{8,20}$/.test(d)) daysBy[d] = cleanDays(days);
    }
    const others = {};
    for (const [d, days] of Object.entries(daysBy)) if (d !== dev) sumDays(others, days);
    // Eerste keer op dit apparaat: een dag die precies gelijk is aan die van de andere apparaten kwam
    // daarvandaan (bijv. via een back-up) en telt niet nog een keer mee.
    const sameDay = (x, y) => !!x && !!y && DAY_F.every(f => (x[f] || 0) === (y[f] || 0));
    const mine = {};
    for (const [k, v] of Object.entries(cleanDays(P.days))) {
      const o = (P.syncOthers ? cleanDays(P.syncOthers)[k] : sameDay(v, others[k]) ? others[k] : null) || {}, d = {};
      for (const f of DAY_F) { const x = (v[f] || 0) - (o[f] || 0); if (x > 0) d[f] = x; }
      if (Object.keys(d).length) mine[k] = d;
    }
    P.days = sumDays(JSON.parse(JSON.stringify(mine)), others);
    P.syncOthers = others;
    daysBy[dev] = mine;
    // Ayat en woorden: per ayah/woord wint de versie die het laatst is geoefend.
    mergeProgress(P, { ayat: remote.ayat, words: remote.words, wordsDel: remote.wordsDel, ach: remote.ach, quiz: remote.quiz, mut: remote.mut });
    SB.applying = true;
    store.set('hifz:progress', P);
    // Instellingen: plan en dagdoel (nieuwste wint) en wat de herkenning van je correcties leerde.
    const s = remote.settings && typeof remote.settings === 'object' ? remote.settings : {};
    if (Number.isFinite(s.planAt) && s.planAt > (settings.planAt || 0) && validPlanAny(s.plan)) { settings.plan = cleanPlan(s.plan); settings.planAt = s.planAt; }
    if (Number.isFinite(s.goalAt) && s.goalAt > (settings.goalAt || 0) && Number.isFinite(s.goal) && s.goal >= 1 && s.goal <= 1000) { settings.goal = s.goal; settings.goalAt = s.goalAt; }
    if (Number.isFinite(s.maxRevAt) && s.maxRevAt > (settings.maxRevAt || 0) && MAX_REV.includes(s.maxRev)) { settings.maxRev = s.maxRev; settings.maxRevAt = s.maxRevAt; }
    mergeLearn(s);
    saveSettings();
    SB.applying = false;
    return {
      v: 1, ayat: P.ayat, words: P.words || {}, wordsDel: P.wordsDel || {}, ach: P.ach || {}, quiz: P.quiz || {}, mut: P.mut || {}, daysBy,
      settings: { plan: settings.plan || null, planAt: settings.planAt || 0, goal: settings.goal, goalAt: settings.goalAt || 0, maxRev: settings.maxRev, maxRevAt: settings.maxRevAt || 0, fcAlias: settings.fcAlias || [], fcStrict: settings.fcStrict || [] }
    };
  }
  function validPlanAny(p) {
    if (!p || typeof p !== 'object') return false;
    if (p.unit === 'page') return Number.isInteger(p.page) && p.page >= 1 && p.page <= 604 && [1, 2, 4].includes(p.parts) && Number.isInteger(p.part || 0) && (p.part || 0) >= 0 && (p.part || 0) < p.parts;
    return validPlan(p);
  }
  function cleanPlan(p) {
    const dir = p.dir === 'down' ? 'down' : 'up';
    if (p.unit === 'page') return { unit: 'page', page: p.page, part: p.part || 0, parts: p.parts, dir, done: !!p.done };
    return { unit: 'ayah', surah: p.surah, ayah: p.ayah, perDay: p.perDay, dir, done: !!p.done };
  }
  function loadSbLib() {
    if (window.supabase && window.supabase.createClient) return Promise.resolve(window.supabase);
    return new Promise((res, rej) => {
      const s = document.createElement('script');
      s.src = SB_LIB; s.crossOrigin = 'anonymous';
      s.onload = () => window.supabase ? res(window.supabase) : rej(new Error('bibliotheek niet geladen'));
      s.onerror = () => rej(new Error('geen verbinding'));
      document.head.appendChild(s);
    });
  }
  async function sbClient() {
    if (!SB.client) {
      const lib = await loadSbLib();
      SB.client = lib.createClient(SB_URL, SB_KEY, { auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true } });
      SB.client.auth.onAuthStateChange((ev, session) => {
        const was = SB.user && SB.user.id;
        SB.user = session ? session.user : null;
        renderSync();
        if (SB.user && SB.user.id !== was) setTimeout(() => syncNow(true), 0);
      });
    }
    return SB.client;
  }
  function syncMsg(msg, kind) {
    const el = $('#syncStatus');
    el.textContent = msg || '';
    el.className = 'note' + (kind ? ' ' + kind : '');
  }
  function renderSync() {
    const box = $('#syncBox');
    if (!box) return;
    box.hidden = !syncOn();
    $('#syncForm').hidden = !!SB.user;
    $('#syncIn').hidden = !SB.user;
    if (SB.user) {
      $('#syncWho').textContent = `Ingelogd als ${SB.user.email || 'gebruiker'}. Je voortgang wordt automatisch bijgehouden op al je apparaten.`;
      const t = store.get('hifz:lastSync', 0);
      if (!SB.busy && t) syncMsg(`Laatst gesynchroniseerd: ${new Date(t).toLocaleString('nl-NL', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}`, 'ok');
    }
  }
  async function syncNow(quiet) {
    if (!syncOn() || !SB.user) return false;
    if (SB.busy) { SB.again = true; return false; }
    SB.busy = true; clearTimeout(SB.timer);
    if (!quiet) syncMsg('Bezig met synchroniseren…');
    try {
      const c = await sbClient();
      const { data: row, error } = await c.from('hifz_sync').select('data').eq('user_id', SB.user.id).maybeSingle();
      if (error) throw error;
      const blob = mergeRemote(row && row.data);
      const { error: e2 } = await c.from('hifz_sync').upsert({ user_id: SB.user.id, data: blob, updated_at: new Date().toISOString() });
      if (e2) throw e2;
      store.set('hifz:lastSync', Date.now());
      SB.busy = false;
      renderSync(); renderStats(); renderLearn();
      $('#maxRev').value = String(settings.maxRev);
      $('#goal').value = settings.goal;
      if (!quiet) toast('Gesynchroniseerd ✓');
      return true;
    } catch (e) {
      SB.busy = false;
      syncMsg(navigator.onLine === false ? 'Geen internet: je voortgang wordt gesynchroniseerd zodra je weer online bent.' : `Synchroniseren lukte niet (${(e && e.message) || e}).`, 'warn');
      return false;
    } finally {
      if (SB.again) { SB.again = false; scheduleSync(); }
    }
  }
  function scheduleSync(ms = 4000) {
    if (!syncOn() || !SB.user) return;
    clearTimeout(SB.timer);
    SB.timer = setTimeout(() => syncNow(true), ms);
  }
  store.onSet = k => { if (!SB.applying && !store.quiet && (k === 'hifz:progress' || k === 'hifz:settings')) scheduleSync(); };
  async function signIn(create) {
    const email = $('#syncEmail').value.trim(), pass = $('#syncPass').value;
    if (!/^\S+@\S+\.\S+$/.test(email)) { syncMsg('Vul een geldig e-mailadres in.', 'warn'); return; }
    if (pass.length < 8) { syncMsg('Kies een wachtwoord van minstens 8 tekens.', 'warn'); return; }
    syncMsg(create ? 'Account maken…' : 'Inloggen…');
    try {
      const c = await sbClient();
      if (create) {
        const { data, error } = await c.auth.signUp({ email, password: pass, options: { emailRedirectTo: location.origin + location.pathname } });
        if (error) throw error;
        $('#syncPass').value = '';
        if (!data.session) syncMsg('Bijna klaar: open de bevestigingsmail van Supabase en klik op de link. Log daarna hier in.', 'ok');
      } else {
        const { error } = await c.auth.signInWithPassword({ email, password: pass });
        if (error) throw error;
        $('#syncPass').value = '';
      }
    } catch (e) {
      const m = String((e && e.message) || e);
      syncMsg(/invalid login/i.test(m) ? 'E-mail of wachtwoord klopt niet.' : /not confirmed/i.test(m) ? 'Je e-mailadres is nog niet bevestigd. Klik eerst op de link in de mail van Supabase.' : /already registered/i.test(m) ? 'Er bestaat al een account met dit e-mailadres. Log in.' : `Dat lukte niet (${m}).`, 'warn');
    }
  }
  async function signOut() {
    await syncNow(true);
    try { await (await sbClient()).auth.signOut(); } catch { /* niet erg */ }
    SB.user = null;
    syncMsg('Uitgelogd. Je voortgang blijft op dit apparaat staan.');
    renderSync();
  }
  async function initSync() {
    renderSync();
    if (!syncOn()) return;
    $('#syncForm').addEventListener('submit', e => { e.preventDefault(); signIn(false); });
    $('#syncUp').addEventListener('click', () => signIn(true));
    $('#syncNowBtn').addEventListener('click', () => syncNow(false));
    $('#syncOutBtn').addEventListener('click', signOut);
    document.addEventListener('visibilitychange', () => {
      if (!SB.user) return;
      if (document.visibilityState === 'hidden' && SB.timer) syncNow(true); // nog niet verstuurde wijzigingen
      else if (document.visibilityState === 'visible' && Date.now() - store.get('hifz:lastSync', 0) > 60000) syncNow(true);
    });
    if (window.addEventListener) window.addEventListener('online', () => scheduleSync(500));
    // Alleen de bibliotheek laden als je eerder hebt ingelogd (of terugkomt van de bevestigingsmail).
    let hasSession = typeof location !== 'undefined' && /access_token|code=/.test(location.hash + location.search);
    try { for (let i = 0; i < localStorage.length; i++) if (/^sb-.*-auth-token$/.test(localStorage.key(i) || '')) hasSession = true; } catch { /* geen opslag */ }
    if (hasSession) {
      try {
        const c = await sbClient();
        const { data } = await c.auth.getSession();
        SB.user = data.session ? data.session.user : null;
        renderSync();
        if (SB.user) syncNow(true);
      } catch { syncMsg('Synchroniseren is nu niet bereikbaar.', 'warn'); }
    }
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
      toast(`Tijd voor een back-up: ${learned} ayat in je schema. Tik op het tandwiel en dan bij Back-up op Downloaden.`, 'warn');
    }
  }

  /* ---------- Dashboard: streak, dagdoel, tijd, Koranvoortgang en prestaties ---------- */
  const fmtMin = sec => {
    const m = Math.round((sec || 0) / 60);
    return m < 60 ? `${m} min` : `${Math.floor(m / 60)} u ${String(m % 60).padStart(2, '0')}`;
  };
  function bestStreak(days) {
    let best = 0, run = 0, prev = null;
    for (const k of Object.keys(days).filter(k => isDay(k) && days[k] && days[k].a).sort()) {
      const d = new Date(k + 'T12:00:00');
      run = prev && Math.round((d - prev) / 864e5) === 1 ? run + 1 : 1;
      best = Math.max(best, run); prev = d;
    }
    return best;
  }
  function ayatOnPage(pg) {
    if (!PAGE_STARTS || S.list.length !== 114 || pg < 1 || pg > 604) return 0;
    const cum = cumCounts(), g = ([sn, a]) => cum[sn - 1] + a - 1;
    return (pg < 604 ? g(PAGE_STARTS[pg]) : cum[114]) - g(PAGE_STARTS[pg - 1]);
  }
  // Automatisch dagdoel: wat je vandaag nieuw leert (volgens je plan) + wat er vandaag te herhalen is.
  // Eén keer per dag vastgezet (en opnieuw als je je plan aanpast), zodat het niet krimpt terwijl je herhaalt.
  function goalParts() {
    const P = getProgress(), t = P.days[today()] || {}, td = today();
    // te herhalen: nog open, plus wat je vandaag al herhaald hebt (anders krimpt het doel tijdens het herhalen)
    // Nooit meer dan je maximum per dag; bij achterstand telt nieuwe stof even niet mee.
    let due = 0;
    for (const r of Object.values(P.ayat)) if (r.learned && (r.due <= td || (r.lr === td && r.since !== td))) due++;
    const R = reviewToday();
    if (R.max) due = Math.min(due, R.max);
    let nw = 0;
    const p = settings.plan;
    if (p && !p.done && !R.behind) {
      if (p.unit === 'page') nw = (t.np || 0) >= 1 ? 0 : Math.ceil(ayatOnPage(p.page) / (p.parts || 1));
      else { const nr = newRange(); nw = nr ? Math.max(0, nr.to - nr.from + 1 - (t.n || 0)) : 0; }
    }
    return { nw: nw + (t.n || 0), due };
  }
  function dailyGoal() {
    if (settings.goalMode === 'vast') return { g: Math.max(1, +settings.goal || 10), auto: false };
    if (S.list.length !== 114) return { g: 0, auto: true, wait: true };
    const td = today(), ag = settings.autoGoal;
    if (!ag || ag.day !== td || ag.planAt !== (settings.planAt || 0) || ag.mx !== settings.maxRev) {
      const { nw, due } = goalParts();
      settings.autoGoal = { day: td, planAt: settings.planAt || 0, mx: settings.maxRev, g: nw + due, nw, due };
      saveSettings();
    }
    const a = settings.autoGoal;
    return { g: a.g, auto: true, nw: a.nw, due: a.due };
  }

  // Tijd in de app: telt alleen als de app zichtbaar is en je hem gebruikt (of aan het luisteren/reciteren bent).
  const TIME = { pending: 0, last: Date.now() };
  for (const ev of ['pointerdown', 'keydown', 'scroll', 'touchstart']) document.addEventListener(ev, () => { TIME.last = Date.now(); }, { passive: true });
  function flushTime() {
    if (!TIME.pending) return;
    const P = getProgress(), d = P.days[today()] || (P.days[today()] = {});
    d.t = (d.t || 0) + TIME.pending;
    TIME.pending = 0;
    store.quiet = true; store.set('hifz:progress', P); store.quiet = false; // niet meteen synchroniseren
    renderTime(P);
  }
  function timeTick() {
    const visible = !(typeof document.hidden === 'boolean' && document.hidden);
    if (visible && (Date.now() - TIME.last < 90000 || S.listening || (typeof play !== 'undefined' && play.on))) TIME.pending += 15;
    if (TIME.pending >= 60) flushTime();
  }
  if (typeof setInterval === 'function' && typeof window !== 'undefined' && window.document === document) setInterval(timeTick, 15000);
  document.addEventListener('visibilitychange', () => { if (document.hidden) flushTime(); });
  function renderTime(P) {
    if (!$('#timeToday')) return;
    const t = (P.days[today()] || {}).t || 0;
    let week = 0;
    for (let k = 0; k < 7; k++) { const d = new Date(); d.setDate(d.getDate() - k); week += (P.days[dkey(d)] || {}).t || 0; }
    $('#timeToday').textContent = fmtMin(t + TIME.pending);
    $('#timeWeek').textContent = fmtMin(week + TIME.pending);
  }

  // Prestaties: [id, symbool, naam, uitleg, test(statistiek)]
  const ACH = [
    ['first', '🌱', 'Eerste stap', 'Je eerste ayah gereciteerd', x => x.recited >= 1],
    ['l10', '📖', '10 ayat', '10 ayat geleerd', x => x.learned >= 10],
    ['l50', '📗', '50 ayat', '50 ayat geleerd', x => x.learned >= 50],
    ['l100', '📚', '100 ayat', '100 ayat geleerd', x => x.learned >= 100],
    ['l500', '🏛️', '500 ayat', '500 ayat geleerd', x => x.learned >= 500],
    ['l1000', '💎', '1000 ayat', '1000 ayat geleerd', x => x.learned >= 1000],
    ['fatiha', '🌸', 'Al-Fatiha', 'Al-Fatiha helemaal geleerd', x => x.surahDone.has(1)],
    ['surah1', '⭐', 'Eerste surah', 'Een hele surah geleerd', x => x.surahDone.size >= 1],
    ['surah10', '🌟', '10 surahs', '10 hele surahs geleerd', x => x.surahDone.size >= 10],
    ['juzamma', '🌙', 'Juz Amma', 'Juz 30 helemaal geleerd', x => x.juzDone.has(30)],
    ['juz1', '🏅', 'Eerste juz', 'Een hele juz geleerd', x => x.juzDone.size >= 1],
    ['hafiz', '👑', 'Hafiz', 'De hele Koran geleerd', x => x.learned >= x.total],
    ['s3', '🔥', '3 dagen', '3 dagen op rij geoefend', x => x.best >= 3],
    ['s7', '🔥', 'Een week', '7 dagen op rij geoefend', x => x.best >= 7],
    ['s30', '☄️', 'Een maand', '30 dagen op rij geoefend', x => x.best >= 30],
    ['s100', '🌋', '100 dagen', '100 dagen op rij geoefend', x => x.best >= 100],
    ['p10', '✨', 'Foutloos', '10 ayat foutloos uit je hoofd opgezegd', x => x.perfect >= 10],
    ['p100', '🎯', 'Meesterlijk', '100 ayat foutloos uit je hoofd opgezegd', x => x.perfect >= 100],
    ['w10', '🔤', 'Woordenschat', '10 woorden in Mijn woorden', x => x.words >= 10],
    ['w50', '📝', 'Woordenkenner', '50 woorden in Mijn woorden', x => x.words >= 50],
    ['d30', '📅', '30 oefendagen', 'Op 30 verschillende dagen geoefend', x => x.days >= 30],
    ['t1', '⏱️', 'Eerste uur', '1 uur in de app geoefend', x => x.time >= 3600],
    ['t10', '⌛', '10 uur', '10 uur in de app geoefend', x => x.time >= 36000],
    ['t50', '🕰️', '50 uur', '50 uur in de app geoefend', x => x.time >= 180000],
    ['quiz1', '🎙️', 'Eerste toets', 'Een overhoring afgemaakt', x => x.quizRounds >= 1],
    ['quiz25', '🧠', 'Scherp', '25 toetsvragen foutloos', x => x.quizPerfect >= 25],
    ['mut5', '⚖️', 'Onderscheider', '5 paren gelijkende ayat geoefend', x => x.mut >= 5]
  ];
  function achStats(D, P) {
    const learned = D.st.filter(x => x !== 'new').length;
    const surahDone = new Set(), juzDone = new Set();
    D.surahs.forEach((c, i) => { if (learnedOf(c) === c.total) surahDone.add(i + 1); });
    if (D.juzs) D.juzs.forEach((c, i) => { if (c.total && learnedOf(c) === c.total) juzDone.add(i + 1); });
    let recited = 0, days = 0, time = 0;
    for (const d of Object.values(P.days)) { recited += d.a || 0; if (d.a) days++; time += d.t || 0; }
    return {
      learned, total: D.total, surahDone, juzDone, recited, days, time: time + TIME.pending,
      best: bestStreak(P.days), perfect: Object.values(P.ayat).filter(r => r.m).length, words: Object.keys(P.words || {}).length,
      quizRounds: (P.quiz || {}).rounds || 0, quizPerfect: (P.quiz || {}).perfect || 0, mut: Object.keys(P.mut || {}).length
    };
  }
  function checkAchievements(D, P) {
    const x = achStats(D, P), first = !P.ach;
    P.ach = P.ach || {};
    const got = ACH.filter(a => !P.ach[a[0]] && a[4](x));
    if (!got.length) { if (first) store.set('hifz:progress', P); return; }
    for (const a of got) P.ach[a[0]] = today();
    store.set('hifz:progress', P);
    const last = got[got.length - 1];
    if (got.length === 1) toast(`🏆 Prestatie behaald: ${last[1]} ${last[2]}`);
    else toast(`🏆 ${got.length} prestaties behaald, waaronder ${last[1]} ${last[2]}`);
  }
  function renderAch(P) {
    const grid = $('#achGrid');
    if (!grid) return;
    grid.innerHTML = '';
    let n = 0;
    for (const [id, icon, name, info] of ACH) {
      const when = (P.ach || {})[id];
      if (when) n++;
      const d = document.createElement('div');
      d.className = 'ach' + (when ? ' got' : '');
      d.title = info + (when ? ` · behaald op ${fmtDay(when)}` : ' · nog niet behaald');
      const i = document.createElement('span'); i.className = 'ach-i'; i.textContent = icon;
      const t = document.createElement('span'); t.className = 'ach-t'; t.textContent = name;
      const u = document.createElement('span'); u.className = 'ach-u'; u.textContent = when ? fmtDay(when) : info;
      d.appendChild(i); d.appendChild(t); d.appendChild(u);
      grid.appendChild(d);
    }
    $('#achCount').textContent = `${n} van ${ACH.length}`;
  }
  function tileClass(c) {
    const l = learnedOf(c);
    return l === 0 ? 'pg-new' : c.weak ? 'pg-weak' : c.strong === c.total ? 'pg-strong' : l === c.total ? 'pg-done' : 'pg-part';
  }
  /* ---------- Koran: surah, juz of zelf kiezen ---------- */
  // De lijst wordt één keer opgebouwd en daarna alleen bijgewerkt, zodat zoeken en ingevulde
  // ayat blijven staan als je voortgang verandert.
  const K = { rows: [], open: 0, D: null };
  const plain = t => String(t).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9\u0600-\u06ff]/g, '');
  // Verschillende spellingen gelijk maken: bakara/Baqara, noer/Noor, jasien/Yaseen.
  const spell = t => plain(t).replace(/q/g, 'k').replace(/oe|ou|oo/g, 'u').replace(/ie|ee|ij/g, 'i').replace(/dj/g, 'j').replace(/y/g, 'j').replace(/(.)\1+/g, '$1');
  function renderKoran(D) {
    K.D = D;
    if (S.surah) $('#goOnT').textContent = S.view === 'page' ? `Pagina ${S.pageFrom}${S.pageTo > S.pageFrom ? '–' + S.pageTo : ''}` : rangeName(S.surah.n, S.from, S.to);
    $('#goOn').hidden = !S.surah;
    const ul = $('#kList');
    if (!K.rows.length) {
      for (const meta of S.list) {
        const li = document.createElement('li'), b = document.createElement('button');
        b.type = 'button'; b.className = 'k-row'; b.setAttribute('aria-expanded', 'false');
        b.innerHTML = '<span class="k-n"></span><span class="k-t"><b></b><small></small></span><span class="k-ar" lang="ar" dir="rtl"></span><span class="k-p"></span>';
        b.children[0].textContent = meta.n;
        b.querySelector('b').textContent = meta.en;
        b.querySelector('small').textContent = `${meta.count} ayat`;
        b.children[2].textContent = meta.ar.replace(/^\s*س\S*و\S*ر\S*ة\S*\s+/, '');
        b.onclick = () => openSurah(K.open === meta.n ? 0 : meta.n);
        li.appendChild(b); ul.appendChild(li);
        K.rows.push({ meta, li, b, key: spell(meta.en) + ' ' + plain(meta.en) + ' ' + plain(meta.tr) + ' ' + norm(meta.ar) });
      }
    }
    D.surahs.forEach((c, i) => {
      const r = K.rows[i], l = learnedOf(c), sig = [c.strong, c.busy, c.weak].join();
      if (r.sig === sig) return;
      r.sig = sig;
      r.b.lastChild.textContent = l ? Math.max(1, Math.floor(100 * l / c.total)) + '%' : '';
      const old = r.b.querySelector('.ov-bar'); if (old) old.remove();
      if (l) r.b.querySelector('.k-t').appendChild(bar(c));
    });
  }
  function filterKoran() {
    const raw = $('#kSearch').value.trim(), q = plain(raw), ar = /[\u0600-\u06ff]/.test(raw) ? norm(raw) : '';
    let n = 0;
    for (const r of K.rows) {
      const hit = !raw || (ar ? r.key.includes(ar) : /^\d+$/.test(q) ? String(r.meta.n).startsWith(q) : !!q && (r.key.includes(q) || r.key.includes(spell(raw))));
      r.li.hidden = !hit; if (hit) n++;
    }
    $('#kNone').hidden = n > 0;
  }
  // Een surah openklappen: welk stuk, en wat wil je ermee?
  function openSurah(n) {
    for (const r of K.rows) if (r.box) { r.box.remove(); r.box = null; r.b.setAttribute('aria-expanded', 'false'); }
    K.open = n;
    if (!n) return;
    const r = K.rows[n - 1], cnt = r.meta.count, P = getProgress();
    // korte surah: helemaal; lange surah: vanaf de eerste ayah die je nog niet kent
    let from = 1, to = cnt;
    if (cnt > 20) {
      while (from <= cnt && (P.ayat[n + ':' + from] || {}).learned) from++;
      if (from > cnt) from = 1;
      to = Math.min(cnt, from + 6);
    }
    const box = document.createElement('div');
    box.className = 'k-box';
    box.innerHTML = '<div class="k-range"><label>Ayah <input type="number" min="1" inputmode="numeric"></label><label>t/m <input type="number" min="1" inputmode="numeric"></label></div><div class="k-acts"></div>';
    const [f, t] = box.querySelectorAll('input');
    f.max = t.max = cnt; f.value = from; t.value = to;
    const range = () => {
      const x = clamp(Math.floor(+f.value) || 1, 1, cnt), y = clamp(Math.floor(+t.value) || x, x, cnt);
      f.value = x; t.value = y;
      return [x, y];
    };
    const load = ([x, y]) => S.view === 'page' && PAGE_STARTS ? loadPages(pageOf(n, x), pageOf(n, y)) : loadRange(n, x, y);
    const acts = [
      ['Lezen', x => { setVis('visible'); return load(x); }],
      ['Luisteren', async x => { setVis('visible'); await load(x); const i = S.ayahs.findIndex(a => a.sn === n && a.num === x[0]); if (i >= 0) startAudio(i); }],
      ['Leren', x => startGuide(n, x[0], x[1], false)],
      ['Opzeggen', x => { setVis('hidden'); return load(x); }],
      ['Overhoren', () => startQuiz(n)],
      ['Ken ik al', x => markKnown(n, x[0], x[1])]
    ];
    for (const [label, fn] of acts) {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'btn'; b.textContent = label;
      b.onclick = () => fn(range());
      box.lastChild.appendChild(b);
    }
    r.li.appendChild(box); r.box = box;
    r.b.setAttribute('aria-expanded', 'true');
  }
  function showKoranPart(k) {
    for (const [id, v] of [['#kSurah', 'surah'], ['#kJuz', 'juz'], ['#kZelf', 'zelf']]) $(id).hidden = v !== k;
    document.querySelectorAll('#kSeg button').forEach(b => b.setAttribute('aria-checked', String(b.dataset.k === k)));
  }
  function renderQuran(D) {
    const learned = D.st.filter(x => x !== 'new').length, strong = D.st.filter(x => x === 'strong').length;
    const pct = learned / D.total * 100;
    $('#qPct').textContent = (pct > 0 && pct < 1 ? pct.toFixed(1).replace('.', ',') : Math.round(pct)) + '%';
    $('#qSub').textContent = `${learned} van ${D.total} ayat geleerd${strong ? ` · ${strong} sterk` : ''}`;
    const qb = $('#qBar');
    qb.innerHTML = '';
    const all = { strong, busy: D.st.filter(x => x === 'busy').length, weak: D.st.filter(x => x === 'weak').length, total: D.total };
    for (const k of ['strong', 'busy', 'weak']) { if (!all[k]) continue; const i = document.createElement('i'); i.className = 'ov-' + k; i.style.width = (100 * all[k] / all.total) + '%'; qb.appendChild(i); }
    const jg = $('#juzGrid');
    jg.innerHTML = '';
    if (!D.juzs) jg.innerHTML = '<p class="note">De juz-indeling wordt geladen…</p>';
    else D.juzs.forEach((c, i) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'juz-tile ' + tileClass(c);
      const l = learnedOf(c), p = Math.round(100 * l / (c.total || 1));
      b.title = `Juz ${i + 1}: ${l}/${c.total} ayat geleerd${c.weak ? `, ${c.weak} zwak` : ''}`;
      const n = document.createElement('b'); n.textContent = i + 1;
      const v = document.createElement('span'); v.textContent = p + '%';
      const f = document.createElement('i'); f.style.width = p + '%';
      b.appendChild(n); b.appendChild(v); b.appendChild(f);
      b.onclick = () => { const [sn, a] = JUZ_STARTS[i]; loadRange(sn, a, Math.min(S.list[sn - 1].count, a + 6)); };
      jg.appendChild(b);
    });
    renderKoran(D);
  }
  function renderDash(P) {
    if (!$('#streak')) return;
    const t = P.days[today()] || {};
    // streak met vuurtje: brandt als je vandaag al geoefend hebt
    const st = streak(P.days), lit = !!t.a;
    $('#streak').textContent = st;
    $('#streakLbl').textContent = st === 1 ? 'dag op rij' : 'dagen op rij';
    $('#streakBox').classList.toggle('lit', lit);
    $('#streakNote').textContent = lit ? (st > 1 ? 'Je reeks brandt. Tot morgen!' : 'Je vuurtje brandt. Kom morgen terug!')
      : st ? 'Reciteer vandaag om je reeks te houden.' : 'Reciteer vandaag om een reeks te beginnen.';
    $('#bestStreak').textContent = Math.max(st, bestStreak(P.days));
    // dagdoel
    const g = dailyGoal(), done = t.a || 0;
    $('#goalNum').textContent = done;
    $('#goalOf').textContent = g.wait || !g.g ? 'ayat vandaag' : `van ${g.g} ayat`;
    $('#ringFg').style.strokeDashoffset = 326.73 * (1 - (g.g ? Math.min(1, done / g.g) : done ? 1 : 0));
    $('#goalNote').textContent = !g.auto ? 'Vast dagdoel (aan te passen bij Instellingen)'
      : g.wait ? '' : g.g === 0 && !settings.plan ? 'Maak een plan, dan vult de app je dagdoel in.'
      : g.g === 0 ? 'Vandaag staat er niets gepland ✓'
      : done >= g.g ? 'Dagdoel gehaald! ✓' : `Doel: ${g.nw} nieuw + ${g.due} herhalen`;
    $('#acc').textContent = t.w ? Math.round(100 * (1 - (t.e || 0) / t.w)) + '%' : '–';
    renderTime(P);
    if ($('#quizSub')) {
      const n = Object.values(P.ayat).filter(r => r.learned).length;
      $('#quizSub').textContent = n >= 2 ? `5 vragen uit ${n} ayat die je kent` : 'Leer eerst een paar ayat';
      const spots = weakSpots().length;
      $('#weakSub').textContent = spots ? `${spots} ${spots === 1 ? 'plek' : 'plekken'} waar je haperde` : 'Verschijnen als je met verborgen tekst reciteert';
      const pairs = Q.ayat ? mutPairs().length : null;
      $('#mutSub').textContent = pairs == null ? 'Ayat die op elkaar lijken uit elkaar houden' : pairs ? `${pairs} ${pairs === 1 ? 'paar' : 'paren'} in wat je kent` : 'Nog geen paren in wat je kent';
    }
    if (S.list.length === 114) {
      const D = overviewData();
      renderQuran(D);
      checkAchievements(D, P);
      renderAch(P);
    }
  }

  function renderStats() {
    renderWords();
    const P = getProgress();
    renderDash(P);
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
    if (T) { quizStepFinished(false); return; }
    if (MD) { mutStepFinished(false); return; }
    if (D && D.cur) { dayReviewFinished(); return; }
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
      const la = S.ayahs[S.ayahs.length - 1];
      const r = P.ayat[la.sn + ':' + la.num];
      if (r && r.due) lines.push(`Volgende herhaling: ${r.due === addDays(1) ? 'morgen' : 'over ' + r.int + ' dagen'}.`);
    }
    const isPage = S.view === 'page';
    const atEnd = isPage ? S.pageTo >= 604 : S.to >= S.surah.count;
    const size = isPage ? S.pageTo - S.pageFrom + 1 : S.to - S.from + 1;
    const next = () => {
      if (isPage) { if (!atEnd) loadPages(S.pageTo + 1, Math.min(604, S.pageTo + size)); }
      else if (!atEnd) loadRange(S.surah.n, S.to + 1, Math.min(S.surah.count, S.to + size));
      else if (S.surah.n < 114) { const nx = S.list[S.surah.n]; loadRange(nx.n, 1, Math.min(nx.count, 7)); }
    };
    showDialog('Reeks afgerond',
      [[Math.round(100 * (1 - err / words)) + '%', 'nauwkeurig'], [err, 'fouten'], [hints, 'hints']],
      lines,
      [
        { label: 'Opnieuw', fn: reset },
        { label: 'Opnieuw, verborgen', fn: () => { setVis('hidden'); reset(); } },
        { label: isPage ? (atEnd ? 'Sluiten' : (size > 1 ? "Volgende pagina's" : 'Volgende pagina')) : atEnd ? (S.surah.n < 114 ? 'Volgende surah' : 'Sluiten') : 'Volgende ayat', primary: true, fn: next }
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
  // Het model (whisper-tiny-ar-quran van Tarteel, Apache-2.0) draait in asr-worker.js.
  // Hier: microfoon opnemen, omzetten naar 16 kHz, knippen bij pauzes, en per stukje laten
  // CONTROLEREN welke van de verwachte woorden erin zitten (sneller en betrouwbaarder bij gewone
  // stemmen dan vrij herkennen; zie de test op recitaties van gewone reciteurs).
  const MODELS = {
    'tarteel': { name: 'whisper-tiny-ar-quran-v2', label: 'Tarteel-model', worker: 'asr-worker.js' },
    'tarteel-base': { name: 'whisper-tiny-ar-quran-v2', label: 'Tarteel-model', worker: 'asr-worker.js' }, // oude keuze → zelfde model
    // FastConformer: schrijft uit wat je zegt (vult geen woorden aan); daarna dezelfde vergelijking als bij Google.
    'fc': { name: 'fastconformer-quran-v2', label: 'FastConformer-model', worker: 'fc-worker.js', asr: true }
  };
  // Gemiddelde log-kans per woord waaronder een woord als fout/overgeslagen telt. Afgesteld op
  // recitaties van gewone reciteurs (RetaSy): ±2% van de goede woorden komt eronder.
  // Test: 79% van de overgeslagen/verkeerde woorden valt eronder.
  let VERIFY_THR = -2.5;
  const VERIFY_THR_AFTER_ERR = -4.0;
  // Persoonlijke drempel uit je correcties: woorden die je goed rekende (tCorr) laten hem iets zakken,
  // woorden die je als fout markeerde (tMiss) iets stijgen. Altijd binnen −3,2…−2,2.
  const quantile = (arr, q) => { const a = arr.slice().sort((x, y) => x - y); return a[Math.min(a.length - 1, Math.max(0, Math.floor(q * (a.length - 1))))]; };
  function updatePersonalThr() {
    let thr = -2.5;
    const c = settings.tCorr || [], m = settings.tMiss || [];
    if (c.length >= 5) thr = Math.min(thr, quantile(c, 0.2) - 0.2);
    if (m.length >= 3) thr = Math.max(thr, quantile(m, 0.5) + 0.1);
    VERIFY_THR = clamp(thr, -3.2, -2.2);
  }
  function isModel() { return Object.prototype.hasOwnProperty.call(MODELS, settings.engine); }
  const curModel = () => (MODELS[settings.engine] || MODELS.tarteel).name;
  const curLabel = () => (MODELS[settings.engine] || MODELS.tarteel).label;
  const isAsr = () => !!(MODELS[settings.engine] || {}).asr;
  const dlog = (...a) => { if (M.debug) M.log.push([Math.round(performance.now()), ...a]); };
  const M = {
    worker: null, state: 'idle', model: null, // state: idle | loading | ready | error
    files: {}, waiters: [], queue: [], busy: false, nextId: 1,
    stream: null, ctx: null, node: null, sink: null, starting: false,
    vad: null, carry: new Float32Array(0), stats: [], debug: false, log: []
  };

  function modelStatus(msg, kind) {
    const el = $('#modelStatus');
    el.textContent = msg || '';
    el.className = 'note' + (kind ? ' ' + kind : '');
  }

  function ensureWorker() {
    const file = (MODELS[settings.engine] || MODELS.tarteel).worker;
    if (M.worker && M.workerFile === file) return;
    if (M.worker) { M.worker.terminate(); M.busy = false; M.job = null; M.queue.length = 0; } // ander soort model
    M.workerFile = file;
    M.worker = new Worker(file, { type: 'module' });
    M.worker.onmessage = e => {
      const m = e.data;
      if (m.type === 'progress') {
        if (m.model !== M.model) return;
        const p = m.p;
        if (p.file && p.total) M.files[p.file] = { loaded: p.loaded || 0, total: p.total };
        if (p.status === 'done' && p.file && M.files[p.file]) M.files[p.file].loaded = M.files[p.file].total;
        const f = Object.values(M.files);
        let tot = f.reduce((t, x) => t + x.total, 0), got = f.reduce((t, x) => t + x.loaded, 0);
        if (p.all) { tot = p.all; got = Math.min(p.got || 0, p.all); }
        if (tot > 2e6) {
          const msg = `${curLabel()} downloaden… ${Math.round(100 * got / tot)}% (${Math.round(got / 1e6)} van ${Math.round(tot / 1e6)} MB)`;
          modelStatus(msg);
          if (S.listening) showHeard('', '');
        }
      } else if (m.type === 'ready') {
        if (m.model !== M.model) return; // antwoord voor een model dat intussen niet meer gekozen is
        M.state = 'ready';
        M.device = m.device || '';
        modelStatus(`${curLabel()} staat klaar op dit apparaat ✓${M.device === 'webgpu' ? ' (rekent op de grafische kaart)' : ''}`, 'ok');
        M.waiters.splice(0).forEach(w => w.ok());
      } else if (m.type === 'error') {
        if (m.model && m.model !== M.model) return;
        M.state = 'error';
        modelStatus('Het model kon niet geladen worden: ' + m.message, 'warn');
        M.waiters.splice(0).forEach(w => w.fail(new Error(m.message)));
      } else if (m.type === 'transcribed') {
        // vrij uitgeschreven stukje: afgedwaald naar een gelijkende ayah?
        const words = (m.text || '').split(/\s+/).map(norm).filter(Boolean);
        if (S.listening && checkElsewhere(words) && S.words[S.p]) { S.status[S.p] = 'err'; render(); }
      } else if (m.type === 'heard') {
        // FastConformer: uitgeschreven tekst van een stukje
        M.busy = false;
        const job = M.job; M.job = null;
        dlog('klaar', job && (job.promote ? 'promoted' : job.preview ? 'preview' : 'final'), m.ms);
        try {
          if (m.error) toast('Herkenning mislukt: ' + m.error, 'warn');
          else if (job && job.preview && job.promote) applyHeard(job, m.text);
          else if (job && job.preview) { M.lastPreview = { job, text: m.text }; if (S.listening) { previewHeard(job, m.text); M.previewCount = (M.previewCount || 0) + 1; } }
          else if (job) {
            M.stats.push({ secs: job.secs, ms: m.ms });
            if (M.stats.length > 20) M.stats.shift();
            applyHeard(job, m.text);
            if (job.done) job.done(m);
          }
        } finally {
          pumpQueue();
          const v = M.vad;
          if (!M.busy && M.wantSpec && v && v.speaking && v.segId === M.wantSpec && v.silent > 0) streamPreview(true);
          if (!M.busy) M.wantSpec = null;
        }
      } else if (m.type === 'verified') {
        M.busy = false;
        const job = M.job; M.job = null;
        dlog('klaar', job && (job.promote ? 'promoted' : job.preview ? 'preview' : 'final'), m.ms);
        try {
          if (m.error) toast('Herkenning mislukt: ' + m.error, 'warn');
          else if (job && job.preview && job.promote) applyVerify(job, m.scores, m.base, m.eot); // werd de definitieve
          else if (job && job.preview) applyPreview(job, m.scores, m.base, m.eot);
          else if (job) {
            M.stats.push({ secs: job.secs, ms: m.ms });
            if (M.stats.length > 20) M.stats.shift();
            applyVerify(job, m.scores, m.base, m.eot);
            if (job.done) job.done(m);
          }
        } finally {
          pumpQueue(); // ook bij een fout altijd door met het volgende stukje
          // Pauze begonnen terwijl het model bezig was: de voorlopige eindbeoordeling nu alsnog starten.
          const v = M.vad;
          if (!M.busy && M.wantSpec && v && v.speaking && v.segId === M.wantSpec && v.silent > 0) streamPreview(true);
          if (!M.busy) M.wantSpec = null;
        }
      }
    };
    M.worker.onerror = e => {
      M.state = 'error';
      modelStatus('De achtergrondtaak voor het model is mislukt' + (e.message ? ': ' + e.message : '.'), 'warn');
      M.waiters.splice(0).forEach(w => w.fail(new Error('worker')));
    };
  }

  // Bij het openen alleen laden als het model al op dit apparaat staat; anders eerst vragen
  // (ongeveer 100 MB): via de knop, of vanzelf bij de eerste tik op de microfoon.
  async function preloadModel() {
    let have = M.state === 'ready' || M.state === 'loading';
    if (!have && isAsr()) {
      try { have = await caches.has('hifz-model-' + curModel()); } catch { have = true; }
    } else have = true;
    if (have) { loadModel().catch(() => {}); return; }
    modelStatus(`Het ${curLabel()} staat nog niet op dit apparaat (ongeveer 100 MB, liefst via wifi). `);
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'link'; b.textContent = 'Nu downloaden';
    b.onclick = () => loadModel().catch(() => {});
    $('#modelStatus').appendChild(b);
  }
  function loadModel() {
    const want = curModel();
    if (M.model !== want) { M.model = want; M.state = 'idle'; } // ander model gekozen
    if (M.state === 'ready') return Promise.resolve();
    try { ensureWorker(); } catch (err) { // geen achtergrondtaken in deze browser
      M.state = 'error';
      modelStatus('Het model kan in deze browser niet draaien. Kies Google.', 'warn');
      return Promise.reject(err);
    }
    const p = new Promise((ok, fail) => M.waiters.push({ ok, fail }));
    if (M.state !== 'loading') {
      M.state = 'loading';
      M.files = {};
      modelStatus(`${curLabel()} laden…`);
      M.worker.postMessage({ type: 'load', model: want });
    }
    return p;
  }

  // Tussenstand tijdens het reciteren: om de STREAM_MS wordt het stuk tot nu toe gecontroleerd, en de
  // herkende woorden lichten alvast (licht) op. De definitieve beoordeling volgt na je pauze.
  // Alleen als het model niets anders te doen heeft en het apparaat snel genoeg is.
  // Voorlopige eindbeoordeling: zodra je even stil bent (SPEC_MS), wordt het stuk tot nu toe al
  // gecontroleerd. Blijft het stil tot de pauze erkend is en zei je sindsdien niets meer, dan wordt die
  // uitkomst meteen de definitieve: het rekenwerk valt samen met het wachten op je pauze.
  const STREAM_MS = 2500, SPEC_MS = 270; // tussenstand niet te vaak: de controle na je pauze gaat voor
  function streamPreview(speculative) {
    const v = M.vad;
    if (!v || !v.speaking || M.busy || M.queue.length || M.state !== 'ready') return;
    if (!S.words.length || S.finished || S.p >= S.words.length || M.carry2) return;
    const recent = M.stats.slice(-5);
    // te traag apparaat: dan alleen de controle bij je pauze (bij FastConformer strenger: elke controle rekent de hele zin)
    if (!speculative && recent.length && recent.reduce((t, x) => t + x.ms, 0) / recent.length > (isAsr() ? 1500 : 2500)) return;
    // het stuk tot nu toe, inclusief de staart: het wegstervende einde van een woord (madd) hoort erbij
    const frames = v.seg;
    const audio = new Float32Array(frames.length * FRAME);
    frames.forEach((f, i) => audio.set(f, i * FRAME));
    const u0 = S.words[S.p].unit;
    if (isAsr()) {
      const utt = M.utt || newUtt(v.seg);
      const all = joinFrames(utt.frames);
      M.job = { u0, utt, secs: all.length / 16000, preview: true, segId: v.segId, voicedAt: v.voiced };
      dlog(speculative ? 'spec-start' : 'tussen-start', v.segId, +(all.length / 16000).toFixed(1));
      M.busy = true;
      M.worker.postMessage({ type: 'asr', id: M.nextId++, audio: all, model: M.model }, [all.buffer]);
      return;
    }
    const n = Math.min(S.units.length - u0, Math.ceil(audio.length / 16000 * 2.2) + 5, 45);
    const units = S.units.slice(u0, u0 + n).map(u => u.text);
    const context = v.afterSplit && u0 > 0 ? S.units[u0 - 1].text : '';
    M.job = { u0, n, secs: audio.length / 16000, preview: true, segId: v.segId, voicedAt: v.voiced, audio: audio.slice() };
    dlog(speculative ? 'spec-start' : 'tussen-start', v.segId, +(audio.length / 16000).toFixed(1));
    M.busy = true;
    M.worker.postMessage({ type: 'verify', id: M.nextId++, audio, units, context, model: M.model }, [audio.buffer]);
  }
  // Bij het afsluiten van een stukje: is er al een (lopende of klare) controle van precies dit stuk?
  // Dan die gebruiken in plaats van opnieuw te rekenen.
  // Een paar frames "nieuw geluid" na de start (nagalm, ademhaling) tellen niet als nieuwe spraak.
  const REUSE_SLACK = 1; // frame = 30 ms (een losse tik); meer zou een kort, zacht laatste woord kunnen missen
  function reusePreview(v) {
    const same = j => j.segId === v.segId && v.voiced - j.voicedAt <= REUSE_SLACK;
    if (M.job && M.job.preview && same(M.job)) { M.job.promote = true; return true; }
    const lp = M.lastPreview;
    if (lp && same(lp.job) && S.words[S.p] && (lp.text != null ? lp.job.utt === M.utt : S.words[S.p].unit === lp.job.u0)) {
      M.lastPreview = null;
      if (lp.text != null) applyHeard(lp.job, lp.text); else applyVerify(lp.job, lp.scores, lp.base, lp.eot);
      return true;
    }
    return false;
  }
  function applyPreview(job, scores, base, eot) {
    M.lastPreview = { job, scores, base, eot };
    if (!S.words.length || S.finished || !S.listening) return;
    if (S.words[S.p] && S.words[S.p].unit !== job.u0) return;
    const { start, end } = chooseRange(job, scores, base, eot);
    const last = end - 1; // laatste woord misschien nog niet af: dat pas bij de definitieve beoordeling
    if (end < 0 || last < start) return;
    const st = S.status.slice(), tent = st.map(() => false);
    let prevErr = start > 0;
    for (let k = start; k <= last; k++) {
      const u = S.units[job.u0 + k];
      const ok = scores[k] >= (prevErr ? VERIFY_THR_AFTER_ERR : VERIFY_THR);
      prevErr = !ok;
      for (let i = u.start; i < u.end; i++) { st[i] = ok ? 'ok' : 'err'; tent[i] = true; }
    }
    render(st, S.units[job.u0 + last].end, tent);
    M.previewCount = (M.previewCount || 0) + 1;
  }

  // Volgende stukje laten controleren tegen de verwachte woorden vanaf waar je nu bent.
  // Het venster wordt pas hier bepaald, dus na het verwerken van het vorige stukje.
  function pumpQueue() {
    if (M.busy || !M.queue.length || M.state !== 'ready') { updateProcessing(); return; }
    const seg = M.queue.shift();
    if (!S.words.length || S.finished || S.p >= S.words.length) { M.queue.length = 0; M.carry2 = null; updateProcessing(); return; }
    // Niet-herkend vorig stukje ervoor plakken (bijv. één lang aangehouden woord, dan een pauze):
    // met meer context herkent het model beide beter. Maximaal 12 s.
    if (M.carry2 && M.carry2.u0 === S.words[S.p].unit) {
      const prev = M.carry2.audio, keep = Math.min(prev.length, Math.max(0, 12 * 16000 - seg.audio.length));
      const joined = new Float32Array(keep + seg.audio.length);
      joined.set(prev.subarray(prev.length - keep)); joined.set(seg.audio, keep);
      seg.audio = joined;
    }
    M.carry2 = null;
    const secs = seg.audio.length / 16000;
    const u0 = S.words[S.p].unit;
    if (isAsr()) {
      M.job = { u0, secs, done: seg.done, utt: seg.utt };
      dlog('final-start', +secs.toFixed(1));
      M.busy = true;
      M.worker.postMessage({ type: 'asr', id: M.nextId++, audio: seg.audio, model: M.model }, [seg.audio.buffer]);
      updateProcessing();
      return;
    }
    // recitatie ~1–2,5 woorden per seconde; ruim genoeg aanbieden, het model kiest zelf het eindpunt
    const n = Math.min(S.units.length - u0, Math.ceil(secs * 2.2) + 5, 45);
    const units = S.units.slice(u0, u0 + n).map(u => u.text);
    const context = seg.afterSplit && u0 > 0 ? S.units[u0 - 1].text : '';
    M.job = { u0, n, secs, done: seg.done, audio: seg.audio.slice() }; // kopie: het origineel gaat naar de worker
    dlog('final-start', +secs.toFixed(1));
    M.busy = true;
    M.worker.postMessage({ type: 'verify', id: M.nextId++, audio: seg.audio, units, context, model: M.model }, [seg.audio.buffer]);
    updateProcessing();
  }

  // Venster vanaf je huidige positie; de basislijn ervan alvast laten berekenen terwijl je reciteert.
  const PREFETCH_UNITS = 45;
  function prefetchBaseline() {
    if (!isModel() || isAsr() || M.state !== 'ready' || !S.words.length || S.p >= S.words.length) return;
    const u0 = S.words[S.p].unit;
    const units = S.units.slice(u0, u0 + PREFETCH_UNITS).map(u => u.text);
    if (M.lastPrefetch === u0 + '|' + units[0]) return;
    M.lastPrefetch = u0 + '|' + units[0];
    M.worker.postMessage({ type: 'prefetch', units, context: '', model: M.model });
  }

  // Tot waar heb je gereciteerd? Kies k met de hoogste
  //   Σ_{i≤k} (score_i − basislijn_i − END_DELTA) + END_LAMBDA · eot_k
  // Echt gesproken woorden scoren met audio duidelijk hoger dan tegen stilte; woorden die het model
  // alleen uit het hoofd aanvult niet. eot_k is de log-kans dat de spraak na woord k stopt.
  // Overgeslagen ayah: bij elke ayah-grens in het venster wordt ook "de woorden ervóór zijn
  // overgeslagen" gewogen. Dat wint alleen als het de opname duidelijk beter verklaart (SKIP_MARGIN).
  const END_DELTA = 0.3, END_LAMBDA = 0.3, SKIP_MARGIN = 0.5;
  // Spreektempo: het model "kent" bekende ayat (zoals Al-Fatiha) zo goed dat het woorden die je nog
  // niet zei soms ook aannemelijk vindt. Daarom telt mee hoeveel letters er in de tijd dat je sprak
  // passen: snelle recitatie haalt ±10 letters per seconde. Elke letter boven dat budget kost punten.
  const RATE_LPS = 12, RATE_SLACK = 5, RATE_COST = 0.25;
  const letterCount = t => (t.match(/[ء-يٱ]/g) || []).length;
  // Duur van het gesproken deel (eerste tot laatste luide frame van 30 ms), in seconden.
  function speechSpan(audio) {
    if (!audio || !audio.length) return Infinity;
    const F = 480, e = [];
    for (let i = 0; i + F <= audio.length; i += F) { let s = 0; for (let j = i; j < i + F; j++) s += audio[j] * audio[j]; e.push(Math.sqrt(s / F)); }
    if (!e.length) return Infinity;
    const p95 = e.slice().sort((a, b) => a - b)[Math.floor(0.95 * (e.length - 1))];
    const thr = Math.max(0.004, 0.1 * p95);
    let a = -1, b = -1;
    e.forEach((x, i) => { if (x > thr) { if (a < 0) a = i; b = i; } });
    return a < 0 ? 0 : (b - a + 1) * 0.03;
  }
  function chooseRange(job, scores, base, eot) {
    if (job.span == null) job.span = speechSpan(job.audio);
    const budget = RATE_LPS * job.span + RATE_SLACK;
    const lettersOf = k => letterCount(S.units[job.u0 + k] ? S.units[job.u0 + k].text : '');
    if (!base) { // zonder basislijn: alleen op de absolute score
      let acc = 0, best = 0, end = -1;
      for (let k = 0; k < scores.length; k++) { acc += scores[k] - VERIFY_THR; if (acc > best) { best = acc; end = k; } }
      return { start: 0, end };
    }
    const gain = scores.map((s, i) => s - base[i] - END_DELTA);
    const from = s0 => {
      let acc = 0, best = 0, end = -1, letters = 0;
      for (let k = s0; k < gain.length; k++) {
        acc += gain[k];
        letters += lettersOf(k);
        const j = acc + END_LAMBDA * (eot ? eot[k] : 0) - RATE_COST * Math.max(0, letters - budget);
        if (j > best) { best = j; end = k; }
      }
      return { start: s0, end, best };
    };
    let res = from(0);
    // Alleen bij voldoende audio: op een heel kort stukje (bijv. één lang aangehouden woord) is er te
    // weinig bewijs om te besluiten dat een hele ayah is overgeslagen.
    for (let s = 1; s < gain.length && job.secs >= 2.0; s++) {
      const u = S.units[job.u0 + s];
      if (!u || S.ayahs[S.words[u.start].ai].start !== u.start) continue; // alleen bij het begin van een ayah
      const r = from(s);
      if (r.end >= 0 && r.best > res.best + SKIP_MARGIN) res = r;
    }
    return res;
  }

  // FastConformer: het model schrijft telkens de hele zin uit (alles sinds je laatste lange pauze), want
  // met de hele zin als context herkent het veel beter dan losse stukjes. Elke nieuwe uitkomst wordt
  // opnieuw uitgelijnd vanaf het begin van de zin; zo kan een later stukje een eerder woord verbeteren.
  const UTT_GAP_MS = 1500, UTT_MAX_S = 8; // korter = minder dubbel rekenen per controle
  // De zin bevat álle geluid sinds het begin (ook stille stukjes): het model hoort graag de hele context.
  function newUtt(frames = []) {
    M.utt = { frames: frames.slice(), open: true, p: S.p, mism: S.mism, st: S.status.slice(), heard: heardFinal };
    return M.utt;
  }
  const uttSecs = u => u.frames.length * FRAME / 16000;
  const joinFrames = frames => { const a = new Float32Array(frames.length * FRAME); frames.forEach((f, i) => a.set(f, i * FRAME)); return a; };
  function joinAudio(parts) {
    const out = new Float32Array(parts.reduce((t, p) => t + p.length, 0));
    let o = 0;
    for (const p of parts) { out.set(p, o); o += p.length; }
    return out;
  }
  function alignUtt(utt, text, final) {
    const words = cleanWords(text || '');
    const st = utt.st.slice();
    for (let i = 0; i < utt.p; i++) st[i] = S.status[i]; // correcties vóór de zin blijven staan
    const heard = [];
    const r = align(words, st, utt.p, utt.mism, final, final, heard);
    return { st, p: r.p, mism: r.mism, words, heard };
  }
  function applyHeard(job, text) {
    M.lastPreview = null;
    if (!S.words.length || S.finished) return;
    const utt = job.utt;
    if (!utt) { if (text) commit(text); return; }
    if (S.p < utt.p) return; // positie intussen teruggezet (opnieuw, andere ayah)
    const before = S.p;
    const r = alignUtt(utt, text, true);
    S.status = r.st; S.p = r.p; S.mism = r.mism;
    // wat het model per woord schreef (voor "Dit was goed": leren van jouw uitspraak)
    for (let i = utt.p; i < S.words.length; i++) { if (r.heard[i] != null) S.heardAt[i] = r.heard[i]; else delete S.heardAt[i]; }
    heardFinal = utt.heard;
    showHeard(text || '', '');
    if (r.words.length >= 3 && S.p - utt.p < r.words.length / 2 && S.p <= before) checkElsewhere(r.words);
    afterProgress();
    render();
  }
  function previewHeard(job, text) {
    if (!S.words.length || S.finished || !job.utt || S.p < job.utt.p) return;
    const r = alignUtt(job.utt, text, false);
    showHeard('', (text || '').trim());
    render(r.st, r.p, r.st.map((s, i) => s !== S.status[i]));
  }

  // Uitkomst verwerken: tot waar heb je gereciteerd, en welke woorden waren fout of overgeslagen?
  function applyVerify(job, scores, base, eot) {
    M.lastPreview = null; // na een definitieve beoordeling gelden oudere tussenstanden niet meer
    if (!S.words.length || S.finished) return;
    if (S.words[S.p] && S.words[S.p].unit !== job.u0) return; // positie intussen veranderd (hint, opnieuw)
    const { start, end } = chooseRange(job, scores, base, eot);
    // overgeslagen ayah(-deel): als fout markeren
    for (let k = 0; k < start && end >= 0; k++) {
      const u = S.units[job.u0 + k];
      for (let i = u.start; i < u.end; i++) S.status[i] = 'err';
    }
    if (start > 0 && end >= 0) toast('Je hebt een stuk overgeslagen; dat is rood gemarkeerd.', 'warn');
    if (end < 0) {
      M.carry2 = { u0: job.u0, audio: job.audio }; // bewaren en voor het volgende stukje plakken
      if (Q.ayat && job.audio && job.audio.length > 16000 && Date.now() - lastMutWarn > 10000) {
        M.worker.postMessage({ type: 'transcribe', id: M.nextId++, audio: job.audio.slice(), model: M.model });
      }
      M.misses = (M.misses || 0) + 1;
      // Eén keer niets herkend gebeurt vaker (een restbrokje, ademhaling); pas bij de tweede keer melden.
      if (M.misses >= 2) {
        showHeard('', '');
        const h = $('#heard');
        const s = document.createElement('span');
        s.className = 'ph'; s.dir = 'ltr';
        s.textContent = 'Ik hoor niet de woorden die nu komen. Begin opnieuw bij het omlijnde woord, of tik op Hint.';
        h.insertBefore(s, h.firstChild);
      }
      return;
    }
    M.misses = 0;
    const heard = [];
    let prevErr = start > 0; // ook na een overgeslagen stuk geldt de mildere drempel
    for (let k = start; k <= end; k++) {
      const u = S.units[job.u0 + k];
      // Na een fout woord scoort het (goede) woord erna vaak wat lager door de woordgrens:
      // daarvoor geldt een mildere drempel (test: onterecht rood van 33% naar 4%).
      const ok = scores[k] >= (prevErr ? VERIFY_THR_AFTER_ERR : VERIFY_THR);
      prevErr = !ok;
      for (let i = u.start; i < u.end; i++) { S.status[i] = ok ? 'ok' : 'err'; S.wordScore[i] = scores[k]; }
      heard.push(u.text);
    }
    S.p = S.units[job.u0 + end].end;
    S.mism = 0;
    showHeard(heard.join(' '), '');
    afterProgress();
    render();
    prefetchBaseline();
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
      prefetchBaseline();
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
      if (REC.on) recStart(); else recFreeze();
      M.node.port.onmessage = e => feed(e.data, M.ctx.sampleRate);
      lastScrolled = -1;
      render();
    } catch (err) {
      stopListening();
      if (err && (err.name === 'NotAllowedError' || err.name === 'SecurityError')) toast('Geen toegang tot de microfoon. Sta de microfoon toe in je browser.', 'warn');
      else if (M.state === 'error') toast(`Het ${curLabel()} kon niet geladen worden. Probeer het later opnieuw of kies Google.`, 'warn');
      else toast('Opnemen lukt niet: ' + ((err && err.message) || err), 'warn');
    } finally {
      M.starting = false;
    }
  }

  function stopCapture() {
    if (M.vad && M.vad.speaking) flushSegment(true);
    recStop();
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
    recPush(out);
    vadPush(out);
  }

  // Spraakdetectie op energie: een stukje eindigt na een pauze van 0,6 s (mits er al ≥ 0,4 s spraak in
  // zit; gewone reciteurs pauzeren vaak tussen losse woorden), na 1,5 s stilte, of na 10 s op het
  // stilste moment (max. 6 s: kortere stukken = snellere controle).
  // Korte stukjes = korte wachttijd: het vorige stukje wordt al gecontroleerd terwijl je doorreciteert.
  const FRAME = 480; // 30 ms bij 16 kHz
  const PAUSE_MS = 600, MAX_MS = 6000, OVERLAP_FRAMES = 20; // overlap 0,6 s bij knippen zonder pauze
  const MIN_VOICED_MS = 400, LONG_GAP_MS = 1500;
  function newVad() { return { noise: 0.002, speaking: false, pre: [], seg: [], silent: 0, voiced: 0, rest: new Float32Array(0) }; }
  function vadPush(samples) {
    const v = M.vad;
    if (!v) return;
    const all = new Float32Array(v.rest.length + samples.length);
    all.set(v.rest); all.set(samples, v.rest.length);
    let off = 0;
    for (; off + FRAME <= all.length; off += FRAME) {
      v.frame = (v.frame || 0) + 1;
      const f = all.subarray(off, off + FRAME);
      let e = 0;
      for (let i = 0; i < FRAME; i++) e += f[i] * f[i];
      const rms = Math.sqrt(e / FRAME);
      const thr = Math.max(v.noise * 3, 0.004); // ondergrens laag: ook zachte stemmen tellen mee
      const speech = rms > thr;
      const frame = f.slice();
      frame.rms = rms;
      if (isAsr() && M.utt && M.utt.open) {
        M.utt.frames.push(frame);
        if (!v.speaking && v.lastEnd != null && (v.frame - v.lastEnd) * 30 >= UTT_GAP_MS) M.utt.open = false; // lange pauze: zin klaar
      }
      if (!v.speaking) {
        v.noise = Math.max(0.001, v.noise * 0.95 + rms * 0.05);
        v.pre.push(frame);
        if (v.pre.length > 10) v.pre.shift();
        if (speech) {
          v.speaking = true; v.seg = v.pre.splice(0); v.silent = 0; v.voiced = 1; v.sinceStream = 0; v.segId = (v.segId || 0) + 1;
          // FastConformer: na een lange pauze (of een lange zin) begint een nieuwe zin
          if (isAsr() && (!M.utt || !M.utt.open || v.lastEnd == null || uttSecs(M.utt) >= UTT_MAX_S)) newUtt(v.seg);
        }
      } else {
        v.seg.push(frame);
        if (speech) { if (v.silent > 0) v.lastGap = v.silent; v.silent = 0; v.voiced++; } else v.silent++;
        const fresh = (v.voiced - (v.overlapVoiced || 0)) * 30;
        // Na een knip is het restje vaak alleen het staartje van het laatste woord: dat mag de pauze al
        // afsluiten. Zonder nieuwe spraak het restje weggooien, zodat de volgende ayah een nieuw stuk wordt.
        const minFresh = v.afterSplit ? 150 : MIN_VOICED_MS;
        if (v.silent * 30 >= PAUSE_MS && fresh >= minFresh) flushSegment(false);
        else if (v.silent * 30 >= PAUSE_MS && v.afterSplit) discardSegment();
        else if (v.silent * 30 >= LONG_GAP_MS) { if (fresh >= 250) flushSegment(false); else discardSegment(); } // lang stil: einde, of ruis
        // Lang stuk: knippen bij het eerstvolgende adempauzetje waarna je verder reciteert (een natuurlijke
        // grens). Wordt de stilte een echte pauze, dan sluit die het stuk af (met hergebruik). Alleen na
        // 9 s zonder enige stilte geforceerd knippen.
        else if (v.seg.length * 30 >= MAX_MS && ((speech && v.lastGap >= 2) || v.seg.length * 30 >= MAX_MS + 3000)) splitAtQuietest(thr);
        if (speech) v.lastGap = 0;
        // tussenstand tijdens het reciteren (zie streamPreview)
        if (v.speaking && !M.holdQueue) {
          if (!speech && v.silent * 30 === SPEC_MS && fresh >= minFresh) { v.sinceStream = 0; if (M.busy) M.wantSpec = v.segId; else streamPreview(true); }
          else if (++v.sinceStream * 30 >= STREAM_MS * (1 + v.seg.length * 30 / 6000)) { v.sinceStream = 0; if (fresh >= 600) streamPreview(); }
        }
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
    const rest = seg.slice(Math.max(0, k + 1 - (isAsr() ? 0 : OVERLAP_FRAMES)));
    emitFrames(seg.splice(0, k + 1), v.voiced, v.afterSplit);
    v.seg = rest;
    v.voiced = rest.filter(f => f.rms > thr).length;
    v.overlapVoiced = v.voiced; // deze spraak zat al in het vorige stukje
    v.afterSplit = !isAsr();    // volgend stukje begint midden in je recitatie
    if (isAsr() && M.utt && uttSecs(M.utt) >= UTT_MAX_S) newUtt(rest); // lange zin: hier (adempauzetje) een nieuwe beginnen
    v.segId = (v.segId || 0) + 1; // nieuw stuk: tussenstanden van vóór de knip gelden niet meer
    M.lastPreview = null;
    v.silent = 0;
  }
  function flushSegment(final) {
    const v = M.vad;
    if (!v || !v.speaking) return;
    v.speaking = false;
    v.lastEnd = v.frame;
    const frames = v.seg.splice(0);
    v.silent = 0;
    const voiced = v.voiced, fresh = v.voiced - (v.overlapVoiced || 0), afterSplit = v.afterSplit;
    v.voiced = 0; v.overlapVoiced = 0; v.afterSplit = false;
    // Restbrokje na knippen met (bijna) alleen de overlap: niets nieuws.
    if (afterSplit && fresh * 30 < 150) return;
    // Al gecontroleerd tijdens de pauze en sindsdien niets meer gezegd? Dan die uitkomst gebruiken.
    if (!M.holdQueue && reusePreview({ segId: v.segId, voiced })) { dlog('flush-hergebruik', v.segId); if (!final) showHeard('', ''); return; }
    dlog('flush-nieuw', v.segId, +(frames.length * 0.03).toFixed(1), M.busy ? 'bezig' : 'vrij');
    emitFrames(frames, voiced, afterSplit);
    if (!final) showHeard('', '');
  }
  function discardSegment() {
    const v = M.vad;
    v.speaking = false; v.seg = []; v.silent = 0; v.voiced = 0; v.overlapVoiced = 0; v.afterSplit = false;
    v.lastEnd = v.frame;
  }
  function emitFrames(frames, voiced, afterSplit) {
    if (voiced * 30 < 250) return; // te kort: geen spraak
    const audio = new Float32Array(frames.length * FRAME);
    frames.forEach((f, i) => audio.set(f, i * FRAME));
    if (isAsr() && !M.holdQueue) {
      // de hele zin tot nu toe laten uitschrijven; een oudere, nog wachtende versie is overbodig
      const utt = M.utt || newUtt(frames);
      for (let i = M.queue.length - 1; i >= 0; i--) if (M.queue[i].utt === utt) M.queue.splice(i, 1);
      M.queue.push({ audio: joinFrames(utt.frames), utt });
      pumpQueue();
      return;
    }
    M.queue.push({ audio, afterSplit: !!afterSplit });
    if (!M.holdQueue) pumpQueue();
  }

  // Voor testen: audio door de 16 kHz-omzetting en spraakdetectie halen; geeft de stukjes terug
  // zonder ze te verwerken.
  function vadTest(samples, rate) {
    M.vad = newVad(); M.carry = new Float32Array(0);
    const before = M.queue.length;
    M.holdQueue = true;
    for (let i = 0; i < samples.length; i += 4096) feed(samples.subarray(i, i + 4096), rate);
    flushSegment(true);
    M.holdQueue = false;
    M.vad = null;
    return M.queue.splice(before).map(x => x.audio);
  }

  // Voor testen: audio in echte tijd aanbieden, alsof je nu reciteert (met tussenstanden).
  // Geeft het aantal tussenstanden en de wachttijd na het laatste geluid.
  async function simulateLive(samples) {
    await loadModel();
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    S.listening = true; M.vad = newVad(); M.carry = new Float32Array(0); M.previewCount = 0;
    for (let i = 0; i < samples.length; i += 4096) { feed(samples.subarray(i, i + 4096), 16000); await sleep(256); }
    const tEnd = performance.now();
    await sleep(PAUSE_MS); // zoals bij echt reciteren: de app wacht op je pauze
    flushSegment(true);
    while (M.queue.length || M.busy) await sleep(20);
    const wait = performance.now() - tEnd;
    S.listening = false; M.vad = null;
    return { previews: M.previewCount, waitAfterLastSoundMs: Math.round(wait) };
  }

  // Voor testen zonder microfoon: audio (of een audiobestand) via de echte weg laten verwerken,
  // alsof je het net gereciteerd hebt. Wacht tot alle stukjes verwerkt zijn.
  async function modelTestAudio(src) {
    await loadModel();
    let samples = src;
    if (typeof src === 'string') {
      const buf = await fetch(src).then(r => r.arrayBuffer());
      samples = (await new OfflineAudioContext(1, 16000 * 60, 16000).decodeAudioData(buf)).getChannelData(0).slice();
    }
    const t0 = performance.now();
    if (isAsr()) {
      let last = null;
      M.queue.push({ audio: samples.slice(), utt: newUtt(), done: m => { last = m; } });
      pumpQueue();
      while (M.queue.length || M.busy) await new Promise(r => setTimeout(r, 50));
      return { segments: 1, ms: Math.round(performance.now() - t0), last };
    }
    const segs = vadTest(samples, 16000);
    let last = null;
    for (let i = 0; i < segs.length; i++) M.queue.push({ audio: segs[i], afterSplit: false, done: i === segs.length - 1 ? m => { last = m; } : null });
    pumpQueue();
    while (M.queue.length || M.busy) await new Promise(r => setTimeout(r, 50));
    return { segments: segs.length, ms: Math.round(performance.now() - t0), last };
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
    recPause();
    markPlaying();
    updateDock();
  }
  function markPlaying() {
    S.ayahs.forEach((a, i) => (a.els || [a.el]).forEach(el => el.classList.toggle('playing', play.on && i === play.ai)));
    if (play.on && S.ayahs[play.ai]) S.ayahs[play.ai].el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }

  /* ---------- Interface ---------- */
  // Tijdens het reciteren en oefenen: alleen de tekst en de bediening (zie .focus in style.css).
  function updateFocus() {
    const body = document.body;
    if (!body || !body.classList) return;
    const on = !!(S.listening || D || G || T || MD);
    if (body.classList.contains('focus') === on) return;
    body.classList.toggle('focus', on);
    if (S.view === 'page') requestAnimationFrame(fitPage);
  }
  function openView() {
    const drill = !!(D || G || T || MD);
    $('#visFld').hidden = drill; $('#visNote').hidden = !drill;
    $('#sizeFld').hidden = S.view === 'page'; // een mushaf-pagina past zichzelf aan de breedte aan
    $('#viewDlg').showModal();
  }
  const FS_MIN = 0.7, FS_MAX = 1.8;
  function setSize(v) {
    settings.fs = clamp(Math.round((+v || 1) * 10) / 10, FS_MIN, FS_MAX);
    saveSettings();
    $('#mushaf').style.setProperty('--fs', settings.fs);
    $('#fsVal').textContent = Math.round(settings.fs * 100) + '%';
  }
  function updateDock() {
    updateFocus();
    $('#micBtn').classList.toggle('on', S.listening);
    $('#micBtn').setAttribute('aria-pressed', S.listening);
    $('#micLbl').textContent = S.listening ? (REC.cur ? 'Ik luister en neem op… tik om te stoppen' : 'Ik luister… tik om te stoppen') : 'Tik op de microfoon en reciteer';
    $('#playBtn').classList.toggle('on', play.on);
    $('#playLbl').textContent = play.on ? 'Pauze' : 'Luister';
  }
  function toast(msg, kind, action) {
    const t = document.createElement('div');
    t.className = 'toast' + (kind ? ' ' + kind : '') + (action ? ' has-action' : '');
    const span = document.createElement('span');
    span.textContent = msg;
    t.appendChild(span);
    if (action) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'toast-btn';
      b.textContent = action.label;
      b.onclick = () => { t.remove(); action.fn(); };
      t.appendChild(b);
    }
    $('#toasts').appendChild(t);
    setTimeout(() => t.remove(), action ? 6000 : 3200);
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
    toRecite();
    if (!keepGuide) endDay();
    if (!keepGuide && G) endGuide();
    if (!keepGuide) stopDrills();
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
    S.view = 'ayah'; settings.view = 'ayah'; saveSettings(); updateUnitUi();
    S.items = S.ayat.filter(a => a.num >= from && a.num <= to).map(a => ({ ...a, sn: n }));
    heardFinal = ''; showHeard('', '');
    build();
    renderStats();
  }

  // Oefenen per mushaf-pagina (Madani, 604 pagina's). Een pagina kan meerdere surahs bevatten.
  async function loadPages(from, to, keepGuide) {
    toRecite();
    if (!keepGuide) endDay();
    if (!keepGuide && G) endGuide();
    if (!keepGuide) stopDrills();
    stopListening(); stopAudio();
    from = clamp(from | 0 || 1, 1, 604);
    to = clamp(to | 0 || from, from, Math.min(604, from + 3)); // maximaal 4 pagina's tegelijk
    Object.assign(settings, { view: 'page', page: from, pageTo: to }); saveSettings();
    S.view = 'page'; updateUnitUi();
    $('#fromPage').value = from; $('#toPage').value = to;
    setStatus('Pagina laden…');
    const items = [];
    let juz = null;
    try {
      for (let pg = from; pg <= to; pg++) {
        const data = await loadPageData(pg);
        if (juz == null) juz = data.juz;
        for (const v of data.v) {
          const [sn, num] = v.k.split(':').map(Number);
          const ayat = await loadSurahText(sn);
          const a = ayat[num - 1];
          if (a) items.push({ ...a, sn, pg, qc: v.w });
        }
      }
    } catch (e) { setStatus(`De pagina kon niet geladen worden. Controleer je internetverbinding. (${e.message})`, true); return; }
    if (!items.length) { setStatus('Geen tekst gevonden voor deze pagina.', true); return; }
    S.items = items;
    S.pageFrom = from; S.pageTo = to;
    if (!PAGE_STARTS) loadPageStarts().then(renderStats).catch(() => {}); // voor herhalen per pagina
    S.surah = S.list[items[0].sn - 1];
    S.from = items[0].num; S.to = items.filter(a => a.sn === items[0].sn).slice(-1)[0].num;
    $('#surahSel').value = S.surah.n;
    const names = [...new Set(items.map(a => a.sn))].map(n => S.list[n - 1]);
    $('#surahAr').textContent = names.map(x => x.ar).join(' · ');
    $('#surahMeta').textContent = `Pagina ${from}${to > from ? '–' + to : ''} van 604 · juz ${juz} · ${names.map(x => x.en).join(', ')}`;
    heardFinal = ''; showHeard('', '');
    build();
    renderStats();
  }

  // Tabbladen: Vandaag, Koran (kies) en Voortgang (dash). De tekst zelf (reciteer) hoort bij Koran;
  // Instellingen (instel) zit achter het tandwiel.
  const TABS = ['vandaag', 'reciteer', 'kies', 'dash', 'instel'];
  let stayOnTab = false; // keuzes bij Koran > Zelf kiezen laden de tekst zonder van tabblad te wisselen
  let beforeGear = 'vandaag';
  function showTab(t) {
    if (!TABS.includes(t)) t = 'reciteer';
    const body = document.body;
    if (!body || !body.dataset) return;
    const changed = body.dataset.tab !== t;
    if (t === 'instel' && changed) beforeGear = body.dataset.tab;
    $('#gearBtn').setAttribute('aria-pressed', String(t === 'instel'));
    body.dataset.tab = t;
    document.querySelectorAll('#tabbar button').forEach(b => b.setAttribute('aria-selected', String(b.dataset.tab === (t === 'reciteer' ? 'kies' : t))));
    if (t === 'dash' && changed) renderRecs();
    if (changed && window.scrollTo) window.scrollTo(0, 0);
    if (t === 'reciteer' && S.view === 'page') requestAnimationFrame(fitPage);
  }
  function toRecite() { if (stayOnTab) stayOnTab = false; else showTab('reciteer'); }

  function updateUnitUi() {
    const page = S.view === 'page';
    document.querySelectorAll('#unitSeg button').forEach(b => b.setAttribute('aria-checked', b.dataset.u === (page ? 'page' : 'ayah')));
    $('#ayahFields').hidden = page;
    $('#pageFields').hidden = !page;
    $('#pageNav').hidden = !page;
  }

  function wire() {
    $('#surahSel').addEventListener('change', async e => {
      const meta = S.list[e.target.value - 1];
      if (S.view === 'page') { // naar de pagina waar de surah begint
        try { const ayat = await loadSurahText(meta.n); stayOnTab = true; loadPages(ayat[0].pg, ayat[0].pg); } catch { /* foutmelding via loadPages */ }
      } else { stayOnTab = true; loadRange(meta.n, 1, Math.min(meta.count, 7)); }
    });
    $('#loadBtn').addEventListener('click', () => S.view === 'page'
      ? loadPages(+$('#fromPage').value, +$('#toPage').value)
      : loadRange(+$('#surahSel').value, +$('#fromAyah').value, +$('#toAyah').value));
    for (const id of ['#fromAyah', '#toAyah', '#fromPage', '#toPage']) $(id).addEventListener('keydown', e => { if (e.key === 'Enter') $('#loadBtn').click(); });
    document.querySelectorAll('#unitSeg button').forEach(b => b.addEventListener('click', async () => {
      stayOnTab = true;
      if (b.dataset.u === 'page' && S.view !== 'page') {
        // naar de pagina van de ayah waar je nu bent
        const a = S.items && (S.items[(S.words[S.p] || {}).ai] || S.items[0]);
        loadPages(a && a.pg ? a.pg : 1, a && a.pg ? a.pg : 1);
      } else if (b.dataset.u === 'ayah' && S.view === 'page') {
        const a = S.items[0];
        const last = S.items.filter(x => x.sn === a.sn).slice(-1)[0];
        loadRange(a.sn, a.num, last.num);
      } else stayOnTab = false;
    }));
    $('#prevPage').addEventListener('click', () => { if (S.pageFrom > 1) { const n = S.pageTo - S.pageFrom + 1; const f = Math.max(1, S.pageFrom - n); loadPages(f, f + n - 1); } });
    $('#nextPage').addEventListener('click', () => { if (S.pageTo < 604) { const n = S.pageTo - S.pageFrom + 1; loadPages(S.pageTo + 1, Math.min(604, S.pageTo + n)); } });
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
        if (k === 'engine' && isModel()) preloadModel();
        if ((k === 'lang' || k === 'engine') && wasListening) startListening();
      });
    }
    updateEngineUi();
    if (isModel()) preloadModel();
    $('#trSel').value = trOn() ? settings.tr : 'off';
    $('#trSel').addEventListener('change', e => setTranslation(e.target.value));
    $('#tjChk').checked = !!settings.tj;
    $('#tjChk').addEventListener('change', e => setTajweed(e.target.checked));
    $('#tjInfo').addEventListener('click', showTajweedLegend);
    setSize(settings.fs);
    $('#fsMin').addEventListener('click', () => setSize(settings.fs - 0.1));
    $('#fsPlus').addEventListener('click', () => setSize(settings.fs + 0.1));
    for (const id of ['#viewBtn', '#viewBtn2']) $(id).addEventListener('click', openView);
    $('#viewClose').addEventListener('click', () => $('#viewDlg').close());
    $('#viewDlg').addEventListener('click', e => { if (e.target === e.currentTarget) e.currentTarget.close(); });
    $('#learnShow').addEventListener('click', showLearned);
    $('#loop').checked = !!settings.loop;
    $('#loop').addEventListener('change', e => { settings.loop = e.target.checked; saveSettings(); });
    $('#goal').value = settings.goal;
    $('#goal').addEventListener('change', e => { settings.goal = clamp(+e.target.value || 10, 1, 1000); settings.goalAt = Date.now(); e.target.value = settings.goal; saveSettings(); renderStats(); });
    $('#maxRev').value = String(settings.maxRev);
    $('#maxRev').addEventListener('change', e => setMaxRev(e.target.value));
    $('#goalMode').value = settings.goalMode === 'vast' ? 'vast' : 'auto';
    $('#goalFld').hidden = settings.goalMode !== 'vast';
    $('#goalMode').addEventListener('change', e => { settings.goalMode = e.target.value === 'vast' ? 'vast' : 'auto'; settings.goalAt = Date.now(); $('#goalFld').hidden = settings.goalMode !== 'vast'; saveSettings(); renderStats(); });

    initRec();
    $('#micBtn').addEventListener('click', () => S.listening ? stopListening() : startListening());
    $('#playBtn').addEventListener('click', () => play.on ? stopAudio() : startAudio(S.finished ? 0 : currentAyah()));
    $('#hintBtn').addEventListener('click', hint);
    $('#resetBtn').addEventListener('click', () => { stopAudio(); if (T) { stopListening(); runQuizStep(); } else if (MD) { stopListening(); runMutStep(); } else reset(); });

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
        w.peek = true; w.peeked = true; S.ayahs[w.ai].peeks++;
        render();
        setTimeout(() => { w.peek = false; render(); }, 1500);
        return;
      }
      const wEl = e.target.closest('.w');
      if (wEl) {
        const i = +wEl.dataset.i, st = S.status[i];
        // Niet aan het reciteren: woordvenster (betekenis, wortel; daar ook goed/fout omzetten).
        if (!S.listening) { openWordInfo(i); return; }
        // Tijdens het reciteren: al beoordeeld woord omzetten (goed <-> fout)
        if (st === 'ok' || st === 'err') correctWord(i, st === 'err' ? 'ok' : 'err');
      }
    });

    // Leermodus en herhaalschema
    $('#learnBtn').addEventListener('click', () => {
      if (!S.surah) return;
      if (S.view === 'page' && new Set(S.items.map(a => a.sn)).size > 1) { toast('Stap voor stap leren werkt per surah. Kies een surah of schakel naar Ayat.', 'warn'); return; }
      startGuide(S.surah.n, S.from, S.to, false);
    });
    $('#knownBtn').addEventListener('click', () => {
      if (!S.surah) return;
      if (S.view === 'page') { // alle ayat op de pagina('s), per surah
        for (const sn of new Set(S.items.map(a => a.sn))) {
          const nums = S.items.filter(a => a.sn === sn).map(a => a.num);
          markKnown(sn, Math.min(...nums), Math.max(...nums));
        }
      } else markKnown(S.surah.n, S.from, S.to);
    });
    $('#gSkip').addEventListener('click', () => { if (D && D.cur && !G && !T) daySkip(); else if (T) quizStepFinished(true); else if (MD) mutStepFinished(true); else guideNext(); });
    $('#gStop').addEventListener('click', () => { stopListening(); stopAudio(); if (D) { stopDay(); return; } if (T || MD) stopDrills(); else endGuide(); });
    $('#quizBtn').addEventListener('click', () => startQuiz(0));
    $('#quizSurahBtn').addEventListener('click', () => { if (S.surah) startQuiz(S.surah.n); });
    $('#mutBtn').addEventListener('click', showMutList);
    $('#weakBtn').addEventListener('click', () => startWeakDrill());
    $('#gearBtn').addEventListener('click', () => showTab(document.body.dataset.tab === 'instel' ? beforeGear : 'instel'));
    $('#goOn').addEventListener('click', () => showTab('reciteer'));
    $('#kSearch').addEventListener('input', filterKoran);
    document.querySelectorAll('#kSeg button').forEach(b => b.addEventListener('click', () => showKoranPart(b.dataset.k)));
    showKoranPart('surah');
    $('#dayBtn').addEventListener('click', startDay);
    $('#dayPlanBtn').addEventListener('click', openPlanDialog);
    $('#planEdit').addEventListener('click', openPlanDialog);
    $('#overviewBtn').addEventListener('click', openOverview);
    $('#overviewBtn2').addEventListener('click', openOverview);
    document.querySelectorAll('#tabbar button').forEach(b => b.addEventListener('click', () => showTab(b.dataset.tab)));
    document.querySelectorAll('#ovTabs button').forEach(b => b.addEventListener('click', () => { ovTab = b.dataset.t; renderOverview(); }));
    $('#ovClose').addEventListener('click', () => $('#overview').close());
    $('#wordsPractice').addEventListener('click', practiceWords);
    $('#wordsListBtn').addEventListener('click', listWords);
    $('#planSave').addEventListener('click', savePlan);
    $('#planCancel').addEventListener('click', () => $('#planDlg').close());
    $('#planUnit').addEventListener('change', updatePlanDialog);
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
    $('#srNote').textContent = t && isAsr()
      ? 'Een Koran-spraakmodel (FastConformer) draait op je eigen apparaat; je stem verlaat je apparaat niet. Het schrijft uit wat je zegt, ook bij gewone stemmen, en vult geen woorden aan die je niet zei. De eerste keer wordt het eenmalig gedownload (ongeveer 100 MB, liefst via wifi); daarna werkt het ook zonder internet.'
      : t ? `Proef: het Koran-spraakmodel van Tarteel draait op je eigen apparaat; je stem verlaat je apparaat niet. Het model controleert per stukje (na een korte pauze) welke van de verwachte woorden je zei. De eerste keer wordt het eenmalig gedownload (ongeveer 65 MB, liefst via wifi).`
      : SR ? 'Je stem wordt via de spraakdienst van je browser (Google of Microsoft) omgezet naar tekst.'
        : 'Deze browser ondersteunt de spraakdienst van Google niet. Gebruik Chrome of Edge, of kies hierboven het Tarteel-model.';
    if (!t) modelStatus('');
    else if (M.state === 'ready' && M.model === curModel()) modelStatus(`${curLabel()} staat klaar op dit apparaat ✓`, 'ok');
    const banner = document.querySelector('.banner');
    if (banner) banner.hidden = t;
    renderLearn();
  }

  async function init() {
    updatePersonalThr();
    wire();
    if (movedToFc) toast('Herkenning staat nu op het FastConformer-model: dat herkent beter en springt niet vooruit. Het Tarteel-model kun je bij Instellingen nog kiezen.');
    if (!SR) {
      const b = document.createElement('div');
      b.className = 'banner';
      b.textContent = 'Deze browser kan de spraakdienst van Google niet gebruiken. Open de app in Chrome of Edge, of kies bij Instellingen een ander model.';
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
    if (!PAGE_STARTS || !JUZ_STARTS) loadPageStarts().then(renderStats).catch(() => { /* zonder juz-indeling */ });
    backupReminder();
    initSync();
    stayOnTab = true; // de app opent op Vandaag
    if (settings.view === 'page') loadPages(settings.page || 1, settings.pageTo || settings.page || 1);
    else loadRange(settings.surah, settings.from, settings.to);
  }

  // Voor testen in de console: hifz.say('بسم الله الرحمن الرحيم')
  window.hifz = { rec: REC, recList, recFile, startDay, dayState, dayInfo: () => D, reviewToday, setMaxRev, weakSpots, startWeakDrill, strength, say: t => commit(t), hear: t => preview(t), state: S, guide: () => G, startGuide, markKnown, dueRuns, audio, settings, importBackup, exportBackup, modelTestAudio, simulateLive, vadTest, loadPages, loadRange, portionKeys, startGuideKeys, correctWord, thr: () => VERIFY_THR, loadQuranIndex, loadMorph, morphOf, openWordInfo, toggleWord, practiceWords, gradeWord, listWords, renderWords, mergeProgress, wordKey, loadTranslation, setTranslation, showSimilarDialog, loadTajweed, parseTajweed, tjAssign, setTajweed, fillTajweed, showTajweedLegend, showLearned, mergeLearn, showTab, renderStats, startQuiz, quizState: () => T, mutState: () => MD, pickQuiz, mutPairs, lcsMask, showMutList, showMutPair, startMutDrill, dailyGoal, achStats, bestStreak, flushTime, time: TIME, mergeRemote, syncNow, sync: SB, deviceId, fcHear: t => { newUtt(); applyHeard({ utt: M.utt }, t); }, learnState: () => ({ alias: settings.fcAlias || [], strict: settings.fcStrict || [], heardAt: S.heardAt }), similarAyat, checkElsewhere, overviewData, forecast, openOverview, model: M, setThr: t => { VERIFY_THR = t; } };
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
