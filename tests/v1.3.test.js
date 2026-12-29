// Phase Align 1.3: propuesta de pistas y referencia, corrección clip a clip y lectura de WAV por trozos. `npm test`, sin LUNA.
import { describe, expect, it } from 'vitest';
import { Luna } from '@uaudio/luna-builder-sdk';

globalThis.Luna = Luna;
await import('../logic.js');
const L = globalThis.AddOnLogic;

const tracks = (names) => names.map((name, i) => ({ id: `t${i}`, name }));
const nameOf = (list, id) => list.find((m) => m.id === id)?.name;

describe('propuesta de pistas y referencia', () => {
  it('batería: referencia la caja de arriba; se proponen las de batería sin las salas', () => {
    const g = tracks(['BD IN', 'BD OUT', 'SN TOP', 'SN BOT', 'OH L', 'OH R', 'ROOM', 'Bass DI', 'Vox']);
    const s = L.suggest(g);
    expect(s.kind).toBe('drums');
    expect(nameOf(g, s.refId)).toBe('SN TOP');
    expect([...s.picks].map((id) => nameOf(g, id)).sort()).toEqual(['BD IN', 'BD OUT', 'OH L', 'OH R', 'SN BOT']);
  });
  it('guion bajo: HH_03 es charles, BD IN_03 bombo', () => {
    expect(['HH_03', 'BD IN_03', 'SN TOP1_03', 'OVH_HH'].map(L.role)).toEqual(['roleHihat', 'roleKick', 'roleSnare', 'roleOverhead']);
  });
  it('nombres cortos (SnT, SnB, Rack, Floor, OHS, Hat): referencia SnT', () => {
    const g = tracks(['1 Kick.e_01', '2 KICK SR_01', '3 SnT.e_01', '4 SnB.e_01', '5 Rack.e_01', '6 Floor.e_01', '7 OHS.e_01.L', '7 OHS.e_01.R', '9 Hat.e_01']);
    expect(['3 SnT.e_01', '4 SnB.e_01', '5 Rack.e_01', '6 Floor.e_01', '7 OHS.e_01.L', '9 Hat.e_01'].map(L.role)).toEqual(['roleSnare', 'roleSnare', 'roleTom', 'roleTom', 'roleOverhead', 'roleHihat']);
    const s = L.suggest(g);
    expect(nameOf(g, s.refId)).toBe('3 SnT.e_01');
    expect(s.picks.size).toBe(8);
  });
  it('batería sin caja: un overhead mono', () => {
    const g = tracks(['Kick', 'OH L', 'OH R', 'OH Mono']);
    expect(nameOf(g, L.suggest(g).refId)).toBe('OH Mono');
  });
  it('caja de abajo no es referencia si hay otra caja', () => {
    const g = tracks(['Snare Bottom', 'Snare', 'Kick']);
    expect(nameOf(g, L.suggest(g).refId)).toBe('Snare');
  });
  it('sin batería: micros de ampli contra su DI', () => {
    const g = tracks(['Bass DI', 'SVT', 'Bass Mic']);
    const s = L.suggest(g);
    expect(s.kind).toBe('amp');
    expect(nameOf(g, s.refId)).toBe('Bass DI');
    expect([...s.picks].map((id) => nameOf(g, id)).sort()).toEqual(['Bass Mic', 'SVT']);
  });
  it('guitarra: la DI de guitarra si los micros son de guitarra', () => {
    const g = tracks(['Bass DI', 'Gtr DI', 'Gtr 57', 'Gtr 121']);
    expect(nameOf(g, L.suggest(g).refId)).toBe('Gtr DI');
  });
  it('nada reconocible: sin propuesta', () => {
    expect(L.suggest(tracks(['Vox', 'Piano']))).toBeNull();
  });
  it('preselect: una pista fuera de la propuesta no se marca', () => {
    expect(L.preselect({ state: 'outOfPhase', name: 'Vox', suggested: false })).toBe(false);
    expect(L.preselect({ state: 'outOfPhase', name: 'BD OUT', suggested: true })).toBe(true);
    expect(L.preselect({ state: 'outOfPhase', name: 'BD OUT' })).toBe(true);
  });
});

describe('corrección clip a clip', () => {
  const take = { id: 'a', startSec: 0, stopSec: 4, srcStartNs: 0, srcStopNs: 4e9, srcLenNs: 4e9 };   // toma entera desde 0
  const edit = { id: 'b', startSec: 6, stopSec: 8, srcStartNs: 1e9, srcStopNs: 3e9, srcLenNs: 4e9 }; // trozo con audio a los dos lados
  const end = { id: 'c', startSec: 9, stopSec: 12, srcStartNs: 0, srcStopNs: 3e9, srcLenNs: 3e9 };   // toma entera más tarde
  it('más tarde: desliza dentro si hay audio antes; si no, mueve (del último al primero)', () => {
    const p = L.clipPlan([take, edit, end], 1.5);
    expect(p.find((x) => x.id === 'b')).toMatchObject({ op: 'slip', ms: 1.5 });
    const moves = p.filter((x) => x.op === 'move').map((x) => x.id);
    expect(moves).toEqual(['c', 'a']);
    expect(p.find((x) => x.id === 'a').toSec).toBeCloseTo(0.0015, 9);
  });
  it('antes: desliza si hay audio después; mueve si cabe; el del inicio se recorta y desliza', () => {
    const p = L.clipPlan([take, edit, end], -1.5);
    expect(p.find((x) => x.id === 'a')).toMatchObject({ op: 'trimSlip', ms: -1.5 });
    expect(p.find((x) => x.id === 'b')).toMatchObject({ op: 'slip', ms: -1.5 });
    expect(p.find((x) => x.id === 'c')).toMatchObject({ op: 'move' });
    expect(p.find((x) => x.id === 'c').toSec).toBeCloseTo(8.9985, 9);
  });
  it('lo recortado y deslizado antes se devuelve primero al retrasar', () => {
    const p = L.clipPlan([{ ...take, slipped: { ms: 1, stopTick: 123 } }], 1.5);
    expect(p[0]).toMatchObject({ op: 'slipBack', ms: 1, stopTick: 123 });
    expect(p[1]).toMatchObject({ op: 'move', ms: 0.5 });
  });
  it('sin desplazamiento no hace nada', () => {
    expect(L.clipPlan([take], 0)).toEqual([]);
  });
});

describe('WAV por trozos', () => {
  function wav({ sr = 48000, ch = 2, bits = 24, float = false, frames = 100, ext = false }) {
    const ba = (bits / 8) * ch, fmtLen = ext ? 40 : 16, buf = new ArrayBuffer(12 + 8 + fmtLen + 8 + frames * ba), dv = new DataView(buf);
    const put = (o, s) => [...s].forEach((c, i) => dv.setUint8(o + i, c.charCodeAt(0)));
    put(0, 'RIFF'); dv.setUint32(4, buf.byteLength - 8, true); put(8, 'WAVE');
    put(12, 'fmt '); dv.setUint32(16, fmtLen, true); dv.setUint16(20, ext ? 0xfffe : float ? 3 : 1, true); dv.setUint16(22, ch, true);
    dv.setUint32(24, sr, true); dv.setUint32(28, sr * ba, true); dv.setUint16(32, ba, true); dv.setUint16(34, bits, true);
    if (ext) { dv.setUint16(36, 22, true); dv.setUint16(44, float ? 3 : 1, true); }
    const d = 20 + fmtLen; put(d, 'data'); dv.setUint32(d + 4, frames * ba, true);
    const val = (i, c) => Math.sin(i * 0.1 + c) * 0.5;
    for (let i = 0; i < frames; i++) for (let c = 0; c < ch; c++) {
      const q = d + 8 + i * ba + c * (bits / 8), v = val(i, c);
      if (float) dv.setFloat32(q, v, true);
      else if (bits === 16) dv.setInt16(q, Math.round(v * 32767), true);
      else if (bits === 24) { const x = Math.round(v * 8388607); dv.setUint8(q, x & 255); dv.setUint8(q + 1, (x >> 8) & 255); dv.setInt8(q + 2, x >> 16); }
      else dv.setInt32(q, Math.round(v * 2147483647), true);
    }
    return { dv, val, dataOffset: d + 8, ba };
  }
  for (const o of [{ bits: 16 }, { bits: 24 }, { bits: 32 }, { bits: 32, float: true }, { bits: 24, ext: true }, { bits: 32, float: true, ext: true, ch: 1 }]) {
    it(`lee la cabecera y decodifica ${o.float ? 'float' : 'PCM'} ${o.bits} bits${o.ext ? ' (extensible)' : ''}`, () => {
      const w = wav(o), f = L.parseWavHeader(w.dv);
      expect(f).toMatchObject({ sampleRate: 48000, channels: o.ch ?? 2, bits: o.bits, float: !!o.float, dataOffset: w.dataOffset, frames: 100 });
      const chans = Array.from({ length: f.channels }, () => new Float32Array(30));
      const part = new DataView(w.dv.buffer, w.dataOffset + 40 * f.blockAlign, 20 * f.blockAlign);
      L.decodePcm(part, f, chans, 5, 20);
      expect(chans[0][0]).toBe(0);
      for (let i = 0; i < 20; i++) expect(chans[0][5 + i]).toBeCloseTo(w.val(40 + i, 0), 3);
    });
  }
  it('rechaza lo que no es WAV PCM o float', () => {
    const dv = new DataView(new ArrayBuffer(64));
    expect(L.parseWavHeader(dv)).toBeNull();
  });
});
