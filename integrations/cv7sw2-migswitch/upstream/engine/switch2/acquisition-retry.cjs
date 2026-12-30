'use strict';

function retryBlockers(report) {
  if (!report) return [];
  const blockers = [];
  const add = reason => {if (!blockers.includes(reason)) blockers.push(reason);};
  if (report.cleanedUp !== true) add('cleanup-not-confirmed');
  if (report.failureSummary?.retainResources === true) add('failure-summary-retains-resources');
  if (report.placementUncertain === true) add('placement-uncertain');
  if (report.cacheNeedsRestore === true) add('cache-needs-restore');
  if (report.memoryControl?.pending === true) add('memory-control-pending');
  if (report.retainedMemory?.pending === true) add('retained-memory-pending');
  if (report.nativeRo?.worker && report.nativeRo.worker.joined !== true) add('native-worker-pending');
  if ((report.retained?.threads?.length || 0) > 0) add('threads-retained');
  if ((report.retained?.handles?.length || 0) > 0) add('handles-retained');
  if ((report.retained?.created?.length || 0) > 0) add('scratch-retained');
  return blockers;
}

module.exports = {retryBlockers};
