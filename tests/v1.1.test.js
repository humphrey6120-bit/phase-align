// Phase Align 1.1: fiabilidad en varios tramos, micros de ambiente, audio deslizado dentro del clip y
// lo que se guarda en la sesión. `npm test`, sin LUNA (el motor simulado del SDK hace de LUNA).
import { describe, expect, it } from 'vitest';
import { Luna } from '@uaudio/luna-builder-sdk';

globalThis.Luna = Luna;
await import('../logic.js');
const L = globalThis.AddOnLogic;

const SR = 48000;
/** Ráfagas de ruido con huecos: zonas fuertes y flojas, como una canción. */
function song(seconds, seed = 11) {
  const out = new Float32Array(seconds * SR);
  let s = seed;
  for (let i = 0; i < out.length; i++) {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    const sec = Math.floor(i / SR);
    const level = [0.1, 1, 0.05, 0.6, 0.02, 0.9, 0.1, 0.3][sec % 8];
    out[i] = (s / 0x7fffffff - 0.5) * level;
  }
  return out;
}
const delay = (x, k) => { const y = new Float32Array(x.length); for (let i = 0; i < x.length; i++) y[i] = x[i - k] ?? 0; return y; };

describe('Tramos de comprobación', () => {
  it('elige las zonas más fuertes, sin solaparse, de más a menos fuerte', () => {
    const x = song(16);
    const w = L.loudWindows(x, SR, 1, 3);
    expect(w).toHaveLength(3);
    expect(w[0]).toEqual(L.loudestWindow(x, SR, 1));
    for (let i = 0; i < w.length; i++) for (let j = i + 1; j < w.length; j++) {
      expect(w[i].start + w[i].length <= w[j].start || w[j].start + w[j].length <= w[i].start).toBe(true);
    }
    // Los segundos 1 y 9 (nivel 1) antes que los 5 y 13 (0,9).
    expect([Math.round(w[0].start / SR), Math.round(w[1].start / SR)].sort((a, b) => a - b)).toEqual([1, 9]);
  });

  it('con poco audio devuelve lo que hay', () => {
    const x = song(1);
    expect(L.loudWindows(x, SR, 5, 3)).toEqual([{ start: 0, length: x.length }]);
  });

  it('el mismo retardo medido en tres tramos de una pista real da una medida fiable', () => {
    const ref = song(16), x = delay(ref, 37), margin = Math.round(0.01 * SR);
    const measures = L.loudWindows(ref, SR, 1, 3).map((w) => {
      const r = L.bestAlignment(ref.slice(w.start, w.start + w.length), x.slice(w.start - margin, w.start + w.length + margin), margin, SR);
      return { lag: r.lag, corr: r.corr };
    });
    expect(measures.map((m) => m.lag)).toEqual([37, 37, 37]);
    expect(L.reliability(measures, SR).level).toBe('sure');
  });
});

describe('Fiabilidad', () => {
  it('fiable, aceptable o dudosa según cuánto difieren los tramos', () => {
    expect(L.reliability([{ lag: 10, corr: 0.9 }, { lag: 11, corr: 0.8 }, { lag: 10, corr: 0.85 }], SR)).toMatchObject({ level: 'sure', n: 3 });
    expect(L.reliability([{ lag: 10, corr: 0.9 }, { lag: 18, corr: 0.8 }], SR).level).toBe('check');
    expect(L.reliability([{ lag: 10, corr: 0.9 }, { lag: 60, corr: 0.8 }], SR).level).toBe('doubtful');
  });

  it('si la polaridad cambia de un tramo a otro, es dudosa', () => {
    expect(L.reliability([{ lag: 10, corr: 0.7 }, { lag: 10, corr: -0.6 }], SR).level).toBe('doubtful');
  });

  it('los tramos sin relación no cuentan; con un solo tramo no hay fiabilidad', () => {
    expect(L.reliability([{ lag: 10, corr: 0.9 }, { lag: 300, corr: 0.05 }], SR)).toBeNull();
    expect(L.reliability([{ lag: 10, corr: 0.9 }], SR)).toBeNull();
  });

  it('a 96 kHz los umbrales siguen siendo los mismos en ms', () => {
    expect(L.reliability([{ lag: 0, corr: 0.9 }, { lag: 4, corr: 0.9 }], 96000).level).toBe('sure'); // 0,042 ms
    expect(L.reliability([{ lag: 0, corr: 0.9 }, { lag: 6, corr: 0.9 }], 96000).level).toBe('check'); // 0,0625 ms
  });
});

describe('Micros de ambiente y qué se marca solo', () => {
  it('reconoce los nombres habituales de ambientes y micros lejanos', () => {
    for (const n of ['Room L', 'ROOM_R', 'Amb', 'Ambiente', 'Ambience', 'Drum Far', 'Hall', 'Sala', 'Trash', 'Lejano', 'RoomMono'])
      expect(L.isDistant(n), n).toBe(true);
    for (const n of ['Kick In', 'Snare Top', 'OH L', 'Bass DI', 'Gtr 57', 'Lead Vox', 'Fareed', 'Ambar'])
      expect(L.isDistant(n), n).toBe(false);
    expect(L.role('Room L')).toBe('roleRoom');
  });

  it('marca las pistas a corregir, salvo las dudosas y los ambientes', () => {
    expect(L.preselect({ state: 'outOfPhase', reliability: { level: 'sure' }, name: 'Snare Bottom' })).toBe(true);
    expect(L.preselect({ state: 'inverted', reliability: null, name: 'Kick Out' })).toBe(true);
    expect(L.preselect({ state: 'partial', reliability: { level: 'check' }, name: 'OH L' })).toBe(true);
    expect(L.preselect({ state: 'outOfPhase', reliability: { level: 'doubtful' }, name: 'Tom 1' })).toBe(false);
    expect(L.preselect({ state: 'outOfPhase', reliability: { level: 'sure' }, name: 'Room L' })).toBe(false);
    expect(L.preselect({ state: 'inPhase', reliability: { level: 'sure' }, name: 'Tom 1' })).toBe(false);
  });
});

/** Sesión simulada con una pista y una toma que empieza en 0 y ocupa todo su archivo. */
async function mockSession() {
  const engine = new Luna.MockEngine();
  engine.addSession('s', { name: 'S', tracks: ['Kick'] });
  const trackUid = engine.children('/sessions/s/tracks')[0];
  engine.finishTake('s', trackUid, { startTick: 0, stopTick: 96e9 * 8 });
  const luna = await Luna.connect({ port_: engine.port() });
  await luna.sessions.ready();
  const session = luna.sessions.current();
  await session.ready();
  await session.tracks.load();
  await session.playlists.load();
  await session.musical.ready();
  const track = session.tracks.items.find((x) => x.id === trackUid);
  const lane = session.playlistFor(track);
  await lane.clips.load();
  return { engine, session, tl: session.musical.timeline, clip: lane.clips.items[0] };
}

describe('Adelantar el audio de un clip que empieza en 0', () => {
  it('recorta el final, adelanta el audio dentro y Deshacer lo deja como estaba', async () => {
    const { clip, tl } = await mockSession();
    const start = clip.start.value, stop = clip.stop.value, src = clip.sourceStart.value;
    const ms = 1.5;
    const oldStop = await L.slipEarlier(clip, ms, tl);
    expect(oldStop).toBe(stop);
    expect(clip.start.value).toBe(start); // el clip no se mueve
    expect(tl.seconds(stop) - tl.seconds(clip.stop.value)).toBeCloseTo(ms / 1000, 6);
    expect(clip.sourceStart.value - src).toBeCloseTo(ms * 1e6, -3); // el audio suena 1,5 ms antes
    await L.slipBack(clip, ms, tl, oldStop);
    expect(clip.start.value).toBe(start);
    expect(clip.stop.value).toBe(stop);
    expect(Math.abs(clip.sourceStart.value - src)).toBeLessThan(1e9 / SR);
  });

  it('no lo hace si el clip es más corto que el desplazamiento', async () => {
    const { clip, tl } = await mockSession();
    const len = (tl.seconds(clip.stop.value) - tl.seconds(clip.start.value)) * 1000;
    await expect(L.slipEarlier(clip, len, tl)).rejects.toMatchObject({ code: 'clipShort' });
  });
});

describe('Lo que se guarda en la sesión', () => {
  it('session.storage guarda y devuelve los datos de Phase Align', async () => {
    const { session } = await mockSession();
    const ctx = session.storage.context('com.juanbru.phasealign.session');
    await ctx.load();
    expect(ctx.value('work', 'selected').value).toBeUndefined();
    await ctx.add('work', 'selected', { t1: true });
    await ctx.set('work', 'undo', [[{ id: 't1', offMs: 0, shift: 0, invert: false }]]).catch(async () => {
      await ctx.add('work', 'undo', [[{ id: 't1', offMs: 0, shift: 0, invert: false }]]);
    });
    expect(ctx.value('work', 'selected').value).toEqual({ t1: true });
    expect(ctx.value('work', 'undo').value).toEqual([[{ id: 't1', offMs: 0, shift: 0, invert: false }]]);
  });
});
