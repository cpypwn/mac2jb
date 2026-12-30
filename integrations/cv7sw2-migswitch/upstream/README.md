# CivSwitch FS — MIG Switch profile

Port of the CivSwitch → FS chain for **Nintendo Switch 1 Civilization VII,
version 1.0.0**, running on Nintendo Switch 2 through the CivSwitch Remote JS
Loader.

This tree contains only the code and technical artifacts required by the host
and bridge. It does not include personal saves, dumps, firmware, keys,
certificates, execution logs, lab tests, or game binaries.

This is a modified variant of the public port, not a byte-identical upstream
copy. The relevant changes affect the acquisition supervisor, metadata/cache
geometry, alias revalidation, worker retirement, and the Civilization VII
profile. Upstream authors are not responsible for these changes.

## What it does

The chain has clearly separated stages:

1. **CivSwitch**, by Gezine, obtains userland execution inside Civilization VII
   and starts the Remote JS Loader on TCP port `9026`.
2. This project sends `civ_bridge.js` to that loader. The bridge connects back
   to the host, exposes native process primitives, and starts the FS engine.
3. The engine adapts the `ns2jb` technique: normalized-path handling can
   corrupt a `BufferedStorage` object; selecting and retaining its cache entries
   turns that corruption into process read/write and then into a privileged FS
   session.
4. The pipeline restores the instructions and resources it modifies. It can
   optionally keep the RPC endpoint available or copy accessible system-program
   CodeFS to the host. This is **not** a complete NAND dump.

## Why it works with MIG Switch

This profile adapts acquisition timing to the behavior observed with MIG
Switch. The **512 metadata entries** add enough filesystem work for cache
allocations to land in the expected arrangement and for the victim object to
occupy the correct hole. The adjusted timing coordinates release, pinning, and
reclaim to increase the probability of reaching that geometry.

MIG only presents **version 1.0.0** of Civilization VII; the vulnerability is
in the software chain, not in the cartridge.

Use only a legitimate dump of your own cartridge. This project does not
contain or distribute Nintendo content.

## Requirements

- A Nintendo Switch 2 running firmware compatible with the chain.
- Nintendo Switch 1 Civilization VII **v1.0.0** already running.
- An active CivSwitch Remote JS Loader.
- Node.js on the host.
- Local connectivity between the console and the host.
- A clean reboot and a new `Awaiting payload` state before each attempt.

## Recreate the CivSwitch save

The persistent save is not included in this repository. Generate it from the
official CivSwitch project or restore it from your own backup.

### Initial installation with CivSwitch

With the Remote JS Loader already active, use Gezine's official installer:

```sh
git clone https://github.com/Gezine/CivSwitch.git
cd CivSwitch
python3 installer-creator/install.py CONSOLE_IPV4
```

This generates and installs `XSTRIG.Civ7Save`. The official installer replaces
the contents of `save:/saves/Single/`; back up any saves you want to keep and
do not run it against a different title or version.

After a successful installation:

1. fully close Civilization VII;
2. reboot the console;
3. open Civilization VII and select `Load Game`;
4. load `XSTRIG` and wait for `Awaiting payload`.

### Restore only your own XSTRIG

If you already have a verified backup produced by the save tools, prefer the
bounded restore. `BACKUP_DIR` must contain its `manifest.json` and backed-up
file. `restore_save.py` belongs to those save tools and is not included in this
package.

First confirm that the plan selects exactly one file:

```sh
python3 restore_save.py BACKUP_DIR --dry-run --only XSTRIG.Civ7Save
```

With Civilization VII showing `Awaiting payload`, run:

```sh
python3 restore_save.py BACKUP_DIR CONSOLE_IPV4 9026 \
  --only XSTRIG.Civ7Save
```

Accept the restore only if it ends with all three receipts:

```text
WROTE save:/saves/Single/XSTRIG.Civ7Save <bytes>
RESTORE DONE 1 written 0 skipped
Executed successfully
```

STOP on `SKIP`, timeout, more than one selected file, a size or hash that does
not match your manifest, or any missing receipt. Do not retry in the same
session. After a successful restore, perform a hard reboot before loading
`XSTRIG` again.

## Usage

1. Set `CONFIG.PC_IP` in `civ_bridge.js` to the host IPv4 address reachable by
   the console. The default port is `39380`.
2. Start the engine on the host:

   ```sh
   NS2_NEIGHBOR_PRIME_BLOCKS=2 \
     node engine/run.cjs --target civ7 HOST_IPV4
   ```

3. Send `civ_bridge.js` to the CivSwitch Remote JS Loader.
4. Wait for the engine to reach a terminal result. Do not close the game during
   acquisition, restoration, or cleanup.

Explicit optional modes:

- `--rpc`: temporarily keeps the FS/RPC endpoint available until the host is
  interrupted cleanly.
- `--dump-firmware`: copies accessible CodeFS into the local dump directory; it
  does not create a complete storage image.

After a crash, timeout, uncertain cleanup, or lost connection, do not retry in
the same session. Recover the save through the appropriate procedure and fully
reboot the console.

## Structure

- `civ_bridge.js`: bridge between the Remote JS Loader and the host engine.
- `engine/run.cjs`: host entry point.
- `engine/shared/`: transport, ABI, and target selection.
- `engine/switch2/app/`: Civilization VII process primitives.
- `engine/switch2/memory/`: FS memory acquisition and control.
- `engine/switch2/retained/`: primitive retention and stabilization.
- `engine/switch2/ro/`: native frontend and FS sessions.
- `civ7-app/`, `sdk-functions.civ7.json`, `sdk-layout.civ7.json`: verified
  profiles for Civilization VII v1.0.0.

The `engine/runs/` and `engine/dumps/` directories are created at runtime and
are not part of the source distribution.

Some qualification stages retain historical names such as `process-test.cjs`
and `test-gate.cjs`. They are mandatory pipeline controls executed against the
newly acquired state; they are not test suites or lab fixtures.

## Credits and provenance

Special thanks to **Gezine** for
[CivSwitch](https://github.com/Gezine/CivSwitch), the Civilization VII entry
point, userland exploitation, and Remote JS Loader that make this chain
possible.

- **Gezine** — CivSwitch, userland, loader, and components distributed under
  MIT. Reviewed reference: commit
  `2465a68cb22c38b11fb0b2205963641cad9809c1`.
- **kurumuz** — `ns2jb` engine, compatibility work, and subsequent development,
  GPL-2.0.
- **slapah** — port of the `ns2jb` FS stage to the CivSwitch environment;
  public baseline `7d422e52`.
- **mza1010** — publisher of `civswitch-kit`; public reference
  `https://gitee.com/mza1010/civswitch-kit`, commit
  `76c136e8968a624c4814c8a0ce05af73f0848cf9`.

This list includes only authors or repositories from which this tree directly
takes code, plus Gezine as the direct userland and loader dependency. It does
not include mirrors, comparison tools, or references that contributed no code
to this package. Attribution does not make those authors responsible for this
variant or subsequent modifications.

## Licenses

Components originating from CivSwitch **remain under Gezine's MIT license**
and retain the original copyright and permission notice unchanged in
`LICENSE-MIT-Gezine`. They have not been relicensed or replaced.

The FS engine incorporated from `kurumuz/ns2jb` and the `slapah` port use the
**GPL-2.0** license. The combined work is therefore distributed in compliance
with GPL-2.0 — see `LICENSE` — while retaining the MIT notice for Gezine's
components. The licenses are compatible for this combination, but GPL-covered
code is not converted to MIT and the original MIT notice is not removed.

No warranty. Use only on hardware you own and are authorized to test.
