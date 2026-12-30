# Civ-Autoloader

[English](README.md) | [简体中文](README.zh-CN.md) | [Developer guide](readme_dev.md)

![Civ-Autoloader stage two finished](docs/images/stage-two-finished.jpg)

Autoloader for **Civilization VII** on Switch 2. A host joins the game's local-wireless (LDN) lobby and installs one save. On the next **Load Game**, that save boots kaiHEN automatically.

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

> [!WARNING]
> CivSwitchFS exploits a shared filesystem service and carries a small brick risk. Read [`BRICK_RISKS.md`](BRICK_RISKS.md) before running it, especially the hard-reboot instructions for `STATE IS UNSAFE` and `STATE IS UNKNOWN`.

## Supported Installer

| Entry | Host | Status |
|---|---|---|
| **ESP32-S3** | ESP32-S3 board (4 MB+ flash) | full auto, offline, with N-Hole support |
| **Civ-Autoloader-S1** | second S1 console | Any Switch 1 runs homebrew |
| **Civ-Autoloader-S2** | current S2 with kaiHEN booted | Easily updates autoloader |
| **Linux PC** | Linux + Wi-Fi radio |  Linux LDN tested |

## What you need

| Item | Notes |
|---|---|
| Console | Switch 2, firmware **23.0.1** |
| Game | Civilization VII **1.0.0 physical cartridge** |
| Installer | refer to the chapter above. |
| Keys | your own `prod.keys` for the ESP32 path; the NRO does not need it |
| SD card | microSD Express recommended; general microSD cards also work. Use exFAT if supported, otherwise FAT32. |
| kaiHEN | **20261127.1 or newer**; [official kaiHEN latest](https://github.com/ouncebrew/kaihen/releases/latest) is recommended (older fork builds are also supported). Download it separately; this release does not bundle kaiHEN. |

## Quick Autoloader Update — Civ-Autoloader-S2

![Civ-Autoloader-S2 on a Switch 2: the current save, its version, the save space and the SD footer](docs/images/Civ-Autoloader-S2.jpg)

Once kaiHEN is already running, the save can be replaced with this homebrew. Copy `Civ-Autoloader-S2.nro` to the Switch 2 SD card:

```text
/switch/Civ-Autoloader-S2.nro
```

It first asks which console user to use (each user has a separate Civ VII save; Up/Down + A), then detects whether that user's save is an autoloader save and shows its size and the save FS free/total space.

- **A** writes the normal autoloader save
- **X** writes the manual-payload save (development/debugging only)
- **Y** opens the SD backups (create, browse, restore, delete)
- **+** exits

If the current save is a regular Civ VII save, A/X first asks whether to back it up to `/Civ-Autoloader-S2/<timestamp>/XSTRIG.Civ7Save`; choosing "write without backup" is explicit. Nothing is overwritten before that choice. After a successful write, close the NRO, start Civ VII normally, and choose **Load Game**. The save area keeps only the new save; backups live on the SD card and are listed with their timestamp.

This is the recommended update path for 1.6.0 beta and later. The ESP32 and Switch 1 entries below are for the first install and for recovery.

## Quick start — ESP32 (recommended)

### 1. Download the release files

From this release page:

```text
Civ-Autoloader-esp32-<version>.zip   prebuilt ESP32 firmware + flash helper
Civ-Autoloader-S1.nro                installer for a Switch 1 host
Civ-Autoloader-S2.nro                graphical save updater for Switch 2 (kaiHEN)
SHA256SUMS.txt                       optional checksums
```

Download kaiHEN separately from the official [latest release](https://github.com/ouncebrew/kaihen/releases/latest). This release **does not bundle kaiHEN**.

You also need your own `prod.keys` (dumped from your Switch 1). The ESP32 package itself contains **no keys**.

### 2. Prepare the SD card

Unzip the kaiHEN release and copy the **contents of its `sdcard/` folder** to the root of the Switch 2 SD card. The canonical bootstrap path is `/kaihen/bin/bootstrap.bin` (always tried first). The legacy `/kaihen/bootstrap.bin` is still accepted as a fallback for older packages, but support for it will be removed in a future release. Note: the official kaiHEN 1.0.0 zip puts `bootstrap.bin` only at the zip root, so also copy that root `bootstrap.bin` to `kaihen/bin/bootstrap.bin` on the card (path standardization is proposed upstream in PR #102).

The SD card needs these kaiHEN boot files:

```text
/kaihen/bin/bootstrap.bin   (or /kaihen/bootstrap.bin)
/kaihen/bin/hen/main
/kaihen/bin/ro/main
/kaihen/bin/game/main
```

Other files from the kaiHEN release (`/hbmenu.nro`, `/kaihen/lib/...`,
`/kaihen/system.json`, `/kaihen/bin/attach/subsdk`, `/kaihen/hen-options.txt`,
OunceShell) are optional for HEN startup.

If you use the Switch 1 NRO host, also copy `Civ-Autoloader-S1.nro` to `/switch/Civ-Autoloader-S1.nro`.

### 3. Flash the board

Unzip the ESP32 package and run its flash helper from that folder. You need **Python 3.10+** and **esptool 5.0+** (`python3 --version` and `python3 -m esptool version` print the installed versions). On macOS, `/usr/bin/python3` may be 3.9; use a newer Python from python.org or Homebrew.

```sh
python3 -m pip install --upgrade "esptool>=5"
python3 flash_prebuilt.py --keys /path/to/prod.keys
```

The script uses the images next to it; it does not download anything. It does a **full chip erase**, writes the firmware, writes your keys into the separate `keys` partition, and resets the board.

- `--port` is optional: esptool auto-detects the board. Add `--port PORT` only if detection fails or several serial ports are present. Find the port with `ls /dev/cu.usbmodem*` (macOS), `ls /dev/ttyACM*` (Linux), or Device Manager -> Ports (COM & LPT) (Windows, e.g. `COM5`).
- `--check` validates everything without touching the board.
- On Windows use `py -3 flash_prebuilt.py ...` (and `py -3 -m pip install --upgrade "esptool>=5"`).

The helper uses the USB-JTAG reset sequence, so you should not need to press BOOT or RESET. If esptool still cannot connect, hold **BOOT**, tap **RESET**, release **BOOT**, and run the command again.

### 4. Install the save

1. On the Switch 2: start Civ VII, then `MULTIPLAYER -> WIRELESS -> CREATE GAME -> HOST LOBBY`. Leave the lobby open.
2. Power the board (USB power is enough). It comes up as the **N-Hole** hotspot.
3. Press **BOOT once** (a ~50 ms tap is enough; not a long hold). The board leaves the hotspot, scans, joins the lobby, sends the payload, and streams the save over UDP 9027.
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

The bar ends green at 100% and the header says `finished`. Close Civ VII, then hold **R** while opening a Switch 1 or Switch 2 game to start hbmenu.

## Quick start — Civ-Autoloader-S1

A hacked Switch 1 runs the installer as homebrew, so no PC and no `prod.keys` are needed. Both consoles must be close together (local wireless only).

1. Download `Civ-Autoloader-S1.nro` from the release.
2. Copy it to the Switch 1 SD card:

   ```text
   /switch/Civ-Autoloader-S1.nro
   ```

3. Make sure the **Switch 2** SD card has the kaiHEN files (from the kaiHEN release, not this one); that is what stage two uses.
4. Launch it from the Album (applet mode). The app shows:

   ```text
   Civ-Autoloader-S1
   press R: install autoloader (kaiHEN)
   ```

| Button | Save | What `Load Game` does next |
|---|---|---|
| **R** | autoloader save | CivSwitchFS -> prepare kaiHEN -> boot hbmenu |

5. Keep the Civ VII wireless lobby open on the Switch 2.
6. Press  **R**. With exactly one LDN room visible it joins and installs immediately; with several rooms, pick one with Up/Down and press **A**. Check that it is the Civ VII room.
7. Wait for `Install finished`, close Civ VII, reopen it, and `Load Game`.

The NRO blocks with instructions if `ldn_mitm` is resident, and refuses application mode (hold-R title override) unless the overridden title is Civ VII itself.

## Game mods

kaiHEN 20261128.1 or newer includes LayeredFS; our recommended release includes it. Put a game's mods in `/kaihen/contents/<folder ID>/` on the SD card, in the same layout as Atmosphère: `romfs/`, `exefs/`, `exefs.nsp`, and `kaihen/exefs_patches/` or `kaihen/nro_patches/` for IPS patches. A Switch 2 game uses its `04` program ID with the last three digits set to `000`; a Switch 1 game without a Switch 2 Edition uses its `01` title ID. See the kaiHEN `layeredfs/README.md` for the full layout and limits.

## N-Hole

N-Hole is the ESP32's idle state: an open Wi-Fi access point at `192.168.4.1` with a Nintendo-aware DNS sinkhole and HTTP responder. Civ VII sees a working connectivity check and stays responsive offline; the console is kept off the internet. A PC can join the same fake LAN to reach the console's services. Press **BOOT** once to leave N-Hole for one install.

## Troubleshooting

| Symptom | What to do |
|---|---|
| `esptool` cannot connect | Hold **BOOT**, tap **RESET**, release **BOOT**, retry; if several serial ports exist, pass `--port PORT` |
| `invalid choice: 'usb-reset'` | esptool is older than 5.0; use Python 3.10+ and `python3 -m pip install --upgrade "esptool>=5"` |
| Serial port is busy | Stop the serial reader; only one process can use the port |
| N-Hole does not appear | The board is in download mode; tap **RESET** once |
| Install never starts | Check the lobby is open, then tap **BOOT** once |
| Stage two stops | See the logs section in the [developer guide](readme_dev.md#logs-and-diagnostics) |

## Developer guide

Building from source, the full architecture, the Linux entry, manual payload mode, logs, and every internal detail are in [`readme_dev.md`](readme_dev.md). Useful references:

- [`docs/build.md`](docs/build.md) — step-by-step build
- [`docs/flashing.md`](docs/flashing.md) — flashing and first run
- [`docs/compatibility.md`](docs/compatibility.md) — supported firmware
- [`docs/architecture.md`](docs/architecture.md) — two-stage flow
- [`BRICK_RISKS.md`](BRICK_RISKS.md) — exploit risks and hard-reboot rules

## Standing on the shoulders of giants

see [`CREDITS.md`](CREDITS.md).

## License

The ESP32 LDN transport is GPL-3.0-only/AGPL-3.0; the JavaScript payloads are MIT. See [`LICENSE`](LICENSE) and [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).
