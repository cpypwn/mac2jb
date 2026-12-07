// Keep capture bytes available to same-process callers without exposing them
// through JSON or changing the durable evidence format.
const bytesKey = Symbol('ns2-capture-bytes');

function attachCaptureBytes(capture, bytes) {
  capture[bytesKey] = bytes;
  return capture;
}

function captureBytes(capture) {
  return capture?.[bytesKey] || null;
}

module.exports = {attachCaptureBytes, captureBytes};
