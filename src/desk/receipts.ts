import {FormatError, sha256} from '../wire/bytes.js';
import {TESTS, type Measure} from '../wire/examination.js';
import {activeRound, authorizedMeter, type Evidence, type Lot, lotPhase} from '../lab/lots.js';

export interface DocumentReading {
  metric: Measure;
  basisPoints: number;
  evidence: Evidence;
}

/**
 * Which instrument carried each stage of the sample. The intake instrument is
 * the one that opened the lot; a retest round may have been delegated, in
 * which case the retest instrument differs from the intake instrument.
 */
export interface InstrumentTrail {
  intakeMeter: number;
  originalMeter: number;
  retestMeter: number;
  delegated: boolean;
}

interface ReceiptBody {
  schema: 1;
  lot: string;
  crop: string;
  grams: number;
  round: number;
  policy: string;
  instruments: InstrumentTrail;
  intake: Evidence;
  readings: DocumentReading[];
  decision: Evidence;
  retestTrail: {
    round: number;
    reason: string;
    request: Evidence;
    requestMeter: number;
    carriedBy: number;
    previousDecision: Evidence;
    previousFailures: Measure[];
  }[];
}

export interface Receipt extends ReceiptBody {
  digest: string;
}

function sourceOnly(value: Evidence): Evidence {
  return {meter: value.meter, serial: value.serial, digest: value.digest};
}

/**
 * Which instrument produced the original (first) verdict and which carried the
 * current qualifying round. A round that was not delegated was, by rule,
 * carried by the intake instrument.
 */
export function instrumentTrail(lot: Lot): InstrumentTrail {
  const round = activeRound(lot);
  const retestMeter = authorizedMeter(lot, round);
  return {
    intakeMeter: lot.intake.meter,
    originalMeter: lot.intake.meter,
    retestMeter,
    // True when the qualifying retest was actually performed by another
    // instrument. A withdrawn hand-off that returned to the opener is not a
    // delegated retest, even though the history records the attempt.
    delegated: retestMeter !== lot.intake.meter,
  };
}

function bodyDigest(body: ReceiptBody): string {
  // Use a fixed field order for documents that crossed a JSON export boundary.
  return sha256(JSON.stringify({
    schema: body.schema,
    lot: body.lot,
    crop: body.crop,
    grams: body.grams,
    round: body.round,
    policy: body.policy,
    instruments: body.instruments,
    intake: sourceOnly(body.intake),
    readings: body.readings.map(reading => ({
      metric: reading.metric, basisPoints: reading.basisPoints, evidence: sourceOnly(reading.evidence),
    })),
    decision: sourceOnly(body.decision),
    retestTrail: body.retestTrail.map(step => ({
      round: step.round, reason: step.reason, request: sourceOnly(step.request),
      requestMeter: step.requestMeter, carriedBy: step.carriedBy,
      previousDecision: sourceOnly(step.previousDecision), previousFailures: step.previousFailures,
    })),
  }));
}

export function issueReceipt(lot: Lot): Receipt {
  const round = activeRound(lot);
  if (lotPhase(lot) !== 'qualified' || !round.close) {
    throw new FormatError('no-receipt', 'only a current qualified lot can receive a receipt');
  }
  const body: ReceiptBody = {
    schema: 1,
    lot: lot.id,
    crop: lot.crop,
    grams: lot.grams,
    round: round.number,
    policy: round.close.verdict.policy,
    instruments: instrumentTrail(lot),
    intake: sourceOnly(lot.intake),
    readings: TESTS.map(metric => {
      const reading = round.readings[metric]!;
      return {metric, basisPoints: reading.basisPoints, evidence: sourceOnly(reading)};
    }),
    decision: sourceOnly(round.close.marks),
    retestTrail: lot.history.slice(1).map((later, index) => {
      const previous = lot.history[index]!.close!;
      return {
        round: later.number,
        reason: later.retest!.reason,
        request: sourceOnly(later.retest!.marks),
        requestMeter: later.retest!.marks.meter,
        carriedBy: authorizedMeter(lot, later),
        previousDecision: sourceOnly(previous.marks),
        previousFailures: [...previous.verdict.failed],
      };
    }),
  };
  return {...body, digest: bodyDigest(body)};
}

export type ReceiptStatus = 'current' | 'withdrawn' | 'unknown' | 'changed' | 'invalid';

export function checkReceipt(receipt: Receipt, lot: Lot | undefined): ReceiptStatus {
  try {
    if (!receipt || receipt.schema !== 1 || receipt.digest !== bodyDigest(receipt)) return 'invalid';
  } catch (error) {
    if (error instanceof TypeError) return 'invalid';
    throw error;
  }
  if (!lot || lot.id !== receipt.lot) return 'unknown';
  if (lot.void) {
    const {void: _, ...beforeVoid} = lot;
    return lotPhase(beforeVoid) === 'qualified' && issueReceipt(beforeVoid).digest === receipt.digest
      ? 'withdrawn' : 'changed';
  }
  if (lotPhase(lot) !== 'qualified') return 'changed';
  return issueReceipt(lot).digest === receipt.digest ? 'current' : 'changed';
}
