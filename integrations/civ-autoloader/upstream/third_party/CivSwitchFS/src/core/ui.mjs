// The log surface lives in the autoloader's shared library, not here.
//
// It used to be a copy in this repo, and the copy drifted: the shared version
// gained the WebKit workarounds (no flex/grid, pixel geometry), the 400/700
// weight rule and the two-stage progress scale while this one did not. Two
// stages of one install drawing two different panels is exactly what having a
// "shared" library was meant to prevent, so the implementation is gone from
// here and this file only re-exports it.
//
// The path crosses into the sibling repository because CivSwitchFS is a
// submodule of civ-autoloader and only ever built inside it. esbuild resolves
// and bundles the target, so the FS payload carries the same module the chat
// payload concatenates.
export {installAutoloaderUI} from "../../../../packages/userland/lib/ui.mjs";
