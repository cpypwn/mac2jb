// Open a small ordered set of fsp-srv domains without returning to the host
// between GetService, SetCurrentProcess, and ConvertToDomain.  The ordering is
// deliberately identical to domain.openDomain(): complete one domain before
// beginning the next one.
const {packet} = require('../../shared/ipc.cjs');
const wire = require('../../shared/domain.cjs');
const functions = require('../../shared/sdk-functions.json');

const u64 = value => {
  const bytes = Buffer.alloc(8);

  bytes.writeBigUInt64LE(BigInt(value));

  return bytes;
};

const STATE = Object.freeze({
  status: 0x00,
  current: 0x08,
  serviceName: 0x10,
  handles: 0x20,
  roots: 0x40,
  bytes: 0x60,
});

function build(options) {
  const {sdk, code, stateBase, packetBase, count} = options;
  const state = Buffer.alloc(STATE.bytes);

  state.write('fsp-srv', STATE.serviceName, 'ascii');

  const image = Buffer.alloc(0x4000);
  const setCurrentTemplate = packet(1, u64(0), {pid: true});
  const convertTemplate = wire.control(0);
  const setCurrentTemplateAddress = packetBase;
  const setCurrentActive = packetBase + 0x1000;
  const convertTemplateAddress = packetBase + 0x2000;
  const convertActive = packetBase + 0x3000;

  setCurrentTemplate.copy(image, 0);
  convertTemplate.copy(image, 0x2000);

  const call = (name, args = [0, 0, 0, 0], label = name) => ({
    function: sdk + code[name].offset,
    args,
    name: label,
  });
  const sdkCall = (offset, args, label) => ({
    function: sdk + offset,
    args,
    name: label,
  });
  const state32 = offset => ({state32: offset});
  const copy = (destination, source, bytes, label) =>
    sdkCall(code.memcpy.offset, [destination, source, bytes, 0], label);
  const always = label => call('equal64', [1, 1, 0, 0], label);
  const blocks = {};
  const branch = (name, prefix, test, zero, nonzero, normalized = false) => {
    blocks[name] = {prefix, test, zero, nonzero,
      ...(normalized ? {normalized: true} : {})};
  };
  const jump = (name, prefix, next) =>
    branch(name, prefix, always(name + ':next'), 'failure', next, true);
  const expectZero = (name, prefix, test, next) =>
    branch(name, prefix, test, next, 'failure');
  const expectNonzero = (name, prefix, test, next) =>
    branch(name, prefix, test, 'failure', next);

  for (let index = 0; index < count; index++) {
    const prefix = 'root-' + index;
    const handle = STATE.handles + index * 4;
    const root = STATE.roots + index * 4;
    const next = index + 1 < count ? 'root-' + (index + 1) + ':service' :
      'success';

    expectZero(prefix + ':service', [
      call('store32', [stateBase + STATE.current, index + 1, 0, 0],
        prefix + ':phase'),
    ], sdkCall(functions.getService.offset,
      [stateBase + handle, stateBase + STATE.serviceName, 7, 0],
      prefix + ':service'), prefix + ':handle');
    expectNonzero(prefix + ':handle', [], call('memoryNonzero32',
      [stateBase + handle, 0, 0, 0], prefix + ':handle'),
    prefix + ':set-current-transport');
    expectZero(prefix + ':set-current-transport', [
      copy(setCurrentActive, setCurrentTemplateAddress, 0x1000,
        prefix + ':set-current-reset'),
    ], sdkCall(functions.send.offset,
      [setCurrentActive, 0x1000, state32(handle), 0],
      prefix + ':set-current-transport'), prefix + ':set-current-result');
    expectNonzero(prefix + ':set-current-result', [], call('memoryZero32',
      [setCurrentActive + 0x18, 0, 0, 0],
      prefix + ':set-current-result'), prefix + ':convert-transport');
    expectZero(prefix + ':convert-transport', [
      copy(convertActive, convertTemplateAddress, 0x1000,
        prefix + ':convert-reset'),
    ], sdkCall(functions.send.offset,
      [convertActive, 0x1000, state32(handle), 0],
      prefix + ':convert-transport'), prefix + ':convert-result');
    expectNonzero(prefix + ':convert-result', [], call('memoryZero32',
      [convertActive + 0x18, 0, 0, 0], prefix + ':convert-result'),
    prefix + ':capture-root');
    expectNonzero(prefix + ':capture-root', [
      copy(stateBase + root, convertActive + 0x20, 4,
        prefix + ':capture-root'),
    ], call('memoryNonzero32', [stateBase + root, 0, 0, 0],
      prefix + ':root'), next);
  }

  blocks.success = {calls: [
    call('store32', [stateBase + STATE.status, 1, 0, 0], 'success:status'),
    call('identity64', [1, 0, 0, 0], 'success'),
  ]};
  blocks.failure = {calls: [
    call('store32', [stateBase + STATE.status, 2, 0, 0], 'failure:status'),
    call('identity64', [0, 0, 0, 0], 'failure'),
  ]};

  return {
    program: {
      state,
      entry: 'root-0:service',
      prefix: [
        call('store32', [stateBase + STATE.status, 0, 0, 0], 'start:status'),
        call('store32', [stateBase + STATE.current, 0, 0, 0], 'start:phase'),
      ],
      blocks,
    },
    packetImage: image,
    state: STATE,
  };
}

module.exports = {build, STATE};
