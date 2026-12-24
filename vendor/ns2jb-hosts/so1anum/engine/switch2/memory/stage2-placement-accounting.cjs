// The absolute reference is itself a quiet command-1009 report. Its interval
// includes the report path's 0x20 object, while the placement interval starts
// after that object retires. A live allocation therefore appears 0x20 smaller
// relative to the stored reference. This is reporting arithmetic only: the
// guard still occupies a complete 0x330 class chunk.
const REPORT_REFERENCE_CREDIT = 0x20;
// After the reservation is released and Commit has launched, but before any
// guard is released, the owned wave has one exact live allocation graph.  A
// different low-water mark at this boundary is foreign overlap: even if that
// graph retires before guard0 runs, it can reorder the central free extents.
const RESET_ACCOUNTING = Object.freeze({charge: 0x1370});
const CLAIM_ACCOUNTING = Object.freeze({liveCharge: 0x330,
  charge: 0x330 - REPORT_REFERENCE_CREDIT,
  allowedExtras: Object.freeze([0, 0xd0])});
const FINAL_ACCOUNTING = Object.freeze({liveCharge: 0xcc0,
  charge: 0xcc0 - REPORT_REFERENCE_CREDIT,
  allowedExtras: Object.freeze([0, 0x70, 0xb0, 0xd0])});
const NORMAL_GUARD_RESULT = 0x202;
const EMPTY_PATH_RESULT = 0x2eea02;

function expectedFrees(baseline, accounting) {
  return accounting.allowedExtras.map(extra =>
    baseline - accounting.charge - extra);
}

function resetAccountingMatches(baseline, observed, transport = 0,
    result = 0) {
  return Number.isSafeInteger(baseline) && Number.isSafeInteger(observed) &&
    transport === 0 && result === 0 &&
    observed === baseline - RESET_ACCOUNTING.charge;
}

function expectedGuardResults(claimRejected = false) {
  return {guard0: NORMAL_GUARD_RESULT,
    guard1: claimRejected ? EMPTY_PATH_RESULT : NORMAL_GUARD_RESULT,
    guard2: claimRejected ? EMPTY_PATH_RESULT : NORMAL_GUARD_RESULT};
}

module.exports = {REPORT_REFERENCE_CREDIT, RESET_ACCOUNTING,
  CLAIM_ACCOUNTING, FINAL_ACCOUNTING,
  NORMAL_GUARD_RESULT, EMPTY_PATH_RESULT,
  expectedFrees, expectedGuardResults, resetAccountingMatches};
