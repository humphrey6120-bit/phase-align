// Phase Align: lógica sin DOM (se prueba con señales sintéticas en tests/).
//
// Convenios:
// - `ref` es el tramo de la pista de referencia (Float32Array, N muestras).
// - `x` es el tramo de otra pista en el MISMO intervalo de la línea de tiempo, con `margin` muestras de
//   más a cada lado, para poder desplazarlo ±margin.
// - corr(lag) = Pearson entre ref[i] y x[margin + i + lag]. lag > 0: la pista suena RETRASADA respecto a
//   la referencia (en los archivos). Pico negativo: polaridad invertida.
// - Retardo en LUNA: control `latency_offset` de la pista, en ms (positivo = retrasa la pista; LUNA lo
//   redondea a muestras del motor). Polaridad: `input_trim_invert_*`.
// - Lo que suena ahora: la pista va retrasada respecto a la referencia (L + off_x − off_ref). Por eso la
//   correlación "actual" es corr(round((off_ref − off_x)·sr/1000)) con el signo de la polaridad.

const AddOnLogic = {
  // ---------- Correlación ----------
  /** Pearson entre ref[0..n) y x[margin+lag .. margin+lag+n). NaN si alguna es silencio. */
  pearsonAt(ref, x, margin, lag, n = ref.length) {
    const off = margin + lag;
    if (off < 0 || off + n > x.length) return NaN;
    let sa = 0, sb = 0;
    for (let i = 0; i < n; i++) { sa += ref[i]; sb += x[off + i]; }
    const ma = sa / n, mb = sb / n;
    let sab = 0, saa = 0, sbb = 0;
    for (let i = 0; i < n; i++) {
      const a = ref[i] - ma, b = x[off + i] - mb;
      sab += a * b; saa += a * a; sbb += b * b;
    }
    if (!(saa > 1e-12) || !(sbb > 1e-12)) return NaN;
    return Math.max(-1, Math.min(1, sab / Math.sqrt(saa * sbb)));
  },

  /** Promedia bloques de `f` muestras (filtro paso bajo tosco + diezmado) para la búsqueda rápida. */
  decimate(x, f) {
    if (f <= 1) return x;
    const out = new Float32Array(Math.floor(x.length / f));
    for (let i = 0; i < out.length; i++) {
      let s = 0;
      const o = i * f;
      for (let k = 0; k < f; k++) s += x[o + k];
      out[i] = s / f;
    }
    return out;
  },

  /**
   * Retardo por GCC-PHAT (correlación cruzada generalizada con transformada de fase), la técnica
   * estándar para estimar el retardo entre micros: blanquea el espectro para que cuenten igual graves y
   * ataques, y así un bombo o un bajo repetitivos no confunden el pico. Promedia el espectro cruzado en
   * tramos (Welch). Devuelve el desfase entero en ±margin (lag > 0: x va tarde) o null si no hay señal.
   */
  gccLag(ref, x, margin, sampleRate, { beta = 0.8, loHz = 40 } = {}) {
    const n = ref.length;
    let N = 8192;
    while (N < 4 * margin + 2048) N *= 2;
    if (n < N) { N = 2 ** Math.floor(Math.log2(n)); if (N < 4 * margin + 64) return null; }
    const half = N / 2;
    const hop = N / 2;
    const win = new Float64Array(N);
    for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (N - 1));
    const sr = new Float64Array(half + 1), si = new Float64Array(half + 1);
    const ar = new Float64Array(N), ai = new Float64Array(N), br = new Float64Array(N), bi = new Float64Array(N);
    let frames = 0;
    for (let o = 0; o + N <= n && frames < 120; o += hop, frames++) {
      for (let i = 0; i < N; i++) { ar[i] = ref[o + i] * win[i]; ai[i] = 0; br[i] = (x[margin + o + i] ?? 0) * win[i]; bi[i] = 0; }
      AddOnLogic.fft(ar, ai);
      AddOnLogic.fft(br, bi);
      for (let k = 0; k <= half; k++) { sr[k] += ar[k] * br[k] + ai[k] * bi[k]; si[k] += ar[k] * bi[k] - ai[k] * br[k]; }
    }
    if (!frames) return null;
    // PHAT-β: divide por |S|^β; fuera de banda (por debajo de loHz y por encima del 90 % de Nyquist), cero.
    const k0 = Math.max(1, Math.ceil((loHz * N) / sampleRate)), k1 = Math.floor(half * 0.9);
    const re = new Float64Array(N), im = new Float64Array(N);
    let energy = 0;
    for (let k = k0; k <= k1; k++) {
      const m = Math.hypot(sr[k], si[k]);
      energy += m;
      if (!(m > 1e-20)) continue;
      const w = 1 / m ** beta;
      re[k] = sr[k] * w; im[k] = si[k] * w;
      re[N - k] = re[k]; im[N - k] = -im[k]; // simetría hermítica (señal real)
    }
    if (!(energy > 1e-12)) return null;
    // IFFT por conjugación: conj(FFT(conj(G))) / N.
    for (let k = 0; k < N; k++) im[k] = -im[k];
    AddOnLogic.fft(re, im);
    let best = 0, bestAbs = -1;
    for (let l = -margin; l <= margin; l++) {
      const v = Math.abs(re[(l + N) % N]);
      if (v > bestAbs) { bestAbs = v; best = l; }
    }
    return best;
  },

  /**
   * Mejor alineación de `x` respecto a `ref` en ±margin muestras. El retardo sale de GCC-PHAT (robusto
   * con graves repetitivos); se afina a la muestra con Pearson en su entorno, que da también la
   * correlación y la polaridad. Si GCC-PHAT no puede (tramo muy corto), búsqueda por Pearson: rápida
   * sobre las señales diezmadas a ~24 kHz y afinado a la muestra en la zona del pico.
   * Devuelve { lag (entero), lagFrac (con interpolación parabólica), corr (Pearson en `lag`, con signo) }
   * o { corr: NaN } si no hay señal.
   */
  bestAlignment(ref, x, margin, sampleRate) {
    const n = ref.length;
    if (!n || x.length < n + 2 * margin) return { lag: 0, lagFrac: 0, corr: NaN };
    const cacheG = new Map();
    const atG = (l) => {
      if (!cacheG.has(l)) cacheG.set(l, Math.abs(l) > margin ? NaN : AddOnLogic.pearsonAt(ref, x, margin, l, n));
      return cacheG.get(l);
    };
    const g = AddOnLogic.gccLag(ref, x, margin, sampleRate);
    if (g !== null) {
      // Afinado: la muestra con más |Pearson| a ±2 del pico de GCC-PHAT.
      let best = { lag: g, corr: atG(g) };
      for (let l = g - 2; l <= g + 2; l++) {
        const c = atG(l);
        if (Number.isFinite(c) && (!Number.isFinite(best.corr) || Math.abs(c) > Math.abs(best.corr))) best = { lag: l, corr: c };
      }
      if (Number.isFinite(best.corr)) {
        const y0 = Math.abs(atG(best.lag - 1)), y1 = Math.abs(best.corr), y2 = Math.abs(atG(best.lag + 1));
        const den = y0 - 2 * y1 + y2;
        const frac = Number.isFinite(den) && den < 0 ? Math.max(-0.5, Math.min(0.5, (0.5 * (y0 - y2)) / den)) : 0;
        return { lag: best.lag, lagFrac: best.lag + frac, corr: best.corr, method: 'gcc', edge: AddOnLogic.atEdge(best.lag, margin) };
      }
    }
    const f = Math.max(1, Math.round(sampleRate / 24000));
    const rd = AddOnLogic.decimate(ref, f);
    const xd = AddOnLogic.decimate(x, f);
    const md = Math.floor(margin / f);
    // Longitud común que cabe para todos los desfases ±md.
    const nd = Math.min(rd.length, xd.length - 2 * md);
    let bestD = 0, bestAbs = -1;
    if (nd > 0) {
      for (let l = -md; l <= md; l++) {
        const c = AddOnLogic.pearsonAt(rd, xd, md, l, nd);
        if (Number.isFinite(c) && Math.abs(c) > bestAbs) { bestAbs = Math.abs(c); bestD = l; }
      }
    }
    if (bestAbs < 0) return { lag: 0, lagFrac: 0, corr: NaN };
    // Afinado a resolución completa alrededor del pico encontrado.
    const centre = bestD * f;
    const span = 2 * f + 2;
    let best = { lag: 0, corr: NaN };
    const cache = new Map();
    const at = (l) => {
      if (!cache.has(l)) cache.set(l, Math.abs(l) > margin ? NaN : AddOnLogic.pearsonAt(ref, x, margin, l, n));
      return cache.get(l);
    };
    for (let l = centre - span; l <= centre + span; l++) {
      const c = at(l);
      if (Number.isFinite(c) && (!Number.isFinite(best.corr) || Math.abs(c) > Math.abs(best.corr))) best = { lag: l, corr: c };
    }
    if (!Number.isFinite(best.corr)) return { lag: 0, lagFrac: 0, corr: NaN };
    // Interpolación parabólica sobre |corr| para mostrar el retardo con decimales.
    const y0 = Math.abs(at(best.lag - 1)), y1 = Math.abs(best.corr), y2 = Math.abs(at(best.lag + 1));
    const den = y0 - 2 * y1 + y2;
    const frac = Number.isFinite(den) && den < 0 ? Math.max(-0.5, Math.min(0.5, (0.5 * (y0 - y2)) / den)) : 0;
    return { lag: best.lag, lagFrac: best.lag + frac, corr: best.corr, edge: AddOnLogic.atEdge(best.lag, margin) };
  },

  /** Un pico pegado al borde de la búsqueda casi nunca es real (el de verdad está fuera o no hay): no se aplica. */
  atEdge(lag, margin) {
    return Math.abs(lag) >= margin - Math.max(2, Math.round(margin * 0.02));
  },

  // ---------- Espectro cruzado ----------
  /** FFT compleja radix-2 en el sitio (re, im: Float64Array de longitud potencia de 2). */
  fft(re, im) {
    const n = re.length;
    for (let i = 1, j = 0; i < n; i++) {
      let bit = n >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
    }
    for (let len = 2; len <= n; len <<= 1) {
      const ang = (-2 * Math.PI) / len;
      const wr = Math.cos(ang), wi = Math.sin(ang);
      for (let i = 0; i < n; i += len) {
        let cr = 1, ci = 0;
        for (let k = 0; k < len / 2; k++) {
          const ar = re[i + k], ai = im[i + k];
          const br = re[i + k + len / 2] * cr - im[i + k + len / 2] * ci;
          const bi = re[i + k + len / 2] * ci + im[i + k + len / 2] * cr;
          re[i + k] = ar + br; im[i + k] = ai + bi;
          re[i + k + len / 2] = ar - br; im[i + k + len / 2] = ai - bi;
          const t = cr * wr - ci * wi;
          ci = cr * wi + ci * wr;
          cr = t;
        }
      }
    }
  },

  /**
   * Espectro cruzado promediado (Welch, ventana de Hann, sin solape) entre ref y x desplazada `lag`
   * muestras. Devuelve { size, re, im, mag } por bin: fase = atan2(im, re), positiva si la pista
   * va ADELANTADA respecto a la referencia en esa frecuencia.
   */
  crossSpectrum(ref, x, margin, lag, sampleRate, { size, maxFrames = 48 } = {}) {
    const N = size ?? 2 ** Math.ceil(Math.log2(sampleRate * 0.085));
    const half = N / 2;
    const sr = new Float64Array(half + 1), si = new Float64Array(half + 1);
    const win = new Float64Array(N);
    for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (N - 1));
    const frames = Math.min(maxFrames, Math.floor(ref.length / N));
    const ar = new Float64Array(N), ai = new Float64Array(N), br = new Float64Array(N), bi = new Float64Array(N);
    for (let f = 0; f < frames; f++) {
      const o = f * N;
      const xo = margin + lag + o;
      if (xo < 0 || xo + N > x.length) continue;
      for (let i = 0; i < N; i++) { ar[i] = ref[o + i] * win[i]; ai[i] = 0; br[i] = x[xo + i] * win[i]; bi[i] = 0; }
      AddOnLogic.fft(ar, ai);
      AddOnLogic.fft(br, bi);
      for (let k = 0; k <= half; k++) {
        // conj(R) · X
        sr[k] += ar[k] * br[k] + ai[k] * bi[k];
        si[k] += ar[k] * bi[k] - ai[k] * br[k];
      }
    }
    const mag = new Float64Array(half + 1);
    for (let k = 0; k <= half; k++) mag[k] = Math.hypot(sr[k], si[k]);
    return { size: N, re: sr, im: si, mag, frames };
  },

  /** Fase media (grados, −180…180) del espectro cruzado entre lo, hi Hz, ponderada por magnitud. null sin energía. */
  phaseBetween(cs, sampleRate, lo, hi) {
    const hz = sampleRate / cs.size;
    const k0 = Math.max(1, Math.ceil(lo / hz)), k1 = Math.min(cs.re.length - 1, Math.floor(hi / hz));
    let re = 0, im = 0, total = 0;
    for (let k = k0; k <= k1; k++) { re += cs.re[k]; im += cs.im[k]; total += cs.mag[k]; }
    if (!(total > 1e-9) || k1 < k0) return null;
    return (Math.atan2(im, re) * 180) / Math.PI;
  },

  BANDS: [[40, 150], [150, 500], [500, 2000], [2000, 8000]],

  /** Desfase por banda: [{ lo, hi, deg|null }]. */
  bandPhases(cs, sampleRate) {
    return AddOnLogic.BANDS.map(([lo, hi]) => ({ lo, hi, deg: AddOnLogic.phaseBetween(cs, sampleRate, lo, hi) }));
  },

  /** Curva de fase en tercios de octava de 20 Hz a 20 kHz (o Nyquist): [{ hz, deg|null }]. */
  phaseCurve(cs, sampleRate) {
    const out = [];
    const top = Math.min(20000, sampleRate / 2 - 1);
    for (let c = 20; c <= top; c *= 2 ** (1 / 3)) {
      const lo = c / 2 ** (1 / 6), hi = c * 2 ** (1 / 6);
      out.push({ hz: c, deg: AddOnLogic.phaseBetween(cs, sampleRate, lo, hi) });
    }
    return out;
  },

  // ---------- Estado, global y plan ----------
  /**
   * Por debajo de esto (en valor absoluto) las dos pistas no comparten sonido (p. ej. un bajo DI frente al
   * bombo): el retardo que sale es ruido y no se corrige. Medido con una sesión real: fuentes sin relación
   * dan |r| ≈ 0,01–0,08.
   */
  UNRELATED: 0.15,

  /** Estado según la correlación en la alineación óptima (con signo). */
  status(corr) {
    if (!Number.isFinite(corr)) return 'noSignal';
    if (Math.abs(corr) < AddOnLogic.UNRELATED) return 'unrelated';
    if (corr < 0) return 'inverted';
    if (corr >= 0.8) return 'inPhase';
    if (corr >= 0.4) return 'partial';
    return 'outOfPhase';
  },

  /**
   * Estado de una pista según lo cerca que está de SU mejor punto (no según cuánto se parecen los micros:
   * un bombo dentro y uno fuera pueden parecerse poco y aun así estar perfectamente alineados).
   * best: correlación óptima con las polaridades actuales · now: correlación con los retardos actuales.
   */
  alignState(best, now) {
    if (!Number.isFinite(best) || !Number.isFinite(now)) return 'noSignal';
    if (Math.abs(best) < AddOnLogic.UNRELATED) return 'unrelated';
    if (best < 0) return 'inverted';            // la polaridad está al revés: Ø la arregla
    const q = now / best;                       // 1 = en su mejor punto
    if (q >= 0.9) return 'inPhase';
    if (q >= 0.5) return 'partial';
    return 'outOfPhase';
  },

  /** Correlación global: media de la correlación actual de las pistas analizadas (sin la referencia). */
  globalCorrelation(rows) {
    const v = rows.filter((r) => !r.isRef && Number.isFinite(r.corrNow) && !(Math.abs(r.corrBest ?? r.corrNow) < AddOnLogic.UNRELATED)).map((r) => r.corrNow);
    return v.length ? v.reduce((a, b) => a + b, 0) / v.length : NaN;
  },

  /** ms ↔ muestras a una frecuencia dada. */
  msToSamples: (ms, sr) => (ms * sr) / 1000,
  samplesToMs: (s, sr) => (s / sr) * 1000,

  /**
   * Correlación de lo que suena ahora: corr en el desfase que dejan los offsets actuales, con el signo
   * de las polaridades. `corrAt(lag)` evalúa la correlación en un desfase entero de muestras.
   */
  currentCorrelation(corrAt, { offMs, refOffMs, invert, refInvert, sampleRate }) {
    const lag = Math.round(AddOnLogic.msToSamples(refOffMs - offMs, sampleRate));
    const c = corrAt(lag);
    return Number.isFinite(c) ? c * (invert !== refInvert ? -1 : 1) : NaN;
  },

  /**
   * Plan para alinear las pistas elegidas con la referencia. Sin retardos negativos: si alguna pista
   * tiene que adelantarse, se retrasan un poco la referencia y las demás pistas analizadas, para que sus
   * relaciones no cambien.
   * rows: [{ id, isRef, selected, analysed, lagMs (retardo medido en los archivos), corr (óptima),
   *          offMs (latency_offset actual), invert (actual) }]
   * Devuelve [{ id, offMs, invert }] solo con lo que cambia.
   */
  alignmentPlan(rows, { allowNegative = false } = {}) {
    const ref = rows.find((r) => r.isRef);
    if (!ref) return [];
    const target = new Map(); // id -> { offMs, invert }
    for (const r of rows) {
      if (r.isRef || !r.analysed || !r.selected || r.edge || !Number.isFinite(r.corr) || Math.abs(r.corr) < AddOnLogic.UNRELATED) continue;
      target.set(r.id, { offMs: ref.offMs - r.lagMs, invert: (r.corr < 0) !== ref.invert });
    }
    if (!target.size) return [];
    const minOff = allowNegative ? 0 : Math.min(0, ...[...target.values()].map((t) => t.offMs));
    const shift = minOff < 0 ? -minOff : 0;
    const changes = [];
    const push = (r, offMs, invert) => {
      const off = Math.round(offMs * 10000) / 10000;
      if (Math.abs(off - r.offMs) > 0.005 || invert !== r.invert) changes.push({ id: r.id, offMs: off, invert });
    };
    for (const r of rows) {
      if (r.isRef) push(r, r.offMs + shift, r.invert);
      else if (target.has(r.id)) push(r, target.get(r.id).offMs + shift, target.get(r.id).invert);
      else if (r.analysed && shift) push(r, r.offMs + shift, r.invert); // mantiene su relación con la referencia
    }
    return changes;
  },

  /**
   * Pasos del modo Gradual para una pista: de su offset actual hacia el objetivo, de 0,1 ms en 0,1 ms,
   * mientras la correlación mejore. `corrNowAt(offMs)` da la correlación (con signo ya corregido) si la
   * pista tuviera ese offset. Devuelve los offsets de cada paso (el último es donde se para).
   */
  gradualSteps(fromMs, toMs, corrNowAt, stepMs = 0.1) {
    const steps = [];
    const dir = Math.sign(toMs - fromMs);
    if (!dir) return steps;
    let cur = fromMs;
    let best = corrNowAt(cur);
    for (let i = 0; i < 1000; i++) {
      const next = Math.abs(toMs - cur) <= stepMs ? toMs : cur + dir * stepMs;
      const c = corrNowAt(next);
      if (!(c > best) && next !== toMs) break; // deja de mejorar
      if (next === toMs && !(c >= best)) break;
      steps.push(Math.round(next * 10000) / 10000);
      best = c;
      cur = next;
      if (cur === toMs) break;
    }
    return steps;
  },

  // ---------- Pistas ----------
  /**
   * Micros de ambiente o lejanos (sala, room, amb, far, hall, chamber, trash…). Su retardo suele ser
   * parte del sonido (da profundidad), así que se analizan pero no se marcan solos para corregir.
   */
  DISTANT: /\b(rooms?|rm|amb|ambs|ambien(t|ce|te)s?|far|distant|lejan[oa]s?|hall|sala|chamber|trash|crush)\b|room|ambien/,

  /** ¿Es un micro de ambiente o lejano, por su nombre? */
  isDistant(name) {
    return AddOnLogic.DISTANT.test(String(name ?? '').toLowerCase());
  },

  /** Rol de una pista según su nombre (clave de texto): kick, snare, tom, hihat, overhead, room, bass, guitar, keys, vocal… */
  role(name) {
    const n = String(name ?? '').toLowerCase().replace(/[_.]+/g, ' '); // «HH_03»: el guion bajo no corta palabra
    const rules = [
      ['roleKick', /\b(bd|kick|kik|bombo|bass ?drum)\b|kick|bombo/],
      ['roleSnare', /\b(sn|snr|snt|snb|sd|snare|caja)\b|snare|caja/],
      ['roleTom', /\btom|floor|\brack|\b(ft|ht|mt)\b/],
      ['roleOverhead', /\b(oh|ohs|ovh|overhead|over)\b|overhead|ovh/],
      ['roleRoom', AddOnLogic.DISTANT],
      ['roleHihat', /\b(hh|hat|hihat|hi-hat|charles)\b|hihat|hi-hat/], // después de overhead y room: «OVH_HH» es un overhead
      ['roleCymbal', /\bride|crash|cymbal|plato/],
      ['roleBass', /\b(bass|bajo|bss|bs)\b|bass|bajo/],
      ['roleGuitar', /\b(gtr|guit|guitar|guitarra|acc|acoustic)\b|guit|gtr|acc_/],
      ['roleKeys', /\b(keys|piano|pno|organ|órgano|rhodes|synth)\b/],
      ['roleVocal', /\b(vox|voc|vocal|voz|lead|back|bv|choir|coro)\b|vocal|voz|back_/],
    ];
    for (const [key, re] of rules) if (re.test(n)) return key;
    return 'roleOther';
  },

  // ---------- Grupos por bus y referencia automática ----------
  /** Rango automático (±ms): cubre desde micros pegados hasta salas grandes (unos 10 m). */
  AUTO_RANGE_MS: 30,

  /**
   * Prioridad para la referencia provisional de un grupo (menor = mejor): el micro que suele estar más
   * cerca de la fuente. Bombo dentro, bombo, caja arriba, caja, DI, micros cercanos… y el resto.
   */
  refPriority(name) {
    const n = String(name ?? '').toLowerCase();
    const role = AddOnLogic.role(name);
    if (role === 'roleKick') return /\bin\b|_in|\bin_|inside|dentro/.test(n) ? 0 : 1;
    if (role === 'roleSnare') return /top|arriba|up/.test(n) ? 2 : 3;
    if (/\bdi\b|_di\b|\bdi_|d\.i\./.test(n)) return 4;
    if (role === 'roleBass') return 5;
    if (role === 'roleTom' || role === 'roleHihat') return 6;
    if (role === 'roleGuitar' || role === 'roleKeys' || role === 'roleVocal') return 7;
    if (role === 'roleOverhead' || role === 'roleCymbal') return 8;
    if (role === 'roleRoom') return 9;
    return 7;
  },

  // ---------- Propuesta de pistas y referencia ----------
  /** Roles de batería (las salas cuentan como batería, pero no se marcan para corregir). */
  DRUM_ROLES: ['roleKick', 'roleSnare', 'roleTom', 'roleHihat', 'roleOverhead', 'roleCymbal', 'roleRoom'],
  /** ¿Es una DI, por su nombre? */
  isDI(name) { return /\bdi\b|_di\b|\bdi_|d\.i\.|\bdirect\b|\bdirecta?\b/.test(String(name ?? '').toLowerCase()); },
  /** ¿Es un micro de ampli o de caja (bajo o guitarra), por su nombre? */
  isAmpMic(name) {
    const n = String(name ?? '').toLowerCase();
    if (AddOnLogic.isDI(n)) return false;
    return /\b(amp|ampli|cab|cabinet|caja|mic|svt|ampeg|marshall|fender|vox|mesa|sm57|57|421|e906|r121|121|ribbon)\b|amp|cab/.test(n) || ['roleBass', 'roleGuitar'].includes(AddOnLogic.role(n));
  },
  /** ¿Micro de un lado (L/R) de una pareja? */
  isSided(name) { return /(^|[\s_\-.(])(l|r|left|right|izq|der|izquierda|derecha)($|[\s_\-.)\d])/.test(String(name ?? '').toLowerCase()); },
  /**
   * Propuesta para un grupo de pistas grabadas a la vez ({ id, name }): con batería, las pistas de
   * batería contra la caja de arriba (si no hay, la caja; si no, un overhead mono); sin batería, los micros
   * de ampli contra su DI (la del bajo si son micros de bajo). Devuelve { kind: 'drums' | 'amp', refId,
   * picks: Set de ids que conviene corregir (sin la referencia ni las salas) } o null si no hay propuesta.
   */
  suggest(members) {
    const role = (m) => AddOnLogic.role(m.name);
    const drums = members.filter((m) => AddOnLogic.DRUM_ROLES.includes(role(m)));
    const pick = (list, ref) => new Set(list.filter((m) => m.id !== ref && !AddOnLogic.isDistant(m.name)).map((m) => m.id));
    if (drums.length >= 2) {
      const snares = drums.filter((m) => role(m) === 'roleSnare');
      const low = (m) => /bot|bottom|under|abajo|debajo|btm|\bsnb\b/.test(String(m.name).toLowerCase());
      const ref = snares.find((m) => /top|arriba|up|\bt\b|\bsnt\b/.test(String(m.name).toLowerCase()) && !low(m))
        ?? snares.find((m) => !low(m))
        ?? drums.find((m) => role(m) === 'roleOverhead' && !AddOnLogic.isSided(m.name))
        ?? drums.find((m) => m.id === AddOnLogic.provisionalRef(drums));
      return { kind: 'drums', refId: ref.id, picks: pick(drums, ref.id) };
    }
    const dis = members.filter((m) => AddOnLogic.isDI(m.name));
    const amps = members.filter((m) => !dis.includes(m) && AddOnLogic.isAmpMic(m.name) && !AddOnLogic.DRUM_ROLES.includes(role(m)));
    if (dis.length && amps.length) {
      const bassy = (m) => role(m) === 'roleBass' || /svt|ampeg|b-?15|\bbass/.test(String(m.name).toLowerCase());
      const bassAmps = amps.filter(bassy).length;
      const ref = (bassAmps * 2 >= amps.length ? dis.find(bassy) : dis.find((m) => role(m) === 'roleGuitar')) ?? dis[0];
      return { kind: 'amp', refId: ref.id, picks: pick(amps, ref.id) };
    }
    return null;
  },

  /** Referencia provisional de un grupo: la de menor prioridad; a igualdad, la primera. ids: [{ id, name }]. */
  provisionalRef(members) {
    let best = null;
    for (const m of members) if (!best || AddOnLogic.refPriority(m.name) < AddOnLogic.refPriority(best.name)) best = m;
    return best?.id ?? null;
  },

  /**
   * Tras analizar un grupo contra la referencia provisional: si otro micro bien relacionado (|r| ≥ 0,4)
   * recibe el sonido ANTES (retardo negativo de más de 0,05 ms), es mejor referencia: está más cerca de
   * la fuente. results: [{ id, lagMs, corr }]. Devuelve su id o null.
   */
  earlierRef(results) {
    let best = null;
    for (const r of results) {
      if (!Number.isFinite(r.corr) || Math.abs(r.corr) < 0.4 || !(r.lagMs < -0.05)) continue;
      if (!best || r.lagMs < best.lagMs) best = r;
    }
    return best?.id ?? null;
  },

  /**
   * Grupo de una pista: la carpeta de suma donde LUNA la suma (folder = { id, name }), si no el bus al
   * que va su salida principal (dest = Destination del SDK). Directa al máster o sin ruta: grupo '_none'.
   */
  busGroup(folder, dest) {
    if (folder) return { key: `f:${folder.id}`, name: folder.name ?? folder.id };
    if (dest && dest.busType !== 'master' && dest.busUid) return { key: `b:${dest.busUid}`, name: dest.name ?? dest.busUid };
    return { key: '_none', name: null };
  },

  /** Recuento de estados para el resumen de toda la sesión. statuses: lista de estados. */
  countStatuses(statuses) {
    const c = { inPhase: 0, partial: 0, outOfPhase: 0, inverted: 0, unrelated: 0 };
    for (const s of statuses) if (s in c) c[s]++;
    return c;
  },

  /** Ajustes de partida: rango (±ms) y tolerancia (±°) según el tipo de fuentes. */
  PRESETS: [
    { id: 'kit', key: 'pKit', rangeMs: 10, tolerance: 30 },
    { id: 'close', key: 'pClose', rangeMs: 3, tolerance: 20 },
    { id: 'rooms', key: 'pRooms', rangeMs: 30, tolerance: 45 },
    { id: 'bass', key: 'pBass', rangeMs: 10, tolerance: 30 },
    { id: 'guitar', key: 'pGuitar', rangeMs: 3, tolerance: 20 },
    { id: 'pair', key: 'pPair', rangeMs: 2, tolerance: 15 },
  ],
  RANGES_MS: [1, 2, 3, 5, 10, 20, 30],
  WINDOWS_S: [5, 10, 20, 30],

  /** Ventana de `seconds` con más energía dentro de x (Float32Array), en muestras: { start, length }. */
  loudestWindow(x, sampleRate, seconds) {
    const len = Math.min(x.length, Math.round(seconds * sampleRate));
    if (len >= x.length) return { start: 0, length: x.length };
    const block = Math.max(1, Math.round(sampleRate * 0.25));
    const nb = Math.floor(x.length / block);
    const e = new Float64Array(nb);
    for (let b = 0; b < nb; b++) { let s = 0; const o = b * block; for (let i = 0; i < block; i++) s += x[o + i] * x[o + i]; e[b] = s; }
    const wb = Math.max(1, Math.floor(len / block));
    let sum = 0;
    for (let b = 0; b < wb && b < nb; b++) sum += e[b];
    let best = sum, bestB = 0;
    for (let b = wb; b < nb; b++) { sum += e[b] - e[b - wb]; if (sum > best) { best = sum; bestB = b - wb + 1; } }
    return { start: Math.min(bestB * block, x.length - len), length: len };
  },

  // ---------- Comprobación en varios tramos ----------
  /** Tramos de comprobación: cuántos, además del principal, y de cuántos segundos como mucho. */
  CHECKS: 2,
  CHECK_SECONDS: 5,

  /**
   * Las `count` ventanas de `seconds` con más energía dentro de x, sin solaparse, de más a menos fuerte:
   * [{ start, length }] en muestras. Bloques de 0,25 s; la primera es la misma que da loudestWindow.
   */
  loudWindows(x, sampleRate, seconds, count) {
    const len = Math.min(x.length, Math.round(seconds * sampleRate));
    if (len >= x.length) return [{ start: 0, length: x.length }];
    const block = Math.max(1, Math.round(sampleRate * 0.25));
    const nb = Math.floor(x.length / block);
    const wb = Math.max(1, Math.floor(len / block));
    const e = new Float64Array(nb);
    for (let b = 0; b < nb; b++) { let s = 0; const o = b * block; for (let i = 0; i < block; i++) s += x[o + i] * x[o + i]; e[b] = s; }
    const sums = [];
    let sum = 0;
    for (let b = 0; b < wb && b < nb; b++) sum += e[b];
    sums.push(sum);
    for (let b = wb; b < nb; b++) { sum += e[b] - e[b - wb]; sums.push(sum); }
    const taken = [];
    while (taken.length < count) {
      let best = -1, bestB = -1;
      for (let b = 0; b < sums.length; b++) {
        if (taken.some((t) => Math.abs(t - b) < wb)) continue; // se solaparía con otra ya elegida
        if (sums[b] > best) { best = sums[b]; bestB = b; }
      }
      if (bestB < 0 || !(best > 0)) break;
      taken.push(bestB);
    }
    if (!taken.length) taken.push(0);
    return taken.map((b) => ({ start: Math.min(b * block, x.length - len), length: len }));
  },

  /** Dispersión (ms) por debajo de la cual una medida es fiable o aceptable. 0,05 ms ≈ 18° a 1 kHz. */
  RELIABLE_MS: 0.05,
  ACCEPTABLE_MS: 0.25,

  /**
   * Fiabilidad del retardo de una pista a partir de lo medido en varios tramos de la canción.
   * measures: [{ lag (muestras), corr (con signo) }] de los tramos con señal relacionada.
   * Si los tramos no coinciden en el retardo, o en la polaridad, la medida no es de fiar.
   * Devuelve { level: 'sure' | 'check' | 'doubtful', spreadMs, n } o null con menos de dos tramos.
   */
  reliability(measures, sampleRate) {
    const v = measures.filter((m) => Number.isFinite(m.lag) && Number.isFinite(m.corr) && Math.abs(m.corr) >= AddOnLogic.UNRELATED);
    if (v.length < 2) return null;
    const lags = v.map((m) => m.lag);
    const spreadMs = ((Math.max(...lags) - Math.min(...lags)) / sampleRate) * 1000;
    const flips = new Set(v.map((m) => m.corr < 0)).size > 1;
    const level = flips ? 'doubtful' : spreadMs <= AddOnLogic.RELIABLE_MS + 1e-9 ? 'sure' : spreadMs <= AddOnLogic.ACCEPTABLE_MS + 1e-9 ? 'check' : 'doubtful';
    return { level, spreadMs, n: v.length };
  },

  /** ¿Se marca la pista para corregir al terminar el análisis? */
  preselect({ state, reliability, name, suggested }) {
    if (suggested === false) return false; // hay propuesta y esta pista no está en ella
    if (!['partial', 'outOfPhase', 'inverted'].includes(state)) return false;
    if (reliability?.level === 'doubtful') return false;
    return !AddOnLogic.isDistant(name);
  },

  // ---------- WAV por trozos ----------
  /**
   * Cabecera de un WAV (DataView de sus primeros bytes): { sampleRate, channels, bits, float, blockAlign,
   * dataOffset, frames } o null si no es un WAV PCM (16/24/32 bits) o float de 32 bits, o el «data» no cabe.
   */
  parseWavHeader(dv) {
    const tag = (o) => String.fromCharCode(dv.getUint8(o), dv.getUint8(o + 1), dv.getUint8(o + 2), dv.getUint8(o + 3));
    if (dv.byteLength < 12 || tag(0) !== 'RIFF' || tag(8) !== 'WAVE') return null;
    let o = 12, fmt = null;
    while (o + 8 <= dv.byteLength) {
      const id = tag(o), len = dv.getUint32(o + 4, true);
      if (id === 'fmt ') {
        let code = dv.getUint16(o + 8, true);
        const channels = dv.getUint16(o + 10, true), sampleRate = dv.getUint32(o + 12, true), blockAlign = dv.getUint16(o + 20, true), bits = dv.getUint16(o + 22, true);
        if (code === 0xfffe && len >= 26) code = dv.getUint16(o + 32, true);
        fmt = { code, channels, sampleRate, blockAlign, bits };
      } else if (id === 'data') {
        if (!fmt) return null;
        const okPcm = fmt.code === 1 && [16, 24, 32].includes(fmt.bits), okFloat = fmt.code === 3 && fmt.bits === 32;
        if (!(okPcm || okFloat) || fmt.blockAlign !== (fmt.bits / 8) * fmt.channels) return null;
        return { sampleRate: fmt.sampleRate, channels: fmt.channels, bits: fmt.bits, float: okFloat, blockAlign: fmt.blockAlign, dataOffset: o + 8, frames: Math.floor(len / fmt.blockAlign) };
      }
      o += 8 + len + (len & 1);
    }
    return null;
  },

  /** Decodifica `frames` muestras del DataView (desde su byte 0) a los canales `chans`, desde la posición `at`. */
  decodePcm(dv, fmt, chans, at, frames) {
    const by = fmt.bits / 8, n = Math.min(frames, Math.floor(dv.byteLength / fmt.blockAlign));
    for (let i = 0; i < n; i++) {
      for (let ch = 0; ch < fmt.channels; ch++) {
        const q = i * fmt.blockAlign + ch * by;
        let v;
        if (fmt.float) v = dv.getFloat32(q, true);
        else if (by === 2) v = dv.getInt16(q, true) / 32768;
        else if (by === 3) { const x = dv.getUint8(q) | (dv.getUint8(q + 1) << 8) | (dv.getInt8(q + 2) << 16); v = x / 8388608; }
        else v = dv.getInt32(q, true) / 2147483648;
        chans[ch][at + i] = v;
      }
    }
  },

  // ---------- Corrección clip a clip ----------
  /**
   * Cómo desplaza `ms` (positivo = más tarde) cada clip de una pista, sin que se vea en sus bordes si se
   * puede: deslizar el audio DENTRO del clip cuando el archivo tiene audio de sobra en ese lado (los cortes
   * y fundidos quedan donde estaban); si no, mover el clip; y el clip que no cabe antes del inicio de la
   * sesión, recortarle el final y deslizar (trimSlip). Lo deslizado así antes se devuelve primero (slipBack).
   * clips: [{ id, startSec, stopSec, srcStartNs, srcStopNs, srcLenNs, slipped?: { ms, stopTick } }].
   * Devuelve [{ id, op: 'slip' | 'move' | 'trimSlip' | 'slipBack', ms, toSec? , stopTick? }] en el orden
   * en que hay que hacerlo (hacia atrás empezando por el último al retrasar, para no pisar el siguiente).
   */
  clipPlan(clips, ms) {
    if (!ms) return [];
    const need = Math.abs(ms) * 1e6, out = [];
    for (const c of clips) {
      if (ms > 0 && c.slipped?.ms > 0) {
        const back = Math.min(ms, c.slipped.ms);
        out.push({ id: c.id, op: 'slipBack', ms: back, stopTick: c.slipped.stopTick });
        if (ms - back > 1e-9) out.push({ id: c.id, op: 'move', ms: ms - back, toSec: c.startSec + (ms - back) / 1000 });
      } else if (ms > 0 && c.srcStartNs >= need) out.push({ id: c.id, op: 'slip', ms });
      else if (ms > 0) out.push({ id: c.id, op: 'move', ms, toSec: c.startSec + ms / 1000 });
      else if (c.srcLenNs - c.srcStopNs >= need) out.push({ id: c.id, op: 'slip', ms });
      else if (c.startSec + ms / 1000 >= -1e-9) out.push({ id: c.id, op: 'move', ms, toSec: Math.max(0, c.startSec + ms / 1000) });
      else out.push({ id: c.id, op: 'trimSlip', ms });
    }
    const pos = new Map(clips.map((c) => [c.id, c.startSec]));
    const moves = out.filter((o) => o.op === 'move').sort((a, b) => (ms > 0 ? pos.get(b.id) - pos.get(a.id) : pos.get(a.id) - pos.get(b.id)));
    return [...out.filter((o) => o.op !== 'move'), ...moves];
  },

  // ---------- Mover el audio dentro de un clip ----------
  /**
   * Adelanta `ms` el audio de un clip SIN mover el clip: le recorta `ms` del final y desliza el audio
   * dentro (clip.slip). Sirve para el clip que está al inicio de la sesión, que no se puede mover antes
   * de 0: el efecto es el mismo que moverlo y cortar lo que quedaría antes del inicio.
   * Devuelve el `stop` (ticks) original, para poder deshacerlo con slipBack.
   */
  async slipEarlier(clip, ms, tl) {
    const start = clip.start.value, stop = clip.stop.value;
    const s0 = tl.seconds(start), s1 = tl.seconds(stop);
    if (!(ms > 0)) return stop;
    if (s1 - s0 <= ms / 1000 + 0.001) throw Object.assign(new Error('clip too short'), { code: 'clipShort' });
    await clip.trim(start, Math.round(tl.tickAtSeconds(s1 - ms / 1000)));
    await clip.slip(-Math.round(ms * 1e6));
    return stop;
  },

  /** Deshace slipEarlier: retrasa `ms` el audio dentro del clip y le devuelve el final (sin pasar de `stopTick`). */
  async slipBack(clip, ms, tl, stopTick) {
    if (!(ms > 0)) return;
    await clip.slip(Math.round(ms * 1e6));
    let to = Math.round(tl.tickAtSeconds(tl.seconds(clip.stop.value) + ms / 1000));
    if (Number.isFinite(stopTick)) to = Math.min(to, stopTick);
    if (to > clip.stop.value) await clip.trim(clip.start.value, to);
  },

  /** Mezcla a mono de un AudioBuffer (o lista de canales) entre [start, start+len), con ceros fuera. */
  monoSlice(channels, start, len) {
    const out = new Float32Array(len);
    const k = channels.length;
    for (const ch of channels) {
      for (let i = 0; i < len; i++) {
        const j = start + i;
        if (j >= 0 && j < ch.length) out[i] += ch[j] / k;
      }
    }
    return out;
  },

  /** Rango del mando POSICIÓN (ms a cada lado de la referencia). */
  POSITION_MS: 30,

  /**
   * Retardos para que la pista `id` quede `posMs` respecto a la referencia `refId` (positivo = más tarde).
   * LUNA no adelanta con retardos negativos (medido: −5 ms no cambia la mezcla, +5 ms la retrasa 5,01 ms),
   * así que para adelantar se retrasa todo el grupo y la pista más adelantada queda a 0.
   * `tracks`: [{ id, offMs }] del grupo (solo las que tienen retardo). Devuelve [{ id, offMs }] solo de las que cambian.
   */
  positionPlan(tracks, id, refId, posMs) {
    const ref = tracks.find((t) => t.id === refId);
    if (!ref || id === refId || !tracks.some((t) => t.id === id)) return [];
    const next = new Map(tracks.map((t) => [t.id, t.offMs]));
    next.set(id, ref.offMs + posMs);
    const min = Math.min(...next.values());
    if (min !== 0) for (const [k, v] of next) next.set(k, v - min); // sin negativos y sin retardo de más
    const r4 = (v) => Math.round(v * 10000) / 10000;
    return tracks.filter((t) => Math.abs(next.get(t.id) - t.offMs) > 1e-4).map((t) => ({ id: t.id, offMs: r4(Math.max(0, next.get(t.id))) }));
  },
  // ---------- Graves en mono: bombo + bajo (o dos micros/capas de graves) ----------
  // Escuchar los graves juntos en mono, probar las dos polaridades y, si no basta, mover uno unos ms hasta que los golpes se refuercen.
  // Medida: ganancia de la suma en mono por debajo de LOW_HZ, solo donde suena el golpe de A:
  //   g = 10·log10( Σ(a + s·b_d)² / Σ(a² + b_d²) )   0 dB = no se ayudan ni se estorban; +3 dB = se suman del todo; negativo = se restan.
  // d > 0: B más tarde. Se trabaja a unos 6 kHz (pasa bajos LR4 a 150 Hz y diezmado).
  LOW_HZ: 150,
  LOW_MAX_MS: 10,
  LOW_MIN_GAIN_DB: 0.5,   // mejora mínima que justifica mover algo
  LOW_STABLE_MS: 0.5,     // el mejor punto de cada parte del tramo no se separa más que esto

  /** Pasa bajos Linkwitz-Riley de 4.º orden (dos Butterworth de 2.º orden). */
  lowPass(x, sampleRate, hz = AddOnLogic.LOW_HZ) {
    const w = (2 * Math.PI * hz) / sampleRate, c = Math.cos(w), al = Math.sin(w) / (2 * Math.SQRT1_2), a0 = 1 + al;
    const b0 = (1 - c) / 2 / a0, b1 = (1 - c) / a0, a1 = (-2 * c) / a0, a2 = (1 - al) / a0;
    let y = x;
    for (let pass = 0; pass < 2; pass++) {
      const out = new Float32Array(y.length); let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
      for (let i = 0; i < y.length; i++) { const v = b0 * y[i] + b1 * x1 + b0 * x2 - a1 * y1 - a2 * y2; x2 = x1; x1 = y[i]; y2 = y1; y1 = v; out[i] = v; }
      y = out;
    }
    return y;
  },

  /**
   * a, b: mismo intervalo de la línea de tiempo (Float32Array, mono). Devuelve la curva de ganancia frente al
   * desplazamiento de B (normal e invertida), los golpes de A y el mejor punto de cada tercio del tramo.
   */
  lowEnd(a, b, sampleRate, { maxMs = AddOnLogic.LOW_MAX_MS, hz = AddOnLogic.LOW_HZ, parts = 3 } = {}) {
    const f = Math.max(1, Math.floor(sampleRate / 6000)), fs = sampleRate / f;
    const dec = (x) => { const y = AddOnLogic.lowPass(x, sampleRate, hz), z = new Float32Array(Math.floor(y.length / f)); for (let i = 0; i < z.length; i++) z[i] = y[i * f]; return z; };
    const A = dec(a), B = dec(b), n = Math.min(A.length, B.length), D = Math.round((maxMs / 1000) * fs);
    // Golpes de A: envolvente (subida inmediata, caída de 10 ms) a menos de 20 dB de su máximo.
    const env = new Float32Array(n), k = 1 - Math.exp(-1 / (0.01 * fs)); let e = 0, mx = 0;
    for (let i = 0; i < n; i++) { const v = Math.abs(A[i]); e = v > e ? v : e + k * (v - e); env[i] = e; if (e > mx) mx = e; }
    const empty = { fs, ms: [], norm: [], inv: [], hits: [], parts: [], relDb: -Infinity, n: 0 };
    if (mx < 1e-6) return empty; // A en silencio
    const th = mx * 0.1, hits = [], idx = [];
    for (let i = D; i < n - D;) {
      if (env[i] < th) { i++; continue; }
      let j = i; while (j < n - D && env[j] >= th) j++;
      if (j - i >= 0.02 * fs) { hits.push({ i0: idx.length, i1: idx.length + (j - i), t: (i * f) / sampleRate }); for (let q = i; q < j; q++) idx.push(q); }
      i = j + 1;
    }
    if (!idx.length) return empty;
    let Ea = 0; for (const i of idx) Ea += A[i] * A[i];
    // Para cada desplazamiento: energía de B y producto cruzado, por golpe (así salen golpes y tercios sin repetir).
    const ms = [], Eb = [], X = [];
    for (let d = -D; d <= D; d++) {
      const eb = new Float64Array(hits.length), x = new Float64Array(hits.length);
      hits.forEach((h, k2) => { let s1 = 0, s2 = 0; for (let q = h.i0; q < h.i1; q++) { const i = idx[q], v = B[i - d]; s1 += v * v; s2 += A[i] * v; } eb[k2] = s1; x[k2] = s2; });
      ms.push((d / fs) * 1000); Eb.push(eb); X.push(x);
    }
    const ea = hits.map((h) => { let s1 = 0; for (let q = h.i0; q < h.i1; q++) s1 += A[idx[q]] ** 2; return s1; });
    const gain = (k2, from, to, sgn) => { let p = 0, x = 0, q = 0; for (let h = from; h < to; h++) { p += ea[h]; q += Eb[k2][h]; x += X[k2][h]; } return p + q > 0 ? 10 * Math.log10(Math.max(1e-9, p + q + 2 * sgn * x) / (p + q)) : 0; };
    const curve = (from, to) => ({ norm: ms.map((_, k2) => gain(k2, from, to, 1)), inv: ms.map((_, k2) => gain(k2, from, to, -1)) });
    const all = curve(0, hits.length);
    const cut = (p) => Math.round((hits.length * p) / parts);
    const partsOut = hits.length >= parts * 2 ? Array.from({ length: parts }, (_, p) => curve(cut(p), cut(p + 1))) : [];
    const i0 = D; let EbNow = 0; for (let h = 0; h < hits.length; h++) EbNow += Eb[i0][h];
    return {
      fs, ms, norm: all.norm, inv: all.inv, parts: partsOut, n: hits.length, relDb: 10 * Math.log10(Math.max(1e-12, EbNow) / Ea),
      /** Ganancia de cada golpe con B desplazada `dMs` y polaridad relativa `inv`. */
      hitsAt: (dMs, inv) => { const k2 = AddOnLogic.lowIndex(ms, dMs); return hits.map((h, j) => ({ t: h.t, db: gain(k2, j, j + 1, inv ? -1 : 1) })); },
    };
  },

  /** Índice del desplazamiento más cercano a dMs en la lista `ms`. */
  lowIndex(ms, dMs) {
    if (!ms.length) return -1;
    const step = ms.length > 1 ? ms[1] - ms[0] : 1;
    return Math.max(0, Math.min(ms.length - 1, Math.round((dMs - ms[0]) / step)));
  },

  /**
   * Veredicto. nowMs/nowInv: cómo suenan ahora (B respecto a A). minMs: lo mínimo alcanzable (con retardos,
   * B no puede ir antes que A sin retrasar A). Devuelve
   *   { kind: 'noHits' | 'noLow' | 'fix' | 'earlier' | 'aligned' | 'varies', now, best: { ms, inv, db }, free: { ms, inv, db }, cancel, worst }
   * 'fix': hay un punto estable (los tercios coinciden) y mejora al menos LOW_MIN_GAIN_DB.
   * 'varies': cada parte pide algo distinto: no hay desplazamiento fijo que lo arregle (bombo y bajo tocando notas distintas).
   */
  lowVerdict(r, { nowMs = 0, nowInv = false, minMs = -Infinity, maxMs = Infinity } = {}) {
    if (!r.n) return { kind: 'noHits' };
    const i0 = AddOnLogic.lowIndex(r.ms, nowMs), now = { ms: r.ms[i0], inv: nowInv, db: (nowInv ? r.inv : r.norm)[i0] };
    // Mejor punto; entre los que quedan a menos de 0,05 dB del mejor, el más cercano a como está (mover menos).
    const pick = (c, lo, hi) => {
      const cand = []; r.ms.forEach((m, k) => { if (m >= lo - 1e-9 && m <= hi + 1e-9) for (const inv of [false, true]) cand.push({ ms: m, inv, db: (inv ? c.inv : c.norm)[k] }); });
      if (!cand.length) return null;
      const top = Math.max(...cand.map((x) => x.db)), cost = (x) => Math.abs(x.ms - now.ms) + (x.inv !== now.inv ? 0.05 : 0);
      return cand.filter((x) => x.db >= top - 0.05).reduce((a, x) => (cost(x) < cost(a) ? x : a));
    };
    const best = pick(r, minMs, maxMs) ?? now, free = pick(r, -Infinity, Infinity);
    const hits = r.hitsAt(now.ms, now.inv), cancel = hits.filter((h) => h.db < -1).length, worst = Math.min(...hits.map((h) => h.db));
    const base = { now, best, free, cancel, worst, n: r.n };
    if (r.relDb < -30) return { kind: 'noLow', ...base };
    const ps = r.parts.map((c) => pick(c, -Infinity, Infinity));
    const stable = ps.length > 0 && ps.every((p) => p.inv === ps[0].inv && Math.abs(p.ms - ps[0].ms) <= AddOnLogic.LOW_STABLE_MS);
    if (!stable) return { kind: 'varies', ...base, parts: ps };
    if (best.db - now.db >= AddOnLogic.LOW_MIN_GAIN_DB) return { kind: 'fix', ...base, parts: ps };
    // Mejoraría, pero solo adelantando B (con retardos no se puede sin retrasar A): hace falta «Mover clips».
    if (free.db - now.db >= AddOnLogic.LOW_MIN_GAIN_DB) return { kind: 'earlier', ...base, parts: ps };
    return { kind: 'aligned', ...base, parts: ps };
  },
};

globalThis.AddOnLogic = AddOnLogic;
