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
    // The SDK adds an abort listener for each connection and removes it when that signal aborts.
    // A fresh derived signal per attempt lets the listener go away with the attempt.
    const connection = await context.connect(machine, AbortSignal.any([lifetime.signal]));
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
  const stopRead = context.ui.handle('read', ({ machine, path, index }: { machine: FileClick['machine']; path: string; index: number }) =>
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
  const stopWatch = context.ui.handle('watch', async ({ holder, machine, path }: { holder: string; machine?: FileClick['machine']; path?: string }) => {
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
        }).catch(() => undefined);
        if (!stop) return;
        if (watchers.get(holder) !== watch) { stop(); return; }
        const release = keep();
        watch.close = () => { try { stop(); } finally { release(); } };
      });
    } finally {
      if (!watch.close && watchers.get(holder) === watch) watchers.delete(holder);
    }
  });

  // Where a link in a page lands: whether the path names a directory, which decides who opens it, or null when
  // nothing there is named.
  const stopStat = context.ui.handle('stat', ({ machine, path }: { machine: FileClick['machine']; path: string }) =>
    withConnection(machine, async (connection) => (await connection.fs.stat(path))?.isDirectory ?? null));

  return async () => {
    stopRead();
    stopWatch();
    stopStat();
    lifetime.abort();
    for (const holder of watchers.keys()) stopWatching(holder);
    for (const release of connections) release();
  };
}
