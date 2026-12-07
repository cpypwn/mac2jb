## Standing on the shoulders of giants

This project would not exist without the work below. Thank you.

### The chain

| Project | What we used | License |
|---|---|---|
| [CivSwitch](https://github.com/Gezine/CivSwitch) | userland exploit, Remote JS Loader, persistent save installer, chat compression | MIT |
| [CivSwitchFS](https://github.com/ItsNerisma/CivSwitchFS) | FS elevation, persistent save codec/installer, `onElevated` hook | MIT |
| [kaiHEN](https://github.com/ouncebrew/kaihen) | HEN, RO, bootstrap, plugin runtime, hbmenu/hbloader packaging | GPL-2.0-only; `libkaihen` ISC |

### LDN transport

| Project | What we used | License |
|---|---|---|
| [CivSwitchLDN](https://github.com/ItsNerisma/CivSwitchLDN) | LDN client, Civ VII lobby protocol, UDP installer design; the Linux entry is a fork of it | GPL-3.0-only |
| [Kinnay LDN](https://github.com/kinnay/LDN) | key derivation, advertisement/auth format, nl80211 interface handling | GPL-3.0 |
| [pokeldn](https://github.com/Decryptu/pokeldn) | ESP32 `wpa_funcs` patch for handshake-less association | AGPL-3.0 |
| [IZCIVSwitch](https://github.com/byizmysh/IZCIVSwitch) | interface-level radio release (`nmcli device set managed no`), netlink teardown, shield around the association cleanup, `engine.json` idea | GPL-2.0-or-later (its own code) |
| [xiaolizi23/civswitch-ldn-nx](https://github.com/xiaolizi23/civswitch-ldn-nx) | the Switch 1 NRO: LDN join, `ldn_mitm` guard, launch-mode guard | GPL-3.0-only |

### Homebrew runtime

| Project | What we used | License |
|---|---|---|
| [ounce-hbloader](https://github.com/ouncebrew/ounce-hbloader) | NS2 `game/main` | ISC |
| [ounce-hbmenu](https://github.com/ouncebrew/ounce-hbmenu) | NS2 `hbmenu.nro` | ISC |
| [nx-hbloader](https://github.com/switchbrew/nx-hbloader) | NS1 loader reference (not shipped) | ISC |
| [nx-hbmenu](https://github.com/switchbrew/nx-hbmenu) | NS1 menu reference (not shipped) | ISC |
| [OunceShell](https://github.com/kurumuz/ounceshell) | `ftpd` plugin source, optional file manager | GPL-3.0 |
| [ftpd](https://github.com/mtheall/ftpd) | FTP server, vendored in OunceShell (`switch2/third_party/ftpd`) | Unlicense |
| [libnx](https://github.com/switchbrew/libnx) | Switch runtime | ISC |
| [libounce](https://github.com/ouncebrew/ounce-devkit) | Switch 2 runtime, plugin API | ISC |
| [ESP-IDF](https://github.com/espressif/esp-idf) | ESP32-S3 firmware framework | Apache-2.0 |
| [devkitPro](https://devkitpro.org/) | toolchain and portlibs | various; see `packages/sdcard/licenses/` |

### Build tools

| Project | What we used | License |
|---|---|---|
| [esptool](https://github.com/espressif/esptool) | ESP32 flashing | GPL-2.0-or-later |
| [Node.js](https://nodejs.org/) / [npm](https://www.npmjs.com/) / [esbuild](https://esbuild.github.io/) / [terser](https://terser.org/) | payload assembly and minification | MIT / Artistic-2.0 / MIT / BSD-2-Clause |

### Research references

No source tree from these is shipped here; they informed the implementation.

| Project | What it informed |
|---|---|
| [ns2jb](https://gitlab.com/kurumuz/ns2jb) | FS path-normalizer overflow, reserved-gap allocator race |
| [civ7-fs-kaihen](https://github.com/s8n/civ7-fs-kaihen) | arm flow, raw thread scheduling, FS memory primitives |
| CivSwitch ns2jb port (Slapah) | FS acquisition idea and reference shape checks |
| [civ7-fs](https://github.com/HerXayah/civ7-fs) | Civ7 FS port lineage |
| [civswitch-kit](https://gitee.com/mza1010/civswitch-kit) | reference / control implementation |
| [Atmosphere](https://github.com/Atmosphere-NX/Atmosphere) | FS source comparison, session-limit analysis |
| [SwitchBrew](https://switchbrew.org/) | system documentation, title IDs, service tables |

Full license texts: `packages/sdcard/licenses/`.
Component list and license boundaries: `THIRD_PARTY_NOTICES.md`.
