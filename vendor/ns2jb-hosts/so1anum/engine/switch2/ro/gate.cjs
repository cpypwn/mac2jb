// Native request gating. The wait word is distinct from the receive handle.
const check = (ok, message) => { if (!ok) throw Error(message); };
const u32 = n => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const pointer = (b, o) => Number(b.readBigUInt64LE(o));

class Gate {
  constructor(memory, row, waiters, serverCopy, event = null) {
    this.memory = memory;
    this.row = row;
    this.vptr = pointer(Buffer.from(row.raw, 'hex'), 0);
    check(event?.sourceHandle && event?.read && event?.write,
      'The Loader gate requires a verified native event');
    this.event = event;
    this.park = event.sourceHandle;
    this.waiters = waiters;
    check(waiters.length === 7 && waiters.every((address, i) => address === waiters[0] + i * 0x110),
      'Expected the verified contiguous native waiter array');
    this.serverCopy = serverCopy;
  }

  parseSession(b, parked = true) {
    check(pointer(b, 0) === this.vptr && pointer(b, 0x70) === this.row.domain &&
      pointer(b, 0x78) === this.row.metadata && b.readUInt32LE(0x48) === this.row.receive &&
      pointer(b, 0x60) === this.row.request && pointer(b, 0x68) === 0x100,
    'The bound server session changed');
    check(b.readUInt32LE(0x30) === (parked ? this.park : this.row.wait), 'The wait word changed');
    return {parent: pointer(b, 0x28), state: b.readUInt32LE(0x40),
      receiveResult: b.readUInt32LE(0x44), raw: b.toString('hex')};
  }

  async inspect(parked = true) {
    return this.parseSession(await this.memory.read(this.row.address, 0x88), parked);
  }

  parseSelections(bytes) {
    return this.waiters.map((_, i) => pointer(bytes, i * 0x110));
  }

  async observeReceipt(parked = true) {
    const waiterStart = this.waiters[0] + 0x10;
    const start = Math.min(waiterStart, this.row.address);
    const end = Math.max(this.waiters.at(-1) + 0x20, this.row.address + 0x88);
    check(end - start <= 0x4000,
      'Waiter and session receipt snapshot is not locally contiguous');
    const [snapshot, headerBytes] = await this.memory.readMany([
      {address: start, length: end - start},
      {address: this.row.request, length: 4},
    ]);
    const waiterBytes = snapshot.subarray(waiterStart - start,
      waiterStart - start + 6 * 0x110 + 8);
    const sessionBytes = snapshot.subarray(this.row.address - start,
      this.row.address - start + 0x88);
    const session = this.parseSession(sessionBytes, parked);
    if (!this.waiters.includes(session.parent)) {
      return {selected: this.parseSelections(waiterBytes), session,
        epoch: null, header: headerBytes.readUInt32LE()};
    }
    const epochOffset = session.parent + 0x18 - start;
    return {selected: this.parseSelections(waiterBytes), session,
      epoch: snapshot.readBigUInt64LE(epochOffset).toString(),
      header: headerBytes.readUInt32LE()};
  }

  async parkSession() {
    const started = process.hrtime.bigint();
    const timing = this.parkTiming = {};
    const mark = name => {timing[name] = Number(process.hrtime.bigint() - started) / 1e6;};
    const before = await this.observeReceipt(false);
    mark('inspectedBeforeMs');
    check(before.session.state === 1 && before.epoch !== null &&
      this.waiters.includes(before.session.parent) &&
      !before.selected.includes(this.row.address) && !await this.pending(),
    'Session is not idle on a known native waiter');
    const cleared = await this.memory.request({command: 'root-native-event-clear',
      handle: this.event.read});
    check(cleared.result === 0 || cleared.result === 0xfa01,
      'Loader gate event did not start clear');
    await this.memory.write(this.row.address + 0x30, u32(this.row.wait), u32(this.park));
    mark('waitSwappedMs');
    this.parked = true;
    // Do not cancel the owning worker here. A cancellation with no selected
    // holder may re-enter WaitSynchronization with its old stack-local handle
    // array. The request worker accepts either that natural first receipt or a
    // still-pending request delivered through the event.
    this.arming = {mode: 'adaptive-first-receipt',
      before: {parent: before.session.parent, epoch: before.epoch}};
    mark('readyMs');
    return before.session;
  }

  async pending() {
    const reply = await this.memory.request({command: 'root-native-wait-zero', handle: this.serverCopy});
    check(reply.result === 0 || reply.result === 0xea01, 'Server readiness check failed');
    return reply.result === 0;
  }

  async settle(header, attempts = 30) {
    const observations = [];
    for (let attempt = 1; attempt <= attempts; attempt++) {
      const receipt = await this.observeReceipt();
      const observation = {attempt, header: receipt.header,
        parent: receipt.session.parent, state: receipt.session.state,
        receiveResult: receipt.session.receiveResult,
        selected: receipt.selected};
      observations.push(observation);
      if (receipt.header === header && receipt.session.state === 1 &&
          this.waiters.includes(receipt.session.parent) &&
          !receipt.selected.includes(this.row.address)) {
        return {settled: true, ...observation, observations};
      }
      await new Promise(resolve => setTimeout(resolve, 1));
    }
    throw Error('Final Loader receipt did not settle: ' +
      JSON.stringify(observations.at(-1)));
  }

  async restore() {
    if (!this.parked) return;
    const before = await this.observeReceipt();
    check(before.session.state === 1 && before.epoch !== null &&
      this.waiters.includes(before.session.parent) &&
      !before.selected.includes(this.row.address),
    'Cannot restore an unsettled Loader session');
    const pendingBefore = await this.pending();
    const originalHeader = u32(before.header);

    // Loader normally has its next synchronous request queued by the time the
    // gate finishes. Mark the idle receive buffer before restoring the real
    // wait word. A queued receipt replaces this marker; an empty event receipt
    // leaves it intact and reports ResultSessionClosed/3. Either outcome proves
    // that the old event snapshot returned through Receive before WaitAny was
    // rebuilt from the restored word.
    await this.memory.write(this.row.request, originalHeader, u32(0xffffffff));
    const cleared = await this.memory.request({command: 'root-native-event-clear',
      handle: this.event.read});
    check(cleared.result === 0 || cleared.result === 0xfa01,
      'Loader gate event did not clear before restoration');
    await this.memory.write(this.row.address + 0x30, u32(this.park), u32(this.row.wait));
    // The worker's current kernel snapshot still names the event. Pulse it
    // without cancellation so an empty Receive returns naturally and the next
    // WaitAny entry reconstructs its handle array from the restored wait word.
    for (let attempt = 1; attempt <= 30; attempt++) {
      const pulse = await this.memory.request({command: 'root-native-event-pulse',
        write: this.event.write, read: this.event.read});
      check(pulse.signalResult === 0 && pulse.clearResult === 0,
        'Loader restoration event pulse failed');
      for (let poll = 0; poll < 5; poll++) {
        const after = await this.observeReceipt(false);
        const received = after.header !== 0xffffffff;
        const empty = after.header === 0xffffffff &&
          after.session.receiveResult === 3;
        const rebuilt = after.session.state === 1 && after.epoch !== null &&
          this.waiters.includes(after.session.parent) &&
          !after.selected.includes(this.row.address) &&
          (after.session.parent !== before.session.parent ||
            after.epoch !== before.epoch) && (received || empty);

        if (rebuilt) {
          if (empty)
            await this.memory.write(this.row.request,
              u32(0xffffffff), originalHeader);
          const pendingAfter = await this.pending();

          this.parked = false;
          this.restoration = {event: true, waitRestored: true,
            attempts: attempt, polls: poll + 1,
            receipt: received ? 'queued' : 'empty',
            pendingBefore, pendingAfter,
            before: {parent: before.session.parent, epoch: before.epoch},
            after: {parent: after.session.parent, epoch: after.epoch,
              receiveResult: after.session.receiveResult,
              header: after.header}};
          return;
        }
        await new Promise(resolve => setTimeout(resolve, 1));
      }
    }
    throw Error('Restored Loader session did not rebuild its native wait array');
  }
}

module.exports = {Gate};
