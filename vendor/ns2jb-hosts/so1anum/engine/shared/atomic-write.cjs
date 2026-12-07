const fs = require('node:fs/promises');

const RETRYABLE = new Set(['EPERM', 'EBUSY', 'EACCES']);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function retry(operation) {
  for (let attempt = 0; ; attempt++) {
    try {return await operation();}
    catch (error) {
      if (!RETRYABLE.has(error.code) || attempt === 4) throw error;
      await delay(40 * (attempt + 1));
    }
  }
}

async function writeFileAtomic(file, bytes, options = {mode: 0o600}) {
  const temporary = file + '.' + process.pid + '.tmp';
  await retry(() => fs.writeFile(temporary, bytes, options));
  try {
    await retry(() => fs.rename(temporary, file));
  } catch (error) {
    if (process.platform !== 'win32' || !RETRYABLE.has(error.code)) throw error;
    try {await retry(() => fs.writeFile(file, bytes, options));}
    finally {await fs.rm(temporary, {force: true});}
  }
}

module.exports = {writeFileAtomic};
