/*
 * SDK offsets recovered by static analysis. tools/bundle.mjs injects them into
 * the payload, so the exploit code never spells an offset out by hand.
 *
 * MCSwitchFS bedrop-port-v3: every value below is the Minecraft fw 23.0.1 offset
 * from bedrop-fs/offsets/mc-offsets.json (the single source of truth), derived
 * independently against image B (logs/fulldump-2026-12-13-16-5.bin, sha256
 * f02086a3...). Provenance per entry lives in that json; the Civ7 values this
 * file carried at c92bb84 are kept in the cross-reference artifacts.
 */

// ----- TLS / IPC internals -----
const IPC_SEND_DISPATCHER = sdk_base + 0x157df0n; // nn::sf::hipc::SendSyncRequest(handle, pkt, size) — symbol-authoritative

// ----- Mount table / FS internals -----
const F_FindMount = sdk_base + 0xae940n; // nn::fs::detail::Find(FileSystemAccessor**, const char*) — arg-shuffle thunk, accessor-output variant

// ----- Service Manager (sm:) -----
const SM_Initialize = sdk_base + 0x158dc0n; // InitializeHipcServiceResolution. NOT nn::sm::Initialize @0x158fb0 (a different symbol; adjudicated 2026-12-16, fallback candidate only)
const SM_GetService = sdk_base + 0x158f40n; // ConnectToHipcService(out_handle, name) — the 2-arg shape sessions.js calls
const SM_Finalize = sdk_base + 0x158df0n; // FinalizeHipcServiceResolution

// ----- Handle management -----
const F_CloseHandle = sdk_base + 0x175644n; // svc #0x16 wrapper

// ----- nn::socket (UDP log relay) -----
const F_Socket     = sdk_base + 0x159980n; // nn::socket::Socket(int, int, int)
const F_Connect    = sdk_base + 0x159890n; // nn::socket::Connect(int, const sockaddr*, uint)
const F_Send       = sdk_base + 0x159810n; // nn::socket::Send(int, const void*, size_t, int)
const F_SockClose  = sdk_base + 0x1599d0n; // nn::socket::Close(int)

// ----- Threading (nn::os::*), symbol-derived for MC -----
const F_Sleep = sdk_base + 0x140c70n; // nn::os::SleepThread(nanoseconds)
const F_Tick = sdk_base + 0x140db0n; // nn::os::GetSystemTick -> returns u64 counter (mrs x0, cntvct_el0)
/*
 * Native counter: 31.25 MHz here, while a legacy SDK reports 19.2 MHz. Every microsecond
 * figure the wave gates compare comes from this number, so `calibrateSystemTickFrequency`
 * (time.js) measures it against a known sleep at startup and rewrites this binding.
 */
let SYSTEM_TICK_FREQUENCY_HZ = 31250000;

// ----- ROP frame gadgets (for worker thread execution chains) -----
const GADGET_LOAD_TABLE = sdk_base + 0x50074n; // loads function table, dispatches call (unique sequence match)
const GADGET_CALL4 = sdk_base + 0x3b2070n; // sets up 4 args from stack, calls function (unique sequence match)
const GADGET_SAVE_RESULT = sdk_base + 0x1a8740n; // stores x0 to [addr], returns (canonical of 12 identical matches)
const GADGET_LONGJMP = sdk_base + 0x5b2534n; // restores context from frame, starts chain (the only br x30 in image B)
const GADGET_MEMSET = sdk_base + 0x583a40n; // memset(dst, val, len) — disasm-validated 2026-12-16 (head/tail strb + 0x01010101 broadcast fill)
const GADGET_MEMCPY = sdk_base + 0x583770n; // memcpy(dst, src, len) — also the BedROP sdk_base anchor

// ----- Synchronization (nn::os::*) -----
const F_WaitForAddress = sdk_base + 0x17588cn; // svc #0x34; ret passthrough — WaitForAddress(addr, type, value, timeout_ns)
const F_SignalToAddress = sdk_base + 0x175774n; // svc #0x35; ret passthrough — SignalToAddress(addr, type, value, count)

/*
 * Raw SVC wrappers: bare kernel calls with no nn::os bookkeeping around them.
 * Offsets derived against image B by svc-instruction scan (unique sites), not
 * copied from any other port. Calling svcCreateThread directly is what avoids
 * the nn::os::CreateThread hang.
 */
const SVC_CreateThread = sdk_base + 0x17558cn; // svc #0x08; x0=&out_handle, x1=entry, x2=arg, x3=stack_top, w4=prio, w5=core (out-param wrapper, svc @+4)
const SVC_StartThread = sdk_base + 0x1755a4n; // svc #0x09; w0=handle
const SVC_ExitThread = sdk_base + 0x1755acn; // svc #0x0A; never returns. NOT svc #0x07 (ExitProcess!)
const SVC_GetThreadPriority = sdk_base + 0x1755bcn; // svc #0x0c; x0=&out_prio, w1=handle (out-param wrapper; derived 2026-12-16, unique site)
const SVC_GetThreadCoreMask = sdk_base + 0x1755dcn; // svc #0x0e; x0=&out_core, x1=&out_mask, w2=handle (two-out-param wrapper; derived 2026-12-16, unique site)

/*
 * svcSetThreadCoreMask (svc #0x0F) takes w0=handle, w1=ideal_core and
 * x2=affinity_mask. Pre-set from image B (svc;ret); the payload still finds it
 * at runtime by scanning near SVC_GetThreadCoreMask whenever this is 0n.
 */
var SVC_SetThreadCoreMask = sdk_base + 0x1755fcn;

/*
 * svcSetThreadActivity (svc 0x32) takes w0=handle and w1=activity (0 Runnable,
 * 1 Paused). Pre-set from image B (strict svc #0x32; ret at 0x175764); the
 * runtime `svc #imm; ret` scan near SVC_GetThreadPriority remains as the
 * zero-value fallback.
 *
 * The kernel refuses to pause the calling thread with ResultBusy, which is the
 * whole reason a freeze does not need to know which thread it is running on.
 */
let SVC_SetThreadActivity = sdk_base + 0x175764n;
const SVC_WaitSync = sdk_base + 0x175654n; // svc #0x18; x0=&out_idx, x1=handles, w2=count, x3=timeout_ns (out-param wrapper, svc @+4)

// ----- nn::os thread manager list (for borrowing priority from live threads) -----
/*
 * Derived offline from image B and runtime-validated live 2026-12-15 (probe GO):
 * read64(slot) -> M; M+0xF0 = detail::ThreadManager; the circular list sentinel
 * is M+0x2C0 (NOT the Civ7 manager+0xF8); node handle +0x1B0, next +0x00,
 * priority cache node+0x44. threads.js walkGameThreads carries the matching
 * sentinel.
 */
const THREAD_MANAGER_PTR = sdk_base + 0xb68da8n;