// Phase Align: pantalla. Agrupa las pistas por el bus al que van, elige sola la referencia de cada grupo
// (el micro más cercano a la fuente) y analiza todos los grupos de una vez sobre el audio grabado que LUNA
// reproduce (luna.gui.serveMediaFile + Luna.clipAudio). En los modos Gradual y Automático, tras confirmar,
// corrige el retardo (latency_offset, ms) y la polaridad (input_trim_invert_*). Nunca toca faders ni
// ganancias. LUNA no pasa el audio en directo a los add-ons, así que no hay análisis en tiempo real.

const $ = (id) => document.getElementById(id);
const L = AddOnLogic;
const ID = 'com.juanbru.phasealign';
const t = (k, p) => I18N.t(k, p);
// Preferencias: en las de LUNA (luna.storage, en disco en este ordenador, no dependen de la versión
// del add-on, así que sobreviven a las actualizaciones) y en localStorage como copia rápida para pintar
// antes de conectar. Al conectar, las de LUNA mandan; las que solo estaban en localStorage se pasan a LUNA.
const PREF_KEYS = ['mode', 'range', 'view', 'window', 'tol', 'speed', 'method', 'tab', 'tourSeen', 'lang'];
let prefs = null; // luna.storage.context(ID), cuando hay conexión
const store = {
  get(k, d) { try { return localStorage.getItem(`${ID}.${k}`) ?? d; } catch { return d; } },
  set(k, v) {
    try { localStorage.setItem(`${ID}.${k}`, String(v)); } catch {}
    if (prefs && PREF_KEYS.includes(k)) prefs.set(k, String(v)).catch(() => {});
  },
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
// Última corrección aplicada con «Aplicar»: los pasos de deshacer de LUNA de antes y de después, para el
// botón Antes/Después (deshacer y rehacer de LUNA, solo mientras sea lo último que se ha hecho en la sesión).
let lastApply = null;      // { beforeUid, afterUid, before, after, slBefore, slAfter, at: 'before' | 'after' }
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

// Método de corrección: 'delay' = retardo de pista (no mueve nada en la línea de tiempo);
// 'clips' = mueve los clips de verdad (se ve en LUNA y permite adelantar sin tocar al resto).
let method = store.get('method', 'delay');
const clipShift = new Map(); // id -> ms que Phase Align ha movido los clips de la pista en total
const shiftBase = new Map(); // id -> clipShift en el momento del último análisis (el análisis ya lo ve)
const slipped = new Map();   // id de clip -> { ms adelantados dentro del clip, stop original en ticks }
const shiftOf = (e) => (clipShift.get(e.id) ?? 0) - (shiftBase.get(e.id) ?? 0);
/** Posición efectiva de la pista respecto a lo analizado: retardo + clips movidos después del análisis. */
const effOf = (e) => (e ? e.offMs + shiftOf(e) : 0);
/**
 * Un paso de deshacer en LUNA (⌘Z lo deshace todo), también con «Mover clips»: esos van con comandos
 * directos que no esperan (moveClips). La selección del usuario se repone al acabar.
 */
async function tx(fn) {
  const saved = session.context?.snapshot?.();
  try { return await session.transaction(t('undoName'), fn); }
  finally { if (saved) await session.context.restore(saved).catch(() => {}); if (method === 'clips') await session.playlists.load().catch(() => {}); }
}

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
      groups.set(g.key, { key: g.key, name: g.name, refId: pg?.refId ?? null, userRef: savedRefs[g.key] ?? (store.get(`ref.${session.uid}.${g.key}`, '') || null), analysis: null });
    }
    const e = { id: tk.id, track: tk, name: tk.name.value ?? tk.id, group: g.key, offCtl: ctl(tk, 'latency_offset'), invCtls, selected: old?.selected ?? savedSel[tk.id], result: undefined, releases: [] };
    readTrackState(e);
    const onCtl = () => {
      readTrackState(e);
      for (const x of entries) if (x.group === e.group) { updateNow(x); paintRow(x); }
      if (focusId === e.id || refOf(byId(focusId)) === e) paintManual();
      paintGroupHeader(groupOf(e));
      paintSummary();
      if (focusId && byId(focusId)?.group === e.group) paintFocus();
      if (low && (low.aId === e.id || low.bId === e.id)) lowRefresh();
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
    g.suggest = L.suggest(members); // con batería: caja arriba; sin batería: la DI de los micros de ampli
    g.refId = g.userRef ?? g.refId ?? g.suggest?.refId ?? L.provisionalRef(members);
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
 * Lectura por trozos: de un WAV solo los bytes de las muestras que hacen falta (petición con Range), en
 * vez del archivo entero. Si LUNA no sirve trozos (responde el archivo entero) o no es un WAV PCM/float,
 * devuelve null y se lee entero como siempre.
 */
function readRange(url, from, to) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('GET', url);
    xhr.responseType = 'arraybuffer';
    xhr.setRequestHeader('Range', `bytes=${from}-${to}`);
    xhr.onload = () => (xhr.response && xhr.status < 400 ? resolve({ partial: xhr.status === 206, bytes: xhr.response }) : reject(new Error(`HTTP ${xhr.status}`)));
    xhr.onerror = () => reject(new Error('read failed'));
    xhr.send();
  });
}
const wavHeads = new Map(); // id de fuente -> { url, fmt } | false (no se puede leer por trozos)
async function wavHead(src) {
  if (wavHeads.has(src.id)) return wavHeads.get(src.id);
  let head = false;
  try {
    const url = await luna.gui.serveMediaFile(ID, session.sourcePath(src));
    const r = await readRange(url, 0, 65535);
    if (r.partial) { const fmt = L.parseWavHeader(new DataView(r.bytes)); if (fmt) head = { url, fmt }; }
  } catch { head = false; }
  wavHeads.set(src.id, head);
  return head;
}
/** Canales [Float32Array] de `len` muestras desde la muestra `start` del archivo (ceros fuera), o null. */
async function readSlice(src, start, len) {
  const h = await wavHead(src);
  if (!h) return null;
  const { fmt } = h, a = Math.max(0, start), b = Math.min(fmt.frames, start + len);
  const chans = Array.from({ length: fmt.channels }, () => new Float32Array(len));
  if (b <= a) return { sampleRate: fmt.sampleRate, chans };
  const r = await readRange(h.url, fmt.dataOffset + a * fmt.blockAlign, fmt.dataOffset + b * fmt.blockAlign - 1);
  if (!r.partial) { wavHeads.set(src.id, false); return null; }
  L.decodePcm(new DataView(r.bytes), fmt, chans, a - start, b - a);
  return { sampleRate: fmt.sampleRate, chans };
}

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
  // Tramos de comprobación: otras zonas fuertes de la referencia, sin pisar el tramo principal. Si el
  // retardo medido en ellos no coincide con el del principal, la medida no es de fiar.
  const checkS = Math.min(L.CHECK_SECONDS, windowS);
  const checks = L.loudWindows(refBuf.getChannelData(0).subarray(cs, ce), sr, checkS, L.CHECKS + 4)
    .filter((w) => w.start + w.length <= win.start || w.start >= win.start + win.length)
    .slice(0, L.CHECKS)
    .map((w) => ({ T0: rc.startSec + w.start / sr / rc.ratio, n: w.length, refSlice: L.monoSlice(channelsOf(refBuf), cs + w.start, w.length) }));
  const bufs = new Map(); // fuente -> AudioBuffer (cada archivo se lee una vez por grupo)
  const read = async (src) => { if (!bufs.has(src.id)) bufs.set(src.id, await readSource(src)); return bufs.get(src.id); };
  /** Clip de la pista que cubre [t0, t0 + secs) (o la mayor parte, si `part`). */
  const clipAt = (e, t0, secs, part) => {
    let best = null, bestOv = 0;
    for (const c of e.clips ?? []) {
      const ov = Math.min(c.endSec, t0 + secs) - Math.max(c.startSec, t0);
      if (ov > bestOv) { bestOv = ov; best = c; }
    }
    return best && bestOv >= secs * part ? best : null;
  };
  /** Tramo de la pista alineado con [t0, t0 + len/sr), con `margin` muestras de más a cada lado. */
  const sliceOf = (buf, c, t0, len) => {
    const fileStart = Math.round((c.au.startNs / 1e9 + (t0 - c.startSec) * c.ratio) * sr);
    return L.monoSlice(channelsOf(buf), fileStart - margin, len + 2 * margin);
  };
  /** Como sliceOf, pero leyendo del archivo solo ese trozo; si no se puede, el archivo entero (read). */
  const sliceRead = async (c, t0, len) => {
    const fileStart = Math.round((c.au.startNs / 1e9 + (t0 - c.startSec) * c.ratio) * sr);
    const part = await readSlice(c.src, fileStart - margin, len + 2 * margin).catch(() => null);
    if (part) return part.sampleRate === sr ? L.monoSlice(part.chans, 0, len + 2 * margin) : null;
    const buf = await read(c.src);
    return buf.sampleRate === sr ? sliceOf(buf, c, t0, len) : null;
  };
  for (const e of members) {
    if (e === ref) continue;
    tick(e.name);
    const best = clipAt(e, T0, n / sr, 0.5);
    if (!best) e.result = { kind: 'noAudio' };
    else if (best.stretched) e.result = { kind: 'stretched' };
    else {
      try {
        const x = await sliceRead(best, T0, n);
        if (!x) e.result = { kind: 'noAudio' };
        else {
          const r = L.bestAlignment(refSlice, x, margin, sr);
          e.result = Number.isFinite(r.corr) ? { kind: 'ok', ...r, x } : { kind: 'noSignal' };
          if (e.result.kind === 'ok' && !r.edge) {
            const measures = [{ lag: r.lag, corr: r.corr }];
            for (const k of checks) {
              const c = clipAt(e, k.T0, k.n / sr, 0.95);
              if (!c || c.stretched) continue;
              const kx = await sliceRead(c, k.T0, k.n);
              if (!kx) continue;
              const m = L.bestAlignment(k.refSlice, kx, margin, sr);
              if (!m.edge) measures.push({ lag: m.lag, corr: m.corr });
              await sleep(0);
            }
            e.result.reliability = L.reliability(measures, sr);
          }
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
    sourcesCache = sources;
    wavHeads.clear();
    await session.musical.ready();
    const tl = session.musical.timeline;
    await loadTracks();
    shiftBase.clear();
    for (const [k, v] of clipShift) shiftBase.set(k, v);
    for (const e of entries) e.clips = await audioClips(e.track, sources, tl);
    const withAudio = entries.filter((e) => e.clips.length);
    if (withAudio.length < 2) { setStatus(() => t('msgNeedTwo')); return; }
    progress = { i: 0, n: withAudio.length };
    for (const g of groups.values()) {
      const members = entries.filter((e) => e.group === g.key && e.clips.length);
      if (members.length < 2) { for (const e of entries.filter((x) => x.group === g.key)) e.result = { kind: e.clips.length ? 'alone' : 'noAudio' }; continue; }
      if (!members.some((m) => m.id === g.refId)) { g.suggest = L.suggest(members); g.refId = g.suggest?.refId ?? L.provisionalRef(members); }
      await analyzeGroup(g);
      // Si la referencia la eligió Phase Align y otro micro recibe antes el sonido, ese es mejor: repetir.
      if (!g.userRef && !g.suggest && g.analysis) { // la referencia propuesta (caja arriba, DI) se respeta
        const earlier = L.earlierRef(entries.filter((e) => e.group === g.key && e.result?.kind === 'ok' && e.id !== g.refId)
          .map((e) => ({ id: e.id, lagMs: L.samplesToMs(e.result.lagFrac, g.analysis.sr), corr: e.result.corr })));
        if (earlier) { g.refId = earlier; progress.n += members.length; await analyzeGroup(g); }
      }
      for (const e of entries) if (e.group === g.key && e.selected === undefined && e.result?.kind === 'ok' && !isRef(e)) { updateNow(e); e.selected = L.preselect({ state: stateOf(e), reliability: e.result.reliability, name: e.name, suggested: g.suggest && g.refId === g.suggest.refId ? g.suggest.picks.has(e.id) : undefined }); }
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
    offMs: effOf(e), refOffMs: effOf(ref), invert: e.invert, refInvert: ref.invert, sampleRate: an.sr,
  });
}

/** Retardo que queda ahora (ms): positivo si la pista suena tarde respecto a su referencia. */
function residualMs(e) {
  const ref = refOf(e), an = anOf(e);
  if (!an || !ref || e.result?.kind !== 'ok') return NaN;
  return L.samplesToMs(e.result.lagFrac, an.sr) + effOf(e) - effOf(ref);
}

/** Estado para pintar y para el resumen. */
function stateOf(e) {
  if (isRef(e) && e.result?.kind === 'ok') return 'ref';
  const r = e.result;
  if (!r) return 'notAnalysed';
  if (r.kind !== 'ok') return { noAudio: 'noAudio', error: 'noAudio', stretched: 'stretched', noSignal: 'noSignal', alone: 'alone', noRef: 'noAudio' }[r.kind] ?? 'noAudio';
  if (r.edge) return 'unrelated'; // desfase en el borde del rango: no fiable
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
      { const ms = entries.filter((e) => e.group === g.key); g.suggest = L.suggest(ms); g.refId = g.userRef ?? g.suggest?.refId ?? L.provisionalRef(ms); }
      store.set(`ref.${session.uid}.${g.key}`, g.userRef ?? '');
      if (g.userRef) savedRefs[g.key] = g.userRef; else delete savedRefs[g.key];
      saveWork();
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
      chk.onclick = (ev) => { ev.stopPropagation(); e.selected = chk.checked; savedSel[e.id] = e.selected; saveWork(); paintButtons(); };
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
  chk.title = !ref && L.isDistant(e.name) ? `${t('selTip')}\n${t('selTipDistant')}` : t('selTip');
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
    const rel = e.result.reliability;
    const mark = rel && rel.level !== 'sure' ? ` <b class="rel rel-${rel.level}">${rel.level === 'doubtful' ? '?' : '≈'}</b>` : '';
    num.innerHTML = `${signed(c)} <em>· ${fmt(Math.abs(res))} ms</em>${mark}`;
    const smp = Math.round(L.msToSamples(Math.abs(res), an.sr));
    const relTip = rel ? t({ sure: 'relSure', check: 'relCheck', doubtful: 'relDoubtful' }[rel.level], { n: rel.n, ms: fmt(rel.spreadMs, 3) }) : e.result.edge ? '' : t('relOne');
    num.title = [t('delayTip', { ms: fmt(Math.abs(res)), smp, sr: an.sr }), t('corrTip', { now: signed(c), best: signed(effBest(e)) }), relTip].filter(Boolean).join('\n');
  } else { num.innerHTML = '<em>–</em>'; num.title = ''; }
  const pol = row.querySelector('.pol');
  pol.textContent = e.invert ? 'Ø' : '+';
  pol.classList.toggle('inv', e.invert);
  pol.disabled = mode === 'warn' || busy || !e.invCtls.length;
  pol.title = mode === 'warn' ? t('polTipWarn') : t('polTip');
  const stEl = row.querySelector('.st');
  stEl.className = `st ${STATE_CLASS[st] ?? 'c-none'}`;
  stEl.textContent = t(STATE_TEXT[st] ?? 'stNotAnalysed');
  stEl.title = e.result?.edge ? t('edgeTip') : st === 'unrelated' ? t('unrelatedTip') : st === 'alone' ? t('grpAloneTip') : '';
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
let focusTab = store.get('tab', 'wave'); // 'wave': ondas superpuestas · 'phase': fase por frecuencia

/** Fase por bandas (debajo de la gráfica, en las dos pestañas). */
function paintBands(e, ok) {
  const bands = $('bands');
  bands.innerHTML = '';
  if (!ok) return;
  const { cs, flip } = focusSpectrum(e);
  const sr = anOf(e).sr;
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

/** Correlación que habría con la pista en `pos` ms respecto a su referencia (para ver el mando antes de soltar). */
function corrAtPos(e, pos) {
  const ref = refOf(e), an = anOf(e);
  if (!an || !ref || e.result?.kind !== 'ok') return NaN;
  return L.currentCorrelation((lag) => L.pearsonAt(an.refSlice, e.result.x, an.margin, lag, an.n), {
    offMs: effOf(ref) + pos, refOffMs: effOf(ref), invert: e.invert, refInvert: ref.invert, sampleRate: an.sr,
  });
}

/**
 * Las dos ondas superpuestas alrededor del golpe más fuerte de la referencia: la referencia en ámbar y la pista
 * en verde, tal como suenan ahora (con el mando, la polaridad y lo movido). Al alinear, se montan una sobre otra.
 */
function waveSvg(e, W, H) {
  const ref = refOf(e), an = anOf(e);
  const sr = an.sr, r = an.refSlice, x = e.result.x, m = an.margin;
  if (e._peak?.an !== an) { let p = 0, v = 0; for (let i = 0; i < r.length; i++) { const a = Math.abs(r[i]); if (a > v) { v = a; p = i; } } e._peak = { an, p }; }
  const pos = shownPos != null && e.id === focusId && manualTarget() ? shownPos : positionOf(e);
  const lag = -Math.round(L.msToSamples(pos, sr));
  const spanMs = Math.max(3, Math.min(20, 1.4 * Math.abs(L.samplesToMs(e.result.lagFrac, sr)) + 2)); // ventana a cada lado
  const h = Math.round(L.msToSamples(spanMs, sr));
  const c = Math.max(h, Math.min(r.length - h - 1, e._peak.p));
  const flip = e.invert !== ref.invert ? -1 : 1;
  const get = (k) => { const j = m + k + lag; return j >= 0 && j < x.length ? x[j] * flip : 0; };
  let pr = 1e-9, pt = 1e-9;
  for (let k = c - h; k <= c + h; k++) { pr = Math.max(pr, Math.abs(r[k])); pt = Math.max(pt, Math.abs(get(k))); }
  const line = (f, peak) => {
    let d = '';
    const step = Math.max(1, Math.floor((2 * h) / W));
    for (let k = c - h, n = 0; k <= c + h; k += step, n++) d += `${n ? 'L' : 'M'}${(((k - c + h) / (2 * h)) * W).toFixed(1)} ${(H / 2 - (f(k) / peak) * (H / 2 - 6)).toFixed(1)} `;
    return d;
  };
  return `<line x1="0" y1="${H / 2}" x2="${W}" y2="${H / 2}" stroke="#3a3a40" stroke-width="1"/>`
    + `<line x1="${W / 2}" y1="0" x2="${W / 2}" y2="${H}" stroke="#2c2c31" stroke-width="1" stroke-dasharray="2 3"/>`
    + `<path d="${line((k) => r[k], pr)}" fill="none" stroke="#e0a040" stroke-width="1.6" stroke-linejoin="round" opacity=".95"/>`
    + `<path d="${line(get, pt)}" fill="none" stroke="#5fbf8a" stroke-width="1.6" stroke-linejoin="round" opacity=".85"/>`
    + `<text x="2" y="${H - 3}" fill="#8a8a8e" font-size="9">−${fmt(spanMs, 1)} ms</text><text x="${W - 2}" y="${H - 3}" fill="#8a8a8e" font-size="9" text-anchor="end">+${fmt(spanMs, 1)} ms</text>`;
}

// ---------- Tutorial: pasos en orden de uso, iluminando cada zona ----------
const TOUR = [
  ['#modes'],
  ['#views', '#method'],
  ['#range', '#window', '#tol', '#speed'],
  ['#analyze'],
  ['.ghead select'],
  ['#rows'],
  ['#gval', '#summary', '.curve', '#bands'],
  ['#manual'],
  ['#undo', '#apply'],
  ['#lowBtn'],
];
let tourAt = -1;

function startTour() { tourAt = 0; $('tour').hidden = false; paintTour(); }
function endTour() { tourAt = -1; $('tour').hidden = true; store.set('tourSeen', true); }

function paintTour() {
  if (tourAt < 0) return;
  const n = TOUR.length;
  $('tStep').textContent = t('tourStep', { i: tourAt + 1, n });
  $('tTitle').textContent = t(`tour${tourAt + 1}T`);
  $('tBody').textContent = t(`tour${tourAt + 1}B`);
  $('tPrev').disabled = tourAt === 0;
  $('tNext').textContent = t(tourAt === n - 1 ? 'tourDone' : 'tourNext');
  // Zona: la unión de los elementos del paso (las listas, con su etiqueta).
  let els = TOUR[tourAt].map((q) => document.querySelector(q)).filter(Boolean).map((el) => (el.tagName === 'SELECT' && el.closest('label')) || el);
  if (!els.length) els = [$('rows')];
  const rs = els.map((el) => el.getBoundingClientRect()).filter((r) => r.width && r.height);
  const pad = 5;
  const u = { left: Math.min(...rs.map((r) => r.left)) - pad, top: Math.min(...rs.map((r) => r.top)) - pad, right: Math.max(...rs.map((r) => r.right)) + pad, bottom: Math.max(...rs.map((r) => r.bottom)) + pad };
  u.top = Math.max(2, u.top); u.left = Math.max(2, u.left); u.right = Math.min(innerWidth - 2, u.right); u.bottom = Math.min(innerHeight - 2, u.bottom);
  Object.assign($('tourHole').style, { left: `${u.left}px`, top: `${u.top}px`, width: `${u.right - u.left}px`, height: `${u.bottom - u.top}px` });
  // Tarjeta: debajo, encima, a un lado o en el centro, según quepa.
  const card = $('tourCard');
  const cw = card.offsetWidth, ch = card.offsetHeight, gap = 12;
  let x, y;
  if (u.bottom + gap + ch < innerHeight - 6) { y = u.bottom + gap; x = u.left; }
  else if (u.top - gap - ch > 6) { y = u.top - gap - ch; x = u.left; }
  else if (u.right + gap + cw < innerWidth - 6) { x = u.right + gap; y = u.top; }
  else if (u.left - gap - cw > 6) { x = u.left - gap - cw; y = u.top; }
  else { x = (innerWidth - cw) / 2; y = (innerHeight - ch) / 2; }
  card.style.left = `${Math.max(6, Math.min(innerWidth - cw - 6, x))}px`;
  card.style.top = `${Math.max(6, Math.min(innerHeight - ch - 6, y))}px`;
}

function initTour() {
  $('help').onclick = startTour;
  $('tClose').onclick = endTour;
  $('tPrev').onclick = () => { if (tourAt > 0) { tourAt--; paintTour(); } };
  $('tNext').onclick = () => { if (tourAt < TOUR.length - 1) { tourAt++; paintTour(); } else endTour(); };
  addEventListener('keydown', (ev) => {
    if (tourAt < 0) return;
    if (ev.key === 'Escape') endTour();
    else if (ev.key === 'ArrowRight') $('tNext').click();
    else if (ev.key === 'ArrowLeft') $('tPrev').click();
  });
  addEventListener('resize', paintTour);
  I18N.onChange(paintTour);
}


// ---------- Graves en mono: bombo + bajo (o dos micros/capas de graves) ----------
// Primero escuchar los graves juntos en mono, probar la polaridad y mover
// unos ms; después decidir quién manda y, si hace falta, sidechain. Aquí: se mide el primer paso y se dice si
// moviendo/invirtiendo B se arregla o si no hay un punto fijo (notas distintas en cada golpe).
const LOW_WINDOW_S = 30;
let low = null; // { aId, bId, r, v, sr, secs }
const lowPair = () => ({ A: byId($('lowA').value), B: byId($('lowB').value) });
function lowNow(A, B) {
  readTrackState(A); readTrackState(B);
  return { nowMs: B.offMs - A.offMs, nowInv: A.invert !== B.invert, minMs: method === 'clips' ? -Infinity : -A.offMs };
}
async function openLow() {
  if (busy || !session) return;
  if (!entries.length) { try { await loadTracks(); } catch (err) { setStatus(() => t('msgError', { msg: err.code ?? err.message })); return; } }
  const rank = (e, role) => (L.role(e.name) === role ? L.refPriority(e.name) : 99);
  const pick = (role, not) => entries.filter((e) => e.id !== not).reduce((a, e) => (!a || rank(e, role) < rank(a, role) ? e : a), null);
  const opts = (sel, id) => { sel.replaceChildren(...entries.map((e) => { const o = document.createElement('option'); o.value = e.id; o.textContent = e.name; return o; })); if (id) sel.value = id; };
  const a = byId(low?.aId) ?? pick('roleKick'), b = byId(low?.bId) ?? pick('roleBass', a?.id);
  opts($('lowA'), a?.id); opts($('lowB'), b?.id);
  if (!low || low.aId !== a?.id || low.bId !== b?.id) low = { aId: a?.id, bId: b?.id, r: null, v: null };
  paintLow();
  $('low').showModal();
}
async function lowAnalyze() {
  const { A, B } = lowPair();
  low = { aId: A?.id, bId: B?.id, r: null, v: null };
  if (!A || !B || A === B) { low.msg = t('lowSame'); paintLow(); return; }
  if (busy) return;
  busy = true; $('lowGo').disabled = true; low.msg = t('lowReading', { a: A.name, b: B.name }); paintLow();
  try {
    await session.playlists.load();
    const sources = await session.loadSources();
    await session.musical.ready();
    const tl = session.musical.timeline;
    const ca = (await audioClips(A.track, sources, tl)).filter((c) => !c.stretched), cb = (await audioClips(B.track, sources, tl)).filter((c) => !c.stretched);
    let best = null; // el par de clips que más tiempo suena a la vez
    for (const x of ca) for (const y of cb) { const ov = Math.min(x.endSec, y.endSec) - Math.max(x.startSec, y.startSec); if (ov > (best?.ov ?? 2)) best = { x, y, ov }; }
    if (!best) { low.msg = t('lowNoOverlap', { a: A.name, b: B.name }); return; }
    const bufA = await readSource(best.x.src), bufB = await readSource(best.y.src), sr = bufA.sampleRate;
    if (bufB.sampleRate !== sr) { low.msg = t('lowSr'); return; }
    const T0 = Math.max(best.x.startSec, best.y.startSec), T1 = Math.min(best.x.endSec, best.y.endSec);
    const at = (c, T) => Math.round((c.au.startNs / 1e9 + (T - c.startSec) * c.ratio) * sr);
    const whole = L.monoSlice(channelsOf(bufA), at(best.x, T0), Math.round((T1 - T0) * sr));
    const win = L.loudestWindow(whole, sr, LOW_WINDOW_S), Tw = T0 + win.start / sr;
    const a = whole.slice(win.start, win.start + win.length), b = L.monoSlice(channelsOf(bufB), at(best.y, Tw), win.length);
    low.r = L.lowEnd(a, b, sr); low.sr = sr; low.secs = win.length / sr; low.t0 = Tw;
    low.v = L.lowVerdict(low.r, lowNow(A, B)); low.msg = '';
  } catch (err) {
    low.msg = t('msgError', { msg: err.code ?? err.message });
  } finally {
    busy = false; $('lowGo').disabled = false; paintLow(); paintButtons();
  }
}
/** Tras un cambio de retardo o polaridad (de Phase Align o de LUNA): mismo audio, otra posición. */
function lowRefresh() {
  if (!low?.r || !$('low').open) return;
  const A = byId(low.aId), B = byId(low.bId);
  if (A && B) { low.v = L.lowVerdict(low.r, lowNow(A, B)); paintLow(); }
}
/** Lo que haría «Aplicar»: polaridad de B y cuánto se mueve (ms, positivo = más tarde). */
function lowChange(v) { return { inv: v.best.inv !== v.now.inv, ms: v.best.ms - v.now.ms }; }
function lowWhat(B, c) {
  const parts = [];
  if (c.inv) parts.push(t('lowDoInv', { b: B.name }));
  if (Math.abs(c.ms) >= 0.05) parts.push(t(`${c.ms > 0 ? 'lowDoLater' : 'lowDoEarlier'}${parts.length ? '2' : ''}`, { b: B.name, ms: fmt(Math.abs(c.ms), 2) }));
  return parts.join(' + ');
}
async function lowApply() {
  const A = byId(low?.aId), B = byId(low?.bId), v = low?.v;
  if (!A || !B || v?.kind !== 'fix' || busy) return;
  if (mode === 'warn') { low.msg = t('msgWarnMode'); paintLow(); return; }
  const c = lowChange(v);
  busy = true;
  undoStack.push(snapshot([B.id]));
  try {
    await tx(() => setTrack(B, effOf(B) + c.ms, c.inv ? !B.invert : B.invert));
    setStatus(() => t('lowApplied', { what: lowWhat(B, c) }));
  } catch (err) {
    low.msg = t('msgError', { msg: err.code ?? err.message });
  } finally {
    busy = false;
    low.v = L.lowVerdict(low.r, lowNow(A, B));
    paintLow(); paintAll();
  }
}
function paintLow() {
  if (!low) return;
  const A = byId(low.aId), B = byId(low.bId), v = low.v, r = low.r, an = A?.name ?? '–', bn = B?.name ?? '–';
  const sdb = (x) => `${x > 0 ? '+' : x < 0 ? '−' : ''}${fmt(Math.abs(x), 1)}`;
  $('lowCurveT').textContent = t('lowCurve', { b: bn }); $('lowAxL').textContent = '−10 ms'; $('lowAxM').textContent = t('lowAxis', { b: bn }); $('lowAxR').textContent = '+10 ms';
  const vd = $('lowVerdict'), cls = { fix: 'c-partial', earlier: 'c-partial', aligned: 'c-inPhase', varies: 'c-outOfPhase' }[v?.kind] ?? 'c-none';
  vd.className = `lowv ${cls}`;
  if (low.msg || !v) vd.textContent = low.msg || t('lowPress');
  else if (v.kind === 'fix') vd.textContent = t('lowV_fix', { what: lowWhat(B, lowChange(v)), db: sdb(v.best.db - v.now.db) });
  else if (v.kind === 'earlier') vd.textContent = t('lowV_earlier', { b: bn, a: an, ms: fmt(Math.abs(v.free.ms - v.now.ms), 2), db: sdb(v.free.db - v.now.db) });
  else if (v.kind === 'aligned') vd.textContent = t('lowV_aligned', { db: sdb(v.now.db) });
  else vd.textContent = t(`lowV_${v.kind}`, { a: an, b: bn });
  $('lowAdvice').textContent = v && !low.msg ? `${t({ fix: 'lowAdv_fix', earlier: 'lowAdv_earlier', aligned: 'lowAdv_aligned', varies: 'lowAdv_varies' }[v.kind] ?? 'lowAdv_none', { a: an, b: bn })}${v.kind === 'fix' && mode === 'warn' ? ` ${t('msgWarnMode')}` : ''}` : '';
  const ap = $('lowApply'); ap.textContent = t('lowApply', { b: bn }); ap.disabled = v?.kind !== 'fix' || busy || mode === 'warn'; ap.title = mode === 'warn' ? t('msgWarnMode') : '';
  // Curva: ganancia (dB) frente al desplazamiento de B.
  const W = 400, H = 130, Y = (db) => (H * (4.5 - Math.max(-9, Math.min(4.5, db)))) / 13.5, svg = $('lowCurve'), hs = $('lowHits');
  svg.innerHTML = ''; hs.innerHTML = '';
  const mk = (el, tag, at) => { const n = document.createElementNS('http://www.w3.org/2000/svg', tag); for (const [k, x] of Object.entries(at)) n.setAttribute(k, x); el.appendChild(n); return n; };
  for (const db of [3, 0, -3, -6]) { mk(svg, 'line', { x1: 0, x2: W, y1: Y(db), y2: Y(db), stroke: db === 0 ? '#55555b' : '#26262a', 'stroke-width': 1, 'vector-effect': 'non-scaling-stroke' }); mk(svg, 'text', { x: 3, y: Y(db) - 2, fill: '#5a5a60', 'font-size': 9 }).textContent = `${db > 0 ? '+' : ''}${db} dB`; }
  $('lowHitsT').textContent = r && v?.n ? t(v.cancel ? 'lowHits' : 'lowHitsNone', { n: v.n, c: v.cancel, s: Math.round(low.secs), w: sdb(v.worst) }) : t('lowHitsEmpty');
  $('lowHitsL').textContent = ''; $('lowHitsR').textContent = '';
  if (!r?.ms.length || !v?.now) return;
  const X = (m) => ((m - r.ms[0]) / (r.ms.at(-1) - r.ms[0])) * W;
  const minMs = lowNow(A, B).minMs; // con retardos, B no puede ir antes de A: esa zona, sombreada
  if (minMs > r.ms[0]) mk(svg, 'rect', { x: 0, y: 0, width: X(Math.min(minMs, r.ms.at(-1))), height: H, fill: 'rgba(255,255,255,.05)' });
  mk(svg, 'line', { x1: X(0), x2: X(0), y1: 0, y2: H, stroke: '#333338', 'stroke-dasharray': '2 3', 'vector-effect': 'non-scaling-stroke' });
  for (const [arr, col] of [[r.inv, '#d9645a'], [r.norm, '#5fbf8a']]) mk(svg, 'polyline', { points: arr.map((db, i) => `${X(r.ms[i]).toFixed(1)},${Y(db).toFixed(1)}`).join(' '), fill: 'none', stroke: col, 'stroke-width': 2, 'vector-effect': 'non-scaling-stroke' });
  mk(svg, 'line', { x1: X(v.now.ms), x2: X(v.now.ms), y1: 0, y2: H, stroke: '#e8e8ea', 'stroke-width': 1, 'vector-effect': 'non-scaling-stroke' });
  mk(svg, 'circle', { cx: X(v.now.ms), cy: Y(v.now.db), r: 4.5, fill: '#e8e8ea' });
  if (v.kind === 'fix' || v.kind === 'earlier') { const q = v.kind === 'fix' ? v.best : v.free; mk(svg, 'circle', { cx: X(q.ms), cy: Y(q.db), r: 5, fill: '#e0a040', stroke: '#121213', 'stroke-width': 1.5 }); }
  // Golpe a golpe (como suenan ahora): barra hacia arriba si suman, hacia abajo si se restan.
  const hits = r.hitsAt(v.now.ms, v.now.inv), Yh = Y, bw = Math.max(2, Math.min(9, (W / Math.max(1, hits.length)) * 0.6));
  for (const db of [3, 0, -3, -6]) { mk(hs, 'line', { x1: 0, x2: W, y1: Yh(db), y2: Yh(db), stroke: db === 0 ? '#55555b' : '#26262a', 'stroke-width': 1, 'vector-effect': 'non-scaling-stroke' }); mk(hs, 'text', { x: 3, y: Yh(db) - 2, fill: '#5a5a60', 'font-size': 9 }).textContent = `${db > 0 ? '+' : ''}${db} dB`; }
  hits.forEach((h, i) => { const x = ((i + 0.5) / hits.length) * W, y0 = Yh(0), y1 = Yh(h.db), col = h.db < -1 ? '#d9645a' : h.db > 0.3 ? '#5fbf8a' : '#8a8a8e'; mk(hs, 'rect', { x: x - bw / 2, y: Math.min(y0, y1), width: bw, height: Math.max(1, Math.abs(y1 - y0)), fill: col, rx: 1 }).appendChild(document.createElementNS('http://www.w3.org/2000/svg', 'title')).textContent = `${mmss(low.t0 + h.t)} · ${sdb(h.db)} dB`; });
  $('lowHitsL').textContent = mmss(low.t0); $('lowHitsR').textContent = mmss(low.t0 + low.secs);
}
const mmss = (s) => { const q = Math.max(0, Math.round(s)); return `${Math.floor(q / 60)}:${String(q % 60).padStart(2, '0')}`; };
function initLow() {
  $('lowBtn').onclick = openLow;
  $('lowGo').onclick = lowAnalyze;
  $('lowApply').onclick = lowApply;
  $('lowClose').onclick = () => $('low').close();
  for (const id of ['lowA', 'lowB']) $(id).onchange = () => { low = { aId: $('lowA').value, bId: $('lowB').value, r: null, v: null }; paintLow(); };
  I18N.onChange(paintLow);
}

/** Aviso antes de pasar a «Mover clips». */
function confirmClips() {
  const dlg = $('confClips');
  return new Promise((resolve) => {
    $('clipsOk').onclick = () => { dlg.close(); resolve(true); };
    $('clipsCancel').onclick = () => { dlg.close(); resolve(false); };
    dlg.oncancel = () => resolve(false);
    dlg.showModal();
  });
}
function focusSpectrum(e) {
  const ref = refOf(e), an = anOf(e);
  const lag = Math.round(L.msToSamples(effOf(ref) - effOf(e), an.sr));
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
  for (const b of $('ctabs').querySelectorAll('button')) b.classList.toggle('on', b.dataset.tab === focusTab);
  $('curveTitle').textContent = !ok ? t('curveNone') : focusTab === 'wave' ? t('waveTitle', { track: e.name, ref: refOf(e).name }) : t('curveTitle', { track: e.name });
  const W = 280, H = 70;
  if (focusTab === 'wave') { svg.innerHTML = ok ? waveSvg(e, W, H) : ''; paintBands(e, ok); return; }
  const xOf = (hz) => (Math.log10(hz / 20) / 3) * W;
  const yOf = (deg) => H / 2 - (deg / 180) * (H / 2 - 4);
  const tolY = Math.abs(yOf(tolerance) - yOf(0));
  let html = `<rect x="0" y="${(H / 2 - tolY).toFixed(1)}" width="${W}" height="${(2 * tolY).toFixed(1)}" fill="rgba(95,191,138,.13)"/>`
    + `<line x1="0" y1="${H / 2}" x2="${W}" y2="${H / 2}" stroke="#3a3a40" stroke-width="1"/>`
    + ['20 Hz', '1 kHz', '20 kHz'].map((lab, i) => `<text x="${[2, xOf(1000), W - 2][i]}" y="${H - 3}" fill="#8a8a8e" font-size="9" text-anchor="${['start', 'middle', 'end'][i]}">${lab}</text>`).join('');
  paintBands(e, ok);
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
  }
  svg.innerHTML = html;
}

// ---------- Botones, modos y ajustes ----------
function planFor(g) {
  const an = g.analysis;
  if (!an) return [];
  return L.alignmentPlan(entries.filter((e) => e.group === g.key).map((e) => ({
    id: e.id, isRef: e.id === g.refId, selected: e.selected === true, analysed: e.result?.kind === 'ok',
    lagMs: e.result?.kind === 'ok' ? L.samplesToMs(e.result.lag, an.sr) : 0, corr: e.result?.corr, edge: e.result?.edge, offMs: effOf(e), invert: e.invert,
  })), { allowNegative: method === 'clips' });
}

const selectedFixable = () => entries.filter((e) => !isRef(e) && e.selected === true && e.result?.kind === 'ok' && stateOf(e) !== 'unrelated');

function paintButtons() {
  const sel = selectedFixable().length;
  $('apply').textContent = t('apply', { n: sel });
  $('apply').disabled = busy || mode === 'warn' || !sel;
  $('undo').disabled = busy || !undoStack.length;
  const abOk = !!lastApply && (undoNow() === lastApply.afterUid || undoNow() === lastApply.beforeUid);
  $('ab').hidden = !abOk;
  for (const b of $('ab').querySelectorAll('button')) { b.classList.toggle('on', abOk && b.dataset.ab === lastApply.at); b.disabled = busy; b.title = t('abTip'); }
  saveWork();
  $('analyze').disabled = busy || !session || !entries.length;
  $('lowBtn').disabled = busy || !session;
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
  fill($('method'), [['delay', t('methodDelay')], ['clips', t('methodClips')]], method);
  $('method').title = t('methodTip');
  $('range').title = t('rangeTip');
  $('window').title = t('windowTip');
  $('tol').title = t('tolTip');
  $('speed').title = t('speedTip');
}

// ---------- Corrección manual (como un IBP: retardo a mano, con la correlación en directo) ----------
let manualKey = '';
const COARSE_MS = 30;
const dialSvg = (angle, color, ticks, from = -135, neve = false) => {
  const r = (deg, rad) => { const q = ((deg - 90) * Math.PI) / 180; return [32 + rad * Math.cos(q), 32 + rad * Math.sin(q)]; };
  let marks = '';
  for (let i = 0; i <= ticks; i++) { const a = -135 + (270 * i) / ticks; const [x1, y1] = r(a, 29); const [x2, y2] = r(a, i % (ticks / 2) === 0 ? 24.5 : 26.5); marks += `<line x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}" stroke="#55555b" stroke-width="1.2"/>`; }
  const lo = Math.min(from, angle), hi = Math.max(from, angle);
  const [x1, y1] = r(lo, 29), [x2, y2] = r(hi, 29);
  return marks
    + `<path d="M${x1.toFixed(1)} ${y1.toFixed(1)} A29 29 0 ${hi - lo > 180 ? 1 : 0} 1 ${x2.toFixed(1)} ${y2.toFixed(1)}" fill="none" stroke="${color}" stroke-width="2.6" stroke-linecap="round" opacity=".9"/>`
    + (neve
      // Estilo consola británica: faldón gris, tapa granate con brillo y raya crema.
      ? `<defs><radialGradient id="nvSkirt" cx="40%" cy="35%" r="70%"><stop offset="0" stop-color="#8d8d93"/><stop offset=".55" stop-color="#4b4b51"/><stop offset="1" stop-color="#26262a"/></radialGradient>`
        + `<radialGradient id="nvCap" cx="38%" cy="30%" r="75%"><stop offset="0" stop-color="#c2485a"/><stop offset=".45" stop-color="#8c1f2e"/><stop offset="1" stop-color="#4e0f18"/></radialGradient></defs>`
        + `<circle cx="32" cy="32" r="22" fill="url(#nvSkirt)" stroke="#0a0a0b" stroke-width="1.2"/>`
        + `<circle cx="32" cy="32" r="16" fill="url(#nvCap)" stroke="#2a070c" stroke-width="1"/>`
        + `<ellipse cx="28" cy="25.5" rx="7" ry="3.6" fill="#fff" opacity=".18"/>`
        + `<line x1="${r(angle, 4)[0].toFixed(1)}" y1="${r(angle, 4)[1].toFixed(1)}" x2="${r(angle, 21)[0].toFixed(1)}" y2="${r(angle, 21)[1].toFixed(1)}" stroke="#f3ead8" stroke-width="2.6" stroke-linecap="round"/>`
      : `<circle cx="32" cy="32" r="21" fill="#202024" stroke="#0a0a0b" stroke-width="1.5"/><circle cx="32" cy="32" r="17" fill="#2a2a2f"/>`
        + `<line x1="${r(angle, 6)[0].toFixed(1)}" y1="${r(angle, 6)[1].toFixed(1)}" x2="${r(angle, 19)[0].toFixed(1)}" y2="${r(angle, 19)[1].toFixed(1)}" stroke="${color}" stroke-width="3" stroke-linecap="round"/>`);
};

/** ¿Se puede mover a mano la pista seleccionada? */
function manualTarget() {
  const e = byId(focusId);
  if (!e || !e.offCtl || mode === 'warn' || busy || isRef(e) || !refOf(e)?.offCtl || e.result?.kind !== 'ok') return null;
  return e;
}

/** Posición actual de la pista respecto a su referencia (ms, positivo = más tarde). */
const positionOf = (e) => effOf(e) - effOf(refOf(e));
const groupTracks = (e) => entries.filter((x) => x.group === e.group && x.offCtl).map((x) => ({ id: x.id, offMs: effOf(x) }));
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
  paintFocus();
  if (record) undoStack.push(snapshot(groupTracks(e).map((t) => t.id)));
  wantPos = { e, pos };
  if (applying) return;
  applying = true;
  try {
    while (wantPos) {
      const { e: te, pos: tp } = wantPos;
      wantPos = null;
      // Con «Mover clips» solo se mueve esta pista (puede ir antes o después); con retardo, el grupo si hace falta adelantar.
      const plan = method === 'clips' ? [{ id: te.id, offMs: effOf(refOf(te)) + tp }] : L.positionPlan(groupTracks(te), te.id, refOf(te).id, tp);
      if (!plan.length) continue;
      await tx(async () => { for (const p of plan) { const x = byId(p.id); await setTrack(x, p.offMs, x.invert); } });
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
    if (method === 'clips') { // mover clips en cada píxel sería lentísimo: se ve y se oye al soltar
      const P = L.POSITION_MS;
      shownPos = snapMs(Math.max(-P, Math.min(P, pos)), srOf(drag.e));
      paintManual();
      paintFocus();
      return;
    }
    setPosition(drag.e, pos, { record: !drag.snapTaken });
    drag.snapTaken = true;
  });
  const end = () => {
    if (!drag) return;
    const d = drag;
    drag = null;
    if (method === 'clips' && shownPos != null && Math.abs(shownPos - positionOf(d.e)) > 1e-4) { setPosition(d.e, shownPos); return; }
    if (!applying) { shownPos = null; paintAll(); }
  };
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
  $('mPos').querySelector('svg').innerHTML = dialSvg((Math.max(-P, Math.min(P, pos)) / P) * 135, '#e0a040', 6, 0, true);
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
    const cNow = shownPos != null && tgt ? corrAtPos(e, shownPos) : e.corrNow;
    corrEl.textContent = signed(cNow);
    corrEl.className = STATE_CLASS[L.alignState(effBest(e), cNow)] ?? 'c-none';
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
  else if (ok && !isRef(e) && e.result.edge) hint = t('edgeTip');
  else if (ok && !isRef(e) && Math.abs(effBest(e)) < L.UNRELATED) hint = t('unrelatedTip');
  else if (tgt && method === 'clips') hint = t('manClipsTip');
  else if (tgt && pos < -1e-4) hint = t('manAdvance', { ref: ref?.name ?? '—' });
  else if (tgt) hint = t('manTip');
  $('mHint').textContent = hint;
  $('mHint').title = hint;
  $('mBest').disabled = !ok || isRef(e) || !tgt || e.result.edge || Math.abs(effBest(e)) < L.UNRELATED;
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
    lagMs: x.result?.kind === 'ok' ? L.samplesToMs(x.result.lag, an.sr) : 0, corr: x.result?.corr, edge: x.result?.edge, offMs: effOf(x), invert: x.invert,
  })), { allowNegative: method === 'clips' });
  if (!plan.length) { setStatus(() => t('msgNothing')); return; }
  if (plan.length > 1 && !(await confirmPlan([{ g, plan }]))) return; // también mueve otras pistas: confirmar
  undoStack.push(snapshot(plan.map((p) => p.id)));
  try {
    await tx(async () => { for (const p of plan) await setTrack(byId(p.id), p.offMs, p.invert); });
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
  for (const x of entries) updateNow(x); // con «Mover clips» LUNA no avisa de nada: se recalcula aquí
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

/** Lleva la pista a la posición efectiva `eff` (ms) con el método elegido, y pone la polaridad. */
async function setTrack(e, eff, invert) {
  const d = eff - effOf(e);
  if (Math.abs(d) > 1e-4) {
    if (method === 'clips') await moveClips(e, d);
    else await setDelay(e, Math.max(0, eff - shiftOf(e)));
  }
  await setInvert(e, invert);
}

async function setDelay(e, ms) {
  ms = Math.round(ms * 10000) / 10000;
  if (e.offCtl && Math.abs((e.offCtl.real.value ?? 0) - ms) > 1e-4) await e.offCtl.real.set(ms);
  e.offMs = ms;
}
async function setInvert(e, invert) {
  for (const c of e.invCtls) if ((c.real.value === true) !== invert) await c.real.set(invert);
  e.invert = invert;
}

/** Vuelve exactamente al estado guardado: retardo, clips y polaridad. */
async function restoreTrack(e, s) {
  await setDelay(e, s.offMs);
  const d = s.shift - (clipShift.get(e.id) ?? 0);
  if (Math.abs(d) > 1e-4) await moveClips(e, d);
  await setInvert(e, s.invert);
}

/**
 * Desplaza `ms` (positivo = más tarde, redondeado a muestras) el audio de TODOS los clips de la pista en
 * su lista de reproducción activa, clip a clip (L.clipPlan): si el archivo tiene audio de sobra en ese
 * lado, se desliza el audio DENTRO del clip y sus bordes (cortes, fundidos) no se mueven; si no, se mueve
 * el clip; el que no cabe antes del inicio de la sesión se recorta por el final y se desliza. Todo con
 * comandos directos de LUNA, sin esperar a cada uno, para que quepa en UNA transacción (un paso de
 * deshacer, ⌘Z): las órdenes del SDK que esperan a ver el cambio no responden dentro de una (27-12-2026).
 */
let sourcesCache = null;
async function moveClips(e, ms) {
  const sr = srOf(e);
  ms = (Math.round(L.msToSamples(ms, sr)) / sr) * 1000;
  if (!ms) return;
  const lane = session.playlistFor(e.track);
  if (!lane) throw Object.assign(new Error(t('msgNoClips')), { quiet: true });
  await lane.clips.load();
  await session.musical.ready();
  const tl = session.musical.timeline;
  sourcesCache ??= await session.loadSources();
  let clips = lane.clips.items.filter((c) => Number.isFinite(c.start.value) && Number.isFinite(c.stop.value)).sort((a, b) => a.start.value - b.start.value);
  // Un clip que está entero encima de otro se mueve con él (LUNA mueve todo el tramo).
  clips = clips.filter((c) => !clips.some((o) => o !== c && o.start.value <= c.start.value && o.stop.value >= c.stop.value && (o.start.value < c.start.value || o.stop.value > c.stop.value)));
  if (!clips.length) throw Object.assign(new Error(t('msgNoClips')), { quiet: true });
  const lenOf = (c) => { const src = sourcesCache?.items?.find?.((x) => x.id === c.sourceUid?.value) ?? null; return Number(src?.length?.value ?? Infinity); };
  const info = clips.map((c) => ({ id: c.id, startSec: tl.seconds(c.start.value), stopSec: tl.seconds(c.stop.value), srcStartNs: c.sourceStart?.value ?? 0, srcStopNs: c.sourceStop?.value ?? Infinity, srcLenNs: lenOf(c), slipped: slipped.get(c.id) }));
  for (const c of info) if (!(c.startSec + ms / 1000 >= -1e-9) && !(c.srcLenNs - c.srcStopNs >= Math.abs(ms) * 1e6) && c.stopSec - c.startSec <= Math.abs(ms) / 1000 + 0.001) throw Object.assign(new Error(t('msgClipShort')), { quiet: true });
  const plan = L.clipPlan(info, ms);
  const byClip = new Map(clips.map((c) => [c.id, c]));
  const cmd = (name, body) => luna.raw.post(`/sessions/${session.uid}/contexts/main/commands/${name}`, { session_uid: session.uid, ...body });
  const rateOf = async (c) => { try { const r = await luna.raw.post(`/sessions/${session.uid}/get_clip_info`, { session_uid: session.uid, clip_uid: c.id }); return r?.sample_rate || sr; } catch { return sr; } };
  const slip = async (c, msx) => { // positivo = el audio suena más tarde dentro del clip
    const samples = Math.round((Math.abs(msx) / 1000) * (await rateOf(c)));
    if (!samples) return;
    await session.context.select({ focus: 'timeline', startTick: c.start.value, stopTick: c.stop.value, trackUids: [e.track.id] });
    await cmd('nudge', { nudge_settings: JSON.stringify({ mode: 'samples', samples, operation: msx > 0 ? 'content_right' : 'content_left' }) });
  };
  const trim = (c, start, stop) => cmd('trim_clip', { clip_uid: c.id, start, stop });
  for (const p of plan) {
    const c = byClip.get(p.id), i = info.find((x) => x.id === p.id);
    if (p.op === 'slip') await slip(c, p.ms);
    else if (p.op === 'move') await cmd('move_clips', { context_type: 'main', playlist_uid: [lane.id], start: c.start.value, stop: c.stop.value, location: Math.max(0, Math.round(tl.tickAtSeconds(p.toSec))) });
    else if (p.op === 'trimSlip') {
      const back = -p.ms;
      await trim(c, c.start.value, Math.round(tl.tickAtSeconds(i.stopSec - back / 1000)));
      await slip(c, -back);
      const prev = slipped.get(c.id);
      slipped.set(c.id, { ms: (prev?.ms ?? 0) + back, stopTick: prev?.stopTick ?? c.stop.value });
    } else if (p.op === 'slipBack') {
      const prev = slipped.get(c.id);
      await slip(c, p.ms);
      const to = Math.min(Math.round(tl.tickAtSeconds(i.stopSec + p.ms / 1000)), prev.stopTick ?? Infinity);
      if (to > c.stop.value) await trim(c, c.start.value, to);
      const left = prev.ms - p.ms;
      if (left > 1e-6) slipped.set(c.id, { ...prev, ms: left }); else slipped.delete(c.id);
    }
  }
  clipShift.set(e.id, (clipShift.get(e.id) ?? 0) + ms);
}

/** Confirma con la lista de cambios (por grupo). Resuelve true si el usuario acepta. */
function confirmPlan(plans) {
  const shifts = [];
  const ul = $('confList');
  ul.innerHTML = '';
  for (const { g, plan } of plans) {
    const ref = byId(g.refId);
    const refCh = plan.find((p) => p.id === g.refId);
    if (refCh && refCh.offMs - effOf(ref) > 0) shifts.push(t('confShiftGroup', { bus: g.name ?? t('noBus'), ms: fmt(refCh.offMs - effOf(ref)) }));
    const h = document.createElement('li');
    h.className = 'grp';
    h.textContent = g.name ?? t('noBus');
    ul.appendChild(h);
    for (const p of plan) {
      const e = byId(p.id);
      const li = document.createElement('li');
      li.textContent = t('confRow', { track: e.name, from: fmt(effOf(e)), to: fmt(p.offMs), pol: t(p.invert ? 'polInverted' : 'polNormal') });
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

const snapshot = (ids) => ids.map((id) => { const e = byId(id); return { id, offMs: e.offMs, shift: clipShift.get(id) ?? 0, invert: e.invert }; });
/** Pone las cuentas de Phase Align como en `snap` (tras un deshacer o rehacer de LUNA, que ya repone la sesión). */
function applySnap(snap, sl) {
  for (const x of snap) { const e = byId(x.id); if (!e) continue; e.offMs = x.offMs; e.invert = x.invert; clipShift.set(x.id, x.shift); }
  slipped.clear(); for (const [k, v] of sl) slipped.set(k, { ...v });
  for (const e of entries) { updateNow(e); }
}
const undoNow = () => session?.undoUid?.value ?? null;
async function settledUid(prev) { for (let i = 0; i < 30 && undoNow() === prev; i++) await sleep(50); return undoNow(); }
/** Antes / Después: deshace o rehace la última corrección con el historial de LUNA. */
async function abTo(which) {
  if (busy || !lastApply || lastApply.at === which) return;
  const from = lastApply.at === 'after' ? lastApply.afterUid : lastApply.beforeUid;
  if (undoNow() !== from) { lastApply = null; setStatus(() => t('msgAbGone')); paintAll(); return; }
  busy = true; paintButtons();
  try {
    await session.undoTo(which === 'before' ? lastApply.beforeUid : lastApply.afterUid);
    applySnap(which === 'before' ? lastApply.before : lastApply.after, which === 'before' ? lastApply.slBefore : lastApply.slAfter);
    lastApply.at = which;
    setStatus(() => t(which === 'before' ? 'msgAbBefore' : 'msgAbAfter'));
  } catch (err) { lastApply = null; setStatus(() => t('msgError', { msg: err.code ?? err.message })); }
  finally { busy = false; paintAll(); }
}

async function apply() {
  if (busy) return;
  if (mode === 'warn') { setStatus(() => t('msgWarnMode')); return; }
  const plans = [...groups.values()].map((g) => ({ g, plan: planFor(g) })).filter((x) => x.plan.length);
  if (!plans.length) { setStatus(() => t('msgNothing')); return; }
  if (!(await confirmPlan(plans))) return;
  busy = true;
  paintButtons();
  const ids = plans.flatMap((x) => x.plan.map((p) => p.id));
  const before = snapshot(ids), slBefore = new Map([...slipped].map(([k, v]) => [k, { ...v }])), beforeUid = undoNow();
  undoStack.push(before);
  lastApply = null;
  try {
    if (mode === 'auto') {
      await tx(async () => { for (const { plan } of plans) for (const p of plan) await setTrack(byId(p.id), p.offMs, p.invert); });
      setStatus(() => t('msgApplied', { n: plans.reduce((s, x) => s + x.plan.length, 0) }));
    } else {
      await gradual(plans);
    }
    const afterUid = await settledUid(beforeUid);
    if (afterUid && afterUid !== beforeUid) lastApply = { beforeUid, afterUid, before, after: snapshot(ids), slBefore, slAfter: new Map([...slipped].map(([k, v]) => [k, { ...v }])), at: 'after' };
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
  await tx(async () => {
    for (const p of all) if (!sel.has(p.id)) await setTrack(byId(p.id), p.offMs, p.invert);
    for (const p of targets) { const e = byId(p.id); if (e.invert !== p.invert) await setTrack(e, effOf(e), p.invert); }
  });
  await sleep(150);
  const paths = targets.map((p) => {
    const e = byId(p.id), ref = refOf(e), an = anOf(e);
    const at = (offMs) => L.currentCorrelation((lag) => L.pearsonAt(an.refSlice, e.result.x, an.margin, lag, an.n), { offMs, refOffMs: effOf(ref), invert: p.invert, refInvert: ref.invert, sampleRate: an.sr });
    return { e, steps: L.gradualSteps(effOf(e), p.offMs, at) };
  });
  const total = Math.max(0, ...paths.map((p) => p.steps.length));
  for (let i = 0; i < total; i++) {
    setStatus(() => t('msgGradualStep', { i: i + 1, n: total }));
    await tx(async () => {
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
  // Si lo último que hay en la sesión es la corrección de «Aplicar», se deshace con LUNA: exacto (clips,
  // cortes y fundidos como estaban) y en un solo paso.
  if (lastApply && snap === lastApply.before && (undoNow() === lastApply.afterUid || undoNow() === lastApply.beforeUid)) {
    try {
      if (undoNow() === lastApply.afterUid) await session.undoTo(lastApply.beforeUid);
      applySnap(lastApply.before, lastApply.slBefore);
      setStatus(() => t('msgUndone'));
    } catch (err) { setStatus(() => t('msgError', { msg: err.code ?? err.message })); }
    finally { lastApply = null; busy = false; paintAll(); }
    return;
  }
  lastApply = null;
  try {
    await tx(async () => { for (const s of snap) { const e = byId(s.id); if (e) await restoreTrack(e, s); } });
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
    await tx(() => setTrack(e, effOf(e), !e.invert));
    setStatus(() => t('msgPolarity', { track: e.name, pol: t(!e.invert ? 'polNormal' : 'polInverted') }));
  } catch (err) {
    setStatus(() => t('msgError', { msg: err.code ?? err.message }));
  }
  paintButtons();
}

// ---------- Lo que se guarda ----------
/** Lee las preferencias de LUNA y las aplica; las que solo había en localStorage las pasa a LUNA. */
async function loadPrefs() {
  try {
    // luna.storage desde el SDK 3.1.3; lee y escribe los mismos valores que luna.preferences.
    const ctx = (luna.storage ?? luna.preferences).context(ID);
    for (const k of PREF_KEYS) {
      const v = await ctx.get(k);
      let local = null;
      try { local = localStorage.getItem(`${ID}.${k}`); } catch {}
      if (v === undefined || v === null) { if (local !== null) await ctx.set(k, local); }
      else try { localStorage.setItem(`${ID}.${k}`, String(v)); } catch {}
    }
    prefs = ctx;
  } catch { prefs = null; return; } // LUNA sin preferencias para add-ons: se queda con localStorage
  mode = store.get('mode', mode);
  rangeMs = Number(store.get('range', rangeMs));
  view = store.get('view', view);
  windowS = Number(store.get('window', windowS));
  tolerance = [15, 20, 30, 45, 60].reduce((a, b) => (Math.abs(b - Number(store.get('tol', tolerance))) < Math.abs(a - Number(store.get('tol', tolerance))) ? b : a));
  speedMs = Number(store.get('speed', speedMs));
  method = store.get('method', method);
  focusTab = store.get('tab', focusTab);
  const lang = store.get('lang', I18N.lang);
  if (lang !== I18N.lang) I18N.set(lang);
  fillSettings();
  paintAll();
}

/*
 * El trabajo de cada sesión se guarda DENTRO de la sesión de LUNA (session.storage): referencias
 * elegidas a mano, pistas marcadas, el historial de Deshacer de Phase Align y lo que ha movido o
 * deslizado en los clips. Así no se pierde al cerrar la ventana, al actualizar el add-on ni al abrir
 * la sesión en otro ordenador. No entra en el deshacer de LUNA. Se guarda cuando se guarda la sesión.
 */
const WORK = 'work';
let work = null;          // contexto de session.storage, o null si este LUNA no lo tiene
let workReady = false;    // no se escribe nada hasta haber leído lo guardado (no pisarlo con un estado vacío)
let savedRefs = {};       // clave de grupo -> id de pista (de las dos vistas, Todas y Por bus)
let savedSel = {};        // id de pista -> marcada o no
let saveTimer = null;
const MAX_UNDO = 50;

async function loadWork() {
  workReady = false;
  work = null;
  savedRefs = {};
  savedSel = {};
  try {
    const ctx = session.storage.context(`${ID}.session`);
    await ctx.load();
    work = ctx;
    const get = (f) => ctx.value(WORK, f).value ?? null;
    const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
    savedRefs = { ...obj(get('refs')) };
    savedSel = { ...obj(get('selected')) };
    const undo = get('undo');
    if (Array.isArray(undo)) undoStack.push(...undo.filter(Array.isArray).slice(-MAX_UNDO));
    for (const [k, v] of Object.entries(obj(get('clipShift')))) if (Number.isFinite(v)) clipShift.set(k, v);
    for (const [k, v] of Object.entries(obj(get('slipped')))) if (Number.isFinite(v?.ms)) slipped.set(k, v);
  } catch { work = null; }
  workReady = true;
}

/** Guarda el trabajo de la sesión (agrupando cambios seguidos). */
function saveWork() {
  if (!workReady || !work) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(writeWork, 400);
}

async function writeWork() {
  const ctx = work;
  if (!workReady || !ctx || ctx !== work) return;
  for (const e of entries) if (e.selected !== undefined) savedSel[e.id] = e.selected;
  const data = {
    refs: savedRefs,
    selected: savedSel,
    undo: undoStack.slice(-MAX_UNDO),
    clipShift: Object.fromEntries(clipShift),
    slipped: Object.fromEntries(slipped),
  };
  for (const [f, v] of Object.entries(data)) {
    try {
      const cur = ctx.value(WORK, f).value;
      if (cur === undefined) await ctx.add(WORK, f, v);
      else if (JSON.stringify(cur) !== JSON.stringify(v)) await ctx.set(WORK, f, v);
    } catch {}
  }
}

// ---------- Sesión ----------
async function bindSession() {
  releaseEntries();
  groups.clear();
  undoStack.length = 0;
  slipped.clear();
  clipShift.clear();
  shiftBase.clear();
  focusId = null;
  session = luna.sessions.current();
  if (!session) { setStatus(() => t('msgNoSession')); buildRows(); paintAll(); return; }
  await session.ready();
  lastApply = null; sourcesCache = null;
  try { session.undoUid.onChange(() => { if (!busy) paintButtons(); }); } catch {} // ⌘Z en LUNA: Antes/Después solo si sigue siendo lo último
  await loadWork();
  await loadTracks();
  setStatus(() => t('msgPressAnalyse'));
  paintAll();
}

async function connect() {
  I18N.init(ID);
  I18N.apply();
  I18N.select($('lang'));
  fillSettings();
  I18N.onChange(() => { store.set('lang', I18N.lang); fillSettings(); if (!busy) $('analyze').textContent = t('analyze'); manualKey = ''; paintAll(); });

  $('analyze').onclick = analyze;
  $('apply').onclick = apply;
  $('undo').onclick = undo;
  for (const b of $('ab').querySelectorAll('button')) b.onclick = () => abTo(b.dataset.ab);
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
  $('method').onchange = async () => {
    const want = $('method').value;
    if (want === 'clips' && !(await confirmClips())) { $('method').value = method; return; }
    method = want;
    store.set('method', method);
    manualKey = '';
    paintAll();
  };
  for (const b of $('ctabs').querySelectorAll('button')) b.onclick = () => { focusTab = b.dataset.tab; store.set('tab', focusTab); paintFocus(); };
  $('tol').onchange = () => { tolerance = Number($('tol').value); store.set('tol', tolerance); paintFocus(); };
  $('speed').onchange = () => { speedMs = Number($('speed').value); store.set('speed', speedMs); };
  $('mPol').onclick = () => { const e = byId(focusId); if (e) togglePolarity(e); };
  $('mBest').onclick = () => manualBest();
  $('mZero').onclick = () => manualZero();
  initManual();
  initLow();
  initTour();

  paintAll();
  for (;;) {
    try { luna = await Luna.connect(); break; } catch (e) { setStatus(() => (e instanceof Luna.NotRunning ? t('msgWaiting') : e.message)); await sleep(1500); }
  }
  Luna.bindShortcuts(luna);
  await loadPrefs();
  if (store.get('tourSeen', 'false') !== 'true' && tourAt < 0) setTimeout(startTour, 600); // la primera vez, solo
  await luna.sessions.ready();
  luna.sessions.focused.onChange(bindSession);
  luna.status.onChange(() => { if (luna.status.value === 'disconnected') setStatus(() => t('msgWaiting')); });
  await bindSession();
}

connect();
