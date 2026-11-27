// Phase Align: pantalla. Agrupa las pistas por el bus al que van, elige sola la referencia de cada grupo
// (el micro más cercano a la fuente) y analiza todos los grupos de una vez sobre el audio grabado que LUNA
// reproduce (luna.gui.serveMediaFile + Luna.clipAudio). En los modos Gradual y Automático, tras confirmar,
// corrige el retardo (latency_offset, ms) y la polaridad (input_trim_invert_*). Nunca toca faders ni
// ganancias. LUNA no pasa el audio en directo a los add-ons, así que no hay análisis en tiempo real.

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
let entries = [];          // { id, track, name, group, offCtl, invCtls, offMs, invert, selected, result, corrNow, releases, clips, el }
const groups = new Map();  // key -> { key, name, refId, userRef, analysis: { sr, n, margin, T0, refSlice, refId } | null, el }
let focusId = null;
let busy = false;
const undoStack = [];      // [[{ id, offMs, invert }]]
let statusFn = () => t('msgConnecting');
let mode = store.get('mode', 'warn');
let rangeMs = Number(store.get('range', 0)); // 0 = automático (±30 ms)
let view = store.get('view', 'all');           // 'all': todas las pistas en una lista · 'bus': agrupadas por bus
let windowS = Number(store.get('window', 10));
let tolerance = [15, 20, 30, 45, 60].reduce((a, b) => (Math.abs(b - Number(store.get('tol', 30))) < Math.abs(a - Number(store.get('tol', 30))) ? b : a));
let speedMs = Number(store.get('speed', 120));

const setStatus = (fn) => { statusFn = fn; $('status').textContent = fn(); };
const byId = (id) => entries.find((e) => e.id === id);
const groupOf = (e) => groups.get(e?.group);
const refOf = (e) => byId(groupOf(e)?.refId);
const anOf = (e) => groupOf(e)?.analysis ?? null;
const isRef = (e) => groupOf(e)?.refId === e.id;
const effRange = () => rangeMs || L.AUTO_RANGE_MS;

// ---------- Pistas y grupos ----------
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
  await session.buses?.load?.();
  const list = session.visibleTracks.filter((tk) => (tk.trackType.value ?? 'audio') === 'audio');
  await Promise.all(list.map((tk) => Promise.all([tk.loadStrip(), tk.controls.load()])));
  let tree = null;
  try { tree = Luna.folderTree(session); } catch {}
  const prev = new Map(entries.map((e) => [e.id, e]));
  const prevGroups = new Map(groups);
  releaseEntries();
  groups.clear();
  entries = list.map((tk) => {
    const old = prev.get(tk.id);
    const invCtls = [ctl(tk, 'input_trim_invert_mono')].filter(Boolean);
    if (!invCtls.length) invCtls.push(...['input_trim_invert_left', 'input_trim_invert_right'].map((n) => ctl(tk, n)).filter(Boolean));
    const folder = tree?.summingFolder(tk);
    const g = view === 'all' ? { key: '_all', name: null } : L.busGroup(folder ? { id: folder.id, name: folder.name?.value } : null, tk.main?.destination?.value);
    if (!groups.has(g.key)) {
      const pg = prevGroups.get(g.key);
      groups.set(g.key, { key: g.key, name: g.name, refId: pg?.refId ?? null, userRef: store.get(`ref.${session.uid}.${g.key}`, '') || null, analysis: null });
    }
    const e = { id: tk.id, track: tk, name: tk.name.value ?? tk.id, group: g.key, offCtl: ctl(tk, 'latency_offset'), invCtls, selected: old?.selected, result: undefined, releases: [] };
    readTrackState(e);
    const onCtl = () => {
      readTrackState(e);
      for (const x of entries) if (x.group === e.group) { updateNow(x); paintRow(x); }
      if (focusId === e.id || refOf(byId(focusId)) === e) paintManual();
      paintGroupHeader(groupOf(e));
      paintSummary();
      if (focusId && byId(focusId)?.group === e.group) paintFocus();
    };
    if (e.offCtl) e.releases.push(e.offCtl.real.onChange(onCtl));
    for (const c of invCtls) e.releases.push(c.real.onChange(onCtl));
    e.releases.push(tk.name.onChange(() => { e.name = tk.name.value ?? e.id; paintRow(e); }));
    return e;
  });
  // Referencia de cada grupo: la elegida por el usuario si sigue ahí; si no, la provisional por nombre.
  for (const g of groups.values()) {
    const members = entries.filter((e) => e.group === g.key);
    if (!members.some((m) => m.id === g.userRef)) g.userRef = null;
    if (!members.some((m) => m.id === g.refId)) g.refId = null;
    g.refId = g.userRef ?? g.refId ?? L.provisionalRef(members);
  }
  buildRows();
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
let progress = { i: 0, n: 0 };
const tick = (name) => {
  progress.i++;
  $('analyze').textContent = t('analyzing', { i: progress.i, n: progress.n });
  setStatus(() => t('msgReading', { track: name, i: progress.i, n: progress.n }));
};

/** Analiza un grupo contra su referencia. Devuelve false si la referencia no tiene audio. */
async function analyzeGroup(g) {
  const members = entries.filter((e) => e.group === g.key);
  for (const e of members) { e.result = undefined; e.corrNow = NaN; }
  g.analysis = null;
  const ref = byId(g.refId);
  const refClips = (ref?.clips ?? []).filter((c) => !c.stretched);
  if (!ref || !refClips.length) { for (const e of members) e.result = { kind: e.clips?.length ? 'noRef' : 'noAudio' }; return false; }
  const rc = refClips.reduce((a, b) => (b.endSec - b.startSec > a.endSec - a.startSec ? b : a));
  tick(ref.name);
  const refBuf = await readSource(rc.src);
  const sr = refBuf.sampleRate;
  const cs = Math.max(0, Math.round((rc.au.startNs / 1e9) * sr));
  const ce = Math.min(refBuf.length, Math.round((rc.au.stopNs / 1e9) * sr));
  const win = L.loudestWindow(refBuf.getChannelData(0).subarray(cs, ce), sr, windowS);
  const T0 = rc.startSec + win.start / sr / rc.ratio;
  const n = win.length;
  const margin = Math.round((effRange() / 1000) * sr);
  const refSlice = L.monoSlice(channelsOf(refBuf), cs + win.start, n);
  g.analysis = { sr, n, margin, T0, refSlice, refId: ref.id };
  ref.result = { kind: 'ok', lag: 0, lagFrac: 0, corr: 1 };
  for (const e of members) {
    if (e === ref) continue;
    tick(e.name);
    const T1 = T0 + n / sr;
    let best = null, bestOv = 0;
    for (const c of e.clips ?? []) {
      const ov = Math.min(c.endSec, T1) - Math.max(c.startSec, T0);
      if (ov > bestOv) { bestOv = ov; best = c; }
    }
    if (!best || bestOv < (n / sr) * 0.5) e.result = { kind: 'noAudio' };
    else if (best.stretched) e.result = { kind: 'stretched' };
    else {
      try {
        const buf = await readSource(best.src);
        if (buf.sampleRate !== sr) e.result = { kind: 'noAudio' };
        else {
          const fileStart = Math.round((best.au.startNs / 1e9 + (T0 - best.startSec) * best.ratio) * sr);
          const x = L.monoSlice(channelsOf(buf), fileStart - margin, n + 2 * margin);
          const r = L.bestAlignment(refSlice, x, margin, sr);
          e.result = Number.isFinite(r.corr) ? { kind: 'ok', ...r, x } : { kind: 'noSignal' };
        }
      } catch (err) {
        e.result = { kind: 'error', msg: err.code ?? err.message };
      }
    }
    updateNow(e);
    paintRow(e);
    await sleep(0); // deja respirar a la pantalla entre pistas
  }
  return true;
}

async function analyze() {
  if (busy || !session) return;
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
    for (const e of entries) e.clips = await audioClips(e.track, sources, tl);
    const withAudio = entries.filter((e) => e.clips.length);
    if (withAudio.length < 2) { setStatus(() => t('msgNeedTwo')); return; }
    progress = { i: 0, n: withAudio.length };
    for (const g of groups.values()) {
      const members = entries.filter((e) => e.group === g.key && e.clips.length);
      if (members.length < 2) { for (const e of entries.filter((x) => x.group === g.key)) e.result = { kind: e.clips.length ? 'alone' : 'noAudio' }; continue; }
      if (!members.some((m) => m.id === g.refId)) g.refId = L.provisionalRef(members);
      await analyzeGroup(g);
      // Si la referencia la eligió Phase Align y otro micro recibe antes el sonido, ese es mejor: repetir.
      if (!g.userRef && g.analysis) {
        const earlier = L.earlierRef(entries.filter((e) => e.group === g.key && e.result?.kind === 'ok' && e.id !== g.refId)
          .map((e) => ({ id: e.id, lagMs: L.samplesToMs(e.result.lagFrac, g.analysis.sr), corr: e.result.corr })));
        if (earlier) { g.refId = earlier; progress.n += members.length; await analyzeGroup(g); }
      }
      for (const e of entries) if (e.group === g.key && e.selected === undefined && e.result?.kind === 'ok' && !isRef(e)) { updateNow(e); e.selected = ['partial', 'outOfPhase', 'inverted'].includes(stateOf(e)); }
    }
    for (const e of entries) updateNow(e);
    if (!byId(focusId) || isRef(byId(focusId))) focusId = entries.find((e) => !isRef(e) && e.result?.kind === 'ok' && Math.abs(effBest(e)) >= L.UNRELATED)?.id ?? null;
    const done = entries.filter((e) => e.result?.kind === 'ok').length;
    const secs = ((performance.now() - t0) / 1000).toFixed(1);
    setStatus(() => t('msgDoneGroups', { n: done, g: [...groups.values()].filter((g) => g.analysis).length, s: secs }));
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
  const ref = refOf(e);
  if (!e.result || e.result.kind !== 'ok') return NaN;
  if (e === ref) return 1;
  return e.result.corr * (e.invert !== (ref?.invert ?? false) ? -1 : 1);
}

/** Correlación de lo que suena ahora (con los offsets y polaridades actuales). */
function updateNow(e) {
  const ref = refOf(e), an = anOf(e);
  if (!an || !ref || !e.result || e.result.kind !== 'ok') { e.corrNow = NaN; return; }
  if (e === ref) { e.corrNow = 1; return; }
  e.corrNow = L.currentCorrelation((lag) => L.pearsonAt(an.refSlice, e.result.x, an.margin, lag, an.n), {
    offMs: e.offMs, refOffMs: ref.offMs, invert: e.invert, refInvert: ref.invert, sampleRate: an.sr,
  });
}

/** Retardo que queda ahora (ms): positivo si la pista suena tarde respecto a su referencia. */
function residualMs(e) {
  const ref = refOf(e), an = anOf(e);
  if (!an || !ref || e.result?.kind !== 'ok') return NaN;
  return L.samplesToMs(e.result.lagFrac, an.sr) + e.offMs - ref.offMs;
}

/** Estado para pintar y para el resumen. */
function stateOf(e) {
  if (isRef(e) && e.result?.kind === 'ok') return 'ref';
  const r = e.result;
  if (!r) return 'notAnalysed';
  if (r.kind !== 'ok') return { noAudio: 'noAudio', error: 'noAudio', stretched: 'stretched', noSignal: 'noSignal', alone: 'alone', noRef: 'noAudio' }[r.kind] ?? 'noAudio';
  return L.alignState(effBest(e), e.corrNow);
}
const STATE_TEXT = { ref: 'stRef', inPhase: 'stInPhase', partial: 'stPartial', outOfPhase: 'stOut', inverted: 'stInverted', unrelated: 'stUnrelated', noSignal: 'stNoSignal', notAnalysed: 'stNotAnalysed', noAudio: 'stNoAudio', stretched: 'stStretched', alone: 'stAlone' };
const STATE_CLASS = { ref: 'c-ref', inPhase: 'c-inPhase', partial: 'c-partial', outOfPhase: 'c-outOfPhase', inverted: 'c-inverted' };

// ---------- Pintar: tabla agrupada por bus ----------
function buildRows() {
  const box = $('rows');
  box.innerHTML = '';
  $('empty').hidden = entries.length > 0;
  $('empty').textContent = session ? t('msgNeedTwo') : t('msgNoSession');
  const order = [...groups.values()].sort((a, b) => (a.key === '_none') - (b.key === '_none'));
  for (const g of order) {
    const head = document.createElement('div');
    head.className = 'ghead';
    head.innerHTML = `<b class="gname"></b><label class="lbl"><span></span><select></select></label><span class="gcorr"></span><span class="gnote"></span>`;
    const sel = head.querySelector('select');
    sel.onchange = () => {
      g.userRef = sel.value || null;
      g.refId = g.userRef ?? L.provisionalRef(entries.filter((e) => e.group === g.key));
      store.set(`ref.${session.uid}.${g.key}`, g.userRef ?? '');
      g.analysis = null;
      for (const e of entries) if (e.group === g.key) { e.result = undefined; e.corrNow = NaN; }
      setStatus(() => t('msgReanalyse'));
      buildRows();
      paintAll();
    };
    g.el = head;
    box.appendChild(head);
    for (const e of entries.filter((x) => x.group === g.key)) {
      const row = document.createElement('div');
      row.className = 'row';
      row.innerHTML = `<input type="checkbox"><div class="name"><b></b><span></span></div><div class="cbar"><i></i></div><div class="num"></div><button class="pol"></button><div class="st"></div>`;
      row.onclick = () => { if (e.result?.kind === 'ok') { focusId = e.id; paintAll(); } };
      const chk = row.querySelector('input');
      chk.onclick = (ev) => { ev.stopPropagation(); e.selected = chk.checked; paintButtons(); };
      row.querySelector('.pol').onclick = (ev) => { ev.stopPropagation(); togglePolarity(e); };
      e.el = row;
      box.appendChild(row);
    }
    paintGroupHeader(g);
  }
  for (const e of entries) paintRow(e);
}

function paintGroupHeader(g) {
  if (!g?.el) return;
  const head = g.el;
  head.querySelector('.gname').textContent = g.key === '_all' ? t('allTracks') : g.name ?? t('noBus');
  head.querySelector('label span').textContent = t('lblRef');
  const sel = head.querySelector('select');
  const members = entries.filter((e) => e.group === g.key);
  sel.innerHTML = '';
  const auto = document.createElement('option');
  auto.value = '';
  auto.textContent = t('refAuto', { name: byId(g.refId)?.name ?? '—' });
  sel.appendChild(auto);
  for (const m of members) { const o = document.createElement('option'); o.value = m.id; o.textContent = m.name; sel.appendChild(o); }
  sel.value = g.userRef ?? '';
  sel.title = t('refAutoTip');
  sel.disabled = busy;
  const corrs = members.filter((e) => !isRef(e) && Number.isFinite(e.corrNow) && Math.abs(effBest(e)) >= L.UNRELATED).map((e) => e.corrNow);
  const gc = corrs.length ? corrs.reduce((a, b) => a + b, 0) / corrs.length : NaN;
  const gcEl = head.querySelector('.gcorr');
  gcEl.textContent = Number.isFinite(gc) ? t('grpCorr', { c: signed(gc) }) : '';
  const gst = members.filter((e) => !isRef(e) && e.result?.kind === 'ok').map(stateOf);
  const gs = gst.some((x) => x === 'outOfPhase' || x === 'inverted') ? 'outOfPhase' : gst.includes('partial') ? 'partial' : 'inPhase';
  gcEl.className = `gcorr ${Number.isFinite(gc) ? STATE_CLASS[gs] ?? '' : ''}`;
  head.querySelector('.gnote').textContent = members.some((e) => e.result?.kind === 'alone') ? t('grpAlone') : t('grpTracks', { n: members.length });
}

function paintRow(e) {
  const row = e.el;
  if (!row) return;
  const ref = isRef(e);
  const ok = e.result?.kind === 'ok';
  const st = stateOf(e);
  row.classList.toggle('focus', e.id === focusId);
  const chk = row.querySelector('input');
  const fixable = ok && !ref && st !== 'unrelated';
  chk.checked = fixable && e.selected === true;
  chk.disabled = !fixable;
  chk.style.visibility = ref ? 'hidden' : 'visible';
  chk.title = t('selTip');
  row.querySelector('.name b').textContent = e.name;
  row.querySelector('.name span').textContent = ref ? t('roleRef') : t(L.role(e.name));
  const c = ref ? 1 : e.corrNow;
  const bar = row.querySelector('.cbar i');
  const v = ok && Number.isFinite(c) ? Math.max(-1, Math.min(1, c)) : 0;
  const s = ref ? 'ref' : st;
  bar.style.left = v >= 0 ? '50%' : `${50 + 50 * v}%`;
  bar.style.width = `${50 * Math.abs(v)}%`;
  bar.style.transform = 'none';
  bar.style.background = { ref: 'linear-gradient(90deg,#e0a040,#c98a2e)', inPhase: 'linear-gradient(90deg,#5fbf8a,#4aa173)', partial: 'linear-gradient(90deg,#d8a24a,#b7862f)', outOfPhase: 'linear-gradient(90deg,#d9645a,#b54b42)', inverted: 'linear-gradient(90deg,#b54b42,#d9645a)', unrelated: '#4a4a50' }[s] ?? 'transparent';
  const num = row.querySelector('.num');
  const an = anOf(e);
  if (ref && ok) { num.innerHTML = `${signed(1)} <em>· ${fmt(0)} ms</em>`; num.title = ''; }
  else if (ok) {
    const res = residualMs(e);
    num.innerHTML = `${signed(c)} <em>· ${fmt(Math.abs(res))} ms</em>`;
    const smp = Math.round(L.msToSamples(Math.abs(res), an.sr));
    num.title = `${t('delayTip', { ms: fmt(Math.abs(res)), smp, sr: an.sr })}\n${t('corrTip', { now: signed(c), best: signed(effBest(e)) })}`;
  } else { num.innerHTML = '<em>–</em>'; num.title = ''; }
  const pol = row.querySelector('.pol');
  pol.textContent = e.invert ? 'Ø' : '+';
  pol.classList.toggle('inv', e.invert);
  pol.disabled = mode === 'warn' || busy || !e.invCtls.length;
  pol.title = mode === 'warn' ? t('polTipWarn') : t('polTip');
  const stEl = row.querySelector('.st');
  stEl.className = `st ${STATE_CLASS[st] ?? 'c-none'}`;
  stEl.textContent = t(STATE_TEXT[st] ?? 'stNotAnalysed');
  stEl.title = st === 'unrelated' ? t('unrelatedTip') : st === 'alone' ? t('grpAloneTip') : '';
}

// ---------- Resumen de toda la sesión y panel derecho ----------
function paintSummary() {
  const states = entries.filter((e) => !isRef(e) && e.result?.kind === 'ok').map((e) => stateOf(e));
  const c = L.countStatuses(states);
  const box = $('summary');
  box.innerHTML = '';
  if (states.length) {
    for (const [k, key, cls] of [['inPhase', 'sumInPhase', 'c-inPhase'], ['partial', 'sumPartial', 'c-partial'], ['outOfPhase', 'sumOut', 'c-outOfPhase'], ['inverted', 'sumInverted', 'c-inverted'], ['unrelated', 'sumUnrelated', 'c-none']]) {
      const s = document.createElement('span');
      s.className = `chip st ${cls}`;
      s.textContent = t(key, { n: c[k] });
      box.appendChild(s);
    }
  }
  // Correlación global: media de lo que suena ahora en las pistas relacionadas de todos los grupos.
  const rows = entries.map((e) => ({ isRef: isRef(e), corrNow: e.corrNow, corrBest: effBest(e) }));
  const g = L.globalCorrelation(rows);
  const el = $('gval');
  if (!Number.isFinite(g)) { el.textContent = '–'; el.className = 'c-none'; $('gsum').textContent = t('gNone'); return; }
  // El color dice si cada pista está en su mejor punto (los micros distintos nunca llegan a +1).
  const s = c.outOfPhase + c.inverted ? 'outOfPhase' : c.partial ? 'partial' : 'inPhase';
  el.textContent = fmt(g);
  el.title = t('gTip');
  el.className = STATE_CLASS[s] ?? 'c-none';
  $('gsum').textContent = t('gSummary', { state: t({ inPhase: 'gInPhase', partial: 'gPartial' }[s] ?? 'gOut'), n: c.outOfPhase + c.inverted });
}

let csCache = { key: '', cs: null };
function focusSpectrum(e) {
  const ref = refOf(e), an = anOf(e);
  const lag = Math.round(L.msToSamples(ref.offMs - e.offMs, an.sr));
  const flip = e.invert !== ref.invert;
  const key = `${e.id}|${lag}|${an.T0}|${an.refId}`;
  if (csCache.key !== key) csCache = { key, cs: L.crossSpectrum(an.refSlice, e.result.x, an.margin, Math.max(-an.margin, Math.min(an.margin, lag)), an.sr) };
  return { cs: csCache.cs, flip };
}
const wrap = (deg) => (deg == null ? null : ((((deg + 180) % 360) + 360) % 360) - 180);
/** "40–150 Hz", "500 Hz–2 kHz", "2–8 kHz". */
function bandLabel(lo, hi) {
  const k = (hz) => (hz >= 1000 ? hz / 1000 : hz);
  const unit = (hz) => (hz >= 1000 ? 'kHz' : 'Hz');
  return unit(lo) === unit(hi) ? `${k(lo)}–${k(hi)} ${unit(hi)}` : `${k(lo)} ${unit(lo)}–${k(hi)} ${unit(hi)}`;
}

function paintFocus() {
  const svg = $('curve');
  const e = byId(focusId);
  const ok = e && e.result?.kind === 'ok' && anOf(e) && refOf(e);
  $('curveTitle').textContent = ok ? t('curveTitle', { track: e.name }) : t('curveNone');
  const W = 280, H = 80;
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
    const sr = anOf(e).sr;
    const pts = L.phaseCurve(cs, sr).map((p) => ({ x: xOf(p.hz), deg: wrap(p.deg == null ? null : p.deg + (flip ? 180 : 0)) }));
    let d = '';
    let pen = false;
    for (const p of pts) {
      if (p.deg == null) { pen = false; continue; }
      d += `${pen ? 'L' : 'M'}${p.x.toFixed(1)} ${yOf(p.deg).toFixed(1)} `;
      pen = true;
    }
    html += `<path d="${d}" fill="none" stroke="#e0a040" stroke-width="1.8" stroke-linejoin="round"/>`;
    for (const b of L.bandPhases(cs, sr)) {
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

// ---------- Botones, modos y ajustes ----------
function planFor(g) {
  const an = g.analysis;
  if (!an) return [];
  return L.alignmentPlan(entries.filter((e) => e.group === g.key).map((e) => ({
    id: e.id, isRef: e.id === g.refId, selected: e.selected === true, analysed: e.result?.kind === 'ok',
    lagMs: e.result?.kind === 'ok' ? L.samplesToMs(e.result.lag, an.sr) : 0, corr: e.result?.corr, offMs: e.offMs, invert: e.invert,
  })));
}

const selectedFixable = () => entries.filter((e) => !isRef(e) && e.selected === true && e.result?.kind === 'ok' && stateOf(e) !== 'unrelated');

function paintButtons() {
  const sel = selectedFixable().length;
  $('apply').textContent = t('apply', { n: sel });
  $('apply').disabled = busy || mode === 'warn' || !sel;
  $('undo').disabled = busy || !undoStack.length;
  $('analyze').disabled = busy || !session || !entries.length;
  for (const b of $('modes').querySelectorAll('button')) b.classList.toggle('on', b.dataset.mode === mode);
  for (const b of $('views').querySelectorAll('button')) { b.classList.toggle('on', b.dataset.view === view); b.disabled = busy; }
  $('foot').textContent = t({ warn: 'footWarn', gradual: 'footGradual', auto: 'footAuto' }[mode]);
  for (const e of entries) if (e.el) { const p = e.el.querySelector('.pol'); p.disabled = mode === 'warn' || busy || !e.invCtls.length; p.title = mode === 'warn' ? t('polTipWarn') : t('polTip'); }
  for (const g of groups.values()) { const s = g.el?.querySelector('select'); if (s) s.disabled = busy; }
}

function paintHeader() {
  const n = entries.filter((e) => e.result?.kind === 'ok').length;
  const ng = [...groups.values()].filter((g) => g.analysis).length;
  $('sub').textContent = n ? t('subGroups', { g: ng, n }) : t('subStart');
}

function fillSettings() {
  const fill = (sel, items, val) => {
    sel.innerHTML = '';
    for (const [v, text] of items) { const o = document.createElement('option'); o.value = v; o.textContent = text; sel.appendChild(o); }
    sel.value = String(val);
  };
  fill($('range'), [[0, t('rangeAuto', { ms: L.AUTO_RANGE_MS })], ...[2, 5, 10, 20].map((ms) => [ms, t('rangeOpt', { ms })])], rangeMs);
  fill($('window'), L.WINDOWS_S.map((s) => [s, t('windowOpt', { s })]), windowS);
  fill($('tol'), [15, 20, 30, 45, 60].map((d) => [d, t('tolOpt', { deg: d })]), tolerance);
  fill($('speed'), [[400, t('speedSlow')], [120, t('speedNormal')], [40, t('speedFast')]], speedMs);
  $('range').title = t('rangeTip');
  $('window').title = t('windowTip');
  $('tol').title = t('tolTip');
  $('speed').title = t('speedTip');
}

// ---------- Corrección manual (como un IBP: retardo a mano, con la correlación en directo) ----------
let manualKey = '';
const COARSE_MS = 30;
const dialSvg = (angle, color, ticks, from = -135) => {
  const r = (deg, rad) => { const q = ((deg - 90) * Math.PI) / 180; return [32 + rad * Math.cos(q), 32 + rad * Math.sin(q)]; };
  let marks = '';
  for (let i = 0; i <= ticks; i++) { const a = -135 + (270 * i) / ticks; const [x1, y1] = r(a, 29); const [x2, y2] = r(a, i % (ticks / 2) === 0 ? 24.5 : 26.5); marks += `<line x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}" stroke="#55555b" stroke-width="1.2"/>`; }
  const lo = Math.min(from, angle), hi = Math.max(from, angle);
  const [x1, y1] = r(lo, 29), [x2, y2] = r(hi, 29);
  return marks
    + `<path d="M${x1.toFixed(1)} ${y1.toFixed(1)} A29 29 0 ${hi - lo > 180 ? 1 : 0} 1 ${x2.toFixed(1)} ${y2.toFixed(1)}" fill="none" stroke="${color}" stroke-width="2.6" stroke-linecap="round" opacity=".9"/>`
    + `<circle cx="32" cy="32" r="21" fill="#202024" stroke="#0a0a0b" stroke-width="1.5"/><circle cx="32" cy="32" r="17" fill="#2a2a2f"/>`
    + `<line x1="${r(angle, 6)[0].toFixed(1)}" y1="${r(angle, 6)[1].toFixed(1)}" x2="${r(angle, 19)[0].toFixed(1)}" y2="${r(angle, 19)[1].toFixed(1)}" stroke="${color}" stroke-width="3" stroke-linecap="round"/>`;
};

/** ¿Se puede mover a mano la pista seleccionada? */
function manualTarget() {
  const e = byId(focusId);
  if (!e || !e.offCtl || mode === 'warn' || busy || isRef(e) || !refOf(e)?.offCtl) return null;
  return e;
}

/** Posición actual de la pista respecto a su referencia (ms, positivo = más tarde). */
const positionOf = (e) => e.offMs - (refOf(e)?.offMs ?? 0);
const groupTracks = (e) => entries.filter((x) => x.group === e.group && x.offCtl).map((x) => ({ id: x.id, offMs: x.offMs }));
const srOf = (e) => (e && anOf(e)?.sr) || session?.sampleRate?.value || 48000;
const snapMs = (ms, sr) => Math.round(L.msToSamples(ms, sr)) / sr * 1000;

// Arrastre del mando: se aplica siempre el último valor pedido, sin amontonar órdenes a LUNA.
let drag = null;        // { e, y0, p0, snapTaken }
let wantPos = null;     // { e, pos }
let applying = false;
let shownPos = null;    // lo que muestra el mando mientras se arrastra

async function setPosition(e, pos, { record = true } = {}) {
  const P = L.POSITION_MS;
  pos = snapMs(Math.max(-P, Math.min(P, pos)), srOf(e));
  shownPos = pos;
  paintManual();
  if (record) undoStack.push(snapshot(groupTracks(e).map((t) => t.id)));
  wantPos = { e, pos };
  if (applying) return;
  applying = true;
  try {
    while (wantPos) {
      const { e: te, pos: tp } = wantPos;
      wantPos = null;
      const plan = L.positionPlan(groupTracks(te), te.id, refOf(te).id, tp);
      if (!plan.length) continue;
      await session.transaction(t('undoName'), async () => { for (const p of plan) { const x = byId(p.id); await setTrack(x, p.offMs, x.invert); x.offMs = p.offMs; } });
      for (const x of entries) if (x.group === te.group) updateNow(x);
      paintManual();
    }
  } catch (err) { setStatus(() => t('msgError', { msg: err.code ?? err.message })); }
  applying = false;
  if (!drag) shownPos = null;
  paintAll();
}

function bindManual() {
  const key = `${focusId ?? ''}|${mode}|${busy}`;
  if (key === manualKey) return;
  manualKey = key;
  $('manual').classList.toggle('off', !manualTarget());
}

function initManual() {
  const dial = $('mPos').querySelector('.dial');
  dial.title = t('manTip');
  dial.addEventListener('pointerdown', (ev) => {
    const e = manualTarget();
    if (!e) return;
    dial.setPointerCapture(ev.pointerId);
    drag = { e, y0: ev.clientY, p0: positionOf(e), snapTaken: false };
    shownPos = drag.p0;
    ev.preventDefault();
  });
  dial.addEventListener('pointermove', (ev) => {
    if (!drag) return;
    const dy = drag.y0 - ev.clientY;
    const perPx = ev.shiftKey ? 1000 / srOf(drag.e) : 0.125; // Mayúsculas: una muestra por píxel
    const pos = drag.p0 + dy * perPx;
    if (Math.abs(pos - (shownPos ?? drag.p0)) < 1e-6) return;
    setPosition(drag.e, pos, { record: !drag.snapTaken });
    drag.snapTaken = true;
  });
  const end = () => { if (!drag) return; drag = null; if (!applying) { shownPos = null; paintAll(); } };
  dial.addEventListener('pointerup', end);
  dial.addEventListener('pointercancel', end);
  dial.addEventListener('dblclick', () => { const e = manualTarget(); if (e) setPosition(e, 0); });
  dial.addEventListener('keydown', (ev) => {
    const e = manualTarget();
    if (!e) return;
    const dir = { ArrowUp: 1, ArrowRight: 1, ArrowDown: -1, ArrowLeft: -1 }[ev.key];
    if (!dir) return;
    ev.preventDefault();
    nudge(e, dir, ev.shiftKey ? 'ms' : 'smp');
  });
  for (const b of $('mFine').querySelectorAll('button')) b.onclick = () => { const e = manualTarget(); if (e) nudge(e, Number(b.dataset.dir), b.dataset.unit); };
}

function nudge(e, dir, unit) {
  const step = unit === 'ms' ? 0.1 : 1000 / srOf(e);
  setPosition(e, positionOf(e) + dir * step);
}

function paintManual() {
  const e = byId(focusId);
  const ok = e && e.result?.kind === 'ok';
  const tgt = manualTarget();
  $('manTitle').textContent = e ? t('manTitle', { track: e.name }) : t('manNone');
  const sr = srOf(e);
  const pos = tgt ? (shownPos ?? positionOf(e)) : 0;
  const P = L.POSITION_MS;
  $('mPos').querySelector('svg').innerHTML = dialSvg((Math.max(-P, Math.min(P, pos)) / P) * 135, '#e0a040', 6, 0);
  $('mPos').querySelector('.v').textContent = tgt ? t('manPosVal', { ms: signed(pos), smp: signed(Math.round(L.msToSamples(pos, sr)), 0) }) : '–';
  for (const b of $('mFine').querySelectorAll('button')) {
    const n = b.dataset.unit === 'ms' ? fmt(0.1, 1) : '1';
    b.textContent = t(b.dataset.unit === 'ms' ? 'fineMs' : 'fineSmp', { v: (Number(b.dataset.dir) > 0 ? '+' : '−') + n });
  }
  $('mPol').textContent = e?.invert ? 'Ø' : '+';
  $('mPol').classList.toggle('inv', !!e?.invert);
  $('mPol').title = t('polTip');
  const corrEl = $('mCorr');
  const ref = e && refOf(e);
  if (ok && !isRef(e)) {
    corrEl.textContent = signed(e.corrNow);
    corrEl.className = STATE_CLASS[L.alignState(effBest(e), e.corrNow)] ?? 'c-none';
    const res = residualMs(e);
    $('mRes').textContent = t('manResidual', { ref: ref?.name ?? '—', ms: signed(res), smp: Math.round(L.msToSamples(res, sr)) });
    $('mMax').textContent = t('manMax', { c: signed(effBest(e)) });
    $('mMax').title = t('manMaxTip');
  } else {
    corrEl.textContent = '–';
    corrEl.className = 'c-none';
    $('mMax').textContent = '';
    $('mRes').textContent = e && isRef(e) ? t('manRefNote') : '';
  }
  let hint = '';
  if (mode === 'warn') hint = t('manWarn');
  else if (ok && !isRef(e) && Math.abs(effBest(e)) < L.UNRELATED) hint = t('unrelatedTip');
  else if (tgt && pos < -1e-4) hint = t('manAdvance', { ref: ref?.name ?? '—' });
  else if (tgt) hint = t('manTip');
  $('mHint').textContent = hint;
  $('mHint').title = hint;
  $('mBest').disabled = !ok || isRef(e) || !tgt || Math.abs(effBest(e)) < L.UNRELATED;
  $('mZero').disabled = !tgt || Math.abs(positionOf(e)) < 1e-4;
}

/** Lleva la pista seleccionada al punto óptimo (retardo y polaridad); si hace falta adelantarla, retrasa su grupo. */
async function manualBest() {
  const e = byId(focusId);
  const g = groupOf(e);
  if (!e || !g?.analysis || busy || mode === 'warn') return;
  const an = g.analysis;
  const plan = L.alignmentPlan(entries.filter((x) => x.group === g.key).map((x) => ({
    id: x.id, isRef: x.id === g.refId, selected: x.id === e.id, analysed: x.result?.kind === 'ok',
    lagMs: x.result?.kind === 'ok' ? L.samplesToMs(x.result.lag, an.sr) : 0, corr: x.result?.corr, offMs: x.offMs, invert: x.invert,
  })));
  if (!plan.length) { setStatus(() => t('msgNothing')); return; }
  if (plan.length > 1 && !(await confirmPlan([{ g, plan }]))) return; // también mueve otras pistas: confirmar
  undoStack.push(snapshot(plan.map((p) => p.id)));
  try {
    await session.transaction(t('undoName'), async () => { for (const p of plan) await setTrack(byId(p.id), p.offMs, p.invert); });
    setStatus(() => t('msgBest', { track: e.name }));
  } catch (err) { setStatus(() => t('msgError', { msg: err.code ?? err.message })); }
  paintAll();
}

async function manualZero() {
  const e = manualTarget();
  if (!e) return;
  await setPosition(e, 0);
  setStatus(() => t('msgZero', { track: e.name }));
}

function paintAll() {
  bindManual();
  paintManual();
  paintHeader();
  for (const g of groups.values()) paintGroupHeader(g);
  for (const e of entries) paintRow(e);
  paintSummary();
  paintFocus();
  paintButtons();
  setStatus(statusFn);
}

async function setTrack(e, offMs, invert) {
  if (e.offCtl && Math.abs((e.offCtl.real.value ?? 0) - offMs) > 1e-4) await e.offCtl.real.set(offMs);
  for (const c of e.invCtls) if ((c.real.value === true) !== invert) await c.real.set(invert);
}

/** Confirma con la lista de cambios (por grupo). Resuelve true si el usuario acepta. */
function confirmPlan(plans) {
  const shifts = [];
  const ul = $('confList');
  ul.innerHTML = '';
  for (const { g, plan } of plans) {
    const ref = byId(g.refId);
    const refCh = plan.find((p) => p.id === g.refId);
    if (refCh && refCh.offMs - ref.offMs > 0) shifts.push(t('confShiftGroup', { bus: g.name ?? t('noBus'), ms: fmt(refCh.offMs - ref.offMs) }));
    const h = document.createElement('li');
    h.className = 'grp';
    h.textContent = g.name ?? t('noBus');
    ul.appendChild(h);
    for (const p of plan) {
      const e = byId(p.id);
      const li = document.createElement('li');
      li.textContent = t('confRow', { track: e.name, from: fmt(e.offMs), to: fmt(p.offMs), pol: t(p.invert ? 'polInverted' : 'polNormal') });
      ul.appendChild(li);
    }
  }
  $('confShift').textContent = shifts.length ? `${t('confShiftIntro')} ${shifts.join(' · ')}` : '';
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
  if (busy) return;
  if (mode === 'warn') { setStatus(() => t('msgWarnMode')); return; }
  const plans = [...groups.values()].map((g) => ({ g, plan: planFor(g) })).filter((x) => x.plan.length);
  if (!plans.length) { setStatus(() => t('msgNothing')); return; }
  if (!(await confirmPlan(plans))) return;
  busy = true;
  paintButtons();
  undoStack.push(snapshot(plans.flatMap((x) => x.plan.map((p) => p.id))));
  try {
    if (mode === 'auto') {
      await session.transaction(t('undoName'), async () => { for (const { plan } of plans) for (const p of plan) await setTrack(byId(p.id), p.offMs, p.invert); });
      setStatus(() => t('msgApplied', { n: plans.reduce((s, x) => s + x.plan.length, 0) }));
    } else {
      await gradual(plans);
    }
  } catch (err) {
    setStatus(() => t('msgError', { msg: err.code ?? err.message }));
  } finally {
    busy = false;
    paintAll();
  }
}

/**
 * Modo Gradual: primero, de una vez, las referencias y las pistas que solo se desplazan (y las
 * polaridades); después cada pista elegida avanza de 0,1 ms en 0,1 ms hacia su objetivo mientras la
 * correlación mejore. Cada paso es un paso de deshacer en LUNA; Deshacer de Phase Align vuelve al inicio.
 */
async function gradual(plans) {
  const sel = new Set(selectedFixable().map((e) => e.id));
  const all = plans.flatMap((x) => x.plan);
  const targets = all.filter((p) => sel.has(p.id));
  await session.transaction(t('undoName'), async () => {
    for (const p of all) if (!sel.has(p.id)) await setTrack(byId(p.id), p.offMs, p.invert);
    for (const p of targets) { const e = byId(p.id); if (e.invert !== p.invert) await setTrack(e, e.offMs, p.invert); }
  });
  await sleep(150);
  const paths = targets.map((p) => {
    const e = byId(p.id), ref = refOf(e), an = anOf(e);
    const at = (offMs) => L.currentCorrelation((lag) => L.pearsonAt(an.refSlice, e.result.x, an.margin, lag, an.n), { offMs, refOffMs: ref.offMs, invert: p.invert, refInvert: ref.invert, sampleRate: an.sr });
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
  groups.clear();
  undoStack.length = 0;
  focusId = null;
  session = luna.sessions.current();
  if (!session) { setStatus(() => t('msgNoSession')); buildRows(); paintAll(); return; }
  await session.ready();
  await loadTracks();
  setStatus(() => t('msgPressAnalyse'));
  paintAll();
}

async function connect() {
  I18N.init(ID);
  I18N.apply();
  I18N.select($('lang'));
  fillSettings();
  I18N.onChange(() => { fillSettings(); if (!busy) $('analyze').textContent = t('analyze'); manualKey = ''; paintAll(); });

  $('analyze').onclick = analyze;
  $('apply').onclick = apply;
  $('undo').onclick = undo;
  for (const b of $('modes').querySelectorAll('button')) b.onclick = () => { mode = b.dataset.mode; store.set('mode', mode); paintAll(); };
  for (const b of $('views').querySelectorAll('button')) b.onclick = async () => {
    if (busy || view === b.dataset.view) return;
    view = b.dataset.view;
    store.set('view', view);
    if (session) { await loadTracks(); setStatus(() => t('msgPressAnalyse')); }
    paintAll();
  };
  $('range').onchange = () => { rangeMs = Number($('range').value); store.set('range', rangeMs); };
  $('window').onchange = () => { windowS = Number($('window').value); store.set('window', windowS); };
  $('tol').onchange = () => { tolerance = Number($('tol').value); store.set('tol', tolerance); paintFocus(); };
  $('speed').onchange = () => { speedMs = Number($('speed').value); store.set('speed', speedMs); };
  $('mPol').onclick = () => { const e = byId(focusId); if (e) togglePolarity(e); };
  $('mBest').onclick = () => manualBest();
  $('mZero').onclick = () => manualZero();
  initManual();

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
