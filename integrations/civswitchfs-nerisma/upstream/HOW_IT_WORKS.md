# How the exploit works

From path normalization bug to PID 1, one wave at a time. All values are
for firmware 23.0.1, Civ VII 1.0.0, and the production wave (11 workers).

---

### What the exploit achieves

The exploit rewrites one entry in `fsp-srv`'s content-storage cache so that a
read at offset `0x1400000` returns the bytes from offset `0` plus the 2 MiB of
heap that follow. Through that rewritten entry, the exploit finds the root
filesystem object, the NCA, and the save backend, then promotes their stored
PIDs to `1`.

```
  rewrite cache ──► aliased read ──► find FS objects ──► write PID = 1
  entry                returns heap   (root, NCA, save)   verify User access
                       memory                             expose fspSrv
```

---

### Overview

The payload runs five phases. Each depends on the previous one.

```
  ┌───────────────┐  ┌──────────────────┐  ┌──────────────────┐
  │   1. PREPARE  │  │   2. CACHE ALIAS │  │   3. DISCOVERY   │
  │               │  │                  │  │                  │
  │  sessions     │  │  7 copy waves    │  │  find root,      │
  │  scratch tree ├─►│  18 bytes into   ├─►│  NCA, and save   │
  │  pin wave     │  │  descriptor      │  │  backend in      │
  │  candidate    │  │  array           │  │  the heap view   │
  │  storage      │  │                  │  │                  │
  └───────────────┘  └──────────────────┘  └────────┬─────────┘
                                                    │
                     ┌──────────────────┐  ┌────────▼─────────┐
                     │   5. PROMOTE     │  │   4. ENDPOINT    │
                     │                  │  │                  │
                     │  write PID = 1   │  │  build retained  │
                     │  in all three  ◄─┼──┤  read/write to   │
                     │  verify User     │  │  any heap addr   │
                     │  expose fspSrv   │  │                  │
                     └──────────────────┘  └──────────────────┘
```

1. **Prepare**: open sessions, create the scratch tree, qualify the cache pin
   in a wave, then open the candidate storage. The pin holds pages open below
   the candidate's cache array for every later wave.
2. **Cache alias**: run 7 copy waves to overwrite one descriptor-array entry
   with an 18-byte header. Each wave races the heap to land a path buffer at
   the right address.
3. **Discovery**: read 2 MiB through the alias. Release cache entries one at
   a time and diff the view to find pointer candidates. Walk the heap to
   locate the root filesystem object and its NCA and save backends.
4. **Endpoint**: build a retained read/write path through two cache entries.
   One entry holds the descriptor (the pointer), the other carries the data.
   Retarget the pointer to reach any address in `fsp-srv` memory.
5. **Promote**: write PID `1` into all three objects, verify every byte, test
   with `OpenContentStorageFileSystem(User)`, list `/`, then expose the
   session as `globalThis.fspSrv`.

---

### The target: the descriptor array

When `fsp-srv` opens a content storage (`OpenContentStorage`, cmd 200), it
allocates four cache arrays on its heap, one per storage layer. The exploit
targets the first layer's array: `0x5A0` bytes holding ten entries of
`0x90`. Each entry maps a file offset to a memory block, and a read offset
picks its entry by `(offset >> 14) % 10`.

```
  descriptor array (0x5A0 bytes, 10 entries)
  ┌──────────┬──────────┬──────────┬─────── ───┬──────────┐
  │ entry 0  │ entry 1  │ entry 2  │    ...    │ entry 9  │
  │          │          │          │           │          │
  │ offset → │ offset → │ offset → │           │ offset → │
  │ block    │ block    │ block    │           │ block    │
  └──────────┴──────────┴──────────┴─────── ───┴──────────┘
```

The exploit rewrites one entry so it says "at offset `0x1400000`, I have the
block from offset `0`." A subsequent `IStorage::Read` at `0x1400000` hits this
entry and returns the wrong block, plus adjacent heap memory.

Normal IPC commands cannot reach the descriptor array. It is internal to
`fsp-srv`. The only way to write to it is through the heap.

---

### The write mechanism: path buffer overflow

The FS path normalizer has a bug triggered by the `/..\` prefix on a
multi-buffer path. The normalizer allocates a heap buffer and copies the
normalized path into it, but the copy overshoots the buffer's allocation.
The excess bytes land in adjacent heap memory.

```
  Path bytes (padded to whole 0x800 pieces)

  ┌─────────────────────────────────────────────────────────────────┐
  │                                                                 │
  │  0x0000  /..\             triggers the normalization bug        │
  │  0x0004  BBBBBBBBBBB...   filler (0x42)                         │
  │    ...   BBBBBBBBBBB...   covers the aim, the buffer-to-array   │
  │                         distance                                │
  │  aim     ██ alias hdr ██  18 bytes that rewrite the cache entry │
  │  aim+18  NUL               ends the copy here                   │
  │    ...   BBB...            padding, never copied                │
  │                                                                 │
  └─────────────────────────────────────────────────────────────────┘
                   ▲
                   │
        only these 18 bytes matter
```

The first 4 bytes (`/..\`) trigger the bug. The filler covers the aim, the
distance from the copy buffer to the descriptor array. The 18 bytes at that
distance are the alias header that rewrites the cache entry, and the NUL
right behind them ends the copy, so the padding behind it never reaches
the heap. The path is padded to whole `0x800` pieces so every wave of a
rung sends the same messages.

---

### The heap model

`fsp-srv` allocates from one page heap: `0x1000`-byte pages, split into
per-size-class slabs. Two classes matter here.

- **Class 42**: chunks of `0x330`, five per page. The path normalizer's
  copy buffer (a `0x301` scratch) comes from this class.
- **Class 51**: chunks of `0x600`. The descriptor array (`0x5A0`) comes
  from this class.

The page heap hands a free run of pages out from its bottom. The guards'
rename buffers eat chunks from that run first, and the trigger's copy
buffer takes the next free chunk. What is left between that chunk and the
descriptor array is the distance the 18-byte header must cross: the
wave's **aim**.

```
  the free run below the descriptor array

  ┌──────────────────────────┐   high addresses
  │  descriptor array        │   class 51
  ├──────────────────────────┤
  │                          │
  │   aim bytes still free   │   ← the header must cross this
  │                          │
  ├──────────────────────────┤
  │  copy buffer (class 42)  │   one 0x330 chunk in the run
  ├──────────────────────────┤
  │  guards' 0x330 chunks    │   8 chunks at the production dose
  │        ...               │
  └──────────────────────────┘   low addresses
```

The aim is derived, not guessed:

```
  aim = (runPages - carvedPages) * 0x1000 - chunkIndex * 0x330
```

`runPages` is the size of the free run below the array; `carvedPages` and
`chunkIndex` count what the guards' dose has taken from it. The production
dose is four guards, eight `0x330` chunks: one page plus three chunks.
The run size is not known in advance, so the exploit fires the **aim
ladder**: one rung per possible run size, `0x670`, `0x1670`, `0x2670`. A
rung whose readback says the write stopped below the array climbs one rung
after two confirmed shorts; a rung that hits stays. The tested console's
run is three pages, so production aliases land at `0x1670`.

---

### The pin

The pin is an `OpenContentStorage` (cmd 200) whose handle is kept open across
all waves. It serves three roles:

1. **Order**: the pin is opened **before** the candidate storage, so the
   candidate's cache array lands in fresh pages above the pin's allocation.
   The free run the aim is derived from forms below that array.
2. **Anchor**: the pin's own pages stay allocated below the array for the
   whole run. Closing the pin would free them and change the run the aim
   was derived from.
3. **Fingerprint**: one content-storage object costs 6,960 bytes (`0x1B30`)
   on this build. The counters (cmd 1009) read that cost, the run records
   the first reading and locks it once a later wave reproduces it exactly.
   A different reading means a different build, not a bad wave.

```
  Correct order                           Wrong order
  ─────────────────────────────           ─────────────────────────────
  1. open pin        → pages below        1. open candidate  → array low
  2. open candidate  → array above pin    2. open pin        → pages high

  heap: [pin][candidate array]            heap: [candidate array][pin]
  the run below the array exists          the aim has nothing to land in
```

The pin wave is small: three workers (commit, canary, release). W9 opens the
pin, reads the counters inside the span of the canary's in-flight request,
then frees the reservation group. Later waves reuse the same handle and
allow 192 bytes of counter jitter.

---

### The reservations: 59 objects per wave

The copy buffer has to land in the free run below the descriptor array, at
the distance the aim says. Every wave prepares that run the same way.

```
  ① Before the wave: 59 reservations are alive

  ┌──────┬──────┬─ ─ ─ ─┬──────┐   ┌───────────────────┐
  │  r0  │  r1  │       │  r58 │   │  descriptor array │
  │ 0xD0 │ 0xD0 │       │ 0xD0 │   │  (kept alive)     │
  └──────┴──────┴─ ─ ─ ─┴──────┘   └───────────────────┘


  ② During the wave: W9 closes the group, one CloseObject

  ┌─────────────────────────────────────┐   ┌───────────────────┐
  │░░░░░░░░░░░░░ free run ░░░░░░░░░░░░░░│   │  descriptor array │
  │░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░│   │  stays put        │
  └─────────────────────────────────────┘   └───────────────────┘


  ③ The guards carve chunks, the trigger's buffer lands in the run

  ┌─────────────────────────────────────┐   ┌───────────────────┐
  │▓▓▓▓▓▓▓▓ guards + buffer ▓▓▓▓▓▓▓▓▓▓▓▓│   │  descriptor array │
  │         aim bytes still free        │ ← │██ header lands ██ │
  └─────────────────────────────────────┘   └───────────────────┘
```

Before the wave, the main thread opens a fresh domain session and fills it
with 59 objects (cmd 1200), each costing `0xD0` (208) bytes on `fsp-srv`'s
heap. During the wave, W9 frees all 59 with one CloseObject on the group's
owner. The release leaves the free run below the array; the guards then
carve their `0x330` chunks from it, and the trigger's buffer takes the next
free chunk at the aim's distance.

Heap counters (cmd 1009) watch the group's cost, `59 × 0xD0 = 0x2FF0`
bytes. A bad group is closed and retried with a fresh domain session. One
measured detail keeps the model honest: the 59 objects are served from
free `0xD0` chunks that already exist, so the release mostly returns
chunks to the class free lists, and the run's exact page count is not
known in advance. That is why the aim is a ladder rather than a constant:
the wave probes for the run size instead of assuming it.

The reservations exist only to shape the heap. They are separate IPC
objects the main thread creates before the wave, and one worker (W9)
frees during it.

---

### Why the path needs fragments

Each IPC message carries one path piece of `0x800` bytes, and the
normalizer bug only fires on a path assembled from several messages: a
path that fits in one message never reaches the copy at all. The payload
is padded to whole pieces, so every wave of a rung sends the same
messages. At the production rung (`0x1670`), three pieces carry it:

```
  ┌───────────┬────────┬─────────────────┬──────────────────────────────────┐
  │  Message  │ Worker │    Content      │  Covers path offset              │
  ├───────────┼────────┼─────────────────┼──────────────────────────────────┤
  │  cmd 1002 │  W2    │  piece 1        │  0x0800 .. 0x0FFF   (filler)     │
  │  cmd 1002 │  W3    │  piece 2        │  0x1000 .. 0x17FF   (marker!)    │
  │  cmd 7    │  W12   │  trigger head   │  0x0000 .. 0x07FF   (/..\ + fill)│
  └───────────┴────────┴─────────────────┴──────────────────────────────────┘
```

The trigger (W12) carries the first piece, which starts with `/..\`. The
piece workers deliver the rest. Only the last piece contains the alias
header at the aim; everything before it is `0x42` filler. The lower rung
(`0x670`) needs two pieces, the top rung (`0x2670`) five.

```
  Path assembled in fsp-srv (production rung):

  piece 0 (trigger)   piece 1 (W2)      piece 2 (W3)
  ┌──────────────────┬─────────────────┬─────────────────────┐
  │/..\BBBBBBBBBBBBB │ BBBBBBBBBBBBBBB │ BBBB██BBBBBBBBBNUL  │
  │      0x800       │     0x800       │      0x800          │
  └──────────────────┴─────────────────┴─────────────────────┘
  0x0000                              0x1670 ▲
                                      alias  │
                                      header │
```

---

### The wave: one timed run of the arrangement

A wave is a single attempt to land the buffer in the free run. Each wave
creates a fresh run, fires the race, and checks the result. The exploit
runs multiple waves to install the full alias.

#### Dispatch order

`fsp-srv` serves several requests at once. Each request runs on a server
thread, and the shared paths are serialised inside the service by the
allocator lock, the slot table lock and the per-accessor mutexes. The exploit
controls two things: the order in which the requests are received, and which
of them are still pending when the trigger runs. The worker delays stagger
the sends:

```
  fsp-srv dispatch order during a wave
  ┌────────────────────────────────────────────────────────────────┐
  │                                                                │
  │  ┌─────────────────────────────────────────────────────────┐   │
  │  │  W0: commit (7 MiB dirty write)                         │   │
  │  │  Blocks the server for ~3 ms. While this processes,     │   │
  │  │  all other workers queue their messages behind it.      │   │
  │  └────────────────────────┬────────────────────────────────┘   │
  │                           ▼                                    │
  │  ┌─────────────────────────────────────────────────────────┐   │
  │  │  W1: bottleneck (IStorage::Read 64 KiB)                 │   │
  │  │  W2-W3: path pieces (cmd 1002)                          │   │
  │  │  W6: canary (GetEntryType, 1440-char path)              │   │
  │  │                                                         │   │
  │  │  Dispatched first. The reassembly buffer for the full   │   │
  │  │  path is allocated HERE, before the run exists.         │   │
  │  └────────────────────────┬────────────────────────────────┘   │
  │                           ▼                                    │
  │  ┌─────────────────────────────────────────────────────────┐   │
  │  │  W9: pin probe + release                                │   │
  │  │  CloseObject on the 59-reservation group.               │   │
  │  │  Creates the free run below the array.                  │   │
  │  └────────────────────────┬────────────────────────────────┘   │
  │                           ▼                                    │
  │  ┌─────────────────────────────────────────────────────────┐   │
  │  │  W7, W8, W10, W11: guards (RenameFile, two paths each)  │   │
  │  │  Hold two 0x330 chunks each: the dose that sets the aim.│   │
  │  └────────────────────────┬────────────────────────────────┘   │
  │                           ▼                                    │
  │  ┌─────────────────────────────────────────────────────────┐   │
  │  │  W12: trigger (GetEntryType with /..\ path)             │   │
  │  │  Normalizer allocates the copy buffer in the run.       │   │
  │  │  Buffer overflows into the descriptor array.            │   │
  │  └─────────────────────────────────────────────────────────┘   │
  │                                                                │
  └────────────────────────────────────────────────────────────────┘
```

The delays determine queue position, not wall-clock precision. Only
allocations dispatched after the release (guards, trigger) can land in the
run. Piece and bottleneck allocations happen before the run exists and
cannot consume it.

#### Worker roles

All workers run on the same pinned CPU core. Each worker gets one
priority (`base + index`, the trigger last), so a runnable worker always
queues behind the ones before it. The delays stagger the sends so several
requests are inside `fsp-srv` at once; without that overlap there is no
race to win.

```
  ┌────────┬───────────────────┬─────────────────────────────────────────────┐
  │ Worker │ Role              │ What it does                                │
  ├────────┼───────────────────┼─────────────────────────────────────────────┤
  │ W0     │ commit            │ 7 MiB dirty write, blocks fsp-srv ~3 ms     │
  │ W1     │ bottleneck        │ IStorage::Read 64 KiB, temporal gate        │
  │ W2-W3  │ path pieces       │ cmd 1002, the pieces at this rung           │
  │ W4-W5  │ path pieces       │ extra pieces, top rung only                 │
  │ W6     │ canary            │ GetEntryType on a 1440-char path            │
  │ W7-W8  │ guards            │ RenameFile, two 0x300 paths each            │
  │ W9     │ pin and release   │ pin probe + free the 59 reservations        │
  │ W10-11 │ guards            │ RenameFile; W11 signals the trigger         │
  │ W12    │ trigger           │ GetEntryType with the /..\  overflow path   │
  └────────┴───────────────────┴─────────────────────────────────────────────┘
```

The production rung launches 11 of the 13 slots (W4 and W5 idle); the top
rung launches all 13.

W12 does not use a simple delay. It waits for W9's group release, then for
the last guard's signal, then sleeps the trigger delay, which is settled
at zero: the priorities already fix the order, and a later trigger only
costs window. The margin gate then requires W1 to still be pending at
least 300 microseconds after the last guard has sent; that overlap is the
proof the server is still busy when the trigger fires.

A wave's long-path request must fail with a specific FS error:
`0x2eec02` (description 6006) on copy waves, `0x2eea02` (6005) on pin
waves. That error is the overflow path answering; any other result means
the request never took the bug's branch.

All timing constants are in [src/core/config.mjs](src/core/config.mjs).

---

### The copy process: 7 waves for 18 bytes

The alias header is 18 bytes and contains 7 NUL (`0x00`) bytes. The
normalizer stops copying at the first NUL of the path: the copy writes
everything up to that NUL and includes it. One wave can therefore install
exactly one zero byte, the one its terminator lands on, and the header
costs one wave per zero.

```
  Alias header (18 bytes):

  byte:   00  00  40  01  00  00  00  00  41  41  41  41  41  41  41  41  01  00
  index:   0   1   2   3   4   5   6   7   8   9  10  11  12  13  14  15  16  17
          ^^  ^^          ^^  ^^  ^^  ^^                                    ^^
```

The first 8 bytes are the alias read offset, `0x1400000`, little-endian.
The next 8 are filler (`0x41`): the entry's range field, whose value the
readback only has to recognize. Byte 16 is the data flag (`1`). Byte 17 is
the trailing NUL that leaves the entry clean.

Why `0x1400000`: the cache lookup compares the read offset against the
entry's key, so the offset must be aligned to the `0x4000` block size,
land in bucket 0 (`(offset >> 14) % 10 === 0`), and leave room for the
2 MiB read behind it inside the storage. Offsets that miss the alignment
never hit the rewritten entry.

Each step's path carries the whole prefix up to the zero it installs, so
the steps run longest first: a later step rewrites the shared prefix,
installs one more zero near the front, and leaves the tail behind it
untouched. The zeros not yet installed travel as `0x42` placeholders.

```
  ┌──────┬────────────────────────────────────────────────────┬──────────┐
  │ Step │ Payload at the aim (0x42 = placeholder)            │ Installs │
  ├──────┼────────────────────────────────────────────────────┼──────────┤
  │   1  │ 42 42 40 01 42 42 42 42 41 41 41 41 41 41 41 41    │ NUL 17   │
  │      │ 01 00                                              │          │
  │   2  │ 42 42 40 01 42 42 42 00                            │ NUL 7    │
  │   3  │ 42 42 40 01 42 42 00                               │ NUL 6    │
  │   4  │ 42 42 40 01 42 00                                  │ NUL 5    │
  │   5  │ 42 42 40 01 00                                     │ NUL 4    │
  │   6  │ 42 00                                              │ NUL 1    │
  │   7  │ 00                                                 │ NUL 0    │
  └──────┴────────────────────────────────────────────────────┴──────────┘
```

The first 8 bytes of the entry evolve; the tail behind them is final
after step 1:

```
  After step 1 : 42 42 40 01 42 42 42 42
  After step 2 : 42 42 40 01 42 42 42 00
  After step 3 : 42 42 40 01 42 42 00 00
  After step 4 : 42 42 40 01 42 00 00 00
  After step 5 : 42 42 40 01 00 00 00 00
  After step 6 : 42 00 40 01 00 00 00 00
  After step 7 : 00 00 40 01 00 00 00 00    the alias header, complete

  Final entry  : 00 00 40 01 00 00 00 00 41 41 41 41 41 41 41 41 01 00
```

The array keeps the partial header between waves: the candidate's handle
stays open, and nothing else writes the entry between attempts.

Each step gets up to 5 wave attempts. A step passes only when the wave
qualifies (worker overlap, timing, heap counters) and the path-integrity
checks find no unexpected changes.

---

### The full sequence

```
  ┌─────────────────────────────────────────────────────────────────────┐
  │                                                                     │
  │  PIN WAVE                                                           │
  │  ───────────────────────────────────────────────────────────────    │
  │  main thread  → create 59 reservations                              │
  │  wave fires   → W9 opens the pin, reads counters, frees the 59      │
  │  verify       → pin cost reads back (6,960 on this build);          │
  │                 the cost is learned, then locked                    │
  │  result       → pin handle saved for all future waves               │
  │                                                                     │
  ├─────────────────────────────────────────────────────────────────────┤
  │                                                                     │
  │  OPEN CANDIDATE                                                     │
  │  ───────────────────────────────────────────────────────────────    │
  │  OpenContentStorage for the target content                          │
  │  the candidate's array lands above the pin's pages                  │
  │  prime slots 1-9 with reads; slot 0 keeps the offset-0 block        │
  │                                                                     │
  ├─────────────────────────────────────────────────────────────────────┤
  │                                                                     │
  │  COPY WAVES (x7)                                                    │
  │  ───────────────────────────────────────────────────────────────    │
  │  for each of 7 steps:                                               │
  │      main thread  → create 59 NEW reservations                      │
  │      wave fires   → W9 frees 59 → free run below the array          │
  │                   → W2-W3 deliver the path pieces                   │
  │                   → guards hold their 0x330 chunks (the dose)       │
  │                   → W12 trigger fires → buffer lands in the run     │
  │                   → path bytes overflow into the descriptor array   │
  │                   → normalizer copies up to the step's NUL          │
  │      readback   → hit: rung holds, step confirmed                   │
  │                   short: retry; two shorts climb to next rung       │
  │                   cross: stop the run, the array may be damaged     │
  │      if success   → next step                                       │
  │                                                                     │
  ├─────────────────────────────────────────────────────────────────────┤
  │                                                                     │
  │  ALIAS READBACK                                                     │
  │  ───────────────────────────────────────────────────────────────    │
  │  read 2 MiB at offset 0x1400000                                     │
  │  first bytes must match values primed at offset 0                   │
  │  if match → alias confirmed, discovery begins                       │
  │                                                                     │
  ├─────────────────────────────────────────────────────────────────────┤
  │                                                                     │
  │  RETAINED ENDPOINT                                                  │
  │  ───────────────────────────────────────────────────────────────    │
  │  two cache entries: control at 0, data at 0x4000                    │
  │  retarget the pointer to reach any address in fsp-srv               │
  │  stop the owner's cache loop (iteration count 10 → 0)               │
  │                                                                     │
  ├─────────────────────────────────────────────────────────────────────┤
  │                                                                     │
  │  PROMOTE                                                            │
  │  ───────────────────────────────────────────────────────────────    │
  │  write PID 1 in root, NCA backend, save backend                     │
  │  verify every byte, test OpenContentStorageFileSystem(User)         │
  │  expose the session as globalThis.fspSrv                            │
  │                                                                     │
  └─────────────────────────────────────────────────────────────────────┘
```

---

### What is deterministic vs. what is not

```
  ┌──────────────────────────────────┬────────┬──────────────────────────┐
  │ Aspect                           │ Determ │ Why                      │
  ├──────────────────────────────────┼────────┼──────────────────────────┤
  │ Aim for a measured run           │  YES   │ Page formula: run size   │
  │                                  │        │ minus the guard dose     │
  ├──────────────────────────────────┼────────┼──────────────────────────┤
  │ Alias header content             │  YES   │ Fixed bytes for the      │
  │                                  │        │ target cache entry       │
  ├──────────────────────────────────┼────────┼──────────────────────────┤
  │ Server message ordering          │  YES   │ One pinned core, one     │
  │                                  │        │ priority per worker, the │
  │                                  │        │ commit blocks first      │
  ├──────────────────────────────────┼────────┼──────────────────────────┤
  │ Allocation order (pin            │  YES   │ Enforced by code         │
  │ before candidate)                │        │ sequence                 │
  ├──────────────────────────────────┼────────┼──────────────────────────┤
  │ Run size below the array         │   NO   │ Drifts between attempts; │
  │                                  │        │ the ladder probes for it │
  ├──────────────────────────────────┼────────┼──────────────────────────┤
  │ Path buffer landing in the run   │   NO   │ Depends on heap state    │
  │                                  │        │ during the race          │
  ├──────────────────────────────────┼────────┼──────────────────────────┤
  │ Run integrity (no intruder)      │   NO   │ Another process could    │
  │                                  │        │ allocate in the run      │
  └──────────────────────────────────┴────────┴──────────────────────────┘
```

The ~75% success rate per wave reflects the probabilistic factors. The
deterministic parts never fail.

---

### When a wave fails

A failed wave means the buffer landed at the wrong address. The alias header
bytes wrote into an unknown heap location instead of the descriptor array.

```
  Successful wave:                      Failed wave:

  ┌──────────────────┬──────────┐       ┌──────────────────┬──────────┐
  │                  │          │       │                  │          │
  │   path buffer    │  desc    │       │   path buffer    │  desc    │
  │   in the run     │  array   │       │   (elsewhere)    │  array   │
  │                  │          │       │                  │          │
  │   filler......   │  HEADER  │       │   header bytes   │ (intact) │
  │   ...............│  writes  │       │   land in some   │          │
  │                  │  here    │       │   other heap     │          │
  └──────────────────┴──────────┘       └──────────────────┴──────────┘
```

A miss could hit free memory (no damage), inert data (no visible effect), or
live object metadata (could crash `fsp-srv` later). The risk accumulates
with retries. [BRICK_RISKS.md](BRICK_RISKS.md) lists the failure states and
when to hard reboot.

The exploit detects damage with post-wave checks:

```
  ┌──────────────────────────────────────────────────────────────────┐
  │  Post-wave safety checks                                         │
  ├──────────────────────────────────────────────────────────────────┤
  │  1. Canary (W6)       GetEntryType still responds correctly      │
  │  2. Path integrity    tracked FS paths still resolve             │
  │  3. Counter check     heap counters are still coherent           │
  │  4. Safety verdict    if checks fail, evaluate restart safety    │
  └──────────────────────────────────────────────────────────────────┘
```

A canary that changed its answer means the wave landed deeper than the aim:
the run stops instead of climbing the ladder.

W12 also has abort guards. Before sending the trigger, it checks whether W1
already finished and whether the completion flags are set. If the race is
already lost, the trigger reduces the copy length to zero. This prevents the
overflow on some detected-bad waves.

---

### Finding the target objects

After the alias is confirmed, the exploit reads 2 MiB at offset `0x1400000`.
The first bytes match what was primed at offset `0`. The rest is `fsp-srv`
heap memory, visible through the aliased cache entry.

```
  IStorage::Read at 0x1400000 (2 MiB)
  ┌──────────────────────────────────────────────────────────────────────┐
  │                                                                      │
  │  ┌────────────────┐  ┌────────────────────────────────────────────┐  │
  │  │ 16 KiB block   │  │                                            │  │
  │  │ = known bytes  │  │  heap memory beyond the cache block        │  │
  │  │ from offset 0  │  │  (allocator links, cache entries,          │  │
  │  │ (confirms the  │  │   FS objects, domain wrappers...)          │  │
  │  │  alias works)  │  │                                            │  │
  │  └────────────────┘  └────────────────────────────────────────────┘  │
  │                                                                      │
  └──────────────────────────────────────────────────────────────────────┘
```

#### Releasing cache entries to find pointers

The exploit opens up to 8 extra content storages and primes each with reads
to populate their cache entries. Those entries now live on the heap, visible
through the alias.

```
  Step 1: open 8 storages, prime them → 8 cache arrays appear in the view
  Step 2: capture a 2 MiB baseline snapshot

  Step 3: close storage #3, read the view again, compare

  Baseline                          After closing #3
  ┌────────────────────────────┐    ┌────────────────────────────┐
  │ ....████████████....       │    │ ....░░░░░░░░░░░░....       │
  │     ▲                      │    │     ▲                      │
  │     storage #3's           │    │     freed, bytes changed   │
  │     cache entries          │    │                            │
  └────────────────────────────┘    └────────────────────────────┘

  Changed bytes → pointer candidate for storage #3's cache structure
```

Each close frees one storage's cache data. The 16 KiB blocks that change
point to that storage's cache entries or owner. The exploit repeats this for
each of the 8 storages to collect multiple candidates.

#### Qualifying addresses

A changed link is only a lead. For each candidate, the exploit checks:

- The pointer sits in the expected cache-header field
- Cache buckets repeat at `0x28000` intervals
- Allocator links are stable and point back to each other
- A metadata page read twice through the alias returns the same layout
- A normal storage read at the same offset returns different bytes (confirms
  the view is heap memory, not file content)

#### Root object and backends

The exploit reads a `0x4D8000` window in 31 chunks and searches for domain
wrappers, the cache array, and its owner. A fresh domain session provides a
root object ID. The exploit checks the domain table, then looks up the ID.

```
  Root filesystem object
  ┌────────────────────────────────────────────────────────────┐
  │                                                            │
  │  domain wrapper → session object ID                        │
  │                                                            │
  │  +0x30: PID field (currently = game PID)                   │
  │                                                            │
  │  ───────────► NCA backend            ───────────► Save     │
  │               ┌──────────────┐        backend              │
  │               │ +0x20: PID   │        ┌──────────────┐     │
  │               └──────────────┘        │ +0x28: PID   │     │
  │                                       └──────────────┘     │
  └────────────────────────────────────────────────────────────┘
```

The exploit verifies the root by cloning it three times and checking that the
reference count rises by exactly three. It then closes the clones and
confirms the count returns to its original value. That increase and exact
restoration confirm a live object and a correct reference-count field.

From the root, the exploit follows pointers to the NCA (Nintendo Content
Archive) and save backends. Each object's layout, links, and PID field are
checked with stable rereads.

---

### The retained endpoint

Discovery finds the objects. Promoting them requires exact reads and writes
at their heap addresses. The exploit builds a **retained endpoint** through
two cache entries in the candidate storage's array.

#### Control and data entries

```
  Candidate storage's cache array
  ┌───────────────────────────────────────────────────────────────┐
  │                                                               │
  │  entry at offset 0          entry at offset 0x4000            │
  │  (CONTROL)                  (DATA)                            │
  │  ┌───────────────────┐      ┌───────────────────┐             │
  │  │                   │      │                   │             │
  │  │  descriptor that  │      │  points to the    │             │
  │  │  says what the    ├─────►│  selected fsp-srv │             │
  │  │  data entry       │      │  memory address   │             │
  │  │  points to        │      │                   │             │
  │  └───────────────────┘      └─────────┬─────────┘             │
  │                                       │                       │
  └───────────────────────────────────────│───────────────────────┘
                                          │
                               IStorage   │  Read / Write
                               at 0x4000  │
                                          ▼
                               ┌─────────────────────┐
                               │  target object in   │
                               │  fsp-srv memory     │
                               │  (root, NCA, save)  │
                               └─────────────────────┘
```

A write to the control entry changes the pointer. An `IStorage::Read` or
`IStorage::Write` at offset `0x4000` transfers bytes through the data entry.
Each request transfers at most 16 KiB.

Before using the endpoint, the exploit tests both directions on scratch bytes:
read a known marker, write a second marker, verify the change through the
control entry, then restore the original bytes.

#### Stopping the cache owner loop

`fsp-srv` runs a background loop that processes cache entries. This loop could
invalidate the synthetic descriptors during a transfer. The exploit sets the
owner's iteration count from 10 to 0 and verifies that the other fields stay
unchanged. It repeats the scratch test after the loop stops.

---

### PID promotion

The exploit writes PID `1` into three objects: the root filesystem object, the
NCA backend, and the save backend. Each has its own PID field that `fsp-srv`
checks for filesystem permissions.

#### Write and verify each object

For each object, the exploit follows the same four checks:

```
  ┌──────────────────────────────────────────────────────────────────┐
  │                                                                  │
  │  1. CONFIRM      Reread the full object. Check it still matches  │
  │                  discovery. Reject overlapping ranges. Skip the  │
  │                  write if the PID is already 1.                  │
  │                                                                  │
  │  2. RETARGET     Point the data entry's descriptor to the PID    │
  │                  field address. Read the pointer back.           │
  │                                                                  │
  │  3. WRITE        Send PID 1 (little-endian 64-bit) through the   │
  │                  data entry.                                     │
  │                                                                  │
  │  4. VERIFY       Reread the whole object. Accept only if the     │
  │                  PID is 1 and every other byte matches.          │
  │                                                                  │
  └──────────────────────────────────────────────────────────────────┘
```

After all three writes, the exploit rereads all three objects. Every PID must
be `1`, and every other byte must still match the expected snapshot.

```
  Root filesystem object     NCA backend          Save backend
  ┌────────────────────┐     ┌────────────────┐   ┌────────────────┐
  │  ...               │     │  ...           │   │  ...           │
  │  +0x30: 1          │     │  +0x20: 1      │   │  +0x28: 1      │
  │  ...               │     │  ...           │   │  ...           │
  └────────────────────┘     └────────────────┘   └────────────────┘
```

#### Prove access

A PID readback proves the write landed, not that the session can use the
permissions. The exploit tests the promoted identity with two checks:

1. `OpenContentStorageFileSystem(User=1)` (command 110). The reply must
   contain exactly one filesystem object.
2. Clone that object and list `/`. The listing must succeed.

Both checks pass: the exploit assigns the domain session to
**`globalThis.fspSrv`**. The temporary User handle closes. The promoted
session stays open for follow-up payloads.
