import type { MachineConnection } from '@lengmoxxl/sdk';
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
  const offWatch = context.ui.handle('watch', async ({ holder, machine, path }: { holder: string; machine?: FileClick['machine']; path?: string }) => {
    if (machine === undefined || path === undefined) {
      stopWatching(holder);
      return;
    }
    const key = `${machineKey(machine)}|${path}`;
    // Commands can repeat a watch request with the same holder while it is still connecting.
    if (watchers.get(holder)?.key === key) return;
    stopWatching(holder);
    const watch: Watch = { key };
    watchers.set(holder, watch);
    try {
      await withConnection(machine, async (connection, keep) => {
        if (watchers.get(holder) !== watch) return;
        const stop = await connection.fs.watch(path, {}, () => {
          if (watchers.get(holder) === watch) context.ui.publish('changed', holder);
        }).catch((error) => {
          // Auto-refresh is best-effort: a file that cannot be watched still previews and can be reloaded by hand.
          context.log.warn(`Preview watch for ${path}: ${error instanceof Error ? error.message : String(error)}`);
          return undefined;
        });
        if (!stop) return;
        if (watchers.get(holder) !== watch) { stop(); return; }
        const release = keep();
        watch.close = () => { try { stop(); } finally { release(); } };
      });
    } finally {
      if (!watch.close && watchers.get(holder) === watch) watchers.delete(holder);
    }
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
    offStatusReply();
    offStatus();
    for (const pending of statusWaiters.values()) { clearTimeout(pending.timer); pending.resolve(undefined); }
    statusWaiters.clear();
    lifetime.abort();
    for (const holder of watchers.keys()) stopWatching(holder);
    for (const release of connections) release();
  };
}
