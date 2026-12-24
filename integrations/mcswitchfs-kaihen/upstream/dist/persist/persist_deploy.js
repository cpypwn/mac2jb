(async () => {
  // ============================================================================
  // MCSwitchFS-kaiHEN PERSISTENCE DEPLOY (S1-S6) - send to :9026
  //
  // Deploys on-device persistence into the "Payload runner" global pack:
  //   subpacks/kaihen/hbui/main.js      = upgraded runner (save-first gate)
  //   subpacks/kaihen/hbui/core.js      = part 1 (unreferenced data file; the
  //                                       gate reads + validates + evals it
  //                                       next boot)
  //   subpacks/kaihen/hbui/persist.json = build marker (boot log line only)
  //   subpacks/net/                     = EMPTY escape-hatch subpack (runs root)
  //   manifest.json                     = OVERWRITTEN: registers BOTH subpacks
  //                                       (kaihen tier 1 = DEFAULT, net tier 0)
  //   then deletes resource_init_lock + ONE commitSaveData("user0")
  //
  // DELIVERY: this script opens a second listener on :9027 (world_installer
  // wire format: [u64 fnlen][fn][u64 dlen][data], fnlen 0 = end). Files are
  // received into RAM (native buffers); the WHOLE set is validated; only THEN
  // does any write happen (S1). Data files are written first, manifest LAST.
  // Every write is read-back verified with fread BEFORE the single commit.
  //
  // SAFETY (S1-S6):
  //   S1 destructive steps only after a fully validated RAM candidate
  //   S2 one code path for fresh install + re-stage (unconditional delete+write)
  //   S3 idempotent (duplicate path in one run -> throw, no partial writes)
  //   S4 PUBLISH=false -> dry-run (receive + validate, zero writes)
  //   S5 single commitSaveData at the very end; failure before it => save unchanged
  //   S6 integrity gates: path allowlist + exact sizes + markers + persist
  //      fingerprints + manifest structure + core-size cross-check + fread
  //      read-back byte comparison
  //
  // AFTER IT COMPLETES: fully restart Minecraft (subpack selection only takes
  // effect after a full close + reopen). Default slider position =
  // kaiHEN (MCSwitchFS) (on-device mode). Slide to "Remote JS Loader (bedROP)" = root runner =
  // :9026 listener mode.
  // ============================================================================

  const PUBLISH = true; // S4: false = dry-run (receive + validate only, zero writes)

  // ---- FS wrappers (offsets live-proven; the runner does not define these) ----
  const F_fopen  = sdk_base + 0x56de90n;  // FILE*  fopen(const char*, const char*)
  const F_fwrite = sdk_base + 0x646770n;  // size_t fwrite(const void*, size_t, size_t, FILE*)
  const F_fread  = sdk_base + 0x5970e0n;  // size_t fread(void*, size_t, size_t, FILE*)
  const F_fclose = sdk_base + 0x595b00n;  // int    fclose(FILE*)
  const F_mkdir  = sdk_base + 0x094be0n;  // int    mkdir(const char*)

  function fopen(filename, mode) {
    const a = alloc_string(filename);
    const b = alloc_string(mode);
    const r = call_rop(F_fopen, a, b);
    free(a);
    free(b);
    return r;
  }
  function fwrite(ptr, size, nmemb, stream) {
    return call_rop(F_fwrite, ptr, BigInt(size), BigInt(nmemb), stream);
  }
  function fread(ptr, size, nmemb, stream) {
    return call_rop(F_fread, ptr, BigInt(size), BigInt(nmemb), stream);
  }
  function fclose(stream) {
    return call_rop(F_fclose, stream);
  }
  function mkdir(path) {
    const a = alloc_string(path);
    const r = call_rop(F_mkdir, a);
    free(a);
    return r;
  }

  // ---- write + read-back helpers (S6 integrity) ----
  function writeNative(savePath, buf, len) {
    const fh = fopen(savePath, "wb");
    if (!fh) {
      throw new Error("fopen(wb) failed: " + savePath);
    }
    let off = 0;
    try {
      while (off < len) {
        const chunk = Math.min(0x10000, len - off);
        const w = fwrite(buf + BigInt(off), 1, chunk, fh);
        const nw = Number(BigInt.asUintN(64, w));
        if (nw !== chunk) {
          throw new Error("fwrite short/error at " + savePath + " off " + off + ": " + nw + " != " + chunk);
        }
        off += chunk;
      }
    } finally {
      fclose(fh);
    }
  }

  function verifyWritten(savePath, expectedBuf, expectedLen) {
    const fh = fopen(savePath, "rb");
    if (!fh) {
      throw new Error("read-back: fopen(rb) failed: " + savePath);
    }
    const scratch = malloc(0x1000);
    if (!scratch) {
      fclose(fh);
      throw new Error("read-back: malloc failed");
    }
    let total = 0;
    try {
      while (total < expectedLen) {
        const chunk = Math.min(0x1000, expectedLen - total);
        const n = fread(scratch, 1, chunk, fh);
        const nn = Number(BigInt.asUintN(64, n));
        if (nn === 0 || nn > chunk) {
          throw new Error("read-back: bad fread return at " + savePath + " off " + total + ": " + nn);
        }
        for (let i = 0; i < nn; i++) {
          const a = Number(read8(scratch + BigInt(i)));
          const b = Number(read8(expectedBuf + BigInt(total + i)));
          if (a !== b) {
            throw new Error("read-back: byte mismatch in " + savePath + " at offset " + (total + i));
          }
        }
        total += nn;
        if (nn < chunk) {
          break;
        }
      }
    } finally {
      fclose(fh);
      free(scratch);
    }
    if (total !== expectedLen) {
      throw new Error("read-back: short file " + savePath + ": " + total + " != " + expectedLen);
    }
  }

  // ---- candidate set (baked at build time; every field is an S6 gate) ----
  const CANDIDATES = [
    { save: "user0:/games/com.mojang/resource_packs/payload/subpacks/kaihen/hbui/main.js", size: 73965, marker: "save-first gate" },
    { save: "user0:/games/com.mojang/resource_packs/payload/subpacks/kaihen/hbui/core.js", size: 305637, marker: "__KAIHEN_CHAIN_PART1__" },
    { save: "user0:/games/com.mojang/resource_packs/payload/subpacks/kaihen/hbui/persist.json", size: 1831 },
    { save: "user0:/games/com.mojang/resource_packs/payload/manifest.json", size: 767, manifest: true },
  ];
  const MKDIRS = ["user0:/games/","user0:/games/com.mojang/","user0:/games/com.mojang/resource_packs/","user0:/games/com.mojang/resource_packs/payload/","user0:/games/com.mojang/resource_packs/payload/subpacks/","user0:/games/com.mojang/resource_packs/payload/subpacks/kaihen/","user0:/games/com.mojang/resource_packs/payload/subpacks/kaihen/hbui/","user0:/games/com.mojang/resource_packs/payload/subpacks/net/"];
  const CROSS_CHECK = "SAVE_FIRST_EXPECTED_BYTES = 305637";
  const PACK_UUID = "555251d1-365e-45ea-a334-ec71dd3d0f0c";
  const PERSIST_EXPECTED = {"payloadVersion":6,"part1Bytes":305637,"part1Sha256":"f8fe7e6299ad5273daf99a6ad2aa0112ddad38d9622dd0da2a6e31ada030e382","runnerBytes":73965,"runnerSha256":"35ea323f197bb68f829910be89d44d2d1c37f8176e7ba4d1b2492499ba2ac566","manifestBytes":767,"manifestSha256":"bbd3afb96621138d5bd4159cd0b90b63ebea5fee0b28c3d95490026d94bd8b86","part2Bytes":159752,"part2Sha256":"c63a4d25ce416e2bd31aead622da6c5b03ddc49eabb262ed8fd54aff1cf2776b"};

  // ---- :9027 receiver (world_installer wire format) ----
  const WORLD_PORT = 9027;
  const sockaddr_in2 = malloc(16);
  const enable2 = malloc(4);

  function create_socket2() {
    for (let i = 0; i < 16; i++) {
      write8(sockaddr_in2 + BigInt(i), 0);
    }
    const sock_fd = socket(AF_INET, SOCK_STREAM, 0);
    if (sock_fd === -1n) {
      throw new Error("Socket creation failed: " + toHex(sock_fd));
    }
    write32(enable2, 1);
    setsockopt(sock_fd, SOL_SOCKET, SO_REUSEADDR, enable2, 4);
    write8(sockaddr_in2, 16n);
    write8(sockaddr_in2 + 1n, 2n);
    write16(sockaddr_in2 + 2n, BigInt(((WORLD_PORT & 0xff) << 8) | (WORLD_PORT >> 8)));
    write32(sockaddr_in2 + 4n, 0n);
    const bind_ret = bind(sock_fd, sockaddr_in2, 16);
    if (bind_ret === -1n) {
      close(sock_fd);
      throw new Error("Bind failed: " + toHex(bind_ret));
    }
    const listen_ret = listen(sock_fd, 3);
    if (listen_ret === -1n) {
      close(sock_fd);
      throw new Error("Listen failed: " + toHex(listen_ret));
    }
    return sock_fd;
  }

  function recv_all(fd, buf, len) {
    let total = 0n;
    const want = BigInt(len);
    while (total < want) {
      const n = recv(fd, buf + total, want - total, 0);
      if (n <= 0n) {
        return n;
      }
      total += n;
    }
    return total;
  }

  const received = new Map();
  const filename_buf = malloc(0x200);
  const length_buf = malloc(0x200);
  const CHUNK_SIZE = 0x10000;
  let sock_fd2, client_fd2, addrlen2;

  try {
    await log("=== MCSwitchFS-kaiHEN persistence deploy: start ===");
    sock_fd2 = create_socket2();
    addrlen2 = malloc(8);
    write32(addrlen2, 16);
    await log("receiver listening on :" + WORLD_PORT + " - streaming candidate files now");

    client_fd2 = accept(sock_fd2, sockaddr_in2, addrlen2);
    // Resilient accept: nn::socket Accept can return -1 (timeout/transient) -
    // retry with a delay instead of failing (the runner's own listener treats
    // -1 as retryable too). The sender retries its connect, so one of these
    // windows will catch it.
    let acceptTries = 0;
    while (client_fd2 === -1n) {
      acceptTries++;
      if (acceptTries > 90) {
        throw new Error("Accept failed after " + acceptTries + " tries: " + toHex(client_fd2));
      }
      await log("accept retry " + acceptTries + " (" + toHex(client_fd2) + ") - waiting for sender");
      await sleep(1000);
      write32(addrlen2, 16);
      client_fd2 = accept(sock_fd2, sockaddr_in2, addrlen2);
    }

    // ---- receive: candidate files -> RAM (native buffers) ----
    while (true) {
      const br = recv_all(client_fd2, length_buf, 8);
      if (br <= 0n) {
        break;                                     // sender done (close or 0-terminator)
      }
      const fnlen = Number(read64(length_buf));
      if (fnlen === 0) {
        break;                                     // explicit end-of-files
      }
      if (fnlen > 0x200) {
        throw new Error("receiver: invalid filename length: " + fnlen);
      }
      const br2 = recv_all(client_fd2, filename_buf, fnlen);
      const nread = Number(br2);
      if (nread <= 0) {
        break;
      }
      const namebytes = new Array(nread);
      for (let i = 0; i < nread; i++) {
        namebytes[i] = Number(read8(filename_buf + BigInt(i)));
      }
      const filename = bytes_to_string(namebytes);

      // S6: allowlist + single-delivery gate (before anything is stored)
      const cand = CANDIDATES.find(c => c.save === filename);
      if (!cand) {
        throw new Error("receiver: unexpected path (not in candidate set): " + filename);
      }
      if (received.has(filename)) {
        throw new Error("receiver: duplicate file in one run: " + filename);
      }

      const br3 = recv_all(client_fd2, length_buf, 8);
      if (br3 <= 0n) {
        throw new Error("receiver: failed to receive data length for " + filename);
      }
      const dlen = Number(read64(length_buf));
      // S6: exact-size gate (before anything is stored)
      if (dlen !== cand.size) {
        throw new Error("receiver: size mismatch for " + filename + ": got " + dlen + ", want " + cand.size);
      }

      await log("receiving " + filename + " (" + dlen + " B)");
      const buf = malloc(dlen);
      if (!buf) {
        throw new Error("receiver: malloc failed for " + filename);
      }
      let off = 0;
      while (off < dlen) {
        const chunk = Math.min(CHUNK_SIZE, dlen - off);
        const got = recv_all(client_fd2, buf + BigInt(off), chunk);
        const ngot = Number(got);
        if (ngot <= 0) {
          throw new Error("receiver: connection dropped receiving " + filename);
        }
        off += ngot;
      }
      received.set(filename, { buf: buf, len: dlen });
      await log("  received: " + dlen + " B");
    }

    // ---- S1/S6: validate the WHOLE candidate set in RAM (before ANY write) ----
    for (const cand of CANDIDATES) {
      const rec = received.get(cand.save);
      if (!rec) {
        throw new Error("validate: missing candidate: " + cand.save);
      }
      if (rec.len !== cand.size) {
        throw new Error("validate: size mismatch: " + cand.save);
      }
    }
    const texts = new Map();
    for (const cand of CANDIDATES) {
      const rec = received.get(cand.save);
      const bytes = new Array(rec.len);
      for (let i = 0; i < rec.len; i++) {
        bytes[i] = Number(read8(rec.buf + BigInt(i)));
      }
      const text = bytes_to_string(bytes);
      texts.set(cand.save, text);
      if (cand.marker && !text.includes(cand.marker)) {
        throw new Error("validate: marker missing in " + cand.save);
      }
    }
    // cross-check: the upgraded main.js must expect exactly the core.js size we ship
    const mainText = texts.get(CANDIDATES[0].save);
    if (!mainText.includes(CROSS_CHECK)) {
      throw new Error("validate: main.js cross-check failed (must contain: " + CROSS_CHECK + ")");
    }
    // persist marker: parse, then every fingerprint must match the build's
    let persistInfo;
    try {
      persistInfo = JSON.parse(texts.get(CANDIDATES[2].save));
    } catch (error) {
      throw new Error("validate: persist.json is not valid JSON: " + error.message);
    }
    if (persistInfo.payloadVersion !== PERSIST_EXPECTED.payloadVersion) {
      throw new Error("validate: persist.json payloadVersion mismatch");
    }
    if (!persistInfo.part1 || persistInfo.part1.bytes !== PERSIST_EXPECTED.part1Bytes ||
        persistInfo.part1.sha256 !== PERSIST_EXPECTED.part1Sha256) {
      throw new Error("validate: persist.json part1 fingerprint mismatch");
    }
    if (!persistInfo.runner || persistInfo.runner.bytes !== PERSIST_EXPECTED.runnerBytes ||
        persistInfo.runner.sha256 !== PERSIST_EXPECTED.runnerSha256) {
      throw new Error("validate: persist.json runner fingerprint mismatch");
    }
    if (!persistInfo.manifest || persistInfo.manifest.bytes !== PERSIST_EXPECTED.manifestBytes ||
        persistInfo.manifest.sha256 !== PERSIST_EXPECTED.manifestSha256) {
      throw new Error("validate: persist.json manifest fingerprint mismatch");
    }
    if (!persistInfo.part2AtDeploy || persistInfo.part2AtDeploy.bytes !== PERSIST_EXPECTED.part2Bytes ||
        persistInfo.part2AtDeploy.sha256 !== PERSIST_EXPECTED.part2Sha256) {
      throw new Error("validate: persist.json part2AtDeploy fingerprint mismatch");
    }
    // internal consistency: the marker's sizes must match the candidate set
    if (persistInfo.part1.bytes !== CANDIDATES[1].size ||
        persistInfo.runner.bytes !== CANDIDATES[0].size ||
        persistInfo.manifest.bytes !== CANDIDATES[3].size) {
      throw new Error("validate: persist.json sizes disagree with the candidate set");
    }
    // manifest JSON structure (S6)
    let man;
    try {
      man = JSON.parse(texts.get(CANDIDATES[3].save));
    } catch (error) {
      throw new Error("validate: manifest.json is not valid JSON: " + error.message);
    }
    if (man.format_version !== 2) {
      throw new Error("validate: manifest format_version != 2");
    }
    if (!man.header || man.header.uuid !== PACK_UUID) {
      throw new Error("validate: manifest pack uuid mismatch");
    }
    if (!Array.isArray(man.subpacks) || man.subpacks.length !== 2) {
      throw new Error("validate: manifest must list exactly 2 subpacks");
    }
    const kaihenSub = man.subpacks.find(s => s.folder_name === "kaihen");
    const netSub = man.subpacks.find(s => s.folder_name === "net");
    if (!kaihenSub || kaihenSub.memory_tier !== 1) {
      throw new Error("validate: kaihen subpack missing or wrong tier (want 1)");
    }
    if (!netSub || netSub.memory_tier !== 0) {
      throw new Error("validate: net subpack missing or wrong tier (want 0)");
    }
    if (kaihenSub.name !== "kaiHEN (MCSwitchFS)" || netSub.name !== "Remote JS Loader (bedROP)") {
      throw new Error("validate: subpack display names mismatch");
    }
    await log("validate: candidate set OK (" + CANDIDATES.length +
        " files: sizes + markers + fingerprints + manifest structure + cross-check)");

    if (!PUBLISH) {
      await log("=== DRY RUN (PUBLISH=false): candidate validated - ZERO writes, no commit ===");
      return;
    }

    // ---- S1: destructive phase begins ONLY now (a fully validated candidate exists) ----
    for (const d of MKDIRS) {
      mkdir(d);   // idempotent; existing dirs error harmlessly
    }

    for (const cand of CANDIDATES) {    // data files first, manifest LAST
      const rec = received.get(cand.save);
      await log("writing " + cand.save);
      delete_file(cand.save);           // S2: unconditional delete (runner remove)
      writeNative(cand.save, rec.buf, rec.len);
      verifyWritten(cand.save, rec.buf, rec.len);   // S6: fread read-back, byte-compare
      await log("  written + read-back verified: " + rec.len + " B");
    }

    // force pack re-init so the new manifest + subpacks are picked up
    delete_file("user0:/minecraftpe/resource_init_lock");

    // S5: the ONE commit. Any failure above => never reached => save unchanged next boot.
    commitSaveData("user0");
    await log("=== committed (single commitSaveData). Fully restart Minecraft now. ===");
    await log("Default slider position = kaiHEN (MCSwitchFS) -> on-device mode (no PC needed).");
    await log("Slide to 'Remote JS Loader (bedROP)' -> root runner -> :9026 listener mode (PC send).");
  } catch (error) {
    await log("DEPLOY ERROR: " + error.message);
    await log(error.stack);
    await log("If you did NOT see '=== committed', the save is unchanged: next boot falls back to the :9026 listener. Worst case: restore the known-good BedROP save.");
  } finally {
    // Each close is its own try/catch: one throwing must not skip the other.
    try {
      if (client_fd2 !== undefined && client_fd2 !== -1n) {
        close(client_fd2);
      }
    } catch (error) {
      // best effort: the runner session outlives this script
    }

    try {
      if (sock_fd2 !== undefined) {
        close(sock_fd2);
      }
    } catch (error) {
      // best effort: the runner session outlives this script
    }

    try {
      for (const rec of received.values()) {
        free(rec.buf);
      }
      free(filename_buf);
      free(length_buf);
      free(addrlen2);
      free(sockaddr_in2);
      free(enable2);
    } catch (error) {
      // best effort: native buffers die with the session anyway
    }
  }
})()

