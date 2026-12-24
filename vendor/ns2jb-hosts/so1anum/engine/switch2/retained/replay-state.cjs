function canRetireAfterFailure(report) {
  const retained = report.retainedMemory;

  if (report.nativeRo || report.placementUncertain || report.replayUnsafe ||
      retained?.pending || report.memoryControl?.pending)
    return false;
  if (!retained?.promoted || retained.retired) return true;
  return retained.ready === true && retained.canonical === true &&
    retained.zeroCountVerified === true && report.memoryControl?.ready === true;
}

function retirementProved(report) {
  return !report.nativeRo &&
    (report.retainedMemory?.promoted !== true ||
      report.retainedMemory.retired === true);
}

module.exports = {canRetireAfterFailure, retirementProved};
