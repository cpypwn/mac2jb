-- Provenance of each value:
--   [emit]  = read from the working console emitter console/n2h_rpc.lua
--   [svc]   = read directly from dumps/jinki_sdk.bin by its `svc #N` immediate (ground truth)
--   [dis]   = decoded from dumps/jinki_main.bin / jinki_sdk.bin with tools/disasm.py
--   [RE]    = ns2jb RE jsons (sdk-layout.json / sdk-functions.json)
--   [core]  = cross-checked against the authoritative Jinki launcher
--             switch-artemis-launcher/jinki_save/core.lua (the file that builds _G.n2h)
--
-- VALIDATION PASS (2026-12-09): every value that also appears in jinki_save/core.lua matches
-- it EXACTLY — MALLOC/FREE, LONGJMP, all 16 svc veneers, and the three MAIN gadgets
-- (G_LOAD_X19 0x1e4d4, G_STORE 0x692d4, G_CALL2 0xcd758). The brick-critical SDK funcs not in
-- core.lua were disassembled from dumps/jinki_sdk.bin and confirmed by shape:
--   EVENT_INIT  -> str xzr,[x0]; strb w8,[x0,#4]   (writes signaled@0, clearMode@4 : the layout below)
--   EVENT_CLEAR -> ldaxr w8,[x0]; cmp w8,#2         (reads signaled@0, tests ==2 : set)
--   OS_TICK     -> mrs x0, cntpct_el0; ret          (GetSystemTick)
--   PTHREAD_JOIN/MEMCPY = clean prologues; EVENT_SIGNAL/WAIT/PTHREAD_CREATE = tail-call veneers.
--
-- Add MAIN.* to the game-main base, SDK.* to the nnSdk base (same bases n2h_rpc.lua uses).

local M = { OFFSETS = {} }

M.OFFSETS.MAIN = {
    MALLOC          = 0x2de410,  -- [emit] operator new PLT
    FREE            = 0x2de420,  -- [emit] operator delete PLT
    -- Raw ROP gadgets: NOT USED in the emitter model (launcher's n2h emitter owns them;
    -- confirmed: these are referenced ONLY inside Hamidashi s2_prim, which we replace).
    -- Decoded for reference / hand-rolled fallback only:
    G_LOAD_X19      = 0x1e4d4,   -- [dis] chain entry: ldp x29,x30,[sp,#0x10]; ldr x19,[sp,#8]; ldr d8,[sp],#0x20; ret
    G_CALL2         = 0xcd758,   -- [dis] call [x19+0x48](x0=[x19+0x50], x1=[x19+0x38]) + 0x20-frame epilogue
    G_STORE_X0_X19  = 0x692d4,   -- [dis] str x0,[x19] + 0x20-frame epilogue
    -- G_LOAD_X0 / G_CALL3_VOID / G_PEEK_X0_X19 / VCALL8_RESTORE: not needed (emitter model).
}

-- Launcher n2h emitter internals (Jinki, from thread-code.json) — these back N.call_deep /
-- N.new_emitter. The Jinki s2_prim (emitter model) uses these instead of raw MAIN gadgets.
M.OFFSETS.EMIT = {
    CALL4         = 0x338ea8,  -- [RE] deep native-call primitive (N.call_deep)
    LOAD_TABLE    = 0x04e094,  -- [RE] emitter chain loader
    SAVE_RESULT   = 0x28c980,  -- [RE] store call result (32)
    SAVE_RESULT64 = 0x19bcc0,  -- [RE] store call result (64)
    THREAD_CURRENT= 0x521898,  -- [RE] current pthread
}

M.OFFSETS.SDK = {
    -- svc veneers — ALL read directly from jinki_sdk.bin by immediate [svc] (ground truth)
    SVC_SET_MEM_PERM   = 0x399a30,  -- svc #0x02
    SVC_QUERY_MEM      = 0x399a50,  -- svc #0x06
    SVC_EXIT_THREAD    = 0x399a90,  -- svc #0x0a
    SVC_SLEEP_THREAD   = 0x399a98,  -- svc #0x0b
    SVC_SIGNAL_EVENT   = 0x399af0,  -- svc #0x11
    SVC_CLEAR_EVENT    = 0x399af8,  -- svc #0x12
    SVC_CLOSE_HANDLE   = 0x399b28,  -- svc #0x16
    SVC_WAIT_SYNC      = 0x399b38,  -- svc #0x18
    SVC_CANCEL_SYNC    = 0x399b50,  -- svc #0x19
    SVC_CONNECT_PORT   = 0x399b78,  -- svc #0x1f
    SVC_SEND_SYNC_TLS  = 0x399b90,  -- svc #0x21 (SendSyncRequest, TLS)
    SVC_SEND_SYNC_USER = 0x399b98,  -- svc #0x22 (SendSyncRequestWithUserBuffer) <- the wave's send
    SVC_GET_THREAD_ID  = 0x399bb8,  -- svc #0x25
    SVC_GET_INFO       = 0x399be8,  -- svc #0x29
    SVC_WAIT_ADDRESS   = 0x399c60,  -- svc #0x34
    SVC_SIGNAL_ADDRESS = 0x399c68,  -- svc #0x35

    -- libc / helpers
    MEMCPY          = 0x536a30,  -- [emit]
    MEMSET          = 0x5370c8,  -- [emit]
    LONGJMP         = 0x51d384,  -- [emit]

    -- nn::os time / cores  (anchors for finding the nn::os block below)
    OS_TICK         = 0x342640,  -- [emit]
    OS_TICK_FREQ    = 0x342670,  -- [emit]
    AVAILABLE_CORES = 0x341e10,  -- [emit] nn::os::GetThreadAvailableCoreMask

    -- pthread veneers
    PTHREAD_CREATE      = 0x521718,  -- [emit]
    PTHREAD_JOIN        = 0x5217d8,  -- [emit]
    PTHREAD_EXIT        = 0x521708,  -- [emit]
    PTHREAD_ATTR_INIT   = 0x5215f0,  -- [emit]
    PTHREAD_ATTR_DESTROY= 0x55c890,  -- [emit]
    PTHREAD_SETPRIO     = 0x521968,  -- [emit]
    PTHREAD_SETAFFINITY = nil,       -- TODO (Ham 0x57dd50; near JOIN). n2h notes attr-setaffinity
                                     -- not exported & affinity disabled — may be unneeded.

    -- service manager
    SM_GET_SERVICE  = 0x380bf0,  -- [dis] (PC-side sdk-functions had 0x380cb0; emitter uses 0x380bf0)

    -- globals
    MOUNT_TABLE_HEAD   = 0xCC7070,  -- [RE] sdk-layout.json
    APP_SM_HANDLE_SLOT = 0xD01008,  -- [RE] sdk-layout.json smClientPointer

    -- nn::os events — RESOLVED from ns2jb event-code.json (ground-truthed live on 23.0.1,
    -- each with verification bytes). Jinki block is 0x33Exxx-0x33Fxxx (NOT Ham 0x346xxx).
    -- Jinki event struct layout (differs from Seedsow/Ham!): signaled u32@+0 (0=clear,2=set),
    -- clearMode byte@+4, initialized flag byte@+5 (==1), counter u32@+8. Port's struct
    -- checks in s2_prim/s2_wave MUST use this layout, not the Ham flag@+1 / u32@4==0 check.
    EVENT_INIT      = 0x33ee40,  -- [RE] nn::os::InitializeEvent
    EVENT_FINALIZE  = 0x33ee70,  -- [RE] nn::os::FinalizeEvent
    EVENT_SIGNAL    = 0x33ee80,  -- [RE] nn::os::SignalEvent
    EVENT_CLEAR     = 0x33efe0,  -- [RE] nn::os::ClearEvent
    EVENT_WAIT      = 0x33f010,  -- [RE] nn::os::WaitEvent
    EVENT_TRY_WAIT  = 0x33f190,  -- [RE] nn::os::TryWaitEvent

    -- nn::os misc — RESOLVED from ns2jb timing-code.json / thread-code.json
    OS_GET_PRIO     = 0x341cf0,  -- [RE] nn::os::GetThreadPriority (timing-code "priority")
    TRY_WAIT_THREAD = 0x341d40,  -- [RE] thread-code "tryWait"

    -- nn::os / nn::fs confirmed against jinki_save/core.lua's offsets_sdk table:
    OS_GET_THREAD_ID= 0x341e20,  -- [core] os_get_thread_id (in the ~0x341xxx nn::os cluster)
    GET_TLS         = 0x37e590,  -- [core] get_message_buffer_on_tls (TPIDRRO message buffer)
    FS_COMMIT_SAVE  = 0x1bbd90,  -- [core] nn::fs::CommitSaveData  (NOT Ham 0x1bcee0 / Seedsow 0x0a7f70!)

    -- Single-use utilities, likely NOT needed under the emitter model; if any module ends up
    -- needing one it is in the Jinki nn::os cluster ~0x341xxx-0x342xxx near the above:
    OS_YIELD        = nil,  -- Ham 0x348c60 nn::os::YieldThread
    OS_SLEEP        = nil,  -- Ham 0x348c70 (svc sleep 0x399a98 likely suffices)
    PTHREAD_SETAFFINITY = nil, -- Ham 0x57dd50 (n2h: affinity disabled on Jinki; likely unused)
    EVENT_SYSCALL_SCAN = nil, -- Ham 0x39fa00 scan anchor (resolve when porting s2_scan)

    -- NOT needed under emitter model (ns2jb sends via SEND_SYNC_USER + explicit buffer; these
    -- are referenced only inside Hamidashi s2_prim, which we replace): GET_TLS, IPC_DISPATCHER.
}

return M
