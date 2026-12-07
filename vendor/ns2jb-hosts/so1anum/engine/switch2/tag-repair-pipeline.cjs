const fs = require('node:fs/promises');
const path = require('node:path');
const {a} = require('../shared/rpc.cjs');
const {save} = require('./ro/runtime.cjs');

const check = (ok, message) => {if (!ok) throw Error(message);};

async function main(args = process.argv.slice(2)) {
  check(!args.length, 'Usage: tag-repair-pipeline.cjs');
  const file = path.join(__dirname, 'tag-repair-pipeline.json');
  const record = {session: a.session, started: new Date().toISOString(),
    stages: []};

  await fs.writeFile(file, JSON.stringify(record) + '\n',
    {flag: 'wx', mode: 0o600});
  async function stage(name, action) {
    console.log('Repair: ' + name);
    const row = {name, started: new Date().toISOString(), status: 'running'};

    record.stages.push(row);
    await save(file, record);
    try {
      row.result = await action();
      row.status = 'complete';
      return row.result;
    } catch (error) {
      row.status = 'failed';
      row.error = error.stack;
      throw error;
    } finally {
      row.finished = new Date().toISOString();
      await save(file, record);
    }
  }

  try {
    const mounts = await stage('inspect-mounts', () =>
      require('./app/inspect-mounts.cjs').inspect());

    record.result = await stage('repair-tag-language', () =>
      require('./app/repair-tag-language.cjs').main(mounts));
    check(record.result.verified && record.result.backup?.verified,
      'Tag-language repair or automatic backup did not verify');
    record.verified = true;
  } catch (error) {
    record.error = error.stack;
    throw error;
  } finally {
    record.finished = new Date().toISOString();
    await save(file, record);
  }

  return {file, pipeline: record, result: record.result};
}

module.exports = {main};
if (require.main === module)
  main().catch(error => {console.error(error.stack); process.exitCode = 1;});
