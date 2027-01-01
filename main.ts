import { posix } from 'node:path';
import { workspaceAlias, type MachineConnection } from '@lengmoxxl/sdk';
import type { MainContext } from '@lengmoxxl/sdk/channel';
import { machineKey, pieceSize, type FileClick } from './shared';

// The font init.ts may set, which reaches the text this page draws. An HTML page is a document of Core's own, so it
// keeps Core's font.
export const config = {
  font: {
    family: { type: 'string', default: 'Menlo, monospace' },
    size: { type: 'number', default: 13 },
  },
};

export function activate(context: MainContext) {
  const lifetime = new AbortController();
  const connections = new Set<() => void>();

  const withConnection = async <T>(machine: FileClick['machine'], run: (connection: MachineConnection, keep: () => () => void) => Promise<T>) => {
    const connection = await context.connect(machine, lifetime.signal);
    const release = () => { if (connections.delete(release)) connection.disconnect(); };
    connections.add(release);
    let kept = false;
    try {
      lifetime.signal.throwIfAborted();
      return await run(connection, () => { kept = true; return release; });
    } finally {
      if (!kept) release();
    }
  };

  // The renderer keeps asking for the next piece until one comes back short.
  const offRead = context.ui.handle('read', ({ machine, path, index }: { machine: FileClick['machine']; path: string; index: number }) =>
    withConnection(machine, async (connection) => {
      const piece = await connection.subprocess.exec('dd', [`if=${path}`, `bs=${pieceSize}`, `skip=${index}`, 'count=1'], { cwd: '/' });
      if (piece.code !== 0) throw new Error(Buffer.from(piece.stderr).toString().trim() || `dd failed (${piece.code})`);
      return piece.stdout;
    }));

  type Watch = { key: string; close?: () => void };
  const watchers = new Map<string, Watch>();
  const stopWatching = (holder: string) => {
    const watch = watchers.get(holder);
    watchers.delete(holder);
    watch?.close?.();
  };
  const offWatch = context.ui.handle('watch', async ({ holder, machine, path, related }: { holder: string; machine?: FileClick['machine']; path?: string; related?: unknown }) => {
    if (machine === undefined || path === undefined) {
      stopWatching(holder);
      return false;
    }
    const targets = [...new Set([
      path,
      ...(Array.isArray(related) ? related.filter((item): item is string => typeof item === 'string' && item.length > 0) : []),
    ])].sort();
    const key = `${machineKey(machine)}|${JSON.stringify(targets)}`;
    // Commands can repeat a watch request with the same holder while it is still connecting.
    if (watchers.get(holder)?.key === key) return false;
    stopWatching(holder);
    const watch: Watch = { key };
    watchers.set(holder, watch);
    let installed = false;
    try {
      await withConnection(machine, async (connection, keep) => {
        if (watchers.get(holder) !== watch) return;
        const stops: (() => void)[] = [];
        for (const target of targets) {
          const stop = await connection.fs.watch(target, {}, () => {
            if (watchers.get(holder) === watch) context.ui.publish('changed', holder);
          }).catch((error) => {
            // Auto-refresh is best-effort: a file that cannot be watched still previews and can be reloaded by hand.
            context.log.warn(`Preview watch for ${target}: ${error instanceof Error ? error.message : String(error)}`);
            return undefined;
          });
          if (watchers.get(holder) !== watch) {
            stop?.();
            for (const close of stops) close();
            return;
          }
          if (stop) stops.push(stop);
        }
        if (stops.length === 0) return;
        const release = keep();
        watch.close = () => { try { for (const stop of stops) stop(); } finally { release(); } };
        installed = true;
      });
    } finally {
      if (!watch.close && watchers.get(holder) === watch) watchers.delete(holder);
    }
    return installed;
  });

  const offWrite = context.ui.handle('write', ({ machine, path, text }: { machine: FileClick['machine']; path: string; text: string }) =>
    withConnection(machine, async (connection) => {
      await connection.fs.writeFile(path, Buffer.from(text, 'utf8'));
    }));

  const offCopy = context.ui.handle('copy', ({ text }: { text: string }) => {
    const { clipboard } = require('electron') as { clipboard: { writeText(text: string): void } };
    clipboard.writeText(text);
  });

  const offPaste = context.ui.handle('paste', () => {
    const { clipboard } = require('electron') as { clipboard: { readText(): string } };
    return clipboard.readText();
  });

  // Where a link in a page lands: whether the path names a directory, which decides who opens it, or null when
  // nothing there is named.
  const offStat = context.ui.handle('stat', ({ machine, path }: { machine: FileClick['machine']; path: string }) =>
    withConnection(machine, async (connection) => (await connection.fs.stat(path))?.isDirectory ?? null));

  const offWorkspaceCwd = context.ui.handle('workspace-cwd', ({ workspaceId }: { workspaceId?: string }) =>
    context.request<string>(workspaceAlias, 'cwd', { workspaceId }));

  const offRun = context.ui.handle('run', ({ machine, path, query, cwd }: { machine: FileClick['machine']; path: string; query: string; cwd: string }) =>
    withConnection(machine, async (connection) => {
      const name = posix.relative(cwd, path);
      const script = name && !name.startsWith('..') ? name : path.split('/').pop() ?? '';
      const result = await connection.subprocess.exec(path, [], {
        cwd,
        env: {
          GATEWAY_INTERFACE: 'CGI/1.1',
          REQUEST_METHOD: 'GET',
          QUERY_STRING: query,
          SERVER_PROTOCOL: 'HTTP/1.1',
          SCRIPT_NAME: `/${script}`,
        },
      });
      return {
        code: result.code,
        stdout: Buffer.from(result.stdout).toString('utf8'),
        stderr: Buffer.from(result.stderr).toString('utf8'),
      };
    }));

  let statusAsk = 0;
  const statusWaiters = new Map<number, { resolve: (file: FileClick | undefined) => void; timer: ReturnType<typeof setTimeout> }>();
  const offStatusReply = context.ui.handle('status-reply', ({ nonce, file }: { nonce?: unknown; file?: unknown }) => {
    if (typeof nonce !== 'number') return;
    const pending = statusWaiters.get(nonce);
    if (!pending || !file || typeof file !== 'object' || (file as FileClick).type !== 'file') return;
    statusWaiters.delete(nonce);
    clearTimeout(pending.timer);
    pending.resolve(file as FileClick);
  });
  const offStatus = context.ui.handle('status', (request?: { workspaceId?: unknown }) => new Promise<FileClick | undefined>((resolve) => {
    const nonce = ++statusAsk;
    const timer = setTimeout(() => { statusWaiters.delete(nonce); resolve(undefined); }, 500);
    statusWaiters.set(nonce, { resolve, timer });
    const workspaceId = typeof request?.workspaceId === 'string' ? request.workspaceId : undefined;
    context.ui.publish('status-query', workspaceId === undefined ? { nonce } : { nonce, workspaceId });
  }));

  return async () => {
    offRead();
    offWatch();
    offWrite();
    offCopy();
    offPaste();
    offStat();
    offWorkspaceCwd();
    offRun();
    offStatusReply();
    offStatus();
    for (const pending of statusWaiters.values()) { clearTimeout(pending.timer); pending.resolve(undefined); }
    statusWaiters.clear();
    lifetime.abort();
    for (const holder of watchers.keys()) stopWatching(holder);
    for (const release of connections) release();
  };
}
