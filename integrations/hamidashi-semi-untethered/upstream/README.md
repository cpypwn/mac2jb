# hamidashi-semi-untethered — Standalone On-Console `fsp-srv` + `kaiHEN` for *Hamidashi Creative Demo* (Switch 2)

[![Download v1.0.1 (.zip)](https://img.shields.io/badge/Download_Release-v1.0.1_(.zip)-2ea44f?style=for-the-badge&logo=github)](https://github.com/leanne-purple/hamidashi-semi-untethered/archive/refs/tags/v1.0.1.zip)
[![Releases Page](https://img.shields.io/badge/GitHub-Releases_Page-181717?style=for-the-badge&logo=github)](https://github.com/leanne-purple/hamidashi-semi-untethered/releases)

A **100% standalone, semi-untethered on-console Lua 5.1 port** of the `fsp-srv` + `kaiHEN` exploit chain for *Hamidashi Creative Demo* (**Title ID: `0100848014154000`**) on Nintendo Switch 2 (Ounce).

Once uploaded to `save:/` a single time, the entire chain runs **directly inside the Artemis Engine Lua 5.1 VM on the console** — **no PC, no Wi-Fi, and no TCP RPC server required**.

> [!WARNING]
> **Disclaimer — Use at Your Own Risk:**
> This software is experimental and is **not 100% safe or risk-free**. It is provided "as is" without warranty of any kind. The author and contributors are **not responsible** for any save data corruption, data loss, or console issues that may occur from using it — always keep a backup of your save data. As further stability or exploit improvements are made upstream, I will do my best to port them to this standalone on-console release.

---

## Features & Hardware Performance

- **True Semi-Untethered Operation:** All 14 Lua 5.1 modules live in `save:/` (`< 32,000` source bytes and `< 28,672` wire bytes per file). After the one-time save upload, just launch *Hamidashi Creative Demo* and press **`A`**.
- **100% Non-Destructive of Existing Artemis Launcher:** Does **not** modify or overwrite the stock Artemis base files (`save:/core.lua`, `save:/inject.iet`, `save:/inject.lua`, `save:/http.lua`). Holding **`-` (Minus)** before pressing **`Y`** always boots the stock recovery HTTP server on port `8080`.
- **Zero TCP Round-Trips:** Replaces hundreds of PC-over-Wi-Fi TCP RPC calls with on-console 13-worker `pthread` + `longjmp` ROP frame execution and RAM frame snapshots (`backup_frames` / `restore_frames`), completing in **~46–61 seconds** on Attempt 1.
- **Hybrid Heap Grooming (`CivSwitchFS` + `seedsow-fs-kaihen`):** Combines post-alias 6-neighbor sequential handle closing (`prepare_release_neighbors` + `release_neighbors_and_find_pointers`) with 30-to-60-block `0x4000` cache pinning (`pinHandle` + `auxiliaryStorageHandle`) for a **high success rate** on Switch 2 hardware.
- **On-Console Multi-Attempt Retry:** Automatically retires non-winning candidate cache headers with `16× 0x42` waves, deletes scratch `/hole` paths, and retries cleanly in-process without restarting the game.
- **Automatic Hardware Telemetry (`sdmc:/kaihen/hamidashi_run.log`):** Every successful run automatically appends a timestamped benchmark block (`[Run #N]`, `[TIMING]`, `[STAGE A+B]`, `[STAGE C]`, and full `T+...s` log trace) to `/kaihen/hamidashi_run.log` on the microSD card.

---

## 1. One-Time Setup & Installation

> [!IMPORTANT]
> **Non-Destructive Installation Notice:**
> This installation is completely non-destructive to your existing Artemis Launcher. Your original files (`save:/core.lua`, `save:/inject.iet`, `save:/inject.lua`, `save:/http.lua`) remain intact. The uploader only injects the semi-untethered payload scripts (`save:/s2_*.lua`) and assigns Button `A` to launch them.

### Step A — MicroSD Card Layout
Ensure your microSD card has the standard `kaiHEN` files (downloadable from [`ouncebrew/kaihen/releases`](https://github.com/ouncebrew/kaihen/releases)):

```text
sdmc:/
├── hbmenu.nro
├── kaihen/
│   ├── bin/
│   │   ├── bootstrap.bin
│   │   ├── ro/
│   │   │   └── main
│   │   ├── hen/
│   │   │   └── main
│   │   └── game/
│   │       └── main
│   └── lib/
│       ├── libounce.so.1
│       └── ... (shared libraries from sdcard/kaihen/lib/)
└── switch/
    └── ounceshell.nro
```

### Step B — Start Artemis HTTP Server on Console
1. Launch **Hamidashi Creative Demo** on your Switch 2 (the black Artemis Launcher menu `A / B / Y` will appear).
2. Press **`Y`** on the controller to start the built-in HTTP server on port `8080`.
3. Note the Switch 2 IP address displayed on your screen (e.g., `192.168.1.50`).

### Step C — Upload Semi-Untethered Modules from PC/Mac
From your terminal on your computer (Node.js required), navigate to the `hamidashi-semi-untethered` folder and run:

```sh
cd hamidashi-semi-untethered
node tools/upload-semi-untethered.cjs --host <SWITCH_2_IP>
```
*(Example: `node tools/upload-semi-untethered.cjs --host 192.168.1.50`)*

The script will:
1. Verify the byte sizes of all 14 Lua files locally against the source (< 32,000) and wire (< 28,672) limits.
2. Upload all modules into `save:/` via HTTP.
3. Automatically commit the save to NAND via `nn::fs::CommitSaveData("save")` (`commit_rc=0x0`) so they persist across console reboots.

---

## 2. Everyday Usage (100% Offline / No PC)

1. Launch **Hamidashi Creative Demo** on your Switch 2 (boots into the Artemis Launcher menu).
2. Press **`A`** on the controller to launch the semi-untethered chain (`exploita2.lua` -> `s2_main.lua`).
3. Wait **~46–61 seconds** (on Attempt 1) while the console executes the in-memory race and promotion until the screen prints:
   ```text
   KH: === READY! Close Hamidashi Creative Demo and hold R while launching a game ===
   ```
4. Press **`HOME`** to return to the Switch 2 home screen, close **Hamidashi Creative Demo**, then hold **`R`** while launching any donor title to open **`hbmenu`**.

> [!CAUTION]
> **If an Attempt Stops Without Promotion:**
> - **`STOP: attempt cleanup could not verify retry safety; restart the Switch` (or `STOP: retry unsafe!`):** Do **NOT** close the game from the HOME menu or use a normal software restart. Hold the **Power button for 15 seconds** to force power off the console so unretired cache state is never flushed to save storage.
> - **`STOP: reached max attempts (5) without promotion; restart the Switch`:** All attempts cleaned up safely; restart the console before running again.

---

## 3. Hardware Fail-Safe Recovery Mode

The original Artemis bootstrap files (`save:/core.lua`, `save:/inject.iet`, `save:/inject.lua`, `save:/http.lua`) are **never touched or modified**.

If you ever need to re-upload files, update scripts, or recover from a bad configuration:
1. Launch **Hamidashi Creative Demo**.
2. Hold **`-` (Minus)** and press **`Y`** at the launcher menu.
3. This forces `is_recovery = true`, bypasses all updated semi-untethered scripts, and starts the original stock HTTP recovery server on port `8080`.

---

## 4. Diagnostic Log (`sdmc:/kaihen/hamidashi_run.log`)

Every run that reaches `READY!` automatically appends its stage timing breakdown and console log lines to **`sdmc:/kaihen/hamidashi_run.log`** on the microSD card.

- **Option 1 — Pull over Wi-Fi via `OunceShell` FTP (no SD removal):**
  1. Open `hbmenu` -> launch **`OunceShell`** -> enable FTP (`port 1337`).
  2. From your PC/Mac terminal, run:
     ```sh
     curl -s ftp://<SWITCH_2_IP>:1337/kaihen/hamidashi_run.log -o hamidashi_run.log
     ```
- **Option 2 — Direct MicroSD Card Copy:**
  Copy `/kaihen/hamidashi_run.log` directly from the microSD card using a card reader.

---

## 5. Repository Layout & Verification Tools

```text
.
├── lua/
│   ├── core2.lua         # Stage-0 ROP loader & n2h primitive setup
│   ├── exploita2.lua     # Semi-untethered launcher entry point (A button)
│   ├── inject2.lua       # Launcher UI & recovery key check
│   ├── s2_rt.lua         # Native memory alloc/free & pthread worker runtime
│   ├── s2_prim.lua       # 64-bit arithmetic, HIPC/CMIF framing & ROP builder
│   ├── s2_fs.lua         # Signed cache planner, lower-window & wave retuner
│   ├── s2_fshlp.lua      # Worker ROP program generators (wave, alias, leak)
│   ├── s2_wave.lua       # 13-worker wave race execution & RAM frame cache
│   ├── s2_race.lua       # Canary race setup, control wave loop & alias install
│   ├── s2_scan.lua       # Pointer scanner, metadata anchor discovery & qualification
│   ├── s2_promote.lua    # Hybrid post-alias neighbor grooming & cache promotion
│   ├── s2_kaihen.lua     # Stage C: PM/Loader/FS handle harvesting & BootstrapArgs
│   ├── s2_kh_ro.lua      # Stage C: Direct domain-table Loader lookup & ro_takeover
│   └── s2_main.lua       # Multi-attempt orchestrator & sdmc:/kaihen/hamidashi_run.log writer
├── tools/
│   ├── upload-semi-untethered.cjs  # Local cap checker (--check) & HTTP save:/ uploader
│   └── verify-lua-buffers.cjs      # 36-check byte-for-byte parity test suite (Lua 5.1 vs JS)
├── LICENSE               # GNU General Public License v2.0
└── README.md             # This documentation
```

### Running Local Verification Checks
```sh
# Verify all 14 Lua files are under the 32,000-byte source cap and 28,672-byte wire cap:
node tools/upload-semi-untethered.cjs --check
```

---

## 6. Credits, Upstream Projects & License

This project builds directly upon the research, exploit chains, and tooling created by the Nintendo Switch 2 homebrew community:

- **`ns2jb`** — **pepsipu**, **kurumuz** (core `fsp-srv` vulnerability, race primitive, signed cache arithmetic, and `ns2jb` engine; **GPL v2.0**)
- **`kaiHEN` & `libounce`** — **kurumuz** / `ouncebrew` (`ro_takeover`, `bootstrap.bin`, `hen`/`game` payloads, and Switch 2 `OUN0` homebrew toolchain)
- **`CivSwitch`** — **Gezine** (save game / userland entry point research)
- **`CivSwitchFS`** — **Slapah**, **ItsNerisma** (post-alias neighbor opening, sequential handle close + `2 MiB` diffing, and domain-table Loader scan architecture)
- **`CivSwitchFS-kaiHEN`** — **s8n** (**aveao**), **Netfreak25** (`CivSwitchFS` + `kaiHEN` integration; **MIT**)
- **`switch-artemis-launcher`** — **alula** (Artemis Engine Lua 5.1 ROP bootstrap and `http.lua` server)
- **`seedsow-fs-kaihen`** — **Malev0**, **manupear**, **McGlowSticks**, **TheCrazy8** (*Seedsow Lullaby* adaptation, `mac2jb` Launcher, and `fsp-srv` tuning)

Licensed under **GPL v2.0** (see [`LICENSE`](LICENSE), compatible with upstream `ns2jb` and `seedsow-fs-kaihen`).

<details>
<summary><strong>CivSwitchFS MIT License Notice (ItsNerisma)</strong></summary>

```text
MIT License

Copyright (c) 2026 ItsNerisma

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
</details>
