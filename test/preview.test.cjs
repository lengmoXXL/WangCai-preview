const { test } = require('node:test');
const assert = require('node:assert/strict');
const { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { until, withHome, withWindow } = require('@lengmoxxl/wangcai-testkit');

/** Opens a local workspace, and waits for the shell its pane draws a moment after the workspace appears. */
const createWorkspace = async (page) => {
  // The menu that makes a workspace is the space under the rows: the rows have to end above the list's bottom edge, so the
  // click lands on the list rather than on a row.
  const list = page.locator('.workspaces');
  const box = await list.boundingBox();
  await page.mouse.click(box.x + box.width / 2, box.y + box.height - 4, { button: 'right' });
  await page.locator('#workspace-row-menu').getByRole('menuitem', { name: '新建 本机', exact: true }).click();
  // The terminal draws its text on a canvas, so no text reaches the DOM: the active pane's screen, with its render
  // layer attached, is what says the shell's pane has drawn.
  await page.locator('.terminal-pane.active .xterm-screen canvas').first().waitFor();
};

// What a case's window lists: this view, and the workspace whose machine a file is read on.
const lists = { workspaces: ['terminal-agent'], tabs: ['preview'] };

const machine = { id: 'local', name: '本机' };
const send = (page, file) => page.evaluate((value) => window.wangcai.call('publish', 'preview:open', value, 'window'), file);

const panel = (page) => page.locator('.sidebar-panel[data-plugin=preview]');

const columnMinWidth = (cell) => cell.evaluate((element) => parseFloat(getComputedStyle(element).minWidth));

// Opening the tab is Core's to do, since Core draws it.
const showView = (page) => page.evaluate(() => window.wangcai.call('publish', 'core:show-view', { plugin: 'preview' }, 'window'));

// The workspace the window needs, and the tab opened on it.
const openPreview = async (page) => {
  await createWorkspace(page);
  await showView(page);
  await panel(page).waitFor();
};

// A one-pixel PNG, which is all a case needs to see the picture path work.
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

// A 24-bit picture of 2400 by 2500 pixels, which is 18 MB and so past the 16 MiB a file read whole may be.
const largePicture = () => {
  const width = 2400, height = 2500, pixels = Buffer.alloc(width * height * 3);
  const header = Buffer.alloc(54);
  header.write('BM', 0);
  header.writeUInt32LE(54 + pixels.length, 2);
  header.writeUInt32LE(54, 10);
  header.writeUInt32LE(40, 14);
  header.writeInt32LE(width, 18);
  header.writeInt32LE(height, 22);
  header.writeUInt16LE(1, 26);
  header.writeUInt16LE(24, 28);
  header.writeUInt32LE(pixels.length, 34);
  return Buffer.concat([header, pixels]);
};

test('a previewed picture is drawn as it is, and read again when the file changes', { timeout: 180000 }, () => withWindow('wangcai-preview-image', lists, async ({ home, page, errors }) => {
  const picture = join(home, 'photo.png');
  writeFileSync(picture, png);
  await openPreview(page);
  await send(page, { type: 'file', machine, path: picture });
  const image = panel(page).locator('.preview-image img');
  await image.waitFor();
  assert.match(await image.getAttribute('src'), /^data:image\/png;base64,/);
  // The header reads the path of the file on show, and offers no step while the tab has one file in its history.
  assert.equal(await panel(page).locator('.preview-path').inputValue(), picture);
  assert.equal(await panel(page).getByRole('button', { name: '后退' }).isDisabled(), true);
  assert.equal(await panel(page).getByRole('button', { name: '前进' }).isDisabled(), true);
  // A file that changes on disk is read again without anyone asking: the bytes are what the page holds, so a new
  // file is a new data URL.
  const before = await image.getAttribute('src');
  writeFileSync(picture, Buffer.concat([png, Buffer.from('\n')]));
  await until(async () => (await image.getAttribute('src')) !== before);
  assert.deepEqual(errors, []);
}));

test('a file past 16 MiB is drawn: a picture as the browser decodes it, a page as its text', { timeout: 180000 }, () => withWindow('wangcai-preview-large', lists, async ({ home, page, errors }) => {
  const picture = join(home, 'large.bmp');
  writeFileSync(picture, largePicture());
  const html = join(home, 'large.html');
  writeFileSync(html, `<!doctype html><html><body><h1>Large title</h1><!--${'x'.repeat(17 * 1024 * 1024)}--></body></html>`);
  await openPreview(page);
  await send(page, { type: 'file', machine, path: picture });
  const image = panel(page).locator('.preview-image img');
  await image.waitFor();
  assert.equal(await image.evaluate((element) => element.naturalWidth), 2400);
  await send(page, { type: 'file', machine, path: html });
  await panel(page).locator('.preview-frame').contentFrame().getByRole('heading', { name: 'Large title' }).waitFor();
  assert.deepEqual(errors, []);
}));

test('a previewed page is rendered, and a file it cannot read says so', { timeout: 180000 }, () => withWindow('wangcai-preview-pages', lists, async ({ home, page, errors }) => {
  const written = join(home, 'notes.md');
  writeFileSync(written, '# Notes title\n\nbody with **weight**\n');
  const binary = join(home, 'blob.bin');
  writeFileSync(binary, Buffer.from([0, 1, 2, 3]));
  await openPreview(page);
  await send(page, { type: 'file', machine, path: written });
  await panel(page).getByRole('heading', { name: 'Notes title' }).waitFor();
  assert.equal(await panel(page).locator('.preview-markdown strong').innerText(), 'weight');
  // A file with nothing to show keeps the tab readable rather than drawing nonsense.
  await send(page, { type: 'file', machine, path: binary });
  await panel(page).locator('.preview-message').filter({ hasText: '这种文件没有预览' }).waitFor();
  assert.deepEqual(errors, []);
}));

test('the address bar runs cgi:// files and follows cgi:// and file:// links', { timeout: 180000 }, () => withWindow('wangcai-preview-cgi', lists, async ({ home, page, errors }) => {
  const scripts = join(home, 'scripts');
  mkdirSync(scripts);
  const gen = join(scripts, 'gen.sh');
  writeFileSync(gen, [
    '#!/bin/sh',
    "printf 'Content-Type: text/html; charset=utf-8\\n\\n'",
    'printf \'<h1>Command %s</h1><img src="file://pic.png"><a href="cgi://scripts/other.sh?x=2">other</a><a href="file://notes.md">notes</a>\' "$QUERY_STRING"',
    '',
  ].join('\n'));
  chmodSync(gen, 0o755);
  const other = join(scripts, 'other.sh');
  writeFileSync(other, '#!/bin/sh\nprintf \'<h1>Other result</h1><p id="script">%s</p>\' "$SCRIPT_NAME"\n');
  chmodSync(other, 0o755);
  const markdown = join(scripts, 'markdown.sh');
  writeFileSync(markdown, [
    '#!/bin/sh',
    "printf 'Content-Type: text/markdown; charset=utf-8\\n\\n'",
    "printf '# Markdown result\\n\\n![pic](file://pic.png)\\n'",
    '',
  ].join('\n'));
  chmodSync(markdown, 0o755);
  const text = join(scripts, 'text.sh');
  writeFileSync(text, [
    '#!/bin/sh',
    "printf 'Content-Type: text/plain; charset=utf-8\\n\\n'",
    "printf 'Plain result\\n'",
    '',
  ].join('\n'));
  chmodSync(text, 0o755);
  const failing = join(scripts, 'fail.sh');
  writeFileSync(failing, '#!/bin/sh\necho boom >&2\nexit 2\n');
  chmodSync(failing, 0o755);
  const slow = join(scripts, 'slow.sh');
  writeFileSync(slow, [
    '#!/bin/sh',
    'count=0',
    'if [ -f "$PWD/slow.count" ]; then count=$(cat "$PWD/slow.count"); fi',
    'count=$((count + 1))',
    'printf "%s" "$count" > "$PWD/slow.count"',
    'sleep 1',
    'printf \'<h1>Slow result %s</h1>\' "$count"',
    '',
  ].join('\n'));
  chmodSync(slow, 0o755);
  const flaky = join(scripts, 'flaky.sh');
  writeFileSync(flaky, [
    '#!/bin/sh',
    'count=0',
    'if [ -f "$PWD/flaky.count" ]; then count=$(cat "$PWD/flaky.count"); fi',
    'count=$((count + 1))',
    'printf "%s" "$count" > "$PWD/flaky.count"',
    'if [ "$count" = "1" ]; then printf \'<h1>Kept result</h1>\'; exit 0; fi',
    'echo refresh-failed >&2',
    'exit 1',
    '',
  ].join('\n'));
  chmodSync(flaky, 0o755);
  writeFileSync(join(home, 'pic.png'), png);
  writeFileSync(join(home, 'notes.md'), '# Notes\n\n[Run other](cgi://scripts/other.sh?from=md)\n');
  await openPreview(page);
  const address = panel(page).locator('.preview-path');
  await address.fill('cgi://scripts/gen.sh?abc=def&x=1');
  await address.press('Enter');
  let frame = panel(page).locator('.preview-frame').contentFrame();
  await frame.getByRole('heading', { name: 'Command abc=def&x=1' }).waitFor();
  assert.equal(await address.inputValue(), 'cgi://scripts/gen.sh?abc=def&x=1');
  assert.equal(await panel(page).getByRole('button', { name: '运行CGI' }).count(), 0);
  await until(async () => (await frame.locator('img').evaluate((element) => element.naturalWidth)) === 1);
  await frame.getByRole('link', { name: 'other' }).click();
  frame = panel(page).locator('.preview-frame').contentFrame();
  await frame.getByRole('heading', { name: 'Other result' }).waitFor();
  assert.equal(await frame.locator('#script').innerText(), '/scripts/other.sh');
  await until(async () => (await address.inputValue()) === 'cgi://scripts/other.sh?x=2');
  await panel(page).getByRole('button', { name: '后退' }).click();
  frame = panel(page).locator('.preview-frame').contentFrame();
  await frame.getByRole('heading', { name: 'Command abc=def&x=1' }).waitFor();
  await frame.getByRole('link', { name: 'notes' }).click();
  await panel(page).getByRole('heading', { name: 'Notes' }).waitFor();
  await until(async () => (await address.inputValue()) === join(home, 'notes.md'));
  await panel(page).getByRole('link', { name: 'Run other' }).click();
  frame = panel(page).locator('.preview-frame').contentFrame();
  await frame.getByRole('heading', { name: 'Other result' }).waitFor();
  await until(async () => (await address.inputValue()) === 'cgi://scripts/other.sh?from=md');
  await panel(page).getByRole('button', { name: '后退' }).click();
  await panel(page).getByRole('heading', { name: 'Notes' }).waitFor();
  await address.fill('cgi://scripts/other.sh');
  await address.press('Enter');
  frame = panel(page).locator('.preview-frame').contentFrame();
  await frame.getByRole('heading', { name: 'Other result' }).waitFor();
  await address.fill('notes.md');
  await address.press('Enter');
  await panel(page).getByRole('heading', { name: 'Notes' }).waitFor();
  await address.fill('scripts/other.sh');
  await address.press('Enter');
  await panel(page).locator('.preview-message').filter({ hasText: '这种文件没有预览' }).waitFor();
  await panel(page).getByRole('button', { name: '运行CGI' }).click();
  frame = panel(page).locator('.preview-frame').contentFrame();
  await frame.getByRole('heading', { name: 'Other result' }).waitFor();
  await until(async () => (await address.inputValue()) === 'cgi://scripts/other.sh');
  await address.fill('cgi://scripts/slow.sh');
  await address.press('Enter');
  const progress = panel(page).locator('.preview-progress');
  await progress.waitFor();
  frame = panel(page).locator('.preview-frame').contentFrame();
  await frame.getByRole('heading', { name: 'Other result' }).waitFor();
  await frame.getByRole('heading', { name: 'Slow result 1' }).waitFor();
  await progress.waitFor({ state: 'hidden' });
  await panel(page).getByRole('button', { name: '刷新' }).click();
  await progress.waitFor();
  assert.equal(await frame.getByRole('heading', { name: 'Slow result 1' }).isVisible(), true);
  await progress.waitFor({ state: 'hidden' });
  await frame.getByRole('heading', { name: 'Slow result 2' }).waitFor();
  await address.fill('cgi://scripts/flaky.sh');
  await address.press('Enter');
  frame = panel(page).locator('.preview-frame').contentFrame();
  await frame.getByRole('heading', { name: 'Kept result' }).waitFor();
  await panel(page).getByRole('button', { name: '刷新' }).click();
  const errorCard = page.locator('.notification.error').filter({ hasText: 'refresh-failed' });
  await errorCard.waitFor();
  await progress.waitFor({ state: 'hidden' });
  await frame.getByRole('heading', { name: 'Kept result' }).waitFor();
  await errorCard.waitFor({ state: 'hidden' });
  await panel(page).getByRole('button', { name: '刷新' }).click();
  await errorCard.waitFor();
  await progress.waitFor({ state: 'hidden' });
  await frame.getByRole('heading', { name: 'Kept result' }).waitFor();
  await errorCard.waitFor({ state: 'hidden' });
  await address.fill('cgi://scripts/flaky.sh');
  await address.press('Enter');
  await errorCard.waitFor();
  await progress.waitFor({ state: 'hidden' });
  await frame.getByRole('heading', { name: 'Kept result' }).waitFor();
  await address.fill('cgi://scripts/markdown.sh');
  await address.press('Enter');
  await panel(page).getByRole('heading', { name: 'Markdown result' }).waitFor();
  await until(async () => (await panel(page).locator('.preview-markdown img').evaluate((element) => element.naturalWidth)) === 1);
  await address.fill('cgi://scripts/text.sh');
  await address.press('Enter');
  const plain = panel(page).locator('.preview-text');
  await plain.filter({ hasText: 'Plain result' }).waitFor();
  assert.equal((await plain.innerText()).trim(), 'Plain result');
  await address.fill('cgi://scripts/fail.sh');
  await address.press('Enter');
  await page.locator('.notification.error .notification-text').filter({ hasText: 'boom' }).waitFor();
  assert.equal((await plain.innerText()).trim(), 'Plain result');
  assert.deepEqual(errors, []);
}));

test('a command page follows standard CGI links and GET forms', { timeout: 180000 }, () => withWindow('wangcai-preview-cgi-standard', lists, async ({ home, page, errors }) => {
  const scripts = join(home, 'scripts');
  mkdirSync(scripts);
  const standard = join(scripts, 'standard.sh');
  writeFileSync(standard, [
    '#!/bin/sh',
    "printf 'Content-Type: text/html; charset=utf-8\\n\\n'",
    'case "$QUERY_STRING" in',
    "  prefix=*) printf '<h1>Prefix %s</h1><a href=\"?\">refresh</a>' \"$QUERY_STRING\" ;;",
    "  view=*) printf '<h1>View %s</h1><a href=\"?\">refresh</a><a href=\"\">empty</a><form method=\"get\"><button type=\"submit\">空表单</button></form>' \"$QUERY_STRING\" ;;",
    "  *) printf '<h1>Home</h1><a href=\"standard.sh?view=objects\">objects</a><a href=\"?view=relative\">relative</a><a href=\"\">empty</a><form method=\"get\"><label>前缀 <input name=\"prefix\" value=\"blog/\"></label><button type=\"submit\">浏览</button></form><form method=\"get\" action=\"standard.sh?ignored=1\"><label>查询 <input name=\"prefix\" value=\"query/\"></label><button type=\"submit\">带查询提交</button></form><form method=\"get\" action=\"standard.sh?ignored=2\"><label>覆盖 <input name=\"prefix\" value=\"override/\"></label><button type=\"submit\" formaction=\"other.sh?ignored=3\">覆盖提交</button></form><form method=\"post\" action=\"standard.sh?post=1\"><button type=\"submit\">POST</button></form><form method=\"post\" action=\"standard.sh?ignored=4\"><label>覆盖方法 <input name=\"prefix\" value=\"method/\"></label><button type=\"submit\" formmethod=\"get\">覆盖方法提交</button></form><form method=\"get\" action=\"other.sh?ignored=5\"><label>空地址 <input name=\"prefix\" value=\"emptyaction/\"></label><button type=\"submit\" formaction=\"\">空地址提交</button></form><form method=\"post\" action=\"standard.sh?ignored=6\"><label>空方法 <input name=\"prefix\" value=\"emptymethod/\"></label><button type=\"submit\" formmethod=\"\">空方法提交</button></form>' ;;",
    'esac',
    '',
  ].join('\n'));
  chmodSync(standard, 0o755);
  const other = join(scripts, 'other.sh');
  writeFileSync(other, [
    '#!/bin/sh',
    "printf 'Content-Type: text/html; charset=utf-8\\n\\n'",
    "printf '<h1>Other %s</h1><a href=\"?\">refresh</a>' \"$QUERY_STRING\"",
    '',
  ].join('\n'));
  chmodSync(other, 0o755);
  const outside = mkdtempSync(join(tmpdir(), 'wangcai-preview-cgi-abs-'));
  try {
    mkdirSync(join(outside, 'deep'));
    const absolute = join(outside, 'deep', 'abs.sh');
    const sibling = join(outside, 'sibling.sh');
    const child = join(outside, 'deep', 'child.sh');
    writeFileSync(absolute, [
      '#!/bin/sh',
      "printf 'Content-Type: text/html; charset=utf-8\\n\\n'",
      'case "$QUERY_STRING" in',
      "  view=*) printf '<h1>Abs %s</h1><a href=\"../sibling.sh?from=parent\">parent</a><a href=\"child.sh?from=child\">nested</a><a href=\"?view=self\">self</a>' \"$QUERY_STRING\" ;;",
      "  *) printf '<h1>Abs home</h1><a href=\"../sibling.sh?from=parent\">parent</a><a href=\"child.sh?from=child\">nested</a><a href=\"?view=self\">self</a>' ;;",
      'esac',
      '',
    ].join('\n'));
    chmodSync(absolute, 0o755);
    writeFileSync(sibling, [
      '#!/bin/sh',
      "printf 'Content-Type: text/html; charset=utf-8\\n\\n'",
      "printf '<h1>Sibling %s</h1><a href=\"?\">refresh</a>' \"$QUERY_STRING\"",
      '',
    ].join('\n'));
    chmodSync(sibling, 0o755);
    writeFileSync(child, [
      '#!/bin/sh',
      "printf 'Content-Type: text/html; charset=utf-8\\n\\n'",
      "printf '<h1>Nested %s</h1>' \"$QUERY_STRING\"",
      '',
    ].join('\n'));
    chmodSync(child, 0o755);
    await openPreview(page);
    const address = panel(page).locator('.preview-path');
    await address.fill('cgi://scripts/standard.sh');
    await address.press('Enter');
    let frame = panel(page).locator('.preview-frame').contentFrame();
    await frame.getByRole('heading', { name: 'Home' }).waitFor();
    await frame.getByRole('link', { name: 'empty' }).click();
    frame = panel(page).locator('.preview-frame').contentFrame();
    await frame.getByRole('heading', { name: 'Home' }).waitFor();
    await until(async () => (await address.inputValue()) === 'cgi://scripts/standard.sh');
    await frame.getByRole('link', { name: 'relative' }).click();
    frame = panel(page).locator('.preview-frame').contentFrame();
    await frame.getByRole('heading', { name: 'View view=relative' }).waitFor();
    await until(async () => (await address.inputValue()) === 'cgi://scripts/standard.sh?view=relative');
    await frame.getByRole('link', { name: 'refresh' }).click();
    frame = panel(page).locator('.preview-frame').contentFrame();
    await frame.getByRole('heading', { name: 'Home' }).waitFor();
    await until(async () => (await address.inputValue()) === 'cgi://scripts/standard.sh');
    await frame.getByRole('link', { name: 'objects' }).click();
    frame = panel(page).locator('.preview-frame').contentFrame();
    await frame.getByRole('heading', { name: 'View view=objects' }).waitFor();
    await until(async () => (await address.inputValue()) === 'cgi://scripts/standard.sh?view=objects');
    await frame.getByRole('link', { name: 'empty' }).click();
    frame = panel(page).locator('.preview-frame').contentFrame();
    await frame.getByRole('heading', { name: 'View view=objects' }).waitFor();
    await until(async () => (await address.inputValue()) === 'cgi://scripts/standard.sh?view=objects');
    await frame.getByRole('button', { name: '空表单' }).click();
    frame = panel(page).locator('.preview-frame').contentFrame();
    await frame.getByRole('heading', { name: 'Home' }).waitFor();
    await until(async () => (await address.inputValue()) === 'cgi://scripts/standard.sh');
    await panel(page).getByRole('button', { name: '后退' }).click();
    frame = panel(page).locator('.preview-frame').contentFrame();
    await frame.getByRole('heading', { name: 'View view=objects' }).waitFor();
    await until(async () => (await address.inputValue()) === 'cgi://scripts/standard.sh?view=objects');
    await panel(page).getByRole('button', { name: '后退' }).click();
    frame = panel(page).locator('.preview-frame').contentFrame();
    await frame.getByRole('heading', { name: 'Home' }).waitFor();
    await until(async () => (await address.inputValue()) === 'cgi://scripts/standard.sh');
    await panel(page).getByRole('button', { name: '前进' }).click();
    frame = panel(page).locator('.preview-frame').contentFrame();
    await frame.getByRole('heading', { name: 'View view=objects' }).waitFor();
    await until(async () => (await address.inputValue()) === 'cgi://scripts/standard.sh?view=objects');
    await frame.getByRole('link', { name: 'refresh' }).click();
    frame = panel(page).locator('.preview-frame').contentFrame();
    await frame.getByRole('heading', { name: 'Home' }).waitFor();
    await until(async () => (await address.inputValue()) === 'cgi://scripts/standard.sh');
    await frame.getByLabel('前缀').fill('images/');
    await frame.getByRole('button', { name: '浏览' }).click();
    frame = panel(page).locator('.preview-frame').contentFrame();
    await frame.getByRole('heading', { name: 'Prefix prefix=images%2F' }).waitFor();
    await until(async () => (await address.inputValue()) === 'cgi://scripts/standard.sh?prefix=images%2F');
    await frame.getByRole('link', { name: 'refresh' }).click();
    frame = panel(page).locator('.preview-frame').contentFrame();
    await frame.getByRole('button', { name: '带查询提交' }).click();
    frame = panel(page).locator('.preview-frame').contentFrame();
    await frame.getByRole('heading', { name: 'Prefix prefix=query%2F' }).waitFor();
    await until(async () => (await address.inputValue()) === 'cgi://scripts/standard.sh?prefix=query%2F');
    await frame.getByRole('link', { name: 'refresh' }).click();
    frame = panel(page).locator('.preview-frame').contentFrame();
    await frame.getByRole('button', { name: '覆盖提交' }).click();
    frame = panel(page).locator('.preview-frame').contentFrame();
    await frame.getByRole('heading', { name: 'Other prefix=override%2F' }).waitFor();
    await until(async () => (await address.inputValue()) === 'cgi://scripts/other.sh?prefix=override%2F');
    await address.fill('cgi://scripts/standard.sh');
    await address.press('Enter');
    frame = panel(page).locator('.preview-frame').contentFrame();
    await frame.getByRole('heading', { name: 'Home' }).waitFor();
    await frame.getByRole('button', { name: 'POST' }).click();
    await page.waitForTimeout(300);
    assert.equal(await address.inputValue(), 'cgi://scripts/standard.sh');
    assert.equal(await frame.getByRole('heading', { name: 'Home' }).isVisible(), true);
    await frame.getByRole('button', { name: '覆盖方法提交' }).click();
    frame = panel(page).locator('.preview-frame').contentFrame();
    await frame.getByRole('heading', { name: 'Prefix prefix=method%2F' }).waitFor();
    await until(async () => (await address.inputValue()) === 'cgi://scripts/standard.sh?prefix=method%2F');
    await frame.getByRole('link', { name: 'refresh' }).click();
    frame = panel(page).locator('.preview-frame').contentFrame();
    await frame.getByRole('button', { name: '空地址提交' }).click();
    frame = panel(page).locator('.preview-frame').contentFrame();
    await frame.getByRole('heading', { name: 'Prefix prefix=emptyaction%2F' }).waitFor();
    await until(async () => (await address.inputValue()) === 'cgi://scripts/standard.sh?prefix=emptyaction%2F');
    await frame.getByRole('link', { name: 'refresh' }).click();
    frame = panel(page).locator('.preview-frame').contentFrame();
    await frame.getByRole('button', { name: '空方法提交' }).click();
    frame = panel(page).locator('.preview-frame').contentFrame();
    await frame.getByRole('heading', { name: 'Prefix prefix=emptymethod%2F' }).waitFor();
    await until(async () => (await address.inputValue()) === 'cgi://scripts/standard.sh?prefix=emptymethod%2F');
    await frame.getByRole('link', { name: 'refresh' }).click();
    frame = panel(page).locator('.preview-frame').contentFrame();
    await address.fill(`cgi://${absolute}`);
    await address.press('Enter');
    frame = panel(page).locator('.preview-frame').contentFrame();
    await frame.getByRole('heading', { name: 'Abs home' }).waitFor();
    assert.equal(await address.inputValue(), `cgi://${absolute}`);
    await frame.getByRole('link', { name: 'parent' }).click();
    frame = panel(page).locator('.preview-frame').contentFrame();
    await frame.getByRole('heading', { name: 'Sibling from=parent' }).waitFor();
    await until(async () => (await address.inputValue()) === `cgi://${sibling}?from=parent`);
    await panel(page).getByRole('button', { name: '后退' }).click();
    frame = panel(page).locator('.preview-frame').contentFrame();
    await frame.getByRole('heading', { name: 'Abs home' }).waitFor();
    await frame.getByRole('link', { name: 'nested' }).click();
    frame = panel(page).locator('.preview-frame').contentFrame();
    await frame.getByRole('heading', { name: 'Nested from=child' }).waitFor();
    await until(async () => (await address.inputValue()) === `cgi://${child}?from=child`);
    await panel(page).getByRole('button', { name: '后退' }).click();
    frame = panel(page).locator('.preview-frame').contentFrame();
    await frame.getByRole('link', { name: 'self' }).click();
    frame = panel(page).locator('.preview-frame').contentFrame();
    await frame.getByRole('heading', { name: 'Abs view=self' }).waitFor();
    await until(async () => (await address.inputValue()) === `cgi://${absolute}?view=self`);
    assert.deepEqual(errors, []);
  } finally {
    rmSync(outside, { recursive: true, force: true });
  }
}));

test('a cgi onclick from another plugin opens its page here, and other content clicks are ignored', { timeout: 180000 }, () => withWindow('wangcai-preview-cgi-click', lists, async ({ home, page, errors }) => {
  const scripts = join(home, 'scripts');
  mkdirSync(scripts);
  const gen = join(scripts, 'gen.sh');
  writeFileSync(gen, '#!/bin/sh\nprintf \'<h1>Linked %s</h1>\' "$QUERY_STRING"\n');
  chmodSync(gen, 0o755);
  await openPreview(page);
  const workspaceId = await page.evaluate(async () => (await window.wangcai.call('request', 'terminal-agent', 'config')).active);
  const click = { type: 'cgi', uri: 'cgi://scripts/gen.sh?from=click', machine, workspaceId, cwd: home };
  await page.evaluate((payload) => window.wangcai.call('publish', 'onclick', payload, 'window'), click);
  const frame = panel(page).locator('.preview-frame').contentFrame();
  await frame.getByRole('heading', { name: 'Linked from=click' }).waitFor();
  await until(async () => (await panel(page).locator('.preview-path').inputValue()) === 'cgi://scripts/gen.sh?from=click');
  // A content this view does not draw does not replace the page.
  await page.evaluate((payload) => window.wangcai.call('publish', 'onclick', payload, 'window'), {
    type: 'exec', uri: 'exec://git%20status', machine, workspaceId, cwd: home,
  });
  await page.waitForTimeout(200);
  assert.equal(await panel(page).locator('.preview-path').inputValue(), 'cgi://scripts/gen.sh?from=click');
  assert.deepEqual(errors, []);
}));

test('a preview tab waits for a workspace before appearing, then receives files in that workspace', { timeout: 180000 }, () => withWindow('wangcai-preview-rebound', lists, async ({ home, page, errors }) => {
  const path = join(home, 'notes.md');
  writeFileSync(path, '# Workspace notes\n');
  await page.locator('.workspaces').waitFor();
  assert.equal(await page.locator('.sidebar-tab').count(), 0, 'no workspace draws no tabs');
  assert.equal(await page.locator('.sidebar-right').isVisible(), false, 'and hides the sidebar');
  await createWorkspace(page);
  await showView(page);
  await panel(page).locator('.preview-path').waitFor();
  await send(page, { type: 'file', machine, path });
  await panel(page).getByRole('heading', { name: 'Workspace notes' }).waitFor();
  assert.equal(await panel(page).locator('.preview-path').inputValue(), path);
  assert.deepEqual(errors, []);
}));

test('a file that cannot be read says so in the window corner and the plugin log', { timeout: 180000 }, () => withWindow('wangcai-preview-read-error', lists, async ({ home, page, errors }) => {
  await openPreview(page);
  const missing = join(home, 'missing.md');
  await send(page, { type: 'file', machine, path: missing });
  // The read failure is a card in the window's corner, not a bar in the tab.
  const card = page.locator('.notification.error').first();
  await card.waitFor();
  // The card names its plugin above the message; the log holds the message alone.
  const message = await card.locator('.notification-text').innerText();
  assert.ok(message.length > 0);
  assert.equal(await panel(page).locator('[role=alert]').count(), 0);
  // The tab keeps a small lasting mark of the failure, not the loading placeholder and not a bar of error text.
  const cue = panel(page).locator('.preview-message').filter({ hasText: '读取失败' });
  await cue.waitFor();
  assert.equal(await panel(page).locator('.preview-message').filter({ hasText: '正在读取…' }).count(), 0);
  // The corner card leaves on its own after a few seconds; the mark in the tab stays, so the failure is not
  // mistaken for a read still underway once the card is gone.
  await card.waitFor({ state: 'hidden' });
  await cue.waitFor();
  // notify writes the plugin's log as well, so the same line is in the log file.
  const log = readFileSync(join(home, '.local/share/wangcai/logs/preview.log'), 'utf8');
  assert.ok(log.includes(`[error] ${message}`));
  assert.deepEqual(errors, []);
}));

test('a failed read can be retried with the reload button', { timeout: 180000 }, () => withWindow('wangcai-preview-reload', lists, async ({ home, page, errors }) => {
  const written = join(home, 'retry.md');
  await openPreview(page);
  const reload = panel(page).getByRole('button', { name: '刷新' });
  assert.equal(await reload.isDisabled(), true);
  await send(page, { type: 'file', machine, path: written });
  await panel(page).locator('.preview-message').filter({ hasText: '读取失败' }).waitFor();
  assert.equal(await reload.isDisabled(), false);
  writeFileSync(written, '# Retried title\n');
  await reload.click();
  await panel(page).getByRole('heading', { name: 'Retried title' }).waitFor();
  assert.deepEqual(errors, []);
}));

test('a CSV page filters rows and deletes rows and columns back to the file', { timeout: 180000 }, () => withWindow('wangcai-preview-csv', lists, async ({ home, page, errors }) => {
  const written = join(home, 'data.csv');
  writeFileSync(written, 'name,role,city\nAlice,dev,Paris\nBob,ops,Berlin\nCara,dev,Paris\n');
  await openPreview(page);
  await send(page, { type: 'file', machine, path: written });
  const grid = panel(page).locator('.preview-csv');
  await grid.locator('table').waitFor();
  assert.equal(await grid.getByRole('textbox', { name: '过滤 role' }).count(), 0);
  assert.equal(await grid.locator('.preview-csv-count').count(), 0);
  const bodyRows = () => grid.locator('tbody tr').count();
  writeFileSync(written, 'name,role,city\nAlice,dev,Paris\nBob,ops,Berlin\nCara,dev,Paris\nDan,qa,Rome\n');
  await until(async () => (await bodyRows()) === 4);
  await until(async () => (await grid.locator('td.preview-csv-cell').filter({ hasText: /^Dan$/ }).count()) === 1);
  writeFileSync(written, 'name,role,city\nAlice,dev,Paris\nBob,ops,Berlin\nCara,dev,Paris\n');
  await until(async () => (await bodyRows()) === 3);
  const filterButton = grid.getByRole('button', { name: '过滤列 role' });
  await filterButton.click();
  const roleField = grid.getByRole('group', { name: 'role' });
  const roleInput = grid.getByRole('textbox', { name: '过滤 role' });
  assert.equal(await roleField.getByRole('option').count(), 0);
  await roleInput.focus();
  assert.deepEqual(await roleField.getByRole('option').allTextContents(), ['dev', 'ops']);
  await roleInput.fill('d');
  assert.deepEqual(await roleField.getByRole('option').allTextContents(), ['dev']);
  await page.keyboard.press('Tab');
  assert.equal(await roleField.getByRole('option', { name: 'dev', exact: true }).evaluate((element) => document.activeElement === element), true);
  await page.keyboard.press('Enter');
  await until(async () => (await bodyRows()) === 2);
  assert.equal(await roleInput.inputValue(), '="dev"');
  assert.equal(await roleField.getByRole('option').count(), 0);
  assert.equal(await roleInput.evaluate((element) => document.activeElement === element), true);
  await roleInput.fill('');
  await until(async () => (await roleField.getByRole('option').count()) === 2);
  const optionsBox = await roleField.locator('.preview-csv-filter-options').boundingBox();
  await page.mouse.click(optionsBox.x + 2, optionsBox.y + 2);
  assert.equal(await roleField.getByRole('option').count(), 2);
  assert.equal(await roleInput.evaluate((element) => document.activeElement === element), true);
  await roleField.evaluate((field) => { field.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })); });
  await page.evaluate(() => window.dispatchEvent(new Event('blur')));
  await roleInput.evaluate((element) => element.blur());
  await until(async () => (await roleField.getByRole('option').count()) === 0);
  await roleInput.focus();
  await until(async () => (await roleField.getByRole('option').count()) === 2);
  await roleField.getByRole('option', { name: 'ops', exact: true }).click();
  await until(async () => (await bodyRows()) === 1);
  assert.equal(await roleInput.inputValue(), '="ops"');

  await roleInput.fill('ops');
  await roleInput.press('Enter');
  await until(async () => (await filterButton.getAttribute('aria-expanded')) === 'false');
  assert.equal(await page.evaluate(() => document.activeElement?.classList.contains('preview-csv')), true);
  assert.match(await filterButton.getAttribute('class'), /preview-csv-filter-btn-active/);
  assert.equal(await grid.getByRole('textbox', { name: '过滤 role' }).count(), 0);
  await until(async () => (await bodyRows()) === 1);

  await grid.locator('thead th').filter({ hasText: 'role' }).click({ button: 'right' });
  await grid.getByRole('menuitem', { name: '左侧插入列' }).click();
  await until(async () => readFileSync(written, 'utf8') === 'name,,role,city\nAlice,,dev,Paris\nBob,,ops,Berlin\nCara,,dev,Paris\n');
  await until(async () => (await grid.locator('.preview-csv-col-name').allTextContents()).join(',') === 'name,列 2,role,city');
  await until(async () => (await bodyRows()) === 1);
  await page.waitForTimeout(300);
  await grid.locator('thead th').filter({ hasText: '列 2' }).click({ button: 'right' });
  await grid.getByRole('menuitem', { name: '删除列' }).click();
  await until(async () => readFileSync(written, 'utf8') === 'name,role,city\nAlice,dev,Paris\nBob,ops,Berlin\nCara,dev,Paris\n');
  await until(async () => (await grid.locator('.preview-csv-col-name').allTextContents()).join(',') === 'name,role,city');
  await page.waitForTimeout(300);

  await grid.locator('td.preview-csv-cell').filter({ hasText: /^Bob$/ }).click({ button: 'right' });
  await grid.getByRole('menuitem', { name: '删除行' }).click();
  await until(async () => readFileSync(written, 'utf8') === 'name,role,city\nAlice,dev,Paris\nCara,dev,Paris\n');
  await until(async () => (await grid.locator('.preview-csv td').filter({ hasText: 'Bob' }).count()) === 0);
  await grid.locator('thead th').filter({ hasText: 'role' }).click({ button: 'right' });
  await grid.getByRole('menuitem', { name: '删除列' }).click();
  await until(async () => readFileSync(written, 'utf8') === 'name,city\nAlice,Paris\nCara,Paris\n');
  await until(async () => (await grid.locator('.preview-csv-col-name').allTextContents()).join(',') === 'name,city');

  const nameFilter = grid.getByRole('button', { name: '过滤列 name' });
  await nameFilter.click();
  await grid.getByRole('textbox', { name: '过滤 name' }).waitFor();
  await nameFilter.click({ button: 'right' });
  await grid.getByRole('menuitem', { name: '左侧插入列' }).click();
  await until(async () => readFileSync(written, 'utf8') === ',name,city\n,Alice,Paris\n,Cara,Paris\n');
  await until(async () => (await grid.locator('.preview-csv-col-name').allTextContents()).join(',') === '列 1,name,city');
  assert.equal(await grid.getByRole('textbox', { name: '过滤 name' }).count(), 0);
  await grid.locator('thead th').filter({ hasText: '列 1' }).click({ button: 'right' });
  await grid.getByRole('menuitem', { name: '删除列' }).click();
  await until(async () => readFileSync(written, 'utf8') === 'name,city\nAlice,Paris\nCara,Paris\n');

  writeFileSync(written, 'name,city\nx');
  await until(async () => (await bodyRows()) === 1 && (await grid.locator('td.preview-csv-cell').filter({ hasText: /^x$/ }).count()) === 1);
  await grid.locator('thead th').filter({ hasText: 'name' }).click({ button: 'right' });
  await grid.getByRole('menuitem', { name: '删除列' }).click();
  await until(async () => readFileSync(written, 'utf8') === 'city\n\n');
  await page.waitForTimeout(300);
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+Z' : 'Control+Z');
  await until(async () => readFileSync(written, 'utf8') === 'name,city\nx');

  writeFileSync(written, 'a\n""');
  await until(async () => (await grid.locator('.preview-csv-col-name').allTextContents()).join(',') === 'a' && (await bodyRows()) === 1);
  await grid.locator('tbody tr td.preview-csv-cell').first().dblclick();
  const blankEditor = grid.locator('textarea.preview-csv-editor');
  await blankEditor.waitFor();
  await blankEditor.fill('x');
  await blankEditor.press('Enter');
  await until(async () => readFileSync(written, 'utf8') === 'a\nx');
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+Z' : 'Control+Z');
  await until(async () => readFileSync(written, 'utf8') === 'a\n\n');
  await until(async () => (await grid.locator('td.preview-csv-cell').filter({ hasText: /^x$/ }).count()) === 0);

  writeFileSync(written, '');
  await until(async () => (await grid.locator('.preview-csv-empty').count()) === 1);
  await grid.getByRole('button', { name: '新增行', exact: true }).click();
  await until(async () => readFileSync(written, 'utf8') === '\n\n');
  await until(async () => (await grid.locator('.preview-csv-col-name').allTextContents()).join(',') === '列 1' && (await bodyRows()) === 1);
  await page.waitForTimeout(300);

  writeFileSync(written, '');
  await until(async () => (await grid.locator('.preview-csv-empty').count()) === 1);
  await grid.getByRole('button', { name: '新增列', exact: true }).click();
  await until(async () => readFileSync(written, 'utf8') === '\n');
  await until(async () => (await grid.locator('.preview-csv-col-name').allTextContents()).join(',') === '列 1' && (await bodyRows()) === 0);
  const singleHeader = grid.locator('thead th').first();
  assert.ok((await singleHeader.boundingBox()).width < 72);
  const singleResizer = grid.getByRole('separator', { name: '调整列 列 1 宽度' });
  const singleMinWidth = await columnMinWidth(singleHeader);
  const singleBox = await singleResizer.boundingBox();
  await page.mouse.move(singleBox.x + singleBox.width / 2, singleBox.y + singleBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(singleBox.x - 500, singleBox.y + singleBox.height / 2, { steps: 5 });
  await page.mouse.up();
  await until(async () => Math.abs((await singleHeader.boundingBox()).width - singleMinWidth) < 1);
  await grid.getByRole('button', { name: '新增行', exact: true }).click();
  await until(async () => readFileSync(written, 'utf8') === '\n\n');
  await until(async () => (await bodyRows()) === 1);
  assert.ok(Math.abs((await grid.locator('thead th').first().boundingBox()).width - singleMinWidth) < 1);
  const singleMaxWidth = await grid.locator('.preview-csv-viewport').evaluate((element) => Math.floor((element.clientWidth - 16) / 2));
  assert.ok(singleMaxWidth > singleMinWidth * 2);
  const singleHeaderBox = await singleHeader.boundingBox();
  const maxBox = await singleResizer.boundingBox();
  await page.mouse.move(maxBox.x + maxBox.width / 2, maxBox.y + maxBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(singleHeaderBox.x + singleMaxWidth, maxBox.y + maxBox.height / 2, { steps: 5 });
  await page.mouse.up();
  await until(async () => Math.abs((await singleHeader.boundingBox()).width - singleMaxWidth) < 2);
  const backBox = await singleResizer.boundingBox();
  await page.mouse.move(backBox.x + backBox.width / 2, backBox.y + backBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(singleHeaderBox.x, backBox.y + backBox.height / 2, { steps: 5 });
  await page.mouse.up();
  await until(async () => Math.abs((await singleHeader.boundingBox()).width - singleMinWidth) < 1);

  const pasteTwoColumns = () => page.evaluate(() => {
    const data = new DataTransfer();
    data.setData('text/plain', 'P\tQ');
    document.activeElement?.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  });
  await grid.locator('tbody tr td.preview-csv-cell').first().click();
  await pasteTwoColumns();
  await until(async () => readFileSync(written, 'utf8') === ',\nP,Q\n');
  const secondHeader = grid.locator('thead th').nth(1);
  const secondInitialWidth = (await secondHeader.boundingBox()).width;
  const secondResizer = grid.getByRole('separator', { name: '调整列 列 2 宽度' });
  const secondResizeBox = await secondResizer.boundingBox();
  await page.mouse.move(secondResizeBox.x + secondResizeBox.width / 2, secondResizeBox.y + secondResizeBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(secondResizeBox.x + secondResizeBox.width / 2 + 80, secondResizeBox.y + secondResizeBox.height / 2, { steps: 5 });
  await page.mouse.up();
  await until(async () => (await secondHeader.boundingBox()).width > secondInitialWidth + 60);
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+Z' : 'Control+Z');
  await until(async () => readFileSync(written, 'utf8') === '\n\n');
  await grid.locator('tbody tr td.preview-csv-cell').first().click();
  await pasteTwoColumns();
  await until(async () => readFileSync(written, 'utf8') === ',\nP,Q\n');
  assert.ok(Math.abs((await grid.locator('thead th').nth(1).boundingBox()).width - secondInitialWidth) < 2);
  assert.deepEqual(errors, []);
}));

test('a CSV page copies a cell, inserts rows and drags rows and columns back to the file', { timeout: 180000 }, () => withHome('wangcai-preview-csv-edit', lists, async ({ home, open }) => {
  const errors = [];
  const written = join(home, 'data.csv');
  const original = 'name,role\nAlice,dev\nBob,ops\nCara,qe\n';
  writeFileSync(written, original);
  const { desktop, page } = await open();
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
  await openPreview(page);
  await send(page, { type: 'file', machine, path: written });
  const grid = panel(page).locator('.preview-csv');
  await grid.locator('table').waitFor();
  await grid.getByRole('button', { name: '拖动行 1' }).dblclick();
  assert.equal(await grid.locator('.preview-csv-editor').count(), 0);
  const copyKey = process.platform === 'darwin' ? 'Meta+C' : 'Control+C';
  const pasteKey = process.platform === 'darwin' ? 'Meta+V' : 'Control+V';

  const searchButton = panel(page).getByRole('button', { name: '全局搜索' });
  await grid.getByRole('cell', { name: 'dev', exact: true }).click();
  await searchButton.click();
  await page.keyboard.press('Escape');
  assert.equal(await page.evaluate(() => document.activeElement?.classList.contains('preview-csv')), true);
  await page.keyboard.press(copyKey);
  await until(async () => await desktop.evaluate(({ clipboard }) => clipboard.readText()) === 'dev');
  await searchButton.click();
  const searchInput = panel(page).getByRole('textbox', { name: '全局搜索' });
  await searchInput.fill('Bob');
  await until(async () => (await grid.locator('tbody tr').count()) === 1 && (await grid.locator('td.preview-csv-cell').filter({ hasText: /^Bob$/ }).count()) === 1);
  const searchRoleFilter = grid.getByRole('button', { name: '过滤列 role' });
  await searchRoleFilter.click();
  const searchRoleInput = grid.getByRole('textbox', { name: '过滤 role' });
  await searchRoleInput.fill('ops');
  await searchRoleInput.press('Enter');
  await until(async () => (await searchRoleFilter.getAttribute('aria-expanded')) === 'false');
  await until(async () => (await grid.locator('tbody tr').count()) === 1);
  await grid.getByRole('cell', { name: 'ops', exact: true }).click();
  await page.keyboard.press(copyKey);
  await until(async () => await desktop.evaluate(({ clipboard }) => clipboard.readText()) === 'ops');
  await page.keyboard.press('Backspace');
  await until(async () => readFileSync(written, 'utf8') === 'name,role\nAlice,dev\nBob,\nCara,qe\n');
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+Z' : 'Control+Z');
  await until(async () => readFileSync(written, 'utf8') === original);
  await searchRoleFilter.click();
  await grid.getByRole('button', { name: '清除' }).click();
  await grid.getByRole('button', { name: '完成' }).click();
  await searchInput.fill('missing');
  await until(async () => (await grid.locator('tbody tr').count()) === 0 && (await grid.locator('.preview-csv-empty-state').count()) === 1);
  assert.equal(readFileSync(written, 'utf8'), original);
  await searchInput.press('Escape');
  await until(async () => (await grid.locator('tbody tr').count()) === 3);
  assert.equal(await panel(page).getByRole('textbox', { name: '全局搜索' }).count(), 0);

  await panel(page).locator('.preview-path').focus();
  await grid.getByRole('cell', { name: 'dev', exact: true }).click();
  await page.keyboard.press(copyKey);
  await until(async () => await desktop.evaluate(({ clipboard }) => clipboard.readText()) === 'dev');
  await grid.locator('.preview-csv-copied').waitFor();
  await desktop.evaluate(({ clipboard }) => clipboard.writeText('native-stale'));
  await page.evaluate(() => document.execCommand('copy'));
  await until(async () => await desktop.evaluate(({ clipboard }) => clipboard.readText()) === 'dev');
  await page.evaluate(() => {
    const data = new DataTransfer();
    data.setData('text/plain', 'native');
    document.activeElement?.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  });
  await until(async () => readFileSync(written, 'utf8') === 'name,role\nAlice,native\nBob,ops\nCara,qe\n');
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+Z' : 'Control+Z');
  await until(async () => readFileSync(written, 'utf8') === original);

  const devBox = await grid.getByRole('cell', { name: 'dev', exact: true }).boundingBox();
  const opsBox = await grid.getByRole('cell', { name: 'ops', exact: true }).boundingBox();
  await page.mouse.move(devBox.x + devBox.width / 2, devBox.y + devBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(opsBox.x + opsBox.width / 2, opsBox.y + opsBox.height / 2, { steps: 6 });
  await page.mouse.up();
  assert.equal(await grid.locator('.preview-csv-selected').count(), 2);
  await page.keyboard.press(copyKey);
  await until(async () => await desktop.evaluate(({ clipboard }) => clipboard.readText()) === 'dev\nops');
  await desktop.evaluate(({ clipboard }) => clipboard.writeText('stale'));
  await page.keyboard.press(copyKey);
  await until(async () => await desktop.evaluate(({ clipboard }) => clipboard.readText()) === 'dev\nops');

  const corner = grid.getByRole('button', { name: '新增行或列' });
  await corner.click({ button: 'right' });
  await grid.getByRole('menuitem', { name: '新增行' }).click();
  await until(async () => readFileSync(written, 'utf8') === 'name,role\nAlice,dev\nBob,ops\nCara,qe\n,\n');
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+Z' : 'Control+Z');
  await until(async () => readFileSync(written, 'utf8') === original);
  await corner.click({ button: 'right' });
  await grid.getByRole('menuitem', { name: '新增列' }).click();
  await until(async () => readFileSync(written, 'utf8') === 'name,role,\nAlice,dev,\nBob,ops,\nCara,qe,\n');
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+Z' : 'Control+Z');
  await until(async () => readFileSync(written, 'utf8') === original);

  const bob = () => grid.locator('tbody tr').filter({ hasText: 'Bob' });
  await bob().locator('td.preview-csv-cell').filter({ hasText: /^Bob$/ }).click({ button: 'right' });
  await grid.getByRole('menuitem', { name: '向上插入一行' }).click();
  assert.equal(await page.evaluate(() => document.activeElement?.classList.contains('preview-csv')), true);
  await until(async () => readFileSync(written, 'utf8') === 'name,role\nAlice,dev\n,\nBob,ops\nCara,qe\n');
  await until(async () => (await grid.locator('tbody tr').count()) === 4);
  const rowHeights = await grid.locator('tbody tr').evaluateAll((rows) => rows.map((row) => row.getBoundingClientRect().height));
  assert.ok(Math.abs(rowHeights[1] - rowHeights[0]) < 2);
  await page.waitForTimeout(300);
  await grid.locator('tbody tr').nth(1).locator('td').first().click({ button: 'right' });
  await grid.getByRole('menuitem', { name: '删除行' }).click();
  await until(async () => readFileSync(written, 'utf8') === original);
  await until(async () => (await grid.locator('tbody tr').count()) === 3
    && (await grid.getByRole('button', { name: '拖动行 2' }).count()) === 1);
  await page.waitForTimeout(300);

  await bob().locator('td.preview-csv-cell').filter({ hasText: /^Bob$/ }).click({ button: 'right' });
  await grid.getByRole('menuitem', { name: '向下插入一行' }).click();
  await until(async () => readFileSync(written, 'utf8') === 'name,role\nAlice,dev\nBob,ops\n,\nCara,qe\n');
  await until(async () => (await grid.locator('tbody tr').count()) === 4);
  await page.waitForTimeout(300);
  await grid.locator('tbody tr').nth(2).locator('td').first().click({ button: 'right' });
  await grid.getByRole('menuitem', { name: '删除行' }).click();
  await until(async () => readFileSync(written, 'utf8') === original);
  await until(async () => (await grid.locator('tbody tr').count()) === 3
    && (await grid.getByRole('button', { name: '拖动行 2' }).count()) === 1);
  await page.waitForTimeout(300);

  const aliceRow = grid.locator('tbody tr').filter({ hasText: 'Alice' });
  await grid.getByRole('button', { name: '拖动行 2' }).dragTo(aliceRow, { targetPosition: { x: 20, y: 3 } });
  await until(async () => readFileSync(written, 'utf8') === 'name,role\nBob,ops\nAlice,dev\nCara,qe\n');
  await until(async () => (await grid.locator('tbody tr').first().innerText()).includes('Bob'));
  await page.waitForTimeout(300);

  const filterButton = grid.getByRole('button', { name: '过滤列 role' });
  await filterButton.click();
  const roleInput = grid.getByRole('textbox', { name: '过滤 role' });
  await roleInput.fill('ops');
  await roleInput.press('Enter');
  await until(async () => (await filterButton.getAttribute('aria-expanded')) === 'false');
  assert.match(await filterButton.getAttribute('class'), /preview-csv-filter-btn-active/);
  await until(async () => (await grid.locator('tbody tr').count()) === 1);
  assert.equal(await grid.getByRole('button', { name: '拖动行 1' }).getAttribute('aria-disabled'), 'true');

  const roleHeader = grid.locator('thead th').nth(1);
  const headerBox = await roleHeader.boundingBox();
  await grid.getByRole('button', { name: '拖动列 name' }).dragTo(roleHeader, { targetPosition: { x: headerBox.width - 4, y: 10 } });
  await until(async () => readFileSync(written, 'utf8') === 'role,name\nops,Bob\ndev,Alice\nqe,Cara\n');
  await until(async () => (await grid.locator('.preview-csv-col-name').allTextContents()).join(',') === 'role,name');
  assert.equal(await grid.locator('tbody tr').count(), 1);
  assert.equal(await grid.locator('td.preview-csv-cell').filter({ hasText: /^ops$/ }).count(), 1);

  const nameColumnWidth = (await grid.locator('thead th').nth(1).boundingBox()).width;
  await grid.locator('td.preview-csv-cell').filter({ hasText: /^Bob$/ }).dblclick();
  const cellEditor = grid.locator('textarea.preview-csv-editor');
  await cellEditor.waitFor();
  assert.equal(await grid.getByRole('button', { name: /^拖动行 \d+$/ }).count(), 0);
  assert.ok(Math.abs((await grid.locator('thead th').nth(1).boundingBox()).width - nameColumnWidth) < 1);
  await cellEditor.fill('Bobby');
  await cellEditor.press('Enter');
  assert.equal(await page.evaluate(() => document.activeElement?.classList.contains('preview-csv')), true);
  await until(async () => readFileSync(written, 'utf8') === 'role,name\nops,Bobby\ndev,Alice\nqe,Cara\n');
  await until(async () => (await grid.locator('td.preview-csv-cell').filter({ hasText: /^Bobby$/ }).count()) === 1);

  const editedNameColumnWidth = (await grid.locator('thead th').nth(1).boundingBox()).width;
  await grid.locator('.preview-csv-col-name').filter({ hasText: /^name$/ }).dblclick();
  const headerEditor = grid.locator('input.preview-csv-editor-head');
  await headerEditor.waitFor();
  assert.ok(Math.abs((await grid.locator('thead th').nth(1).boundingBox()).width - editedNameColumnWidth) < 1);
  await headerEditor.fill('full name');
  await headerEditor.press('Enter');
  await until(async () => readFileSync(written, 'utf8') === 'role,full name\nops,Bobby\ndev,Alice\nqe,Cara\n');
  await until(async () => (await grid.locator('.preview-csv-col-name').allTextContents()).join(',') === 'role,full name');

  const roleColumnHeader = grid.locator('thead th').nth(0);
  const fullNameHeader = grid.locator('thead th').nth(1);
  const roleWidthBeforeResize = (await roleColumnHeader.boundingBox()).width;
  const fullNameWidthBeforeRoleResize = (await fullNameHeader.boundingBox()).width;
  const roleResizer = grid.getByRole('separator', { name: '调整列 role 宽度' });
  const roleResizeBox = await roleResizer.boundingBox();
  await page.mouse.move(roleResizeBox.x + roleResizeBox.width / 2, roleResizeBox.y + roleResizeBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(roleResizeBox.x + roleResizeBox.width / 2 - 40, roleResizeBox.y + roleResizeBox.height / 2, { steps: 5 });
  await page.mouse.up();
  await until(async () => (await roleColumnHeader.boundingBox()).width < roleWidthBeforeResize - 20);
  assert.ok(Math.abs((await fullNameHeader.boundingBox()).width - fullNameWidthBeforeRoleResize) < 2);
  const roleWidthBeforeFullNameResize = (await roleColumnHeader.boundingBox()).width;
  const beforeResize = (await fullNameHeader.boundingBox()).width;
  const resizer = grid.getByRole('separator', { name: '调整列 full name 宽度' });
  await resizer.dblclick();
  assert.ok(Math.abs((await fullNameHeader.boundingBox()).width - beforeResize) < 0.5);
  const resizeBox = await resizer.boundingBox();
  await page.mouse.move(resizeBox.x + resizeBox.width / 2, resizeBox.y + resizeBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(resizeBox.x + resizeBox.width / 2 - 60, resizeBox.y + resizeBox.height / 2, { steps: 5 });
  await page.mouse.up();
  await until(async () => (await fullNameHeader.boundingBox()).width < beforeResize - 40);
  assert.ok(Math.abs((await roleColumnHeader.boundingBox()).width - roleWidthBeforeFullNameResize) < 2);
  const resizedWidth = (await fullNameHeader.boundingBox()).width;
  await grid.locator('.preview-csv-col-name').filter({ hasText: /^full name$/ }).dblclick();
  const resizedHeaderEditor = grid.locator('input.preview-csv-editor-head');
  await resizedHeaderEditor.waitFor();
  assert.ok(Math.abs((await fullNameHeader.boundingBox()).width - resizedWidth) < 1);
  await resizedHeaderEditor.press('Escape');
  const fullNameMinWidth = await columnMinWidth(fullNameHeader);
  const resizedBox = await resizer.boundingBox();
  await page.mouse.move(resizedBox.x + resizedBox.width / 2, resizedBox.y + resizedBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(resizedBox.x - 400, resizedBox.y + resizedBox.height / 2, { steps: 5 });
  await page.mouse.up();
  await until(async () => Math.abs((await fullNameHeader.boundingBox()).width - fullNameMinWidth) < 1);
  const minimumWidth = (await fullNameHeader.boundingBox()).width;
  assert.ok(Math.abs(minimumWidth - fullNameMinWidth) < 1.5);
  await resizer.dblclick();
  await until(async () => Math.abs((await fullNameHeader.boundingBox()).width - beforeResize) < 1);
  assert.ok(Math.abs((await roleColumnHeader.boundingBox()).width - roleWidthBeforeFullNameResize) < 2);

  await filterButton.click();
  await grid.getByRole('button', { name: '清除' }).click();
  await grid.getByRole('button', { name: '完成' }).click();
  await until(async () => (await grid.locator('tbody tr').count()) === 3);
  await desktop.evaluate(({ clipboard }, text) => clipboard.writeText(text), 'A1\tB1\r\nA2\tB2\r\nA3\tB3');
  await panel(page).locator('.preview-path').focus();
  await grid.locator('td.preview-csv-cell').filter({ hasText: /^Alice$/ }).click();
  assert.equal(await desktop.evaluate(({ clipboard }) => clipboard.readText()), 'A1\tB1\r\nA2\tB2\r\nA3\tB3');
  await page.keyboard.press(pasteKey);
  await until(async () => readFileSync(written, 'utf8') === 'role,full name,\nops,Bobby\ndev,A1,B1\nqe,A2,B2\n,A3,B3\n');
  await until(async () => (await grid.locator('tbody tr').count()) === 4);
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+Z' : 'Control+Z');
  await until(async () => readFileSync(written, 'utf8') === 'role,full name\nops,Bobby\ndev,Alice\nqe,Cara\n');
  await until(async () => (await grid.locator('.preview-csv-col-name').allTextContents()).join(',') === 'role,full name');

  await grid.locator('td.preview-csv-cell').filter({ hasText: /^Bobby$/ }).dblclick();
  const multiLineEditor = grid.locator('textarea.preview-csv-editor');
  await multiLineEditor.waitFor();
  await multiLineEditor.fill('Bobby');
  await multiLineEditor.press('Alt+Enter');
  await page.keyboard.type('Second line');
  await multiLineEditor.press('Enter');
  await until(async () => readFileSync(written, 'utf8') === 'role,full name\nops,"Bobby\nSecond line"\ndev,Alice\nqe,Cara\n');
  await grid.getByRole('button', { name: '过滤列 full name' }).click();
  const fullNameInput = grid.getByRole('textbox', { name: '过滤 full name' });
  await fullNameInput.focus();
  assert.deepEqual(await grid.getByRole('group', { name: 'full name' }).getByRole('option').allTextContents(), ['Alice', 'Cara']);
  await fullNameInput.press('Escape');
  await grid.locator('td.preview-csv-cell').filter({ hasText: /^Alice$/ }).click();
  await page.keyboard.press('Backspace');
  await until(async () => readFileSync(written, 'utf8') === 'role,full name\nops,"Bobby\nSecond line"\ndev,\nqe,Cara\n');
  await until(async () => (await grid.locator('td.preview-csv-cell').filter({ hasText: /^Alice$/ }).count()) === 0);

  await grid.locator('td.preview-csv-cell').filter({ hasText: /^dev$/ }).click();
  await grid.locator('td.preview-csv-cell').filter({ hasText: /^Bobby/ }).click({ button: 'right' });
  await grid.getByRole('menuitem', { name: '删除行' }).click();
  await until(async () => readFileSync(written, 'utf8') === 'role,full name\ndev,\nqe,Cara\n');
  await page.keyboard.press('Backspace');
  await page.waitForTimeout(300);
  assert.equal(readFileSync(written, 'utf8'), 'role,full name\ndev,\nqe,Cara\n');
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+Z' : 'Control+Z');
  await until(async () => readFileSync(written, 'utf8') === 'role,full name\nops,"Bobby\nSecond line"\ndev,\nqe,Cara\n');

  writeFileSync(written, '\uFEFFname,role\nAlice,dev\n');
  await until(async () => (await grid.locator('.preview-csv-col-name').allTextContents()).join(',') === 'name,role');
  await grid.locator('td.preview-csv-cell').filter({ hasText: /^Alice$/ }).dblclick();
  const bomEditor = grid.locator('textarea.preview-csv-editor');
  await bomEditor.waitFor();
  await bomEditor.dispatchEvent('contextmenu');
  assert.equal(await grid.locator('.preview-csv-menu').count(), 0);
  await bomEditor.fill('Alicia');
  await bomEditor.press('Enter');
  await until(async () => readFileSync(written, 'utf8') === '\uFEFFname,role\nAlicia,dev\n');

  await grid.locator('td.preview-csv-cell').filter({ hasText: /^Alicia$/ }).dblclick();
  const staleEditor = grid.locator('textarea.preview-csv-editor');
  await staleEditor.waitFor();
  await staleEditor.fill('Dirty');
  writeFileSync(written, '\uFEFFname,role\nZed,ops\n');
  await until(async () => (await grid.locator('td.preview-csv-cell').filter({ hasText: /^Zed$/ }).count()) === 1);
  await page.waitForTimeout(300);
  assert.equal(readFileSync(written, 'utf8'), '\uFEFFname,role\nZed,ops\n');
  assert.equal(await grid.locator('.preview-csv-editor').count(), 0);

  assert.equal(await panel(page).getByRole('switch', { name: '首行表头' }).count(), 0);
  assert.equal(await grid.locator('.preview-csv-col-name').allTextContents().then((names) => names.join(',')), 'name,role');
  await until(async () => (await grid.locator('tbody tr').count()) === 1);
  await grid.locator('tbody tr').nth(0).locator('td.preview-csv-cell').filter({ hasText: /^Zed$/ }).click({ button: 'right' });
  await grid.getByRole('menuitem', { name: '向上插入一行' }).click();
  await until(async () => readFileSync(written, 'utf8') === '\uFEFFname,role\n,\nZed,ops\n');
  await until(async () => (await grid.locator('tbody tr').count()) === 2);
  await page.waitForTimeout(300);
  await grid.locator('tbody tr').nth(0).locator('td').first().click({ button: 'right' });
  await grid.getByRole('menuitem', { name: '删除行' }).click();
  await until(async () => readFileSync(written, 'utf8') === '\uFEFFname,role\nZed,ops\n');
  await until(async () => (await grid.locator('tbody tr').count()) === 1);
  await page.waitForTimeout(300);
  writeFileSync(written, '\uFEFFname,role\nZed,ops\nAmy,qe\n');
  await until(async () => (await grid.locator('tbody tr').count()) === 2);
  const firstRowBox = await grid.locator('tbody tr').nth(0).boundingBox();
  await grid.getByRole('button', { name: '拖动行 2' }).dragTo(grid.locator('tbody tr').nth(0), { targetPosition: { x: 20, y: firstRowBox.height / 2 - 1 } });
  await until(async () => readFileSync(written, 'utf8') === '\uFEFFname,role\nAmy,qe\nZed,ops\n');
  await until(async () => (await grid.locator('tbody tr').first().innerText()).includes('Amy'));
  await grid.locator('tbody tr').nth(0).locator('td').first().click();
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+Z' : 'Control+Z');
  await until(async () => readFileSync(written, 'utf8') === '\uFEFFname,role\nZed,ops\nAmy,qe\n');
  await until(async () => (await grid.locator('tbody tr').first().innerText()).includes('Zed'));
  await page.waitForTimeout(300);
  await grid.locator('tbody tr').nth(0).locator('td.preview-csv-cell').filter({ hasText: /^Zed$/ }).click({ button: 'right' });
  await grid.getByRole('menuitem', { name: '删除行' }).click();
  await until(async () => readFileSync(written, 'utf8') === '\uFEFFname,role\nAmy,qe\n');
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+Z' : 'Control+Z');
  await until(async () => readFileSync(written, 'utf8') === '\uFEFFname,role\nZed,ops\nAmy,qe\n');
  await until(async () => (await grid.locator('tbody tr').count()) === 2);
  assert.deepEqual(errors, []);
}));

test('a CSV page filters with text, integer comparisons and empty conditions joined by &&', { timeout: 180000 }, () => withWindow('wangcai-preview-csv-expressions', lists, async ({ home, page, errors }) => {
  const written = join(home, 'expressions.csv');
  writeFileSync(written, 'name,score,note\nAlice,5,ok\nBob,10,\nCara,20,""\nDan,abc,a||b\nEve,100,ok\nFrank,,a&&b\n');
  await openPreview(page);
  await send(page, { type: 'file', machine, path: written });
  const grid = panel(page).locator('.preview-csv');
  await grid.locator('table').waitFor();
  const bodyRows = () => grid.locator('tbody tr').count();
  const filterColumn = async (name, value, expected) => {
    const group = grid.getByRole('group', { name });
    if (await group.count() === 0) await grid.getByRole('button', { name: `过滤列 ${name}` }).click();
    const input = grid.getByRole('textbox', { name: `过滤 ${name}` });
    await input.fill(value);
    await until(async () => (await bodyRows()) === expected);
  };
  await grid.getByRole('button', { name: '过滤列 score' }).click();
  const scoreField = grid.getByRole('group', { name: 'score' });
  assert.ok((await scoreField.innerText()).includes('&& 且，|| 或'));
  await filterColumn('score', '>=10 && <100', 2);
  assert.deepEqual(await grid.locator('tbody tr').evaluateAll((rows) => rows.map((row) => row.querySelector('.preview-csv-cell-text')?.textContent ?? '')), ['Bob', 'Cara']);
  await filterColumn('score', '>10', 2);
  await filterColumn('score', '>10 ||', 2);
  await filterColumn('score', '|| =10', 1);
  await filterColumn('score', '=10', 1);
  await filterColumn('score', '<=10', 2);
  await filterColumn('score', '!=10', 3);
  await filterColumn('score', '=""', 1);
  await filterColumn('score', '!=""', 5);
  await filterColumn('score', '>50 || =""', 2);
  await filterColumn('score', '>10 && <50 || =10', 2);
  await grid.getByRole('button', { name: '清除' }).click();
  await until(async () => (await bodyRows()) === 6);
  await filterColumn('note', '=""', 2);
  await filterColumn('note', '!=""', 4);
  await filterColumn('note', '="a||b"', 1);
  await filterColumn('note', '="a&&b"', 1);
  await filterColumn('note', '', 6);
  const noteField = grid.getByRole('group', { name: 'note' });
  const noteInput = grid.getByRole('textbox', { name: '过滤 note' });
  assert.ok(await noteField.getByRole('option').count() > 0);
  await noteInput.fill('ok');
  assert.deepEqual(await noteField.getByRole('option').allTextContents(), ['ok']);
  await noteField.getByRole('option', { name: 'ok', exact: true }).click();
  await until(async () => (await bodyRows()) === 2);
  assert.equal(await noteInput.inputValue(), '="ok"');
  assert.equal(await noteField.getByRole('option').count(), 0);
  await filterColumn('note', 'not o', 4);
  await grid.getByRole('button', { name: '清除' }).click();
  await until(async () => (await bodyRows()) === 6);
  await filterColumn('name', '="bob"', 1);
  await filterColumn('name', '!="Bob"', 5);
  await filterColumn('name', 'not a', 2);
  await filterColumn('name', '="Bob" || not a', 2);
  await filterColumn('name', 'A && R', 2);
  await grid.getByRole('button', { name: '清除' }).click();
  await until(async () => (await bodyRows()) === 6);
  await grid.getByRole('textbox', { name: '过滤 name' }).press('Enter');
  await until(async () => (await grid.getByRole('textbox', { name: '过滤 name' }).count()) === 0);
  writeFileSync(written, 'value\nok\n"a"" && b"\n"a"" || a"\n');
  await until(async () => (await grid.locator('.preview-csv-col-name').allTextContents()).join(',') === 'value' && (await bodyRows()) === 3);
  await grid.getByRole('button', { name: '过滤列 value' }).click();
  const valueInput = grid.getByRole('textbox', { name: '过滤 value' });
  await valueInput.focus();
  assert.deepEqual(await grid.getByRole('group', { name: 'value' }).getByRole('option').allTextContents(), ['ok']);
  await valueInput.press('Escape');
  assert.deepEqual(errors, []);
}));

test('a CSV page has a width divider left of the scrollbar, and column borders resize columns', { timeout: 180000 }, () => withWindow('wangcai-preview-csv-width', lists, async ({ home, page, errors }) => {
  const written = join(home, 'wide.csv');
  writeFileSync(written, ['name,role', ...Array.from({ length: 80 }, (_, index) => `Name${index},role${index}`)].join('\n') + '\n');
  await openPreview(page);
  await send(page, { type: 'file', machine, path: written });
  const grid = panel(page).locator('.preview-csv');
  await grid.locator('table').waitFor();
  const scroller = grid.locator('.preview-scroll');
  const csvPage = grid.locator('.preview-csv-page');
  const divider = grid.locator('.preview-divider');
  const table = grid.locator('table');
  const selectionState = () => page.evaluate(() => {
    const cells = Array.from(document.querySelectorAll('.preview-csv-selected'));
    const hscroll = document.querySelector('.preview-csv-hscroll');
    const scroller = document.querySelector('.preview-csv .preview-scroll');
    return {
      first: cells[0]?.textContent ?? '',
      last: cells.at(-1)?.textContent ?? '',
      count: cells.length,
      left: hscroll?.scrollLeft ?? 0,
      top: scroller?.scrollTop ?? 0,
    };
  });

  await until(async () => {
    const scrollBox = await scroller.evaluate((element) => ({ clientWidth: element.clientWidth, scrollHeight: element.scrollHeight, clientHeight: element.clientHeight }));
    const box = await scroller.boundingBox();
    const dividerBox = await divider.boundingBox();
    return scrollBox.scrollHeight > scrollBox.clientHeight
      && dividerBox !== null
      && Math.abs(box.x + scrollBox.clientWidth - dividerBox.x - dividerBox.width) < 2;
  });
  const dividerBefore = await divider.boundingBox();
  const tableBox = await table.boundingBox();
  assert.ok(dividerBefore.x - tableBox.x - tableBox.width >= 5);
  assert.equal(await grid.locator('thead th').last().evaluate((element) => getComputedStyle(element).borderRightWidth), '0px');
  assert.equal(await grid.locator('tbody tr').first().locator('td').last().evaluate((element) => getComputedStyle(element).borderRightWidth), '0px');
  const verticalScrollerBox = await scroller.boundingBox();
  const firstCell = grid.locator('tbody tr').first().locator('td').first();
  const edgeCell = await grid.locator('tbody td.preview-csv-cell').evaluateAll((cells, box) => {
    for (const cell of cells) {
      const rect = cell.getBoundingClientRect();
      const top = Math.max(rect.top, box.y + box.height - 24);
      const bottom = Math.min(rect.bottom, box.y + box.height);
      if (rect.x >= box.x && rect.x < box.x + box.width && bottom > top) {
        return { x: rect.x + rect.width / 2, y: (top + bottom) / 2 };
      }
    }
    return null;
  }, verticalScrollerBox);
  assert.ok(edgeCell);
  await page.mouse.move(edgeCell.x, edgeCell.y);
  await page.mouse.down();
  await page.waitForTimeout(200);
  assert.equal(await scroller.evaluate((element) => element.scrollTop), 0);
  assert.equal(await grid.locator('.preview-csv-selected').count(), 1);
  await page.mouse.up();

  const firstCellBox = await firstCell.boundingBox();
  await page.mouse.move(firstCellBox.x + firstCellBox.width / 2, firstCellBox.y + firstCellBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(firstCellBox.x + firstCellBox.width / 2, verticalScrollerBox.y + verticalScrollerBox.height - 2, { steps: 4 });
  await until(async () => (await scroller.evaluate((element) => element.scrollTop)) > 30, { interval: 16 });
  const downBaseline = await selectionState();
  await until(async () => {
    const state = await selectionState();
    return state.top > downBaseline.top + 60 && state.count > downBaseline.count;
  }, { interval: 16 });
  assert.notEqual((await selectionState()).last, downBaseline.last);
  await page.mouse.up();
  const wheelStart = await scroller.evaluate((element) => element.scrollTop);
  await page.mouse.wheel(0, -200);
  await until(async () => (await scroller.evaluate((element) => element.scrollTop)) < wheelStart - 50);
  await page.mouse.wheel(0, 200);
  await until(async () => (await scroller.evaluate((element) => element.scrollTop)) > wheelStart - 1);
  await scroller.evaluate((element) => { element.scrollTop = 800; });
  await until(async () => (await scroller.evaluate((element) => element.scrollTop)) > 750);
  const upwardCell = await grid.locator('tbody td.preview-csv-cell').evaluateAll((cells, box) => {
    for (const cell of cells) {
      const rect = cell.getBoundingClientRect();
      const centerX = rect.x + rect.width / 2;
      const centerY = rect.y + rect.height / 2;
      if (centerX > box.x + 16 && centerX < box.x + box.width - 16 && centerY > box.y + 100 && centerY < box.y + box.height - 100) {
        return { x: centerX, y: centerY };
      }
    }
    return null;
  }, verticalScrollerBox);
  assert.ok(upwardCell);
  await page.mouse.move(upwardCell.x, upwardCell.y);
  await page.mouse.down();
  await page.mouse.move(upwardCell.x, verticalScrollerBox.y + 2, { steps: 4 });
  await until(async () => (await scroller.evaluate((element) => element.scrollTop)) < 750, { interval: 16 });
  const upBaseline = await selectionState();
  await until(async () => {
    const state = await selectionState();
    return state.top < upBaseline.top - 40 && state.count > upBaseline.count;
  }, { interval: 16 });
  assert.notEqual((await selectionState()).first, upBaseline.first);
  await page.mouse.up();
  await scroller.evaluate((element) => { element.scrollTop = 0; });
  await until(async () => (await scroller.evaluate((element) => element.scrollTop)) === 0);

  const startEdgeDrag = async () => {
    const cellBox = await firstCell.boundingBox();
    const point = { x: cellBox.x + cellBox.width / 2, y: verticalScrollerBox.y + verticalScrollerBox.height - 2 };
    await page.mouse.move(cellBox.x + cellBox.width / 2, cellBox.y + cellBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(point.x, point.y, { steps: 4 });
    await until(async () => (await scroller.evaluate((element) => element.scrollTop)) > 30);
    return point;
  };
  for (const cancel of [
    (_point) => page.evaluate(() => window.dispatchEvent(new Event('mouseup'))),
    (_point) => page.evaluate(() => window.dispatchEvent(new Event('pointerup'))),
    (_point) => page.evaluate(() => window.dispatchEvent(new Event('pointercancel'))),
    (_point) => page.evaluate(() => window.dispatchEvent(new Event('blur'))),
    (point) => page.evaluate(({ x, y }) => window.dispatchEvent(
      new MouseEvent('mousemove', { buttons: 0, clientX: x, clientY: y }),
    ), point),
  ]) {
    await scroller.evaluate((element) => { element.scrollTop = 0; });
    await until(async () => (await scroller.evaluate((element) => element.scrollTop)) === 0);
    const point = await startEdgeDrag();
    await cancel(point);
    const afterCancel = await scroller.evaluate((element) => element.scrollTop);
    await page.waitForTimeout(150);
    const afterWait = await scroller.evaluate((element) => element.scrollTop);
    assert.ok(Math.abs(afterWait - afterCancel) <= 1);
    await page.mouse.up();
  }
  await scroller.evaluate((element) => { element.scrollTop = 0; });
  await until(async () => (await scroller.evaluate((element) => element.scrollTop)) === 0);
  await firstCell.click();

  const scrollerBefore = await scroller.evaluate((element) => ({ clientWidth: element.clientWidth, offsetWidth: element.offsetWidth }));
  const pageWidthBefore = (await csvPage.boundingBox()).width;
  await page.mouse.move(dividerBefore.x + dividerBefore.width / 2, dividerBefore.y + 20);
  await page.mouse.down();
  await page.mouse.move(dividerBefore.x - 160, dividerBefore.y + 20, { steps: 4 });
  await page.mouse.up();
  await until(async () => (await csvPage.boundingBox()).width < pageWidthBefore - 120);
  const scrollerAfter = await scroller.evaluate((element) => ({ clientWidth: element.clientWidth, offsetWidth: element.offsetWidth }));
  assert.deepEqual(scrollerAfter, scrollerBefore);
  const dividerAfter = await divider.boundingBox();
  const scrollBox = await scroller.boundingBox();
  assert.ok(dividerAfter.x + dividerAfter.width <= scrollBox.x + scrollerAfter.clientWidth - 100);
  const narrowedTable = await table.boundingBox();
  assert.ok(dividerAfter.x - narrowedTable.x - narrowedTable.width >= 5);
  const widthShare = () => page.evaluate(() => {
    const page = document.querySelector('.preview-csv-page');
    const scroller = document.querySelector('.preview-csv .preview-scroll');
    const divider = document.querySelector('.preview-csv .preview-divider');
    return {
      kept: Number(localStorage.getItem('preview-page-width')),
      drawn: page.offsetWidth / (scroller.clientWidth - divider.offsetWidth),
    };
  });
  const kept = await widthShare();
  assert.ok(Math.abs(kept.kept - kept.drawn) < 0.01);
  const arrowWidthBefore = (await csvPage.boundingBox()).width;
  await divider.focus();
  await page.keyboard.press('ArrowLeft');
  await until(async () => Math.abs((await csvPage.boundingBox()).width - (arrowWidthBefore - 20)) < 1);
  await scroller.evaluate((element) => { element.scrollTop = 120; });
  await until(async () => (await scroller.evaluate((element) => element.scrollTop)) > 100);
  await page.waitForTimeout(100);
  assert.equal(await divider.evaluate((element) => document.activeElement === element), true);
  await scroller.evaluate((element) => { element.scrollTop = 0; });
  await until(async () => (await scroller.evaluate((element) => element.scrollTop)) === 0);
  await page.keyboard.press('ArrowRight');
  await until(async () => Math.abs((await csvPage.boundingBox()).width - arrowWidthBefore) < 1);
  const keptAfterArrow = await widthShare();
  assert.ok(Math.abs(keptAfterArrow.kept - keptAfterArrow.drawn) < 0.01);

  const firstHeader = grid.locator('thead th').nth(0);
  const secondHeader = grid.locator('thead th').nth(1);
  const firstWidth = (await firstHeader.boundingBox()).width;
  const secondWidth = (await secondHeader.boundingBox()).width;
  const firstBodyCell = grid.locator('tbody tr').first().locator('td').nth(0);
  const bodyResizer = firstBodyCell.locator('.preview-csv-col-resizer');
  const bodyResizerBox = await bodyResizer.boundingBox();
  await page.mouse.move(bodyResizerBox.x + bodyResizerBox.width / 2, bodyResizerBox.y + bodyResizerBox.height / 2);
  await until(async () => (await grid.locator('.preview-csv-resize-guide').count()) === 81);
  assert.equal(await bodyResizer.evaluate((element) => getComputedStyle(element).backgroundColor), 'rgba(0, 0, 0, 0)');
  for (const cell of [firstHeader, firstBodyCell]) {
    const guide = await cell.evaluate((element) => {
      const style = getComputedStyle(element, '::after');
      return {
        content: style.content,
        width: style.width,
        height: style.height,
        background: style.backgroundColor,
        cellHeight: element.getBoundingClientRect().height,
      };
    });
    assert.notEqual(guide.content, 'none');
    assert.equal(guide.width, '2px');
    assert.notEqual(guide.background, 'rgba(0, 0, 0, 0)');
    assert.ok(parseFloat(guide.height) >= guide.cellHeight - 1);
  }
  await page.mouse.down();
  await page.mouse.move(bodyResizerBox.x + bodyResizerBox.width / 2 - 30, bodyResizerBox.y + bodyResizerBox.height / 2 + 120, { steps: 5 });
  await until(async () => (await grid.locator('.preview-csv-resize-guide').count()) === 81);
  await page.mouse.up();
  await until(async () => (await firstHeader.boundingBox()).width < firstWidth - 15);
  assert.ok(Math.abs((await secondHeader.boundingBox()).width - secondWidth) < 2);
  const shrunkWidth = (await firstHeader.boundingBox()).width;
  const widenedResizerBox = await bodyResizer.boundingBox();
  await page.mouse.move(widenedResizerBox.x + widenedResizerBox.width / 2, widenedResizerBox.y + widenedResizerBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(widenedResizerBox.x + widenedResizerBox.width / 2 + 200, widenedResizerBox.y + widenedResizerBox.height / 2, { steps: 5 });
  await page.mouse.up();
  const halfPageWidth = await grid.locator('.preview-csv-viewport').evaluate((element) => Math.floor((element.clientWidth - 16) / 2));
  await until(async () => Math.abs((await firstHeader.boundingBox()).width - halfPageWidth) < 2);
  assert.ok(shrunkWidth < halfPageWidth - 20);
  assert.ok(Math.abs((await secondHeader.boundingBox()).width - secondWidth) < 2);

  await scroller.evaluate((element) => { element.scrollTop = 300; });
  await until(async () => (await scroller.evaluate((element) => element.scrollTop)) > 100);
  const scrollerBox = await scroller.boundingBox();
  const headerBox = await firstHeader.boundingBox();
  assert.ok(Math.abs(headerBox.y - (scrollerBox.y + 16)) < 3);

  writeFileSync(written, [
    Array.from({ length: 20 }, (_, index) => `col${index}`).join(','),
    ...Array.from({ length: 30 }, (_, row) => [
      ...Array.from({ length: 19 }, (_, index) => `value${row}-${index}`),
      `row${row} a longer value for the last column`,
    ].join(',')),
  ].join('\n') + '\n');
  await until(async () => (await grid.locator('thead th').count()) === 20
    && (await grid.locator('tbody tr').count()) === 30);
  await scroller.evaluate((element) => { element.scrollTop = 0; });
  await until(async () => (await scroller.evaluate((element) => element.scrollTop)) === 0);
  const viewport = grid.locator('.preview-csv-viewport');
  const hscroll = grid.locator('.preview-csv-hscroll');
  await hscroll.waitFor();
  const outerScroll = await scroller.evaluate((element) => ({ clientWidth: element.clientWidth, scrollWidth: element.scrollWidth }));
  const scrollerBoxAfterColumns = await scroller.boundingBox();
  const dividerBoxAfterColumns = await divider.boundingBox();
  const viewportBox = await viewport.boundingBox();
  assert.ok(outerScroll.scrollWidth <= outerScroll.clientWidth + 1);
  assert.ok(dividerBoxAfterColumns.x + dividerBoxAfterColumns.width <= scrollerBoxAfterColumns.x + outerScroll.clientWidth + 1);
  assert.ok(Math.abs(dividerBoxAfterColumns.x - viewportBox.x - viewportBox.width - 6) <= 1);
  const wideTableX = (await table.boundingBox()).x;
  const selectCell = grid.locator('tbody tr').first().locator('td').first();
  const selectCellBox = await selectCell.boundingBox();
  const selectRowY = selectCellBox.y + selectCellBox.height / 2;
  await page.mouse.move(selectCellBox.x + 6, selectRowY);
  await page.mouse.down();
  await page.mouse.move(viewportBox.x + viewportBox.width - 2, selectRowY, { steps: 4 });
  await until(async () => (await hscroll.evaluate((element) => element.scrollLeft)) > 40, { interval: 16 });
  const rightBaseline = await selectionState();
  await until(async () => {
    const state = await selectionState();
    return state.left > rightBaseline.left + 40 && state.count > rightBaseline.count;
  }, { interval: 16 });
  assert.notEqual((await selectionState()).last, rightBaseline.last);
  await page.mouse.up();
  await hscroll.evaluate((element) => { element.scrollLeft = 0; });
  await until(async () => Math.abs((await table.boundingBox()).x - wideTableX) < 2);
  const wheelPoint = { x: scrollerBoxAfterColumns.x + 100, y: scrollerBoxAfterColumns.y + 100 };
  await page.mouse.move(wheelPoint.x, wheelPoint.y);
  const shiftWheel = await viewport.evaluate((element) => {
    const handled = element.dispatchEvent(new WheelEvent('wheel', {
      deltaX: 100, deltaY: 0, shiftKey: true, bubbles: true, cancelable: true,
    }));
    return { handled, left: document.querySelector('.preview-csv-hscroll')?.scrollLeft ?? 0 };
  });
  assert.equal(shiftWheel.handled, false);
  assert.ok(shiftWheel.left > 50);
  await hscroll.evaluate((element) => { element.scrollLeft = 0; });
  await until(async () => Math.abs((await table.boundingBox()).x - wideTableX) < 2);
  const shiftWheelY = await viewport.evaluate((element) => {
    const handled = element.dispatchEvent(new WheelEvent('wheel', {
      deltaX: 0, deltaY: 100, shiftKey: true, bubbles: true, cancelable: true,
    }));
    return { handled, left: document.querySelector('.preview-csv-hscroll')?.scrollLeft ?? 0 };
  });
  assert.equal(shiftWheelY.handled, false);
  assert.ok(shiftWheelY.left > 50);
  await hscroll.evaluate((element) => { element.scrollLeft = 0; });
  await until(async () => Math.abs((await table.boundingBox()).x - wideTableX) < 2);
  await hscroll.evaluate((element) => { element.scrollLeft = 100; });
  await until(async () => Math.abs((await table.boundingBox()).x - (wideTableX - 100)) < 2);
  for (let step = 0; step < 5; step += 1) {
    const smallWheel = await viewport.evaluate((element) => element.dispatchEvent(new WheelEvent('wheel', {
      deltaX: 0.3, deltaY: 0, bubbles: true, cancelable: true,
    })));
    assert.equal(smallWheel, false);
    await page.waitForTimeout(30);
  }
  const smallDeltaLeft = await table.evaluate((element) => parseFloat(element.style.marginLeft));
  assert.ok(Math.abs(smallDeltaLeft + 101.5) < 0.01);
  await hscroll.evaluate((element) => { element.scrollLeft = 0; });
  await until(async () => Math.abs((await table.boundingBox()).x - wideTableX) < 2);
  const subpixelBack = await viewport.evaluate((element) => {
    const table = document.querySelector('.preview-csv table');
    const first = element.dispatchEvent(new WheelEvent('wheel', {
      deltaX: 0.4, deltaY: 0, bubbles: true, cancelable: true,
    }));
    const offset = table.style.marginLeft;
    const second = element.dispatchEvent(new WheelEvent('wheel', {
      deltaX: -0.5, deltaY: 0, bubbles: true, cancelable: true,
    }));
    return { first, offset, second, restored: table.style.marginLeft };
  });
  assert.equal(subpixelBack.first, false);
  assert.ok(Math.abs(parseFloat(subpixelBack.offset) + 0.4) < 0.01);
  assert.equal(subpixelBack.second, false);
  assert.equal(subpixelBack.restored, '');
  await hscroll.evaluate((element) => { element.scrollLeft = 600; });
  await until(async () => Math.abs((await table.boundingBox()).x - (wideTableX - 600)) < 2);
  await viewport.evaluate((element) => element.dispatchEvent(new WheelEvent('wheel', {
    deltaX: 0.3, deltaY: 0, bubbles: true, cancelable: true,
  })));
  const leftDragCell = await grid.locator('tbody tr').first().locator('td').evaluateAll((cells, box) => {
    let best = null;
    for (const cell of cells) {
      const rect = cell.getBoundingClientRect();
      const left = Math.max(rect.left, box.x + 16);
      const right = Math.min(rect.right, box.x + box.width);
      if (right - left > 20 && rect.y > box.y && rect.y < box.y + box.height) {
        const candidate = { x: (left + right) / 2, y: rect.y + rect.height / 2 };
        if (!best || candidate.x > best.x) best = candidate;
      }
    }
    return best;
  }, viewportBox);
  assert.ok(leftDragCell);
  await page.mouse.move(leftDragCell.x, leftDragCell.y);
  await page.mouse.down();
  await page.mouse.move(viewportBox.x + 2, leftDragCell.y, { steps: 4 });
  await until(async () => (await hscroll.evaluate((element) => element.scrollLeft)) < 550, { interval: 16 });
  const leftBaseline = await selectionState();
  const leftMargin = await table.evaluate((element) => parseFloat(element.style.marginLeft));
  assert.ok(Math.abs(Math.abs(leftMargin - Math.round(leftMargin)) - 0.3) < 0.01);
  await until(async () => {
    const state = await selectionState();
    return state.left < leftBaseline.left - 40 && state.count > leftBaseline.count;
  }, { interval: 16 });
  assert.notEqual((await selectionState()).first, leftBaseline.first);
  await page.mouse.up();
  await hscroll.evaluate((element) => { element.scrollLeft = 0; });
  await until(async () => Math.abs((await table.boundingBox()).x - wideTableX) < 2);
  await scroller.evaluate((element) => { element.scrollTop = 0; });
  await page.mouse.move(wheelPoint.x, wheelPoint.y);
  assert.equal(await viewport.evaluate((element) => element.dispatchEvent(new WheelEvent('wheel', {
    deltaX: -100, bubbles: true, cancelable: true,
  }))), true);
  await page.mouse.wheel(-200, 100);
  await until(async () => (await scroller.evaluate((element) => element.scrollTop)) > 50);
  const downAtZero = await scroller.evaluate((element) => element.scrollTop);
  await page.mouse.wheel(-200, -100);
  await until(async () => (await scroller.evaluate((element) => element.scrollTop)) < downAtZero - 30);
  assert.equal(await hscroll.evaluate((element) => element.scrollLeft), 0);
  await hscroll.evaluate((element) => { element.scrollLeft = 80; });
  await until(async () => (await table.boundingBox()).x < wideTableX - 60);
  const pannedOuter = await scroller.evaluate((element) => ({ clientWidth: element.clientWidth, scrollWidth: element.scrollWidth }));
  assert.deepEqual(pannedOuter, outerScroll);
  const pannedDivider = await divider.boundingBox();
  assert.ok(Math.abs(pannedDivider.x - dividerBoxAfterColumns.x) < 1);
  const maxPan = await hscroll.evaluate((element) => {
    const max = element.scrollWidth - element.clientWidth;
    element.scrollLeft = max;
    return max;
  });
  await until(async () => Math.abs((await table.boundingBox()).x - (wideTableX - maxPan)) < 2);
  await scroller.evaluate((element) => { element.scrollTop = 0; });
  await page.mouse.move(wheelPoint.x, wheelPoint.y);
  assert.equal(await viewport.evaluate((element) => element.dispatchEvent(new WheelEvent('wheel', {
    deltaX: 100, bubbles: true, cancelable: true,
  }))), true);
  await page.mouse.wheel(200, 100);
  await until(async () => (await scroller.evaluate((element) => element.scrollTop)) > 50);
  const downAtMax = await scroller.evaluate((element) => element.scrollTop);
  await page.mouse.wheel(200, -100);
  await until(async () => (await scroller.evaluate((element) => element.scrollTop)) < downAtMax - 30);
  assert.equal(await hscroll.evaluate((element) => element.scrollLeft), maxPan);
  await scroller.evaluate((element) => { element.scrollTop = 0; });
  await until(async () => (await scroller.evaluate((element) => element.scrollTop)) === 0);
  const lastHeader = grid.locator('thead th').last();
  const previousHeader = grid.locator('thead th').nth(18);
  const lastResizer = grid.getByRole('separator', { name: '调整列 col19 宽度' });
  const lastWidthBefore = (await lastHeader.boundingBox()).width;
  const maxColumnWidth = await viewport.evaluate((element) => Math.floor((element.clientWidth - 16) / 2));
  assert.ok(Math.abs(lastWidthBefore - maxColumnWidth) < 2);
  const previousWidthBefore = (await previousHeader.boundingBox()).width;
  const lastHeaderBox = await lastHeader.boundingBox();
  const lastResizerBox = await lastResizer.boundingBox();
  const startX = lastResizerBox.x + lastResizerBox.width / 2;
  const startY = lastResizerBox.y + lastResizerBox.height / 2;
  const handleOffset = startX - (lastHeaderBox.x + lastHeaderBox.width);
  const targetX = startX - 30;
  await page.mouse.move(startX, startY);
  await until(async () => (await grid.locator('.preview-csv-resize-guide').count()) === 31);
  const lastGuide = await lastHeader.evaluate((element) => {
    const style = getComputedStyle(element, '::after');
    return { width: style.width, right: style.right };
  });
  assert.equal(lastGuide.width, '2px');
  assert.equal(lastGuide.right, '0px');
  await page.mouse.down();
  await page.mouse.move(targetX, startY, { steps: 5 });
  await until(async () => {
    const box = await lastHeader.boundingBox();
    return Math.abs(box.x + box.width - (targetX - handleOffset)) < 8;
  });
  await page.mouse.up();
  await until(async () => (await lastHeader.boundingBox()).width < lastWidthBefore - 20);
  assert.ok(Math.abs((await previousHeader.boundingBox()).width - previousWidthBefore) < 2);

  writeFileSync(written, 'a,b\nx');
  await until(async () => (await grid.locator('.preview-csv-col-name').allTextContents()).join(',') === 'a,b');
  const raggedCells = grid.locator('tbody tr').first().locator('td');
  await until(async () => (await raggedCells.count()) === 2);
  assert.equal(await raggedCells.nth(0).evaluate((element) => getComputedStyle(element).borderRightWidth), '1px');
  assert.equal(await raggedCells.nth(1).evaluate((element) => getComputedStyle(element).borderRightWidth), '0px');
  assert.equal(await grid.locator('thead th').nth(0).evaluate((element) => getComputedStyle(element).borderRightWidth), '1px');
  assert.equal(await grid.locator('thead th').nth(1).evaluate((element) => getComputedStyle(element).borderRightWidth), '0px');
  assert.deepEqual(errors, []);
}));

test('a page fills the tab from its left edge, the divider on the right of the page narrows it, and the tab is what scrolls', { timeout: 180000 }, () => withWindow('wangcai-preview-width', lists, async ({ home, page, errors }) => {
  const written = join(home, 'wide.md');
  writeFileSync(written, `# Wide title\n\n${'body '.repeat(200)}\n`);
  await openPreview(page);
  await send(page, { type: 'file', machine, path: written });
  await panel(page).getByRole('heading', { name: 'Wide title' }).waitFor();
  const scroller = panel(page).locator('.preview-scroll');
  const article = panel(page).locator('.preview-markdown');
  assert.equal(await article.evaluate((element) => element.tagName), 'ARTICLE');
  const divider = panel(page).locator('.preview-divider');
  // Until the divider moves, the page takes the whole tab, flush with its left edge.
  await until(async () => Math.abs((await article.boundingBox()).width + (await divider.boundingBox()).width - (await scroller.evaluate((element) => element.clientWidth))) < 2);
  const startBox = await article.boundingBox();
  assert.ok(Math.abs(startBox.x - (await scroller.boundingBox()).x) < 1);
  // Dragged in, the page is narrower and still starts where it did, and the share it now takes is what is kept.
  const dividerBox = await divider.boundingBox();
  await page.mouse.move(dividerBox.x + dividerBox.width / 2, dividerBox.y + 20);
  await page.mouse.down();
  await page.mouse.move(dividerBox.x - 200, dividerBox.y + 20, { steps: 4 });
  await page.mouse.up();
  await until(async () => (await article.boundingBox()).width < startBox.width - 150);
  assert.ok(Math.abs((await article.boundingBox()).x - startBox.x) < 1);
  const measured = await page.evaluate(() => {
    const article = document.querySelector('.preview-markdown');
    const scroller = document.querySelector('.preview-scroll');
    const room = scroller.clientWidth - document.querySelector('.preview-divider').offsetWidth;
    return {
      kept: Number(localStorage.getItem('preview-page-width')),
      drawn: article.offsetWidth / room,
      // The page beside the divider does not scroll itself; the tab does.
      tabScrolls: scroller.scrollHeight > scroller.clientHeight && article.scrollHeight === article.clientHeight,
    };
  });
  assert.ok(Math.abs(measured.kept - measured.drawn) < 0.01);
  assert.ok(measured.tabScrolls);
  assert.deepEqual(errors, []);
}));

test('a window with two workspaces keeps a preview of its own in each', { timeout: 180000 }, () => withWindow('wangcai-preview-tabs', lists, async ({ home, page, errors }) => {
  const first = join(home, 'first.md');
  const second = join(home, 'second.md');
  writeFileSync(first, '# First page\n\nfirst-body\n');
  writeFileSync(second, '# Second page\n\nsecond-body\n');
  const paths = () => panel(page).locator('.preview-path').evaluateAll((boxes) => boxes.map((box) => box.value));
  // A workspace of its own, the file sent in the order the sender uses (the file first, then the tab), and the path
  // that tab ends up showing.
  const openWith = async (path) => {
    await createWorkspace(page);
    await send(page, { type: 'file', machine, path });
    await showView(page);
    await until(async () => (await paths()).includes(path));
  };
  await openWith(first);
  await openWith(second);
  assert.deepEqual(await paths(), [first, second]);
  // A file that changes is read again by the content showing it, whichever workspace that content belongs to. The
  // panels are read as text, since the one in the workspace behind is hidden and has no place in the accessibility tree.
  const pages = () => panel(page).locator('.preview-markdown').allInnerTexts();
  writeFileSync(first, '# First page again\n\nfirst-body\n');
  await until(async () => (await pages()).some((text) => text.includes('First page again')));
  // And closing the workspace in front drops its content while leaving the other workspace watching.
  await page.locator('.workspace[aria-selected=true]').click({ button: 'right' });
  await page.getByRole('menuitem', { name: '关闭工作区', exact: true }).click();
  await until(async () => (await paths()).length === 1);
  assert.deepEqual(await paths(), [first]);
  writeFileSync(first, '# First page a third time\n\nfirst-body\n');
  await until(async () => (await pages()).some((text) => text.includes('First page a third time')));
  assert.deepEqual(errors, []);
}));

test('a page of its own reloads when a referenced local file changes, even while another tab is shown', { timeout: 180000 }, () => withWindow('wangcai-preview-html-asset-watch', { workspaces: ['terminal-agent'], tabs: ['preview', 'files'] }, async ({ home, page, errors }) => {
  const html = join(home, 'page.html');
  const picture = join(home, 'pic.png');
  const written = '<!doctype html><html><body><h1>Asset title</h1><a href="pic.png">local file</a><script>document.body.dataset.load = String(Math.random());</script></body></html>';
  writeFileSync(picture, png);
  writeFileSync(html, written);
  await openPreview(page);
  await send(page, { type: 'file', machine, path: html });
  const frame = panel(page).locator('.preview-frame').contentFrame();
  await frame.getByRole('heading', { name: 'Asset title' }).waitFor();
  await page.waitForTimeout(400);
  const firstLoad = await frame.locator('body').getAttribute('data-load');
  assert.ok(firstLoad);
  writeFileSync(picture, Buffer.concat([png, Buffer.from('\n')]));
  await until(async () => (await frame.locator('body').getAttribute('data-load')) !== firstLoad);
  const secondLoad = await frame.locator('body').getAttribute('data-load');
  await page.locator('.sidebar-tab').filter({ hasText: '文件' }).click();
  await page.waitForTimeout(200);
  writeFileSync(picture, Buffer.concat([png, Buffer.from('\n\n')]));
  await page.waitForTimeout(300);
  await page.locator('.sidebar-tab').filter({ hasText: '预览' }).click();
  await until(async () => (await frame.locator('body').getAttribute('data-load')) !== secondLoad);
  assert.deepEqual(errors, []);
}));

test('a page of its own is shown again where it was when the file changes', { timeout: 180000 }, () => withWindow('wangcai-preview-html-watch', lists, async ({ home, page, errors }) => {
  const html = join(home, 'page.html');
  const written = (title, height = 4000) => `<!doctype html><html><body><h1>${title}</h1><div style="height:${height}px"></div></body></html>`;
  writeFileSync(html, written('First title'));
  await openPreview(page);
  await send(page, { type: 'file', machine, path: html });
  const frame = panel(page).locator('.preview-frame').contentFrame();
  await frame.getByRole('heading', { name: 'First title' }).waitFor();
  await frame.locator('html').evaluate(() => scrollTo(0, 600));
  const font = await frame.locator('h1').evaluate((element) => getComputedStyle(element).fontFamily);
  writeFileSync(html, written('Second title'));
  await frame.getByRole('heading', { name: 'Second title' }).waitFor();
  assert.equal(await frame.locator('html').evaluate(() => scrollY), 600);
  assert.equal(await frame.locator('h1').evaluate((element) => getComputedStyle(element).fontFamily), font);
  assert.equal(await panel(page).locator('iframe').count(), 1);
  writeFileSync(html, written('Short title', 0));
  await frame.getByRole('heading', { name: 'Short title' }).waitFor();
  assert.equal(await frame.locator('html').evaluate(() => scrollY), 0);
  writeFileSync(html, written('Tall title'));
  await frame.getByRole('heading', { name: 'Tall title' }).waitFor();
  assert.equal(await frame.locator('html').evaluate(() => scrollY), 0);
  assert.deepEqual(errors, []);
}));

// A click in a page is the tab's to answer: a path it draws is shown here, and a path it does not draw is handed to the
// plugins that do. A click on an address asks the system for a browser, which is why no case here makes one.
test('a link to a file this view draws opens it here, and the two steps walk back out of it', { timeout: 180000 }, () => withWindow('wangcai-preview-links', lists, async ({ home, page, errors }) => {
  const directory = join(home, 'notes');
  const first = join(directory, 'first.md');
  const second = join(directory, 'second.md');
  mkdirSync(directory);
  writeFileSync(first, '# First title\n\n[next](second.md)\n\n[place](#first-title)\n');
  writeFileSync(second, '# Second title\n\nbody\n');
  await openPreview(page);
  await send(page, { type: 'file', machine, path: first });
  await panel(page).getByRole('heading', { name: 'First title' }).waitFor();
  const path = () => panel(page).locator('.preview-path').inputValue();
  // A place inside the page itself is nowhere else to go.
  await panel(page).getByRole('link', { name: 'place' }).click();
  assert.equal(await path(), first);
  // A relative path is read against the file the link was written in, and drawn here rather than elsewhere.
  await panel(page).getByRole('link', { name: 'next' }).click();
  await panel(page).getByRole('heading', { name: 'Second title' }).waitFor();
  assert.equal(await path(), second);
  // The steps walk the history the clicks made, and each one is the file as it stands now.
  await panel(page).getByRole('button', { name: '后退' }).click();
  await panel(page).getByRole('heading', { name: 'First title' }).waitFor();
  assert.equal(await path(), first);
  await panel(page).getByRole('button', { name: '前进' }).click();
  await panel(page).getByRole('heading', { name: 'Second title' }).waitFor();
  assert.equal(await path(), second);
  assert.deepEqual(errors, []);
}));

test('a link this view does not draw is handed to the plugin that does', { timeout: 180000 }, () => withWindow('wangcai-preview-links-out', lists, async ({ home, page, errors }) => {
  const written = join(home, 'out.md');
  mkdirSync(join(home, 'sub'));
  writeFileSync(join(home, 'code.ts'), 'export {};\n');
  writeFileSync(written, '# Out title\n\n[folder](sub/)\n\n[code](./code.ts)\n');
  await openPreview(page);
  // What the plugins that draw a directory and a source file are told, in the order the clicks tell them.
  await page.evaluate((topic) => {
    window.clicks = [];
    window.wangcai.subscribe(topic, (file) => window.clicks.push({ type: file.type, path: file.path }));
  }, '\u001fwindow:onclick');
  await send(page, { type: 'file', machine, path: written });
  await panel(page).getByRole('heading', { name: 'Out title' }).waitFor();
  await panel(page).getByRole('link', { name: 'folder' }).click();
  await panel(page).getByRole('link', { name: 'code' }).click();
  await until(async () => (await page.evaluate(() => window.clicks)).length === 2);
  assert.deepEqual(await page.evaluate(() => window.clicks), [
    { type: 'file', path: join(home, 'sub') },
    { type: 'file', path: join(home, 'code.ts') },
  ]);
  // The page stays where it was: neither click was this view's to draw.
  assert.equal(await panel(page).locator('.preview-path').inputValue(), written);
  assert.deepEqual(errors, []);
}));
