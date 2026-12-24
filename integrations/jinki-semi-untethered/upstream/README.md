# Jinkies!

a semi-untethered jailbreak for Switch 2 firmware 23.0.1, using **Jinki:
Resurrection** (title `0100C0501396E000`) Ver. 1.0.0 as an entrypoint to install
kaiHEN, all from the game save with no extra hardware.

JINKI -Infinity- is not supported; it runs on Unreal Engine 4, not the Artemis engine.

![Jinkies! running](demo.gif)

*the full run, shown at 3× speed.*

## how it works

the game's Artemis engine runs Lua 5.1 straight from the save. save slot 9999
auto-loads at boot and bootstraps the exploit (stages A→B→C→D), which promotes
`fsp-srv` and hands off to kaiHEN. it should succeed on the first run (about 30
seconds from launch); if it doesn't, it retries up to 10 times.

## prerequisites

put the latest [kaiHEN](https://github.com/ouncebrew/kaihen/releases) release on
the console's SD card first; the exploit hands off to it. extract the release's
`sdcard/` folder to the root of the card so it looks like this:

```
sdmc:/
├── hbmenu.nro
├── kaihen/
│   ├── system.json
│   ├── bin/
│   │   ├── bootstrap.bin
│   │   ├── ro/
│   │   │   └── main
│   │   ├── hen/
│   │   │   └── main
│   │   ├── game/
│   │   │   └── main
│   │   └── attach/
│   │       └── subsdk           # kaiHEN 20261201+ plugin attach module
│   └── lib/
│       ├── libounce.so.1
│       └── ... (shared libraries from sdcard/kaihen/lib/)
└── switch/
    └── ounceshell/
        └── ounceshell.nro
```

## install

two ways to get the save onto Jinki:

### 1. save manager

copy the contents of `save/` into the game's save slot with a save manager such
as [Checkpoint](https://github.com/wowilookgood/Checkpoint) or
[ns2-savekit](https://github.com/dougchansan/ns2-savekit), then launch the game,
and the exploit runs on load. use this for a first-time install.

### 2. over http

if Jinki already runs an Artemis engine save with its http server open on
`:8080` (e.g. [Sonic-Iso's PR](https://github.com/alula/switch-artemis-launcher/pull/10), or any other), push the Jinkies! files straight
to it over the network from this folder:

```sh
sh tools/deploy.sh <switch-ip>
```

replace `<switch-ip>` with your Switch 2's IP address (or set `NS2_CONSOLE`
instead of passing it). `deploy.sh` compile-checks each file on
the console's own Lua VM before it overwrites the live copy. for a full push of
all 15 exploit modules:

```sh
node tools/upload-semi-untethered.cjs --host <switch-ip>
```

## recovery / updates

hold **MINUS** at the Jinkies! launcher to boot into recovery mode instead of
running the exploit. it brings up the http server on `:8080`, so you can:

- re-push files with `deploy.sh` if something breaks
- press **A** to run the exploit from there

## logs

each run appends a diagnostic log to `sdmc:/kaihen/jinki_run.log` on the SD card
once it reaches kaiHEN. pull that file to see what happened or to report a
failed run; if a run never gets that far, capture what's on screen instead.

## layout

```
save/    everything that lives in the console save (save:/)
tools/   deploy + upload + disassembly helpers
```

## credits
- **pepsipu**: ns2jb
- **kurumuz**: kaiHEN / libounce
- **Gezine**: CivSwitch
- **Slapah**, **Nerisma**: CivSwitchFS
- **ave**: CivSwitchFS-kaiHEN
- **Malev0**: seedsow-fs-kaihen
- **rushinz**: seedsow-semi-untethered
- **alula**: switch-artemis-launcher

## license

GPL v2.0, see [LICENSE](LICENSE). copyright (c) 2026 cpypwn.

Jinkies! is a port of **rushinz**'s
[seedsow-semi-untethered](https://gitlab.com/rushinz/seedsow-semi-untethered),
which is GPL v2.0, so this project is GPL v2.0 too. the **CivSwitchFS** parts it
builds on are MIT (compatible with GPL); that notice is kept with the credits above.
