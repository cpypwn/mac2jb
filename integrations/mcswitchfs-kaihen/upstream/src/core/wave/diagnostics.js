/*
 * Wave window helpers: rejection-tracked window qualification and per-role timing
 * extraction, both consumed by the wave code that qualifies a copy window.
 *
 * Neither helper makes an asynchronous call, so neither disturbs the timing
 * between two waves. Uses ticksToUs from format.js.
 */

/*
 * ----- Window qualification with rejection tracking -----
 * Takes a { name: boolean } map and returns { ok, rejections[] }. Use it instead of
 * one giant boolean AND, so every failing check keeps its name.
 */
function checkWindow(conditions) {
    var rejections = [];
    var keys = Object.keys(conditions);
    for (var i = 0; i < keys.length; i++) {
        if (!conditions[keys[i]]) {
            rejections.push(keys[i]);
        }
    }
    return { ok: rejections.length === 0, rejections: rejections };
}

/*
 * ----- Role timing extraction -----
 * Compute each role's timing relative to the start of the trigger span.
 *
 * Returns { roleName: { relStartUs, relEndUs, durationUs } }.
 */
function extractRoleTimings(spans, trigSpan) {
    var timings = {};
    var ref = trigSpan ? trigSpan.start : 0n;
    for (var i = 0; i < spans.length; i++) {
        var s = spans[i];
        timings[s.name] = {
            relStartUs: trigSpan ? ticksToUs(s.start - ref) : 0,
            relEndUs:   trigSpan ? ticksToUs(s.end   - ref) : ticksToUs(s.end - s.start),
            durationUs: ticksToUs(s.end - s.start)
        };
    }
    return timings;
}

