import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Registry, lotView} from '../src/lab/registry.js';
import {activeRound, authorizedMeter, currentDelegation, delegationTrail, lotPhase} from '../src/lab/lots.js';
import {roundHistory} from '../src/lab/inspection.js';
import {FrameReader} from '../src/wire/frame.js';
import {decode, encode, type Examination} from '../src/wire/examination.js';
import {IntakeService} from '../src/desk/service.js';
import {Checkpoint} from '../src/desk/checkpoint.js';
const LOT = 'R-21';
const ORIGINAL = 8;
const DELEGATE = 31;
const OTHER = 44;
const opening: Examination = {action: 'open', lot: LOT, crop: 'wheat', grams: 800};

function record(event: Examination, serial: number, meter = ORIGINAL) {
  const item = new FrameReader().push(encode(event, meter, serial))[0]!;
  assert.ok('frame' in item);
  return decode(item.frame);
}

function admit(registry: Registry, event: Examination, serial: number, meter = ORIGINAL) {
  return registry.admit(record(event, serial, meter));
}

function readings(round: number, moisture: number): Examination[] {
  return [
    {action: 'reading', lot: LOT, round, metric: 'moisture', basisPoints: moisture},
    {action: 'reading', lot: LOT, round, metric: 'foreignMatter', basisPoints: 60},
    {action: 'reading', lot: LOT, round, metric: 'damaged', basisPoints: 300},
  ];
}

/** Fail round one and open a retest with the original instrument. */
function failedForRetest(registry: Registry, serial = 2): number {
  assert.deepEqual(admit(registry, opening, 1), {state: 'accepted', lot: LOT});
  for (const event of readings(1, 1500)) admit(registry, event, serial++);
  admit(registry, {action: 'close', lot: LOT, round: 1}, serial++);
  admit(registry, {action: 'retest', lot: LOT, round: 1, reason: '首检未过'}, serial++);
  return serial;
}

function allAccepted(registry: Registry, events: Examination[], serial: number, meter = ORIGINAL) {
  for (const event of events) {
    const result = admit(registry, event, serial++, meter);
    assert.equal(result.state, 'accepted', JSON.stringify(result));
  }
  return serial;
}

test('a delegated retest only counts readings and verdict from the named instrument', () => {
  const registry = new Registry();
  let serial = failedForRetest(registry);
  assert.equal(admit(registry, {action: 'delegate', lot: LOT, round: 2, target: DELEGATE, reason: '原台首检失败'}, serial++).state, 'accepted');
  assert.equal(authorizedMeter(registry.lot(LOT), activeRound(registry.lot(LOT))), DELEGATE);

  // The original instrument cannot deliver readings for a round it handed off.
  const stray = admit(registry, readings(2, 1200)[0]!, serial++, ORIGINAL);
  assert.ok('code' in stray);
  assert.equal(stray.code, 'delegated-away');

  // Nor can an unrelated instrument.
  const unrelated = admit(registry, readings(2, 1200)[0]!, serial++, OTHER);
  assert.ok('code' in unrelated);
  assert.equal(unrelated.code, 'delegated-away');

  serial = allAccepted(registry, readings(2, 1200), serial, DELEGATE);
  assert.equal(admit(registry, {action: 'close', lot: LOT, round: 2}, serial++, DELEGATE).state, 'accepted');
  assert.equal(lotPhase(registry.lot(LOT)), 'qualified');
  assert.equal(authorizedMeter(registry.lot(LOT), activeRound(registry.lot(LOT))), DELEGATE);
  const view = lotView(registry.lot(LOT));
  assert.equal(view.activeMeter, DELEGATE);
  assert.equal(view.delegatedTo, DELEGATE);
  assert.ok(view.readings.every(reading => reading.sourceMeter === DELEGATE));
});

test('a verdict can only be concluded by the instrument that currently carries the round', () => {
  const registry = new Registry();
  let serial = failedForRetest(registry);
  admit(registry, {action: 'delegate', lot: LOT, round: 2, target: DELEGATE, reason: '复验委托'}, serial++);
  serial = allAccepted(registry, readings(2, 1200), serial, DELEGATE);
  const originClose = admit(registry, {action: 'close', lot: LOT, round: 2}, serial++, ORIGINAL);
  assert.ok('code' in originClose);
  assert.equal(originClose.code, 'delegated-away');
  assert.equal(admit(registry, {action: 'close', lot: LOT, round: 2}, serial++, DELEGATE).state, 'accepted');
});

test('only the round open at delegation time is affected; earlier rounds stay intact', () => {
  const registry = new Registry();
  let serial = failedForRetest(registry);
  const failedRound = roundHistory(registry.lot(LOT)).rounds[0]!;
  // Round 1 is already closed; naming it must not re-open or move it.
  const stale = admit(registry, {action: 'delegate', lot: LOT, round: 1, target: DELEGATE, reason: '错轮'}, serial++);
  assert.ok('code' in stale);
  assert.equal(stale.code, 'outdated-round');
  admit(registry, {action: 'delegate', lot: LOT, round: 2, target: DELEGATE, reason: '正确轮次'}, serial++);
  const after = roundHistory(registry.lot(LOT)).rounds[0]!;
  assert.deepEqual(after, failedRound);
  assert.equal(after.meter, ORIGINAL);
});

test('reassignment replaces the delegate and sets aside the earlier instrument readings', () => {
  const registry = new Registry();
  let serial = failedForRetest(registry);
  admit(registry, {action: 'delegate', lot: LOT, round: 2, target: DELEGATE, reason: '初次委托'}, serial++);
  // The delegate supplies two metrics; the third has not arrived yet.
  admit(registry, {action: 'reading', lot: LOT, round: 2, metric: 'moisture', basisPoints: 1210}, serial++, DELEGATE);
  admit(registry, {action: 'reading', lot: LOT, round: 2, metric: 'foreignMatter', basisPoints: 55}, serial++, DELEGATE);

  // The hand-off is reassigned before any verdict.
  assert.equal(admit(registry, {action: 'delegate', lot: LOT, round: 2, target: OTHER, reason: '改派'}, serial++).state, 'accepted');
  let round = activeRound(registry.lot(LOT));
  assert.deepEqual(round.readings, {});
  assert.equal(round.excluded?.length, 2);
  assert.ok(round.excluded!.every(reading => reading.reason === 'delegation-changed'));
  assert.equal(currentDelegation(round)!.meter, OTHER);

  // The old delegate's late frames are rejected and their reason is recorded.
  const late = admit(registry, {action: 'reading', lot: LOT, round: 2, metric: 'damaged', basisPoints: 200}, serial++, DELEGATE);
  assert.ok('code' in late);
  assert.equal(late.code, 'delegated-away');

  serial = allAccepted(registry, readings(2, 1180), serial, OTHER);
  assert.equal(admit(registry, {action: 'close', lot: LOT, round: 2}, serial++, OTHER).state, 'accepted');
  assert.equal(lotPhase(registry.lot(LOT)), 'qualified');
  const receiptLot = registry.lot(LOT);
  assert.ok(roundHistory(receiptLot).rounds[1]!.readings.every(reading => reading.meter === OTHER));
  assert.equal(roundHistory(receiptLot).rounds[1]!.excluded?.length, 2);
});

test('a revoked hand-off is attributed and reports the reason instead of a bare wrong-meter', () => {
  const registry = new Registry();
  let serial = failedForRetest(registry);
  admit(registry, {action: 'delegate', lot: LOT, round: 2, target: DELEGATE, reason: '复验委托'}, serial++);
  admit(registry, {action: 'reading', lot: LOT, round: 2, metric: 'moisture', basisPoints: 1200}, serial++, DELEGATE);
  assert.equal(admit(registry, {action: 'revoke', lot: LOT, round: 2, reason: '受托台停机'}, serial++, ORIGINAL).state, 'accepted');
  const round = activeRound(registry.lot(LOT));
  assert.deepEqual(round.readings, {});
  assert.equal(round.excluded?.[0]?.reason, 'delegation-revoked');
  assert.equal(currentDelegation(round), undefined);
  const late = admit(registry, {action: 'reading', lot: LOT, round: 2, metric: 'foreignMatter', basisPoints: 55}, serial++, DELEGATE);
  assert.ok('code' in late);
  assert.equal(late.code, 'delegation-revoked');
  // The intake instrument resumes the round.
  assert.equal(authorizedMeter(registry.lot(LOT), activeRound(registry.lot(LOT))), ORIGINAL);
  serial = allAccepted(registry, readings(2, 1190), serial, ORIGINAL);
  assert.equal(admit(registry, {action: 'close', lot: LOT, round: 2}, serial++, ORIGINAL).state, 'accepted');
});

test('a late record from the old instrument stays queryable by its meter and serial', () => {
  const registry = new Registry();
  let serial = failedForRetest(registry);
  admit(registry, {action: 'delegate', lot: LOT, round: 2, target: DELEGATE, reason: '复验委托'}, serial++);
  const lateSerial = serial++;
  const late = admit(registry, {action: 'reading', lot: LOT, round: 2, metric: 'moisture', basisPoints: 1100}, lateSerial, ORIGINAL);
  assert.ok('code' in late);
  const stored = registry.serial(ORIGINAL, lateSerial);
  assert.equal(stored?.outcome.state, 'rejected');
  assert.equal((stored?.outcome as {code: string}).code, 'delegated-away');
  // Its digest remains available for the original instrument's export trail.
  assert.equal(stored?.digest, record({action: 'reading', lot: LOT, round: 2, metric: 'moisture', basisPoints: 1100}, lateSerial, ORIGINAL).digest);
});

test('delegation history and receipt name the instrument for each stage and replay identically', async () => {
  const service = new IntakeService();
  const events: Examination[] = [{action: 'open', lot: LOT, crop: 'wheat', grams: 800},
    ...readings(1, 1500), {action: 'close', lot: LOT, round: 1},
    {action: 'retest', lot: LOT, round: 1, reason: '首检未过'},
    {action: 'delegate', lot: LOT, round: 2, target: DELEGATE, reason: '复验委托'}];
  const frames: Buffer[] = [];
  let serial = 1;
  for (const event of events) frames.push(encode(event, ORIGINAL, serial++));
  for (const event of readings(2, 1200)) frames.push(encode(event, DELEGATE, serial++));
  frames.push(encode({action: 'close', lot: LOT, round: 2}, DELEGATE, serial++));
  const run = async () => {
    const intake = new IntakeService();
    await intake.ingest(frames);
    return intake;
  };
  const first = await run();
  const receipt = first.receipt(LOT);
  assert.equal(receipt.instruments.intakeMeter, ORIGINAL);
  assert.equal(receipt.instruments.originalMeter, ORIGINAL);
  assert.equal(receipt.instruments.retestMeter, DELEGATE);
  assert.equal(receipt.instruments.delegated, true);
  assert.equal(receipt.retestTrail[0]!.requestMeter, ORIGINAL);
  assert.equal(receipt.retestTrail[0]!.carriedBy, DELEGATE);
  assert.equal(first.verify(receipt), 'current');

  const replayed = Checkpoint.parse(first.serialize());
  const second = new IntakeService(replayed);
  assert.deepEqual(second.receipt(LOT), receipt);
  assert.equal(second.verify(receipt), 'current');
  assert.deepEqual(delegationTrail(replayed.lot(LOT)).map(x => x.meter), [DELEGATE]);
});

test('a delegation on one lot does not disturb another open lot from the same instrument', async () => {
  const service = new IntakeService();
  const a = 'R-30';
  const b = 'R-31';
  const frames: Buffer[] = [];
  let serial = 1;
  for (const lot of [a, b]) {
    frames.push(encode({action: 'open', lot, crop: 'rice', grams: 600}, ORIGINAL, serial++));
    for (const event of readings(1, 1500).map(e => ({...e, lot}))) frames.push(encode(event, ORIGINAL, serial++));
    frames.push(encode({action: 'close', lot, round: 1}, ORIGINAL, serial++));
    frames.push(encode({action: 'retest', lot, round: 1, reason: '复验'}, ORIGINAL, serial++));
  }
  // Delegate only lot A's second round.
  frames.push(encode({action: 'delegate', lot: a, round: 2, target: DELEGATE, reason: '改派A'}, ORIGINAL, serial++));
  for (const event of readings(2, 1200).map(e => ({...e, lot: a}))) frames.push(encode(event, DELEGATE, serial++));
  frames.push(encode({action: 'close', lot: a, round: 2}, DELEGATE, serial++));
  // Lot B continues entirely on the original instrument and still qualifies.
  for (const event of readings(2, 1250).map(e => ({...e, lot: b}))) frames.push(encode(event, ORIGINAL, serial++));
  frames.push(encode({action: 'close', lot: b, round: 2}, ORIGINAL, serial++));
  await service.ingest(frames);
  assert.equal(service.status(a).phase, 'qualified');
  assert.equal(service.status(b).phase, 'qualified');
  const receiptA = service.receipt(a);
  const receiptB = service.receipt(b);
  assert.equal(receiptA.instruments.retestMeter, DELEGATE);
  assert.equal(receiptB.instruments.retestMeter, ORIGINAL);
  assert.equal(receiptB.instruments.delegated, false);
  assert.equal(service.verify(receiptA), 'current');
  assert.equal(service.verify(receiptB), 'current');
});

test('the original instrument may reclaim a round; its own later readings count again', () => {
  const registry = new Registry();
  let serial = failedForRetest(registry);
  admit(registry, {action: 'delegate', lot: LOT, round: 2, target: DELEGATE, reason: '复验委托'}, serial++);
  admit(registry, {action: 'revoke', lot: LOT, round: 2, reason: '退回改派'}, serial++, ORIGINAL);
  assert.equal(authorizedMeter(registry.lot(LOT), activeRound(registry.lot(LOT))), ORIGINAL);
  serial = allAccepted(registry, readings(2, 1190), serial, ORIGINAL);
  assert.equal(admit(registry, {action: 'close', lot: LOT, round: 2}, serial++, ORIGINAL).state, 'accepted');
  assert.equal(lotPhase(registry.lot(LOT)), 'qualified');
});

test('delegation requires a named, distinct instrument and a retest round', () => {
  const registry = new Registry();
  let serial = failedForRetest(registry);
  const self = admit(registry, {action: 'delegate', lot: LOT, round: 2, target: ORIGINAL, reason: '自派'}, serial++);
  assert.ok('code' in self);
  assert.equal(self.code, 'delegation-not-allowed');
  // Round one already has its verdict; a request for it is out of date.
  const closed = admit(registry, {action: 'delegate', lot: LOT, round: 1, target: DELEGATE, reason: '轮次不对'}, serial++);
  assert.ok('code' in closed);
  assert.equal(closed.code, 'outdated-round');
  // A first round is never a retest round, so it cannot be handed off at all.
  const fresh = new Registry();
  admit(fresh, opening, 1);
  const firstRound = admit(fresh, {action: 'delegate', lot: LOT, round: 1, target: DELEGATE, reason: '首检'}, 2);
  assert.ok('code' in firstRound);
  assert.equal(firstRound.code, 'delegation-not-allowed');
});

test('a delegate completes its round but cannot open a further retest or void the sample', () => {
  const registry = new Registry();
  let serial = failedForRetest(registry);
  admit(registry, {action: 'delegate', lot: LOT, round: 2, target: DELEGATE, reason: '复验委托'}, serial++);
  for (const event of readings(2, 1500)) admit(registry, event, serial++, DELEGATE);
  admit(registry, {action: 'close', lot: LOT, round: 2}, serial++, DELEGATE);
  assert.equal(lotPhase(registry.lot(LOT)), 'failed');
  const again = admit(registry, {action: 'retest', lot: LOT, round: 2, reason: '再复验'}, serial++, DELEGATE);
  assert.ok('code' in again);
  assert.equal(again.code, 'delegation-not-allowed');
  const withdraw = admit(registry, {action: 'void', lot: LOT, round: 2, reason: '作废'}, serial++, DELEGATE);
  assert.ok('code' in withdraw);
  assert.equal(withdraw.code, 'delegation-not-allowed');
  // The sample owner can still start the next retest on its own instrument.
  assert.equal(admit(registry, {action: 'retest', lot: LOT, round: 2, reason: '再复验'}, serial++, ORIGINAL).state, 'accepted');
  assert.equal(authorizedMeter(registry.lot(LOT), activeRound(registry.lot(LOT))), ORIGINAL);
});

test('re-delegating to an earlier instrument restores its already-received readings', () => {
  const registry = new Registry();
  let serial = failedForRetest(registry);
  admit(registry, {action: 'delegate', lot: LOT, round: 2, target: DELEGATE, reason: '初派'}, serial++);
  admit(registry, {action: 'reading', lot: LOT, round: 2, metric: 'moisture', basisPoints: 1200}, serial++, DELEGATE);
  admit(registry, {action: 'delegate', lot: LOT, round: 2, target: OTHER, reason: '改派'}, serial++);
  assert.deepEqual(activeRound(registry.lot(LOT)).readings, {});
  admit(registry, {action: 'delegate', lot: LOT, round: 2, target: DELEGATE, reason: '改回原受托台'}, serial++);
  const round = activeRound(registry.lot(LOT));
  assert.equal(round.readings.moisture?.meter, DELEGATE);
  assert.equal(round.readings.moisture?.basisPoints, 1200);
  assert.deepEqual(delegationTrail(registry.lot(LOT)).map(x => [x.meter, x.active]),
    [[DELEGATE, false], [OTHER, false], [DELEGATE, true]]);
});

test('a reassigned delegation is isolated to its round and replays from the ledger exactly', async () => {
  const service = new IntakeService();
  const otherLot = 'R-40';
  const frames: Buffer[] = [];
  let serial = 1;
  const push = (event: Examination, meter: number) => frames.push(encode(event, meter, serial++));

  // Two samples opened on the original instrument; both fail first inspection.
  for (const lot of [LOT, otherLot]) {
    push({action: 'open', lot, crop: 'wheat', grams: 800}, ORIGINAL);
    for (const event of readings(1, 1500).map(e => ({...e, lot}))) push(event, ORIGINAL);
    push({action: 'close', lot, round: 1}, ORIGINAL);
    push({action: 'retest', lot, round: 1, reason: '首检未过'}, ORIGINAL);
  }
  // LOT is delegated, its delegate supplies partial material, then is replaced.
  push({action: 'delegate', lot: LOT, round: 2, target: DELEGATE, reason: '复验委托'}, ORIGINAL);
  push({action: 'reading', lot: LOT, round: 2, metric: 'moisture', basisPoints: 1210}, DELEGATE);
  push({action: 'delegate', lot: LOT, round: 2, target: OTHER, reason: '受托台停机改派'}, ORIGINAL);
  // The old delegate's late material is not adopted.
  push({action: 'reading', lot: LOT, round: 2, metric: 'foreignMatter', basisPoints: 55}, DELEGATE);
  for (const event of readings(2, 1180)) push(event, OTHER);
  push({action: 'close', lot: LOT, round: 2}, OTHER);
  // The unaffected sample finishes entirely on the original instrument.
  for (const event of readings(2, 1240).map(e => ({...e, lot: otherLot}))) push(event, ORIGINAL);
  push({action: 'close', lot: otherLot, round: 2}, ORIGINAL);

  const report = await service.ingest(frames);
  assert.equal(report.counts.rejected, 1); // the old delegate's late reading
  const stale = report.findings.find(f => f.state === 'rejected')!;
  assert.equal(stale.code, 'delegated-away');

  const receiptA = service.receipt(LOT);
  const receiptB = service.receipt(otherLot);
  assert.deepEqual(receiptA.instruments, {
    intakeMeter: ORIGINAL, originalMeter: ORIGINAL, retestMeter: OTHER, delegated: true,
  });
  assert.deepEqual(receiptB.instruments, {
    intakeMeter: ORIGINAL, originalMeter: ORIGINAL, retestMeter: ORIGINAL, delegated: false,
  });
  assert.equal(service.verify(receiptA), 'current');
  assert.equal(service.verify(receiptB), 'current');

  // Replaying the stored ledger reproduces both receipts and the rejection audit.
  const replayed = new IntakeService(Checkpoint.parse(service.serialize()));
  assert.deepEqual(replayed.receipt(LOT), receiptA);
  assert.deepEqual(replayed.receipt(otherLot), receiptB);
  assert.equal(replayed.verify(receiptA), 'current');
  const staleEvidence = service.evidence(LOT).find(entry => entry.record.meter === DELEGATE
    && entry.record.event.action === 'reading' && entry.record.event.metric === 'foreignMatter');
  assert.equal(staleEvidence?.result.state, 'rejected');
  assert.equal((staleEvidence?.result as {code: string}).code, 'delegated-away');
});

test('old-round material from the original instrument is reported as stale, not as a hand-off violation', () => {
  const registry = new Registry();
  let serial = failedForRetest(registry);
  admit(registry, {action: 'delegate', lot: LOT, round: 2, target: DELEGATE, reason: '复验委托'}, serial++);
  // A round-1 reading that only now arrives from the original instrument.
  const stale = admit(registry, {action: 'reading', lot: LOT, round: 1, metric: 'moisture', basisPoints: 1490}, serial++, ORIGINAL);
  assert.ok('code' in stale);
  assert.equal(stale.code, 'outdated-round');
  // An old round addressed by the delegate is likewise stale.
  const staleDelegate = admit(registry, {action: 'reading', lot: LOT, round: 1, metric: 'damaged', basisPoints: 100}, serial++, DELEGATE);
  assert.ok('code' in staleDelegate);
  assert.equal(staleDelegate.code, 'outdated-round');
  // The audit keeps both as their own serials with their own reasons.
  assert.equal(registry.serial(ORIGINAL, serial - 2)?.outcome.state, 'rejected');
});
