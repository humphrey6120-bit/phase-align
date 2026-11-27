// Phase Align: pantalla. Lee el audio grabado de cada pista (luna.gui.serveMediaFile), lo compara con la
// pista de referencia en el mismo tramo de la línea de tiempo (logic.js) y, en los modos Gradual y
// Automático y tras confirmar, corrige el retardo (latency_offset, ms) y la polaridad (input_trim_invert_*).
// Nunca toca faders ni ganancias. El análisis es sobre audio grabado: LUNA no pasa el audio en directo.

const $ = (id) => document.getElementById(id);
const L = AddOnLogic;
const ID = 'com.juanbru.phasealign';
const t = (k, p) => I18N.t(k, p);
const store = {
  get(k, d) { try { return localStorage.getItem(`${ID}.${k}`) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(`${ID}.${k}`, String(v)); } catch {} },
};
const fmt = (x, d = 2) => {
  if (!Number.isFinite(x)) return '–';
  try { return new Intl.NumberFormat(I18N.lang, { minimumFractionDigits: d, maximumFractionDigits: d }).format(x); } catch { return x.toFixed(d); }
};
const signed = (x, d = 2) => (Number.isFinite(x) ? `${x > 0 ? '+' : x < 0 ? '−' : ''}${fmt(Math.abs(x), d)}` : '–');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- Estado ----------
let luna, session;
let entries = [];          // { id, track, name, offCtl, invCtls, offMs, invert, selected, result, corrNow, releases }
let refId = null;
let focusId = null;
let analysis = null;       // { sr, n, margin, T0, refSlice, refId }
let busy = false;
const undoStack = [];      // [[{ id, offMs, invert }]]
let statusFn = () => t('msgConnecting');
let mode = store.get('mode', 'warn');
let presetId = store.get('preset', 'kit');
let rangeMs = Number(store.get('range', 10));
let windowS = Number(store.get('window', 10));
let tolerance = Number(store.get('tol', 30));
let speedMs = Number(store.get('speed', 120));

const setStatus = (fn) => { statusFn = fn; $('status').textContent = fn(); };
const byId = (id) => entries.find((e) => e.id === id);
const refEntry = () => byId(refId);

// ---------- Pistas ----------
const ctl = (tk, type) => tk.controls.items.find((c) => c.controlType?.value === type);

function readTrackState(e) {
  e.offMs = Number(e.offCtl?.real.value ?? 0) || 0;
  e.invert = e.invCtls.length ? e.invCtls[0].real.value === true : false;
}

function releaseEntries() {
  for (const e of entries) for (const u of e.releases.splice(0)) { try { u(); } catch {} }
  entries = [];
}

async function loadTracks() {
  await session.tracks.load();
  const list = session.visibleTracks.filter((tk) => (tk.trackType.value ?? 'audio') === 'audio');
  await Promise.all(list.map((tk) => Promise.all([tk.loadStrip(), tk.controls.load()])));
  const prev = new Map(entries.map((e) => [e.id, e]));
  releaseEntries();
  entries = list.map((tk) => {
    const old = prev.get(tk.id);
    const invCtls = [ctl(tk, 'input_trim_invert_mono')].filter(Boolean);
    if (!invCtls.length) invCtls.push(...['input_trim_invert_left', 'input_trim_invert_right'].map((n) => ctl(tk, n)).filter(Boolean));
    const e = { id: tk.id, track: tk, name: tk.name.value ?? tk.id, offCtl: ctl(tk, 'latency_offset'), invCtls, selected: old?.selected, result: old?.result, releases: [] };
    readTrackState(e);
    const onCtl = () => { readTrackState(e); updateNow(e); paintRow(e); paintGlobal(); if (focusId === e.id || refId === e.id) paintFocus(); };
    if (e.offCtl) e.releases.push(e.offCtl.real.onChange(onCtl));
    for (const c of invCtls) e.releases.push(c.real.onChange(onCtl));
    e.releases.push(tk.name.onChange(() => { e.name = tk.name.value ?? e.id; fillRef(); paintRow(e); }));
    return e;
  });
  const saved = store.get(`ref.${session.uid}`, '');
  if (!byId(refId)) refId = byId(saved) ? saved : null;
  fillRef();
  buildRows();
}

function fillRef() {
  const sel = $('ref');
  sel.innerHTML = '';
  const none = document.createElement('option');
  none.value = '';
  none.textContent = '—';
  sel.appendChild(none);
  for (const e of entries) {
    const o = document.createElement('option');
    o.value = e.id;
    o.textContent = e.name;
    sel.appendChild(o);
  }
  sel.value = refId ?? '';
}

// ---------- Lectura de audio ----------
function readBytes(url) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('GET', url);
    xhr.responseType = 'arraybuffer';
    xhr.onload = () => (xhr.response && xhr.status < 400 ? resolve(xhr.response) : reject(new Error(`HTTP ${xhr.status}`)));
    xhr.onerror = () => reject(new Error('read failed'));
    xhr.send();
  });
}

async function readSource(src) {
  const url = await luna.gui.serveMediaFile(ID, session.sourcePath(src));
  const bytes = await readBytes(url);
  return new OfflineAudioContext(1, 1, src.sampleRate.value || 48000).decodeAudioData(bytes);
}

const channelsOf = (buf) => Array.from({ length: buf.numberOfChannels }, (_, i) => buf.getChannelData(i));

/**
 * Clips de audio de la pista con el audio que LUNA REPRODUCE: el archivo original o, si LUNA lo ha
 * convertido (otra frecuencia de muestreo) o estirado, su render (Luna.clipAudio). `ratio` = segundos de
 * archivo por segundo de línea de tiempo: 1 salvo time-stretch de verdad.
 */
async function audioClips(track, sources, tl) {
  const lane = session.playlistFor(track);
  if (!lane) return [];
  await lane.clips.load();
  const out = [];
  for (const c of lane.clips.items) {
    if (c.muted?.value === true || !c.sourceUid?.value) continue;
    const au = Luna.clipAudio(c, sources);
    if (!au?.source) continue;
    const startSec = tl.seconds(c.start.value);
    const endSec = tl.seconds(c.stop.value);
    const ratio = endSec > startSec ? (au.stopNs - au.startNs) / 1e9 / (endSec - startSec) : 1;
    out.push({ clip: c, au, src: au.source, startSec, endSec, ratio, stretched: Math.abs(ratio - 1) > 0.001 });
  }
  return out;
}

// ---------- Análisis ----------
async function analyze() {
  if (busy || !session) return;
  const ref = refEntry();
  if (!ref) { setStatus(() => t('msgPickRef')); return; }
  busy = true;
  paintButtons();
  const t0 = performance.now();
  try {
    if (!(await luna.gui.available().catch(() => false))) throw Object.assign(new Error(t('msgOldLuna')), { quiet: true });
    await session.playlists.load();
    const sources = await session.loadSources();
    await session.musical.ready();
    const tl = session.musical.timeline;
    await loadTracks();
    for (const e of entries) { e.result = undefined; e.corrNow = NaN; }
    analysis = null;
    const withAudio = [];
    for (const e of entries) {
      const clips = await audioClips(e.track, sources, tl);
      e.clips = clips;
      if (clips.length) withAudio.push(e);
    }
    const refClips = (refEntry().clips ?? []).filter((c) => !c.stretched);
    if (!refClips.length) { setStatus(() => t('msgRefNoAudio')); return; }
    if (withAudio.length < 2) { setStatus(() => t('msgNeedTwo')); return; }
    // Tramo: la parte con más energía del clip más largo de la referencia.
    const rc = refClips.reduce((a, b) => (b.endSec - b.startSec > a.endSec - a.startSec ? b : a));
    $('analyze').textContent = t('analyzing', { i: 1, n: entries.length });
    setStatus(() => t('msgReading', { track: ref.name, i: 1, n: entries.length }));
    const refBuf = await readSource(rc.src);
    const sr = refBuf.sampleRate;
    const cs = Math.max(0, Math.round((rc.au.startNs / 1e9) * sr));
    const ce = Math.min(refBuf.length, Math.round((rc.au.stopNs / 1e9) * sr));
    const win = L.loudestWindow(refBuf.getChannelData(0).subarray(cs, ce), sr, windowS);
    const T0 = rc.startSec + win.start / sr / rc.ratio;
    const n = win.length;
    const margin = Math.round((rangeMs / 1000) * sr);
    const refSlice = L.monoSlice(channelsOf(refBuf), cs + win.start, n);
    analysis = { sr, n, margin, T0, refSlice, refId: ref.id };
    ref.result = { kind: 'ok', isRef: true, lag: 0, lagFrac: 0, corr: 1 };
    let i = 1;
    for (const e of entries) {
      if (e === ref) continue;
      i++;
      $('analyze').textContent = t('analyzing', { i, n: entries.length });
      setStatus(() => t('msgReading', { track: e.name, i, n: entries.length }));
      // El clip de esta pista que más cubre el tramo.
      const T1 = T0 + n / sr;
      let best = null, bestOv = 0;
      for (const c of e.clips ?? []) {
        const ov = Math.min(c.endSec, T1) - Math.max(c.startSec, T0);
        if (ov > bestOv) { bestOv = ov; best = c; }
      }
      if (!best || bestOv < (n / sr) * 0.5) { e.result = { kind: 'noAudio' }; paintRow(e); continue; }
      if (best.stretched) { e.result = { kind: 'stretched' }; paintRow(e); continue; }
      try {
        const buf = await readSource(best.src);
        if (buf.sampleRate !== sr) { e.result = { kind: 'noAudio' }; paintRow(e); continue; }
        const fileStart = Math.round((best.au.startNs / 1e9 + (T0 - best.startSec) * best.ratio) * sr);
        const x = L.monoSlice(channelsOf(buf), fileStart - margin, n + 2 * margin);
        const r = L.bestAlignment(refSlice, x, margin, sr);
        e.result = Number.isFinite(r.corr) ? { kind: 'ok', ...r, x } : { kind: 'noSignal' };
      } catch (err) {
        e.result = { kind: 'error', msg: err.code ?? err.message };
      }
      if (e.selected === undefined && e.result.kind === 'ok') e.selected = ['partial', 'outOfPhase', 'inverted'].includes(L.status(effBest(e)));
      updateNow(e);
      paintRow(e);
      paintGlobal();
      await sleep(0); // deja respirar a la pantalla entre pistas
    }
    for (const e of entries) updateNow(e);
    if (!byId(focusId) || focusId === ref.id) focusId = entries.find((e) => e !== ref && e.result?.kind === 'ok')?.id ?? null;
    const done = entries.filter((e) => e.result?.kind === 'ok').length;
    const secs = ((performance.now() - t0) / 1000).toFixed(1);
    setStatus(() => t('msgDone', { n: done, s: secs, from: fmt(T0, 1), to: fmt(T0 + n / sr, 1) }));
  } catch (err) {
    setStatus(() => (err.quiet ? err.message : t('msgError', { msg: err.code ?? err.message })));
  } finally {
    busy = false;
    $('analyze').textContent = t('analyze');
    buildRows();
    paintAll();
  }
}

/** Correlación óptima tal como sonaría (con las polaridades actuales). */
function effBest(e) {
  const ref = refEntry();
  if (!e.result || e.result.kind !== 'ok') return NaN;
  if (e === ref) return 1;
  return e.result.corr * (e.invert !== (ref?.invert ?? false) ? -1 : 1);
}

/** Correlación de lo que suena ahora (con los offsets y polaridades actuales). */
function updateNow(e) {
  const ref = refEntry();
  if (!analysis || !ref || !e.result || e.result.kind !== 'ok') { e.corrNow = NaN; return; }
  if (e === ref) { e.corrNow = 1; return; }
  e.corrNow = L.currentCorrelation((lag) => L.pearsonAt(analysis.refSlice, e.result.x, analysis.margin, lag, analysis.n), {
    offMs: e.offMs, refOffMs: ref.offMs, invert: e.invert, refInvert: ref.invert, sampleRate: analysis.sr,
  });
}

/** Retardo que queda ahora (ms): positivo si la pista suena tarde respecto a la referencia. */
function residualMs(e) {
  const ref = refEntry();
  if (!analysis || !ref || e.result?.kind !== 'ok') return NaN;
  return L.samplesToMs(e.result.lagFrac, analysis.sr) + e.offMs - ref.offMs;
}

// ---------- Pintar: tabla ----------
function statusOf(e) {
  if (e.id === refId) return { cls: 'c-ref', key: 'stRef' };
  const r = e.result;
  if (!r) return { cls: 'c-none', key: 'stNotAnalysed' };
  if (r.kind === 'noAudio' || r.kind === 'error') return { cls: 'c-none', key: 'stNoAudio' };
  if (r.kind === 'stretched') return { cls: 'c-none', key: 'stStretched' };
  if (r.kind === 'noSignal') return { cls: 'c-none', key: 'stNoSignal' };
  const s = L.status(effBest(e));
  if (s === 'unrelated') return { cls: 'c-none', key: 'stUnrelated' };
  return { cls: `c-${s}`, key: { inPhase: 'stInPhase', partial: 'stPartial', outOfPhase: 'stOut', inverted: 'stInverted', noSignal: 'stNoSignal' }[s] };
}

function buildRows() {
  const box = $('rows');
  box.innerHTML = '';
  $('empty').hidden = entries.length > 0;
  $('empty').textContent = session ? t('msgNeedTwo') : t('msgNoSession');
  for (const e of entries) {
    const row = document.createElement('div');
    row.className = 'row';
    row.innerHTML = `<input type="checkbox"><div class="name"><b></b><span></span></div><div class="cbar"><i></i></div><div class="num"></div><button class="pol"></button><div class="st"></div>`;
    row.onclick = () => { if (e.result?.kind === 'ok' && e.id !== refId) { focusId = e.id; paintAll(); } };
    const chk = row.querySelector('input');
    chk.onclick = (ev) => { ev.stopPropagation(); e.selected = chk.checked; paintButtons(); };
    row.querySelector('.pol').onclick = (ev) => { ev.stopPropagation(); togglePolarity(e); };
    e.el = row;
    box.appendChild(row);
    paintRow(e);
  }
}

function paintRow(e) {
  const row = e.el;
  if (!row) return;
  const isRef = e.id === refId;
  const ok = e.result?.kind === 'ok';
  row.classList.toggle('focus', e.id === focusId);
  const chk = row.querySelector('input');
  chk.checked = !isRef && ok && e.selected === true;
  chk.disabled = isRef || !ok;
  chk.style.visibility = isRef ? 'hidden' : 'visible';
  chk.title = t('selTip');
  row.querySelector('.name b').textContent = e.name;
  row.querySelector('.name span').textContent = isRef ? t('roleRef') : t(L.role(e.name));
  const c = isRef ? 1 : e.corrNow;
  const bar = row.querySelector('.cbar i');
  const v = Number.isFinite(c) ? Math.max(-1, Math.min(1, c)) : 0;
  const s = isRef ? 'ref' : Math.abs(effBest(e)) < L.UNRELATED ? 'unrelated' : L.status(c);
  bar.style.left = v >= 0 ? '50%' : `${50 + 50 * v}%`;
  bar.style.width = `${50 * Math.abs(v)}%`;
  bar.style.transform = 'none';
  bar.style.background = { ref: 'linear-gradient(90deg,#e0a040,#c98a2e)', inPhase: 'linear-gradient(90deg,#5fbf8a,#4aa173)', partial: 'linear-gradient(90deg,#d8a24a,#b7862f)', outOfPhase: 'linear-gradient(90deg,#d9645a,#b54b42)', inverted: 'linear-gradient(90deg,#b54b42,#d9645a)', noSignal: 'transparent', unrelated: '#4a4a50' }[s];
  const num = row.querySelector('.num');
  if (isRef) num.innerHTML = `${signed(1)} <em>· ${fmt(0)} ms</em>`;
  else if (ok) {
    const res = residualMs(e);
    num.innerHTML = `${signed(c)} <em>· ${fmt(Math.abs(res))} ms</em>`;
    const smp = Math.round(L.msToSamples(Math.abs(res), analysis.sr));
    num.title = `${t('delayTip', { ms: fmt(Math.abs(res)), smp, sr: analysis.sr })}\n${t('corrTip', { now: signed(c), best: signed(effBest(e)) })}`;
  } else { num.innerHTML = '<em>–</em>'; num.title = ''; }
  const pol = row.querySelector('.pol');
  pol.textContent = e.invert ? 'Ø' : '+';
  pol.classList.toggle('inv', e.invert);
  pol.disabled = mode === 'warn' || busy || !e.invCtls.length;
  pol.title = mode === 'warn' ? t('polTipWarn') : t('polTip');
  const st = statusOf(e);
  const stEl = row.querySelector('.st');
  stEl.className = `st ${st.cls}`;
  stEl.textContent = t(st.key);
  stEl.title = st.key === 'stUnrelated' ? t('unrelatedTip') : '';
}

// ---------- Pintar: panel derecho ----------
function paintGlobal() {
  const rows = entries.map((e) => ({ isRef: e.id === refId, corrNow: e.corrNow, corrBest: effBest(e) }));
  const g = L.globalCorrelation(rows);
  const el = $('gval');
  if (!Number.isFinite(g)) { el.textContent = '–'; el.className = 'c-none'; $('gsum').textContent = analysis ? '' : t('gNone'); return; }
  const s = L.status(g);
  el.textContent = fmt(g);
  el.className = `c-${s}`;
  const out = entries.filter((e) => e.id !== refId && e.result?.kind === 'ok' && Math.abs(effBest(e)) >= L.UNRELATED && ['outOfPhase', 'inverted'].includes(L.status(e.corrNow))).length;
  $('gsum').textContent = t('gSummary', { state: t({ inPhase: 'gInPhase', partial: 'gPartial' }[s] ?? 'gOut'), n: out });
}

let csCache = { key: '', cs: null };
function focusSpectrum(e) {
  const ref = refEntry();
  const lag = Math.round(L.msToSamples(ref.offMs - e.offMs, analysis.sr));
  const flip = e.invert !== ref.invert;
  const key = `${e.id}|${lag}|${analysis.T0}|${analysis.refId}`;
  if (csCache.key !== key) csCache = { key, cs: L.crossSpectrum(analysis.refSlice, e.result.x, analysis.margin, Math.max(-analysis.margin, Math.min(analysis.margin, lag)), analysis.sr) };
  return { cs: csCache.cs, flip };
}
/** "40–150 Hz", "500 Hz–2 kHz", "2–8 kHz". */
function bandLabel(lo, hi) {
  const k = (hz) => (hz >= 1000 ? hz / 1000 : hz);
  const unit = (hz) => (hz >= 1000 ? 'kHz' : 'Hz');
  return unit(lo) === unit(hi) ? `${k(lo)}–${k(hi)} ${unit(hi)}` : `${k(lo)} ${unit(lo)}–${k(hi)} ${unit(hi)}`;
}
const wrap = (deg) => (deg == null ? null : ((((deg + 180) % 360) + 360) % 360) - 180);

function paintFocus() {
  const svg = $('curve');
  const e = byId(focusId);
  const ok = analysis && e && e.result?.kind === 'ok' && refEntry();
  $('curveTitle').textContent = ok ? t('curveTitle', { track: e.name }) : t('curveNone');
  const W = 280, H = 118;
  const xOf = (hz) => (Math.log10(hz / 20) / 3) * W;
  const yOf = (deg) => H / 2 - (deg / 180) * (H / 2 - 4);
  const tolY = Math.abs(yOf(tolerance) - yOf(0));
  let html = `<rect x="0" y="${(H / 2 - tolY).toFixed(1)}" width="${W}" height="${(2 * tolY).toFixed(1)}" fill="rgba(95,191,138,.13)"/>`
    + `<line x1="0" y1="${H / 2}" x2="${W}" y2="${H / 2}" stroke="#3a3a40" stroke-width="1"/>`
    + ['20 Hz', '1 kHz', '20 kHz'].map((lab, i) => `<text x="${[2, xOf(1000), W - 2][i]}" y="${H - 3}" fill="#8a8a8e" font-size="9" text-anchor="${['start', 'middle', 'end'][i]}">${lab}</text>`).join('');
  const bands = $('bands');
  bands.innerHTML = '';
  if (ok) {
    const { cs, flip } = focusSpectrum(e);
    const pts = L.phaseCurve(cs, analysis.sr).map((p) => ({ x: xOf(p.hz), deg: wrap(p.deg == null ? null : p.deg + (flip ? 180 : 0)) }));
    let d = '';
    let pen = false;
    for (const p of pts) {
      if (p.deg == null) { pen = false; continue; }
      d += `${pen ? 'L' : 'M'}${p.x.toFixed(1)} ${yOf(p.deg).toFixed(1)} `;
      pen = true;
    }
    html += `<path d="${d}" fill="none" stroke="#e0a040" stroke-width="1.8" stroke-linejoin="round"/>`;
    for (const b of L.bandPhases(cs, analysis.sr)) {
      const deg = wrap(b.deg == null ? null : b.deg + (flip ? 180 : 0));
      const a = document.createElement('span');
      a.textContent = bandLabel(b.lo, b.hi);
      const v = document.createElement('span');
      v.textContent = deg == null ? '–' : `${deg > 0 ? '+' : deg < 0 ? '−' : ''}${Math.round(Math.abs(deg))}°`;
      v.style.color = deg == null ? '#5a5a60' : Math.abs(deg) <= tolerance ? '#5fbf8a' : Math.abs(deg) <= 2 * tolerance ? '#d8a24a' : '#d9645a';
      bands.append(a, v);
    }
  }
  svg.innerHTML = html;
}

// ---------- Mandos ----------
function knob(el, { get, set, min, max, def, label, value }) {
  const svg = el.querySelector('svg');
  const paint = () => {
    const v = get();
    const a = -135 + ((v - min) / (max - min)) * 270;
    const r = (deg, rad) => { const q = ((deg - 90) * Math.PI) / 180; return [26 + rad * Math.cos(q), 26 + rad * Math.sin(q)]; };
    const [x1, y1] = r(-135, 21), [x2, y2] = r(a, 21);
    svg.innerHTML = `<circle cx="26" cy="26" r="21" fill="none" stroke="#2a2a2e" stroke-width="3"/>`
      + `<path d="M${x1.toFixed(1)} ${y1.toFixed(1)} A21 21 0 ${a + 135 > 180 ? 1 : 0} 1 ${x2.toFixed(1)} ${y2.toFixed(1)}" fill="none" stroke="#e0a040" stroke-width="3" stroke-linecap="round"/>`
      + `<circle cx="26" cy="26" r="16" fill="url(#none)" style="fill:#1a1a1c;stroke:#000;stroke-width:1"/>`
      + `<line x1="26" y1="26" x2="${r(a, 13)[0].toFixed(1)}" y2="${r(a, 13)[1].toFixed(1)}" stroke="#e0a040" stroke-width="2.4" stroke-linecap="round"/>`;
    el.querySelector('.lbl').textContent = label();
    el.querySelector('.v').textContent = value();
  };
  let drag = null;
  el.title = t('knobTip');
  el.onpointerdown = (ev) => { drag = { y: ev.clientY, v: get() }; el.setPointerCapture(ev.pointerId); };
  el.onpointermove = (ev) => { if (!drag) return; const v = Math.round(Math.max(min, Math.min(max, drag.v + ((drag.y - ev.clientY) / 150) * (max - min)))); if (v !== get()) { set(v); paint(); } };
  el.onpointerup = () => { drag = null; };
  el.ondblclick = () => { set(def); paint(); };
  paint();
  return paint;
}
let paintTol = () => {};
let paintSpeed = () => {};

// ---------- Botones, modos y ajustes ----------
function planRows() {
  return entries.map((e) => ({
    id: e.id, isRef: e.id === refId, selected: e.selected === true, analysed: e.result?.kind === 'ok',
    lagMs: e.result?.kind === 'ok' ? L.samplesToMs(e.result.lag, analysis.sr) : 0, corr: e.result?.corr, offMs: e.offMs, invert: e.invert,
  }));
}

function paintButtons() {
  const sel = entries.filter((e) => e.id !== refId && e.selected === true && e.result?.kind === 'ok').length;
  $('apply').textContent = t('apply', { n: sel });
  $('apply').disabled = busy || mode === 'warn' || !analysis || !sel;
  $('undo').disabled = busy || !undoStack.length;
  $('analyze').disabled = busy || !session || !refEntry();
  for (const b of $('modes').querySelectorAll('button')) b.classList.toggle('on', b.dataset.mode === mode);
  $('foot').textContent = t({ warn: 'footWarn', gradual: 'footGradual', auto: 'footAuto' }[mode]);
  for (const e of entries) if (e.el) { const p = e.el.querySelector('.pol'); p.disabled = mode === 'warn' || busy || !e.invCtls.length; p.title = mode === 'warn' ? t('polTipWarn') : t('polTip'); }
}

function paintHeader() {
  const ref = refEntry();
  const n = entries.filter((e) => e.result?.kind === 'ok').length;
  $('sub').innerHTML = '';
  if (!ref) { $('sub').textContent = t('subPick'); return; }
  const parts = t('sub', { ref: '\u0000', n }).split('\u0000');
  const b = document.createElement('b');
  b.textContent = ref.name;
  $('sub').append(parts[0], b, parts[1] ?? '');
}

function fillSettings() {
  const fill = (sel, items, val) => {
    sel.innerHTML = '';
    for (const [v, text] of items) { const o = document.createElement('option'); o.value = v; o.textContent = text; sel.appendChild(o); }
    sel.value = String(val);
  };
  fill($('preset'), [...L.PRESETS.map((p) => [p.id, t(p.key)]), ['custom', t('presetCustom')]], presetId);
  fill($('range'), L.RANGES_MS.map((ms) => [ms, t('rangeOpt', { ms })]), rangeMs);
  fill($('window'), L.WINDOWS_S.map((s) => [s, t('windowOpt', { s })]), windowS);
}

function paintAll() {
  paintHeader();
  for (const e of entries) paintRow(e);
  paintGlobal();
  paintFocus();
  paintButtons();
  setStatus(statusFn);
}

async function setTrack(e, offMs, invert) {
  if (e.offCtl && Math.abs((e.offCtl.real.value ?? 0) - offMs) > 1e-4) await e.offCtl.real.set(offMs);
  for (const c of e.invCtls) if ((c.real.value === true) !== invert) await c.real.set(invert);
}

/** Confirma con la lista de cambios. Resuelve true si el usuario acepta. */
function confirmPlan(plan) {
  const ref = refEntry();
  const refCh = plan.find((p) => p.id === refId);
  const shift = refCh ? refCh.offMs - ref.offMs : 0;
  $('confShift').textContent = shift > 0 ? t('confShift', { ms: fmt(shift) }) : '';
  const ul = $('confList');
  ul.innerHTML = '';
  for (const p of plan) {
    const e = byId(p.id);
    const li = document.createElement('li');
    li.textContent = t('confRow', { track: e.name, from: fmt(e.offMs), to: fmt(p.offMs), pol: t(p.invert ? 'polInverted' : 'polNormal') });
    ul.appendChild(li);
  }
  const dlg = $('confirm');
  return new Promise((resolve) => {
    $('confOk').onclick = () => { dlg.close(); resolve(true); };
    $('confCancel').onclick = () => { dlg.close(); resolve(false); };
    dlg.oncancel = () => resolve(false);
    dlg.showModal();
  });
}

const snapshot = (ids) => ids.map((id) => { const e = byId(id); return { id, offMs: e.offMs, invert: e.invert }; });

async function apply() {
  if (busy || !analysis) return;
  if (mode === 'warn') { setStatus(() => t('msgWarnMode')); return; }
  const plan = L.alignmentPlan(planRows());
  if (!plan.length) { setStatus(() => t('msgNothing')); return; }
  if (!(await confirmPlan(plan))) return;
  busy = true;
  paintButtons();
  undoStack.push(snapshot(plan.map((p) => p.id)));
  try {
    if (mode === 'auto') {
      await session.transaction(t('undoName'), async () => { for (const p of plan) await setTrack(byId(p.id), p.offMs, p.invert); });
      setStatus(() => t('msgApplied', { n: plan.length }));
    } else {
      await gradual(plan);
    }
  } catch (err) {
    setStatus(() => t('msgError', { msg: err.code ?? err.message }));
  } finally {
    busy = false;
    paintAll();
  }
}

/**
 * Modo Gradual: primero la referencia y las pistas que solo se desplazan (y las polaridades), de una vez;
 * después cada pista elegida avanza de 0,1 ms en 0,1 ms hacia su objetivo mientras la correlación mejore.
 */
async function gradual(plan) {
  const ref = refEntry();
  const selectedIds = new Set(entries.filter((e) => e.id !== refId && e.selected === true && e.result?.kind === 'ok').map((e) => e.id));
  const first = plan.filter((p) => !selectedIds.has(p.id));
  const targets = plan.filter((p) => selectedIds.has(p.id));
  await session.transaction(t('undoName'), async () => {
    for (const p of first) await setTrack(byId(p.id), p.offMs, p.invert);
    for (const p of targets) { const e = byId(p.id); if (e.invert !== p.invert) await setTrack(e, e.offMs, p.invert); }
  });
  await sleep(150);
  const refOff = ref.offMs, refInv = ref.invert;
  const paths = targets.map((p) => {
    const e = byId(p.id);
    const at = (offMs) => L.currentCorrelation((lag) => L.pearsonAt(analysis.refSlice, e.result.x, analysis.margin, lag, analysis.n), { offMs, refOffMs: refOff, invert: p.invert, refInvert: refInv, sampleRate: analysis.sr });
    return { e, steps: L.gradualSteps(e.offMs, p.offMs, at) };
  });
  const total = Math.max(0, ...paths.map((p) => p.steps.length));
  for (let i = 0; i < total; i++) {
    setStatus(() => t('msgGradualStep', { i: i + 1, n: total }));
    await session.transaction(t('undoName'), async () => {
      for (const p of paths) if (i < p.steps.length) await setTrack(p.e, p.steps[i], p.e.invert);
    });
    await sleep(speedMs);
  }
  setStatus(() => t('msgGradualDone', { n: paths.filter((p) => p.steps.length).length || targets.length }));
}

async function undo() {
  if (busy || !undoStack.length) return;
  const snap = undoStack.pop();
  busy = true;
  paintButtons();
  try {
    await session.transaction(t('undoName'), async () => { for (const s of snap) { const e = byId(s.id); if (e) await setTrack(e, s.offMs, s.invert); } });
    setStatus(() => t('msgUndone'));
  } catch (err) {
    setStatus(() => t('msgError', { msg: err.code ?? err.message }));
  } finally {
    busy = false;
    paintAll();
  }
}

async function togglePolarity(e) {
  if (busy || mode === 'warn' || !e.invCtls.length) return;
  undoStack.push(snapshot([e.id]));
  try {
    await session.transaction(t('undoName'), () => setTrack(e, e.offMs, !e.invert));
    setStatus(() => t('msgPolarity', { track: e.name, pol: t(!e.invert ? 'polNormal' : 'polInverted') }));
  } catch (err) {
    setStatus(() => t('msgError', { msg: err.code ?? err.message }));
  }
  paintButtons();
}

// ---------- Sesión ----------
async function bindSession() {
  releaseEntries();
  analysis = null;
  undoStack.length = 0;
  focusId = null;
  session = luna.sessions.current();
  if (!session) { refId = null; setStatus(() => t('msgNoSession')); buildRows(); paintAll(); return; }
  await session.ready();
  await loadTracks();
  setStatus(() => (refEntry() ? '' : t('msgPickRef')));
  paintAll();
}

async function connect() {
  I18N.init(ID);
  I18N.apply();
  I18N.select($('lang'));
  fillSettings();
  paintTol = knob($('kTol'), { get: () => tolerance, set: (v) => { tolerance = v; store.set('tol', v); presetId = 'custom'; store.set('preset', 'custom'); $('preset').value = 'custom'; paintFocus(); }, min: 10, max: 90, def: 30, label: () => t('knobTol', { deg: tolerance }), value: () => '' });
  paintSpeed = knob($('kSpeed'), { get: () => speedMs, set: (v) => { speedMs = v; store.set('speed', v); }, min: 40, max: 400, def: 120, label: () => t('knobSpeed'), value: () => t('speedVal', { ms: speedMs }) });
  I18N.onChange(() => { fillSettings(); fillRef(); paintTol(); paintSpeed(); $('analyze').textContent = busy ? $('analyze').textContent : t('analyze'); paintAll(); });

  $('analyze').onclick = analyze;
  $('apply').onclick = apply;
  $('undo').onclick = undo;
  for (const b of $('modes').querySelectorAll('button')) b.onclick = () => { mode = b.dataset.mode; store.set('mode', mode); paintAll(); };
  $('ref').onchange = () => {
    refId = $('ref').value || null;
    if (session) store.set(`ref.${session.uid}`, refId ?? '');
    analysis = null;
    for (const e of entries) { e.result = undefined; e.corrNow = NaN; }
    if (focusId === refId) focusId = null;
    setStatus(() => (refId ? '' : t('msgPickRef')));
    paintAll();
  };
  $('preset').onchange = () => {
    presetId = $('preset').value;
    store.set('preset', presetId);
    const p = L.PRESETS.find((x) => x.id === presetId);
    if (p) { rangeMs = p.rangeMs; tolerance = p.tolerance; store.set('range', rangeMs); store.set('tol', tolerance); $('range').value = String(rangeMs); paintTol(); paintFocus(); }
  };
  $('range').onchange = () => { rangeMs = Number($('range').value); store.set('range', rangeMs); presetId = 'custom'; store.set('preset', 'custom'); $('preset').value = 'custom'; };
  $('window').onchange = () => { windowS = Number($('window').value); store.set('window', windowS); };

  paintAll();
  for (;;) {
    try { luna = await Luna.connect(); break; } catch (e) { setStatus(() => (e instanceof Luna.NotRunning ? t('msgWaiting') : e.message)); await sleep(1500); }
  }
  Luna.bindShortcuts(luna);
  await luna.sessions.ready();
  luna.sessions.focused.onChange(bindSession);
  luna.status.onChange(() => { if (luna.status.value === 'disconnected') setStatus(() => t('msgWaiting')); });
  await bindSession();
}

connect();
