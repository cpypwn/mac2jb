/** A retry is safe only after endpoint/cache retirement and every cleanup proof succeeds. */
export function canSafelyRetryAttempt(attemptState, trackingEnded, nativeMemory) {
    return Boolean(!attemptState.promotionRetained &&
        !attemptState.pidPromotionVerified &&
        !attemptState.retainedEndpointActive &&
        attemptState.endpointRetirementVerified &&
        attemptState.cacheRetirementVerified &&
        attemptState.cleanupVerified &&
        attemptState.primaryCleanupAttempted &&
        attemptState.primaryHandlesClosed &&
        attemptState.workerStateSafe && attemptState.workersQuiesced &&
        attemptState.holeAbsentVerified && attemptState.holeCleanupVerified &&
        attemptState.memoryCleanupVerified && trackingEnded && nativeMemory?.ok === true);
}

/** A normal restart requires the same clean final state, with no promotion or pending execution error. */
export function isSafeToRestartAfterFailure(attemptState, executionError) {
    return Boolean(!executionError &&
        !attemptState.promotionRetained &&
        !attemptState.pidPromotionVerified &&
        !attemptState.retainedEndpointActive &&
        attemptState.endpointRetirementVerified &&
        attemptState.cacheRetirementVerified &&
        attemptState.cleanupVerified &&
        attemptState.primaryCleanupAttempted &&
        attemptState.primaryHandlesClosed &&
        attemptState.workerStateSafe && attemptState.workersQuiesced &&
        attemptState.holeAbsentVerified && attemptState.holeCleanupVerified &&
        attemptState.memoryCleanupVerified && attemptState.nativeMemory?.ok === true);
}
