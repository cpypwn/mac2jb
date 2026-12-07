# Civ-Autoloader

[English](README.md) | [简体中文](README.zh-CN.md) | [Developer guide](readme_dev.md)

![Civ-Autoloader stage two finished](docs/images/stage-two-finished.jpg)

Autoloader for **Civilization VII** on Switch 2. A host joins the game's
local-wireless (LDN) lobby and installs one save. On the next **Load Game**,
that save boots kaiHEN automatically.

```text
Stage 1 — install (one time)
  ESP32 board / Switch 1 NRO / Linux
    -> LDN lobby -> chat payload -> userland exploit
    -> UDP :9027 -> save template + installer
    -> overwrites the save

Stage 2 — autoload (once per boot)
  Civ VII -> Load Game -> userland -> FS exploit
    -> prepare kaiHEN -> boot kaiHEN
    -> hold R on a Switch 1 or Switch 2 game to open hbmenu
```

## Status

| Entry | Host | Status |
|---|---|---|
| **ESP32-S3** | fully offline board | full auto, offline, Switch 2 23.0.1 |
| **Switch 1 NRO** | second console | Switch 2 23.0.1 |
| **Linux PC** | Linux + Wi-Fi radio |  Linux LDN fixes |

## What you need

| Item | Notes |
|---|---|
| Console | Switch 2, firmware **23.0.1** |
| Game | Civilization VII **1.0.0 physical cartridge** |
| Host | an **ESP32-S3 (16 MB flash)** board, **or** a Switch 1 with homebrew |
| Keys | your own `prod.keys` for the ESP32 path; the NRO does not need it |
| SD card | microSD Express recommended; general microSD cards also work. Use exFAT if supported, otherwise FAT32. |
| kaiHEN | **20261127.1 or newer**; our [latest](https://github.com/SeanHeuc/kaihen/releases/latest) (20261201.2) is recommended. Download it separately; this release does not bundle kaiHEN. |


## Quick start — ESP32 (recommended)

### 1. Download the release files

From this release page:

```text
civ-autoloader-esp32-<version>.zip   prebuilt ESP32 firmware + flash helper
civ-autoloader-nx.nro                installer for a Switch 1 host
SHA256SUMS.txt                       optional checksums
```

Download kaiHEN separately from its
[latest release](https://github.com/SeanHeuc/kaihen/releases/latest)
(currently 20261201.2). This release **does not bundle kaiHEN**.

You also need your own `prod.keys` (dumped from your Switch 1). The ESP32
package itself contains **no keys**.

### 2. Prepare the SD card

Unzip the kaiHEN release and copy the **contents of its `sdcard/` folder** to
the root of the Switch 2 SD card. If the package does not already include
`kaihen/bootstrap.bin`, copy the kaiHEN zip's root `bootstrap.bin` there.
Our kaiHEN 20261201.2 package includes it under `sdcard/kaihen/bootstrap.bin`.

The SD card needs at least:

```text
/hbmenu.nro
/kaihen/bootstrap.bin
/kaihen/bin/hen/main
/kaihen/bin/ro/main
/kaihen/bin/game/main
/kaihen/lib/...
/kaihen/system.json
```

If you use the Switch 1 NRO host, also copy `civ-autoloader-nx.nro` to
`/switch/civ-autoloader-nx.nro`.

### 3. Flash the board

Unzip the ESP32 package and run its flash helper from that folder:

```sh
python3 -m pip install esptool
python3 flash_prebuilt.py --keys /path/to/prod.keys \
  --port /dev/cu.usbmodemXXXX
```

The script uses the images next to it; it does not download anything. It does
a **full chip erase**, writes the firmware, writes your keys into the separate
`keys` partition, and resets the board.

- `--check` validates everything without touching the board.
- On Windows use `py -3 flash_prebuilt.py ...`; the port looks like `COM5`,
  and `--port` can be omitted to auto-detect.

The helper uses the USB-JTAG reset sequence, so you should not need to press BOOT or RESET. If esptool still cannot connect, hold **BOOT**, tap **RESET**, release **BOOT**, and run the command again.

### 4. Install the save

1. On the Switch 2: start Civ VII, then
   `MULTIPLAYER -> WIRELESS -> CREATE GAME -> HOST LOBBY`. Leave the lobby open.
2. Power the board (USB power is enough). It comes up as the **N-Hole**
   hotspot.
3. Press **BOOT once** (a ~50 ms tap is enough; not a long hold). The board
   leaves the hotspot, scans, joins the lobby, sends the payload, and streams
   the save over UDP 9027.
4. Wait for the console to show:

   ```text
   Install finished
   Restart Civ7 then Load Game
   ```

5. **Close Civ VII completely**, start it again, choose **Load Game**.

### 5. Autoloading to kaiHEN

The screen switches to the autoloader panel and runs:

```text
Civ-Autoloader <version> by sean (build ...)
Preparing file-system access...
...
Preparing kaiHEN...
Loading kaiHEN...
kaiHEN booted.
Autoloader finished. You can close Civ7 now.
```

The bar ends green at 100% and the header says `finished`. Close Civ VII, then
hold **R** while opening a Switch 1 or Switch 2 game to start hbmenu.

## Quick start — Switch 1 NRO

A hacked Switch 1 runs the installer as homebrew, so no PC and no `prod.keys`
are needed. Both consoles must be close together (local wireless only).

1. Download `civ-autoloader-nx.nro` from the release.
2. Copy it to the Switch 1 SD card:

   ```text
   /switch/civ-autoloader-nx.nro
   ```

3. Make sure the **Switch 2** SD card has the kaiHEN files (from the kaiHEN
   release, not this one); that is what stage two uses.
4. Launch it from the Album (applet mode). The app shows:

   ```text
   civ-autoloader NX by sean
   press R: install autoloader (kaiHEN)
   ```

| Button | Save | What `Load Game` does next |
|---|---|---|
| **R** | autoloader save | CivSwitchFS -> prepare kaiHEN -> boot hbmenu |

5. Keep the Civ VII wireless lobby open on the Switch 2.
6. Press  **R**. With exactly one LDN room visible it joins and
   installs immediately; with several rooms, pick one with Up/Down and press
   **A**. Check that it is the Civ VII room.
7. Wait for `Install finished`, close Civ VII, reopen it, and `Load Game`.

The NRO blocks with instructions if `ldn_mitm` is resident, and refuses
application mode (hold-R title override) unless the overridden title is Civ VII
itself.

## Game mods

kaiHEN 20261128.1 or newer includes LayeredFS; our recommended 20261201.2
includes it. Put a game's mods in
`/kaihen/contents/<folder ID>/` on the SD card, in the same layout as
Atmosphère: `romfs/`, `exefs/`, `exefs.nsp`, and `kaihen/exefs_patches/` or
`kaihen/nro_patches/` for IPS patches. A Switch 2 game uses its `04` program
ID with the last three digits set to `000`; a Switch 1 game without a Switch 2
Edition uses its `01` title ID. See the kaiHEN `layeredfs/README.md` for the
full layout and limits.

## N-Hole

N-Hole is the ESP32's idle state: an open Wi-Fi access point at
`192.168.4.1` with a Nintendo-aware DNS sinkhole and HTTP responder. Civ VII
sees a working connectivity check and stays responsive offline; the console is
kept off the internet. A PC can join the same fake LAN to reach the console's
services. Press **BOOT** once to leave N-Hole for one install.

## Troubleshooting

| Symptom | What to do |
|---|---|
| `esptool` cannot connect | Hold **BOOT**, tap **RESET**, release **BOOT**, retry |
| Serial port is busy | Stop the serial reader; only one process can use the port |
| N-Hole does not appear | The board is in download mode; tap **RESET** once |
| Install never starts | Check the lobby is open, then tap **BOOT** once |
| Stage two stops | See the logs section in the [developer guide](readme_dev.md#logs-and-diagnostics) |

## Developer guide

Building from source, the full architecture, the Linux entry, manual payload
mode, logs, and every internal detail are in
[`readme_dev.md`](readme_dev.md). Useful references:

- [`docs/build.md`](docs/build.md) — step-by-step build
- [`docs/flashing.md`](docs/flashing.md) — flashing and first run
- [`docs/compatibility.md`](docs/compatibility.md) — supported firmware
- [`docs/architecture.md`](docs/architecture.md) — two-stage flow

## Standing on the shoulders of giants

see [`CREDITS.md`](CREDITS.md).

## License

The ESP32 LDN transport is GPL-3.0-only/AGPL-3.0; the JavaScript payloads are
MIT. See [`LICENSE`](LICENSE) and [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).
