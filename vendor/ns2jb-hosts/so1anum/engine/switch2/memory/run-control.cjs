// Track the one acquisition run. Stop at a checkpoint, then finish restoration.
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {EventEmitter} = require('node:events');
const {writeFileAtomic} = require('../../shared/atomic-write.cjs');

class StopRequested extends Error {
  constructor() {super('Run stopped at a checkpoint'); this.name = 'StopRequested';}
}

class RunControl {
  constructor({id, save}) {
    this.save = save;
    this.events = new EventEmitter();
    this.state = {id, pid: process.pid, mode: 'running', active: false,
      checkpoint: 'starting'};
    this.stopSignal = () => {
      if (this.state.mode !== 'running') return;
      this.state.mode = 'stopping';
      this.events.emit('stop');
    };
  }
  async start() {
    this.state.directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ns2-'));
    await fs.chmod(this.state.directory, 0o700);
    this.started = true;
    process.on('SIGINT', this.stopSignal);
    process.on('SIGTERM', this.stopSignal);
    await this.save();
  }
  async checkpoint(name) {
    this.state.active = false;
    this.state.checkpoint = name;
    await this.save();
    if (['stopping', 'closed'].includes(this.state.mode)) throw new StopRequested();
  }
  async begin(name) {
    await this.checkpoint('before ' + name);
    this.state.active = true;
    this.state.checkpoint = name;
    await this.save();
  }
  async end(name) {await this.checkpoint('after ' + name);}
  beginRequest(name) {
    this.state.active = false;
    this.state.checkpoint = 'before ' + name;
    if (['stopping', 'closed'].includes(this.state.mode)) throw new StopRequested();
    this.state.active = true;
    this.state.checkpoint = name;
  }
  endRequest(name) {
    this.state.active = false;
    this.state.checkpoint = 'after ' + name;
    if (['stopping', 'closed'].includes(this.state.mode)) throw new StopRequested();
  }
  retire() {this.state.mode = 'retiring';}
  async close() {
    process.off('SIGINT', this.stopSignal);
    process.off('SIGTERM', this.stopSignal);
    this.state.active = false;
    this.state.mode = 'closed';
    if (this.started) await fs.rmdir(this.state.directory);
    this.started = false;
  }
}

function reportWriter(file, snapshot) {
  let queue = Promise.resolve();
  return () => {
    const bytes = JSON.stringify(snapshot(),
      (_, value) => typeof value === 'bigint' ? value.toString() : value) + '\n';
    queue = queue.catch(() => {}).then(async () => {
      await writeFileAtomic(file, bytes);
    });
    return queue;
  };
}

module.exports = {RunControl, StopRequested, reportWriter};
