const path = require('node:path');

function endpoint(directory, name = 'memory.sock') {
  if (process.platform === 'win32')
    return '\\\\.\\pipe\\ns2-' + path.basename(directory) + '-' +
      name.replace(/[^A-Za-z0-9]/g, '');
  return path.join(directory, name);
}

const isFileSocket = value => !value.startsWith('\\\\');

module.exports = {endpoint, isFileSocket};
