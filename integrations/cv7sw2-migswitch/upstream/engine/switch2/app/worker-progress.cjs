'use strict';

function callIdentity(call, index) {
  return {index, name: call?.name || null, kind: call?.kind || null};
}

function summarizeWorkerProgress(worker, values, sentinel) {
  if (!Array.isArray(worker.calls) || !Array.isArray(worker.logicalResultIndices) ||
      worker.calls.length !== worker.logicalResultIndices.length)
    throw Error('Worker call/result map differs');
  const logical = worker.logicalResultIndices.map(index => values[index]);
  const firstIncompleteIndex = logical.findIndex(value => value === sentinel);
  const completedLimit = firstIncompleteIndex < 0 ? logical.length : firstIncompleteIndex;
  const completed = logical.slice(0, completedLimit).map((value, index) => ({
    ...callIdentity(worker.calls[index], index), result: value.toString(),
  }));
  const laterCompleted = firstIncompleteIndex < 0 ? [] : logical.slice(firstIncompleteIndex + 1)
    .map((value, offset) => ({value, index: firstIncompleteIndex + 1 + offset}))
    .filter(item => item.value !== sentinel)
    .map(item => ({...callIdentity(worker.calls[item.index], item.index), result: item.value.toString()}));
  return {
    completedCount: completed.length,
    lastCompleted: completed.at(-1) || null,
    firstIncomplete: firstIncompleteIndex < 0 ? null :
      callIdentity(worker.calls[firstIncompleteIndex], firstIncompleteIndex),
    laterCompleted,
    complete: firstIncompleteIndex < 0,
    firstIncompleteIsNotExecutionProof: true,
  };
}

module.exports = {summarizeWorkerProgress};
