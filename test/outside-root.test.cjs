const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildSync } = require('esbuild');
const { resolve } = require('node:path');

const { outputFiles: [{ text: code }] } = buildSync({
  entryPoints: [resolve(__dirname, '../shared.ts')], bundle: true, platform: 'node', format: 'cjs', write: false,
});
const shared = { exports: {} };
new Function('require', 'module', 'exports', code)(require, shared, shared.exports);
const { outsideGatewayRoot, resolveInDirectory } = shared.exports;

test('an outside gateway root confines the opened file or its nearby directory', () => {
  for (const exact of [
    '/etc/run.sh',
    '/Users/alice/run.sh',
    '/home/alice/run.sh',
    '/Users/alice/Projects/.hidden/run.sh',
    '/Users/alice/Projects/app/.env.sh',
    '/private/tmp/run.sh',
    '/tmp/run.sh',
    '/private/var/tmp/run.sh',
    '/var/tmp/run.sh',
    '/var/folders/aa/bb/T/run.sh',
    '/private/var/folders/aa/bb/T/run.sh',
    '/private/etc/run.sh',
    '/private/var/run.sh',
    '/private/Users/alice/run.sh',
    '/users/alice/run.sh',
    '/PRIVATE/etc/run.sh',
    '/Private/var/run.sh',
    '/var/folders/aa/bb/t/run.sh',
    '/PRIVATE/var/tmp/run.sh',
  ]) assert.equal(outsideGatewayRoot(exact), exact, exact);
  assert.equal(outsideGatewayRoot('/opt/app/run.sh'), '/opt/app');
  assert.equal(outsideGatewayRoot('/private/opt/app/run.sh'), '/private/opt/app');
  assert.equal(outsideGatewayRoot('/Users/alice/Projects/app/run.sh'), '/Users/alice/Projects/app');
  assert.equal(outsideGatewayRoot('/private/Users/alice/Projects/app/run.sh'), '/private/Users/alice/Projects/app');
  assert.equal(outsideGatewayRoot('/USERS/alice/Projects/app/run.sh'), '/USERS/alice/Projects/app');
  assert.equal(outsideGatewayRoot('/var/folders/aa/bb/T/unique/deep/abs.sh'), '/var/folders/aa/bb/T/unique');
  assert.equal(outsideGatewayRoot('/private/var/folders/aa/bb/T/unique/deep/abs.sh'), '/private/var/folders/aa/bb/T/unique');
  assert.equal(outsideGatewayRoot('/tmp/unique/run.sh'), '/tmp/unique');
  assert.equal(outsideGatewayRoot('/tmp/unique/deep/run.sh'), '/tmp/unique');
  assert.equal(resolveInDirectory('/a/b', '../c/./d'), '/a/c/d');
});
