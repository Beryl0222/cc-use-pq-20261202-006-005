import { createHash } from 'node:crypto';
import {
  InputError, bounds, finite, identifier, integer, object, sequence, strict, unique,
} from './contract.js';
import type { Setup, Strip, View } from './contract.js';
import { Reason } from './field.js';
import type { Field, ViewField } from './field.js';
import { inspect, readWindow } from './inspect.js';
import type { Inspection, Window } from './inspect.js';

interface Patch {
  id: string;
  x: [number, number];
  y: [number, number];
}

interface Estimation {
  minimumPairs: number;
  minimumSpread: number;
}

interface TrialLimits {
  maximumControlLoss: number;
  valueTolerance: number;
}

interface TrialRequest {
  references: Patch[];
  controls: Patch[];
  estimation: Estimation;
  limits: TrialLimits;
  window: Window | null;
}

function readPatch(value: unknown, field: string, shape: { width: number; rows: number }): Patch {
  const data = object(value, field);
  strict(data, field, ['id', 'x', 'y']);
  return {
    id: identifier(data.id, field + '.id'),
    x: bounds(data.x, field + '.x', 0, shape.width),
    y: bounds(data.y, field + '.y', 0, shape.rows),
  };
}

function intersects(a: Patch, b: Patch) {
  return a.x[0] < b.x[1] && b.x[0] < a.x[1] && a.y[0] < b.y[1] && b.y[0] < a.y[1];
}

export function readTrial(input: unknown, shape: { width: number; rows: number }): TrialRequest {
  const data = object(input, 'trial');
  strict(data, 'trial', ['references', 'controls', 'estimation', 'limits', 'window']);
  const references = unique(
    sequence(data.references, 'trial.references', 1, 16, (value, field) => readPatch(value, field, shape)),
    patch => patch.id,
    'trial.references',
  );
  const controls = unique(
    sequence(data.controls ?? [], 'trial.controls', 0, 16, (value, field) => readPatch(value, field, shape)),
    patch => patch.id,
    'trial.controls',
  );
  for (const control of controls) {
    if (references.some(patch => patch.id === control.id)) {
      throw new InputError('trial.controls.' + control.id, '标识与参照片区重复');
    }
    const clash = references.find(patch => intersects(patch, control));
    if (clash) {
      throw new InputError('trial.controls.' + control.id, '控制片区与参照 ' + clash.id + ' 相交');
    }
  }
  const estimation = object(data.estimation, 'trial.estimation');
  strict(estimation, 'trial.estimation', ['minimumPairs', 'minimumSpread']);
  const limits = object(data.limits, 'trial.limits');
  strict(limits, 'trial.limits', ['maximumControlLoss', 'valueTolerance']);
  return {
    references,
    controls,
    estimation: {
      minimumPairs: integer(estimation.minimumPairs, 'trial.estimation.minimumPairs', 2, 131072),
      minimumSpread: finite(estimation.minimumSpread, 'trial.estimation.minimumSpread', 1e-9, 1000),
    },
    limits: {
      maximumControlLoss: finite(limits.maximumControlLoss, 'trial.limits.maximumControlLoss', 0, 1),
      valueTolerance: finite(limits.valueTolerance, 'trial.limits.valueTolerance', 0, 1000),
    },
    window: data.window === undefined ? null : readWindow(data.window, shape),
  };
}

interface Views {
  direct: Field;
  oblique: Field;
  consensus: Field;
}

function stageField(result: Inspection, name: string): Field {
  const stage = result.stages.get(name);
  if (!stage) throw new Error('缺少计算阶段 ' + name);
  return stage.field;
}

type PatchStatus = 'estimable' | 'inseparable' | 'insufficient' | 'unstable';

interface Fit {
  gain: number;
  offset: number;
  residualRms: number;
  low: number;
  high: number;
}

interface Assessment {
  patch: Patch;
  status: PatchStatus;
  cells: number;
  pairs: number;
  directOnly: number;
  obliqueOnly: number;
  unobserved: number;
  hidden: number;
  saturated: number;
  disabled: number;
  disputed: number;
  spread: number | null;
  fit: Fit | null;
}

function assess(patch: Patch, views: Views, options: Estimation): Assessment {
  const obliqueValues: number[] = [];
  const directValues: number[] = [];
  let cells = 0;
  let directOnly = 0;
  let obliqueOnly = 0;
  let unobserved = 0;
  let hidden = 0;
  let saturated = 0;
  let disabled = 0;
  let disputed = 0;
  for (let y = patch.y[0]; y < patch.y[1]; y++) {
    for (let x = patch.x[0]; x < patch.x[1]; x++) {
      const i = y * views.direct.width + x;
      cells++;
      const reason = views.direct.reason[i] | views.oblique.reason[i];
      if (reason & Reason.Hidden) hidden++;
      if (reason & Reason.Saturated) saturated++;
      if (reason & Reason.Disabled) disabled++;
      if (views.consensus.reason[i] & Reason.Disagreement) disputed++;
      const hasDirect = views.direct.available[i] === 1;
      const hasOblique = views.oblique.available[i] === 1;
      if (hasDirect && hasOblique) {
        obliqueValues.push(views.oblique.values[i]);
        directValues.push(views.direct.values[i]);
      } else if (hasDirect) {
        directOnly++;
      } else if (hasOblique) {
        obliqueOnly++;
      } else {
        unobserved++;
      }
    }
  }
  const counts = {
    cells, pairs: obliqueValues.length, directOnly, obliqueOnly, unobserved,
    hidden, saturated, disabled, disputed,
  };
  if (obliqueValues.length < options.minimumPairs) {
    return { patch, status: 'insufficient', ...counts, spread: null, fit: null };
  }
  let low = Infinity;
  let high = -Infinity;
  for (const value of obliqueValues) {
    low = Math.min(low, value);
    high = Math.max(high, value);
  }
  const spread = high - low;
  if (spread < options.minimumSpread) {
    return { patch, status: 'inseparable', ...counts, spread, fit: null };
  }
  const n = obliqueValues.length;
  let sumOblique = 0;
  let sumDirect = 0;
  for (let k = 0; k < n; k++) {
    sumOblique += obliqueValues[k];
    sumDirect += directValues[k];
  }
  const meanOblique = sumOblique / n;
  const meanDirect = sumDirect / n;
  let sxx = 0;
  let sxy = 0;
  for (let k = 0; k < n; k++) {
    sxx += (obliqueValues[k] - meanOblique) ** 2;
    sxy += (obliqueValues[k] - meanOblique) * (directValues[k] - meanDirect);
  }
  const gain = sxy / sxx;
  const offset = meanDirect - gain * meanOblique;
  if (!Number.isFinite(gain) || gain <= 0) {
    return { patch, status: 'unstable', ...counts, spread, fit: null };
  }
  let squared = 0;
  for (let k = 0; k < n; k++) {
    squared += (directValues[k] - gain * obliqueValues[k] - offset) ** 2;
  }
  return {
    patch,
    status: 'estimable',
    ...counts,
    spread,
    fit: { gain, offset, residualRms: Math.sqrt(squared / n), low, high },
  };
}

interface Segment {
  gain: number;
  offset: number;
  low: number;
  high: number;
  sources: string[];
}

function buildProfile(assessments: Assessment[], rows: number): (Segment | null)[] {
  const usable = assessments.filter(item => item.status === 'estimable' && item.fit !== null);
  const profile: (Segment | null)[] = new Array<Segment | null>(rows).fill(null);
  for (let y = 0; y < rows; y++) {
    const covering = usable.filter(item => item.patch.y[0] <= y && y < item.patch.y[1]);
    if (!covering.length) continue;
    let weight = 0;
    let gain = 0;
    let offset = 0;
    let low = Infinity;
    let high = -Infinity;
    for (const item of covering) {
      const fit = item.fit!;
      weight += item.pairs;
      gain += item.pairs * fit.gain;
      offset += item.pairs * fit.offset;
      low = Math.min(low, fit.low);
      high = Math.max(high, fit.high);
    }
    profile[y] = {
      gain: gain / weight,
      offset: offset / weight,
      low,
      high,
      sources: covering.map(item => item.patch.id),
    };
  }
  return profile;
}

const enum Correction {
  Corrected = 0,
  NoSegment = 1,
  OutsideRange = 2,
  ObliqueMissing = 3,
}

const correctionNames = [
  'corrected', 'no-reference-segment', 'outside-intensity-range', 'oblique-unavailable',
] as const;

function buildCorrector(profile: (Segment | null)[], width: number, rows: number) {
  const status = new Uint8Array(width * rows);
  const corrector = (views: Record<View, ViewField>) => {
    const oblique = views.oblique;
    for (let i = 0; i < status.length; i++) {
      const segment = profile[Math.floor(i / width)];
      if (!segment) {
        status[i] = Correction.NoSegment;
        continue;
      }
      if (!oblique.available[i]) {
        status[i] = Correction.ObliqueMissing;
        continue;
      }
      const value = oblique.values[i];
      if (value < segment.low - 1e-12 || value > segment.high + 1e-12) {
        status[i] = Correction.OutsideRange;
        continue;
      }
      oblique.values[i] = segment.gain * value + segment.offset;
      oblique.variance[i] = segment.gain * segment.gain * oblique.variance[i];
      status[i] = Correction.Corrected;
    }
    return views;
  };
  return { corrector, status };
}

type CellKind = 'agreed' | 'disputed' | 'single' | 'unobserved';

function kindAt(views: Views, i: number, disagreement: number): CellKind {
  const hasDirect = views.direct.available[i] === 1;
  const hasOblique = views.oblique.available[i] === 1;
  if (hasDirect && hasOblique) {
    return Math.abs(views.direct.values[i] - views.oblique.values[i]) > disagreement
      ? 'disputed' : 'agreed';
  }
  return hasDirect || hasOblique ? 'single' : 'unobserved';
}

interface ControlResult {
  id: string;
  cells: number;
  before: Record<CellKind, number>;
  after: Record<CellKind, number>;
  recovered: number;
  lost: number;
  lossFraction: number;
  meanValueShift: number | null;
  peakValueShift: number | null;
  flags: string[];
}

function evaluateControl(patch: Patch, before: Views, after: Views, disagreement: number): ControlResult {
  const beforeCounts: Record<CellKind, number> = { agreed: 0, disputed: 0, single: 0, unobserved: 0 };
  const afterCounts: Record<CellKind, number> = { agreed: 0, disputed: 0, single: 0, unobserved: 0 };
  let cells = 0;
  let recovered = 0;
  let lost = 0;
  let shifts = 0;
  let shiftSum = 0;
  let shiftPeak = 0;
  for (let y = patch.y[0]; y < patch.y[1]; y++) {
    for (let x = patch.x[0]; x < patch.x[1]; x++) {
      const i = y * before.direct.width + x;
      cells++;
      const original = kindAt(before, i, disagreement);
      const revised = kindAt(after, i, disagreement);
      beforeCounts[original]++;
      afterCounts[revised]++;
      if (original === 'disputed' && revised === 'agreed') recovered++;
      if (original === 'agreed' && revised !== 'agreed') lost++;
      if (original === 'agreed' && revised === 'agreed') {
        const shift = Math.abs(after.consensus.values[i] - before.consensus.values[i]);
        shiftSum += shift;
        shiftPeak = Math.max(shiftPeak, shift);
        shifts++;
      }
    }
  }
  const flags: string[] = [];
  if (beforeCounts.agreed > 0 && beforeCounts.disputed === 0) flags.push('consistent');
  if (recovered > 0) flags.push('recovered');
  if (lost > 0) flags.push('lost');
  if (beforeCounts.agreed === 0 && beforeCounts.disputed === 0) flags.push('empty');
  return {
    id: patch.id,
    cells,
    before: beforeCounts,
    after: afterCounts,
    recovered,
    lost,
    lossFraction: beforeCounts.agreed ? lost / beforeCounts.agreed : 0,
    meanValueShift: shifts ? shiftSum / shifts : null,
    peakValueShift: shifts ? shiftPeak : null,
    flags,
  };
}

function truthTransitions(original: Inspection, corrected: Inspection) {
  const transitions = [];
  for (const [index, group] of original.report.responses.entries()) {
    const next = corrected.report.responses[index];
    const revised = new Map(next.measurement.marks.map(mark => [mark.mark, mark.status]));
    for (const mark of group.measurement.marks) {
      transitions.push({
        filter: group.name,
        mark: mark.mark,
        before: mark.status,
        after: revised.get(mark.mark) ?? null,
      });
    }
  }
  return transitions;
}

function meanDifference(direct: Field, oblique: Field) {
  let pairs = 0;
  let total = 0;
  for (let i = 0; i < direct.values.length; i++) {
    if (direct.available[i] && oblique.available[i]) {
      pairs++;
      total += Math.abs(direct.values[i] - oblique.values[i]);
    }
  }
  return pairs ? total / pairs : null;
}

function mergeSegments(profile: (Segment | null)[], firstTick: number, stride: number) {
  const segments: ({ rows: [number, number]; firstTick: number; endTick: number } & Segment)[] = [];
  for (const [y, segment] of profile.entries()) {
    if (!segment) continue;
    const last = segments.at(-1);
    if (last && last.rows[1] === y && last.gain === segment.gain && last.offset === segment.offset &&
        last.low === segment.low && last.high === segment.high &&
        last.sources.join('|') === segment.sources.join('|')) {
      last.rows[1] = y + 1;
      last.endTick = firstTick + (y + 1) * stride;
      continue;
    }
    segments.push({
      rows: [y, y + 1],
      firstTick: firstTick + y * stride,
      endTick: firstTick + (y + 1) * stride,
      ...segment,
    });
  }
  return segments;
}

function cellStatus(
  window: Window, width: number, status: Uint8Array,
  before: Views, after: Views, disagreement: number, firstTick: number, stride: number,
) {
  const rows = [];
  for (let y = window.top; y < window.top + window.height; y++) {
    const line = [];
    for (let x = window.left; x < window.left + window.width; x++) {
      const i = y * width + x;
      line.push({
        x,
        y,
        tick: firstTick + y * stride,
        status: correctionNames[status[i]],
        before: kindAt(before, i, disagreement),
        after: kindAt(after, i, disagreement),
        obliqueBefore: before.oblique.available[i] ? before.oblique.values[i] : null,
        obliqueAfter: after.oblique.available[i] ? after.oblique.values[i] : null,
        consensusBefore: before.consensus.available[i] ? before.consensus.values[i] : null,
        consensusAfter: after.consensus.available[i] ? after.consensus.values[i] : null,
        camerasBefore: before.consensus.cameras[i],
        camerasAfter: after.consensus.cameras[i],
      });
    }
    rows.push(line);
  }
  return { window, rows };
}

interface TrialResult {
  accepted: boolean;
  breaches: { code: string; detail: string }[];
  estimation: Estimation;
  limits: TrialLimits;
  references: {
    id: string;
    status: PatchStatus;
    used: boolean;
    cells: number;
    pairs: number;
    directOnly: number;
    obliqueOnly: number;
    unobserved: number;
    hidden: number;
    saturated: number;
    disabled: number;
    disputed: number;
    spread: number | null;
    gain: number | null;
    offset: number | null;
    residualRms: number | null;
    intensity: [number, number] | null;
  }[];
  segments: ({ rows: [number, number]; firstTick: number; endTick: number } & Segment)[];
  controls: ControlResult[];
  truth: { filter: string; mark: string; before: string; after: string | null }[];
  warnings: { code: string; reference: string; mark: string }[];
  overall: {
    pairedBefore: number;
    pairedAfter: number;
    disputedBefore: number;
    disputedAfter: number;
    meanDifferenceBefore: number | null;
    meanDifferenceAfter: number | null;
    corrected: number;
    noReferenceSegment: number;
    outsideIntensityRange: number;
    obliqueUnavailable: number;
  };
  correctedReportHash: string;
  cells?: ReturnType<typeof cellStatus>;
}

export function trial(original: Inspection, setup: Setup, strip: Strip, input: unknown): TrialResult {
  const request = readTrial(input, { width: setup.width, rows: strip.rows });
  const before: Views = {
    direct: stageField(original, 'direct'),
    oblique: stageField(original, 'oblique'),
    consensus: stageField(original, 'consensus'),
  };
  const assessments = request.references.map(patch => assess(patch, before, request.estimation));
  const profile = buildProfile(assessments, strip.rows);
  const { corrector, status } = buildCorrector(profile, setup.width, strip.rows);
  const corrected = inspect(setup, strip, { correctViews: corrector });
  const after: Views = {
    direct: stageField(corrected, 'direct'),
    oblique: stageField(corrected, 'oblique'),
    consensus: stageField(corrected, 'consensus'),
  };
  const disagreement = setup.fusion.disagreement;
  const controls = request.controls.map(patch => evaluateControl(patch, before, after, disagreement));
  const truth = truthTransitions(original, corrected);
  const warnings = [];
  for (const assessment of assessments) {
    for (const mark of strip.truth) {
      if (assessment.patch.x[0] < mark.x[1] && mark.x[0] < assessment.patch.x[1] &&
          assessment.patch.y[0] < mark.y[1] && mark.y[0] < assessment.patch.y[1]) {
        warnings.push({ code: 'reference-overlaps-truth', reference: assessment.patch.id, mark: mark.id });
      }
    }
  }
  const breaches = [];
  if (!assessments.some(item => item.status === 'estimable')) {
    breaches.push({ code: 'no-estimable-reference', detail: '没有可稳定估计的参照片区，修正未建立' });
  }
  for (const control of controls) {
    if (control.lossFraction > request.limits.maximumControlLoss + 1e-12) {
      breaches.push({ code: 'control-region-lost', detail: control.id + ' 丢失了原本相容的格' });
    }
    if (control.peakValueShift !== null &&
        control.peakValueShift > request.limits.valueTolerance + 1e-12) {
      breaches.push({ code: 'control-values-shifted', detail: control.id + ' 相容格数值偏移超限' });
    }
  }
  for (const mark of truth) {
    if (mark.before === 'matched' && mark.after !== 'matched') {
      breaches.push({ code: 'accepted-truth-lost', detail: mark.mark + ' 不再匹配已核准的划痕' });
    }
  }
  const counts = [0, 0, 0, 0];
  for (const value of status) counts[value]++;
  const result: TrialResult = {
    accepted: breaches.length === 0,
    breaches,
    estimation: request.estimation,
    limits: request.limits,
    references: assessments.map(item => ({
      id: item.patch.id,
      status: item.status,
      used: item.status === 'estimable',
      cells: item.cells,
      pairs: item.pairs,
      directOnly: item.directOnly,
      obliqueOnly: item.obliqueOnly,
      unobserved: item.unobserved,
      hidden: item.hidden,
      saturated: item.saturated,
      disabled: item.disabled,
      disputed: item.disputed,
      spread: item.spread,
      gain: item.fit?.gain ?? null,
      offset: item.fit?.offset ?? null,
      residualRms: item.fit?.residualRms ?? null,
      intensity: item.fit ? [item.fit.low, item.fit.high] : null,
    })),
    segments: mergeSegments(profile, strip.firstTick, setup.stride),
    controls,
    truth,
    warnings,
    overall: {
      pairedBefore: original.report.opticalAgreement.paired,
      pairedAfter: corrected.report.opticalAgreement.paired,
      disputedBefore: original.report.opticalAgreement.disputed,
      disputedAfter: corrected.report.opticalAgreement.disputed,
      meanDifferenceBefore: meanDifference(before.direct, before.oblique),
      meanDifferenceAfter: meanDifference(after.direct, after.oblique),
      corrected: counts[Correction.Corrected],
      noReferenceSegment: counts[Correction.NoSegment],
      outsideIntensityRange: counts[Correction.OutsideRange],
      obliqueUnavailable: counts[Correction.ObliqueMissing],
    },
    correctedReportHash: createHash('sha256').update(JSON.stringify(corrected.report)).digest('hex'),
  };
  if (request.window) {
    result.cells = cellStatus(
      request.window, setup.width, status, before, after,
      disagreement, strip.firstTick, setup.stride,
    );
  }
  return result;
}
