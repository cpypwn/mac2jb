# MCSwitchFS-kaiHEN

> [!CAUTION]
> **Use at your own risk.** This tool exploits your console to gain filesystem
> privileges, and kaiHEN then runs with full access to the system, including
> the system NAND. A failed wave can write at unknown heap addresses, and a bad
> write can **brick your Switch permanently**. No run is guaranteed to succeed,
> and no hardware outcome is guaranteed. By using this software you accept full
> responsibility for any damage. Read [BRICK_RISKS.md](BRICK_RISKS.md) before
> your first run; if the log says `STATE IS UNSAFE` or `STATE IS UNKNOWN`, hold
> the power button for 15 seconds to hard reboot before doing anything else.

Filesystem privilege escalation for the Nintendo Switch 2, through the bedROP exploit — chained into a full kaiHEN boot.

MCSwitchFS is a fork of [CivSwitchFS](https://github.com/ItsNerisma/CivSwitchFS), ported from Civilization VII to Minecraft. MCSwitchFS provides **access to FS privileges** through an elevated `fsp-srv` handle. It runs inside the **bedROP Remote JS Loader**. The FS access can be chained into a full [kaiHEN](https://github.com/ouncebrew/kaihen) boot (homebrew enabler), which is what this repository provides; the chain logic is adapted from [s8n/CivSwitchFS-kaiHEN](https://github.com/s8n/CivSwitchFS-kaiHEN).

MCSwitchFS races `fsp-srv` heap allocations to rewrite a content-storage cache entry, then walks the resulting memory window to find the root filesystem object and its backends. All three stored PIDs are promoted to `1`, and the elevated session is exposed as `globalThis.fspSrv` for follow-up payloads. The chain consumes that session to copy the kaiHEN loader, launch it, and hand off to the bootstrap — ending with HEN running.

Semi-untethered: install the persistent payload once over the network, then every launch runs from the game save with no computer needed.

---

### Tested configuration

- Nintendo Switch 2, firmware **23.0.1**
- **Minecraft 1.26.62**
- bedROP Remote JS Loader already running
- kaiHEN **20261201** (the only tested release; later versions may not work)

---

### Usage

To run kaiHEN, use the release artifact — no repository and no build.

1. **Download** the release zip (`MCSwitchFS-kaiHEN-v<version>.zip`) from
   the [releases page](https://github.com/CanadaBry/MCSwitchFS-kaiHEN/releases)
   and unpack it anywhere.
2. **Follow the `README.md` inside the zip** — it covers everything
   end to end.

---

### Build

Build from source to change the chain or cut your own release. You need:

- a bedrop checkout next to this repository — the persist build reads the
  stock runner from it
- the pinned kaiHEN release — `./build.sh fetch` (see
  [kaiHEN release pinning](#kaihen-release-pinning))

Install dependencies once:

```bash
npm install
```

#### kaiHEN release pinning

The kaiHEN release is pinned by [kaihen-release.json](kaihen-release.json):
the exact release, zip name, sha256, size and URL. `./build.sh fetch`
downloads that exact asset, verifies it against the pin, and unpacks it next
to the repository — nothing ever resolves "latest":

```bash
./build.sh fetch
```

The pin is the [s8n/CivSwitchFS-kaiHEN](https://github.com/s8n/CivSwitchFS-kaiHEN/releases/tag/20261201)
repack of the official [ouncebrew kaiHEN 20261201](https://github.com/ouncebrew/kaihen/releases/tag/20261201)
binaries plus the civswitchfs version descriptor our build needs; every file
the two zips share is byte-identical (verified 2026-12-17 and recorded in the
manifest). Bumping the release means editing the manifest (url + hashes
together), re-running the full build, and re-proving on console. Upstream has
already moved on (20261201.1 exists) — staying pinned is the point.

#### Build and release

`build.sh` is the one entry point for local builds:

```bash
./build.sh            # test build: loader + chain + SD tree + persist set
./build.sh release    # test build + the release artifact (folder + zip)
./build.sh check      # lint, style and tests
./build.sh fetch      # fetch + verify the pinned kaiHEN release
./build.sh clean      # remove dist/ and .build/
```

`./build.sh release` assembles the self-contained artifact under `dist/release/` — README.md, the `sdcard/` tree, the `persist/` set, the kaiHEN `licenses/` and the license texts — re-verifies the persist set against its marker, and zips it as `MCSwitchFS-kaiHEN-v<version>.zip` (deterministic bytes: same inputs, same zip). Upload that zip as the GitHub release asset. It needs the pinned kaiHEN release next to this repository (`./build.sh fetch`, see [kaiHEN release pinning](#kaihen-release-pinning)) and the bedrop checkout next to it for the persist build.

---

### Manual

PC-side operations for working with the chain directly.

#### Send a single run from the PC

The network send talks to the same loader the save starts. That loader must be waiting at its `Awaiting payload at <ip>:<port>` line before a send can connect. After loading the save, press **B**: the payload finishes the current wave, cleans up and stops, and the loader goes back to waiting.

With the loader waiting, send one run and keep its full log on the PC:

```bash
npm run send -- --save-logs <console-ip>
```

Every log line lands in a timestamped file under `logs/`, and the command prints the file path before the run starts. Verbose summaries turn on automatically. Without `--save-logs`, the same send scrolls the log in the terminal.

#### Install on-device persistence

Once the chain builds, you can install persistence on the console itself: the upgraded bedROP runner tries the save's **kaiHEN (MCSwitchFS)** subpack first on every boot and runs part 1 directly from it — no PC needed. A missing or invalid image falls through to the normal network listener.

Build the persist set (needs the bedrop checkout next to this repository), then deploy it:

```bash
node tools/overlay.mjs
npm run persist:build
npm run persist -- <console-ip>
```

The deploy streams four files to the runner, validates the whole set in RAM before any write, writes the data files first and the manifest last, and commits the save exactly once. When it finishes, fully restart Minecraft: the resource-pack slider defaults to **kaiHEN (MCSwitchFS)** (on-device mode); sliding to **Remote JS Loader (bedROP)** restores the plain network listener. Add `--dry-run` to the send to validate without writing anything.

The pinned bedrop runner is verified by sha256 at build time; the deployed `main.js` stays byte-identical to the stock runner everywhere except the spliced save-first gate, and the runner's own listener code is never modified.

#### Controls

- **B** or **Cancel**: finish the current wave, clean up, then stop without starting more waves or attempts
- **Y**: toggle between normal and verbose summaries

These controls work while the exploit is running.

#### Boot kaiHEN from the PC (launcher)

`tools/kaihen.mjs` chains the FS access into a full [kaiHEN](https://github.com/ouncebrew/kaihen)
boot. Once kaiHEN runs, holding R while opening a game starts hbmenu
instead of the game. kaiHEN normally starts from SmileBASIC (a Switch
game with a built-in BASIC interpreter); this chain starts it from
Minecraft. Targets the **20261201** release on firmware 23.0.1.

Run the exploit first, wait for the success line, then the launcher:

```sh
npm run send -- <console-ip>      # wait for "You just Civ Sevened"
node tools/kaihen.mjs <console-ip>
```

The launcher defaults to the pinned kaiHEN release next to this repository
(`./build.sh fetch`); `--dir` points it at another folder.

A successful run ends with:

```
KH: === HEN IS RUNNING ===
KH: Close Minecraft normally; hold R while opening a Switch 1 or Switch 2 game twice.
```

Then close Minecraft normally (don't power off), hold R while opening another
game twice. The first R-held launch only records the game's signing policy and
the game starts as usual; the second R-held launch opens hbmenu. kaiHEN
keeps running until the console restarts.

The launcher stages the SD card, then runs the chain: it re-arms the
endpoint (the fs write path), reads the domain layout, copies the loader,
activates the promoted session, and hands off to the bootstrap.

---

### How it works

Read [HOW_IT_WORKS.md](HOW_IT_WORKS.md) for the exploit walkthrough, from the heap gate to cache-entry rewrite and PID promotion. The wave timing and all tunable constants are in [src/core/config.mjs](src/core/config.mjs).

---

### Follow-up payloads

After the exploit reports success, send follow-up payloads that use `globalThis.fspSrv` for filesystem operations. See [examples/user-storage.mjs](examples/user-storage.mjs):

```bash
npm run example:user-storage -- <console-ip>
```

---

### Troubleshooting

- **Sometimes you can just be unlucky**: typically maybe you won't alias, a reboot can help in that case
- **Hang on verifying the adress**: that can happen, just hard reboot
- **Multiple fail attempts after restart**: that can happen too, just play with the heap: air plane mode on and off while in game, waiting a bit in the menu, stuff like that can help
- **`You just Civ Sevened your machine in 7.0 s (1 burst), congrats!`**: the exploit succeeded and the elevated session is available as `globalThis.fspSrv` for follow-up payloads. The burst count says how many pages the sweep had to hold.
- **`The heap window sits N pages above the shot band`**: the gate is draining the level before the attempts, read-fill first, then committed write cycles. A cap that never comes down to the band still lets the attempts run, with the verdict on the log. If they all miss, relaunch the game: its next fresh boot starts in the band.
- **`Cache alias readback=original · miss=total`** (a short): the write stopped below the array, which proves the run is bigger than the entry assumed. The next attempt holds one more page. Six full shorts mean the run is past the attempt budget: relaunch the game for a fresh boot.
- **`replay=1/2` in the `ATTEMPT STATE` line**: the shot aliased but the address stage found no plan, so the same configuration is rebuilt instead of moving to the next schedule entry.
- **`STATE IS SAFE TO RESTART`**: cleanup verified that workers stopped, the candidate cache is safe or retired, `/hole` is gone, tracked allocations were released, all PID writes were restored, and no retained endpoint is active. No known hazard forces a hard reboot before shutting down, but the hard reboot stays the lowest-risk exit, and the next run needs it anyway for a fresh heap.
- **`STATE IS UNSAFE`**: do not close the game or reboot normally. Hard reboot by holding the power button for 15 seconds. See [the hard reboot explanation](BRICK_RISKS.md#why-a-hard-reboot-is-the-safe-option-here).
- **`STATE IS UNKNOWN`**: cleanup could not be verified. Treat it as unsafe and hard reboot as described above.

---

### Credits

- **[falsidge/bedROP](https://github.com/falsidge/bedROP)**: the bedROP exploit — Minecraft Bedrock entrypoint and Remote JS Loader the payload runs inside
- **[s8n/CivSwitchFS-kaiHEN](https://github.com/s8n/CivSwitchFS-kaiHEN)**: the kaiHEN chain adapted here for Minecraft; FS access to full HEN boot
- **[ouncebrew/kaiHEN](https://github.com/ouncebrew/kaiHEN)**: the kaiHEN homebrew enabler; its 20261201 release provides the HEN binaries this chain stages
- **[ItsNerisma/CivSwitchFS](https://github.com/ItsNerisma/CivSwitchFS)**: the upstream this fork is based on; race stack, heap layout, and promotion logic by Nerisma
- **[Gezine/CivSwitch](https://github.com/Gezine/CivSwitch)**: userland exploit and persistent installer
- **[pepsipu/ns2jb](https://gitlab.com/pepsipu/ns2jb)**: original FS exploit
- **Slapah/CivSwitch**: first working ns2jb port for Civ VII. After his code was stolen, he chose to remove it.
- **[Kurumuz/ns2jb](https://gitlab.com/kurumuz/ns2jb)**: improved version of ns2jb
- **Alula**: improved FS acquisition advice
- **[so1anum/ns2jb](https://gitlab.com/so1anum/ns2jb)**: new heap grooming techniques
- **Ave**: listened to all of my shit for days

---

### License

This repository is distributed under the GPL-2.0 license; see [LICENSE](LICENSE).
Code carried over from CivSwitchFS keeps its MIT notice — see
[LICENSE-CivSwitchFS](LICENSE-CivSwitchFS) and
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for detailed notices and credits.
