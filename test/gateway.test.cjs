const { test } = require('node:test');
const assert = require('node:assert/strict');
const { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { spawn: spawnChild, execFile } = require('node:child_process');
const http = require('node:http');
const { brotliCompressSync, deflateSync, gzipSync } = require('node:zlib');
const { activate } = require('../main.cjs');

const script = (path, text) => {
  writeFileSync(path, text);
  chmodSync(path, 0o755);
};

const createHost = (hooks = {}) => {
  const handlers = new Map();
  const children = new Map();
  const written = [];
  const closed = [];
  const execCalls = [];
  const disconnect = { count: 0 };
  const connection = {
    disconnect() { disconnect.count += 1; },
    fs: {
      async readFile(path) {
        return hooks.readFile ? hooks.readFile(path, () => readFileSync(path)) : readFileSync(path);
      },
      async writeFile(path, data) {
        written.push(path);
        if (hooks.writeFile) await hooks.writeFile(path, data);
        else writeFileSync(path, data);
      },
      async stat(path) {
        const real = () => {
          try { return { isDirectory: statSync(path).isDirectory() }; }
          catch { return null; }
        };
        return hooks.stat ? hooks.stat(path, real) : real();
      },
      async watch() { return () => {}; },
    },
    subprocess: {
      async spawn(program, args, options) {
        if (hooks.spawn) await hooks.spawn(program, args, options);
        const child = spawnChild(program, args, {
          cwd: options.cwd,
          env: { ...process.env, ...(options.env ?? {}) },
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        const id = `proc-${children.size + 1}`;
        const readers = new Set();
        const exits = new Set();
        const queued = [];
        let seq = 0;
        let exited = false;
        let exitCode;
        const send = (stream, data) => {
          const event = { data: new Uint8Array(data), seq: ++seq, stream };
          if (readers.size === 0) queued.push(event);
          else for (const reader of readers) reader(event);
        };
        child.stdout.on('data', (data) => send('stdout', data));
        child.stderr.on('data', (data) => send('stderr', data));
        child.on('close', (code, signal) => {
          exited = true;
          exitCode = code ?? 128 + (signal ? 1 : 0);
          for (const callback of exits) callback(exitCode);
          exits.clear();
        });
        const handle = {
          id,
          child,
          write(data) {
            return new Promise((resolve, reject) => {
              if (exited) { reject(new Error('Process has exited')); return; }
              child.stdin.write(Buffer.from(data), (error) => error ? reject(error) : resolve());
            });
          },
          onData(reader) {
            readers.add(reader);
            while (queued.length > 0) reader(queued.shift());
            return () => readers.delete(reader);
          },
          onExit(callback) {
            if (exited) { callback(exitCode); return () => {}; }
            exits.add(callback);
            return () => exits.delete(callback);
          },
        };
        children.set(id, handle);
        return { id, pid: child.pid, exit_code: null };
      },
      async attach(id) {
        const handle = children.get(id);
        if (!handle) throw new Error('No process');
        return handle;
      },
      async close(id) {
        const handle = children.get(id);
        if (!handle) return;
        children.delete(id);
        const running = !handle.child.killed && handle.child.exitCode === null;
        closed.push({ id, running });
        if (running) handle.child.kill('SIGKILL');
      },
      exec(program, args, options) {
        execCalls.push({ program, args });
        const real = () => new Promise((resolve, reject) => {
          execFile(program, args, { cwd: options?.cwd, env: { ...process.env, ...(options?.env ?? {}) } }, (error, stdout, stderr) => {
            if (error && typeof error.code !== 'number') { reject(error); return; }
            resolve({
              code: typeof error?.code === 'number' ? error.code : 0,
              stdout: Buffer.from(stdout), stderr: Buffer.from(stderr),
            });
          });
        });
        return hooks.exec ? hooks.exec(program, args, options, real) : real();
      },
    },
  };
  const main = activate({
    ui: {
      handle(name, handler) { handlers.set(name, handler); return () => handlers.delete(name); },
      publish() {},
    },
    async connect() { return connection; },
    log: { warn() {}, info() {}, error() {} },
    request: async () => undefined,
  });
  return {
    handlers,
    main,
    disconnect,
    written,
    closed,
    execCalls,
    session(params) { return handlers.get('cgi-session')(params); },
  };
};

const request = (port, token, path, { method = 'GET', headers = {}, body, destination = 'iframe' } = {}) => new Promise((resolve, reject) => {
  const req = http.request({
    host: '127.0.0.1', port, path, method,
    headers: {
      host: `${token}.localhost:${port}`,
      'sec-fetch-dest': destination,
      ...headers,
    },
  }, (response) => {
    const chunks = [];
    const times = [];
    response.on('data', (chunk) => { chunks.push(chunk); times.push(Date.now()); });
    response.on('end', () => resolve({
      status: response.statusCode,
      headers: response.headers,
      body: Buffer.concat(chunks),
      text: Buffer.concat(chunks).toString('utf8'),
      times,
    }));
  });
  req.on('error', reject);
  if (body !== undefined) req.write(body);
  req.end();
});

test('one loopback gateway serves isolated sessions, CGI env, root paths, static files and POST stdin', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'wangcai-gateway-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const first = join(home, 'first');
  const second = join(home, 'second');
  mkdirSync(join(first, 'assets'), { recursive: true });
  mkdirSync(join(first, '@abs'), { recursive: true });
  mkdirSync(join(first, 'dir'), { recursive: true });
  mkdirSync(join(first, 'dir.sh'), { recursive: true });
  mkdirSync(join(second, 'assets'), { recursive: true });
  writeFileSync(join(first, 'assets/data.txt'), 'first-data');
  writeFileSync(join(second, 'assets/data.txt'), 'second-data');
  writeFileSync(join(first, 'a&b.png'), 'entity-data');
  writeFileSync(join(first, 'global-page.html'), `<!doctype html><html><head></head><body><img src="file://${join(second, 'assets/data.txt')}"></body></html>`);
  const envScript = [
    '#!/bin/sh',
    "printf 'Content-Type: text/plain; charset=utf-8\\n\\n'",
    "printf '%s|%s|%s|%s|%s' \"$SCRIPT_NAME\" \"$SCRIPT_FILENAME\" \"$DOCUMENT_ROOT\" \"$CGI_GLOBAL_PREFIX\" \"$QUERY_STRING\"",
    '',
  ].join('\n');
  script(join(first, 'global-env.sh'), envScript);
  script(join(second, 'global-env.sh'), envScript);
  writeFileSync(join(first, 'quote\'file.txt'), 'quote-data');
  writeFileSync(join(first, 'literal&amp;.txt'), 'literal-entity-data');
  writeFileSync(join(first, 'a,b.png'), 'comma-data');
  writeFileSync(join(first, '@abs/data.txt'), 'workspace-at-abs');
  writeFileSync(join(first, 'base.html'), '<!doctype html><html><head><base href="https://example.com/base/"></head><body><h1>Base page</h1></body></html>');
  writeFileSync(join(first, 'tricky-head.html'), '<!doctype html><html><!-- <head> --><script>var text = "<head>";</script><template><head>inside</head></template><head><title>Real head</title></head><body><h1>Tricky head</h1></body></html>');
  writeFileSync(join(first, 'early-script.html'), '<script>var early = true;</script><!doctype html><html><head><title>Early</title></head><body><h1>Early</h1></body></html>');
  writeFileSync(join(first, 'dir/index.html'), '<!doctype html><h1>Directory index</h1><link rel="stylesheet" href="site.css">');
  writeFileSync(join(first, 'dir/site.css'), 'body { background: url(file://assets/data.txt); }');
  writeFileSync(join(first, 'dir.sh/asset.txt'), 'directory-script-fallback');
  writeFileSync(join(second, 'assets/data.txt'), 'second-data');
  writeFileSync(join(first, 'page.html'), '<!doctype html><html><head><title>Static </body> title</title><style>.x { background: url(file://literal&amp;.txt); } @import "file://assets/data.txt";</style></head><body><h1>Static</h1><script>const closing = "</body>";</script><textarea>raw </body> text</textarea><div id="safe" style=\'color:red" onmouseover="bad()\'><span style=\'font-family:"Menlo"\'>x</span></div><img src="file://assets/data.txt"><img id="entity" src="file://a&amp;b.png"><img id="quote" src="file://quote\'file.txt"><img id="scheme" src="&#102;ile://assets/data.txt"><img id="space" src=" &#32;file://assets/data.txt"><img id="surrogate" src="file://&#xD800;.png"><img id="suffix" src="file://assets/data.txt?x=1#frag"><img id="srcset" srcset="data:image/png;base64,AAA 1x, file://a,b.png 2x"><a href="file://assets/data.txt">local</a></body></html>');
  writeFileSync(join(first, 'transform.html'), '<!doctype html><html><head><style>/* " comment */ .quoted::before { content: "a\\"b"; } .after { background: url(file://assets/data.txt); } .escaped-url { background: u\\72l(file://assets/data.txt); } .imported { background-image: image-set("file://assets/data.txt" 1x); } @import \'file://assets/data.txt\'; .escaped { background: url(file\\:\\/\\/assets\\/data.txt); } .injected { background: url(file://assets/data.txt?x=\\3c /style><script src=//evil></script>); }</style></head><body><img id="unquoted" src=file://assets/data.txt?x=1&#32;onerror=alert(1)><img id="trailing" src=file://assets/data.txt?dir=/><img/src="file://assets/data.txt" id="slash-attr"><img id="named-colon" src="file&colon;//assets/data.txt"><img id="numeric-nosemi" src="&#102ile://assets/data.txt"><img id="semi" src="file://assets/data.txt?x=1&semi;y=2"><img id="upper" src="file&Colon;//assets/data.txt"></body></html>');
  script(join(first, '@abs/script.sh'), [
    '#!/bin/sh',
    "printf 'Content-Type: text/plain; charset=utf-8\\n\\n'",
    "printf '%s' \"$SCRIPT_NAME\"",
    '',
  ].join('\n'));
  script(join(first, 'markdown.sh'), [
    '#!/bin/sh',
    "printf 'Content-Type: text/markdown; charset=utf-8\\n\\n'",
    "printf '# Title\\n\\n[x](next?x=1&y=2) ![pic](file://assets/data.txt) [local](file://assets/data.txt) [bad](javascript:alert(1)) [mixed](JaVaScRiPt:alert(2)) [ctrl](\\001javascript:alert(3)) [stars](next?star=*em*) `[code](next)` ![ent](file://literal&amp;amp;.txt)'",
    '',
  ].join('\n'));
  script(join(first, 'info.sh'), [
    '#!/bin/sh',
    "printf 'Content-Type: text/plain; charset=utf-8\\n\\n'",
    'printf \'%s|%s|%s|%s|%s\' "$REQUEST_METHOD" "$QUERY_STRING" "$SCRIPT_NAME" "$PATH_INFO" "$HTTP_X_TEST"',
    '',
  ].join('\n'));
  script(join(first, 'redirect.sh'), [
    '#!/bin/sh',
    "printf 'Status: 201 Created\\nLocation: /assets/data.txt\\nX-Custom: yes\\nContent-Type: text/plain\\n\\ncreated'",
    '',
  ].join('\n'));
  script(join(first, 'echo.sh'), [
    '#!/bin/sh',
    "printf 'Content-Type: text/html; charset=utf-8\\n\\n'",
    'printf \'<p id="method">%s</p><p id="body">%s</p>\' "$REQUEST_METHOD" "$(cat)"',
    '',
  ].join('\n'));
  script(join(first, 'fail.sh'), '#!/bin/sh\necho gateway-boom >&2\nexit 3\n');
  script(join(first, 'bad-header.sh'), [
    '#!/bin/sh',
    "printf 'Content-Type: text/event-stream\\nX-Bad: a\\001b\\n\\ndata: x\\n\\n'",
    '',
  ].join('\n'));
  script(join(first, 'utf8-header.sh'), [
    '#!/bin/sh',
    "printf 'Content-Type: text/plain\\nX-Name: caf\\303\\251\\302\\240\\n\\nok'",
    '',
  ].join('\n'));
  script(join(first, 'latin1.sh'), [
    '#!/bin/sh',
    "printf 'Content-Type: text/html; charset=iso-8859-1\\n\\n'",
    "printf '<h1>caf\\351</h1>'",
    '',
  ].join('\n'));
  script(join(first, 'encoded.sh'), [
    '#!/bin/sh',
    "printf 'Content-Type: text/html; charset=utf-8\\nContent-Encoding: br\\n\\nraw-encoded'",
    '',
  ].join('\n'));
  const compressedHtml = '<h1>Decoded compressed</h1>';
  writeFileSync(join(first, 'gzip.bin'), gzipSync(compressedHtml));
  writeFileSync(join(first, 'br.bin'), brotliCompressSync(compressedHtml));
  writeFileSync(join(first, 'deflate.bin'), deflateSync(compressedHtml));
  writeFileSync(join(first, 'dup.bin'), deflateSync(gzipSync(compressedHtml)));
  writeFileSync(join(first, 'bomb.bin'), gzipSync(Buffer.alloc(65 * 1024 * 1024)));
  script(join(first, 'gzip-doc.sh'), [
    '#!/bin/sh',
    "printf 'Content-Type: text/html; charset=utf-8\\nContent-Encoding: gzip\\n\\n'",
    'cat "$PWD/gzip.bin"',
    '',
  ].join('\n'));
  script(join(first, 'br-doc.sh'), [
    '#!/bin/sh',
    "printf 'Content-Type: text/html; charset=utf-8\\nContent-Encoding: br\\n\\n'",
    'cat "$PWD/br.bin"',
    '',
  ].join('\n'));
  script(join(first, 'deflate-doc.sh'), [
    '#!/bin/sh',
    "printf 'Content-Type: text/html; charset=utf-8\\nContent-Encoding: deflate\\n\\n'",
    'cat "$PWD/deflate.bin"',
    '',
  ].join('\n'));
  script(join(first, 'dup-encoding.sh'), [
    '#!/bin/sh',
    "printf 'Content-Type: text/html; charset=utf-8\\nContent-Encoding: gzip\\nContent-Encoding: deflate\\n\\n'",
    'cat "$PWD/dup.bin"',
    '',
  ].join('\n'));
  script(join(first, 'bomb-doc.sh'), [
    '#!/bin/sh',
    "printf 'Content-Type: text/html; charset=utf-8\\nContent-Encoding: gzip\\n\\n'",
    'cat "$PWD/bomb.bin"',
    '',
  ].join('\n'));
  script(join(first, 'huge-header.sh'), [
    '#!/bin/sh',
    "printf 'Content-Type: text/plain\\nX-Large: '",
    'i=0',
    'while [ "$i" -lt 70000 ]; do printf x; i=$((i+1)); done',
    "printf '\\n\\nbody'",
    '',
  ].join('\n'));
  script(join(first, 'mixed-header.sh'), [
    '#!/bin/sh',
    "printf 'Content-Type: text/plain\\r\\n\\nmixed-a'",
    '',
  ].join('\n'));
  script(join(first, 'mixed-header2.sh'), [
    '#!/bin/sh',
    "printf 'Content-Type: text/plain\\n\\r\\nmixed-b'",
    '',
  ].join('\n'));
  script(join(first, 'chain-a.sh'), [
    '#!/bin/sh',
    "printf 'Status: 302 Found\\nLocation: /chain-b.sh\\n\\n'",
    '',
  ].join('\n'));
  script(join(first, 'chain-b.sh'), [
    '#!/bin/sh',
    "printf 'Status: 307 Temporary Redirect\\nLocation: /chain-final.sh\\n\\n'",
    '',
  ].join('\n'));
  script(join(first, 'chain-final.sh'), [
    '#!/bin/sh',
    "printf 'Content-Type: text/html; charset=utf-8\\n\\n<h1>Chain final</h1>'",
    '',
  ].join('\n'));
  script(join(first, 'fast-307.sh'), [
    '#!/bin/sh',
    "printf 'Status: 307 Temporary Redirect\\nLocation: /assets/data.txt?independent=1\\n\\n'",
    '',
  ].join('\n'));
  script(join(first, 'same-redirect.sh'), [
    '#!/bin/sh',
    'count=0',
    'if [ -f "$PWD/same.count" ]; then count=$(cat "$PWD/same.count"); fi',
    'count=$((count + 1))',
    'printf "%s" "$count" > "$PWD/same.count"',
    'if [ "$count" -lt 2 ]; then',
    "  printf 'Status: 302 Found\\nLocation: /same-redirect.sh\\n\\n'",
    'else',
    "  printf 'Content-Type: text/html; charset=utf-8\\n\\n<h1>Same after</h1>'",
    'fi',
    '',
  ].join('\n'));
  script(join(first, 'app.sh'), [
    '#!/bin/sh',
    "printf 'Content-Type: text/plain\\n\\n'",
    "printf '%s|%s' \"$SCRIPT_NAME\" \"$PATH_INFO\"",
    '',
  ].join('\n'));
  script(join(first, 'stream.sh'), [
    '#!/bin/sh',
    "printf 'Content-Type: text/event-stream\\n\\n'",
    "printf 'data: one\\n\\n'",
    'sleep 0.5',
    "printf 'data: two\\n\\n'",
    '',
  ].join('\n'));
  const host = createHost();
  const sessionHandler = host.handlers.get('cgi-session');
  const machine = { id: 'remote', name: '远端' };
  const a = await host.session({ machine, cwd: first, root: first });
  const b = await host.session({ machine, cwd: second, root: second });
  const again = await host.session({ machine, cwd: first, root: first });
  assert.equal(a.origin, again.origin);
  const sameRootOtherWorkspace = await host.session({ machine, cwd: first, root: first, workspace: 'other-workspace' });
  assert.equal(new URL(sameRootOtherWorkspace.origin).port, new URL(a.origin).port);
  assert.notEqual(sameRootOtherWorkspace.origin, a.origin);
  const auth = new URL(a.origin);
  const bAuth = new URL(b.origin);
  const port = Number(auth.port);
  assert.equal(auth.port, bAuth.port);
  assert.notEqual(auth.hostname, bAuth.hostname);

  const fileRootSession = await host.session({ machine, cwd: first, root: join(first, 'info.sh') });
  const fileRootAuth = new URL(fileRootSession.origin);
  const fileRoot = await request(Number(fileRootAuth.port), fileRootAuth.hostname.split('.')[0], '/', { destination: 'iframe' });
  assert.match(fileRoot.text, /GET\|\|\/\|\|/);
  const fileRootSibling = await request(Number(fileRootAuth.port), fileRootAuth.hostname.split('.')[0], '/sibling.txt', { destination: 'fetch' });
  assert.equal(fileRootSibling.status, 404);
  const rootA = await request(port, auth.hostname.split('.')[0], '/assets/data.txt', { destination: 'fetch' });
  assert.equal(rootA.status, 200);
  assert.equal(rootA.text, 'first-data');
  const rootB = await request(port, bAuth.hostname.split('.')[0], '/assets/data.txt', { destination: 'fetch' });
  assert.equal(rootB.text, 'second-data');
  const escaped = await request(port, auth.hostname.split('.')[0], '/..%2f..%2fsecond/assets/data.txt', { destination: 'fetch' });
  assert.equal(escaped.status, 403);
  const doubleSlash = await request(port, auth.hostname.split('.')[0], '//assets/data.txt', { destination: 'fetch' });
  assert.equal(doubleSlash.status, 200);
  assert.equal(doubleSlash.text, 'first-data');
  const entityFile = await request(port, auth.hostname.split('.')[0], '/a%26b.png', { destination: 'fetch' });
  assert.equal(entityFile.text, 'entity-data');
  const quoteFile = await request(port, auth.hostname.split('.')[0], '/quote%27file.txt', { destination: 'fetch' });
  assert.equal(quoteFile.text, 'quote-data');
  const literalEntityFile = await request(port, auth.hostname.split('.')[0], '/literal%26amp%3B.txt', { destination: 'fetch' });
  assert.equal(literalEntityFile.text, 'literal-entity-data');
  const traversalScript = await request(port, auth.hostname.split('.')[0], '/%61pp.sh/..%2fassets/data.txt', { destination: 'fetch' });
  assert.equal(traversalScript.text, 'first-data');
  const doubleSlashImage = await request(port, auth.hostname.split('.')[0], '//a%26b.png', { destination: 'iframe' });
  assert.match(doubleSlashImage.text, /src="\/a%26b\.png"/);
  const reservedDir = await request(port, auth.hostname.split('.')[0], '/%40%40abs/data.txt', { destination: 'fetch' });
  assert.equal(reservedDir.text, 'workspace-at-abs');
  const reservedScript = await request(port, auth.hostname.split('.')[0], '/%40%40abs/script.sh', { destination: 'fetch' });
  assert.equal(reservedScript.text, '/@@abs/script.sh');
  const encodedScript = await request(port, auth.hostname.split('.')[0], '/info%2esh?x=encoded', { destination: 'fetch' });
  assert.equal(encodedScript.status, 200);
  assert.equal(encodedScript.text, 'GET|x=encoded|/info.sh||');
  assert.doesNotMatch(encodedScript.text, /#!/);
  const directoryRedirect = await request(port, auth.hostname.split('.')[0], '/dir?x=1');
  assert.equal(directoryRedirect.status, 302);
  assert.equal(directoryRedirect.headers.location, '/dir/?x=1');
  const scriptNamedRedirect = await request(port, auth.hostname.split('.')[0], '/dir.sh');
  assert.equal(scriptNamedRedirect.status, 302);
  assert.equal(scriptNamedRedirect.headers.location, '/dir.sh/');
  const doubleSlashRedirect = await request(port, auth.hostname.split('.')[0], '//dir?x=1');
  assert.equal(doubleSlashRedirect.status, 302);
  assert.equal(doubleSlashRedirect.headers.location, '/dir/?x=1');
  const directoryIndex = await request(port, auth.hostname.split('.')[0], '/dir/');
  assert.match(directoryIndex.text, /Directory index/);
  const directoryCss = await request(port, auth.hostname.split('.')[0], '/dir/site.css', { destination: 'style' });
  assert.match(directoryCss.text, /url\("\/assets\/data\.txt"\)/);
  const scriptNamedDirectory = await request(port, auth.hostname.split('.')[0], '/dir.sh/asset.txt', { destination: 'fetch' });
  assert.equal(scriptNamedDirectory.status, 200);
  assert.equal(scriptNamedDirectory.text, 'directory-script-fallback');
  const missingExecs = host.execCalls.length;
  const missing = await request(port, auth.hostname.split('.')[0], '/missing.txt');
  assert.equal(missing.status, 200);
  assert.match(missing.text, /data-wangcai-cgi-error="Not found"/);
  assert.match(missing.text, /__wangcai\/runtime\.js/);
  assert.equal(host.execCalls.length, missingExecs, 'a missing static file is not read through dd');
  const absEscape = await request(port, auth.hostname.split('.')[0], '/@abs/etc/passwd', { destination: 'fetch' });
  assert.equal(absEscape.status, 403);
  const staticDocument = await request(port, auth.hostname.split('.')[0], '/assets/data.txt', { destination: 'iframe' });
  assert.match(staticDocument.text, /<pre class="preview-text">first-data<\/pre>/);
  assert.match(staticDocument.text, /__wangcai\/runtime\.js/);

  const encodePath = (path) => path.split('/').map(encodeURIComponent).join('/');
  const globalEnv = await request(port, auth.hostname.split('.')[0], `/@global${encodePath(join(first, 'global-env.sh'))}?x=1`, { destination: 'fetch' });
  assert.equal(globalEnv.status, 200);
  assert.equal(globalEnv.text, `/@global${join(first, 'global-env.sh')}|${join(first, 'global-env.sh')}|/|/@global|x=1`);
  const globalStatic = await request(port, auth.hostname.split('.')[0], `/@global${encodePath(join(first, 'assets/data.txt'))}`, { destination: 'fetch' });
  assert.equal(globalStatic.text, 'first-data');
  const outsideStatic = await request(port, auth.hostname.split('.')[0], `/@global${encodePath(join(second, 'assets/data.txt'))}`, { destination: 'fetch' });
  assert.equal(outsideStatic.text, 'second-data');
  const outsideScript = await request(port, auth.hostname.split('.')[0], `/@global/..%2f${encodePath(join(second, 'global-env.sh')).replace(/^%2F/i, '')}?x=1`, { destination: 'fetch' });
  assert.equal(outsideScript.status, 200);
  assert.equal(outsideScript.text, `/@global${join(second, 'global-env.sh')}|${join(second, 'global-env.sh')}|/|/@global|x=1`);
  const globalPage = await request(port, auth.hostname.split('.')[0], `/@global${encodePath(join(first, 'global-page.html'))}`);
  assert.match(globalPage.text, new RegExp(`<img src="/@global${join(second, 'assets/data.txt').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}">`));
  assert.match(globalPage.text, /__wangcai\/runtime\.js/);
  const info = await request(port, auth.hostname.split('.')[0], '/info.sh/extra/path?x=1&y=2', {
    destination: 'fetch', headers: { 'x-test': 'header-value' },
  });
  assert.equal(info.status, 200);
  assert.equal(info.text, 'GET|x=1&y=2|/info.sh|/extra/path|header-value');
  const nestedScript = await request(port, auth.hostname.split('.')[0], '/app.sh/part.py/rest?x=1', { destination: 'fetch' });
  assert.equal(nestedScript.text, '/app.sh|/part.py/rest');
  const trailingScript = await request(port, auth.hostname.split('.')[0], '/app.sh/part.sh', { destination: 'fetch' });
  assert.equal(trailingScript.text, '/app.sh|/part.sh');
  const mixedHeader = await request(port, auth.hostname.split('.')[0], '/mixed-header.sh', { destination: 'fetch' });
  assert.equal(mixedHeader.status, 200);
  assert.match(mixedHeader.headers['content-type'], /text\/plain/);
  assert.equal(mixedHeader.text, 'mixed-a');
  const mixedHeader2 = await request(port, auth.hostname.split('.')[0], '/mixed-header2.sh', { destination: 'fetch' });
  assert.equal(mixedHeader2.status, 200);
  assert.match(mixedHeader2.headers['content-type'], /text\/plain/);
  assert.equal(mixedHeader2.text, 'mixed-b');
  const sameRedirect = await request(port, auth.hostname.split('.')[0], '/same-redirect.sh', { method: 'POST', destination: 'iframe' });
  assert.equal(sameRedirect.status, 302);
  assert.equal(sameRedirect.headers.location, '/same-redirect.sh');
  const sameAfter = await request(port, auth.hostname.split('.')[0], '/same-redirect.sh', { destination: 'iframe' });
  assert.match(sameAfter.text, /data-wangcai-redirect="302"/);
  const sameAgain = await request(port, auth.hostname.split('.')[0], '/same-redirect.sh', { destination: 'iframe' });
  assert.doesNotMatch(sameAgain.text, /data-wangcai-redirect=/);
  const redirect = await request(port, auth.hostname.split('.')[0], '/redirect.sh', { destination: 'fetch' });
  assert.equal(redirect.status, 201);
  assert.equal(redirect.headers.location, '/assets/data.txt');
  assert.equal(redirect.headers['x-custom'], 'yes');
  assert.equal(redirect.text, 'created');
  const plain = await request(port, auth.hostname.split('.')[0], '/info.sh?x=1', { destination: 'iframe' });
  assert.match(plain.text, /<pre class="preview-text">/);
  const utf8Header = await request(port, auth.hostname.split('.')[0], '/utf8-header.sh', { destination: 'fetch' });
  assert.equal(Buffer.from(utf8Header.headers['x-name'], 'latin1').toString('utf8'), 'café\u00a0');
  const latin1 = await request(port, auth.hostname.split('.')[0], '/latin1.sh', { destination: 'iframe' });
  assert.match(latin1.headers['content-type'], /charset=utf-8/i);
  assert.match(latin1.text, /<h1>café<\/h1>/);
  assert.match(latin1.text, /__wangcai\/runtime\.js/);
  const encoded = await request(port, auth.hostname.split('.')[0], '/encoded.sh', { destination: 'iframe' });
  assert.equal(encoded.headers['content-encoding'], 'br');
  assert.equal(encoded.text, 'raw-encoded');
  assert.doesNotMatch(encoded.text, /__wangcai\/runtime\.js/);
  const markdown = await request(port, auth.hostname.split('.')[0], '/markdown.sh', { destination: 'iframe' });
  assert.match(markdown.text, /<h1>Title<\/h1>/);
  assert.match(markdown.text, /href="next\?x=1&amp;y=2"/);
  assert.match(markdown.text, /<a href="next\?star=\*em\*">stars<\/a>/);
  assert.match(markdown.text, /<code>\[code\]\(next\)<\/code>/);
  assert.match(markdown.text, /<img alt="pic" src="\/assets\/data\.txt">/);
  assert.match(markdown.text, /<a href="file:\/\/assets\/data\.txt">local<\/a>/);
  assert.match(markdown.text, /<img alt="ent" src="\/literal%26amp%3B\.txt">/);
  assert.doesNotMatch(markdown.text, /javascript:/i);

  const posted = await request(port, auth.hostname.split('.')[0], '/echo.sh?from=form', {
    method: 'POST', body: 'name=value&other=2',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'content-length': '18' },
  });
  assert.equal(posted.status, 200);
  assert.match(posted.text, /id="method">POST/);
  assert.match(posted.text, /id="body">name=value&other=2<\/p>/);
  assert.ok(host.written.length > 0);
  assert.ok(host.written.every((path) => !require('node:fs').existsSync(path)), 'POST body temp files are removed');

  const basePage = await request(port, auth.hostname.split('.')[0], '/base.html');
  assert.match(basePage.text, new RegExp(`<script src="${a.origin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/__wangcai/runtime\\.js"`));
  const trickyHead = await request(port, auth.hostname.split('.')[0], '/tricky-head.html');
  const runtimeAt = trickyHead.text.indexOf('__wangcai/runtime.js');
  const doctypeEnd = trickyHead.text.indexOf('<!doctype html>') + '<!doctype html>'.length;
  assert.ok(runtimeAt >= doctypeEnd && runtimeAt < trickyHead.text.indexOf('<!-- <head> -->'),
    'runtime goes after the doctype and before comments, scripts, templates or the head');
  assert.ok(runtimeAt < trickyHead.text.indexOf('<title>Real head</title>'));
  assert.equal(trickyHead.text.match(/__wangcai\/runtime\.js/g).length, 1);
  const earlyScript = await request(port, auth.hostname.split('.')[0], '/early-script.html');
  assert.ok(earlyScript.text.indexOf('__wangcai/runtime.js') < earlyScript.text.indexOf('<script>var early = true;</script>'),
    'runtime goes before a script that precedes html/head');
  for (const name of ['gzip-doc.sh', 'br-doc.sh', 'deflate-doc.sh', 'dup-encoding.sh']) {
    const decoded = await request(port, auth.hostname.split('.')[0], `/${name}`);
    assert.equal(decoded.status, 200);
    assert.equal(decoded.headers['content-encoding'], undefined);
    assert.match(decoded.text, /<h1>Decoded compressed<\/h1>/);
    assert.match(decoded.text, /__wangcai\/runtime\.js/);
  }
  const gzipHead = await request(port, auth.hostname.split('.')[0], '/gzip-doc.sh', { method: 'HEAD' });
  assert.equal(gzipHead.status, 200);
  assert.equal(gzipHead.text, '');
  assert.ok(Number(gzipHead.headers['content-length']) > 0);
  const bomb = await request(port, auth.hostname.split('.')[0], '/bomb-doc.sh');
  assert.equal(bomb.status, 200);
  assert.equal(bomb.headers['content-encoding'], 'gzip');
  assert.doesNotMatch(bomb.text, /__wangcai\/runtime\.js/);
  const page = await request(port, auth.hostname.split('.')[0], '/page.html');
  assert.match(page.text, /<script>const closing = "<\/body>";<\/script>/);
  assert.equal(page.text.match(/__wangcai\/runtime\.js/g).length, 1);
  assert.ok(page.text.indexOf('__wangcai/runtime.js') < page.text.indexOf('const closing'));
  assert.ok(page.text.indexOf('__wangcai/runtime.js') < page.text.indexOf('</textarea>'));
  assert.match(page.text, /<textarea>raw <\/body> text<\/textarea>/);
  assert.match(page.text, /style='color:red" onmouseover="bad\(\)'/);
  assert.match(page.text, /style='font-family:"Menlo"'/);
  assert.doesNotMatch(page.text, /style="color:red" onmouseover=/);
  assert.match(page.text, /<img src="\/assets\/data\.txt">/);
  assert.match(page.text, /<img id="entity" src="\/a%26b\.png">/);
  assert.match(page.text, /<img id="quote" src="\/quote%27file\.txt">/);
  assert.match(page.text, /<img id="scheme" src="\/assets\/data\.txt">/);
  assert.match(page.text, /<img id="space" src="\/assets\/data\.txt">/);
  assert.match(page.text, /<img id="surrogate" src="[^"]+">/);
  assert.match(page.text, /url\("\/literal%26amp%3B\.txt"\)/);
  assert.match(page.text, /@import "\/assets\/data\.txt";/);
  assert.match(page.text, /<img id="suffix" src="\/assets\/data\.txt\?x=1#frag">/);
  assert.match(page.text, /<img id="srcset" srcset="data:image\/png;base64,AAA 1x, \/a%2Cb\.png 2x">/);
  assert.match(page.text, /<a href="file:\/\/assets\/data\.txt">local<\/a>/, 'only anchors keep file protocol links');

  const transformed = await request(port, auth.hostname.split('.')[0], '/transform.html');
  assert.match(transformed.text, /\/\* " comment \*\//);
  assert.match(transformed.text, /content: "a\\"b";/);
  assert.match(transformed.text, /\.after \{ background: url\("\/assets\/data\.txt"\); \}/);
  assert.match(transformed.text, /\.imported \{ background-image: image-set\("\/assets\/data\.txt" 1x\); \}/);
  assert.match(transformed.text, /@import '\/assets\/data\.txt';/);
  assert.match(transformed.text, /\.escaped \{ background: url\("\/assets\/data\.txt"\); \}/);
  assert.match(transformed.text, /\.escaped-url \{ background: url\("\/assets\/data\.txt"\); \}/);
  assert.match(transformed.text, /\\3c \/style>/);
  assert.doesNotMatch(transformed.text, /<script src=\/\/evil>/);
  assert.match(transformed.text, /<img id="unquoted" src="\/assets\/data\.txt\?x=1 onerror=alert\(1\)">/);
  assert.match(transformed.text, /<img id="trailing" src="\/assets\/data\.txt\?dir=\/">/);
  assert.match(transformed.text, /<img\/src="\/assets\/data\.txt" id="slash-attr">/);
  assert.match(transformed.text, /<img id="named-colon" src="\/assets\/data\.txt">/);
  assert.match(transformed.text, /<img id="numeric-nosemi" src="\/assets\/data\.txt">/);
  assert.match(transformed.text, /<img id="semi" src="\/assets\/data\.txt\?x=1;y=2">/);
  assert.match(transformed.text, /<img id="upper" src="file&Colon;\/\/assets\/data\.txt">/);

  const chainStart = await request(port, auth.hostname.split('.')[0], '/chain-a.sh', { method: 'POST' });
  assert.equal(chainStart.status, 302);
  const unrelated = await request(port, auth.hostname.split('.')[0], '/info.sh?unrelated');
  assert.doesNotMatch(unrelated.text, /data-wangcai-redirect=/);
  const independentStart = await request(port, auth.hostname.split('.')[0], '/fast-307.sh', { method: 'POST' });
  assert.equal(independentStart.status, 307);
  const independentEnd = await request(port, auth.hostname.split('.')[0], '/assets/data.txt?independent=1', { method: 'POST' });
  assert.match(independentEnd.text, /data-wangcai-redirect="307"/);
  const chainStep = await request(port, auth.hostname.split('.')[0], '/chain-b.sh');
  assert.equal(chainStep.status, 307);
  const chainEnd = await request(port, auth.hostname.split('.')[0], '/chain-final.sh');
  assert.match(chainEnd.text, /Chain final/);
  assert.match(chainEnd.text, /data-wangcai-redirect="302"/, 'an earlier 302 keeps the chain non-preserving after a 307');
  const chainAgain = await request(port, auth.hostname.split('.')[0], '/chain-final.sh');
  assert.doesNotMatch(chainAgain.text, /data-wangcai-redirect=/);
  const standalone = await request(port, auth.hostname.split('.')[0], '/fast-307.sh');
  assert.equal(standalone.status, 307);
  const standaloneEnd = await request(port, auth.hostname.split('.')[0], '/assets/data.txt?independent=1');
  assert.doesNotMatch(standaloneEnd.text, /data-wangcai-redirect=/, 'a standalone GET redirect needs no form metadata');

  const failedFetch = await request(port, auth.hostname.split('.')[0], '/fail.sh', { destination: 'fetch' });
  assert.equal(failedFetch.status, 502);
  assert.match(failedFetch.text, /gateway-boom/);
  const failedDocument = await request(port, auth.hostname.split('.')[0], '/fail.sh', { destination: 'iframe' });
  assert.equal(failedDocument.status, 200);
  assert.match(failedDocument.text, /data-wangcai-cgi-error="gateway-boom"/);

  const badHeader = await request(port, auth.hostname.split('.')[0], '/bad-header.sh', { destination: 'iframe' });
  assert.equal(badHeader.status, 200);
  assert.equal(badHeader.headers['x-bad'], undefined);
  assert.equal(badHeader.text, 'data: x\n\n');
  const hugeHeader = await request(port, auth.hostname.split('.')[0], '/huge-header.sh', { destination: 'fetch' });
  assert.equal(hugeHeader.status, 502);
  assert.match(hugeHeader.text, /headers are too large/i);

  const streamed = await request(port, auth.hostname.split('.')[0], '/stream.sh', { destination: 'iframe' });
  assert.equal(streamed.status, 200);
  assert.equal(streamed.text, 'data: one\n\ndata: two\n\n');
  assert.ok(streamed.times.length >= 2);
  assert.ok(streamed.times.at(-1) - streamed.times[0] >= 350, 'the first event arrives before the process ends');

  const aborted = await new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, path: '/stream.sh',
      headers: { host: `${auth.hostname}:${port}`, 'sec-fetch-dest': 'iframe' },
    }, (response) => {
      response.once('data', () => { req.destroy(); resolve(); });
    });
    req.on('error', (error) => { if (error.code !== 'ECONNRESET') reject(error); });
    req.end();
  });
  void aborted;
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.ok(host.closed.some(({ running }) => running), 'aborting the client terminates a running CGI process');

  const unknown = await request(port, 'unknown', '/assets/data.txt', { destination: 'fetch' });
  assert.equal(unknown.status, 404);
  const unknownDocument = await request(port, 'unknown', '/assets/data.txt');
  assert.equal(unknownDocument.status, 200);
  assert.match(unknownDocument.text, /data-wangcai-cgi-error="Session not found"/);
  const unknownRuntime = await request(port, 'unknown', '/__wangcai/runtime.js', { destination: 'script' });
  assert.equal(unknownRuntime.status, 200);

  await host.main();
  await assert.rejects(sessionHandler({ machine, cwd: first, root: first }), /Gateway closed/);
  await assert.rejects(request(port, auth.hostname.split('.')[0], '/assets/data.txt'));
  assert.ok(host.disconnect.count > 0);
});


test('closing during a pending POST temp write or CGI spawn still cleans up', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'wangcai-gateway-close-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  script(join(home, 'echo.sh'), '#!/bin/sh\nprintf \'Content-Type: text/plain\\n\\necho\'\n');
  script(join(home, 'spawn.sh'), '#!/bin/sh\nprintf \'Content-Type: text/plain\\n\\nspawned\'\n');
  const machine = { id: 'remote', name: '远端' };
  const settle = (req) => new Promise((resolve) => {
    req.on('error', resolve);
    req.on('close', resolve);
  });

  let writeStarted;
  const writeReady = new Promise((resolve) => { writeStarted = resolve; });
  let releaseWrite;
  const writeGate = new Promise((resolve) => { releaseWrite = resolve; });
  const writeHost = createHost({
    writeFile: async (path, data) => { writeStarted(); await writeGate; writeFileSync(path, data); },
  });
  const writeSession = await writeHost.session({ machine, cwd: home, root: home });
  const writeUrl = new URL(writeSession.origin);
  const writePort = Number(writeUrl.port);
  const posted = http.request({
    host: '127.0.0.1', port: writePort, path: '/echo.sh', method: 'POST',
    headers: {
      host: `${writeUrl.hostname}:${writePort}`, 'sec-fetch-dest': 'fetch',
      'content-type': 'application/x-www-form-urlencoded', 'content-length': '10',
    },
  }, (response) => response.resume());
  const postedClosed = settle(posted);
  posted.end('name=value');
  await writeReady;
  const closingWrite = writeHost.main();
  releaseWrite();
  await closingWrite;
  await Promise.race([postedClosed, new Promise((resolve) => setTimeout(resolve, 200))]);
  assert.equal(writeHost.written.length, 1);
  assert.equal(existsSync(writeHost.written[0]), false, 'the temp body is removed after close');

  const bodyHost = createHost();
  const bodySession = await bodyHost.session({ machine, cwd: home, root: home });
  const bodyUrl = new URL(bodySession.origin);
  const bodyPort = Number(bodyUrl.port);
  const partial = http.request({
    host: '127.0.0.1', port: bodyPort, path: '/echo.sh', method: 'POST',
    headers: {
      host: `${bodyUrl.hostname}:${bodyPort}`, 'sec-fetch-dest': 'fetch',
      'content-type': 'application/x-www-form-urlencoded', 'content-length': '100',
    },
  }, (response) => response.resume());
  const partialClosed = settle(partial);
  partial.write('name=');
  await new Promise((resolve) => setTimeout(resolve, 10));
  await bodyHost.main();
  await Promise.race([partialClosed, new Promise((resolve) => setTimeout(resolve, 200))]);
  assert.equal(bodyHost.written.length, 0, 'closing during body read does not create temp files');
  assert.equal(bodyHost.closed.length, 0, 'closing during body read does not spawn CGI');

  let spawnStarted;
  const spawnReady = new Promise((resolve) => { spawnStarted = resolve; });
  let releaseSpawn;
  const spawnGate = new Promise((resolve) => { releaseSpawn = resolve; });
  const spawnHost = createHost({
    spawn: async () => { spawnStarted(); await spawnGate; },
  });
  const spawnSession = await spawnHost.session({ machine, cwd: home, root: home });
  const spawnUrl = new URL(spawnSession.origin);
  const spawnPort = Number(spawnUrl.port);
  const fetched = http.request({
    host: '127.0.0.1', port: spawnPort, path: '/spawn.sh',
    headers: { host: `${spawnUrl.hostname}:${spawnPort}`, 'sec-fetch-dest': 'fetch' },
  }, (response) => response.resume());
  const fetchedClosed = settle(fetched);
  fetched.end();
  await spawnReady;
  const closingSpawn = spawnHost.main();
  releaseSpawn();
  await closingSpawn;
  await Promise.race([fetchedClosed, new Promise((resolve) => setTimeout(resolve, 200))]);
  assert.ok(spawnHost.closed.some(({ running }) => running), 'a process spawned during close is terminated');
});

test('static fallback rejects endless reads and missing files skip dd', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'wangcai-gateway-static-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  let ddCalls = 0;
  const host = createHost({
    stat: (path, real) => path.endsWith('/loop') ? { isDirectory: false } : real(),
    readFile: async (path, real) => {
      if (path.endsWith('/loop')) throw new Error('too large for readFile');
      return real();
    },
    exec: async (program, args, options, real) => {
      if (program === 'dd' && args[0]?.endsWith('/loop')) {
        ddCalls += 1;
        return { code: 0, stdout: Buffer.alloc(4 * 1024 * 1024), stderr: Buffer.alloc(0) };
      }
      return real();
    },
  });
  const machine = { id: 'remote', name: '远端' };
  const session = await host.session({ machine, cwd: home, root: home });
  const url = new URL(session.origin);
  const port = Number(url.port);
  const token = url.hostname.split('.')[0];
  const before = host.execCalls.length;
  const missing = await request(port, token, '/missing.bin', { destination: 'fetch' });
  assert.equal(missing.status, 404);
  assert.equal(host.execCalls.length, before, 'a missing file is not read through dd');
  const loop = await request(port, token, '/loop', { destination: 'fetch' });
  assert.equal(loop.status, 404);
  assert.match(loop.text, /too large/i);
  assert.equal(ddCalls, 17, 'the fallback stops once the size cap is exceeded');
  await host.main();
});
