import {
    buffersEqual,
    checkAddressHeaderEncoding,
    cleanup,
    hasByteDifferent,
    hasByteDifferentFast,
    ipcGetEntryTypeRawBytes,
    readFsAddressBytes,
    readHexBytes,
    bytesToHex,
    scanPointerWords
} from "./util.mjs";

import {
    inspectFspIdentityTargetsReadOnly,
    scanNativeLinkBuffer,
    scanRootDomainChunkPrefiltered,
    captureDomainTail,
    recordRootDomainCandidate,
    inspectRootBackend
} from "./scan.mjs";

import {
    resolvePoolCandidates,
    discoverMetadataAnchors,
    qualifyMetadataPage,
    verifyAddressCandidate
} from "./metadata-discovery.mjs";

import {
    findCacheAliasPrefix
} from "./alias-probe.mjs";

import {
    captureReadbackBaselines,
    inspectCandidateCacheAlias,
    inspectStorageAliasCrossRead,
    installAddressHeader,
    pickAliasSwapTarget,
    primeStorageOffsetZero,
    qualifyCacheBucketPeriod
} from "./cache.mjs";

import {
    buildPlans,
    rolesForWave,
    configurePayload,
    checkPathPairQuiet,
    captureRenameInputState,
    queryCanaryHealth,
    nulWrites,
    analyzeWave
} from "./wave.mjs";

/**
 * Build the helper surface the pipeline steps receive: a plain re-export, so a step
 * never has to import a helper module directly.
 */
export function createFspIdentityHelpers() {
    return {
        inspectFspIdentityTargetsReadOnly,
        scanNativeLinkBuffer,
        resolvePoolCandidates,
        discoverMetadataAnchors,
        qualifyMetadataPage,
        verifyAddressCandidate,
        scanRootDomainChunkPrefiltered,
        captureDomainTail,
        recordRootDomainCandidate,
        readFsAddressBytes,
        inspectRootBackend,
        readHexBytes,
        bytesToHex,
        ipcGetEntryTypeRawBytes,
        checkAddressHeaderEncoding,
        buffersEqual,
        hasByteDifferent,
        hasByteDifferentFast,
        scanPointerWords,
        cleanup,
        captureReadbackBaselines,
        inspectCandidateCacheAlias,
        inspectStorageAliasCrossRead,
        pickAliasSwapTarget,
        primeStorageOffsetZero,
        findCacheAliasPrefix,
        installAddressHeader,
        qualifyCacheBucketPeriod,
        buildPlans,
        rolesForWave,
        configurePayload,
        checkPathPairQuiet,
        captureRenameInputState,
        queryCanaryHealth,
        nulWrites,
        analyzeWave
    };
}
