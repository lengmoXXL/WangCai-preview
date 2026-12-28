const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildSync } = require('esbuild');
const { resolve } = require('node:path');

const { outputFiles: [moduleCode] } = buildSync({
  entryPoints: [resolve(__dirname, '../csv.ts')], bundle: true, platform: 'node', format: 'cjs', write: false,
});
const loaded = { exports: {} };
new Function('require', 'module', 'exports', moduleCode.text)(require, loaded, loaded.exports);
const { parseCsv, parseTsv, serializeCsv } = loaded.exports;

test('CSV parsing keeps quotes, newlines, BOM and the file line ending', () => {
  const source = '\uFEFFname,note\r\nAlice,"a, b"\r\nBob,"line\nbreak"\r\n';
  const doc = parseCsv(source);
  assert.deepEqual(doc.rows, [['name', 'note'], ['Alice', 'a, b'], ['Bob', 'line\nbreak']]);
  assert.equal(doc.bom, true);
  assert.equal(doc.lineEnding, '\r\n');
  assert.equal(doc.trailingNewline, true);
  assert.equal(serializeCsv(doc), source);
  const lfWithCrlfCell = parseCsv('name,note\nAlice,"a\r\nb"\n');
  assert.equal(lfWithCrlfCell.lineEnding, '\n');
  assert.equal(serializeCsv(lfWithCrlfCell), 'name,note\nAlice,"a\r\nb"\n');
});

test('CSV serialization quotes fields that need it and keeps blank rows', () => {
  const doc = parseCsv('a,b\n\n1,"x""y"');
  assert.deepEqual(doc.rows, [['a', 'b'], [''], ['1', 'x"y']]);
  assert.equal(serializeCsv(doc), 'a,b\n\n1,"x""y"');
  assert.equal(serializeCsv({ ...doc, rows: [['b', 'c'], ['']], trailingNewline: false }), 'b,c\n\n');
  assert.deepEqual(parseCsv('').rows, []);
});

test('TSV parsing supports Excel tabs, quoted multiline cells and CRLF', () => {
  assert.deepEqual(parseTsv('a\tb\r\nc\td\r\n'), [['a', 'b'], ['c', 'd']]);
  assert.deepEqual(parseTsv('"a\tb"\t"line\nbreak"\n'), [['a\tb', 'line\nbreak']]);
  assert.deepEqual(parseTsv('""'), [['']]);
  assert.deepEqual(parseTsv(''), []);
});
