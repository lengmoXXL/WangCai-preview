const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { availableParallelism, tmpdir } = require('node:os');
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

const configuredConcurrency = Number(process.env.PREVIEW_TEST_CONCURRENCY);
const concurrency = Number.isInteger(configuredConcurrency) && configuredConcurrency > 0
  ? configuredConcurrency
  : Math.min(4, availableParallelism());
describe('preview', { concurrency }, () => {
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
    mkdirSync(join(scripts, 'static.sh'));
    writeFileSync(join(scripts, 'static.sh', 'asset.txt'), 'static-first');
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
    writeFileSync(join(home, 'links.html'), '<!doctype html><html><body><h1>Links page</h1><a id="cancel" href="https://example.com" onclick="return false">Cancel link</a><a id="relative" href="other.html">Relative link</a><a id="cgi" href="cgi://scripts/other.sh?from=html">CGI link</a></body></html>');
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
    frame = panel(page).locator('.preview-frame').contentFrame();
    await frame.getByRole('heading', { name: 'Markdown result' }).waitFor();
    await until(async () => (await frame.locator('.preview-markdown img').evaluate((element) => element.naturalWidth)) === 1);
    await address.fill('cgi://scripts/text.sh');
    await address.press('Enter');
    frame = panel(page).locator('.preview-frame').contentFrame();
    const plain = frame.locator('.preview-text');
    await plain.filter({ hasText: 'Plain result' }).waitFor();
    assert.equal((await plain.innerText()).trim(), 'Plain result');
    await address.fill('cgi://scripts/fail.sh');
    await address.press('Enter');
    await page.locator('.notification.error .notification-text').filter({ hasText: 'boom' }).waitFor();
    frame = panel(page).locator('.preview-frame').contentFrame();
    await frame.locator('.preview-text').filter({ hasText: 'Plain result' }).waitFor();
    await panel(page).locator('.preview-progress').waitFor({ state: 'hidden' });
    await address.fill('cgi://scripts/other.sh/extra/path?from=info');
    await address.press('Enter');
    frame = panel(page).locator('.preview-frame').contentFrame();
    await frame.getByRole('heading', { name: 'Other result' }).waitFor();
    assert.equal(await frame.locator('#script').innerText(), '/scripts/other.sh');
    await until(async () => (await address.inputValue()) === 'cgi://scripts/other.sh/extra/path?from=info');
    await panel(page).getByRole('button', { name: '后退' }).click();
    frame = panel(page).locator('.preview-frame').contentFrame();
    await frame.locator('.preview-text').filter({ hasText: 'Plain result' }).waitFor();
    await panel(page).getByRole('button', { name: '前进' }).click();
    frame = panel(page).locator('.preview-frame').contentFrame();
    await frame.getByRole('heading', { name: 'Other result' }).waitFor();
    await address.fill('cgi://scripts/static.sh/asset.txt');
    await address.press('Enter');
    frame = panel(page).locator('.preview-frame').contentFrame();
    await frame.locator('.preview-text').filter({ hasText: 'static-first' }).waitFor();
    writeFileSync(join(scripts, 'static.sh', 'asset.txt'), 'static-second');
    await until(async () => {
      const current = panel(page).locator('.preview-frame').contentFrame();
      return (await current.locator('.preview-text').textContent().catch(() => '')).includes('static-second');
    });
    await address.fill(join(home, 'links.html'));
    await address.press('Enter');
    frame = panel(page).locator('.preview-frame').contentFrame();
    await frame.getByRole('heading', { name: 'Links page' }).waitFor();
    await frame.locator('#cancel').click();
    await page.waitForTimeout(150);
    assert.equal(await address.inputValue(), join(home, 'links.html'));
    assert.equal(await frame.getByRole('heading', { name: 'Links page' }).isVisible(), true);
    await frame.locator('#relative').click();
    await page.waitForTimeout(150);
    assert.equal(await address.inputValue(), join(home, 'links.html'));
    assert.equal(await frame.getByRole('heading', { name: 'Links page' }).isVisible(), true);
    await frame.locator('#cgi').click();
    frame = panel(page).locator('.preview-frame').contentFrame();
    await frame.getByRole('heading', { name: 'Other result' }).waitFor();
    await until(async () => (await address.inputValue()) === 'cgi://scripts/other.sh?from=html');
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
      frame = panel(page).locator('.preview-frame').contentFrame();
      await frame.getByRole('heading', { name: 'Home' }).waitFor();
      await until(async () => (await address.inputValue()) === 'cgi://scripts/standard.sh?post=1');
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

  test('an outside CGI file exposes neither temp siblings nor hidden-file siblings', { timeout: 180000 }, () => withWindow('wangcai-preview-cgi-confine', lists, async ({ page, errors }) => {
    const scratch = mkdtempSync(join(tmpdir(), 'wangcai-preview-confine-'));
    const hiddenDir = join(scratch, '.hidden-dir');
    mkdirSync(hiddenDir);
    const suffix = `${process.pid}-${Date.now()}`;
    const tempScript = join(tmpdir(), `wangcai-preview-temp-${suffix}.sh`);
    const tempSibling = join(tmpdir(), `wangcai-preview-temp-${suffix}-sibling.sh`);
    const varTmp = '/private/var/tmp';
    const varTmpScript = join(varTmp, `wangcai-preview-vartmp-${suffix}.sh`);
    const varTmpSibling = join(varTmp, `wangcai-preview-vartmp-${suffix}-sibling.sh`);
    const hasVarTmp = existsSync(varTmp);
    const writeProbe = (file, title, target) => {
      writeFileSync(file, [
        '#!/bin/sh',
        "printf 'Content-Type: text/html; charset=utf-8\\n\\n'",
        "cat <<'HTML'",
        `<!doctype html><html><body><h1>${title}</h1><pre id="probe">loading</pre><script>`,
        `fetch(${JSON.stringify(target)}).then(function (response) { return response.text().then(function (text) { document.getElementById("probe").textContent = response.status + ":" + text.slice(0, 24); }); });`,
        '</script></body></html>',
        'HTML',
        '',
      ].join('\n'));
      chmodSync(file, 0o755);
    };
    try {
      writeProbe(join(scratch, 'sibling.sh'), 'Hidden sibling exposed', 'n/a');
      writeProbe(join(scratch, '.hidden.sh'), 'Hidden page', '/sibling.sh');
      writeProbe(join(hiddenDir, 'sibling.sh'), 'Hidden dir sibling exposed', 'n/a');
      writeProbe(join(hiddenDir, 'run.sh'), 'Hidden dir page', '/sibling.sh');
      writeProbe(tempSibling, 'Temp sibling exposed', 'n/a');
      writeProbe(tempScript, 'Temp page', `/${tempSibling.slice(tempSibling.lastIndexOf('/') + 1)}`);
      const cases = [
        { file: join(scratch, '.hidden.sh'), title: 'Hidden page' },
        { file: join(hiddenDir, 'run.sh'), title: 'Hidden dir page' },
        { file: tempScript, title: 'Temp page' },
      ];
      if (hasVarTmp) {
        writeProbe(varTmpSibling, 'Var tmp sibling exposed', 'n/a');
        writeProbe(varTmpScript, 'Var tmp page', `/${varTmpSibling.slice(varTmpSibling.lastIndexOf('/') + 1)}`);
        cases.push({ file: varTmpScript, title: 'Var tmp page' });
      }
      await openPreview(page);
      const address = panel(page).locator('.preview-path');
      for (const item of cases) {
        await address.fill(`cgi://${item.file}`);
        await address.press('Enter');
        const frame = panel(page).locator('.preview-frame').contentFrame();
        await frame.getByRole('heading', { name: item.title }).waitFor();
        await until(async () => /^\d+:/.test(await frame.locator('#probe').textContent().catch(() => '')));
        assert.match(await frame.locator('#probe').textContent(), /^404:/, item.title);
      }
      assert.equal(errors.length, cases.length);
      assert.ok(errors.every((message) => message.includes('404')));
    } finally {
      rmSync(scratch, { recursive: true, force: true });
      rmSync(tempScript, { force: true });
      rmSync(tempSibling, { force: true });
      if (hasVarTmp) {
        rmSync(varTmpScript, { force: true });
        rmSync(varTmpSibling, { force: true });
      }
    }
  }));

  test('a command page follows relative and machine-root global links', { timeout: 180000 }, () => withWindow('wangcai-preview-cgi-global', lists, async ({ home, page, errors }) => {
    const scripts = join(home, 'scripts');
    mkdirSync(scripts);
    const other = join(scripts, 'other.sh');
    writeFileSync(other, [
      '#!/bin/sh',
      "printf 'Content-Type: text/html; charset=utf-8\\n\\n'",
      "printf '<h1>Other %s</h1>' \"$QUERY_STRING\"",
      '',
    ].join('\n'));
    chmodSync(other, 0o755);
    const globalDir = mkdtempSync(join(tmpdir(), 'wangcai-preview-global-'));
    const globalScript = join(globalDir, 'global.sh');
    const globalOther = join(globalDir, 'global-other.sh');
    const globalPost = join(globalDir, 'global-post.sh');
    const writeScript = (file, lines) => {
      writeFileSync(file, lines.join('\n'));
      chmodSync(file, 0o755);
    };
    try {
      writeFileSync(join(globalDir, 'global.png'), png);
      writeScript(globalOther, [
        '#!/bin/sh',
        "printf 'Content-Type: text/html; charset=utf-8\\n\\n'",
        "printf '<h1>Global other %s</h1><p id=\"script\">%s</p>' \"$QUERY_STRING\" \"$SCRIPT_NAME\"",
        '',
      ]);
      writeScript(globalPost, [
        '#!/bin/sh',
        'body=$(cat)',
        "printf 'Content-Type: text/html; charset=utf-8\\n\\n'",
        "printf '<h1>Global post %s</h1><pre id=\"post-body\">%s</pre>' \"$REQUEST_METHOD\" \"$body\"",
        '',
      ]);
      writeScript(globalScript, [
        '#!/bin/sh',
        "printf 'Content-Type: text/html; charset=utf-8\\n\\n'",
        'cat <<HTML',
        '<!doctype html><html><body>',
        '<h1>Global result $QUERY_STRING</h1>',
        '<p id="script">$SCRIPT_NAME</p>',
        '<a id="global-relative" href="global-other.sh?from=global">Global relative</a>',
        '<a id="self" href="$SCRIPT_NAME?from=self">Self</a>',
        `<a id="back-global" href="$CGI_GLOBAL_PREFIX${other}?from=globalback">Other</a>`,
        '<form method="post" action="global-post.sh?mode=g"><input name="field" value="global"><button id="global-post">Global Post</button></form>',
        '</body></html>',
        'HTML',
        '',
      ]);
      writeScript(join(scripts, 'prefix.sh'), [
        '#!/bin/sh',
        "printf 'Content-Type: text/html; charset=utf-8\\n\\n'",
        'cat <<HTML',
        '<!doctype html><html><body>',
        '<h1>Global home</h1>',
        '<p id="prefix">$CGI_GLOBAL_PREFIX</p>',
        '<a id="relative" href="other.sh?from=relative">Relative</a>',
        `<a id="global" href="$CGI_GLOBAL_PREFIX${globalScript}?from=prefix">Global</a>`,
        `<img id="global-image" src="$CGI_GLOBAL_PREFIX${globalDir}/global.png">`,
        `<img id="file-image" src="file://${globalDir}/global.png">`,
        '</body></html>',
        'HTML',
        '',
      ]);
      await openPreview(page);
      const address = panel(page).locator('.preview-path');
      const openPrefix = async () => {
        await address.fill('cgi://scripts/prefix.sh');
        await address.press('Enter');
        const frame = panel(page).locator('.preview-frame').contentFrame();
        await frame.getByRole('heading', { name: 'Global home' }).waitFor();
        return frame;
      };
      let frame = await openPrefix();
      assert.equal(await frame.locator('#prefix').innerText(), '/@global');
      await until(async () => (await frame.locator('#global-image').evaluate((element) => element.naturalWidth).catch(() => 0)) === 1);
      await until(async () => (await frame.locator('#file-image').evaluate((element) => element.naturalWidth).catch(() => 0)) === 1);
      await frame.locator('#relative').click();
      frame = panel(page).locator('.preview-frame').contentFrame();
      await frame.getByRole('heading', { name: 'Other from=relative' }).waitFor();
      await until(async () => (await address.inputValue()) === 'cgi://scripts/other.sh?from=relative');
      frame = await openPrefix();
      await frame.locator('#global').click();
      frame = panel(page).locator('.preview-frame').contentFrame();
      await frame.getByRole('heading', { name: 'Global result from=prefix' }).waitFor();
      await until(async () => (await address.inputValue()) === `cgi:///@global${globalScript}?from=prefix`);
      assert.equal(await frame.locator('#script').innerText(), `/@global${globalScript}`);
      const globalUrl = await address.inputValue();
      await panel(page).getByRole('button', { name: '刷新' }).click();
      frame = panel(page).locator('.preview-frame').contentFrame();
      await frame.getByRole('heading', { name: 'Global result from=prefix' }).waitFor();
      await until(async () => (await frame.locator('#script').innerText()) === `/@global${globalScript}`);
      await address.fill(globalUrl);
      await address.press('Enter');
      frame = panel(page).locator('.preview-frame').contentFrame();
      await frame.getByRole('heading', { name: 'Global result from=prefix' }).waitFor();
      await until(async () => (await frame.locator('#script').innerText()) === `/@global${globalScript}`);
      await until(async () => (await address.inputValue()) === globalUrl);
      await frame.locator('#global-relative').click();
      frame = panel(page).locator('.preview-frame').contentFrame();
      await frame.getByRole('heading', { name: 'Global other from=global' }).waitFor();
      await until(async () => (await address.inputValue()) === `cgi:///@global${globalOther}?from=global`);
      assert.equal(await frame.locator('#script').innerText(), `/@global${globalOther}`);
      await panel(page).getByRole('button', { name: '后退' }).click();
      frame = panel(page).locator('.preview-frame').contentFrame();
      await frame.getByRole('heading', { name: 'Global result from=prefix' }).waitFor();
      await until(async () => (await address.inputValue()) === globalUrl);
      assert.equal(await frame.locator('#script').innerText(), `/@global${globalScript}`);
      await panel(page).getByRole('button', { name: '前进' }).click();
      frame = panel(page).locator('.preview-frame').contentFrame();
      await frame.getByRole('heading', { name: 'Global other from=global' }).waitFor();
      await until(async () => (await address.inputValue()) === `cgi:///@global${globalOther}?from=global`);
      frame = await openPrefix();
      await frame.locator('#global').click();
      frame = panel(page).locator('.preview-frame').contentFrame();
      await frame.getByRole('heading', { name: 'Global result from=prefix' }).waitFor();
      await frame.locator('#self').click();
      frame = panel(page).locator('.preview-frame').contentFrame();
      await frame.getByRole('heading', { name: 'Global result from=self' }).waitFor();
      await until(async () => (await address.inputValue()) === `cgi:///@global${globalScript}?from=self`);
      frame = await openPrefix();
      await frame.locator('#global').click();
      frame = panel(page).locator('.preview-frame').contentFrame();
      await frame.getByRole('heading', { name: 'Global result from=prefix' }).waitFor();
      await frame.locator('#global-post').click();
      frame = panel(page).locator('.preview-frame').contentFrame();
      await frame.getByRole('heading', { name: 'Global post POST' }).waitFor();
      await until(async () => (await address.inputValue()) === `cgi:///@global${globalPost}?mode=g`);
      assert.match(await frame.locator('#post-body').innerText(), /field=global/);
      frame = await openPrefix();
      await frame.locator('#global').click();
      frame = panel(page).locator('.preview-frame').contentFrame();
      await frame.getByRole('heading', { name: 'Global result from=prefix' }).waitFor();
      await frame.locator('#back-global').click();
      frame = panel(page).locator('.preview-frame').contentFrame();
      await frame.getByRole('heading', { name: 'Other from=globalback' }).waitFor();
      await until(async () => (await address.inputValue()) === `cgi:///@global${other}?from=globalback`);
      assert.deepEqual(errors, []);
    } finally {
      rmSync(globalDir, { recursive: true, force: true });
    }
  }));

  test('a command page externalizes cross-host and target GETs and rejects their POSTs', { timeout: 180000 }, () => withHome('wangcai-preview-cgi-external', lists, async ({ home, open }) => {
    const scripts = join(home, 'scripts');
    mkdirSync(scripts);
    const other = join(scripts, 'other.sh');
    writeFileSync(other, [
      '#!/bin/sh',
      "printf 'Content-Type: text/html; charset=utf-8\\n\\n'",
      "printf '<h1>Other %s</h1>' \"$QUERY_STRING\"",
      '',
    ].join('\n'));
    chmodSync(other, 0o755);
    const external = join(scripts, 'external.sh');
    writeFileSync(external, [
      '#!/bin/sh',
      "printf 'Content-Type: text/html; charset=utf-8\\n\\n'",
      "cat <<'HTML'",
      '<!doctype html><html><body>',
      '<h1>External home</h1>',
      '<a id="cross-link" href="http://example.com/docs?x=1#frag">Cross link</a>',
      '<a id="same-target-link" href="/scripts/other.sh?from=blank" target="_blank">Blank link</a>',
      '<a id="same-link" href="/scripts/other.sh?from=same">Same link</a>',
      '<form method="get" action="http://example.com/search?ignored=1"><input name="q" value="hello world"><button id="cross-get">Cross GET</button></form>',
      '<form id="cross-post-form" method="post" action="http://example.com/post" onsubmit="this.dataset.submitted=\'yes\'"><input name="q" value="secret"><button id="cross-post">Cross POST</button></form>',
      '<form method="get" target="_blank" action="/scripts/other.sh"><input name="prefix" value="target/"><button id="target-get">Target GET</button></form>',
      '<form id="target-post-form" method="post" target="_blank" action="/scripts/other.sh" onsubmit="this.dataset.submitted=\'yes\'"><input name="prefix" value="target/"><button id="target-post">Target POST</button></form>',
      '</body></html>',
      'HTML',
      '',
    ].join('\n'));
    chmodSync(external, 0o755);
    const { desktop, page } = await open();
    await desktop.evaluate(({ shell }) => {
      globalThis.__wangcaiOpened = [];
      shell.openExternal = async (url) => { globalThis.__wangcaiOpened.push(url); };
    });
    const opened = () => desktop.evaluate(() => globalThis.__wangcaiOpened.slice());
    const resetOpened = () => desktop.evaluate(() => { globalThis.__wangcaiOpened = []; });
    await openPreview(page);
    const address = panel(page).locator('.preview-path');
    await address.fill('cgi://scripts/external.sh');
    await address.press('Enter');
    let frame = panel(page).locator('.preview-frame').contentFrame();
    await frame.getByRole('heading', { name: 'External home' }).waitFor();
    const stay = async (label) => {
      await page.waitForTimeout(150);
      assert.equal(await address.inputValue(), 'cgi://scripts/external.sh', label);
      frame = panel(page).locator('.preview-frame').contentFrame();
      await frame.getByRole('heading', { name: 'External home' }).waitFor();
    };
    await resetOpened();
    await frame.locator('#cross-link').click();
    await until(async () => (await opened()).includes('http://example.com/docs?x=1#frag'));
    await stay('cross-host link');
    await resetOpened();
    await frame.locator('#same-target-link').click();
    await until(async () => (await opened()).length === 1);
    assert.match((await opened())[0], /^http:\/\/[^/]+\.localhost:\d+\/scripts\/other\.sh\?from=blank$/);
    await stay('target link');
    await resetOpened();
    await frame.locator('#cross-get').click();
    await until(async () => (await opened()).length === 1);
    assert.deepEqual(await opened(), ['http://example.com/search?q=hello+world']);
    await stay('cross-host GET');
    await resetOpened();
    await frame.locator('#cross-post').click();
    await until(async () => (await frame.locator('#cross-post-form').getAttribute('data-submitted').catch(() => '')) === 'yes');
    await stay('cross-host POST');
    assert.deepEqual(await opened(), []);
    await resetOpened();
    await frame.locator('#target-get').click();
    await until(async () => (await opened()).length === 1);
    assert.match((await opened())[0], /^http:\/\/[^/]+\.localhost:\d+\/scripts\/other\.sh\?prefix=target%2F$/);
    await stay('target GET');
    await resetOpened();
    await frame.locator('#target-post').click();
    await until(async () => (await frame.locator('#target-post-form').getAttribute('data-submitted').catch(() => '')) === 'yes');
    await stay('target POST');
    assert.deepEqual(await opened(), []);
    await resetOpened();
    await frame.locator('#same-link').click();
    frame = panel(page).locator('.preview-frame').contentFrame();
    await frame.getByRole('heading', { name: 'Other from=same' }).waitFor();
    await until(async () => (await address.inputValue()) === 'cgi://scripts/other.sh?from=same');
    assert.deepEqual(await opened(), []);
  }));

  test('an HTML preview opens its external links and respects page click handlers', { timeout: 180000 }, () => withHome('wangcai-preview-html-links', lists, async ({ home, open }) => {
    const html = join(home, 'links.html');
    writeFileSync(html, [
      '<!doctype html><script>window.addEventListener("click", function (event) { if (event.target && event.target.id === "early-stop") event.stopImmediatePropagation(); }, true);</script><html><body>',
      '<h1>HTML links</h1>',
      '<a id="external" href="https://example.com/page?x=1">External</a>',
      '<a id="cancel" href="https://example.com/cancel" onclick="return false">Cancel</a>',
      '<a id="relative" href="other.html">Relative</a>',
      '<a id="late-cancel" href="https://example.com/late">Late cancel</a>',
      '<a id="late-stop" href="https://example.com/stop">Late stop</a>',
      '<a id="capture-stop" href="https://example.com/capture">Capture stop</a>',
      '<a id="early-stop" href="https://example.com/early">Early stop</a>',
      '<p id="mark">no</p>',
      '<script>',
      'window.addEventListener("click", function (event) {',
      '  if (event.target && event.target.id === "capture-stop") event.stopPropagation();',
      '}, true);',
      'window.addEventListener("click", function (event) {',
      '  if (event.target && event.target.id === "late-cancel") { event.preventDefault(); document.getElementById("mark").textContent = "yes"; }',
      '  if (event.target && event.target.id === "late-stop") event.stopPropagation();',
      '});',
      '</script>',
      '</body></html>',
    ].join('\n'));
    const { desktop, page } = await open();
    await desktop.evaluate(({ shell }) => {
      globalThis.__wangcaiOpened = [];
      shell.openExternal = async (url) => { globalThis.__wangcaiOpened.push(url); };
    });
    const opened = () => desktop.evaluate(() => globalThis.__wangcaiOpened.slice());
    await openPreview(page);
    await send(page, { type: 'file', machine, path: html });
    let frame = panel(page).locator('.preview-frame').contentFrame();
    await frame.getByRole('heading', { name: 'HTML links' }).waitFor();
    const stay = async () => {
      await page.waitForTimeout(150);
      assert.equal(await panel(page).locator('.preview-path').inputValue(), html);
      frame = panel(page).locator('.preview-frame').contentFrame();
      await frame.getByRole('heading', { name: 'HTML links' }).waitFor();
    };
    await frame.locator('#external').click();
    await until(async () => (await opened()).includes('https://example.com/page?x=1'));
    await stay();
    await frame.locator('#cancel').click();
    await stay();
    await frame.locator('#relative').click();
    await stay();
    assert.deepEqual(await opened(), ['https://example.com/page?x=1']);
    await frame.locator('#late-cancel').click();
    await until(async () => (await frame.locator('#mark').textContent().catch(() => '')) === 'yes');
    await stay();
    assert.deepEqual(await opened(), ['https://example.com/page?x=1']);
    await frame.locator('#late-stop').click();
    await until(async () => (await opened()).includes('https://example.com/stop'));
    await stay();
    await frame.locator('#capture-stop').click();
    await until(async () => (await opened()).includes('https://example.com/capture'));
    await stay();
    await frame.locator('#early-stop').click();
    await until(async () => (await opened()).includes('https://example.com/early'));
    await stay();
    assert.deepEqual(await opened(), [
      'https://example.com/page?x=1', 'https://example.com/stop', 'https://example.com/capture', 'https://example.com/early',
    ]);
  }));

  test('a command page lets its own handlers cancel links and forms', { timeout: 180000 }, () => withWindow('wangcai-preview-cgi-cancel', lists, async ({ home, page, errors }) => {
    const scripts = join(home, 'scripts');
    mkdirSync(scripts);
    const other = join(scripts, 'other.sh');
    writeFileSync(other, [
      '#!/bin/sh',
      "printf 'Content-Type: text/html; charset=utf-8\\n\\n'",
      "printf '<h1>Other %s</h1>' \"$QUERY_STRING\"",
      '',
    ].join('\n'));
    chmodSync(other, 0o755);
    const post = join(scripts, 'cancelpost.sh');
    writeFileSync(post, [
      '#!/bin/sh',
      'body=$(cat)',
      'mode=${QUERY_STRING#mode=}',
      'count=0; if [ -f "$PWD/cancelpost-$mode.count" ]; then count=$(cat "$PWD/cancelpost-$mode.count"); fi; count=$((count + 1)); printf "%s" "$count" > "$PWD/cancelpost-$mode.count"',
      "printf 'Content-Type: text/html; charset=utf-8\\n\\n'",
      "printf '<h1>Cancel POST %s</h1><p id=\"count\">%s</p><pre id=\"body\">%s</pre>' \"$REQUEST_METHOD\" \"$count\" \"$body\"",
      '',
    ].join('\n'));
    chmodSync(post, 0o755);
    const cancel = join(scripts, 'cancel.sh');
    writeFileSync(cancel, [
      '#!/bin/sh',
      "printf 'Content-Type: text/html; charset=utf-8\\n\\n'",
      "cat <<'HTML'",
      '<!doctype html><html><body>',
      '<h1>Cancel home</h1>',
      '<a id="normal-link" href="/scripts/other.sh?from=normal">Normal link</a>',
      '<a id="inline-link" href="/scripts/other.sh?from=inline" onclick="return false">Inline link</a>',
      '<a id="page-link" href="/scripts/other.sh?from=page">Page link</a>',
      '<a id="capture-stop-link" href="/scripts/other.sh?from=capture-stop">Capture stop link</a>',
      '<a id="capture-immediate-link" href="/scripts/other.sh?from=capture-immediate">Capture immediate link</a>',
      '<a id="bubble-stop-link" href="/scripts/other.sh?from=bubble-stop">Bubble stop link</a>',
      '<a id="bubble-cancel-link" href="/scripts/other.sh?from=bubble-cancel">Bubble cancel link</a>',
      '<form id="inline-form" method="post" action="/scripts/cancelpost.sh?mode=inline" onsubmit="this.dataset.canceled=\'yes\'; return false"><input name="field" value="v"><button type="submit">Inline Form</button></form>',
      '<form id="value-form" method="post" action="/scripts/cancelpost.sh?mode=value" onsubmit="this.dataset.canceled=\'yes\'; event.returnValue=false"><input name="field" value="v"><button type="submit">Value Form</button></form>',
      '<form id="window-form" method="post" action="/scripts/cancelpost.sh?mode=window"><input name="field" value="v"><button type="submit">Window Form</button></form>',
      '<form id="immediate-cancel" method="post" action="/scripts/cancelpost.sh?mode=immediate-cancel" onsubmit="this.dataset.canceled=\'yes\'; event.stopImmediatePropagation(); event.preventDefault()"><input name="field" value="v"><button type="submit">Immediate Cancel</button></form>',
      '<form id="immediate-false" method="post" action="/scripts/cancelpost.sh?mode=immediate-false" onsubmit="this.dataset.canceled=\'yes\'; event.stopImmediatePropagation(); return false"><input name="field" value="v"><button type="submit">Immediate False</button></form>',
      '<form id="stop-form" method="post" action="/scripts/cancelpost.sh?mode=stop"><input name="field" value="stopped"><button type="submit">Stop Form</button></form>',
      '<form id="cancelbubble-form" method="post" action="/scripts/cancelpost.sh?mode=cancelbubble" onsubmit="event.cancelBubble=true"><input name="field" value="bubbled"><button type="submit">CancelBubble Form</button></form>',
      '<form id="stop-bubble-form" method="post" action="/scripts/cancelpost.sh?mode=stop-bubble"><input name="field" value="stop-bubbled"><button type="submit">Stop Bubble Form</button></form>',
      '<form id="cancelbubble-bubble-form" method="post" action="/scripts/cancelpost.sh?mode=cancelbubble-bubble"><input name="field" value="cancelbubble-bubbled"><button type="submit">CancelBubble Bubble Form</button></form>',
      '<form id="cross-post" method="post" action="http://other.example/post" onsubmit="this.dataset.submitted=\'yes\'"><input name="field" value="v"><button type="submit">Cross POST</button></form>',
      '<form id="target-post" method="post" target="_blank" action="/scripts/other.sh" onsubmit="this.dataset.submitted=\'yes\'"><input name="field" value="v"><button type="submit">Target POST</button></form>',
      '<form id="invalid-method" method="post" action="/scripts/other.sh"><input name="prefix" value="invalid-method/"><button type="submit" formmethod="put">Invalid Method</button></form>',
      '<dialog id="dlg"><form id="dialog-form" method="dialog"><button>Close Dialog</button></form></dialog>',
      '<button type="button" id="open-dialog" onclick="document.getElementById(\'dlg\').showModal()">Open Dialog</button>',
      '<p id="click-mark">no</p>',
      '<script>',
      'window.addEventListener("click", function (event) {',
      '  if (event.target && event.target.id === "capture-stop-link") event.stopPropagation();',
      '  if (event.target && event.target.id === "capture-immediate-link") event.stopImmediatePropagation();',
      '}, true);',
      'window.addEventListener("click", function (event) {',
      '  if (event.target && event.target.id === "page-link") { event.preventDefault(); document.getElementById("click-mark").textContent = "yes"; }',
      '  if (event.target && event.target.id === "bubble-stop-link") event.stopPropagation();',
      '  if (event.target && event.target.id === "bubble-cancel-link") event.cancelBubble = true;',
      '});',
      'window.addEventListener("submit", function (event) {',
      '  if (event.target && event.target.id === "window-form") { event.preventDefault(); event.target.dataset.canceled = "yes"; }',
      '  if (event.target && event.target.id === "stop-bubble-form") event.stopPropagation();',
      '  if (event.target && event.target.id === "cancelbubble-bubble-form") event.cancelBubble = true;',
      '}, false);',
      'window.addEventListener("submit", function (event) {',
      '  if (event.target && event.target.id === "stop-form") event.stopPropagation();',
      '}, true);',
      '</script>',
      '</body></html>',
      'HTML',
      '',
    ].join('\n'));
    chmodSync(cancel, 0o755);
    await openPreview(page);
    const address = panel(page).locator('.preview-path');
    const openCancel = async () => {
      await address.fill('cgi://scripts/cancel.sh');
      await address.press('Enter');
      const frame = panel(page).locator('.preview-frame').contentFrame();
      await frame.getByRole('heading', { name: 'Cancel home' }).waitFor();
      return frame;
    };
    let frame = await openCancel();
    const stayCancel = async (label) => {
      await page.waitForTimeout(150);
      assert.equal(await address.inputValue(), 'cgi://scripts/cancel.sh', label);
      frame = panel(page).locator('.preview-frame').contentFrame();
      await frame.getByRole('heading', { name: 'Cancel home' }).waitFor();
    };
    await frame.locator('#inline-link').click();
    await stayCancel('inline link return false');
    await frame.locator('#page-link').click();
    await until(async () => (await frame.locator('#click-mark').textContent().catch(() => '')) === 'yes');
    await stayCancel('window click listener preventDefault');
    await frame.locator('#normal-link').click();
    frame = panel(page).locator('.preview-frame').contentFrame();
    await frame.getByRole('heading', { name: 'Other from=normal' }).waitFor();
    await until(async () => (await address.inputValue()) === 'cgi://scripts/other.sh?from=normal');
    for (const [selector, query] of [
      ['#capture-stop-link', 'capture-stop'],
      ['#capture-immediate-link', 'capture-immediate'],
      ['#bubble-stop-link', 'bubble-stop'],
      ['#bubble-cancel-link', 'bubble-cancel'],
    ]) {
      frame = await openCancel();
      await frame.locator(selector).click();
      frame = panel(page).locator('.preview-frame').contentFrame();
      await frame.getByRole('heading', { name: `Other from=${query}` }).waitFor();
      await until(async () => (await address.inputValue()) === `cgi://scripts/other.sh?from=${query}`);
    }
    frame = await openCancel();
    for (const [selector, label] of [
      ['#inline-form', 'inline submit return false'],
      ['#value-form', 'submit returnValue false'],
      ['#window-form', 'window submit listener preventDefault'],
      ['#immediate-cancel', 'stopImmediatePropagation then preventDefault'],
      ['#immediate-false', 'stopImmediatePropagation then return false'],
    ]) {
      await frame.locator(`${selector} button`).click();
      await until(async () => (await frame.locator(selector).getAttribute('data-canceled').catch(() => '')) === 'yes');
      await stayCancel(label);
    }
    for (const selector of ['#cross-post', '#target-post']) {
      await frame.locator(`${selector} button`).click();
      await until(async () => (await frame.locator(selector).getAttribute('data-submitted').catch(() => '')) === 'yes');
      await stayCancel(`${selector} rejected POST`);
    }
    await frame.locator('#invalid-method button').click();
    frame = panel(page).locator('.preview-frame').contentFrame();
    await frame.getByRole('heading', { name: 'Other prefix=invalid-method%2F' }).waitFor();
    await until(async () => (await address.inputValue()) === 'cgi://scripts/other.sh?prefix=invalid-method%2F');
    frame = await openCancel();
    await frame.locator('#stop-form button').click();
    frame = panel(page).locator('.preview-frame').contentFrame();
    await frame.getByRole('heading', { name: 'Cancel POST POST' }).waitFor();
    await until(async () => (await address.inputValue()) === 'cgi://scripts/cancelpost.sh?mode=stop');
    assert.match(await frame.locator('#body').innerText(), /field=stopped/);
    frame = await openCancel();
    await frame.locator('#cancelbubble-form button').click();
    frame = panel(page).locator('.preview-frame').contentFrame();
    await frame.getByRole('heading', { name: 'Cancel POST POST' }).waitFor();
    await until(async () => (await address.inputValue()) === 'cgi://scripts/cancelpost.sh?mode=cancelbubble');
    assert.equal(await frame.locator('#count').innerText(), '1');
    assert.match(await frame.locator('#body').innerText(), /field=bubbled/);
    await panel(page).getByRole('button', { name: '刷新' }).click();
    await until(async () => {
      const current = panel(page).locator('.preview-frame').contentFrame();
      const count = await current.locator('#count').textContent().catch(() => '');
      const body = await current.locator('#body').textContent().catch(() => '');
      const heading = await current.getByRole('heading', { name: 'Cancel POST POST' }).isVisible().catch(() => false);
      return count === '2' && /field=bubbled/.test(body ?? '') && heading;
    });
    for (const [selector, mode, field] of [
      ['#stop-bubble-form', 'stop-bubble', 'stop-bubbled'],
      ['#cancelbubble-bubble-form', 'cancelbubble-bubble', 'cancelbubble-bubbled'],
    ]) {
      frame = await openCancel();
      await frame.locator(`${selector} button`).click();
      frame = panel(page).locator('.preview-frame').contentFrame();
      await frame.getByRole('heading', { name: 'Cancel POST POST' }).waitFor();
      await until(async () => (await address.inputValue()) === `cgi://scripts/cancelpost.sh?mode=${mode}`);
      assert.match(await frame.locator('#body').innerText(), new RegExp(`field=${field}`));
    }
    frame = await openCancel();
    await frame.locator('#open-dialog').click();
    await until(async () => await frame.locator('#dlg').evaluate((element) => element.open));
    await frame.getByRole('button', { name: 'Close Dialog' }).click();
    await until(async () => !(await frame.locator('#dlg').evaluate((element) => element.open).catch(() => true)));
    await stayCancel('dialog method form');
    assert.deepEqual(errors, []);
  }));

  test('a CGI app fetches data, posts forms and uses workspace root paths through the gateway', { timeout: 180000 }, () => withWindow('wangcai-preview-cgi-app', lists, async ({ home, page, errors }) => {
    const tools = join(home, 'tools');
    const assets = join(home, 'assets');
    mkdirSync(tools);
    mkdirSync(assets);
    writeFileSync(join(assets, 'pic.png'), png);
    const data = join(tools, 'data.sh');
    writeFileSync(data, [
      '#!/bin/sh',
      'count=0',
      'if [ -f "$PWD/tools/data.count" ]; then count=$(cat "$PWD/tools/data.count"); fi',
      'count=$((count + 1))',
      'printf "%s" "$count" > "$PWD/tools/data.count"',
      "printf 'Content-Type: application/json; charset=utf-8\\n\\n'",
      'printf \'{"count":%s}\' "$count"',
      '',
    ].join('\n'));
    chmodSync(data, 0o755);
    const echo = join(tools, 'echo.sh');
    writeFileSync(echo, [
      '#!/bin/sh',
      'count=0',
      'if [ -f "$PWD/tools/echo.count" ]; then count=$(cat "$PWD/tools/echo.count"); fi',
      'count=$((count + 1))',
      'printf "%s" "$count" > "$PWD/tools/echo.count"',
      "printf 'Content-Type: text/html; charset=utf-8\\n\\n'",
      'printf \'<h1>Echo %s</h1><p id="method">%s</p><pre id="body">%s</pre><span id="count">%s</span>\' "$QUERY_STRING" "$REQUEST_METHOD" "$(cat)" "$count"',
      '',
    ].join('\n'));
    chmodSync(echo, 0o755);
    const next = join(tools, 'next.sh');
    writeFileSync(next, [
      '#!/bin/sh',
      "printf 'Content-Type: text/html; charset=utf-8\\n\\n'",
      "printf '<h1>Next %s</h1>' \"$QUERY_STRING\"",
      '',
    ].join('\n'));
    chmodSync(next, 0o755);
    const failing = join(tools, 'fail.sh');
    writeFileSync(failing, '#!/bin/sh\necho post-failed >&2\nexit 2\n');
    chmodSync(failing, 0o755);
    const app = join(tools, 'app.sh');
    writeFileSync(app, [
      '#!/bin/sh',
      "printf 'Content-Type: text/html; charset=utf-8\\n\\n'",
      "cat <<'HTML'",
      '<!doctype html><html><body data-marker="marker"><h1>Gateway App</h1>',
      '<img id="asset" src="/assets/pic.png"><div id="rows">initial</div>',
      '<button id="load" type="button" onclick="loadRows()">再次读取</button>',
      '<a id="root-link" href="/tools/next.sh?from=link">next</a>',
      '<form method="post" action="/tools/echo.sh?from=form"><input name="name" value="post-value"><button type="submit">提交</button></form>',
      '<form method="post" action="/tools/fail.sh"><button type="submit">失败提交</button></form>',
      '<script>',
      'document.body.dataset.marker = String(Math.random());',
      'function loadRows() { return fetch("/tools/data.sh").then((r) => r.json()).then((data) => { document.getElementById("rows").textContent = "rows " + data.count; }); }',
      'loadRows();',
      '</script></body></html>',
      'HTML',
      '',
    ].join('\n'));
    chmodSync(app, 0o755);
    await openPreview(page);
    const address = panel(page).locator('.preview-path');
    await address.fill('cgi://tools/app.sh');
    await address.press('Enter');
    let frame = panel(page).locator('.preview-frame').contentFrame();
    await frame.getByRole('heading', { name: 'Gateway App' }).waitFor();
    await until(async () => (await frame.locator('#rows').innerText()) === 'rows 1');
    const marker = await frame.locator('body').getAttribute('data-marker');
    assert.ok(marker && marker !== 'marker');
    await frame.getByRole('button', { name: '再次读取' }).click();
    await until(async () => (await frame.locator('#rows').innerText()) === 'rows 2');
    assert.equal(await frame.locator('body').getAttribute('data-marker'), marker, 'fetch updates the same document');
    await until(async () => (await frame.locator('#asset').evaluate((image) => image.naturalWidth)) === 1);
    await frame.getByRole('button', { name: '提交', exact: true }).click();
    frame = panel(page).locator('.preview-frame').contentFrame();
    await frame.getByRole('heading', { name: 'Echo from=form' }).waitFor();
    assert.equal(await frame.locator('#method').innerText(), 'POST');
    assert.equal(await frame.locator('#body').innerText(), 'name=post-value');
    await until(async () => (await address.inputValue()) === 'cgi://tools/echo.sh?from=form');
    assert.equal(await frame.locator('#count').innerText(), '1');
    await panel(page).getByRole('button', { name: '刷新' }).click();
    await until(async () => {
      const current = panel(page).locator('.preview-frame').contentFrame();
      return await current.locator('#count').textContent().catch(() => null) === '2';
    });
    frame = panel(page).locator('.preview-frame').contentFrame();
    assert.equal(await frame.locator('#method').innerText(), 'POST');
    assert.equal(await frame.locator('#body').innerText(), 'name=post-value');
    await panel(page).getByRole('button', { name: '后退' }).click();
    frame = panel(page).locator('.preview-frame').contentFrame();
    await frame.getByRole('heading', { name: 'Gateway App' }).waitFor();
    await until(async () => (await address.inputValue()) === 'cgi://tools/app.sh');
    await panel(page).getByRole('button', { name: '前进' }).click();
    await until(async () => {
      const current = panel(page).locator('.preview-frame').contentFrame();
      return await current.locator('#count').textContent().catch(() => null) === '3';
    });
    frame = panel(page).locator('.preview-frame').contentFrame();
    assert.equal(await frame.locator('#method').innerText(), 'POST');
    assert.equal(await frame.locator('#body').innerText(), 'name=post-value');
    await panel(page).getByRole('button', { name: '后退' }).click();
    frame = panel(page).locator('.preview-frame').contentFrame();
    await frame.getByRole('heading', { name: 'Gateway App' }).waitFor();
    await until(async () => (await address.inputValue()) === 'cgi://tools/app.sh');
    const retainedMarker = await frame.locator('body').getAttribute('data-marker');
    await frame.getByRole('button', { name: '失败提交' }).click();
    await page.locator('.notification.error').filter({ hasText: 'post-failed' }).waitFor();
    await panel(page).locator('.preview-progress').waitFor({ state: 'hidden' });
    assert.equal(await frame.locator('body').getAttribute('data-marker'), retainedMarker, 'a failed POST keeps the previous page');
    await frame.getByRole('link', { name: 'next' }).click();
    frame = panel(page).locator('.preview-frame').contentFrame();
    await frame.getByRole('heading', { name: 'Next from=link' }).waitFor();
    await until(async () => (await address.inputValue()) === 'cgi://tools/next.sh?from=link');
    assert.deepEqual(errors, []);
  }));

  test('two workspaces share the same gateway server with their own session origins', { timeout: 180000 }, () => withWindow('wangcai-preview-cgi-workspaces', lists, async ({ home, page, errors }) => {
    const scripts = join(home, 'scripts');
    mkdirSync(scripts);
    for (const name of ['one', 'two']) {
      const file = join(scripts, `${name}.sh`);
      writeFileSync(file, `#!/bin/sh\nprintf 'Content-Type: text/html; charset=utf-8\\n\\n'\nprintf '<h1>${name}</h1>'\n`);
      chmodSync(file, 0o755);
    }
    const openWith = async (name) => {
      await createWorkspace(page);
      await showView(page);
      const workspaceId = await page.evaluate(async () => (await window.wangcai.call('request', 'terminal-agent', 'config')).active);
      const click = { type: 'cgi', uri: `cgi://scripts/${name}.sh`, machine, workspaceId, cwd: home };
      await page.evaluate((payload) => window.wangcai.call('publish', 'onclick', payload, 'window'), click);
      const uri = `cgi://scripts/${name}.sh`;
      await until(async () => (await panel(page).locator('.preview-path').evaluateAll((items, expected) => items.some((item) => item.value === expected), uri)));
    };
    await openWith('one');
    await openWith('two');
    await until(async () => (await panel(page).locator('.preview-frame').count()) === 2);
    const origins = await panel(page).locator('.preview-frame').evaluateAll((frames) => frames.map((frame) => new URL(frame.src).origin));
    assert.equal(origins.length, 2);
    const parsed = origins.map((origin) => new URL(origin));
    assert.equal(new Set(parsed.map((url) => url.port)).size, 1, 'one gateway port serves both workspaces');
    assert.equal(new Set(origins).size, 2, 'each workspace has its own session origin');
    assert.deepEqual(errors, []);
  }));

  test('a cgi onclick from another plugin opens its page here, and other content clicks are ignored', { timeout: 180000 }, () => withWindow('wangcai-preview-cgi-click', lists, async ({ home, page, errors }) => {
    const scripts = join(home, 'scripts');
    mkdirSync(scripts);
    mkdirSync(join(scripts, 'static.sh'));
    writeFileSync(join(scripts, 'static.sh', 'asset.txt'), 'static-first');
    const gen = join(scripts, 'gen.sh');
    writeFileSync(gen, '#!/bin/sh\nprintf \'<h1>Linked %s</h1>\' "$QUERY_STRING"\n');
    chmodSync(gen, 0o755);
    await openPreview(page);
    const workspaceId = await page.evaluate(async () => (await window.wangcai.call('request', 'terminal-agent', 'config')).active);
    const click = { type: 'cgi', uri: 'cgi://scripts/gen.sh?from=click', machine, workspaceId, cwd: home };
    await page.evaluate((payload) => window.wangcai.call('publish', 'onclick', payload, 'window'), click);
    let frame = panel(page).locator('.preview-frame').contentFrame();
    await frame.getByRole('heading', { name: 'Linked from=click' }).waitFor();
    await until(async () => (await panel(page).locator('.preview-path').inputValue()) === 'cgi://scripts/gen.sh?from=click');
    // A content this view does not draw does not replace the page.
    await page.evaluate((payload) => window.wangcai.call('publish', 'onclick', payload, 'window'), {
      type: 'exec', uri: 'exec://git%20status', machine, workspaceId, cwd: home,
    });
    await page.waitForTimeout(200);
    assert.equal(await panel(page).locator('.preview-path').inputValue(), 'cgi://scripts/gen.sh?from=click');
    // A command launched from a subdirectory still maps root paths and file URLs to the workspace root.
    mkdirSync(join(scripts, 'deep'));
    writeFileSync(join(home, 'pic.png'), png);
    writeFileSync(join(home, 'notes.md'), '# Root notes\n');
    const deep = join(scripts, 'deep', 'root.sh');
    writeFileSync(deep, [
      '#!/bin/sh',
      "printf 'Content-Type: text/html; charset=utf-8\\n\\n'",
      "printf '<h1>Root from=sub</h1><img id=\"root-image\" src=\"/pic.png\"><a id=\"root-file\" href=\"file://notes.md\">root notes</a>'",
      '',
    ].join('\n'));
    chmodSync(deep, 0o755);
    const subClick = { type: 'cgi', uri: 'cgi://deep/root.sh?from=sub', machine, workspaceId, cwd: scripts };
    await page.evaluate((payload) => window.wangcai.call('publish', 'onclick', payload, 'window'), subClick);
    frame = panel(page).locator('.preview-frame').contentFrame();
    await frame.getByRole('heading', { name: 'Root from=sub' }).waitFor();
    await until(async () => (await frame.locator('#root-image').evaluate((image) => image.naturalWidth)) === 1);
    await until(async () => (await panel(page).locator('.preview-path').inputValue()) === 'cgi://deep/root.sh?from=sub');
    await frame.getByRole('link', { name: 'root notes' }).click();
    await panel(page).getByRole('heading', { name: 'Root notes' }).waitFor();
    await until(async () => (await panel(page).locator('.preview-path').inputValue()) === join(home, 'notes.md'));
    assert.deepEqual(errors, []);
  }));

  test('a command page follows redirects, script navigations and POST failures', { timeout: 180000 }, () => withWindow('wangcai-preview-cgi-redirect', lists, async ({ home, page, errors }) => {
    const scripts = join(home, 'scripts');
    mkdirSync(scripts);
    writeFileSync(join(home, 'notes.txt'), 'Redirected notes');
    const redirect = join(scripts, 'redirect.sh');
    writeFileSync(redirect, '#!/bin/sh\nprintf \'Status: 302 Found\\nLocation: /notes.txt\\n\\n\'\n');
    chmodSync(redirect, 0o755);
    const failing = join(scripts, 'fail.sh');
    writeFileSync(failing, '#!/bin/sh\necho "nav-failed$QUERY_STRING" >&2\nexit 2\n');
    chmodSync(failing, 0o755);
    const next = join(scripts, 'next.sh');
    writeFileSync(next, [
      '#!/bin/sh',
      'count=0',
      'if [ -f "$PWD/next.count" ]; then count=$(cat "$PWD/next.count"); fi',
      'count=$((count + 1))',
      'printf "%s" "$count" > "$PWD/next.count"',
      "printf 'Content-Type: text/html; charset=utf-8\\n\\n'",
      "printf '<h1>Next page</h1><p id=\"next-method\">%s</p><span id=\"next-count\">%s</span><button type=\"button\" onclick=\"location.href=&#39;/scripts/fail.sh?next=1&#39;\">Next Fail</button>' \"$REQUEST_METHOD\" \"$count\"",
      '',
    ].join('\n'));
    chmodSync(next, 0o755);
    const navfail = join(scripts, 'navfail.sh');
    writeFileSync(navfail, [
      '#!/bin/sh',
      "printf 'Content-Type: text/html; charset=utf-8\\n\\n'",
      "printf '<h1>Nav page</h1><button type=\"button\" onclick=\"location.href=&#39;/scripts/fail.sh?a=1&#39;\">Navigate A</button><button type=\"button\" onclick=\"location.href=&#39;/scripts/fail.sh?b=2&#39;\">Navigate B</button><button type=\"button\" onclick=\"location.href=&#39;/scripts/fail.sh?c=3&#39;\">Navigate C</button><button type=\"button\" onclick=\"location.href=&#39;/scripts/fail.sh?d=4&#39;\">Navigate D</button><button type=\"button\" onclick=\"location.href=&#39;/scripts/next.sh?from=script&#39;\">Go Next</button>'",
      '',
    ].join('\n'));
    chmodSync(navfail, 0o755);
    const flaky = join(scripts, 'flaky.sh');
    writeFileSync(flaky, [
      '#!/bin/sh',
      'count=0',
      'if [ -f "$PWD/flaky.count" ]; then count=$(cat "$PWD/flaky.count"); fi',
      'count=$((count + 1))',
      'printf "%s" "$count" > "$PWD/flaky.count"',
      'if [ "$count" != "1" ]; then echo restore-failed >&2; exit 2; fi',
      "printf 'Content-Type: text/html; charset=utf-8\\n\\n'",
      "printf '<h1>Flaky restore</h1><button type=\"button\" onclick=\"location.href=&#39;/scripts/fail.sh?flaky=1&#39;\">Flaky Fail</button>'",
      '',
    ].join('\n'));
    chmodSync(flaky, 0o755);
    const form = join(scripts, 'form.sh');
    writeFileSync(form, [
      '#!/bin/sh',
      "printf 'Content-Type: text/html; charset=utf-8\\n\\n'",
      "printf '<h1>Form page</h1><form method=\"post\" action=\"/scripts/postpage.sh\"><input name=\"field\" value=\"posted\"><button type=\"submit\">Send Post</button></form>'",
      '',
    ].join('\n'));
    chmodSync(form, 0o755);
    const redirform = join(scripts, 'redirform.sh');
    writeFileSync(redirform, [
      '#!/bin/sh',
      "printf 'Content-Type: text/html; charset=utf-8\\n\\n'",
      "printf '<h1>Redirect form</h1><form method=\"post\" action=\"/scripts/postredir.sh\"><input name=\"redir\" value=\"yes\"><button type=\"submit\">Redir Post</button></form>'",
      '',
    ].join('\n'));
    chmodSync(redirform, 0o755);
    const redirectMethods = join(scripts, 'redirectmethods.sh');
    writeFileSync(redirectMethods, [
      '#!/bin/sh',
      "printf 'Content-Type: text/html; charset=utf-8\\n\\n'",
      "printf '<h1>Redirect methods</h1><form method=\"post\" action=\"/scripts/redir307.sh\"><input name=\"field\" value=\"preserved\"><button type=\"submit\">Send 307</button></form><form method=\"post\" action=\"/scripts/redir308.sh\"><input name=\"field\" value=\"preserved\"><button type=\"submit\">Send 308</button></form><form method=\"post\" action=\"/scripts/self307.sh\"><input name=\"field\" value=\"preserved\"><button type=\"submit\">Send Self 307</button></form><form method=\"post\" action=\"/scripts/self308.sh\"><input name=\"field\" value=\"preserved\"><button type=\"submit\">Send Self 308</button></form><form method=\"post\" action=\"/scripts/target.sh?mode=hash#form-frag\"><input name=\"field\" value=\"preserved\"><button type=\"submit\">Send Hash</button></form><form method=\"post\" action=\"/scripts/target.sh?mode=early\"><input name=\"field\" value=\"preserved\"><button type=\"submit\">Send Early Hash</button></form><form id=\"programmatic\" method=\"post\" action=\"/scripts/target.sh?mode=programmatic\"><input name=\"field\" value=\"preserved\"><input name=\"submit\" value=\"shadow\"></form><button type=\"button\" onclick=\"HTMLFormElement.prototype.submit.call(document.getElementById(&#39;programmatic&#39;))\">Send Programmatic</button><form id=\"requestprogrammatic\" method=\"post\" action=\"/scripts/target.sh?mode=request\"><input name=\"field\" value=\"preserved\"></form><button type=\"button\" onclick=\"document.getElementById(&#39;requestprogrammatic&#39;).requestSubmit()\">Send RequestSubmit</button><form method=\"post\" action=\"/scripts/enctype.sh\"><input name=\"field\" value=\"preserved\"><button type=\"submit\" formenctype=\"multipart/form-data\">Send Enctype</button></form><form method=\"post\" action=\"/scripts/enctype.sh\" enctype=\"multipart/form-data\"><input name=\"field\" value=\"preserved\"><button type=\"submit\" formenctype=\"\">Send Empty Enctype</button></form><form method=\"post\" action=\"/scripts/fileecho.sh\" enctype=\"multipart/form-data\"><input type=\"file\" name=\"upload\"><button type=\"submit\">Send File</button></form><form method=\"post\" action=\"/scripts/target.sh?mode=canceled\" onsubmit=\"event.preventDefault(); this.dataset.canceled=&#39;yes&#39;\"><input name=\"field\" value=\"preserved\"><button type=\"submit\">Send Canceled</button></form><form method=\"post\" action=\"/scripts/target.sh?mode=stopped\" onsubmit=\"event.stopPropagation()\"><input name=\"field\" value=\"preserved\"><button type=\"submit\">Send Stopped</button></form><form id=\"synthetic\" method=\"post\" action=\"/scripts/target.sh?mode=synthetic\"><input name=\"field\" value=\"preserved\"></form><button type=\"button\" onclick=\"document.getElementById(&#39;synthetic&#39;).dispatchEvent(new Event(&#39;submit&#39;,{bubbles:true,cancelable:true}))\">Send Synthetic</button><form method=\"post\" action=\"/scripts/redir-missing.sh\"><input name=\"field\" value=\"preserved\"><button type=\"submit\">Send Missing</button></form>'",
      '',
    ].join('\n'));
    chmodSync(redirectMethods, 0o755);
    const redirMissing = join(scripts, 'redir-missing.sh');
    writeFileSync(redirMissing, [
      '#!/bin/sh',
      "printf 'Status: 302 Found\\nLocation: /missing-file.txt\\n\\n'",
      '',
    ].join('\n'));
    chmodSync(redirMissing, 0o755);
    const enctype = join(scripts, 'enctype.sh');
    writeFileSync(enctype, [
      '#!/bin/sh',
      'body=$(cat)',
      "printf 'Content-Type: text/html; charset=utf-8\\n\\n'",
      "printf '<h1>Enctype result</h1><p id=\"enctype-method\">%s</p><p id=\"enctype-type\">%s</p><pre id=\"enctype-body\">%s</pre>' \"$REQUEST_METHOD\" \"$CONTENT_TYPE\" \"$body\"",
      '',
    ].join('\n'));
    chmodSync(enctype, 0o755);
    const fileecho = join(scripts, 'fileecho.sh');
    writeFileSync(fileecho, [
      '#!/bin/sh',
      'body=$(cat)',
      'count=0; if [ -f "$PWD/fileecho.count" ]; then count=$(cat "$PWD/fileecho.count"); fi; count=$((count + 1)); printf "%s" "$count" > "$PWD/fileecho.count"',
      "printf 'Content-Type: text/html; charset=utf-8\\n\\n'",
      "printf '<h1>Upload result</h1><p id=\"upload-method\">%s</p><p id=\"upload-count\">%s</p><pre id=\"upload-body\">%s</pre>' \"$REQUEST_METHOD\" \"$count\" \"$body\"",
      '',
    ].join('\n'));
    chmodSync(fileecho, 0o755);
    for (const status of [307, 308]) {
      const redir = join(scripts, `redir${status}.sh`);
      writeFileSync(redir, [
        '#!/bin/sh',
        `count=0; if [ -f "$PWD/redir${status}.count" ]; then count=$(cat "$PWD/redir${status}.count"); fi; count=$((count + 1)); printf "%s" "$count" > "$PWD/redir${status}.count"`,
        `printf 'Status: ${status} Temporary Redirect\\nLocation: /scripts/target.sh?mode=${status}\\n\\n'`,
        '',
      ].join('\n'));
      chmodSync(redir, 0o755);
      const selfRedir = join(scripts, `self${status}.sh`);
      writeFileSync(selfRedir, [
        '#!/bin/sh',
        `count=0; if [ -f "$PWD/self${status}.count" ]; then count=$(cat "$PWD/self${status}.count"); fi; count=$((count + 1)); printf "%s" "$count" > "$PWD/self${status}.count"`,
        `if [ "$count" = "1" ]; then printf 'Status: ${status} Temporary Redirect\\nLocation: /scripts/self${status}.sh#same-${status}\\n\\n'; exit 0; fi`,
        "printf 'Content-Type: text/html; charset=utf-8\\n\\n'",
        `printf '<h1>Self ${status}</h1><p id="self-method">%s</p><p id="self-count">%s</p>' "$REQUEST_METHOD" "$count"`,
        '',
      ].join('\n'));
      chmodSync(selfRedir, 0o755);
    }
    const target = join(scripts, 'target.sh');
    writeFileSync(target, [
      '#!/bin/sh',
      'body=$(cat)',
      'mode=${QUERY_STRING#mode=}',
      'count=0; if [ -f "$PWD/target-$mode.count" ]; then count=$(cat "$PWD/target-$mode.count"); fi; count=$((count + 1)); printf "%s" "$count" > "$PWD/target-$mode.count"',
      'prefix=""',
      'if [ "$mode" = "early" ]; then prefix="<script>location.hash=\'early\'</script>"; fi',
      "printf 'Content-Type: text/html; charset=utf-8\\n\\n'",
      "printf '<h1>Method target</h1><p id=\"target-method\">%s</p><p id=\"target-body\">%s</p><p id=\"target-count\">%s</p>%s<button id=\"set-hash\" type=\"button\" onclick=\"location.hash=&#39;later&#39;\">Set Hash</button>' \"$REQUEST_METHOD\" \"$body\" \"$count\" \"$prefix\"",
      '',
    ].join('\n'));
    chmodSync(target, 0o755);
    const postredir = join(scripts, 'postredir.sh');
    writeFileSync(postredir, [
      '#!/bin/sh',
      'count=0',
      'if [ -f "$PWD/postredir.count" ]; then count=$(cat "$PWD/postredir.count"); fi',
      'count=$((count + 1))',
      'printf "%s" "$count" > "$PWD/postredir.count"',
      "printf 'Status: 302 Found\\nLocation: /scripts/next.sh?from=post-redirect\\n\\n'",
      '',
    ].join('\n'));
    chmodSync(postredir, 0o755);
    const restr = join(scripts, 'restr.sh');
    writeFileSync(restr, [
      '#!/bin/sh',
      'count=0',
      'if [ -f "$PWD/restr.count" ]; then count=$(cat "$PWD/restr.count"); fi',
      'count=$((count + 1))',
      'printf "%s" "$count" > "$PWD/restr.count"',
      'if [ "$count" = "1" ]; then',
      "  printf 'Content-Type: text/html; charset=utf-8\\n\\n<h1>Restore redirect</h1><button type=\"button\" onclick=\"location.href=&#39;/scripts/fail.sh?rr=1&#39;\">Restore Redirect Fail</button>'",
      'else',
      "  printf 'Status: 302 Found\\nLocation: /scripts/next.sh?from=restored\\n\\n'",
      'fi',
      '',
    ].join('\n'));
    chmodSync(restr, 0o755);
    const postpage = join(scripts, 'postpage.sh');
    writeFileSync(postpage, [
      '#!/bin/sh',
      'body=$(cat)',
      "printf 'Content-Type: text/html; charset=utf-8\\n\\n'",
      "printf '<h1>Post result %s</h1><p id=\"post-body\">%s</p><button type=\"button\" onclick=\"location.href=&#39;/scripts/fail.sh?post=1&#39;\">Post Fail A</button><button type=\"button\" onclick=\"location.href=&#39;/scripts/fail.sh?post=2&#39;\">Post Fail B</button><button type=\"button\" onclick=\"location.href=&#39;/scripts/next.sh?from=post&#39;\">Post Go Next</button>' \"$REQUEST_METHOD\" \"$body\"",
      '',
    ].join('\n'));
    chmodSync(postpage, 0o755);
    await openPreview(page);
    const address = panel(page).locator('.preview-path');
    await address.fill('cgi://scripts/redirect.sh');
    await address.press('Enter');
    let frame = panel(page).locator('.preview-frame').contentFrame();
    await frame.locator('.preview-text').filter({ hasText: 'Redirected notes' }).waitFor();
    await until(async () => (await address.inputValue()) === 'cgi://notes.txt');
    await address.fill('cgi://scripts/navfail.sh');
    await address.press('Enter');
    frame = panel(page).locator('.preview-frame').contentFrame();
    await frame.getByRole('heading', { name: 'Nav page' }).waitFor();
    for (const [label, error] of [
      ['Navigate A', 'nav-faileda=1'], ['Navigate B', 'nav-failedb=2'],
      ['Navigate C', 'nav-failedc=3'], ['Navigate D', 'nav-failedd=4'],
    ]) {
      await frame.getByRole('button', { name: label }).click();
      await page.locator('.notification.error').filter({ hasText: error }).waitFor();
      await until(async () => {
        const current = panel(page).locator('.preview-frame').contentFrame();
        return await current.getByRole('heading', { name: 'Nav page' }).isVisible().catch(() => false);
      });
      frame = panel(page).locator('.preview-frame').contentFrame();
      assert.equal(await address.inputValue(), 'cgi://scripts/navfail.sh');
      await page.waitForTimeout(150);
    }
    await frame.getByRole('button', { name: 'Go Next' }).click();
    frame = panel(page).locator('.preview-frame').contentFrame();
    await frame.getByRole('heading', { name: 'Next page' }).waitFor();
    await until(async () => (await address.inputValue()) === 'cgi://scripts/next.sh?from=script');
    await frame.getByRole('button', { name: 'Next Fail' }).click();
    await page.locator('.notification.error').filter({ hasText: 'nav-failednext=1' }).waitFor();
    await until(async () => {
      const current = panel(page).locator('.preview-frame').contentFrame();
      return await current.getByRole('heading', { name: 'Next page' }).isVisible().catch(() => false);
    });
    assert.equal(await address.inputValue(), 'cgi://scripts/next.sh?from=script');
    await address.fill('cgi://scripts/flaky.sh');
    await address.press('Enter');
    frame = panel(page).locator('.preview-frame').contentFrame();
    await frame.getByRole('heading', { name: 'Flaky restore' }).waitFor();
    await frame.getByRole('button', { name: 'Flaky Fail' }).click();
    await page.locator('.notification.error').filter({ hasText: 'nav-failedflaky=1' }).waitFor();
    await until(async () => readFileSync(join(home, 'flaky.count'), 'utf8') === '4');
    await page.waitForTimeout(300);
    assert.equal(readFileSync(join(home, 'flaky.count'), 'utf8'), '4', 'restoration stops after three failed attempts');
    await panel(page).locator('.preview-message').filter({ hasText: '读取失败' }).waitFor();
    await address.fill('cgi://scripts/form.sh');
    await address.press('Enter');
    frame = panel(page).locator('.preview-frame').contentFrame();
    await frame.getByRole('heading', { name: 'Form page' }).waitFor();
    await frame.getByRole('button', { name: 'Send Post' }).click();
    frame = panel(page).locator('.preview-frame').contentFrame();
    await frame.getByRole('heading', { name: 'Post result POST' }).waitFor();
    assert.match(await frame.locator('#post-body').innerText(), /field=posted/);
    for (const [label, error] of [['Post Fail A', 'nav-failedpost=1'], ['Post Fail B', 'nav-failedpost=2']]) {
      await frame.getByRole('button', { name: label }).click();
      await page.locator('.notification.error').filter({ hasText: error }).waitFor();
      await until(async () => {
        const current = panel(page).locator('.preview-frame').contentFrame();
        const heading = await current.getByRole('heading', { name: 'Post result POST' }).isVisible().catch(() => false);
        const body = await current.locator('#post-body').textContent().catch(() => '');
        return heading && /field=posted/.test(body ?? '');
      });
      frame = panel(page).locator('.preview-frame').contentFrame();
      assert.equal(await address.inputValue(), 'cgi://scripts/postpage.sh');
    }
    await frame.getByRole('button', { name: 'Post Go Next' }).click();
    frame = panel(page).locator('.preview-frame').contentFrame();
    await frame.getByRole('heading', { name: 'Next page' }).waitFor();
    await until(async () => (await address.inputValue()) === 'cgi://scripts/next.sh?from=post');
    assert.equal(await frame.locator('#next-method').innerText(), 'GET');
    assert.equal(await frame.locator('#next-count').innerText(), '3');
    await panel(page).getByRole('button', { name: '刷新' }).click();
    await until(async () => {
      const current = panel(page).locator('.preview-frame').contentFrame();
      const count = await current.locator('#next-count').textContent().catch(() => '');
      const method = await current.locator('#next-method').textContent().catch(() => '');
      return count === '4' && method === 'GET';
    });
    assert.equal(await address.inputValue(), 'cgi://scripts/next.sh?from=post');
    await address.fill('cgi://scripts/redirform.sh');
    await address.press('Enter');
    frame = panel(page).locator('.preview-frame').contentFrame();
    await frame.getByRole('heading', { name: 'Redirect form' }).waitFor();
    await frame.getByRole('button', { name: 'Redir Post' }).click();
    frame = panel(page).locator('.preview-frame').contentFrame();
    await frame.getByRole('heading', { name: 'Next page' }).waitFor();
    await until(async () => (await address.inputValue()) === 'cgi://scripts/next.sh?from=post-redirect');
    assert.equal(await frame.locator('#next-method').innerText(), 'GET');
    assert.equal(await frame.locator('#next-count').innerText(), '5');
    await panel(page).getByRole('button', { name: '刷新' }).click();
    await until(async () => {
      const current = panel(page).locator('.preview-frame').contentFrame();
      const count = await current.locator('#next-count').textContent().catch(() => '');
      const method = await current.locator('#next-method').textContent().catch(() => '');
      return count === '6' && method === 'GET';
    });
    assert.equal(readFileSync(join(home, 'postredir.count'), 'utf8'), '1', 'reloading after a POST redirect does not replay the POST');
    assert.equal(await address.inputValue(), 'cgi://scripts/next.sh?from=post-redirect');
    await address.fill('cgi://scripts/restr.sh');
    await address.press('Enter');
    frame = panel(page).locator('.preview-frame').contentFrame();
    await frame.getByRole('heading', { name: 'Restore redirect' }).waitFor();
    await frame.getByRole('button', { name: 'Restore Redirect Fail' }).click();
    await page.locator('.notification.error').filter({ hasText: 'nav-failedrr=1' }).waitFor();
    await until(async () => {
      const current = panel(page).locator('.preview-frame').contentFrame();
      return await current.getByRole('heading', { name: 'Next page' }).isVisible().catch(() => false);
    });
    await until(async () => (await address.inputValue()) === 'cgi://scripts/next.sh?from=restored');
    frame = panel(page).locator('.preview-frame').contentFrame();
    assert.equal(await frame.locator('#next-method').innerText(), 'GET');
    await panel(page).getByRole('button', { name: '后退' }).click();
    await until(async () => (await address.inputValue()) === 'cgi://scripts/next.sh?from=post-redirect');
    frame = panel(page).locator('.preview-frame').contentFrame();
    await frame.getByRole('heading', { name: 'Next page' }).waitFor();

    await address.fill('cgi://scripts/redirectmethods.sh');
    await address.press('Enter');
    frame = panel(page).locator('.preview-frame').contentFrame();
    await frame.getByRole('heading', { name: 'Redirect methods' }).waitFor();
    for (const status of [307, 308]) {
      await frame.getByRole('button', { name: `Send ${status}` }).click();
      frame = panel(page).locator('.preview-frame').contentFrame();
      await frame.getByRole('heading', { name: 'Method target' }).waitFor();
      await until(async () => (await address.inputValue()) === `cgi://scripts/target.sh?mode=${status}`);
      assert.equal(await frame.locator('#target-method').innerText(), 'POST');
      assert.match(await frame.locator('#target-body').innerText(), /field=preserved/);
      assert.equal(await frame.locator('#target-count').innerText(), '1');
      await panel(page).getByRole('button', { name: '刷新' }).click();
      await until(async () => {
        const current = panel(page).locator('.preview-frame').contentFrame();
        const count = await current.locator('#target-count').textContent().catch(() => '');
        const method = await current.locator('#target-method').textContent().catch(() => '');
        return count === '2' && method === 'POST';
      });
      assert.equal(readFileSync(join(home, `redir${status}.count`), 'utf8'), '1', `reloading after a ${status} redirect posts to the target directly`);
      assert.equal(await address.inputValue(), `cgi://scripts/target.sh?mode=${status}`);
      await address.fill('cgi://scripts/redirectmethods.sh');
      await address.press('Enter');
      frame = panel(page).locator('.preview-frame').contentFrame();
      await frame.getByRole('heading', { name: 'Redirect methods' }).waitFor();
    }
    for (const status of [307, 308]) {
      await frame.getByRole('button', { name: `Send Self ${status}` }).click();
      frame = panel(page).locator('.preview-frame').contentFrame();
      await frame.getByRole('heading', { name: `Self ${status}` }).waitFor();
      await until(async () => (await address.inputValue()) === `cgi://scripts/self${status}.sh#same-${status}`);
      assert.equal(await frame.locator('#self-method').innerText(), 'POST');
      assert.equal(await frame.locator('#self-count').innerText(), '2');
      await panel(page).getByRole('button', { name: '刷新' }).click();
      await until(async () => {
        const current = panel(page).locator('.preview-frame').contentFrame();
        const count = await current.locator('#self-count').textContent().catch(() => '');
        const method = await current.locator('#self-method').textContent().catch(() => '');
        return count === '3' && method === 'POST';
      });
      assert.equal(await address.inputValue(), `cgi://scripts/self${status}.sh#same-${status}`, 'reloading a preserved POST keeps its hash');
      await panel(page).getByRole('button', { name: '后退' }).click();
      await until(async () => (await address.inputValue()) === 'cgi://scripts/redirectmethods.sh');
      frame = panel(page).locator('.preview-frame').contentFrame();
      await frame.getByRole('heading', { name: 'Redirect methods' }).waitFor();
    }
    const backToMethods = async () => {
      await address.fill('cgi://scripts/redirectmethods.sh');
      await address.press('Enter');
      frame = panel(page).locator('.preview-frame').contentFrame();
      await frame.getByRole('heading', { name: 'Redirect methods' }).waitFor();
    };
    await frame.getByRole('button', { name: 'Send Hash' }).click();
    frame = panel(page).locator('.preview-frame').contentFrame();
    await frame.getByRole('heading', { name: 'Method target' }).waitFor();
    await until(async () => (await address.inputValue()) === 'cgi://scripts/target.sh?mode=hash#form-frag');
    assert.equal(await frame.locator('#target-method').innerText(), 'POST');
    assert.match(await frame.locator('#target-body').innerText(), /field=preserved/);
    await panel(page).getByRole('button', { name: '刷新' }).click();
    await until(async () => {
      const current = panel(page).locator('.preview-frame').contentFrame();
      return (await current.locator('#target-count').textContent().catch(() => '')) === '2';
    });
    assert.equal(await address.inputValue(), 'cgi://scripts/target.sh?mode=hash#form-frag');
    await frame.getByRole('button', { name: 'Set Hash' }).click();
    await until(async () => (await address.inputValue()) === 'cgi://scripts/target.sh?mode=hash#later');
    await panel(page).getByRole('button', { name: '刷新' }).click();
    await until(async () => {
      const current = panel(page).locator('.preview-frame').contentFrame();
      return (await current.locator('#target-count').textContent().catch(() => '')) === '3';
    });
    assert.equal(await address.inputValue(), 'cgi://scripts/target.sh?mode=hash#later', 'a hash set after a POST page loads survives reload');
    await backToMethods();
    await frame.getByRole('button', { name: 'Send Early Hash' }).click();
    frame = panel(page).locator('.preview-frame').contentFrame();
    await frame.getByRole('heading', { name: 'Method target' }).waitFor();
    await until(async () => (await address.inputValue()) === 'cgi://scripts/target.sh?mode=early#early');
    assert.equal(await frame.locator('#target-method').innerText(), 'POST');
    await panel(page).getByRole('button', { name: '刷新' }).click();
    await until(async () => {
      const current = panel(page).locator('.preview-frame').contentFrame();
      return (await current.locator('#target-count').textContent().catch(() => '')) === '2';
    });
    assert.equal(await address.inputValue(), 'cgi://scripts/target.sh?mode=early#early', 'a hash set before the runtime reports survives reload');
    for (const [label, mode] of [['Send Programmatic', 'programmatic'], ['Send RequestSubmit', 'request']]) {
      await backToMethods();
      await frame.getByRole('button', { name: label }).click();
      frame = panel(page).locator('.preview-frame').contentFrame();
      await frame.getByRole('heading', { name: 'Method target' }).waitFor();
      await until(async () => (await address.inputValue()) === `cgi://scripts/target.sh?mode=${mode}`);
      assert.equal(await frame.locator('#target-method').innerText(), 'POST');
      assert.match(await frame.locator('#target-body').innerText(), /field=preserved/);
      if (mode === 'programmatic') assert.match(await frame.locator('#target-body').innerText(), /submit=shadow/);
      await panel(page).getByRole('button', { name: '刷新' }).click();
      await until(async () => {
        const current = panel(page).locator('.preview-frame').contentFrame();
        const count = await current.locator('#target-count').textContent().catch(() => '');
        const body = await current.locator('#target-body').textContent().catch(() => '');
        return count === '2' && /field=preserved/.test(body ?? '');
      });
      assert.equal(await address.inputValue(), `cgi://scripts/target.sh?mode=${mode}`);
    }
    await backToMethods();
    await frame.getByRole('button', { name: 'Send Canceled' }).click();
    await until(async () => (await frame.locator('form[onsubmit*="preventDefault"]').getAttribute('data-canceled').catch(() => '')) === 'yes');
    await page.waitForTimeout(150);
    assert.equal(await address.inputValue(), 'cgi://scripts/redirectmethods.sh');
    await frame.getByRole('heading', { name: 'Redirect methods' }).waitFor();
    await frame.getByRole('button', { name: 'Send Synthetic' }).click();
    await page.waitForTimeout(150);
    assert.equal(await address.inputValue(), 'cgi://scripts/redirectmethods.sh');
    await frame.getByRole('heading', { name: 'Redirect methods' }).waitFor();
    await frame.getByRole('button', { name: 'Send Stopped' }).click();
    frame = panel(page).locator('.preview-frame').contentFrame();
    await frame.getByRole('heading', { name: 'Method target' }).waitFor();
    await until(async () => (await address.inputValue()) === 'cgi://scripts/target.sh?mode=stopped');
    assert.equal(await frame.locator('#target-method').innerText(), 'POST');
    assert.match(await frame.locator('#target-body').innerText(), /field=preserved/);
    await backToMethods();
    await frame.getByRole('button', { name: 'Send Enctype' }).click();
    frame = panel(page).locator('.preview-frame').contentFrame();
    await frame.getByRole('heading', { name: 'Enctype result' }).waitFor();
    assert.equal(await frame.locator('#enctype-method').innerText(), 'POST');
    assert.match(await frame.locator('#enctype-type').innerText(), /^multipart\/form-data/);
    assert.match(await frame.locator('#enctype-body').innerText(), /name="field"[\s\S]*preserved/);
    await backToMethods();
    await frame.getByRole('button', { name: 'Send Empty Enctype' }).click();
    frame = panel(page).locator('.preview-frame').contentFrame();
    await frame.getByRole('heading', { name: 'Enctype result' }).waitFor();
    assert.match(await frame.locator('#enctype-type').innerText(), /^application\/x-www-form-urlencoded/);
    assert.match(await frame.locator('#enctype-body').innerText(), /field=preserved/);
    await backToMethods();
    await frame.locator('input[type=file]').setInputFiles({ name: 'hello.txt', mimeType: 'text/plain', buffer: Buffer.from('file-body') });
    await frame.getByRole('button', { name: 'Send File' }).click();
    frame = panel(page).locator('.preview-frame').contentFrame();
    await frame.getByRole('heading', { name: 'Upload result' }).waitFor();
    await until(async () => (await address.inputValue()) === 'cgi://scripts/fileecho.sh');
    assert.equal(await frame.locator('#upload-method').innerText(), 'POST');
    assert.equal(await frame.locator('#upload-count').innerText(), '1');
    assert.match(await frame.locator('#upload-body').innerText(), /filename="hello\.txt"[\s\S]*file-body/);
    await panel(page).getByRole('button', { name: '刷新' }).click();
    await until(async () => {
      const current = panel(page).locator('.preview-frame').contentFrame();
      const count = await current.locator('#upload-count').textContent().catch(() => '');
      const body = await current.locator('#upload-body').textContent().catch(() => '');
      return count === '2' && /file-body/.test(body ?? '');
    });
    assert.equal(await address.inputValue(), 'cgi://scripts/fileecho.sh');
    await backToMethods();
    await frame.getByRole('button', { name: 'Send Missing' }).click();
    await page.locator('.notification.error').filter({ hasText: 'Not found' }).waitFor();
    await frame.getByRole('heading', { name: 'Redirect methods' }).waitFor();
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
});
