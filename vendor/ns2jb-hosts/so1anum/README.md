# Switch 2 FS demo

## Load kaiHEN改変

Note: You need an SD card plugged in for kaiHEN改変, either formatted FAT32 or EXFAT.

You are not required to move any files to your SD card.

1. Download a release from [kaiHEN](https://github.com/ouncebrew/kaihen) and
   unzip it on your computer. Pass `--dir` the extracted directory that
   directly contains `bootstrap.bin` and `sdcard/`. Everything under
   `sdcard/` is copied to the SD card at the same path, and RO is read from
   `sdcard/kaihen/bin/ro/main`. Releases up to 20261123 have RO at `ro/main`
   instead, and releases before 20261123 have no `sdcard/` folder; their
   files are copied as before. When a release has OunceShell at
   `switch/ounceshell/ounceshell.nro`, the older `switch/ounceshell.nro` is
   deleted from the card; OunceShell's settings in `switch/ounceshell/` stay.
2. Complete the [one-time SmileBASIC setup](#one-time-setup), then open
   SmileBASIC and enter Direct mode. Leave it open.
3. From this `ns2jb` directory, run:

   ```sh
   node hen.cjs --dir /path/to/extracted/kaihen
   ```

   If the computer has multiple network addresses, add the IP address the
   Switch can reach after the directory path. Follow the printed SmileBASIC
   instructions, including `LOAD`, `RUN`, `REMOVE`, and `V=START(...)`.
4. Wait for `HEN launch completed!` and the HEN PID before leaving SmileBASIC.
   Press HOME and close SmileBASIC normally.
5. Hold **R** while opening a native Switch 2 game. On a fresh setup, the
   first launch captures the game's policy and opens the game normally.
   Close the game from HOME, then hold **R** and launch it a second time to
   open hbmenu. If a game policy was already saved, hbmenu may open on the
   first R-held launch.

You need **SmileBASIC 4.4.9 (and now the demo version works as well!)**, **system software 23.0.1**, **Node.js 22+** on
Windows, macOS or Linux, and over **20 MiB free** in the SmileBASIC save. The
computer and console must be on the same reachable network. Ethernet has the
most recorded successful runs; acquisition has also been tested over Wi-Fi.

Notes:

- Wi-Fi acquisition is timing-sensitive and can fail on a particular run or
  console even when the host and console can reach each other.
- Keep the game on internal storage of the console, not SD.
- This is experimental research software. It has been tested extensively, but
  rare failures are still under investigation.
- If a run ends with an error or the console stops responding, restart the
  console before trying again.
- This repo isn't intended to use as an API to build other apps on. Use it for
  debugging only.

## One-time setup

In SmileBASIC’s **Make a Program**, enter `bootstrap.bas` into slot 0 and save it
as `NS2`. A USB keyboard helps. The ZIP is a computer package, not a SmileBASIC
import file; there is no published download key.

Use the bundled bootstrap for a new setup. The listener also accepts the
original nine-argument bootstrap and Kurumuz's five-argument bootstrap.

For the demo version, you have to use code to save the file in direct mode:

```basic
PRGEDIT 0:C$="":FOR I=0 TO PRGSIZE(0)-1:C$=C$+PRGGET$() :NEXT:SAVEV "TXT:NS2",C$
```

## Run

1. Restart the console, open SmileBASIC, and enter Direct mode.
2. On the computer, open a terminal in the extracted folder and run:

   ```sh
   node run.cjs
   ```

   If asked, select the computer address reachable by the console. You can also
   supply it directly: `node run.cjs 192.168.1.10`. The connection uses port 39380.
3. In SmileBASIC, load the saved program and enter these commands separately:

   ```basic
   LOAD "TXT:NS2"
   RUN
   REMOVE NSR,&H60000000,&H3FFFFFFF
   ```

   Confirm the load. The **Out of memory** message from `REMOVE` is expected.
   Then enter the **`V=START(...)`** line printed by the computer.

   If SmileBASIC says **Wrong number of arguments**, your saved `NS2` may be
   the older nine-argument bootstrap. Use the second `V=START(...)` line the
   computer prints: it has the same port and four IP numbers, followed by
   `,0,0,0,0`. Do **not** repeat `RUN` or `REMOVE`; enter just that replacement
   `START` command while the computer is still waiting. The `bootstrap.bas`
   supplied with this repo uses the normal five-argument form, so alternatively
   you can rewrite the bootstrap.

Keep SmileBASIC open and the computer awake until **Exploit verified and FS
resources released**. Restart the console when finished; that also restores
the original RO process. This demo does not install custom firmware or
persistence.

The runner may retry automatically after confirming that the previous attempt
cleaned up safely. If it exits with an error, keep its `runs/switch2-*` folder
and restart the console before trying again. Enter `REMOVE` only once per
SmileBASIC process.

## Optional held RPC

To keep the same SmileBASIC-backed RPC available after the 4/4 checks, start a
fresh run with `node run.cjs --rpc [computer-IP]`. The normal run still closes
its RPC after verification.

Once `RPC ready` is printed, the runner prints its `runs/switch2-*` folder and
stays open. In this mode it keeps both the SmileBASIC RPC and the existing FS
memory endpoint alive; it does not retire the FS endpoint after verification.
The temporary RO donor files have already been cleaned up. In another
terminal, check the connection with:

```sh
node rpc.cjs runs/switch2-RUNID status
```

The client also accepts one JSON bridge request, for example
`node rpc.cjs runs/switch2-RUNID '{"command":"query","address":4294967296}'`.
This is the existing native RPC, not a new process or unrestricted FS API.
It can read or change live process memory; incorrect calls can crash the app or
console. Requests are serialized, and a timed-out native request must not be
replayed because its outcome is uncertain. The bridge listens only on the PC's
loopback interface; it has no authentication, so use a trusted PC and stop it
when finished.

Keep SmileBASIC open. This RPC does **not** survive fully closing the app or a
console restart. Press Ctrl-C in the runner terminal when finished; only then
does the runner retire the FS endpoint and close the bridge and console
connection. A disconnect also ends the held run and attempts cleanup. A failed
or interrupted cleanup may require a console restart. Tools that use the FS
endpoint must finish their requests before the held run is stopped.

## Optional tag-language repair

To repair SmileBASIC's stale tag-language byte in a fresh one-shot session:

```sh
node run.cjs --repair-tag-language [computer-IP]
```

The original `config.dat` is backed up and verified automatically before the
one-byte repair.

## Optional system-code dump

To capture accessible installed system-program code from your own console, use
this command **instead of** `node run.cjs` for a fresh attempt:

```sh
node dump-firmware.cjs [computer-IP]
```

Follow the same SmileBASIC steps above. After the exploit succeeds, the command
verifies that the temporary FS instruction changes were restored. Before the
runner closes its RPC, it asks NCM for the installed, full system-program IDs
and reads each accessible CodeFS `main.npdm` and `main` file. If the dump
completes, it then performs the normal exploit cleanup. You do not need to race
to start a second command after 4/4; the ordinary `run.cjs` closes its RPC at
the end. `node run.cjs --dump-firmware [computer-IP]` is equivalent. You can
combine `--dump-firmware --rpc` to hold the RPC after the dump finishes.

Each run writes to its own `dumps/switch2-RUNID/` directory. Open its
`firmware-dump.json` for the title inventory, per-file SHA-256 hashes, and
entries whose CodeFS was unavailable. Captured files are in per-title
directories alongside `ncm-system-programs.bin`. A later dump does not clear
earlier run directories, and ordinary `run.cjs` runs do not touch them. Run
logs remain in `runs/`. The runner prints the exact manifest path when it
finishes.

Set `NS2_FIRMWARE_NPDM_ONLY=1` to collect only each accessible `main.npdm`.
This is not a raw NAND or complete firmware dump.

At startup, the runner checks the roots of SmileBASIC's inspected `save` and
`tmp` mounts and deletes every file or directory whose name starts with
`NS2_GAP`. Directories are deleted recursively. This no longer depends on
previous run reports or checks the entry's contents, so do not keep personal
files with that prefix on either mount. Other names and mounts are untouched;
the runner does not wipe all of `tmp`.

## What this fork improves

This fork aims to make the exploit work across the two Switch 2 memory layouts
we observed before and after installing the microSD Express support update. The
original could get through the initial exploit, then fail while starting its
native helper; this fork adapts to either observed layout.

Supports demo version.

To check for the microSD Express support update, open **System Settings →
Support/Health & Safety** and look at item 3. On our test console it showed
**(B)** after the update. If yours shows **(B)**, use this fork: the original
fixed-layout version may fail on the layout we observed after the update. This
fork also supports the layout we observed before the update, so you can use it
even if item 3 does not show **(B)**.

It also reduces some avoidable failures: it spends less time searching memory,
gives timing-sensitive steps more bounded chances to succeed, accepts a valid
memory pattern the original rejected, and handles leftover temporary files
from interrupted runs. A free-space check that could reject exactly enough
space is fixed, and failures produce more useful diagnostics.

This version also replaces Stage 2 and the later native-code launch sequence.
The runner can retry after confirming cleanup, notices if another system
service interferes with the run, and restores temporary changes before
reporting success.

These changes improve compatibility and recovery, but the exploit is still
timing-sensitive. They are not a guarantee that every attempt—or every
console—will succeed.

The native protocol supports larger variable call and data batches while still
accepting the original bootstrap protocol.

Reusable console-resident VM and synchronous workers reduce host round trips.

The host now waits up to 3 minutes of inactivity for a native-bridge request
and up to 2 minutes for each console response after pairing. The initial
console greeting still has a 10-second limit. These longer waits can avoid
aborting a slow request that would work otherwise.

Switch 2 only; no npm install or compiler needed.

## Code

`run.cjs` is the host entrypoint. `engine/switch2/pipeline.cjs` contains the
launch sequence. Stage 2 is under `engine/switch2/memory/` and
`engine/switch2/retained/`; Loader and RO setup are under `engine/switch2/ro/`.
The native helper and its source are in `engine/switch2/ro/payload/`.
Developers can reproduce it with Zig 0.15.2:
`node engine/build-payload.cjs --check --zig /path/to/zig`.
