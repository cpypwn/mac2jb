// Sleep and system-tick helpers.

function waitMs(ms) {
    return new Promise(function(resolve) {
        setTimeout(resolve, ms);
    });
}

/* Three 10 ms samples cost 30 ms once per run. */
const TICK_CALIBRATION_SLEEP_NS = 10000000;
const TICK_CALIBRATION_SAMPLES = 3;
/* A rate outside this envelope means the measurement is broken, not the constant. */
const TICK_CALIBRATION_MIN_HZ = 1000000;
const TICK_CALIBRATION_MAX_HZ = 400000000;
/*
 * Close readings keep the built-in constant. A measurement that agrees with it to within
 * this fraction carries nothing but sampling noise, and writing it in would move every
 * logged microsecond figure for no gain. A build that counts at another rate misses the
 * built-in by tens of percent, so the guard never hides a real difference.
 */
const TICK_CALIBRATION_KEEP_WITHIN = 0.02;

/**
 * Measure how many ticks `GetSystemTick` counts per second, then adopt the result.
 *
 * The constant in offsets.js was read from one SDK. A later one can count at another rate,
 * and every gate that compares a span in microseconds (`margin>=300`, the pin window slack)
 * is derived from it, so a wrong rate does not make the exploit slower, it makes it reject
 * or accept the wrong waves.
 *
 * `SleepThread` never returns early: each sample overshoots by an unknown scheduling delay,
 * so the implied rate can only be too high. The shortest sample is therefore the closest to
 * the truth, which is why the result is a minimum and not a mean.
 *
 * Returns `{ok, hz, previousHz, ticks, sleepNs, samples, adopted}`. On a rejected reading the
 * built-in constant stays in place, because a broken number is worse than a stale one.
 */
function calibrateSystemTickFrequency(options) {
    const settings = options || {};
    const sleepNs = Number.isSafeInteger(settings.sleepNs) && settings.sleepNs > 0
        ? settings.sleepNs : TICK_CALIBRATION_SLEEP_NS;
    const samples = Number.isSafeInteger(settings.samples) && settings.samples > 0
        ? settings.samples : TICK_CALIBRATION_SAMPLES;
    const previousHz = SYSTEM_TICK_FREQUENCY_HZ;
    let shortest = 0;

    for (let sample = 0; sample < samples; sample++) {
        const start = call_rop(F_Tick);

        call_rop(F_Sleep, BigInt(sleepNs));

        const elapsed = Number(call_rop(F_Tick) - start);

        if (elapsed > 0 && (shortest === 0 || elapsed < shortest)) {
            shortest = elapsed;
        }
    }

    const hz = shortest > 0 ? shortest * 1000000000 / sleepNs : 0;
    const result = {ok: false, hz: hz, previousHz: previousHz, ticks: shortest,
        sleepNs: sleepNs, samples: samples, adopted: false};

    if (hz < TICK_CALIBRATION_MIN_HZ || hz > TICK_CALIBRATION_MAX_HZ) {
        return result;
    }

    result.ok = true;

    if (Math.abs(hz - previousHz) <= previousHz * TICK_CALIBRATION_KEEP_WITHIN) {
        return result;
    }

    SYSTEM_TICK_FREQUENCY_HZ = hz;
    result.adopted = true;

    return result;
}
