# CivSwitchFS

Filesystem privilege escalation for the Nintendo Switch 2, through the Civilization VII chat exploit.

CivSwitchFS races `fsp-srv` heap allocations to rewrite a content-storage cache entry, then walks the resulting memory window to find the root filesystem object and its backends. All three stored PIDs are promoted to `1`, and the elevated session is exposed as `globalThis.fspSrv` for follow-up payloads.

Semi-untethered: install the persistent payload once over the network, then every launch runs from the game save with no computer needed.

> [!WARNING]
> Each failed wave writes path bytes at an unknown heap address. The exploit includes abort guards, heap-counter verification, and post-wave safety checks, but the risk is not zero. Read [BRICK_RISKS.md](BRICK_RISKS.md) for the failure states and when to hard reboot.

---

### Demo

https://streamable.com/wtcdnk

---

### Tested configuration

- Nintendo Switch 2, firmware **23.0.1**
- **Civilization VII 1.0.0**, physical cartridge
- CivSwitch Remote JS Loader already running

---

### Requirements

- Node.js **20 or later** and npm
- A Switch 2 with the CivSwitch Remote JS Loader running and reachable on the local network during the install

---

### Usage

Install dependencies once from this repository:

```bash
npm install
```

#### Install the persistent payload

With the CivSwitch Remote JS Loader running, install the persistent image:

```bash
npm run persist -- <console-ip>
```

Wait for `Installed. Restart the game, then Load a game.` before continuing. The installer does not back up the old save.

#### Stream the log to your PC (optional)

You can persist version of the save including an UDP logs streamer

```bash
npm run persist -- <console-ip> --relay <pc-ip>
```

Open a second terminal on the PC, in this repository, and start the receiver:

```bash
npm run relay
```

Leave it running before the game loads the save: a receiver started later only sees the rest of the run. It prints the address it listens on, the file it writes under `logs/`, and this machine's addresses. It will listen as long as it is open, no need to relaunch it between runs.

#### Launch from the save

Restart Civilization VII, then load the save prepared for CivSwitchFS. The persistent image starts the exploit and payload from that save. No computer or network connection is needed for later launches.

#### Controls

- **B** or **Cancel**: finish the current wave, clean up, then stop without starting more waves or attempts
- **Y**: toggle between normal and verbose summaries

These controls work while the exploit is running.

---

### How it works

Read [HOW_IT_WORKS.md](HOW_IT_WORKS.md) for the exploit walkthrough, from cache-entry rewrite to PID promotion. The wave timing and all tunable constants are in [src/core/config.mjs](src/core/config.mjs).

---

### Follow-up payloads

After the exploit reports success, send follow-up payloads that use `globalThis.fspSrv` for filesystem operations. See [examples/user-storage.mjs](examples/user-storage.mjs):

```bash
npm run example:user-storage -- <console-ip>
```

---

### Troubleshooting

- **`You just Civ Sevened your machine, congrats`**: the exploit succeeded and the elevated session is available as `globalThis.fspSrv` for follow-up payloads.
- **`Pin qualified before the candidate storage.`**: the direct path qualified its cache pin and is moving on to candidate setup and alias installation.
- **`Cache alias readback is original` or `displaced`**: the copy did not confirm an alias at the configured marker. A safe retry keeps the same marker and allocation order. Four consecutive unusable readbacks stop the run.
- **Every attempt reports `original` while the console is online**: every failing log collected so far comes from a console with the network active. The same consoles succeeded right after switching to airplane mode. Enable airplane mode before launching Civilization VII, then load the save. 
- **Saving the log of a network run**: `npm run send -- --save-logs <console-ip>` keeps every line in a timestamped file under `logs/` instead of scrolling it on screen. It prints the file path when the run ends and turns verbose summaries on.
- You can use a persisted save with relay also to gather logs
- If it doesn't work for you three time, it most likely won't work until you change your heap state (airplane mode, less profile / saves etc)
- **`STATE IS SAFE TO RESTART`**: cleanup verified that workers stopped, the candidate cache is safe or retired, `/hole` is gone, tracked allocations were released, all PID writes were restored, and no retained endpoint is active. No known hazard forces a hard reboot before shutting down, but the hard reboot stays the lowest-risk exit, and the next run needs it anyway for a fresh heap.
- **`STATE IS UNSAFE`**: do not close the game or reboot normally. Hard reboot by holding the power button for 15 seconds. See [the hard reboot explanation](BRICK_RISKS.md#why-a-hard-reboot-is-the-safe-option-here).
- **`STATE IS UNKNOWN`**: cleanup could not be verified. Treat it as unsafe and hard reboot as described above.

If several runs stop at the same alias readback state or memory discovery cannot find an address, start from a fresh Civ VII save and software data:

1. Delete Civ VII save data in **System Settings > Data Management > Delete Save Data**. This also removes CivSwitchFS persistence stored in the game save.
2. For a physical cartridge, eject it, select Civilization VII on the HOME menu, press **+**, then choose **Data Management > Delete Software**. Reinsert the cartridge afterward.
3. Set up CivSwitch again, run `npm run persist -- <console-ip>` while its loader is reachable, then restart Civilization VII and load the prepared save.

---

### Credits

- **[Gezine/CivSwitch](https://github.com/Gezine/CivSwitch)**: userland exploit and persistent installer
- **[pepsipu/ns2jb](https://gitlab.com/pepsipu/ns2jb)**: original FS exploit
- **Slapah/CivSwitch**: first working ns2jb port for Civ VII. After his code was stolen, he chose to remove it.
- **[Kurumuz/ns2jb](https://gitlab.com/kurumuz/ns2jb)**: improved version of ns2jb
- **Alula**: improved FS acquisition advice
- **Ave**: listened to all of my shit for days

---

### License

The original code in this repository is distributed under the MIT license. See [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for detailed notices and credits.
