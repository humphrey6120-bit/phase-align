// Phase Align: lógica con señales sintéticas. `npm test`, sin LUNA.
import { describe, expect, it } from 'vitest';
import { Luna } from '@uaudio/luna-builder-sdk';

globalThis.Luna = Luna;
await import('../logic.js');
const L = globalThis.AddOnLogic;

/** Señal de banda ancha reproducible, con más graves que agudos (como un instrumento). */
function noise(n, seed = 7) {
  const out = new Float32Array(n);
  let s = seed, a = 0, b = 0;
  for (let i = 0; i < n; i++) {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    const w = s / 0x7fffffff - 0.5;
    a = 0.97 * a + w; b = 0.6 * b + a;
    out[i] = b * 0.05;
  }
  return out;
}
/** Tramo de x con `margin` de más a cada lado (como lo prepara main.js) a partir de una señal larga. */
const withMargin = (src, start, n, margin) => src.slice(start - margin, start + n + margin);
/** Retrasa una señal k muestras (positivo = más tarde). */
const delay = (x, k) => { const y = new Float32Array(x.length); for (let i = 0; i < x.length; i++) y[i] = x[i - k] ?? 0; return y; };

const SR = 48000;
const src = noise(SR * 3);
const start = SR, n = SR, margin = Math.round(0.005 * SR); // 1 s de tramo, ±5 ms
const ref = src.slice(start, start + n);

describe('Las tres pruebas del encargo', () => {
  it('dos pistas idénticas: correlación +1,00 y retardo 0', () => {
    const r = L.bestAlignment(ref, withMargin(src, start, n, margin), margin, SR);
    expect(r.lag).toBe(0);
    expect(r.corr).toBeCloseTo(1, 4);
    expect(L.status(r.corr)).toBe('inPhase');
  });

  it('pista con la polaridad invertida: correlación −1,00', () => {
    const inv = src.map((v) => -v);
    const r = L.bestAlignment(ref, withMargin(inv, start, n, margin), margin, SR);
    expect(r.lag).toBe(0);
    expect(r.corr).toBeCloseTo(-1, 4);
    expect(L.status(r.corr)).toBe('inverted');
  });

  it('retardo conocido de 1 ms: lo detecta (48 muestras) y el plan lo corrige', () => {
    const late = delay(src, 48);
    const x = withMargin(late, start, n, margin);
    const r = L.bestAlignment(ref, x, margin, SR);
    expect(r.lag).toBe(48);
    expect(L.samplesToMs(r.lag, SR)).toBeCloseTo(1, 6);
    expect(r.corr).toBeGreaterThan(0.99);
    // Antes de corregir, lo que suena ahora (offsets a 0) está peor que en la alineación óptima.
    const corrAt = (lag) => L.pearsonAt(ref, x, margin, lag, n);
    const before = L.currentCorrelation(corrAt, { offMs: 0, refOffMs: 0, invert: false, refInvert: false, sampleRate: SR });
    expect(before).toBeLessThan(r.corr);
    // El plan: la pista llega tarde 1 ms → no se adelanta (nada negativo): se retrasa 1 ms la referencia.
    const plan = L.alignmentPlan([
      { id: 'ref', isRef: true, analysed: true, offMs: 0, invert: false },
      { id: 'x', selected: true, analysed: true, lagMs: L.samplesToMs(r.lag, SR), corr: r.corr, offMs: 0, invert: false },
    ]);
    expect(plan).toEqual([{ id: 'ref', offMs: 1, invert: false }]);
    // Con ese plan aplicado, lo que suena queda alineado.
    const after = L.currentCorrelation(corrAt, { offMs: 0, refOffMs: 1, invert: false, refInvert: false, sampleRate: SR });
    expect(after).toBeCloseTo(r.corr, 6);
  });
});

describe('Correlación cruzada', () => {
  it('a 96 kHz también: 1 ms = 96 muestras', () => {
    const SR2 = 96000;
    const s2 = noise(SR2 * 2, 3);
    const m2 = Math.round(0.005 * SR2);
    const r2 = s2.slice(SR2 / 2, SR2 / 2 + SR2);
    const r = L.bestAlignment(r2, withMargin(delay(s2, 96), SR2 / 2, SR2, m2), m2, SR2);
    expect(r.lag).toBe(96);
  });

  it('pista adelantada 2,5 ms: retardo negativo', () => {
    const r = L.bestAlignment(ref, withMargin(delay(src, -120), start, n, margin), margin, SR);
    expect(r.lag).toBe(-120);
  });

  it('con ruido y atenuada sigue encontrando el retardo; la correlación baja', () => {
    const other = noise(SR * 3, 99);
    const mixed = delay(src, 30).map((v, i) => 0.4 * v + 0.6 * other[i]);
    const r = L.bestAlignment(ref, withMargin(mixed, start, n, margin), margin, SR);
    expect(r.lag).toBe(30);
    expect(r.corr).toBeGreaterThan(0);
    expect(r.corr).toBeLessThan(0.8);
  });

  it('silencio: sin señal (NaN), nunca fuera de −1…+1', () => {
    const r = L.bestAlignment(ref, new Float32Array(n + 2 * margin), margin, SR);
    expect(Number.isNaN(r.corr)).toBe(true);
    expect(L.status(r.corr)).toBe('noSignal');
    const big = src.map((v) => v * 1e6);
    const c = L.pearsonAt(ref, withMargin(big, start, n, margin), margin, 0, n);
    expect(c).toBeLessThanOrEqual(1);
    expect(c).toBeGreaterThanOrEqual(-1);
  });

  it('el tramo con más energía', () => {
    const x = new Float32Array(SR * 4);
    for (let i = SR * 2; i < SR * 3; i++) x[i] = Math.sin(i / 10);
    const w = L.loudestWindow(x, SR, 1);
    expect(w.start).toBe(SR * 2);
    expect(w.length).toBe(SR);
  });

  it('10 s a 96 kHz en un tiempo razonable (< 3 s)', () => {
    const SR2 = 96000;
    const s2 = noise(SR2 * 11, 5);
    const m2 = Math.round(0.005 * SR2);
    const r2 = s2.slice(SR2 / 2, SR2 / 2 + SR2 * 10);
    const t0 = performance.now();
    const r = L.bestAlignment(r2, withMargin(delay(s2, 37), SR2 / 2, SR2 * 10, m2), m2, SR2);
    expect(r.lag).toBe(37);
    expect(performance.now() - t0).toBeLessThan(3000);
  });
});

describe('Graves repetitivos (bombo, bajo): GCC-PHAT no se confunde de pico', () => {
  it('60 Hz con ataques, retardo real de 1,2 ms: lo encuentra con ±10 ms de rango', () => {
    const SR2 = 48000;
    const len = SR2 * 3;
    const sig = new Float32Array(len);
    let seed = 3;
    for (let i = 0; i < len; i++) {
      sig[i] = 0.6 * Math.sin((2 * Math.PI * 60 * i) / SR2);       // grave dominante y periódico
      if (i % 12000 < 200) { seed = (seed * 1103515245 + 12345) & 0x7fffffff; sig[i] += (seed / 0x7fffffff - 0.5) * 0.8; } // ataque
    }
    const m2 = Math.round(0.010 * SR2);
    const k = Math.round(0.0012 * SR2); // 58 muestras
    const r2 = sig.slice(SR2, SR2 * 2);
    const r = L.bestAlignment(r2, withMargin(delay(sig, k), SR2, SR2, m2), m2, SR2);
    expect(r.method).toBe('gcc');
    expect(r.lag).toBe(k);
    expect(r.corr).toBeGreaterThan(0.9);
    // Invertido: mismo retardo, correlación negativa.
    const ri = L.bestAlignment(r2, withMargin(delay(sig, k).map((v) => -v), SR2, SR2, m2), m2, SR2);
    expect(ri.lag).toBe(k);
    expect(ri.corr).toBeLessThan(-0.9);
  });
});

describe('Fase por bandas (informativa)', () => {
  it('un retardo de 0,1 ms da −36° a 1 kHz y casi 0° en graves', () => {
    const SR2 = 96000;
    const s2 = noise(SR2 * 3, 11);
    const m2 = Math.round(0.005 * SR2);
    const r2 = s2.slice(SR2, SR2 * 2);
    const x = withMargin(delay(s2, 9.6 | 0), SR2, SR2, m2); // 9 muestras = 0,09375 ms
    const cs = L.crossSpectrum(r2, x, m2, 0, SR2);
    const at1k = L.phaseBetween(cs, SR2, 900, 1100);
    expect(at1k).toBeCloseTo(-360 * 1000 * (9 / SR2), -0.5); // ≈ −33,75°
    const low = L.bandPhases(cs, SR2)[0].deg;
    expect(Math.abs(low)).toBeLessThan(10);
    expect(L.phaseCurve(cs, SR2)[0].hz).toBeCloseTo(20, 6);
  });

  it('alineado: fase ≈ 0° en todas las bandas', () => {
    const cs = L.crossSpectrum(ref, withMargin(src, start, n, margin), margin, 0, SR);
    for (const b of L.bandPhases(cs, SR)) expect(Math.abs(b.deg)).toBeLessThan(1);
  });
});

describe('Estado, global y plan', () => {
  it('umbrales del encargo', () => {
    expect(L.status(0.85)).toBe('inPhase');
    expect(L.status(0.8)).toBe('inPhase');
    expect(L.status(0.5)).toBe('partial');
    expect(L.status(0.4)).toBe('partial');
    expect(L.status(0.2)).toBe('outOfPhase');
    expect(L.status(-0.3)).toBe('inverted');
    // Añadido: por debajo de ±0,15 no comparten sonido (bajo DI frente a bombo): ni desfasada ni invertida.
    expect(L.status(0.1)).toBe('unrelated');
    expect(L.status(-0.05)).toBe('unrelated');
  });

  it('correlación global: media de lo que suena ahora, sin la referencia ni pistas sin señal', () => {
    expect(L.globalCorrelation([{ isRef: true, corrNow: 1 }, { corrNow: 0.8 }, { corrNow: 0.4 }, { corrNow: NaN }])).toBeCloseTo(0.6, 6);
    expect(L.globalCorrelation([{ isRef: true, corrNow: 1 }, { corrNow: 0.8 }, { corrNow: 0.02, corrBest: 0.03 }])).toBeCloseTo(0.8, 6); // sin relación: no cuenta
    expect(Number.isNaN(L.globalCorrelation([{ isRef: true, corrNow: 1 }]))).toBe(true); // una sola pista
  });

  it('plan: invierte la polaridad, adelanta sin negativos y respeta las pistas no elegidas', () => {
    const rows = [
      { id: 'ref', isRef: true, analysed: true, offMs: 0, invert: false },
      { id: 'early', selected: true, analysed: true, lagMs: -0.5, corr: 0.9, offMs: 0, invert: false },   // llega antes: se retrasa
      { id: 'late', selected: true, analysed: true, lagMs: 2, corr: -0.7, offMs: 0, invert: false },      // tarde e invertida
      { id: 'other', selected: false, analysed: true, lagMs: 1, corr: 0.6, offMs: 0.3, invert: false },   // no elegida
      { id: 'noaudio', selected: true, analysed: false, offMs: 0, invert: false },
      { id: 'unrelated', selected: true, analysed: true, lagMs: -8, corr: 0.03, offMs: 0, invert: false }, // bajo DI frente a bombo
    ];
    const plan = L.alignmentPlan(rows);
    const byId = Object.fromEntries(plan.map((p) => [p.id, p]));
    expect(byId.late).toEqual({ id: 'late', offMs: 0, invert: true }); // −2 + 2 de desplazamiento
    expect(byId.ref).toEqual({ id: 'ref', offMs: 2, invert: false });
    expect(byId.early).toEqual({ id: 'early', offMs: 2.5, invert: false });
    expect(byId.other).toEqual({ id: 'other', offMs: 2.3, invert: false }); // mantiene su relación
    expect(byId.noaudio).toBeUndefined();
    // Sin relación: no se alinea ni se invierte; solo acompaña el desplazamiento común para no perder el tiempo.
    expect(byId.unrelated).toEqual({ id: 'unrelated', offMs: 2, invert: false });
    expect(plan.every((p) => p.offMs >= 0)).toBe(true);
  });

  it('plan vacío: sin referencia, sin pistas elegidas o ya alineadas', () => {
    expect(L.alignmentPlan([{ id: 'x', selected: true, analysed: true, lagMs: 1, corr: 0.9, offMs: 0, invert: false }])).toEqual([]);
    expect(L.alignmentPlan([{ id: 'ref', isRef: true, analysed: true, offMs: 0, invert: false }])).toEqual([]);
    expect(L.alignmentPlan([
      { id: 'ref', isRef: true, analysed: true, offMs: 1, invert: false },
      { id: 'x', selected: true, analysed: true, lagMs: 0.5, corr: 0.9, offMs: 0.5, invert: false },
    ])).toEqual([]);
  });

  it('modo Gradual: pasos de 0,1 ms y se para cuando deja de mejorar', () => {
    // Correlación con un pico en 0,35 ms.
    const corr = (ms) => 1 - Math.abs(ms - 0.35);
    expect(L.gradualSteps(0, 0.35, corr)).toEqual([0.1, 0.2, 0.3, 0.35]);
    // Pico local antes del objetivo: se para ahí.
    const bumpy = (ms) => (ms <= 0.2 ? ms : 0.2 - (ms - 0.2));
    expect(L.gradualSteps(0, 1, bumpy)).toEqual([0.1, 0.2]);
    expect(L.gradualSteps(0.5, 0.5, corr)).toEqual([]);
  });

  it('rol por nombre', () => {
    expect(L.role('BD IN_03')).toBe('roleKick');
    expect(L.role('SN TOP1_03')).toBe('roleSnare');
    expect(L.role('OVH_HH_03')).toBe('roleOverhead');
    expect(L.role('ROOM_RIDE_03')).toBe('roleRoom');
    expect(L.role('BASS DI_03')).toBe('roleBass');
    expect(L.role('GUIT_1_03')).toBe('roleGuitar');
    expect(L.role('VOCAL_02')).toBe('roleVocal');
    expect(L.role('Pista 7')).toBe('roleOther');
  });
});

describe('Grupos por bus y referencia automática', () => {
  it('referencia provisional: bombo dentro antes que fuera, caja arriba, DI…', () => {
    const ref = (names) => L.provisionalRef(names.map((name, i) => ({ id: String(i), name })));
    expect(ref(['OVH_HH_03', 'SN TOP1_03', 'BD OUT_03', 'BD IN_03', 'ROOM_RIDE_03'])).toBe('3');
    expect(ref(['SN BOTTOM_03', 'SN TOP1_03', 'TOM 1_03'])).toBe('1');
    expect(ref(['BASS AMP', 'BASS DI_03'])).toBe('1');
    expect(ref(['GUIT_1_03', 'GUIT_2_03'])).toBe('0'); // a igualdad, la primera
    expect(ref([])).toBe(null);
  });

  it('cambia la referencia al micro que recibe antes el sonido, si está bien relacionado', () => {
    expect(L.earlierRef([{ id: 'a', lagMs: 1.2, corr: 0.7 }, { id: 'b', lagMs: -0.8, corr: 0.6 }, { id: 'c', lagMs: -2, corr: 0.1 }])).toBe('b');
    expect(L.earlierRef([{ id: 'a', lagMs: 1.2, corr: 0.7 }, { id: 'b', lagMs: -0.02, corr: 0.9 }])).toBe(null); // casi igual: no cambia
    expect(L.earlierRef([{ id: 'c', lagMs: -2, corr: 0.1 }])).toBe(null); // sin relación: no cuenta
  });

  it('rango automático ±30 ms: encuentra un micro de sala a 25 ms', () => {
    const SR2 = 48000;
    const s2 = noise(SR2 * 3, 21);
    const m2 = Math.round((L.AUTO_RANGE_MS / 1000) * SR2);
    const r = L.bestAlignment(s2.slice(SR2, SR2 * 2), withMargin(delay(s2, 1200), SR2, SR2, m2), m2, SR2);
    expect(r.lag).toBe(1200);
    expect(L.samplesToMs(r.lag, SR2)).toBeCloseTo(25, 6);
  });

  it('resumen de toda la sesión', () => {
    expect(L.countStatuses(['inPhase', 'inPhase', 'partial', 'inverted', 'unrelated', 'noSignal'])).toEqual({ inPhase: 2, partial: 1, outOfPhase: 0, inverted: 1, unrelated: 1 });
  });

  it('mando POSICIÓN: retrasa sin tocar a nadie, y para adelantar retrasa el grupo (LUNA no admite retardos negativos)', () => {
    const tr = [{ id: 'kick', offMs: 0 }, { id: 'oh', offMs: 0 }, { id: 'sn', offMs: 0.5 }];
    expect(L.positionPlan(tr, 'oh', 'kick', 2)).toEqual([{ id: 'oh', offMs: 2 }]);
    // adelantar el overhead 3 ms: la referencia y la caja se retrasan 3 ms, el overhead queda a 0
    const adv = L.positionPlan(tr, 'oh', 'kick', -3);
    expect(adv).toEqual([{ id: 'kick', offMs: 3 }, { id: 'sn', offMs: 3.5 }]);
    // volver a 0 desde ahí: se deshace el desplazamiento del grupo
    const now = tr.map((t) => ({ ...t, offMs: adv.find((a) => a.id === t.id)?.offMs ?? t.offMs }));
    const back = L.positionPlan(now, 'oh', 'kick', 0);
    const fin = now.map((t) => back.find((b) => b.id === t.id)?.offMs ?? t.offMs);
    expect(fin).toEqual([0, 0, 0.5]);
    expect(L.positionPlan(tr, 'kick', 'kick', 5)).toEqual([]);
  });

  it('estado según el mejor punto de cada pista: bombo dentro/fuera con poco parecido puede estar EN FASE', () => {
    expect(L.alignState(0.28, 0.28)).toBe('inPhase');
    expect(L.alignState(0.28, 0.2)).toBe('partial');
    expect(L.alignState(0.28, -0.05)).toBe('outOfPhase');
    expect(L.alignState(-0.6, -0.6)).toBe('inverted');
    expect(L.alignState(0.05, 0.05)).toBe('unrelated');
  });

  it('con «Mover clips» el plan puede adelantar una pista sin retrasar a nadie', () => {
    const rows = [
      { id: 'kick', isRef: true, analysed: true, lagMs: 0, corr: 1, offMs: 0, invert: false },
      { id: 'oh', selected: true, analysed: true, lagMs: 3, corr: 0.7, offMs: 0, invert: false },
      { id: 'sn', selected: false, analysed: true, lagMs: 1, corr: 0.6, offMs: 0, invert: false },
    ];
    expect(L.alignmentPlan(rows, { allowNegative: true })).toEqual([{ id: 'oh', offMs: -3, invert: false }]);
    expect(L.alignmentPlan(rows).map((p) => p.id).sort()).toEqual(['kick', 'sn']);
  });

  it('un desfase en el borde del rango no se aplica (fue lo que retrasó toda una sesión 30 ms)', () => {
    expect(L.atEdge(1323, 1323)).toBe(true);
    expect(L.atEdge(-1300, 1323)).toBe(true);
    expect(L.atEdge(400, 1323)).toBe(false);
    const rows = [
      { id: 'kick', isRef: true, analysed: true, lagMs: 0, corr: 1, offMs: 0, invert: false },
      { id: 'room', selected: true, analysed: true, lagMs: -30, corr: 0.3, edge: true, offMs: 0, invert: false },
    ];
    expect(L.alignmentPlan(rows)).toEqual([]);
  });
});

describe('Graves en mono (bombo + bajo)', () => {
  /** Bombo sintético: golpes de 55 Hz que caen, cada 0,5 s, con un clic arriba. */
  const golpes = (n, sr, { hz = 55, dMs = 0, sgn = 1, cada = 0.5 } = {}) => {
    const x = new Float32Array(n), d = Math.round((dMs / 1000) * sr);
    for (let t0 = Math.round(0.1 * sr); t0 < n; t0 += Math.round(cada * sr)) for (let i = 0; i < 0.25 * sr; i++) { const j = t0 + d + i; if (j >= 0 && j < n) x[j] += sgn * Math.exp(-i / (0.06 * sr)) * (Math.sin((2 * Math.PI * hz * i) / sr) + 0.2 * Math.sin((2 * Math.PI * 3000 * i) / sr)); }
    return x;
  };
  const n = SR * 6;
  it('dos micros del mismo bombo en fase: se suman casi +3 dB y no hay nada que hacer', () => {
    const r = L.lowEnd(golpes(n, SR), golpes(n, SR), SR), v = L.lowVerdict(r, { minMs: 0 });
    expect(v.kind).toBe('aligned'); expect(v.now.db).toBeGreaterThan(2.8); expect(v.cancel).toBe(0); expect(r.n).toBeGreaterThan(8);
  });
  it('el segundo micro invertido: se restan, y la solución es invertirlo sin moverlo', () => {
    const v = L.lowVerdict(L.lowEnd(golpes(n, SR), golpes(n, SR, { sgn: -1 }), SR), { minMs: 0 });
    expect(v.kind).toBe('fix'); expect(v.now.db).toBeLessThan(-6); expect(v.best.inv).toBe(true); expect(Math.abs(v.best.ms)).toBeLessThan(0.2); expect(v.cancel).toBe(v.n);
  });
  it('el segundo micro llega 3 ms tarde: hay que adelantarlo; con retardos no se puede («Mover clips»)', () => {
    const r = L.lowEnd(golpes(n, SR), golpes(n, SR, { dMs: 3, sgn: -1 }), SR);
    const libre = L.lowVerdict(r, {}), conRetardos = L.lowVerdict(r, { minMs: 0 });
    expect(libre.kind).toBe('fix'); expect(Math.abs(libre.best.ms + 3)).toBeLessThanOrEqual(0.6); expect(libre.best.inv).toBe(true); // a ±0,6 ms la suma cambia < 0,05 dB: mueve lo mínimo
    expect(libre.best.db).toBeGreaterThanOrEqual(Math.max(...r.inv) - 0.05);
    expect(['earlier', 'fix']).toContain(conRetardos.kind); expect(Math.abs(conRetardos.free.ms + 3)).toBeLessThanOrEqual(0.6);
    if (conRetardos.kind === 'fix') expect(conRetardos.best.ms).toBeGreaterThanOrEqual(0);
  });
  it('bajo con notas distintas en cada golpe: no hay un desplazamiento fijo', () => {
    const b = new Float32Array(n), notas = [41, 49, 55, 62, 73, 44, 58, 65, 52, 47, 69, 39];
    for (let k = 0; k * 0.5 * SR < n; k++) { const f = notas[k % notas.length], t0 = Math.round((0.1 + k * 0.5) * SR); for (let i = 0; i < 0.45 * SR && t0 + i < n; i++) b[t0 + i] += 0.8 * Math.sin((2 * Math.PI * f * i) / SR + k); }
    const v = L.lowVerdict(L.lowEnd(golpes(n, SR), b, SR), { minMs: 0 });
    expect(v.kind).toBe('varies'); expect(v.cancel).toBeGreaterThan(0);
  });
  it('sin golpes o sin graves en B', () => {
    expect(L.lowVerdict(L.lowEnd(new Float32Array(n), golpes(n, SR), SR)).kind).toBe('noHits');
    const agudo = new Float32Array(n).map((_, i) => 0.5 * Math.sin((2 * Math.PI * 4000 * i) / SR));
    expect(L.lowVerdict(L.lowEnd(golpes(n, SR), agudo, SR)).kind).toBe('noLow');
  });
  it('la ganancia de ahora sigue al retardo y la polaridad actuales', () => {
    const r = L.lowEnd(golpes(n, SR), golpes(n, SR, { dMs: 2 }), SR);
    expect(L.lowVerdict(r, { nowMs: -2 }).now.db).toBeGreaterThan(2.8); // B ya va 2 ms antes: compensa
    expect(L.lowVerdict(r, { nowMs: -2, nowInv: true }).now.db).toBeLessThan(-6);
  });
});
