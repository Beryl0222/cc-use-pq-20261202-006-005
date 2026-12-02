import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { readSetup } from '../src/setup.js';
import { readStrip } from '../src/strip.js';
import { inspect } from '../src/inspect.js';
import { trial } from '../src/drift.js';
import { createInspectionServer } from '../src/http.js';
import { InspectionStore } from '../src/store.js';
import { configuration } from './fixtures.js';

function near(actual: number, expected: number, tolerance = 1e-9) {
  assert.ok(Math.abs(actual - expected) < tolerance, actual + ' ≠ ' + expected);
}

interface StripSpec {
  rows?: number;
  direct: (x: number, y: number) => number;
  oblique: (x: number, y: number) => number;
  obliqueHidden?: (x: number, y: number) => boolean;
  obliqueSaturated?: (x: number, y: number) => boolean;
  truth?: unknown[];
}

function buildStrip(id: string, spec: StripSpec) {
  const rows = spec.rows ?? 12;
  const level = (value: number) => Math.round(100 + value * 2000);
  const scan = (view: 'direct' | 'oblique') => ({
    camera: view === 'direct' ? 'Direct' : 'Oblique',
    exposure: 1,
    rows: Array.from({ length: rows }, (_, y) => {
      const hidden: number[] = [];
      const counts = Array.from({ length: 16 }, (_, x) => {
        if (view === 'oblique') {
          if (spec.obliqueSaturated?.(x, y)) return 6000;
          if (spec.obliqueHidden?.(x, y)) hidden.push(x);
        }
        return level(view === 'direct' ? spec.direct(x, y) : spec.oblique(x, y));
      });
      return { tick: 100 + y * 10, counts, hidden };
    }),
  });
  return {
    id, setup: 'Film', firstTick: 100, rows,
    scans: [scan('direct'), scan('oblique')],
    truth: spec.truth ?? [],
  };
}

const estimation = { minimumPairs: 8, minimumSpread: 0.05 };
const limits = { maximumControlLoss: 0, valueTolerance: 0.01 };

function prepare(raw: unknown) {
  const setup = readSetup(configuration());
  const strip = readStrip(raw, setup);
  return { setup, strip, original: inspect(setup, strip) };
}

// 0-5 行斜射整体漂移（直射 = 0.8 × 斜射），6-11 行无漂移。
// x13 第 2-4 行斜射被遮挡；x15 在 0-5 行是超出参照强度区间的亮格。
const drifted = buildStrip('StripD1', {
  direct: (x, y) => y < 6 ? (x < 8 ? 0.4 + 0.04 * x : x < 12 ? 0.5 : x < 15 ? 0.55 : 0.9) : 0.5,
  oblique: (x, y) => y < 6 ? (x < 8 ? 0.5 + 0.05 * x : x < 12 ? 0.625 : x < 15 ? 0.6875 : 0.95) : 0.5,
  obliqueHidden: (x, y) => x === 13 && y >= 2 && y <= 4,
});

const driftRequest = {
  references: [{ id: 'RefA', x: [0, 8], y: [0, 6] }],
  controls: [
    { id: 'CtlDrift', x: [8, 12], y: [0, 6] },
    { id: 'CtlStable', x: [12, 16], y: [0, 6] },
    { id: 'CtlBeyond', x: [0, 16], y: [6, 12] },
  ],
  estimation,
  limits,
  window: { left: 8, top: 0, width: 8, height: 6 },
};

test('trial estimates gain and offset only from references and applies them within their segment and range', () => {
  const { setup, strip, original } = prepare(drifted);
  const sealed = JSON.stringify(original.report);
  const result = trial(original, setup, strip, driftRequest);
  assert.equal(result.accepted, true);
  assert.deepEqual(result.breaches, []);
  const [reference] = result.references;
  assert.equal(reference.status, 'estimable');
  assert.equal(reference.used, true);
  assert.equal(reference.pairs, 48);
  assert.equal(reference.disputed, 48);
  near(reference.spread!, 0.35);
  near(reference.gain!, 0.8);
  near(reference.offset!, 0);
  assert.ok(reference.residualRms! < 1e-9);
  near(reference.intensity![0], 0.5);
  near(reference.intensity![1], 0.85);
  assert.equal(result.segments.length, 1);
  assert.deepEqual(result.segments[0].rows, [0, 6]);
  assert.deepEqual(result.segments[0].sources, ['RefA']);
  assert.equal(result.segments[0].firstTick, 100);
  assert.equal(result.segments[0].endTick, 160);
  near(result.segments[0].gain, 0.8);
  // 修正只落在参照支撑的卷段与强度区间内。
  assert.equal(result.overall.corrected, 87);
  assert.equal(result.overall.outsideIntensityRange, 6);
  assert.equal(result.overall.noReferenceSegment, 96);
  assert.equal(result.overall.obliqueUnavailable, 3);
  assert.equal(result.overall.pairedBefore, 102);
  assert.equal(result.overall.disputedBefore, 87);
  assert.equal(result.overall.pairedAfter, 189);
  assert.equal(result.overall.disputedAfter, 0);
  near(result.overall.meanDifferenceBefore!, 11.8425 / 189);
  near(result.overall.meanDifferenceAfter!, 0.3 / 189);
  // 控制片区：漂移区恢复观测，稳定区保持相容，超出卷段的区域不受影响。
  const [drift, stable, beyond] = result.controls;
  assert.deepEqual(drift.before, { agreed: 0, disputed: 24, single: 0, unobserved: 0 });
  assert.deepEqual(drift.after, { agreed: 24, disputed: 0, single: 0, unobserved: 0 });
  assert.equal(drift.recovered, 24);
  assert.deepEqual(drift.flags, ['recovered']);
  assert.equal(drift.meanValueShift, null);
  assert.deepEqual(stable.before, { agreed: 6, disputed: 15, single: 3, unobserved: 0 });
  assert.equal(stable.recovered, 15);
  assert.equal(stable.lost, 0);
  assert.equal(stable.peakValueShift, 0);
  assert.deepEqual(beyond.flags, ['consistent']);
  assert.equal(beyond.peakValueShift, 0);
  // 试算不改动原报告。
  assert.equal(JSON.stringify(original.report), sealed);
  assert.match(result.correctedReportHash, /^[0-9a-f]{64}$/);
});

test('per-cell window explains corrected, out-of-range and single-path cells', () => {
  const { setup, strip, original } = prepare(drifted);
  const result = trial(original, setup, strip, driftRequest);
  const rows = result.cells!.rows;
  const recovered = rows[0][0];
  assert.equal(recovered.x, 8);
  assert.equal(recovered.tick, 100);
  assert.equal(recovered.status, 'corrected');
  assert.equal(recovered.before, 'disputed');
  assert.equal(recovered.after, 'agreed');
  near(recovered.obliqueBefore!, 0.625);
  near(recovered.obliqueAfter!, 0.5);
  assert.equal(recovered.consensusBefore, null);
  near(recovered.consensusAfter!, 0.5);
  const bright = rows[0][7];
  assert.equal(bright.x, 15);
  assert.equal(bright.status, 'outside-intensity-range');
  assert.equal(bright.before, 'agreed');
  assert.equal(bright.after, 'agreed');
  near(bright.obliqueAfter!, 0.95);
  near(bright.consensusBefore!, 0.925);
  near(bright.consensusAfter!, 0.925);
  // 一路临时不可用的格保留单路读数，试算不会补出第二路。
  const hidden = rows[2][5];
  assert.equal(hidden.x, 13);
  assert.equal(hidden.status, 'oblique-unavailable');
  assert.equal(hidden.before, 'single');
  assert.equal(hidden.after, 'single');
  assert.equal(hidden.obliqueBefore, null);
  assert.equal(hidden.obliqueAfter, null);
  near(hidden.consensusBefore!, 0.55);
  near(hidden.consensusAfter!, 0.55);
  assert.equal(hidden.camerasBefore, 1);
  assert.equal(hidden.camerasAfter, 1);
});

// 参照与 x8-11 漂移，x12-15 是原本相容的真实一致区。
const mismatched = buildStrip('StripD2', {
  direct: (x, y) => y < 6 ? (x < 8 ? 0.4 + 0.04 * x : 0.5) : 0.5,
  oblique: (x, y) => y < 6 ? (x < 8 ? 0.5 + 0.05 * x : x < 12 ? 0.625 : 0.5) : 0.5,
});

const mismatchRequest = {
  references: [{ id: 'RefA', x: [0, 8], y: [0, 6] }],
  controls: [
    { id: 'CtlA', x: [8, 12], y: [0, 6] },
    { id: 'CtlB', x: [12, 16], y: [0, 6] },
  ],
  estimation,
  limits,
};

test('a candidate that lowers the overall difference but loses a consistent control region is rejected', () => {
  const { setup, strip, original } = prepare(mismatched);
  const result = trial(original, setup, strip, mismatchRequest);
  assert.equal(result.accepted, false);
  assert.deepEqual(result.breaches.map(item => item.code), ['control-region-lost']);
  // 总体两路差明显下降，但原本可保留的控制区域丢失。
  assert.equal(result.overall.disputedBefore, 72);
  assert.equal(result.overall.disputedAfter, 24);
  const [recovered, lostControl] = result.controls;
  assert.equal(recovered.recovered, 24);
  assert.deepEqual(lostControl.flags, ['consistent', 'lost']);
  assert.equal(lostControl.lost, 24);
  assert.equal(lostControl.lossFraction, 1);
  // 估计只来自参照，未借用控制片区读数，增益不被一致区拉向 1。
  near(result.references[0].gain!, 0.8);
});

// x8 第 2-3 行有已核准亮划痕，修正会把该处斜射拉离直射。
const scratched = buildStrip('StripD3', {
  direct: (x, y) => y < 6 ? (x < 8 ? 0.4 + 0.04 * x : x === 8 && (y === 2 || y === 3) ? 0.6 : 0.5) : 0.5,
  oblique: (x, y) => y < 6 ? (x < 8 ? 0.5 + 0.05 * x : x === 8 && (y === 2 || y === 3) ? 0.6 : 0.5) : 0.5,
  truth: [{ id: 'Scratch', filter: 'Bright', x: [8, 9], y: [2, 4], minimumOverlap: 0.5 }],
});

test('losing an already accepted scratch rejects the trial and keeps the estimate off scratch readings', () => {
  const { setup, strip, original } = prepare(scratched);
  const result = trial(original, setup, strip, {
    references: [{ id: 'RefA', x: [0, 8], y: [0, 6] }],
    controls: [],
    estimation,
    limits,
  });
  assert.equal(result.accepted, false);
  assert.deepEqual(result.breaches.map(item => item.code), ['accepted-truth-lost']);
  assert.deepEqual(result.truth, [
    { filter: 'Bright', mark: 'Scratch', before: 'matched', after: 'unobservable' },
  ]);
  near(result.references[0].gain!, 0.8);
});

// 参照分别覆盖几乎恒亮、遮挡、强反光、负相关与正常区间。
const mixed = buildStrip('StripD4', {
  direct: (x, y) => (y >= 4 && x < 8) ? 0.4 + 0.04 * x : 0.5,
  oblique: (x, y) => {
    if (y < 2 && x < 8) return 0.625;
    if (y >= 4 && y < 8 && x < 8) return 0.5 + 0.05 * x;
    if (y >= 8 && x < 8) return 0.9 - 0.05 * x;
    return 0.5;
  },
  obliqueHidden: (x, y) => x < 8 && y >= 2 && y < 4,
  obliqueSaturated: (x, y) => x >= 8 && y >= 2 && y < 4,
});

const mixedReferences = [
  { id: 'RefFlat', x: [0, 8], y: [0, 2] },
  { id: 'RefHidden', x: [0, 8], y: [2, 4] },
  { id: 'RefGlare', x: [8, 16], y: [2, 4] },
  { id: 'RefGood', x: [0, 8], y: [4, 8] },
  { id: 'RefBad', x: [0, 8], y: [8, 12] },
];

test('references separate stable estimation from inseparable gain/offset and insufficient coverage', () => {
  const { setup, strip, original } = prepare(mixed);
  const result = trial(original, setup, strip, {
    references: mixedReferences, controls: [], estimation, limits,
  });
  assert.equal(result.accepted, true);
  const [flat, hidden, glare, good, bad] = result.references;
  assert.equal(flat.status, 'inseparable');
  assert.equal(flat.used, false);
  assert.equal(flat.pairs, 16);
  assert.equal(flat.spread, 0);
  assert.equal(flat.gain, null);
  assert.equal(hidden.status, 'insufficient');
  assert.equal(hidden.pairs, 0);
  assert.equal(hidden.hidden, 16);
  assert.equal(glare.status, 'insufficient');
  assert.equal(glare.pairs, 0);
  assert.equal(glare.saturated, 16);
  assert.equal(good.status, 'estimable');
  assert.equal(good.used, true);
  near(good.gain!, 0.8);
  assert.equal(bad.status, 'unstable');
  assert.equal(bad.used, false);
  assert.equal(bad.gain, null);
  assert.deepEqual(result.segments.map(item => item.rows), [[4, 8]]);
  // 没有可稳定估计的参照时拒绝放行。
  const unsupported = trial(original, setup, strip, {
    references: mixedReferences.slice(0, 3), controls: [], estimation, limits,
  });
  assert.equal(unsupported.accepted, false);
  assert.deepEqual(unsupported.breaches.map(item => item.code), ['no-estimable-reference']);
  assert.ok(unsupported.references.every(item => !item.used));
  assert.equal(unsupported.overall.corrected, 0);
});

test('trial requests are validated against the grid and reference/control separation', () => {
  const { setup, strip, original } = prepare(drifted);
  const run = (body: unknown) => () => trial(original, setup, strip, body);
  assert.equal(trial(original, setup, strip, {
    references: [{ id: 'RefA', x: [0, 8], y: [0, 6] }], estimation, limits,
  }).accepted, true);
  assert.throws(run({ references: [], estimation, limits }), /材料数量/);
  assert.throws(run({
    references: [{ id: 'RefA', x: [0, 8], y: [0, 6] }],
    controls: [{ id: 'RefA', x: [8, 12], y: [0, 6] }],
    estimation, limits,
  }), /重复/);
  assert.throws(run({
    references: [{ id: 'RefA', x: [0, 8], y: [0, 6] }],
    controls: [{ id: 'Ctl', x: [4, 12], y: [0, 6] }],
    estimation, limits,
  }), /相交/);
  assert.throws(run({
    references: [{ id: 'RefA', x: [0, 20], y: [0, 6] }], estimation, limits,
  }), /有限数/);
  assert.throws(run({
    references: [{ id: 'RefA', x: [0, 8], y: [0, 6] }], estimation, limits, extra: 1 },
  ), /未知字段/);
});

test('stored trials replay the reject deterministically and leave the sealed report reviewable', () => {
  const store = new InspectionStore(':memory:');
  try {
    store.register(configuration());
    const inserted = store.insert(mismatched);
    const first = store.trial('StripD2', mismatchRequest);
    const second = store.trial('StripD2', mismatchRequest);
    assert.deepEqual(second, first);
    assert.equal(first.accepted, false);
    assert.equal(first.inputHash, inserted.inputHash);
    assert.equal(first.reportHash, inserted.reportHash);
    assert.equal(store.report('StripD2').reportHash, inserted.reportHash);
    assert.equal(store.replay('StripD2').reportHash, inserted.reportHash);
  } finally {
    store.close();
  }
});

test('HTTP serves the drift trial on the same original scan', async t => {
  const db = new InspectionStore(':memory:');
  const server = createInspectionServer(db);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.close();
    await once(server, 'close');
    db.close();
  });
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const post = (path: string, value: unknown) => fetch(base + path, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(value),
  });
  assert.equal((await post('/setups', configuration())).status, 201);
  assert.equal((await post('/runs', drifted)).status, 201);
  const answered = await post('/runs/StripD1/trial', driftRequest);
  assert.equal(answered.status, 200);
  const result = await answered.json() as ReturnType<InspectionStore['trial']>;
  assert.equal(result.accepted, true);
  assert.equal(result.references[0].status, 'estimable');
  assert.equal((await post('/runs/StripD1/trial', driftRequest)).status, 200);
  assert.equal((await post('/runs/Unknown/trial', driftRequest)).status, 404);
  assert.equal((await fetch(base + '/runs/StripD1/trial')).status, 405);
  const overlapping = await post('/runs/StripD1/trial', {
    references: [{ id: 'RefA', x: [0, 8], y: [0, 6] }],
    controls: [{ id: 'Ctl', x: [4, 12], y: [0, 6] }],
    estimation, limits,
  });
  assert.equal(overlapping.status, 400);
});
