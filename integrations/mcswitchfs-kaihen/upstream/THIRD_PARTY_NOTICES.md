# Third-party notices

MCSwitchFS-kaiHEN chains the MCSwitchFS filesystem promotion into a full
kaiHEN boot on Minecraft. It was developed as part of the author's CivSwitchFS
research and builds on techniques and prior work from the following projects.

## MCSwitchFS

- Project: [MCSwitchFS](https://github.com/CanadaBry/MCSwitchFS) (this
  repository's seed)
- Author: CanadaBry, ported from [CivSwitchFS](https://github.com/ItsNerisma/CivSwitchFS)
  by ItsNerisma
- License: MIT; see [LICENSE-CivSwitchFS](LICENSE-CivSwitchFS)

This repository is seeded from MCSwitchFS at `bedrop-port-v3`: the Minecraft
race stack, FS promotion core, and build tooling. Later MCSwitchFS updates are
merged in through the `upstream` remote.

## CivSwitchFS-kaiHEN

- Project: [CivSwitchFS-kaiHEN](https://github.com/s8n/CivSwitchFS-kaiHEN)
- Author: s8n
- License: GPL-2.0
- Reference commit: `c493222`

The kaiHEN chain — `src/chain.mjs`, `src/chain-sd.mjs`, `src/kaihen.js`,
`src/kaihen/`, and `tools/kaihen.mjs` — is adapted from this project for
Minecraft, starting with firmware-offset changes and rebuilt against the
MCSwitchFS v3 core handoff (`globalThis.fsMemory`, `globalThis.fspSrv`).

## kaiHEN

- Project: [kaiHEN](https://github.com/ouncebrew/kaihen) (homebrew enabler)
- Author: ouncebrew
- License: GPL-2.0; the 20261201 release ships its component licenses
  (libkaihen is ISC, libstdc++ is GPL-3.0 with the GCC runtime exception, and
  the bundled libraries carry their own notices)

The HEN binaries staged to the SD card come from the `kaiHEN-20261201`
release, bundled rather than built from source. The release's stock
`payload.js` part-2 is replaced by this repository's own build.

## bedrop-fs persistence pattern

- Project: [bedROPfs-kaiHEN](https://github.com/CanadaBry/bedROPfs-kaiHEN)
- Author: CanadaBry

The device-persistence mechanics in this repository follow the bedrop-fs
resource-pack upgrade pattern (save-first gated runner, subpack manifest,
fail-safe deploy). Behavior only — no code is ported from that project.

## bedROP

- Project: [bedROP](https://github.com/falsidge/bedROP) (Minecraft Bedrock
  Switch entrypoint and payload runner)
- Author: falsidge
- License: no license file was present in the repository

The payload runs inside the bedROP Remote JS Loader and relies on the loader
core it initializes (`sdk_base`, `call_rop`, memory helpers, logging, and the
remote JavaScript transport). The persist build reads the pinned stock runner
and pack manifest from a bedrop checkout next to this repository at build time
and verifies them by sha256 + size; neither file is vendored here. The
deployed `main.js` is that runner with an additive save-first gate spliced
over one call site — everything else stays byte-identical.

## CivSwitch

- Project: CivSwitch (Switch 1/2 Civilization VII userland exploit and Remote
  JS Loader)
- Author: Gezine
- License: MIT
- Copyright: Copyright (c) 2026 Gezine

The core helpers in `src/core/` were written for this research, but several
low-level patterns come from CivSwitch — bedROP itself credits Gezine for the
original exploit.

## CivSwitch ns2jb port

- Project: CivSwitch ns2jb → FS-acquisition port (fork of CivSwitch)
- Author: Slapah
- Repository: no longer available; the original repository no longer exists
- License: MIT
- Copyright: Copyright (c) 2026 Gezine

This project reuses the ns2jb reserved-gap acquisition idea and reference
shape checks documented by that port. The implementation in `src/core/` is an
independent adaptation for this payload; no third-party source tree is
vendored here.

## ns2jb

- Project: [ns2jb on GitLab](https://gitlab.com/kurumuz/ns2jb)
- Author: Kurumuz ([GitLab profile](https://gitlab.com/kurumuz))
- License: no license file was present in the reference checkout used during
  the research; this describes the inspected checkout, not necessarily the
  current state of the GitLab project

Only the documented technique (reserved-gap allocator race) and publicly
described behavior were used. No ns2jb source code is included.

## CivSwitch MIT license text

The CivSwitch projects are distributed under the MIT license:

```text
MIT License

Copyright (c) 2026 Gezine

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

The copyright holders above retain their rights. The GPL-2.0 license of this
repository covers the original code in this repository; carryover portions
that are MIT-licensed remain under their MIT notice
([LICENSE-CivSwitchFS](LICENSE-CivSwitchFS)).
