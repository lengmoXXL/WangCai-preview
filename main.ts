import { workspaceAlias, type MachineConnection } from '@lengmoxxl/sdk';
import type { MainContext } from '@lengmoxxl/sdk/channel';
import { createGateway } from './gateway';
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

  const gateway = createGateway({
    log: context.log,
    withConnection: (machine, run) => withConnection(machine, (connection) => run(connection)),
  });
  const offCgiSession = context.ui.handle('cgi-session', ({ machine, cwd, root, workspace }: {
    machine: FileClick['machine']; cwd: string; root: string; workspace?: string;
  }) => gateway.session({ machine, cwd, root, workspace }));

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
    const key = JSON.stringify([machineKey(machine), targets]);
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

  const offWorkspaceCwd = context.ui.handle('workspace-cwd', ({ workspaceId }: { workspaceId?: string }) =>
    context.request<string>(workspaceAlias, 'cwd', { workspaceId }));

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
    offWorkspaceCwd();
    offCgiSession();
    offStatusReply();
    offStatus();
    for (const pending of statusWaiters.values()) { clearTimeout(pending.timer); pending.resolve(undefined); }
    statusWaiters.clear();
    for (const holder of [...watchers.keys()]) stopWatching(holder);
    lifetime.abort();
    try {
      await gateway.close();
    } finally {
      for (const release of [...connections]) release();
    }
  };
}
