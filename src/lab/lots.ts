import {type Crop, delegatedMeter, type Examination, type InstrumentRecord, type Measure, TESTS} from '../wire/examination.js';
import {type Verdict, determineVerdict, minimumMass, missingMetrics, requireMeasurements} from './rules.js';

export interface Evidence {
  meter: number;
  serial: number;
  digest: string;
}

export interface Observation extends Evidence {
  basisPoints: number;
}

export interface EndOfRound {
  marks: Evidence;
  verdict: Verdict;
}

export interface Retest {
  marks: Evidence;
  reason: string;
  previousRound: number;
}

export interface VoidNotice {
  marks: Evidence;
  reason: string;
  round: number;
}

/**
 * A retest round may be carried out by another instrument. The delegation is
 * scoped to one lot and one round; it never changes which instrument owns the
 * intake record or any other round.
 */
export interface Delegation {
  meter: number;
  request: Evidence;
  revoked?: {marks: Evidence; reason: string};
}

/** A reading that was admitted and later displaced before it reached a verdict. */
export interface ExcludedObservation extends Observation {
  metric: Measure;
  reason: 'delegation-changed' | 'delegation-revoked';
  excludedBy: Evidence;
}

export interface Round {
  number: number;
  readings: Partial<Record<Measure, Observation>>;
  retest?: Retest;
  close?: EndOfRound;
  delegations?: Delegation[];
  excluded?: ExcludedObservation[];
}

export interface Lot {
  id: string;
  crop: Crop;
  grams: number;
  intake: Evidence;
  history: Round[];
  void?: VoidNotice;
}

export type Rejection = 'not-found' | 'lot-exists' | 'insufficient-mass' | 'voided' | 'outdated-round'
  | 'wrong-meter' | 'delegated-away' | 'delegation-revoked' | 'already-delegated' | 'not-delegated'
  | 'delegation-not-allowed'
  | 'already-measured' | 'not-open' | 'missing-values' | 'retest-not-allowed' | 'retest-limit';
export type LotDecision = {accepted: true; lot: Lot} | {accepted: false; code: Rejection; message: string};

const MAX_ROUNDS = 4;

/** The single delegation that is currently in force for a round, if any. */
export function currentDelegation(round: Round): Delegation | undefined {
  const latest = round.delegations?.at(-1);
  return latest && !latest.revoked ? latest : undefined;
}

/** The only instrument whose readings and verdict count for the round. */
export function authorizedMeter(lot: Lot, round: Round): number {
  return currentDelegation(round)?.meter ?? lot.intake.meter;
}

/** Whether the instrument was delegated this round and later had that delegation revoked. */
function wasRevokedDelegate(round: Round, meter: number): boolean {
  return (round.delegations ?? []).some(delegation => delegation.meter === meter && delegation.revoked);
}


function refuse(code: Rejection, message: string): LotDecision {
  return {accepted: false, code, message};
}

export function activeRound(lot: Lot): Round {
  return lot.history[lot.history.length - 1]!;
}

export function evidenceOf(record: InstrumentRecord): Evidence {
  return {meter: record.meter, serial: record.serial, digest: record.digest};
}

export function measurements(round: Round): Partial<Record<Measure, number>> {
  const values: Partial<Record<Measure, number>> = {};
  for (const metric of TESTS) {
    const reading = round.readings[metric];
    if (reading !== undefined) values[metric] = reading.basisPoints;
  }
  return values;
}

function open(lot: Lot | undefined, event: Extract<Examination, {action: 'open'}>, marks: Evidence): LotDecision {
  if (lot) return refuse('lot-exists', 'this sample ID already has a permanent intake record');
  if (event.grams < minimumMass(event.crop)) {
    return refuse('insufficient-mass', 'the lot falls short of the sample mass for this crop');
  }
  return {accepted: true, lot: {
    id: event.lot,
    crop: event.crop,
    grams: event.grams,
    intake: marks,
    history: [{number: 1, readings: {}}],
  }};
}

function replaceRound(lot: Lot, round: Round): LotDecision {
  return {accepted: true, lot: {...lot, history: [...lot.history.slice(0, -1), round]}};
}

function addObservation(lot: Lot, round: Round, event: Extract<Examination, {action: 'reading'}>,
                        marks: Evidence): LotDecision {
  if (round.close) return refuse('not-open', 'closed rounds cannot accept further measurements');
  if (round.readings[event.metric]) return refuse('already-measured', 'only one measurement per metric is admitted');
  return replaceRound(lot, {...round, readings: {
    ...round.readings,
    [event.metric]: {...marks, basisPoints: event.basisPoints},
  }});
}

function close(lot: Lot, round: Round, marks: Evidence): LotDecision {
  if (round.close) return refuse('not-open', 'the round already has a verdict');
  const readings = measurements(round);
  const missing = missingMetrics(readings);
  if (missing.length) return refuse('missing-values', 'missing measurements: ' + missing.join(', '));
  const verdict = determineVerdict(lot.crop, requireMeasurements(readings));
  return replaceRound(lot, {...round, close: {marks, verdict}});
}

function retest(lot: Lot, round: Round, marks: Evidence, reason: string): LotDecision {
  if (round.close?.verdict.qualified !== false) {
    return refuse('retest-not-allowed', 'only a completed failed round can open a retest');
  }
  if (lot.history.length >= MAX_ROUNDS) return refuse('retest-limit', 'the lab has exhausted the retest allowance');
  const next: Round = {number: round.number + 1, readings: {},
                       retest: {marks, reason, previousRound: round.number}};
  return {accepted: true, lot: {...lot, history: [...lot.history, next]}};
}

/**
 * Hand a retest round to another instrument. The request must come from the
 * instrument that currently owns the round and may only name the pending
 * round. A reassignment replaces the delegate still in force but keeps the
 * whole delegation trail, so a later reviewer can see every hand-off.
 */
function delegate(lot: Lot, round: Round, marks: Evidence, target: number, reason: string,
                  origin: number): LotDecision {
  if (!round.retest) {
    return refuse('delegation-not-allowed', 'only a retest round can be delegated to another instrument');
  }
  if (round.close) {
    return refuse('delegation-not-allowed', 'a concluded round cannot be delegated');
  }
  if (target === origin || target === lot.intake.meter) {
    return refuse('delegation-not-allowed', 'the named instrument already carries this round');
  }
  if (currentDelegation(round)?.meter === target) {
    return refuse('already-delegated', 'that instrument already carries this round');
  }
  // Measurements from any instrument other than the one now responsible cannot
  // stand. The verdict must rest solely on readings from the instrument that
  // actually carries the round. A delegate named again after an intervening
  // hand-off recovers the material it supplied and had set aside.
  const excluded: ExcludedObservation[] = [];
  const readings: Partial<Record<Measure, Observation>> = {};
  const replaced = new Set<Measure>();
  for (const metric of TESTS) {
    const reading = round.readings[metric];
    if (!reading) continue;
    if (reading.meter === target) readings[metric] = reading;
    else {
      excluded.push({...reading, metric, reason: 'delegation-changed', excludedBy: marks});
      replaced.add(metric);
    }
  }
  for (const earlier of round.excluded ?? []) {
    const {reason: _reason, excludedBy: _excludedBy, ...reading} = earlier;
    if (earlier.meter === target && !replaced.has(earlier.metric) && readings[earlier.metric] === undefined) {
      readings[earlier.metric] = reading;
    } else {
      excluded.push(earlier);
    }
  }
  const {excluded: _prior, ...base} = round;
  return replaceRound(lot, {
    ...base,
    readings,
    delegations: [...(round.delegations ?? []), {meter: target, request: marks}],
    ...(excluded.length ? {excluded} : {}),
  });
}

/**
 * Withdraw the delegation in force for this round. The request must come from
 * the instrument that made the delegation, or from the instrument that opened
 * the lot (which may always take its sample back). Readings supplied by the
 * delegate are retained for audit but can no longer contribute to a verdict.
 */
function revoke(lot: Lot, round: Round, marks: Evidence, reason: string, origin: number): LotDecision {
  const inForce = currentDelegation(round);
  if (!inForce) return refuse('not-delegated', 'this round has no live delegation to revoke');
  if (round.close) return refuse('not-open', 'a concluded round can no longer change hands');
  if (inForce.request.meter !== origin && lot.intake.meter !== origin) {
    return refuse('wrong-meter', 'only the delegating or intake instrument can revoke the hand-off');
  }
  const excluded: ExcludedObservation[] = [];
  const readings: Partial<Record<Measure, Observation>> = {};
  for (const metric of TESTS) {
    const reading = round.readings[metric];
    if (!reading) continue;
    if (reading.meter === inForce.meter) {
      excluded.push({...reading, metric, reason: 'delegation-revoked', excludedBy: marks});
    } else {
      readings[metric] = reading;
    }
  }
  const delegations = round.delegations!.map(delegation =>
    delegation === inForce ? {...delegation, revoked: {marks, reason}} : delegation);
  const preserved = [...(round.excluded ?? []), ...excluded];
  const {excluded: _prior, ...base} = round;
  return replaceRound(lot, {
    ...base,
    readings,
    delegations,
    ...(preserved.length ? {excluded: preserved} : {}),
  });
}

export function applyExamination(existing: Lot | undefined, record: InstrumentRecord): LotDecision {
  const {event, meter} = record;
  const marks = evidenceOf(record);
  if (event.action === 'open') return open(existing, event, marks);
  if (!existing) return refuse('not-found', 'the sample ID has no intake record');
  if (existing.void) return refuse('voided', 'the sample ID was permanently voided');
  const round = activeRound(existing);

  // Only the instrument that opened the lot controls the hand-off: it may
  // delegate, reassign or reclaim a retest round. The delegate itself may only
  // complete the round it was given.
  if (event.action === 'delegate') {
    if (meter !== existing.intake.meter) {
      return refuse('delegation-not-allowed', 'only the sample owner can delegate a retest round');
    }
    if (event.round !== round.number) return refuse('outdated-round', 'event round does not match the current round');
    const target = delegatedMeter(event);
    if (!target) return refuse('delegation-not-allowed', 'the delegated instrument must be named');
    return delegate(existing, round, marks, target, event.reason, meter);
  }
  if (event.action === 'revoke') {
    if (meter !== existing.intake.meter) {
      return refuse('delegation-not-allowed', 'only the sample owner can revoke a hand-off');
    }
    if (event.round !== round.number) return refuse('outdated-round', 'event round does not match the current round');
    return revoke(existing, round, marks, event.reason, meter);
  }

  // An event addressed to an older round is stale regardless of instrument.
  // Reporting it as such keeps the audit honest even when the current round is
  // delegated: it is old-round material, not a hand-off violation.
  if (event.round !== round.number) {
    return refuse('outdated-round', 'event round does not match the current round');
  }

  const inForce = currentDelegation(round);
  if (inForce) {
    if (round.close) {
      // Once the delegated round is concluded the sample returns to its owner;
      // the delegate may not start another retest or void the sample.
      if (meter !== existing.intake.meter) {
        return refuse('delegation-not-allowed', 'a delegate may only complete the round it was given');
      }
    } else if (event.action === 'void') {
      // Withdrawal is a sample-level decision that always stays with the owner.
      if (meter !== existing.intake.meter) {
        return refuse('delegation-not-allowed', 'only the sample owner can withdraw it');
      }
    } else {
      // The round is open and delegated: only the delegate may measure or
      // conclude it; it cannot advance the sample to a further retest.
      if (meter !== inForce.meter) {
        return refuse('delegated-away', 'this round was delegated to another instrument');
      }
      if (event.action === 'retest') {
        return refuse('delegation-not-allowed', 'a delegate may only complete the round it was given');
      }
    }
  } else {
    // A lot stays with the instrument that opened it. A record from an
    // instrument whose delegation was withdrawn is identified as such so the
    // reason for non-adoption is visible.
    if (meter !== existing.intake.meter) {
      if (wasRevokedDelegate(round, meter)) {
        return refuse('delegation-revoked', 'the delegation for this round was withdrawn');
      }
      return refuse('wrong-meter', 'sample events must come from the meter that opened the lot');
    }
  }
  switch (event.action) {
    case 'reading': return addObservation(existing, round, event, marks);
    case 'close': return close(existing, round, marks);
    case 'retest': return retest(existing, round, marks, event.reason);
    case 'void': return {accepted: true, lot: {...existing, void: {marks, reason: event.reason, round: round.number}}};
  }
}

export type LotPhase = 'collecting' | 'failed' | 'qualified' | 'void';

export function lotPhase(lot: Lot): LotPhase {
  if (lot.void) return 'void';
  const round = activeRound(lot);
  if (!round.close) return 'collecting';
  return round.close.verdict.qualified ? 'qualified' : 'failed';
}

export function nextExpected(lot: Lot): string[] {
  const phase = lotPhase(lot);
  if (phase === 'void') return [];
  if (phase === 'qualified') return ['issue', 'void'];
  if (phase === 'failed') return lot.history.length < MAX_ROUNDS ? ['retest', 'void'] : ['void'];
  const round = activeRound(lot);
  const missing = missingMetrics(measurements(round));
  return missing.length ? [...missing, 'void'] : ['close', 'void'];
}

/** Human-readable delegation trail for a lot, oldest round first. */
export function delegationTrail(lot: Lot) {
  return lot.history.flatMap(round => (round.delegations ?? []).map(delegation => ({
    round: round.number,
    meter: delegation.meter,
    request: delegation.request,
    ...(delegation.revoked ? {revoked: delegation.revoked} : {}),
    active: currentDelegation(round) === delegation,
  })));
}
