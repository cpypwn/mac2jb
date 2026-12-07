// Build an already normalized missing path from short components.
module.exports = function normalizedPath(prefix, length, componentLength = 32) {
  let text = prefix;
  while (text.length < length) {
    const remaining = length - text.length;
    text += remaining === 1 ? 'A' :
      '/' + 'A'.repeat(Math.min(componentLength, remaining - 1));
  }
  return text;
};
