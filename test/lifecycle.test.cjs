const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildSync } = require('esbuild');
const { resolve } = require('node:path');
const { activate } = require('../main.cjs');

const { outputFiles: [renderer] } = buildSync({
  entryPoints: [resolve(__dirname, '../ui.tsx')], bundle: true, platform: 'node', format: 'cjs', write: false,
  external: ['react-dom/client'], loader: { '.css': 'empty' },
});

const file = (path, host = 'one') => ({ type: 'file', path, machine: { id: 'remote', host } });
const settled = () => new Promise(setImmediate);
// A watched change waits out the burst a save makes before it is read.
const quiet = async (watch) => { watch.change(); await new Promise(resolve => setTimeout(resolve, 120)); await settled(); };

const preview = (t, { watchReady } = {}) => {
  const handlers = new Map(), global = new Map(), windowTopics = new Map(), topics = new Map(), tabs = new Map();
  const reads = [], watches = [], stats = [], notices = [], clicks = [];
  const main = activate({
    ui: {
      handle(name, fn) { handlers.set(name, fn); return () => handlers.delete(name); },
      publish(name, data) { topics.get(name)?.(data); },
    },
    async connect(machine) {
      const connection = { disconnects: 0 };
      return {
        disconnect() { connection.disconnects++; },
        fs: {
          async watch(path, _options, change) {
            const watch = { change, closed: false, connection };
            watches.push(watch);
            await watchReady;
            return () => { watch.closed = true; };
          },
          async stat(path) {
            const response = Promise.withResolvers();
            stats.push({ path, response });
            return response.promise;
          },
        },
        subprocess: { async exec(_name, [from]) {
          const response = Promise.withResolvers();
          reads.push({ machine, path: from.slice(3), response });
          return response.promise;
        } },
      };
    },
  });
  const module = { exports: {} };
  new Function('require', 'module', 'exports', renderer.text)(name => name === 'react-dom/client' ? {
    createRoot: (tab) => ({ render: ({ props }) => { tab.renders = (tab.renders ?? 0) + 1; tab.props = { ...props, shown: { ...props.shown } }; }, unmount() {} }),
  } : require(name), module, module.exports);
  const context = {
    ui: {
      subscribe(name, fn) { topics.set(name, fn); return () => topics.delete(name); },
      request(name, data) { return handlers.get(name)(data); },
    },
    global: {
      subscribe(name, fn) { global.set(name, fn); return () => global.delete(name); },
      async publish() {},
    },
    window: {
      subscribe(name, fn) { windowTopics.set(name, fn); return () => windowTopics.delete(name); },
      async publish(name, data) { if (name === 'onclick') clicks.push(data); },
    },
    host: {
      config: {},
      tabs(options) {
        const tab = {};
        const { dispose } = options.mount(tab);
        tab.close = () => { tabs.delete(options.workspaceId); dispose(); };
        tabs.set(options.workspaceId, tab);
      },
    },
    notify: { error: (error) => notices.push(error) },
  };
  const stop = module.exports.mount({}, context);
  t.after(async () => {
    for (const tab of tabs.values()) tab.close();
    await stop?.();
    await main();
  });
  return {
    reads, watches, stats, notices, clicks,
    open(workspaceId) {
      global.get('workspace:active')({ workspaceId });
      module.exports.open(context);
      return tabs.get(workspaceId);
    },
    send: (file) => windowTopics.get('preview:open')(file),
    finish(index, text) { reads[index].response.resolve({ code: 0, stdout: Buffer.from(text) }); },
  };
};

test('a second refresh cannot be overwritten by the first read of the same file', async (t) => {
  const app = preview(t);
  const tab = app.open('workspace');
  app.send(file('/notes.md'));
  await settled();
  await quiet(app.watches[0]);
  app.finish(1, 'new');
  await settled();
  app.finish(0, 'old');
  await settled();
  assert.equal(tab.props.shown.content, 'new');
});

test('returning to a file still loading starts a new read, and closing drops late failures', async (t) => {
  const app = preview(t);
  const tab = app.open('workspace');
  app.send(file('/first.md'));
  await settled();
  app.send(file('/second.md'));
  await settled();
  tab.props.back();
  await settled();
  app.finish(2, 'new first');
  await settled();
  app.finish(0, 'old first');
  await settled();
  assert.equal(tab.props.shown.content, 'new first');

  await quiet(app.watches.at(-1));
  tab.close();
  app.reads.at(-1).response.reject(new Error('disconnected'));
  await settled();
  assert.deepEqual(app.notices, []);
  assert.ok(app.watches.every(watch => watch.closed));
});

test('a watch is scoped to the file and tab that requested it', async (t) => {
  const app = preview(t);
  app.open('first');
  app.send(file('/notes.md', 'one'));
  await settled();
  app.open('second');
  app.send(file('/notes.md', 'two'));
  await settled();
  await quiet(app.watches[0]);
  assert.deepEqual(app.reads.map(read => read.machine.host), ['one', 'two', 'two', 'one']);

  app.send(file('/other.md', 'two'));
  await settled();
  await quiet(app.watches[1]);
  assert.equal(app.reads.length, 6);
  assert.ok(app.reads.slice(4).every(read => read.machine.host === 'two'));
});

test('closing a preview releases a watch still connecting and discards a pending link lookup', async (t) => {
  const watch = Promise.withResolvers();
  const app = preview(t, { watchReady: watch.promise });
  const tab = app.open('workspace');
  app.send(file('/notes.md'));
  await settled();
  app.finish(0, '[directory](folder/)');
  await settled();
  tab.props.follow('folder/');
  await settled();
  assert.equal(app.stats[0].path, '/folder');
  tab.close();
  app.watches[0].change();
  watch.resolve();
  app.stats[0].response.resolve({ isDirectory: true });
  await settled();
  assert.deepEqual(app.clicks, []);
  assert.equal(app.reads.length, 1);
  assert.equal(app.watches[0].closed, true);
  assert.equal(app.watches[0].connection.disconnects, 1);
});

test('a file that changes while its watch connects is read again once the watch is ready', async (t) => {
  const watch = Promise.withResolvers();
  const app = preview(t, { watchReady: watch.promise });
  const tab = app.open('workspace');
  app.send(file('/notes.md'));
  await settled();
  app.finish(0, '# Before watch');
  await settled();
  assert.equal(tab.props.shown.content, '# Before watch');
  watch.resolve();
  await new Promise(resolve => setTimeout(resolve, 120));
  await settled();
  assert.equal(app.reads.length, 2);
  app.finish(1, '# After watch');
  await settled();
  assert.equal(tab.props.shown.content, '# After watch');
});

test('a watch catch-up does not repeat the same read failure', async (t) => {
  const watch = Promise.withResolvers();
  const app = preview(t, { watchReady: watch.promise });
  const tab = app.open('workspace');
  app.send(file('/missing.md'));
  await settled();
  app.reads[0].response.reject(new Error('missing file'));
  await settled();
  assert.deepEqual(app.notices, ['missing file']);
  watch.resolve();
  await new Promise(resolve => setTimeout(resolve, 120));
  await settled();
  assert.equal(app.reads.length, 2);
  app.reads[1].response.reject(new Error('missing file'));
  await settled();
  assert.deepEqual(app.notices, ['missing file']);
  app.watches[0].change();
  await new Promise(resolve => setTimeout(resolve, 120));
  await settled();
  assert.equal(app.reads.length, 3);
  app.finish(2, '# Recovered');
  await settled();
  assert.equal(tab.props.shown.content, '# Recovered');
  assert.equal(tab.props.shown.failed, undefined);
  assert.deepEqual(app.notices, ['missing file']);
});

test('a burst of changes is read once, and unchanged content leaves the page as it was', async (t) => {
  const app = preview(t);
  const tab = app.open('workspace');
  app.send(file('/notes.md'));
  await settled();
  app.finish(0, '# Same');
  await settled();
  const painted = tab.renders;
  app.watches[0].change();
  app.watches[0].change();
  await new Promise(resolve => setTimeout(resolve, 120));
  await settled();
  assert.equal(app.reads.length, 2);
  app.finish(1, '# Same');
  await settled();
  assert.equal(tab.renders, painted);
});

test('the reload button retries a failed read and clears the failure while it runs', async (t) => {
  const app = preview(t);
  const tab = app.open('workspace');
  app.send(file('/notes.md'));
  await settled();
  app.reads[0].response.reject(new Error('missing file'));
  await settled();
  assert.equal(tab.props.shown.failed, true);
  tab.props.reload();
  await settled();
  assert.equal(tab.props.shown.failed, undefined);
  assert.equal(tab.props.shown.content, undefined);
  app.finish(1, '# Reloaded');
  await settled();
  assert.equal(tab.props.shown.content, '# Reloaded');
  assert.equal(tab.props.shown.failed, undefined);
  assert.deepEqual(app.notices, ['missing file']);
});
