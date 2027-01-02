import { createElement, useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent as ReactDragEvent, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import Markdown, { defaultUrlTransform } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { columnFilteringFeature, createColumnHelper, createFilteredRowModel, tableFeatures, useTable, type ColumnDef, type ColumnFiltersState } from '@tanstack/react-table';
import type { WorkspaceActive } from '@lengmoxxl/sdk';
import type { TabRecord, UiContext } from '@lengmoxxl/sdk/channel';
import { parseCsv, parseTsv, serializeCsv, type CsvDocument } from './csv';
import { decodePath, encodeGatewayPath, gatewayGlobalPrefix, gatewayUrlPath, htmlPrologueEnd, imageMime, kindOf, machineKey, noPreview, outsideGatewayRoot, pieceSize, resolveInDirectory, unescapeHtml, type FileClick, type Font, type Kind, type UriClick } from './shared';
import './style.css';

let preview: { url: string; message: string };
let font: Font;
let activeWorkspaceId: string | undefined;
let activeMachine: WorkspaceActive['machine'] | undefined;
let context: UiContext;

type CgiFieldValue = string | File;
type CgiForm = { enctype: string; fields: Array<[string, CgiFieldValue]> };
type CgiPost = CgiForm & { location: string };
type CgiSource = { query: string; href: string; cwd: string; root: string; pathInfo?: string; global?: boolean; post?: CgiPost };
type PreviewFile = FileClick & { command?: CgiSource };
type GatewayResult = { kind: 'gateway'; origin: string; url: string; location: string };
type CgiTarget = {
  id: string; origin: string; token: string; url: string; cwd: string; root: string; machine: FileClick['machine'];
  method?: 'GET' | 'POST';
  form?: CgiForm;
};
type Display = { file: PreviewFile; content?: string; kind: Kind | 'gateway'; revision?: number; target?: CgiTarget };
type Shown = {
  file?: PreviewFile; address?: string; content?: string; kind?: Kind | 'gateway';
  failed?: boolean; loading?: boolean; revision?: number; retained?: Display;
};
type VisitState = {
  file: PreviewFile;
  holder?: string;
  reading?: AbortController;
  timer?: ReturnType<typeof setTimeout>;
  result?: { content: string; kind: Kind } | GatewayResult | { failed: true };
  failure?: string;
  related: string[];
  revision?: number;
  force?: boolean;
  loading?: boolean;
  gateway?: CgiTarget;
  activeTarget?: CgiTarget;
};
type Tab = {
  key: string;
  visit?: VisitState;
  display?: Display;
  history: PreviewFile[];
  index: number;
  paint: () => void;
};
const tabs = new Map<string, Tab>();
// The sender publishes the file before asking Core to open the tab.
const waiting = new Map<string, FileClick>();
const identity = { id: 'preview', title: '预览' };
export const title = identity.title;

const readPieces = async ({ machine, path }: FileClick, signal: AbortSignal) => {
  const pieces: Uint8Array<ArrayBuffer>[] = [];
  for (let index = 0; ; index++) {
    const piece = await context.ui.request<Uint8Array<ArrayBuffer>>('read', { machine, path, index });
    signal.throwIfAborted();
    pieces.push(piece);
    if (piece.length < pieceSize) break;
  }
  return pieces;
};

const piecesDataUrl = (pieces: BlobPart[], mime: string) => new Promise<string>((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(reader.result as string);
  reader.onerror = () => reject(reader.error);
  reader.readAsDataURL(new Blob(pieces, { type: mime }));
});

const readContent = async (file: FileClick, signal: AbortSignal) => {
  const pieces = await readPieces(file, signal);
  const mime = imageMime(file.path);
  if (mime) {
    // The browser's policy allows a data URL here.
    return piecesDataUrl(pieces, mime);
  }
  // A UTF-8 character can straddle two pieces. CSV keeps its BOM so parse/serialize can write it back unchanged.
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: kindOf(file.path) === 'csv' });
  try { return pieces.map((piece, at) => decoder.decode(piece, { stream: at < pieces.length - 1 })).join(''); }
  catch { throw new Error(noPreview); }
};

const refresh = async (tab: Tab, visit: VisitState, force = false) => {
  visit.reading?.abort();
  const reading = visit.reading = new AbortController();
  const wasLoading = Boolean(visit.loading);
  const command = visit.file.command;
  if (command) visit.gateway = undefined;
  visit.loading = true;
  if (!wasLoading || command) tab.paint();
  if (command) {
    try {
      const session = await context.ui.request<{ origin: string; token: string }>('cgi-session', {
        machine: visit.file.machine, cwd: command.cwd, root: command.root, workspace: tab.key || activeWorkspaceId || '',
      });
      if (reading.signal.aborted) return;
      const post = command.post;
      let url: string;
      if (post) {
        url = `${session.origin}${post.location}`;
      } else {
        const path = gatewayUrlPath(command.root, visit.file.path, Boolean(command.global));
        const pathInfo = command.pathInfo ? encodeGatewayPath(command.pathInfo) : '';
        const query = command.query ? `?${command.query}` : '';
        const hashAt = command.href.indexOf('#');
        const hash = hashAt >= 0 ? command.href.slice(hashAt) : '';
        url = `${session.origin}${path}${pathInfo}${query}${hash}`;
      }
      visit.gateway = {
        id: crypto.randomUUID(), origin: session.origin, token: session.token,
        url, cwd: command.cwd, root: command.root, machine: visit.file.machine,
        ...(post ? { method: 'POST' as const, form: { enctype: post.enctype, fields: post.fields } } : {}),
      };
      visit.failure = undefined;
      visit.reading = undefined;
      tab.paint();
    } catch (problem) {
      if (reading.signal.aborted) return;
      const message = (problem as Error).message;
      const hasShown = visit.result !== undefined && ('content' in visit.result || ('kind' in visit.result && visit.result.kind === 'gateway'));
      const shownFailure = visit.result !== undefined && 'failed' in visit.result;
      if (visit.failure !== message || (!shownFailure && !hasShown)) context.notify.error(message);
      visit.failure = message;
      if (!hasShown) visit.result = { failed: true };
      visit.gateway = undefined;
      visit.reading = undefined;
      visit.loading = false;
      visit.revision = (visit.revision ?? 0) + 1;
      tab.paint();
    }
    return;
  }
  let same = false;
  let relatedChanged = false;
  let failed = false;
  try {
    const content = await readContent(visit.file, reading.signal);
    if (reading.signal.aborted) return;
    const kind = kindOf(visit.file.path);
    same = visit.result !== undefined && 'content' in visit.result && visit.result.content === content && visit.result.kind === kind;
    visit.failure = undefined;
    visit.result = { content, kind };
    const related = kind === 'html' ? htmlReferences(content, visit.file) : [];
    relatedChanged = JSON.stringify(related) !== JSON.stringify(visit.related);
    visit.related = related;
  } catch (problem) {
    if (reading.signal.aborted) return;
    failed = true;
    const message = (problem as Error).message;
    const hasContent = visit.result !== undefined && 'content' in visit.result;
    const shownFailure = visit.result !== undefined && 'failed' in visit.result;
    if (visit.failure !== message || (!shownFailure && !hasContent)) context.notify.error(message);
    visit.failure = message;
    if (!hasContent) visit.result = { failed: true };
  }
  visit.reading = undefined;
  visit.loading = false;
  if (relatedChanged && visit.holder) {
    watch(visit.holder, visit.file, () => {
      if (tab.visit === visit) scheduleRefresh(tab, visit);
    }, visit.related);
  }
  const hasContent = visit.result !== undefined && 'content' in visit.result;
  if (!failed && (!same || force)) visit.revision = (visit.revision ?? 0) + 1;
  else if (failed && !hasContent) visit.revision = (visit.revision ?? 0) + 1;
  tab.paint();
};

// A save reaches a file in more than one event (truncate, write, rename), so changes wait out the burst before a read.
const watchDelay = 80;
const scheduleRefresh = (tab: Tab, visit: VisitState, force = false) => {
  if (force) visit.force = true;
  clearTimeout(visit.timer);
  visit.timer = setTimeout(() => {
    visit.timer = undefined;
    const forced = visit.force ?? false;
    visit.force = false;
    void refresh(tab, visit, forced);
  }, watchDelay);
};

const watch = (holder: string, file?: FileClick, afterWatch?: () => void, related: string[] = []) => {
  void context.ui.request<boolean>('watch', file ? { holder, machine: file.machine, path: file.path, related } : { holder }).then((installed) => {
    if (installed) afterWatch?.();
  }).catch((error: Error) => {
    // Watching only adds auto-refresh; a failed watch leaves the current preview readable and reloadable.
    context.log.warn(`Preview watch: ${error.message}`);
  });
};

const reload = (tab: Tab) => {
  const visit = tab.visit;
  if (!visit) return;
  if (visit.holder) {
    watch(visit.holder, visit.file, () => {
      // A change between the read and the watch becoming active must not be missed.
      if (!visit.file.command && tab.visit === visit) scheduleRefresh(tab, visit, kindOf(visit.file.path) === 'html');
    }, visit.related);
  }
  if (visit.result && 'failed' in visit.result) {
    visit.result = undefined;
    visit.loading = true;
    tab.paint();
  }
  visit.failure = undefined;
  void refresh(tab, visit, Boolean(visit.file.command) || kindOf(visit.file.path) === 'html');
};

const stopShowing = (tab: Tab) => {
  const visit = tab.visit;
  tab.visit = undefined;
  clearTimeout(visit?.timer);
  visit?.reading?.abort();
  if (visit?.holder) watch(visit.holder);
};

const show = (tab: Tab, file: PreviewFile) => {
  const previous = tab.visit;
  if (previous?.result && 'content' in previous.result) {
    tab.display = { file: previous.file, content: previous.result.content, kind: previous.result.kind, revision: previous.revision };
  } else if (previous?.result && 'kind' in previous.result && previous.result.kind === 'gateway') {
    tab.display = { file: previous.file, kind: 'gateway', revision: previous.revision, target: previous.activeTarget };
  } else if (previous && previous.holder === undefined && !previous.result) {
    tab.display = undefined;
  }
  stopShowing(tab);
  // History can return the same file object, but its read and watch belong to this visit.
  const holder = file.command || kindOf(file.path) !== 'other' ? crypto.randomUUID() : undefined;
  const visit = tab.visit = { file, holder, related: [], loading: holder !== undefined };
  tab.paint();
  if (holder) {
    watch(holder, file, () => {
      // A change between the read and the watch becoming active must not be missed.
      if (!file.command && tab.visit === visit) scheduleRefresh(tab, visit);
    });
    void refresh(tab, visit);
  }
};

const sameField = (left: CgiFieldValue, right: CgiFieldValue) => left === right
  || (typeof left !== 'string' && typeof right !== 'string'
    && left.name === right.name && left.size === right.size
    && left.type === right.type && left.lastModified === right.lastModified);
const sameFields = (left: Array<[string, CgiFieldValue]>, right: Array<[string, CgiFieldValue]>) =>
  left.length === right.length
  && left.every(([name, value], index) => {
    const other = right[index];
    return Boolean(other) && other![0] === name && sameField(value, other![1]);
  });
const samePost = (left?: CgiPost, right?: CgiPost) => left === right
  || (Boolean(left && right)
    && left!.location === right!.location
    && left!.enctype === right!.enctype
    && sameFields(left!.fields, right!.fields));
const withoutHash = (value: string) => value.split('#')[0];
const sameFragmentNavigation = (left?: PreviewFile, right?: PreviewFile) => Boolean(
  left && right && left.path === right.path && machineKey(left.machine) === machineKey(right.machine)
  && left.command && right.command && left.command.query === right.command.query
  && left.command.cwd === right.command.cwd && left.command.root === right.command.root
  && left.command.global === right.command.global && left.command.pathInfo === right.command.pathInfo
  && left.command.post && right.command.post
  && left.command.post.enctype === right.command.post.enctype
  && sameFields(left.command.post.fields, right.command.post.fields)
  && withoutHash(left.command.post.location) === withoutHash(right.command.post.location)
  && withoutHash(left.command.href) === withoutHash(right.command.href),
);

const sameCommand = (left?: CgiSource, right?: CgiSource) => Boolean(left && right)
  && left!.href === right!.href
  && left!.cwd === right!.cwd
  && left!.root === right!.root
  && left!.global === right!.global
  && left!.pathInfo === right!.pathInfo
  && samePost(left!.post, right!.post);

const navigate = (tab: Tab, file: PreviewFile) => {
  const standing = tab.history[tab.index];
  if (standing
    && standing.path === file.path
    && machineKey(standing.machine) === machineKey(file.machine)
    && Boolean(standing.command) === Boolean(file.command)
    && (!file.command || sameCommand(standing.command, file.command))) {
    if (file.command && tab.visit) {
      const visit = tab.visit;
      visit.failure = undefined;
      if (visit.result && 'failed' in visit.result) visit.result = undefined;
      void refresh(tab, visit);
    }
    return;
  }
  tab.history = [...tab.history.slice(0, tab.index + 1), file];
  tab.index++;
  show(tab, file);
};

const step = (tab: Tab, by: number) => {
  const entry = tab.history[tab.index + by];
  if (!entry) return;
  tab.index += by;
  show(tab, entry);
};

const pathFromUrl = (url: string) => {
  try {
    const parsed = new URL(url);
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    // A malformed URL cannot name a page path; keep the gateway root.
    return '/';
  }
};

const splitGatewayScriptPath = (decoded: string) => {
  for (let at = decoded.indexOf('/', 1); at > 0; at = decoded.indexOf('/', at + 1)) {
    const prefix = decoded.slice(0, at);
    if (/\.(?:cgi|sh|bash|zsh|py|pl|rb|php)$/i.test(prefix)) return { path: prefix, pathInfo: decoded.slice(at) };
  }
  return { path: decoded, pathInfo: '' };
};

const splitCommandPath = (rawPath: string) => {
  const split = splitGatewayScriptPath(decodePath(rawPath));
  return { ...split, global: split.path === gatewayGlobalPrefix || split.path.startsWith(`${gatewayGlobalPrefix}/`) };
};

function gatewayLocationFile(machine: FileClick['machine'], cwd: string, root: string, location: string, post?: CgiPost,
  resolved?: { filePath: string; pathInfo?: string }): PreviewFile {
  const hashAt = location.indexOf('#');
  const hash = hashAt >= 0 ? location.slice(hashAt) : '';
  const beforeHash = hashAt >= 0 ? location.slice(0, hashAt) : location;
  const queryAt = beforeHash.indexOf('?');
  const rawPath = queryAt >= 0 ? beforeHash.slice(0, queryAt) : beforeHash;
  const query = queryAt >= 0 ? beforeHash.slice(queryAt + 1) : '';
  const split = splitCommandPath(rawPath || '/');
  const global = split.global;
  let path: string;
  let pathInfo: string;
  if (resolved) {
    path = resolved.filePath;
    pathInfo = resolved.pathInfo ?? '';
  } else {
    pathInfo = split.pathInfo;
    if (global) {
      path = resolveInDirectory('/', split.path.slice(gatewayGlobalPrefix.length) || '/');
    } else {
      const relative = split.path.startsWith('/@@') ? `/${split.path.slice(2)}` : split.path;
      path = resolveWithin(root, relative.replace(/^\/+/, ''));
    }
  }
  const base = cwd === '/' ? '/' : cwd.replace(/\/$/, '');
  const inside = base === '/' ? path !== '/' : path === base || path.startsWith(`${base}/`);
  const relative = (base === '/' ? path : path.slice(base.length)).replace(/^\/+/, '');
  const hrefPath = global
    ? gatewayUrlPath(root, path, true)
    : inside && relative
      ? encodeGatewayPath(relative)
      : encodeGatewayPath(path);
  const suffix = pathInfo ? encodeGatewayPath(pathInfo) : '';
  const href = `cgi://${hrefPath}${suffix}${query ? `?${query}` : ''}${hash}`;
  return {
    type: 'file', machine, path,
    command: {
      query, href, cwd, root, ...(global ? { global: true } : {}), ...(pathInfo ? { pathInfo } : {}), ...(post ? { post } : {}),
    },
  };
}

function completeCgi(tab: Tab, visit: VisitState, target: CgiTarget, location: string, filePath?: string, pathInfo?: string) {
  if (tab.visit !== visit || visit.gateway?.id !== target.id) return;
  visit.loading = false;
  visit.failure = undefined;
  const finalPath = location || pathFromUrl(target.url);
  const previousPost = visit.file.command?.post;
  const post = target.method === 'POST' && target.form
    ? {
      location: finalPath,
      enctype: previousPost?.enctype ?? target.form.enctype,
      fields: previousPost?.fields ?? target.form.fields,
    }
    : undefined;
  const file = gatewayLocationFile(target.machine, target.cwd, target.root, finalPath, post,
    filePath ? { filePath, pathInfo } : undefined);
  if (visit.file.command?.href !== file.command?.href || visit.file.path !== file.path
    || visit.file.command?.global !== file.command?.global
    || visit.file.command?.pathInfo !== file.command?.pathInfo || !samePost(visit.file.command?.post, file.command?.post)) {
    const previousFile = visit.file;
    const changedPath = previousFile.path !== file.path;
    visit.file = file;
    if (tab.history[tab.index] === previousFile) tab.history[tab.index] = file;
    if (changedPath && visit.holder) {
      watch(visit.holder, file, () => {});
    }
  }
  visit.result = { kind: 'gateway', origin: target.origin, url: `${target.origin}${finalPath}`, location: finalPath };
  visit.gateway = undefined;
  visit.activeTarget = target;
  visit.revision = (visit.revision ?? 0) + 1;
  tab.display = undefined;
  tab.paint();
}

const ownsCgi = (tab: Tab, visit: VisitState, target: CgiTarget) => {
  if (visit.reading) return false;
  if (visit.gateway?.id === target.id) return true;
  if (visit.gateway) return false;
  return visit.activeTarget?.id === target.id
    || (visit.result !== undefined && 'failed' in visit.result && tab.display?.target?.id === target.id);
};

function failCgi(tab: Tab, visit: VisitState, target: CgiTarget, message: string) {
  if (tab.visit !== visit || !ownsCgi(tab, visit, target)) return;
  visit.loading = false;
  const hasShown = visit.result !== undefined && ('content' in visit.result || ('kind' in visit.result && visit.result.kind === 'gateway'));
  const shownFailure = visit.result !== undefined && 'failed' in visit.result;
  if (visit.failure !== message || (!shownFailure && !hasShown)) context.notify.error(message);
  visit.failure = message;
  if (!hasShown) visit.result = { failed: true };
  visit.gateway = undefined;
  visit.revision = (visit.revision ?? 0) + 1;
  tab.paint();
}

function loseCgi(tab: Tab, visit: VisitState, target: CgiTarget) {
  if (tab.visit !== visit) return;
  const wasActive = visit.activeTarget?.id === target.id;
  const wasDisplayed = tab.display?.target?.id === target.id;
  if (wasActive) {
    visit.activeTarget = undefined;
    if (visit.gateway?.id === target.id) visit.gateway = undefined;
    visit.result = { failed: true };
    if (!visit.gateway) visit.loading = false;
    visit.revision = (visit.revision ?? 0) + 1;
  }
  if (wasActive || wasDisplayed) {
    tab.display = undefined;
    tab.paint();
  }
}

function navigateFromCgi(tab: Tab, visit: VisitState, file: PreviewFile) {
  if (tab.visit !== visit) return;
  if (visit.result && 'failed' in visit.result) {
    tab.history[tab.index] = file;
    show(tab, file);
  } else navigate(tab, file);
}

function navigateCgi(tab: Tab, visit: VisitState, target: CgiTarget, location: string) {
  if (tab.visit !== visit || !ownsCgi(tab, visit, target)) return;
  navigateFromCgi(tab, visit, gatewayLocationFile(target.machine, target.cwd, target.root, location));
}

function submitCgiForm(tab: Tab, visit: VisitState, target: CgiTarget, location: string, enctype: string, fields: Array<[string, CgiFieldValue]>) {
  if (tab.visit !== visit || !ownsCgi(tab, visit, target)) return;
  const baseFile = gatewayLocationFile(target.machine, target.cwd, target.root, location);
  if (visit.result && 'kind' in visit.result && visit.result.kind === 'gateway') {
    tab.display = { file: visit.file, kind: 'gateway', revision: visit.revision, target: visit.activeTarget };
  }
  const query = baseFile.command?.query ? `?${baseFile.command.query}` : '';
  const hashAt = location.indexOf('#');
  const hash = hashAt >= 0 ? location.slice(hashAt) : '';
  const urlPath = gatewayUrlPath(target.root, baseFile.path, Boolean(baseFile.command?.global))
    + (baseFile.command?.pathInfo ? encodeGatewayPath(baseFile.command.pathInfo) : '');
  const post: CgiPost = { location: `${urlPath}${query}${hash}`, enctype, fields };
  const file: PreviewFile = { ...baseFile, command: { ...baseFile.command!, post } };
  const holder = crypto.randomUUID();
  const next: VisitState = {
    file, holder, related: [], loading: true,
    gateway: {
      id: crypto.randomUUID(), origin: target.origin, token: target.token, url: `${target.origin}${post.location}`,
      cwd: target.cwd, root: target.root, machine: target.machine, method: 'POST', form: { enctype, fields },
    },
  };
  stopShowing(tab);
  if (visit.result && 'failed' in visit.result) tab.history[tab.index] = file;
  else {
    tab.history = [...tab.history.slice(0, tab.index + 1), file];
    tab.index += 1;
  }
  tab.visit = next;
  tab.paint();
  watch(holder, file, () => {});
}

function adoptCgiNavigation(tab: Tab, visit: VisitState, target: CgiTarget, location: string, replace = false,
  filePath?: string, pathInfo?: string) {
  if (tab.visit !== visit || !ownsCgi(tab, visit, target)) return;
  const post = target.method === 'POST' && target.form
    ? { location, enctype: target.form.enctype, fields: target.form.fields }
    : undefined;
  const file = gatewayLocationFile(target.machine, target.cwd, target.root, location, post,
    filePath ? { filePath, pathInfo } : undefined);
  const standing = tab.history[tab.index];
  if (replace || (visit.result && 'failed' in visit.result) || sameFragmentNavigation(standing, file)) {
    const previousFile = visit.file;
    const changedPath = previousFile.path !== file.path;
    visit.file = file;
    if (tab.index >= 0) tab.history[tab.index] = file;
    if (changedPath && visit.holder) watch(visit.holder, file, () => {});
    visit.activeTarget = target;
    visit.result = { kind: 'gateway', origin: target.origin, url: `${target.origin}${location}`, location };
    visit.loading = false;
    visit.failure = undefined;
    tab.display = undefined;
    tab.paint();
    return;
  }
  if (standing && standing.path === file.path && machineKey(standing.machine) === machineKey(file.machine)
    && sameCommand(standing.command, file.command)) {
    visit.file = file;
    tab.history[tab.index] = file;
    visit.activeTarget = target;
    visit.result = { kind: 'gateway', origin: target.origin, url: `${target.origin}${location}`, location };
    visit.loading = false;
    visit.failure = undefined;
    tab.display = undefined;
    tab.paint();
    return;
  }
  const revision = (visit.revision ?? 0) + 1;
  stopShowing(tab);
  const holder = crypto.randomUUID();
  const next: VisitState = {
    file, holder, related: [], loading: false, revision, activeTarget: target,
    result: { kind: 'gateway', origin: target.origin, url: `${target.origin}${location}`, location },
  };
  tab.display = undefined;
  tab.history = [...tab.history.slice(0, tab.index + 1), file];
  tab.index += 1;
  tab.visit = next;
  tab.paint();
  watch(holder, file, () => {});
}

function resolveWithin(baseDir: string, written: string) {
  const steps = baseDir.split('/').filter(Boolean);
  const floor = steps.length;
  for (const part of written.replace(/^\/+/, '').split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (steps.length > floor) steps.pop();
    } else steps.push(part);
  }
  return `/${steps.join('/')}`;
}

function pathInsideDirectory(baseDir: string, path: string) {
  const base = baseDir === '/' ? '/' : baseDir.replace(/\/+$/, '');
  return base === '/' ? path.startsWith('/') : path === base || path.startsWith(`${base}/`);
}

function linkPath(href: string, page: FileClick) {
  const named = href.split(/[?#]/)[0];
  if (!named) return undefined;
  return resolveInDirectory(page.path.slice(0, page.path.lastIndexOf('/')), decodePath(named));
}

function filePathFromHref(href: string, baseDir: string) {
  const named = href.slice('file://'.length).split(/[?#]/)[0];
  if (!named) return undefined;
  return resolveInDirectory(baseDir, decodePath(named));
}

type TagAttribute = {
  name: string;
  rawName: string;
  value: string;
  quote: '"' | "'" | '';
  equals: string;
  space: string;
  start: number;
  end: number;
  raw: string;
};

function tagAttributes(tag: string): TagAttribute[] {
  const nameEnd = /^<[a-zA-Z][^\s/>]*/.exec(tag)?.[0].length ?? 0;
  const end = tag.length - 1;
  const pattern = /(\s+|\/)([^\s"'=<>`/]+)(?:(\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
  const attrs: TagAttribute[] = [];
  for (const match of tag.slice(nameEnd, end).matchAll(pattern)) {
    const start = nameEnd + (match.index ?? 0);
    attrs.push({
      name: match[2]!.toLowerCase(),
      rawName: match[2]!,
      value: unescapeHtml(match[4] ?? match[5] ?? match[6] ?? ''),
      quote: match[4] !== undefined ? '"' : match[5] !== undefined ? "'" : '',
      equals: match[3] ?? '',
      space: match[1]!,
      start,
      end: start + match[0].length,
      raw: match[0],
    });
  }
  return attrs;
}

function findAttribute(tag: string, name: string) {
  return tagAttributes(tag).find((attr) => attr.name === name);
}

function srcsetUrls(value: string) {
  const urls: string[] = [];
  let at = 0;
  while (at < value.length) {
    while (at < value.length && /[\s,]/.test(value[at]!)) at += 1;
    if (at >= value.length) break;
    const start = at;
    const data = value.slice(at, at + 5).toLowerCase() === 'data:';
    while (at < value.length && !/\s/.test(value[at]!) && (data || value[at] !== ',')) at += 1;
    urls.push(value.slice(start, at));
    while (at < value.length && value[at] !== ',') at += 1;
    if (at < value.length) at += 1;
  }
  return urls;
}

function cssReferences(css: string) {
  return [...css.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)/gi)].map((match) => match[1] ?? match[2] ?? match[3] ?? '');
}

function htmlReferences(html: string, page: FileClick) {
  const references: string[] = [];
  const tokens = /<!--[\s\S]*?-->|<(script|style)\b(?:[^>"']|"[^"]*"|'[^']*')*>([\s\S]*?)<\/\1>|<[a-zA-Z](?:[^>"']|"[^"]*"|'[^']*')*>/gi;
  for (const match of html.matchAll(tokens)) {
    if (match[0].startsWith('<!--')) continue;
    if (match[1]?.toLowerCase() === 'style') references.push(...cssReferences(match[2] ?? ''));
    const tag = match[1]
      ? /^<[a-zA-Z][^\s/>]*(?:[^>"']|"[^"]*"|'[^']*')*>/.exec(match[0])?.[0] ?? ''
      : match[0];
    if (!tag) continue;
    for (const name of ['src', 'href', 'poster']) {
      const attr = findAttribute(tag, name);
      if (attr) references.push(attr.value);
    }
    const srcset = findAttribute(tag, 'srcset');
    if (srcset) references.push(...srcsetUrls(srcset.value));
    const style = findAttribute(tag, 'style');
    if (style) references.push(...cssReferences(style.value));
  }
  const paths = new Set<string>();
  for (const reference of references) {
    const href = reference.trim();
    if (!href || href.startsWith('#') || href.startsWith('//')) continue;
    const base = page.path.slice(0, page.path.lastIndexOf('/'));
    let path: string | undefined;
    if (/^file:\/\//i.test(href)) path = filePathFromHref(href, base);
    else if (/^[a-z][a-z0-9+.-]*:/i.test(href)) continue;
    else path = linkPath(href, page);
    if (path && path !== page.path) paths.add(path);
  }
  return [...paths].sort();
}

async function workspaceCwd(tab: Tab) {
  try {
    return await context.ui.request<string>('workspace-cwd', { workspaceId: tab.key || activeWorkspaceId });
  } catch (error) {
    context.notify.error((error as Error).message);
    return undefined;
  }
}

async function commandTarget(tab: Tab, href: string,
  from?: Partial<Pick<CgiTarget, 'machine' | 'cwd' | 'root'>> & { allowOutside?: boolean }) {
  const source = tab.visit?.file;
  const machine = from?.machine ?? source?.machine ?? activeMachine;
  if (!machine) {
    context.notify.error('没有可用的工作区');
    return undefined;
  }
  let cwd = from?.cwd;
  let root = from?.root;
  if (!cwd || !root) {
    const workspace = await workspaceCwd(tab);
    if (!workspace) return undefined;
    cwd ??= workspace;
    root ??= workspace;
  }
  const after = href.slice('cgi://'.length).split('#')[0];
  const at = after.indexOf('?');
  const rawPath = at >= 0 ? after.slice(0, at) : after;
  const query = at >= 0 ? after.slice(at + 1) : '';
  if (!rawPath) {
    context.notify.error('命令路径为空');
    return undefined;
  }
  const split = splitCommandPath(rawPath);
  const path = split.global
    ? resolveInDirectory('/', split.path.slice(gatewayGlobalPrefix.length) || '/')
    : resolveInDirectory(cwd, split.path);
  if (!split.global && (!from || from.allowOutside) && !pathInsideDirectory(root, path)) root = outsideGatewayRoot(path);
  const target: PreviewFile = {
    type: 'file', machine, path,
    command: { query, href, cwd, root, ...(split.global ? { global: true } : {}), ...(split.pathInfo ? { pathInfo: split.pathInfo } : {}) },
  };
  return target;
}

async function submitAddress(tab: Tab, value: string) {
  const text = value.trim();
  if (!text) return;
  const source = tab.visit;
  if (/^cgi:\/\//i.test(text)) {
    const target = await commandTarget(tab, text);
    if (target && tab.visit === source) {
      if (source) navigateFromCgi(tab, source, target);
      else navigate(tab, target);
    }
    return;
  }
  const page = source?.file;
  const machine = page?.machine ?? activeMachine;
  if (!machine) {
    context.notify.error('没有可用的工作区');
    return;
  }
  let path: string | undefined;
  if (/^file:\/\//i.test(text)) {
    const base = page?.command?.root ?? await workspaceCwd(tab);
    if (!base) return;
    path = filePathFromHref(text, base);
  } else {
    const named = text.split(/[?#]/)[0];
    if (!named) return;
    const written = decodePath(named);
    if (written.startsWith('/')) path = resolveInDirectory('/', written);
    else if (page && !page.command) path = resolveInDirectory(page.path.slice(0, page.path.lastIndexOf('/')), written);
    else {
      const cwd = page?.command?.cwd ?? await workspaceCwd(tab);
      if (!cwd) return;
      path = resolveInDirectory(cwd, written);
    }
  }
  if (tab.visit !== source) return;
  if (!path) {
    context.notify.error('路径为空');
    return;
  }
  if (source) navigateFromCgi(tab, source, { type: 'file', machine, path });
  else navigate(tab, { type: 'file', machine, path });
}

async function runCgi(tab: Tab) {
  const source = tab.visit;
  const page = source?.file;
  if (!page || page.command) return;
  const cwd = await workspaceCwd(tab);
  if (!cwd || tab.visit !== source) return;
  const base = cwd.replace(/\/$/, '');
  const relative = page.path.startsWith(`${base}/`) ? page.path.slice(base.length + 1) : page.path;
  const href = `cgi://${relative.split('/').map(encodeURIComponent).join('/')}`;
  const target = await commandTarget(tab, href, { cwd, root: cwd, allowOutside: true });
  if (target && tab.visit === source) navigateFromCgi(tab, source, target);
}

const follow = async (tab: Tab, href: string, from?: CgiTarget) => {
  const source = tab.visit;
  if (!source) return;
  const page = source.file;
  if (/^https?:/i.test(href)) {
    void context.host.open(href).catch((error: Error) => context.notify.error(error.message));
    return;
  }
  if (/^cgi:\/\//i.test(href)) {
    const target = await commandTarget(tab, href, from);
    if (target && from && !target.command?.global && !pathInsideDirectory(from.root, target.path)) {
      context.notify.error('路径超出工作区范围');
      return;
    }
    if (target && tab.visit === source) navigateFromCgi(tab, source, target);
    return;
  }
  let path: string | undefined;
  const boundary = from?.root ?? page.command?.root;
  if (/^file:\/\//i.test(href)) {
    const base = boundary ?? await workspaceCwd(tab);
    if (!base || tab.visit !== source) return;
    path = filePathFromHref(href, base);
    if (path && !pathInsideDirectory(base, path)) {
      context.notify.error('路径超出工作区范围');
      return;
    }
  } else if (/^[a-z][a-z0-9+.-]*:/i.test(href)) {
    return;
  } else {
    path = linkPath(href, page);
    if (path && boundary && !pathInsideDirectory(boundary, path)) {
      context.notify.error('路径超出工作区范围');
      return;
    }
  }
  if (!path || tab.visit !== source) return;
  const file: PreviewFile = { type: 'file', machine: from?.machine ?? page.machine, path };
  if (kindOf(path) !== 'other') {
    navigateFromCgi(tab, source, file);
    return;
  }
  void context.window.publish('onclick', { ...file, type: 'file' })
    .catch((error: Error) => context.notify.error(error.message));
};

const receive = (file: FileClick) => {
  const key = activeWorkspaceId ?? '';
  const tab = tabs.get(key);
  if (tab) navigate(tab, file);
  else waiting.set(key, file);
  void context.window.publish('core:show-view', { plugin: identity.id })
    .catch((error: Error) => context.notify.error(error.message));
};

// A content link with a CGI page names what it shows: the script and its query, in the workspace and directory the
// terminal sat in. Another plugin's URI is not ours to answer.
const receiveUri = async (click: UriClick) => {
  if (typeof click.uri !== 'string') return;
  const after = click.uri.slice('cgi://'.length).split('#')[0];
  const at = after.indexOf('?');
  const rawPath = at >= 0 ? after.slice(0, at) : after;
  if (!rawPath) return;
  const key = click.workspaceId || activeWorkspaceId || '';
  let root = click.cwd;
  try { root = await context.ui.request<string>('workspace-cwd', { workspaceId: key || activeWorkspaceId }); }
  catch (error) {
    if (!root) { context.notify.error((error as Error).message); return; }
    context.log.warn(`Preview workspace cwd: ${(error as Error).message}`);
  }
  const cwd = click.cwd ?? root!;
  const split = splitCommandPath(rawPath);
  const path = split.global
    ? resolveInDirectory('/', split.path.slice(gatewayGlobalPrefix.length) || '/')
    : resolveInDirectory(cwd, split.path);
  if (!split.global && !pathInsideDirectory(root!, path)) root = outsideGatewayRoot(path);
  const file: PreviewFile = {
    type: 'file',
    machine: click.machine,
    path,
    command: {
      query: at >= 0 ? after.slice(at + 1) : '', href: click.uri, cwd, root: root!,
      ...(split.global ? { global: true } : {}), ...(split.pathInfo ? { pathInfo: split.pathInfo } : {}),
    },
  };
  const tab = tabs.get(key);
  if (tab) navigate(tab, file);
  else waiting.set(key, file);
  void context.window.publish('core:show-view', { plugin: identity.id })
    .catch((error: Error) => context.notify.error(error.message));
};

export function open(scope: UiContext, record?: TabRecord) {
  if (record && record.id !== identity.id) return;
  const workspaceId = record?.workspaceId ?? activeWorkspaceId;
  const key = workspaceId ?? '';
  const view: Tab = { key, history: [], index: -1, paint: () => {} };
  tabs.set(key, view);
  scope.host.tabs({ ...identity, workspaceId, mount(container) {
    const root = createRoot(container);
    view.paint = () => {
      const visit = view.visit;
      const file = visit?.file;
      const result = visit?.result;
      const hasResult = result !== undefined && ('content' in result || ('kind' in result && result.kind === 'gateway'));
      const retained = view.display
        && !hasResult
        && (visit?.loading || (result !== undefined && 'failed' in result))
        ? view.display : undefined;
      const shown: Shown = {
        file, loading: visit?.loading, revision: visit?.revision, retained,
        address: file?.command?.href ?? file?.path,
      };
      if (result && 'content' in result) {
        shown.content = result.content;
        shown.kind = result.kind;
      } else if (result && 'kind' in result && result.kind === 'gateway') {
        shown.kind = 'gateway';
      } else if (result && 'failed' in result) {
        shown.failed = true;
      }
      root.render(<Page shown={shown}
        cgiRequest={visit?.gateway}
        onCgiLoaded={(target, location, filePath, pathInfo) => { if (visit) completeCgi(view, visit, target, location, filePath, pathInfo); }}
        onCgiError={(target, message) => { if (visit) failCgi(view, visit, target, message); }}
        onCgiNavigate={(target, location) => { if (visit) navigateCgi(view, visit, target, location); }}
        onCgiNative={(target, location, replace, filePath, pathInfo) => { if (visit) adoptCgiNavigation(view, visit, target, location, replace, filePath, pathInfo); }}
        onCgiSubmit={(target, location, enctype, fields) => { if (visit) submitCgiForm(view, visit, target, location, enctype, fields); }}
        onCgiLost={(target) => { if (visit) loseCgi(view, visit, target); }}
        onCgiOpen={(target, href) => { if (visit && view.visit === visit && ownsCgi(view, visit, target)) void follow(view, href, target); }}
        onCgiExternal={(target, href) => {
          if (visit && view.visit === visit && ownsCgi(view, visit, target)) {
            void context.host.open(href).catch((error: Error) => context.notify.error(error.message));
          }
        }}
        back={view.index > 0 ? () => step(view, -1) : undefined}
        forward={view.history[view.index + 1] ? () => step(view, 1) : undefined}
        reload={view.visit?.holder ? () => reload(view) : undefined}
        follow={(href) => void follow(view, href)}
        navigate={(value) => void submitAddress(view, value)}
        runCgi={() => void runCgi(view)} />);
    };
    view.paint();
    const sent = waiting.get(view.key);
    if (sent) {
      waiting.delete(view.key);
      navigate(view, sent);
    }
    return { dispose: () => {
      stopShowing(view);
      root.unmount();
      if (tabs.get(view.key) === view) tabs.delete(view.key);
    } };
  } });
}

function Header({ file, address, onNavigate, onRunCgi, back, forward, reload, children }: {
  file?: FileClick;
  address?: string;
  onNavigate?: (value: string) => void;
  onRunCgi?: () => void;
  back?: () => void;
  forward?: () => void;
  reload?: () => void;
  children?: ReactNode;
}) {
  const current = address ?? file?.path ?? '';
  const [draft, setDraft] = useState(current);
  useEffect(() => { setDraft(current); }, [current]);
  return <header className="preview-head">
    <button className="preview-icon" aria-label="后退" title="后退" disabled={!back} onClick={back}>
      <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M7 3 2 8l5 5 M2 8h12" /></svg>
    </button>
    <button className="preview-icon" aria-label="前进" title="前进" disabled={!forward} onClick={forward}>
      <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m9 3 5 5-5 5 M2 8h12" /></svg>
    </button>
    <button className="preview-icon" aria-label="刷新" title="刷新" disabled={!reload} onClick={reload}>
      <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M13 8a5 5 0 1 1-1.5-3.54 M13 2.5v3h-3" /></svg>
    </button>
    <input className="preview-path" aria-label="路径" title={current} value={draft} placeholder="输入路径或 cgi://…"
      onChange={(event) => setDraft(event.target.value)}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === 'Enter') {
          event.preventDefault();
          onNavigate?.(draft);
        } else if (event.key === 'Escape') {
          setDraft(current);
          event.currentTarget.blur();
        }
      }}
      onBlur={() => setDraft(current)} />
    {children}
    {onRunCgi && <button className="preview-head-action" type="button" onClick={onRunCgi}>运行CGI</button>}
  </header>;
}

function CsvPreview({ file, headerFile, readOnly, content, failed, address, onNavigate, onRunCgi, back, forward, reload }: {
  file: FileClick;
  headerFile?: FileClick;
  readOnly?: boolean;
  content?: string;
  failed?: boolean;
  address?: string;
  onNavigate?: (value: string) => void;
  onRunCgi?: () => void;
  back?: () => void;
  forward?: () => void;
  reload?: () => void;
}) {
  const [searchOpen, setSearchOpen] = useState(false);
  const [search, setSearch] = useState('');
  const closeSearch = () => {
    setSearchOpen(false);
    setSearch('');
  };
  return <>
    <Header file={headerFile ?? file} address={address} onNavigate={onNavigate} onRunCgi={onRunCgi} back={back} forward={forward} reload={reload}>
      {searchOpen && <input className="preview-search" aria-label="全局搜索" placeholder="搜索全部列…" autoFocus value={search}
        onChange={(event) => setSearch(event.target.value)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === 'Escape') closeSearch();
        }} />}
      <button className={`preview-icon${searchOpen ? ' preview-icon-active' : ''}`} type="button"
        aria-label="全局搜索" title={searchOpen ? '关闭全局搜索' : '全局搜索'} aria-expanded={searchOpen}
        onClick={() => searchOpen ? closeSearch() : setSearchOpen(true)}>
        <svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="7" cy="7" r="4.2" /><path d="m10.2 10.2 3.3 3.3" /></svg>
      </button>
    </Header>
    {content === undefined ? <div className="preview-message">{failed ? '读取失败' : '正在读取…'}</div>
      : <CsvPage text={content} file={file} search={search} searchOpen={searchOpen} readOnly={readOnly} />}
  </>;
}

type LinkClick = (href: string) => void;

type CgiFrameState = {
  id: string; origin: string; target: CgiTarget; requestUrl: string; currentPath: string; src?: string;
  location?: string; loaded?: boolean; located?: boolean; documentId?: string; restoring?: boolean; redirectStatus?: number;
  filePath?: string; pathInfo?: string;
};

const gatewayToken = (origin: string) => {
  try { return new URL(origin).hostname.split('.')[0] ?? ''; }
  catch (error) {
    context.log.warn(`Preview gateway origin ${origin}: ${(error as Error).message}`);
    return '';
  }
};

const submitHiddenForm = (target: string, action: string, enctype: string, fields: Array<[string, CgiFieldValue]>) => {
  const form = document.createElement('form');
  form.method = 'POST';
  form.action = action;
  form.target = target;
  form.enctype = enctype || 'application/x-www-form-urlencoded';
  form.style.display = 'none';
  for (const [name, value] of fields) {
    const input = document.createElement('input');
    input.name = name;
    if (typeof value === 'string') {
      input.type = 'hidden';
      input.value = value;
    } else {
      input.type = 'file';
      const transfer = new DataTransfer();
      transfer.items.add(value);
      input.files = transfer.files;
    }
    form.append(input);
  }
  document.body.append(form);
  HTMLFormElement.prototype.submit.call(form);
  form.remove();
};

function CgiHost({ request, visible, onLoaded, onError, onNavigate, onNative, onSubmit, onLost, onOpen, onExternal }: {
  request?: CgiTarget;
  visible: boolean;
  onLoaded?: (target: CgiTarget, location: string, filePath?: string, pathInfo?: string) => void;
  onError?: (target: CgiTarget, message: string) => void;
  onNavigate?: (target: CgiTarget, location: string) => void;
  onNative?: (target: CgiTarget, location: string, replace?: boolean, filePath?: string, pathInfo?: string) => void;
  onSubmit?: (target: CgiTarget, location: string, enctype: string, fields: Array<[string, CgiFieldValue]>) => void;
  onLost?: (target: CgiTarget) => void;
  onOpen?: (target: CgiTarget, href: string) => void;
  onExternal?: (target: CgiTarget, href: string) => void;
}) {
  const [active, setActiveState] = useState<CgiFrameState>();
  const [pending, setPendingState] = useState<CgiFrameState>();
  const activeRef = useRef<CgiFrameState | undefined>(undefined);
  const pendingRef = useRef<CgiFrameState | undefined>(undefined);
  const loadFallback = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const frameEls = useRef(new Map<string, HTMLIFrameElement>());
  const errored = useRef(new Set<string>());
  const submitted = useRef(new Set<string>());
  const restoreAttempts = useRef(new Map<string, number>());
  const lastRequest = useRef<string | undefined>(undefined);
  const requestRef = useRef<CgiTarget | undefined>(request);
  const callbacks = useRef({ onLoaded, onError, onNavigate, onNative, onSubmit, onLost, onOpen, onExternal });

  const clearFallback = () => {
    if (loadFallback.current) {
      clearTimeout(loadFallback.current);
      loadFallback.current = undefined;
    }
  };
  const setActive = (frame?: CgiFrameState) => {
    activeRef.current = frame;
    setActiveState(frame);
  };
  const setPending = (frame?: CgiFrameState) => {
    pendingRef.current = frame;
    setPendingState(frame);
    if (!frame) clearFallback();
  };

  useLayoutEffect(() => {
    requestRef.current = request;
    callbacks.current = { onLoaded, onError, onNavigate, onNative, onSubmit, onLost, onOpen, onExternal };
  });

  useEffect(() => () => clearFallback(), []);

  useEffect(() => {
    if (!request) {
      if (pendingRef.current) {
        errored.current.add(pendingRef.current.id);
        setPending(undefined);
      }
      return;
    }
    if (lastRequest.current === request.id) return;
    lastRequest.current = request.id;
    errored.current.delete(request.id);
    submitted.current.delete(request.id);
    restoreAttempts.current.delete(request.id);
    setPending({
      id: request.id, origin: request.origin, target: request, requestUrl: request.url,
      currentPath: pathFromUrl(request.url), src: request.method === 'POST' ? undefined : request.url,
      loaded: false, located: false,
    });
  }, [request]);

  useEffect(() => {
    if (!pending || pending.target.method !== 'POST' || !pending.target.form) return;
    if (submitted.current.has(pending.id)) return;
    if (!frameEls.current.get(pending.id)) return;
    submitted.current.add(pending.id);
    submitHiddenForm(pending.id, pending.requestUrl, pending.target.form.enctype, pending.target.form.fields);
  }, [pending]);

  const finishPending = (frame: CgiFrameState) => {
    const current = pendingRef.current;
    if (!current || current.id !== frame.id || requestRef.current?.id !== frame.id || errored.current.has(frame.id)) return;
    const finalPath = current.location || pathFromUrl(current.requestUrl);
    const actionLocation = current.target.method === 'POST' && current.target.form
      ? pathFromUrl(current.target.url).split('#')[0] : undefined;
    const preservesPost = current.redirectStatus === 307 || current.redirectStatus === 308;
    const redirected = actionLocation !== undefined && (current.redirectStatus !== undefined
      ? !preservesPost
      : finalPath.split('#')[0] !== actionLocation);
    const target: CgiTarget = actionLocation === undefined
      ? current.target
      : redirected
        ? { ...current.target, url: `${current.origin}${finalPath}`, method: undefined, form: undefined }
        : { ...current.target, url: `${current.origin}${finalPath}` };
    const loaded = { ...current, target, currentPath: finalPath, location: finalPath };
    setPending(undefined);
    setActive(loaded);
    callbacks.current.onLoaded?.(loaded.target, finalPath, loaded.filePath, loaded.pathInfo);
  };

  const restoreActive = (frame: CgiFrameState) => {
    const attempts = restoreAttempts.current.get(frame.id) ?? 0;
    if (attempts >= 3) return false;
    restoreAttempts.current.set(frame.id, attempts + 1);
    const current = activeRef.current;
    if (!current || current.id !== frame.id) return false;
    setActive({ ...current, restoring: true });
    const form = frame.target.method === 'POST' ? frame.target.form : undefined;
    if (form) {
      submitHiddenForm(frame.id, frame.target.url, form.enctype, form.fields);
      return true;
    }
    const element = frameEls.current.get(frame.id);
    if (!element) return false;
    element.src = `${frame.origin}${frame.currentPath}`;
    return true;
  };

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const data = (event.data as { __wangcaiCgi?: Record<string, unknown> } | undefined)?.__wangcaiCgi;
      if (!data || typeof data !== 'object' || typeof data.kind !== 'string') return;
      const matches = (frame?: CgiFrameState) => Boolean(frame && frameEls.current.get(frame.id)?.contentWindow === event.source);
      const tokenCheck = (frame: CgiFrameState) => {
        if (typeof data.token !== 'string' || !data.token) return false;
        return data.token === gatewayToken(frame.origin);
      };
      const pendingFrame = pendingRef.current;
      if (matches(pendingFrame)) {
        const frame = pendingFrame!;
        if (requestRef.current?.id !== frame.id || !tokenCheck(frame)) return;
        if (data.kind === 'error') {
          if (errored.current.has(frame.id)) return;
          errored.current.add(frame.id);
          if (pendingRef.current?.id !== frame.id) return;
          setPending(undefined);
          callbacks.current.onError?.(frame.target, typeof data.message === 'string' && data.message ? data.message : 'CGI 执行失败');
          return;
        }
        if (data.kind === 'location' && typeof data.path === 'string') {
          const current = pendingRef.current;
          if (!current || current.id !== frame.id) return;
          const documentId = typeof data.document === 'string' && data.document ? data.document : current.documentId;
          const redirectStatus = typeof data.redirect === 'number' ? data.redirect : undefined;
          const hasFile = typeof data.file === 'string' && data.file.length > 0;
          const filePath = hasFile ? data.file as string : current.filePath;
          const pathInfo = hasFile ? (typeof data.pathInfo === 'string' ? data.pathInfo : '') : current.pathInfo;
          const next = { ...current, location: data.path, located: true, documentId, redirectStatus, filePath, pathInfo };
          setPending(next);
          if (next.loaded) finishPending(next);
        }
        return;
      }
      const activeFrame = activeRef.current;
      if (!matches(activeFrame)) return;
      const frame = activeFrame!;
      if (!tokenCheck(frame)) return;
      if (data.kind === 'error') {
        callbacks.current.onError?.(frame.target, typeof data.message === 'string' && data.message ? data.message : 'CGI 执行失败');
        if (!restoreActive(frame)) {
          setActive(undefined);
          callbacks.current.onLost?.(frame.target);
        }
        return;
      }
      if (data.kind === 'location' && typeof data.path === 'string') {
        const current = activeRef.current;
        if (!current || current.id !== frame.id) return;
        const wasRestoring = Boolean(current.restoring);
        const documentId = typeof data.document === 'string' && data.document ? data.document : current.documentId;
        const redirectStatus = typeof data.redirect === 'number' ? data.redirect : undefined;
        const samePath = data.path.split('#')[0] === current.currentPath.split('#')[0];
        const documentChanged = current.documentId
          ? Boolean(documentId && documentId !== current.documentId)
          : Boolean(documentId && !samePath);
        const actionLocation = current.target.method === 'POST' && current.target.form
          ? pathFromUrl(current.target.url).split('#')[0] : undefined;
        const preservesRestorePost = Boolean(wasRestoring && actionLocation !== undefined
          && (redirectStatus === 307 || redirectStatus === 308));
        const redirectedRestore = Boolean(wasRestoring && actionLocation !== undefined && !preservesRestorePost
          && (redirectStatus !== undefined || data.path.split('#')[0] !== actionLocation));
        const changedDocument = (documentChanged && !wasRestoring) || redirectedRestore;
        const target: CgiTarget = changedDocument
          ? { ...current.target, url: `${current.origin}${data.path}`, method: undefined, form: undefined }
          : actionLocation !== undefined
            ? { ...current.target, url: `${current.origin}${data.path}` }
            : current.target;
        const hasFile = typeof data.file === 'string' && data.file.length > 0;
        const filePath = hasFile ? data.file as string : current.filePath;
        const pathInfo = hasFile ? (typeof data.pathInfo === 'string' ? data.pathInfo : '') : current.pathInfo;
        const next = {
          ...current, target, currentPath: data.path, location: data.path, documentId, restoring: false,
          redirectStatus, filePath, pathInfo,
        };
        if (data.path !== current.currentPath || changedDocument || !current.documentId || wasRestoring) setActive(next);
        if (data.loaded === true) restoreAttempts.current.delete(frame.id);
        callbacks.current.onNative?.(target, data.path, wasRestoring, filePath, pathInfo);
        return;
      }
      if (data.kind === 'navigate' && typeof data.path === 'string') {
        callbacks.current.onNavigate?.(frame.target, data.path);
        return;
      }
      if (data.kind === 'submit' && typeof data.path === 'string' && Array.isArray(data.fields)) {
        const fields = data.fields.filter((item): item is [string, CgiFieldValue] => Array.isArray(item) && typeof item[0] === 'string'
          && (typeof item[1] === 'string' || item[1] instanceof File));
        if (fields.length !== data.fields.length) return;
        callbacks.current.onSubmit?.(frame.target, data.path,
          typeof data.enctype === 'string' && data.enctype ? data.enctype : 'application/x-www-form-urlencoded', fields);
        return;
      }
      const gestureInFrame = () => {
        const element = frameEls.current.get(frame.id);
        return Boolean(element && document.activeElement === element && navigator.userActivation.isActive);
      };
      if (data.kind === 'open' && typeof data.href === 'string' && /^(?:cgi|file):\/\//i.test(data.href)
        && gestureInFrame()) {
        callbacks.current.onOpen?.(frame.target, data.href);
        return;
      }
      if (data.kind === 'external' && typeof data.href === 'string' && /^https?:\/\//i.test(data.href)
        && gestureInFrame()) {
        callbacks.current.onExternal?.(frame.target, data.href);
      }
    };
    addEventListener('message', onMessage);
    return () => removeEventListener('message', onMessage);
  }, []);

  const handleLoad = (frame: CgiFrameState) => {
    const currentPending = pendingRef.current;
    if (currentPending?.id !== frame.id || requestRef.current?.id !== frame.id) return;
    if (errored.current.has(frame.id)) return;
    if (currentPending.target.method === 'POST') {
      if (!submitted.current.has(frame.id)) return;
      try {
        if (frameEls.current.get(frame.id)?.contentWindow?.location.href === 'about:blank') return;
      } catch {
        // A cross-origin or detached frame cannot be probed; treat it as having navigated away from about:blank.
      }
    }
    const loaded = { ...currentPending, loaded: true };
    setPending(loaded);
    if (loaded.located) {
      finishPending(loaded);
      return;
    }
    clearFallback();
    loadFallback.current = setTimeout(() => {
      loadFallback.current = undefined;
      const current = pendingRef.current;
      if (current?.id === loaded.id) finishPending(current);
    }, 200);
  };

  const frames: Array<{ frame: CgiFrameState; live: boolean }> = [];
  if (active) frames.push({ frame: active, live: true });
  if (pending) frames.push({ frame: pending, live: false });
  return <div className={`preview-cgi-host${visible ? '' : ' preview-cgi-host-hidden'}`}>
    {frames.map(({ frame, live }) => <iframe
      key={frame.id}
      name={frame.id}
      ref={(element) => { if (element) frameEls.current.set(frame.id, element); else frameEls.current.delete(frame.id); }}
      className={live ? 'preview-frame' : 'preview-frame-pending'}
      title="CGI 预览"
      sandbox="allow-scripts allow-same-origin allow-forms"
      src={frame.src}
      onLoad={() => handleLoad(frame)}
    />)}
  </div>;
}

function Page({ shown, cgiRequest, onCgiLoaded, onCgiError, onCgiNavigate, onCgiNative, onCgiSubmit, onCgiLost, onCgiOpen, onCgiExternal, back, forward, reload, follow, navigate, runCgi }: {
  shown: Shown;
  cgiRequest?: CgiTarget;
  onCgiLoaded?: (target: CgiTarget, location: string, filePath?: string, pathInfo?: string) => void;
  onCgiError?: (target: CgiTarget, message: string) => void;
  onCgiNavigate?: (target: CgiTarget, location: string) => void;
  onCgiNative?: (target: CgiTarget, location: string, replace?: boolean, filePath?: string, pathInfo?: string) => void;
  onCgiSubmit?: (target: CgiTarget, location: string, enctype: string, fields: Array<[string, CgiFieldValue]>) => void;
  onCgiLost?: (target: CgiTarget) => void;
  onCgiOpen?: (target: CgiTarget, href: string) => void;
  onCgiExternal?: (target: CgiTarget, href: string) => void;
  back?: () => void;
  forward?: () => void;
  reload?: () => void;
  follow: LinkClick;
  navigate: (value: string) => void;
  runCgi: () => void;
}) {
  const file = shown.file;
  const kind = shown.kind ?? (file?.command ? 'html' : file && kindOf(file.path));
  const address = shown.address ?? file?.path;
  const onRunCgi = file && !file.command ? runCgi : undefined;
  const retained = shown.retained;
  const pageFile = retained?.file ?? file;
  const pageKind = retained?.kind ?? kind;
  const pageContent = retained?.content ?? shown.content;
  const pageRevision = retained?.revision ?? shown.revision;
  const failed = retained ? false : shown.failed;
  const onLink: LinkClick = retained ? () => {} : follow;
  const pageKey = pageFile ? `${machineKey(pageFile.machine)}:${pageFile.command?.href ?? pageFile.path}` : '';
  const cgiVisible = pageKind === 'gateway';
  return <section className="preview" aria-label={identity.title} style={{ fontFamily: font.family, fontSize: font.size }}>
    {shown.loading && <div className="preview-progress" role="progressbar" aria-label="加载中" />}
    {pageKind === 'csv' && pageFile
      ? <CsvPreview key={pageKey} file={pageFile} headerFile={file}
          readOnly={Boolean(retained)} content={pageContent} failed={failed && !shown.loading} address={address} onNavigate={navigate} onRunCgi={onRunCgi} back={back} forward={forward} reload={reload} />
      : <>
        <Header file={file} address={address} onNavigate={navigate} onRunCgi={onRunCgi} back={back} forward={forward} reload={reload} />
        {!pageFile ? <div className="preview-message">在 editor 里点「预览」把文件送到这里</div>
          : pageKind === 'other' ? <div className="preview-message">{noPreview}</div>
          : pageKind === 'gateway' ? null
          : pageContent === undefined ? <div className="preview-message">{failed && !shown.loading ? '读取失败' : '正在读取…'}</div>
          : pageKind === 'image' ? <div key={pageKey} className="preview-image"><ImagePage src={pageContent} alt={pageFile.path} /></div>
          : pageKind === 'text' ? <pre key={pageKey} className="preview-text">{pageContent}</pre>
          : pageKind === 'markdown' ? <MarkdownPage key={pageKey} text={pageContent} onLink={onLink} />
          : <HtmlFrame key={pageKey} text={pageContent} version={pageRevision ?? 0} onLink={onLink} />}
      </>}
    {(cgiRequest || cgiVisible) && <CgiHost
      request={cgiRequest}
      visible={cgiVisible}
      onLoaded={onCgiLoaded}
      onError={onCgiError}
      onNavigate={onCgiNavigate}
      onNative={onCgiNative}
      onSubmit={onCgiSubmit}
      onLost={onCgiLost}
      onOpen={onCgiOpen}
      onExternal={onCgiExternal} />}
  </section>;
}
const csvFeatures = tableFeatures({
  columnFilteringFeature,
  filteredRowModel: createFilteredRowModel(),
});
type CsvRow = { fileRow: number; cells: string[] };
type CsvDrag = { axis: 'row'; fileRow: number } | { axis: 'column'; col: number };
type CsvDrop = { axis: 'row'; fileRow: number; side: 'before' | 'after' } | { axis: 'column'; col: number; side: 'before' | 'after' };
type CsvMenu = { kind: 'row'; fileRow: number; x: number; y: number } | { kind: 'column'; col: number; x: number; y: number } | { kind: 'corner'; x: number; y: number };
type CsvCell = { visibleRow: number; col: number };
type CsvSelection = { anchor: CsvCell; focus: CsvCell };
const csvColumn = createColumnHelper<typeof csvFeatures, CsvRow>();
const remapColumnFilters = (filters: ColumnFiltersState, moved: (col: number) => number | null): ColumnFiltersState =>
  filters.flatMap((filter) => {
    const next = moved(Number(filter.id.slice(4)));
    return next === null ? [] : [{ ...filter, id: `col-${next}` }];
  });
const tsvField = (value: string) => /[\t\r\n"]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
const isCsvFilterActive = (filter: string) => Boolean(filter.trim());
const splitCsvFilter = (text: string, separator: string) => {
  const parts: string[] = [];
  let start = 0;
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === '"') {
      quoted = !quoted;
      continue;
    }
    if (quoted || !text.startsWith(separator, index)) continue;
    parts.push(text.slice(start, index));
    index += separator.length - 1;
    start = index + 1;
  }
  parts.push(text.slice(start));
  return parts;
};
const matchesCsvFilter = (value: unknown, filterValue: unknown) => {
  const filter = filterValue as string | undefined;
  if (!filter) return true;
  const raw = String(value ?? '');
  const cell = raw.toLowerCase();
  const groups = splitCsvFilter(filter, '||')
    .map((group) => splitCsvFilter(group, '&&').map((part) => part.trim()).filter(Boolean))
    .filter((group) => group.length > 0);
  const matchesExpression = groups.length === 0 || groups.some((group) =>
    group.every((condition) => {
      const exact = /^(!?=)\s*"(.*)"$/.exec(condition);
      if (exact) {
        const equal = raw.toLowerCase() === exact[2].toLowerCase();
        return exact[1] === '=' ? equal : !equal;
      }
      const negated = /^not\s+(.+)$/i.exec(condition);
      if (negated) return !cell.includes(negated[1].toLowerCase());
      const comparison = /^(>=|<=|!=|>|<|=)\s*([+-]?\d+)$/.exec(condition);
      if (comparison) {
        const cellText = raw.trim();
        if (!/^[+-]?\d+$/.test(cellText)) return false;
        const cellNumber = BigInt(cellText);
        const target = BigInt(comparison[2]);
        const op = comparison[1];
        return op === '=' ? cellNumber === target
          : op === '!=' ? cellNumber !== target
          : op === '>' ? cellNumber > target
          : op === '>=' ? cellNumber >= target
          : op === '<' ? cellNumber < target
          : cellNumber <= target;
      }
      return cell.includes(condition.toLowerCase());
    }));
  return matchesExpression;
};

function CsvCellEditor({ initial, header = false, onCommit, onCancel }: {
  initial: string;
  header?: boolean;
  onCommit: (value: string) => boolean | void;
  onCancel: () => void;
}) {
  const [value, setValue] = useState(initial);
  const finished = useRef(false);
  const inputRef = useRef<HTMLInputElement | HTMLTextAreaElement | null>(null);
  const pendingCursor = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (pendingCursor.current === null) return;
    inputRef.current?.setSelectionRange(pendingCursor.current, pendingCursor.current);
    pendingCursor.current = null;
  }, [value]);
  const commit = () => {
    if (finished.current) return;
    finished.current = true;
    if (onCommit(value) === false) finished.current = false;
  };
  const cancel = () => {
    if (finished.current) return;
    finished.current = true;
    onCancel();
  };
  const keyDown = (event: ReactKeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      cancel();
      return;
    }
    if (event.key !== 'Enter') return;
    if (event.altKey && !header) {
      event.preventDefault();
      event.stopPropagation();
      const start = event.currentTarget.selectionStart ?? value.length;
      const end = event.currentTarget.selectionEnd ?? value.length;
      pendingCursor.current = start + 1;
      setValue(`${value.slice(0, start)}\n${value.slice(end)}`);
      return;
    }
    if (!event.shiftKey) {
      event.preventDefault();
      event.stopPropagation();
      commit();
    }
  };
  const shared = {
    autoFocus: true,
    value,
    onChange: (event: { target: { value: string } }) => setValue(event.target.value),
    onBlur: commit,
    onKeyDown: keyDown,
    onMouseDown: (event: { stopPropagation: () => void }) => event.stopPropagation(),
    onClick: (event: { stopPropagation: () => void }) => event.stopPropagation(),
    onDoubleClick: (event: { stopPropagation: () => void }) => event.stopPropagation(),
    onContextMenu: (event: { stopPropagation: () => void }) => event.stopPropagation(),
    onFocus: (event: { currentTarget: { select: () => void } }) => event.currentTarget.select(),
  };
  return <span className={`preview-csv-editor-wrap${header ? ' preview-csv-editor-wrap-head' : ''}`}>
    <span className="preview-csv-editor-ghost" aria-hidden="true">{initial}</span>
    {header
      ? <input className="preview-csv-editor preview-csv-editor-head" size={1} ref={(node) => { inputRef.current = node; }} {...shared} />
      : <textarea className="preview-csv-editor" cols={1} rows={Math.min(6, Math.max(1, value.split('\n').length))} ref={(node) => { inputRef.current = node; }} {...shared} />}
  </span>;
}

function CsvFilterField({ label, value, options, onChange, onDone }: {
  label: string;
  value: string;
  options: string[];
  onChange: (value: string) => void;
  onDone: () => void;
}) {
  const [active, setActive] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const pointerInField = useRef(false);
  const query = value.trim().toLowerCase();
  const candidates = options.filter((option) => {
    if (/[\r\n]/.test(option)) return false;
    const expression = `="${option}"`;
    if (splitCsvFilter(expression, '||').length !== 1 || splitCsvFilter(expression, '&&').length !== 1) return false;
    if (!matchesCsvFilter(option, expression)) return false;
    return !query || option.toLowerCase().includes(query);
  });
  useEffect(() => {
    const release = () => {
      if (!pointerInField.current) return;
      pointerInField.current = false;
      const field = inputRef.current?.closest('.preview-csv-filter-field');
      if (field && !field.contains(document.activeElement)) inputRef.current?.focus();
    };
    const forget = () => { pointerInField.current = false; };
    window.addEventListener('pointerup', release);
    window.addEventListener('pointercancel', release);
    window.addEventListener('blur', forget);
    return () => {
      window.removeEventListener('pointerup', release);
      window.removeEventListener('pointercancel', release);
      window.removeEventListener('blur', forget);
    };
  }, []);
  return <div className="preview-csv-filter-field" role="group" aria-label={label}
    onPointerDown={() => { pointerInField.current = true; }}
    onBlur={(event) => {
      if (pointerInField.current) return;
      if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
      setActive(false);
    }}>
    <span className="preview-csv-filter-label">{label}</span>
    <input ref={inputRef} className="preview-csv-filter-input" aria-label={`过滤 ${label}`} placeholder={`过滤 ${label}…`} value={value}
      onFocus={() => setActive(true)}
      onChange={(event) => {
        onChange(event.target.value);
        setActive(true);
      }}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return;
        if (event.key !== 'Enter' && event.key !== 'Escape') return;
        event.preventDefault();
        onDone();
      }} />
    {active && candidates.length > 0 && <div className="preview-csv-filter-options" role="listbox" aria-label={`${label} 候选项`}>
      {candidates.map((option) => <button key={option} type="button" role="option" aria-selected="false"
        className="preview-csv-filter-option"
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => {
          onChange(`="${option}"`);
          inputRef.current?.focus();
          setActive(false);
        }}>{option}</button>)}
    </div>}
    <span className="preview-csv-filter-hint" aria-hidden="true">包含、=&quot;exact&quot;、not xxx、&gt;10；&amp;&amp; 且，|| 或</span>
  </div>;
}

// The width a page takes is kept as the share of the tab it filled, so a tab that is widened or narrowed later keeps the
// line the reader chose. The tab scrolls, so the divider below stays left of its scrollbar whatever page width is set.
const widthKey = 'preview-page-width';
const minPageWidth = 200;

function ResizablePage({ pageClassName, pageTag = 'div', onScroll, children }: {
  pageClassName: string;
  pageTag?: 'article' | 'div';
  onScroll?: () => void;
  children: ReactNode;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const page = useRef<HTMLElement>(null);
  const divider = useRef<HTMLDivElement>(null);
  const dragged = useRef({ at: 0, width: 0 });

  const room = () => Math.max(0, scroller.current!.clientWidth - divider.current!.offsetWidth);
  const paint = (width: number) => {
    const painted = Math.min(room(), Math.max(minPageWidth, Math.round(width)));
    page.current!.style.width = `${painted}px`;
    divider.current!.setAttribute('aria-valuemin', String(minPageWidth));
    divider.current!.setAttribute('aria-valuemax', String(room()));
    divider.current!.setAttribute('aria-valuenow', String(painted));
  };
  const resize = (width: number) => {
    paint(width);
    localStorage.setItem(widthKey, String(page.current!.offsetWidth / room()));
  };

  useLayoutEffect(() => {
    const paintKept = () => {
      const kept = Number(localStorage.getItem(widthKey));
      paint((kept > 0 && kept <= 1 ? kept : 1) * room());
    };
    paintKept();
    const observer = new ResizeObserver(paintKept);
    observer.observe(scroller.current!);
    return () => observer.disconnect();
  }, []);

  return <div className="preview-scroll" ref={scroller} onScroll={onScroll}>
    <div className="preview-page-row">
      {createElement(pageTag, { className: pageClassName, ref: page }, children)}
      <div className="preview-divider" ref={divider} role="separator" aria-label="调整页面宽度" aria-orientation="vertical" tabIndex={0}
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          event.preventDefault();
          dragged.current = { at: event.clientX, width: page.current!.offsetWidth };
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={(event) => {
          if (event.currentTarget.hasPointerCapture(event.pointerId))
            resize(dragged.current.width + event.clientX - dragged.current.at);
        }}
        onPointerUp={(event) => {
          if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
        }}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
          event.preventDefault();
          resize(page.current!.offsetWidth + (event.key === 'ArrowRight' ? 20 : -20));
        }} />
    </div>
  </div>;
}

// A CSV page shows the parsed table; filtering changes only the view, while edits to cells or rows and columns
// write the table back to the file. Clicking or dragging selects cells.
function CsvPage({ text, file, search, searchOpen, readOnly }: {
  text: string;
  file: FileClick;
  search: string;
  searchOpen: boolean;
  readOnly?: boolean;
}) {
  const [doc, setDoc] = useState(() => parseCsv(text));
  const docRef = useRef(doc);
  docRef.current = doc;
  const readOnlyRef = useRef(Boolean(readOnly));
  readOnlyRef.current = Boolean(readOnly);
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);
  const gridRef = useRef<HTMLDivElement>(null);
  const [saving, setSaving] = useState(false);
  const busy = useRef(false);
  const skipNextEditCommit = useRef(false);
  const [columnFilters, setColumnFilters] = useState<ColumnFiltersState>([]);
  const [columnWidths, setColumnWidths] = useState<Record<number, number>>({});
  const [openFilter, setOpenFilter] = useState<{ col: number; x: number; y: number } | null>(null);
  const [selection, setSelection] = useState<CsvSelection | null>(null);
  const selectionRef = useRef<CsvSelection | null>(null);
  const selectingRef = useRef(false);
  const selectPointer = useRef<{ x: number; y: number } | null>(null);
  const selectionFrame = useRef<number | undefined>(undefined);
  const resizeRef = useRef<{ col: number; startX: number; width: number; widths: Record<number, number>; minWidth: number; maxWidth: number } | null>(null);
  const [hoverResizeCol, setHoverResizeCol] = useState<number | null>(null);
  const [resizingCol, setResizingCol] = useState<number | null>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const tableElementRef = useRef<HTMLTableElement>(null);
  const hscrollRef = useRef<HTMLDivElement>(null);
  const panRef = useRef(0);
  const [horizontalRange, setHorizontalRange] = useState(0);
  const [tableWidth, setTableWidth] = useState(0);
  const [maxColumnWidth, setMaxColumnWidth] = useState(0);
  const undoStack = useRef<Array<{ doc: CsvDocument; filters: ColumnFiltersState; widths?: Record<number, number> }>>([]);
  const [copiedCount, setCopiedCount] = useState<number | null>(null);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [drag, setDrag] = useState<CsvDrag | null>(null);
  const dragRef = useRef<CsvDrag | null>(null);
  const [drop, setDrop] = useState<CsvDrop | null>(null);
  const [menu, setMenu] = useState<CsvMenu | null>(null);
  const [editing, setEditing] = useState<{ fileRow: number; col: number; value: string } | null>(null);
  const searchWasOpen = useRef(searchOpen);
  const focusGrid = () => {
    const active = document.activeElement;
    if (active === null || active === document.body || gridRef.current?.contains(active)) {
      gridRef.current?.focus({ preventScroll: true });
    }
  };
  const focusGridAfterOverlay = () => {
    const active = document.activeElement;
    const keepsFocus = active instanceof Element && active.closest('.preview-csv-editor, .preview-divider') !== null;
    if (active === null || active === document.body || (gridRef.current?.contains(active) && !keepsFocus)) {
      gridRef.current?.focus({ preventScroll: true });
    }
  };

  useEffect(() => {
    const next = parseCsv(text);
    const current = docRef.current;
    if (JSON.stringify(next.rows) === JSON.stringify(current.rows)
      && next.delimiter === current.delimiter && next.lineEnding === current.lineEnding
      && next.trailingNewline === current.trailingNewline && next.bom === current.bom) return;
    undoStack.current = [];
    skipNextEditCommit.current = true;
    focusGrid();
    skipNextEditCommit.current = false;
    docRef.current = next;
    setDoc(next);
    setEditing(null);
    setCopiedCount(null);
    dragRef.current = null;
    setDrag(null);
    setDrop(null);
    setMenu(null);
    setOpenFilter(null);
    resizeRef.current = null;
    setHoverResizeCol(null);
    setResizingCol(null);
    const nextColumns = next.rows.reduce((width, row) => Math.max(width, row.length), 0);
    setColumnFilters((filters) => filters.filter((filter) => Number(filter.id.slice(4)) < nextColumns));
    setColumnWidths((widths) => Object.fromEntries(Object.entries(widths).filter(([col]) => Number(col) < nextColumns)));
  }, [text]);
  useEffect(() => {
    selectionRef.current = null;
    selectingRef.current = false;
    setSelection(null);
  }, [text, columnFilters, search]);
  useEffect(() => () => { clearTimeout(copyTimer.current); }, []);
  useEffect(() => {
    if (searchWasOpen.current && !searchOpen) gridRef.current?.focus({ preventScroll: true });
    searchWasOpen.current = searchOpen;
  }, [searchOpen]);
  useEffect(() => {
    const up = () => {
      selectingRef.current = false;
      if (selectionFrame.current !== undefined) {
        cancelAnimationFrame(selectionFrame.current);
        selectionFrame.current = undefined;
      }
    };
    const move = (event: MouseEvent) => {
      if (!selectingRef.current) return;
      if (event.buttons === 0) {
        up();
        return;
      }
      selectPointer.current = { x: event.clientX, y: event.clientY };
    };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
    window.addEventListener('blur', up);
    return () => {
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      window.removeEventListener('blur', up);
      if (selectionFrame.current !== undefined) {
        cancelAnimationFrame(selectionFrame.current);
        selectionFrame.current = undefined;
      }
    };
  }, []);
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const outsideDown = () => {
      focusGrid();
      setMenu(null);
    };
    const key = (event: KeyboardEvent) => {
      if (event.isComposing || event.key !== 'Escape') return;
      focusGrid();
      setMenu(null);
    };
    window.addEventListener('pointerdown', outsideDown);
    window.addEventListener('keydown', key);
    window.addEventListener('blur', close);
    return () => {
      window.removeEventListener('pointerdown', outsideDown);
      window.removeEventListener('keydown', key);
      window.removeEventListener('blur', close);
    };
  }, [menu]);
  useEffect(() => {
    if (openFilter === null) return;
    const down = (event: PointerEvent) => {
      const target = event.target as Element | null;
      if (target?.closest(`[data-csv-filter="${openFilter.col}"]`)) return;
      focusGrid();
      setOpenFilter(null);
    };
    const key = (event: KeyboardEvent) => {
      if (event.isComposing || event.key !== 'Escape') return;
      focusGrid();
      setOpenFilter(null);
    };
    window.addEventListener('pointerdown', down);
    window.addEventListener('keydown', key);
    return () => {
      window.removeEventListener('pointerdown', down);
      window.removeEventListener('keydown', key);
    };
  }, [openFilter]);

  const dataStart = 1;
  const columnsCount = useMemo(
    () => doc.rows.reduce((width, row) => Math.max(width, row.length), 0),
    [doc.rows],
  );
  const headers = useMemo(
    () => Array.from({ length: columnsCount }, (_, col) => doc.rows[0]?.[col] || `列 ${col + 1}`),
    [columnsCount, doc.rows],
  );
  const data = useMemo(
    () => doc.rows.slice(dataStart).map((cells, offset) => ({ fileRow: offset + dataStart, cells })),
    [doc.rows, dataStart],
  );
  const searchedData = useMemo(() => {
    const query = search.trim().toLowerCase();
    if (!query) return data;
    return data.filter((row) => row.cells.some((cell) => cell.toLowerCase().includes(query)));
  }, [data, search]);
  const columnOptions = useMemo(() => {
    const sets = Array.from({ length: columnsCount }, () => new Set<string>());
    for (const row of data) {
      for (let col = 0; col < row.cells.length; col += 1) {
        const value = row.cells[col];
        if (value) sets[col]?.add(value);
      }
    }
    return sets.map((set) => Array.from(set).sort((a, b) => a.localeCompare(b)));
  }, [data, columnsCount]);
  const columns = useMemo<ColumnDef<typeof csvFeatures, CsvRow, any>[]>(
    () => headers.map((header, col) => csvColumn.accessor((row) => row.cells[col] ?? '', {
      id: `col-${col}`,
      header,
      filterFn: (row, columnId, filterValue) => matchesCsvFilter(row.getValue(columnId), filterValue),
    })),
    [headers],
  );
  const table = useTable({
    features: csvFeatures,
    columns,
    data: searchedData,
    state: { columnFilters },
    onColumnFiltersChange: setColumnFilters,
  });
  const tableRef = useRef(table);
  tableRef.current = table;

  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    const tableElement = tableElementRef.current;
    if (!viewport || !tableElement) {
      panRef.current = 0;
      setHorizontalRange(0);
      setTableWidth(0);
      return;
    }
    const update = () => {
      const visibleWidth = viewport.clientWidth - 16;
      setMaxColumnWidth(Math.floor(visibleWidth / 2));
      if (resizeRef.current) {
        const width = tableElement.getBoundingClientRect().width;
        setTableWidth(width);
        setHorizontalRange(Math.max(0, width - visibleWidth));
        return;
      }
      syncHorizontal();
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(viewport);
    observer.observe(tableElement);
    return () => observer.disconnect();
  }, [columnsCount, doc.rows.length]);
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport || horizontalRange <= 0) return;
    const wheel = (event: WheelEvent) => {
      if (!event.shiftKey && Math.abs(event.deltaX) <= Math.abs(event.deltaY)) return;
      const delta = event.deltaX || event.deltaY;
      if (delta === 0) return;
      const hscroll = hscrollRef.current;
      if (!hscroll) return;
      const max = Math.max(0, hscroll.scrollWidth - hscroll.clientWidth);
      const pan = Math.max(0, Math.min(max, panRef.current + delta));
      if (pan === panRef.current) return;
      event.preventDefault();
      panRef.current = pan;
      hscroll.scrollLeft = pan;
      if (tableElementRef.current) tableElementRef.current.style.marginLeft = pan === 0 ? '' : `-${pan}px`;
    };
    viewport.addEventListener('wheel', wheel, { passive: false });
    return () => viewport.removeEventListener('wheel', wheel);
  }, [horizontalRange]);

  const save = async (
    next: CsvDocument,
    adjustFilters?: (filters: ColumnFiltersState) => ColumnFiltersState,
    adjustWidths?: (widths: Record<number, number>) => Record<number, number>,
  ) => {
    if (readOnlyRef.current) return;
    if (busy.current) {
      context.notify.error('正在保存，请稍后再试');
      return;
    }
    busy.current = true;
    setSaving(true);
    const previous = docRef.current;
    const previousFilters = columnFilters;
    const previousWidths = columnWidths;
    try {
      const text = serializeCsv(next);
      await context.ui.request('write', { machine: file.machine, path: file.path, text });
      const written = parseCsv(text);
      undoStack.current.push({ doc: previous, filters: previousFilters, widths: adjustWidths ? previousWidths : undefined });
      if (undoStack.current.length > 100) undoStack.current.shift();
      docRef.current = written;
      setDoc(written);
      if (adjustFilters) setColumnFilters(adjustFilters);
      if (adjustWidths) setColumnWidths(adjustWidths);
    } catch (problem) {
      context.notify.error((problem as Error).message);
    } finally {
      busy.current = false;
      setSaving(false);
    }
  };
  const undo = async () => {
    if (readOnlyRef.current) return;
    if (busy.current) {
      context.notify.error('正在保存，请稍后再试');
      return;
    }
    const snapshot = undoStack.current.pop();
    if (!snapshot) return;
    busy.current = true;
    setSaving(true);
    setEditing(null);
    setMenu(null);
    setOpenFilter(null);
    selectionRef.current = null;
    selectingRef.current = false;
    setSelection(null);
    setCopiedCount(null);
    try {
      const text = serializeCsv(snapshot.doc);
      await context.ui.request('write', { machine: file.machine, path: file.path, text });
      const written = parseCsv(text);
      docRef.current = written;
      setDoc(written);
      setColumnFilters(snapshot.filters);
      if (snapshot.widths) setColumnWidths(snapshot.widths);
    } catch (problem) {
      undoStack.current.push(snapshot);
      context.notify.error((problem as Error).message);
    } finally {
      busy.current = false;
      setSaving(false);
    }
  };
  const getColumnFilter = (col: number): string => {
    const found = columnFilters.find((filter) => filter.id === `col-${col}`);
    return (found?.value as string | undefined) ?? '';
  };
  const setColumnFilter = (col: number, value: string) => {
    const id = `col-${col}`;
    setColumnFilters((filters) => {
      const rest = filters.filter((filter) => filter.id !== id);
      return isCsvFilterActive(value) ? [...rest, { id, value }] : rest;
    });
  };
  const startEdit = (fileRow: number, col: number, value: string) => {
    if (readOnlyRef.current) return;
    if (busy.current) {
      context.notify.error('正在保存，请稍后再试');
      return;
    }
    selectingRef.current = false;
    selectionRef.current = null;
    setSelection(null);
    setCopiedCount(null);
    setOpenFilter(null);
    setMenu(null);
    setEditing({ fileRow, col, value });
  };
  const commitEdit = (value: string) => {
    if (!editing) return true;
    if (skipNextEditCommit.current) {
      skipNextEditCommit.current = false;
      return true;
    }
    if (busy.current) {
      context.notify.error('正在保存，请稍后再试');
      return false;
    }
    const { fileRow, col } = editing;
    focusGrid();
    setEditing(null);
    if ((doc.rows[fileRow]?.[col] ?? '') === value) return true;
    const rows = doc.rows.map((cells, index) => {
      if (index !== fileRow) return cells;
      const next = cells.slice();
      while (next.length <= col) next.push('');
      next[col] = value;
      return next;
    });
    void save({ ...doc, rows });
    return true;
  };
  const cancelEdit = () => {
    focusGrid();
    setEditing(null);
  };
  const removeRow = (fileRow: number) => {
    setEditing(null);
    selectingRef.current = false;
    selectionRef.current = null;
    setSelection(null);
    setCopiedCount(null);
    const rows = doc.rows.filter((_, index) => index !== fileRow);
    const nextColumns = rows.reduce((width, row) => Math.max(width, row.length), 0);
    const adjustWidths = nextColumns < columnsCount
      ? (widths: Record<number, number>) => Object.fromEntries(Object.entries(widths).filter(([col]) => Number(col) < nextColumns))
      : undefined;
    void save({ ...doc, rows }, undefined, adjustWidths);
  };
  const insertRow = (fileRow: number, side: -1 | 1) => {
    const insertFileRow = fileRow + (side > 0 ? 1 : 0);
    if (insertFileRow < dataStart || insertFileRow > doc.rows.length) return;
    const rows = doc.rows.slice();
    rows.splice(insertFileRow, 0, Array.from({ length: columnsCount }, () => ''));
    setEditing(null);
    selectingRef.current = false;
    selectionRef.current = null;
    setSelection(null);
    setCopiedCount(null);
    void save({ ...doc, rows });
  };
  const moveRowTo = (fromFileRow: number, insertFileRow: number) => {
    const destinationFileRow = fromFileRow < insertFileRow ? insertFileRow - 1 : insertFileRow;
    if (fromFileRow < dataStart || fromFileRow >= doc.rows.length || destinationFileRow < dataStart || destinationFileRow >= doc.rows.length || destinationFileRow === fromFileRow) return;
    const rows = doc.rows.slice();
    const [moved] = rows.splice(fromFileRow, 1);
    rows.splice(destinationFileRow, 0, moved);
    setEditing(null);
    selectingRef.current = false;
    selectionRef.current = null;
    setSelection(null);
    setCopiedCount(null);
    void save({ ...doc, rows });
  };
  const removeColumn = (col: number) => {
    if (columnsCount <= 1) return;
    setEditing(null);
    setOpenFilter(null);
    selectingRef.current = false;
    selectionRef.current = null;
    setSelection(null);
    setCopiedCount(null);
    const next = {
      ...doc,
      rows: doc.rows.map((row) => {
        if (col >= row.length) return row;
        const cells = [...row.slice(0, col), ...row.slice(col + 1)];
        return cells.length === 0 ? [''] : cells;
      }),
    };
    void save(
      next,
      (filters) => remapColumnFilters(filters, (movedCol) => movedCol === col ? null : movedCol > col ? movedCol - 1 : movedCol),
      (widths) => Object.fromEntries(Object.entries(widths).flatMap(([key, width]) => {
        const oldCol = Number(key);
        return oldCol === col ? [] : [[oldCol > col ? oldCol - 1 : oldCol, width]];
      })),
    );
  };
  const insertColumn = (col: number, side: -1 | 1) => {
    const insertCol = col + (side > 0 ? 1 : 0);
    if (insertCol < 0 || insertCol > columnsCount) return;
    setEditing(null);
    setOpenFilter(null);
    selectingRef.current = false;
    selectionRef.current = null;
    setSelection(null);
    setCopiedCount(null);
    const rows = doc.rows.map((row) => {
      if (insertCol < row.length) return [...row.slice(0, insertCol), '', ...row.slice(insertCol)];
      return insertCol === columnsCount && row.length === columnsCount ? [...row, ''] : row;
    });
    void save(
      { ...doc, rows },
      (filters) => remapColumnFilters(filters, (movedCol) => movedCol >= insertCol ? movedCol + 1 : movedCol),
      (widths) => Object.fromEntries(Object.entries(widths).map(([key, width]) => {
        const oldCol = Number(key);
        return [oldCol >= insertCol ? oldCol + 1 : oldCol, width];
      })),
    );
  };
  const moveColumnTo = (fromCol: number, insertCol: number) => {
    if (fromCol < 0 || fromCol >= columnsCount) return;
    const destinationCol = fromCol < insertCol ? insertCol - 1 : insertCol;
    if (destinationCol === fromCol) return;
    setEditing(null);
    setOpenFilter(null);
    selectingRef.current = false;
    selectionRef.current = null;
    setSelection(null);
    setCopiedCount(null);
    const order = Array.from({ length: columnsCount }, (_, col) => col);
    const [moved] = order.splice(fromCol, 1);
    order.splice(destinationCol, 0, moved);
    const destinations = new Map(order.map((old, col) => [old, col]));
    const rows = doc.rows.map((row) => {
      let length = 0;
      order.forEach((old, col) => { if (old < row.length) length = col + 1; });
      return order.slice(0, length).map((old) => old < row.length ? row[old] ?? '' : '');
    });
    void save(
      { ...doc, rows },
      (filters) => remapColumnFilters(filters, (movedCol) => destinations.get(movedCol) ?? null),
      (widths) => Object.fromEntries(Object.entries(widths).flatMap(([key, width]) => {
        const movedCol = destinations.get(Number(key));
        return movedCol === undefined ? [] : [[movedCol, width]];
      })),
    );
  };
  const addRow = () => {
    focusGrid();
    if (doc.rows.length === 0) {
      void save({ ...doc, rows: [[''], ['']] }, undefined, () => ({}));
      return;
    }
    insertRow(doc.rows.length, -1);
  };
  const addColumn = () => {
    focusGrid();
    if (doc.rows.length === 0) {
      void save({ ...doc, rows: [['']] }, undefined, () => ({}));
      return;
    }
    insertColumn(columnsCount - 1, 1);
  };
  const syncHorizontal = () => {
    const viewport = viewportRef.current;
    const tableElement = tableElementRef.current;
    if (!viewport || !tableElement) return;
    const width = tableElement.getBoundingClientRect().width;
    const visibleWidth = viewport.clientWidth - 16;
    const range = Math.max(0, width - visibleWidth);
    setMaxColumnWidth(Math.floor(visibleWidth / 2));
    setTableWidth(width);
    setHorizontalRange(range);
    const pan = Math.min(panRef.current, range);
    panRef.current = pan;
    tableElement.style.marginLeft = pan === 0 ? '' : `-${pan}px`;
    if (hscrollRef.current && Math.abs(hscrollRef.current.scrollLeft - pan) > 0.5) hscrollRef.current.scrollLeft = pan;
  };
  const startResize = (event: ReactPointerEvent<HTMLSpanElement>, col: number) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    const headers = Array.from(gridRef.current?.querySelectorAll<HTMLElement>('thead th') ?? []);
    const header = headers[col];
    if (!header) return;
    const width = header.getBoundingClientRect().width;
    const widths: Record<number, number> = {};
    headers.forEach((cell, index) => {
      widths[index] = cell.getBoundingClientRect().width;
    });
    const minWidth = parseFloat(getComputedStyle(header).minWidth);
    resizeRef.current = { col, startX: event.clientX, width, widths, minWidth, maxWidth: maxColumnWidth || Number.POSITIVE_INFINITY };
    event.currentTarget.setPointerCapture(event.pointerId);
    setResizingCol(col);
    setOpenFilter(null);
    setMenu(null);
  };
  const moveResize = (event: ReactPointerEvent<HTMLSpanElement>) => {
    const resize = resizeRef.current;
    if (!resize || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
    event.preventDefault();
    const width = Math.max(resize.minWidth, Math.min(resize.maxWidth, Math.round(resize.width + event.clientX - resize.startX)));
    setColumnWidths({ ...resize.widths, [resize.col]: width });
  };
  const resetColumnWidth = (col: number) => {
    setColumnWidths((widths) => {
      if (!(col in widths)) return widths;
      const next = { ...widths };
      delete next[col];
      return next;
    });
  };
  const endResize = (event: ReactPointerEvent<HTMLSpanElement>) => {
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    resizeRef.current = null;
    setResizingCol(null);
    syncHorizontal();
  };
  const startDrag = (event: ReactDragEvent<Element>, next: CsvDrag) => {
    if (readOnlyRef.current) return;
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', '');
    dragRef.current = next;
    setDrag(next);
    setMenu(null);
  };
  const endDrag = () => {
    dragRef.current = null;
    setDrag(null);
    setDrop(null);
  };
  const rowDragOver = (event: ReactDragEvent<HTMLTableRowElement>, fileRow: number) => {
    if (dragRef.current?.axis !== 'row') return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    const box = event.currentTarget.getBoundingClientRect();
    const side = event.clientY < box.top + box.height / 2 ? 'before' : 'after';
    setDrop((current) => current?.axis === 'row' && current.fileRow === fileRow && current.side === side ? current : { axis: 'row', fileRow, side });
  };
  const dropRow = (event: ReactDragEvent<HTMLTableRowElement>, fileRow: number) => {
    const current = dragRef.current;
    if (current?.axis !== 'row') return;
    event.preventDefault();
    const box = event.currentTarget.getBoundingClientRect();
    const side = event.clientY < box.top + box.height / 2 ? 'before' : 'after';
    moveRowTo(current.fileRow, side === 'before' ? fileRow : fileRow + 1);
    endDrag();
  };
  const columnDragOver = (event: ReactDragEvent<HTMLTableCellElement>, col: number) => {
    if (dragRef.current?.axis !== 'column') return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    const box = event.currentTarget.getBoundingClientRect();
    const side = event.clientX < box.left + box.width / 2 ? 'before' : 'after';
    setDrop((current) => current?.axis === 'column' && current.col === col && current.side === side ? current : { axis: 'column', col, side });
  };
  const dropColumn = (event: ReactDragEvent<HTMLTableCellElement>, col: number) => {
    const current = dragRef.current;
    if (current?.axis !== 'column') return;
    event.preventDefault();
    const box = event.currentTarget.getBoundingClientRect();
    const side = event.clientX < box.left + box.width / 2 ? 'before' : 'after';
    moveColumnTo(current.col, side === 'before' ? col : col + 1);
    endDrag();
  };
  const selectionContent = (range: CsvSelection) => {
    const rows = table.getRowModel().rows;
    const visibleRowStart = Math.max(0, Math.min(range.anchor.visibleRow, range.focus.visibleRow));
    const visibleRowEnd = Math.min(rows.length - 1, Math.max(range.anchor.visibleRow, range.focus.visibleRow));
    const colStart = Math.max(0, Math.min(range.anchor.col, range.focus.col));
    const colEnd = Math.min(columnsCount - 1, Math.max(range.anchor.col, range.focus.col));
    if (visibleRowStart > visibleRowEnd || colStart > colEnd) return null;
    const lines: string[] = [];
    for (let visibleRow = visibleRowStart; visibleRow <= visibleRowEnd; visibleRow += 1) {
      const cells = rows[visibleRow].original.cells;
      const values: string[] = [];
      for (let col = colStart; col <= colEnd; col += 1) values.push(tsvField(cells[col] ?? ''));
      lines.push(values.join('\t'));
    }
    return { text: lines.join('\n'), count: (visibleRowEnd - visibleRowStart + 1) * (colEnd - colStart + 1) };
  };
  const copySelection = async (range: CsvSelection) => {
    const content = selectionContent(range);
    if (!content) return;
    try {
      await context.ui.request('copy', { text: content.text });
      setCopiedCount(content.count);
      clearTimeout(copyTimer.current);
      copyTimer.current = setTimeout(() => setCopiedCount(null), 1200);
    } catch (problem) {
      context.notify.error((problem as Error).message);
    }
  };
  const pasteCells = (text: string) => {
    const matrix = parseTsv(text);
    const range = selectionRef.current;
    if (!range || matrix.length === 0) return;
    const visibleRows = tableRef.current.getRowModel().rows;
    const visibleRowStart = Math.min(range.anchor.visibleRow, range.focus.visibleRow);
    const colStart = Math.min(range.anchor.col, range.focus.col);
    const width = matrix.reduce((widest, row) => Math.max(widest, row.length), 0);
    if (width === 0) return;
    const current = docRef.current;
    const currentColumns = current.rows.reduce((widest, row) => Math.max(widest, row.length), 0);
    const requiredColumns = Math.max(currentColumns, colStart + width);
    const rows = current.rows.map((row) => row.slice());
    if (requiredColumns > currentColumns && rows[0]) {
      while (rows[0].length < requiredColumns) rows[0].push('');
    }
    for (let offset = 0; offset < matrix.length; offset += 1) {
      const values = matrix[offset];
      const visible = visibleRows[visibleRowStart + offset];
      let fileRow: number;
      if (visible) {
        fileRow = visible.original.fileRow;
      } else {
        fileRow = rows.length;
        rows.push([]);
      }
      const cells = rows[fileRow];
      while (cells.length < colStart + values.length) cells.push('');
      values.forEach((value, colOffset) => { cells[colStart + colOffset] = value; });
    }
    void save({ ...current, rows }, undefined, requiredColumns > currentColumns ? (widths) => widths : undefined);
  };
  const clearSelection = (range: CsvSelection) => {
    const visibleRows = table.getRowModel().rows;
    const visibleRowStart = Math.max(0, Math.min(range.anchor.visibleRow, range.focus.visibleRow));
    const visibleRowEnd = Math.min(visibleRows.length - 1, Math.max(range.anchor.visibleRow, range.focus.visibleRow));
    const colStart = Math.max(0, Math.min(range.anchor.col, range.focus.col));
    const colEnd = Math.min(columnsCount - 1, Math.max(range.anchor.col, range.focus.col));
    if (visibleRowStart > visibleRowEnd || colStart > colEnd) return;
    const changes = new Map<number, string[]>();
    let changed = false;
    for (let visibleRow = visibleRowStart; visibleRow <= visibleRowEnd; visibleRow += 1) {
      const visible = visibleRows[visibleRow];
      if (!visible) continue;
      const fileRow = visible.original.fileRow;
      const source = doc.rows[fileRow] ?? [];
      const cells = source.slice();
      let rowChanged = false;
      for (let col = colStart; col <= Math.min(colEnd, cells.length - 1); col += 1) {
        if (cells[col] === '') continue;
        cells[col] = '';
        rowChanged = true;
        changed = true;
      }
      if (rowChanged) changes.set(fileRow, cells);
    }
    if (!changed) return;
    const rows = doc.rows.map((cells, index) => changes.get(index) ?? cells);
    void save({ ...doc, rows });
  };
  const extendSelection = () => {
    const pointer = selectPointer.current;
    const grid = gridRef.current;
    const viewport = viewportRef.current;
    const tableElement = tableElementRef.current;
    const scroller = grid?.querySelector<HTMLElement>('.preview-scroll');
    if (!pointer || !grid || !viewport || !tableElement || !scroller) return;
    const scrollBox = scroller.getBoundingClientRect();
    const viewportBox = viewport.getBoundingClientRect();
    const contentLeft = viewportBox.left + 16;
    const contentRight = viewportBox.right;
    const edge = 24;
    const maxSpeed = 18;
    const dx = pointer.x < contentLeft + edge ? -Math.min(maxSpeed, Math.ceil((contentLeft + edge - pointer.x) / edge * maxSpeed))
      : pointer.x > contentRight - edge ? Math.min(maxSpeed, Math.ceil((pointer.x - (contentRight - edge)) / edge * maxSpeed)) : 0;
    const dy = pointer.y < scrollBox.top + edge ? -Math.min(maxSpeed, Math.ceil((scrollBox.top + edge - pointer.y) / edge * maxSpeed))
      : pointer.y > scrollBox.bottom - edge ? Math.min(maxSpeed, Math.ceil((pointer.y - (scrollBox.bottom - edge)) / edge * maxSpeed)) : 0;
    if (dy !== 0) {
      const max = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
      scroller.scrollTop = Math.max(0, Math.min(max, scroller.scrollTop + dy));
    }
    const hscroll = hscrollRef.current;
    if (dx !== 0 && hscroll) {
      const max = Math.max(0, hscroll.scrollWidth - hscroll.clientWidth);
      const next = Math.max(0, Math.min(max, panRef.current + dx));
      if (next !== panRef.current) {
        panRef.current = next;
        hscroll.scrollLeft = next;
        tableElement.style.marginLeft = next === 0 ? '' : `-${next}px`;
      }
    }
    const headers = grid.querySelectorAll<HTMLElement>('thead th');
    const rows = grid.querySelectorAll<HTMLElement>('tbody tr');
    if (headers.length === 0 || rows.length === 0) return;
    const headerBottom = headers[0].getBoundingClientRect().bottom;
    const x = Math.max(contentLeft, Math.min(contentRight - 1, pointer.x));
    const y = Math.max(headerBottom + 1, Math.min(scrollBox.bottom - 1, pointer.y));
    let col = Array.from(headers).findIndex((header) => {
      const box = header.getBoundingClientRect();
      return x >= box.left && x <= box.right;
    });
    if (col < 0) {
      let nearest = Infinity;
      headers.forEach((header, index) => {
        const box = header.getBoundingClientRect();
        const distance = Math.min(Math.abs(x - box.left), Math.abs(x - box.right));
        if (distance < nearest) {
          nearest = distance;
          col = index;
        }
      });
    }
    let visibleRow = Array.from(rows).findIndex((row) => {
      const box = row.getBoundingClientRect();
      return y >= box.top && y <= box.bottom;
    });
    if (visibleRow < 0) {
      let nearest = Infinity;
      rows.forEach((row, index) => {
        const box = row.getBoundingClientRect();
        const distance = Math.min(Math.abs(y - box.top), Math.abs(y - box.bottom));
        if (distance < nearest) {
          nearest = distance;
          visibleRow = index;
        }
      });
    }
    const current = selectionRef.current;
    if (!current || col < 0 || visibleRow < 0) return;
    if (current.focus.col === col && current.focus.visibleRow === visibleRow) return;
    const range = { anchor: current.anchor, focus: { visibleRow, col } };
    selectionRef.current = range;
    setSelection(range);
  };
  const keyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget) return;
    if (readOnlyRef.current && !((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'c')) return;
    if (event.key === 'Backspace' || event.key === 'Delete') {
      const range = selectionRef.current;
      if (!range) return;
      event.preventDefault();
      clearSelection(range);
      return;
    }
    if (!(event.metaKey || event.ctrlKey)) return;
    const shortcut = event.key.toLowerCase();
    if (shortcut !== 'c' && shortcut !== 'v' && shortcut !== 'z') return;
    if (shortcut === 'z') {
      if (event.shiftKey) return;
      event.preventDefault();
      void undo();
      return;
    }
    const range = selectionRef.current;
    if (!range) return;
    event.preventDefault();
    if (shortcut === 'c') {
      void copySelection(range);
      return;
    }
    void context.ui.request<string>('paste').then((clipboard) => {
      if (alive.current && typeof clipboard === 'string') pasteCells(clipboard);
    }).catch((problem) => { if (alive.current) context.notify.error((problem as Error).message); });
  };
  useEffect(() => {
    const copyEvent = (event: ClipboardEvent) => {
      if (document.activeElement !== gridRef.current) return;
      const range = selectionRef.current;
      if (!range) return;
      const content = selectionContent(range);
      if (!content) return;
      event.preventDefault();
      event.clipboardData?.setData('text/plain', content.text);
      void copySelection(range);
    };
    const pasteEvent = (event: ClipboardEvent) => {
      if (document.activeElement !== gridRef.current) return;
      const range = selectionRef.current;
      if (!range) return;
      event.preventDefault();
      const clipboard = event.clipboardData?.getData('text/plain') ?? '';
      if (clipboard !== '') {
        pasteCells(clipboard);
        return;
      }
      void context.ui.request<string>('paste').then((value) => {
        if (alive.current && typeof value === 'string' && value !== '') pasteCells(value);
      }).catch((problem) => { if (alive.current) context.notify.error((problem as Error).message); });
    };
    document.addEventListener('copy', copyEvent);
    document.addEventListener('paste', pasteEvent);
    return () => {
      document.removeEventListener('copy', copyEvent);
      document.removeEventListener('paste', pasteEvent);
    };
  });
  const filtering = Boolean(search.trim()) || columnFilters.some((filter) => isCsvFilterActive(filter.value as string));
  const guideCol = resizingCol ?? hoverResizeCol;
  const widthLimit = maxColumnWidth > 0 ? maxColumnWidth : Number.POSITIVE_INFINITY;
  const selectionBounds = selection ? {
    visibleRowStart: Math.min(selection.anchor.visibleRow, selection.focus.visibleRow),
    visibleRowEnd: Math.max(selection.anchor.visibleRow, selection.focus.visibleRow),
    colStart: Math.min(selection.anchor.col, selection.focus.col),
    colEnd: Math.max(selection.anchor.col, selection.focus.col),
  } : null;
  const openMenu = (target: { kind: 'row'; fileRow: number } | { kind: 'column'; col: number } | { kind: 'corner' }, x: number, y: number) => {
    if (readOnlyRef.current) return;
    setOpenFilter(null);
    setMenu({ ...target, x: Math.max(4, Math.min(x, window.innerWidth - 150)), y: Math.max(4, Math.min(y, window.innerHeight - 140)) });
  };
  const openColumnFilter = (col: number, target: Element) => {
    if (openFilter?.col === col) {
      focusGrid();
      setOpenFilter(null);
      return;
    }
    const rect = target.getBoundingClientRect();
    setOpenFilter({
      col,
      x: Math.max(8, Math.min(rect.left, window.innerWidth - 280)),
      y: Math.max(8, Math.min(rect.bottom + 6, window.innerHeight - 260)),
    });
  };

  const status = (saving || copiedCount !== null) ? <div className="preview-csv-status" aria-live="polite">
    <span className={`preview-csv-count${copiedCount !== null ? ' preview-csv-count-copied' : ''}`}>
      {saving ? '保存中…' : `已复制 ${copiedCount} 个单元格`}
    </span>
  </div> : null;
  const menuView = menu && <div className="preview-csv-menu" role="menu" style={{ left: menu.x, top: menu.y }}
    onPointerDown={(event) => event.stopPropagation()} onContextMenu={(event) => event.preventDefault()}>
    {menu.kind === 'corner' ? <>
      <button className="preview-csv-menu-item" type="button" role="menuitem" disabled={saving}
        onClick={() => { addRow(); setMenu(null); }}>新增行</button>
      <button className="preview-csv-menu-item" type="button" role="menuitem" disabled={saving}
        onClick={() => { addColumn(); setMenu(null); }}>新增列</button>
    </> : menu.kind === 'row' ? <>
      <button className="preview-csv-menu-item" type="button" role="menuitem" disabled={saving}
        onClick={() => { insertRow(menu.fileRow, -1); focusGrid(); setMenu(null); }}>向上插入一行</button>
      <button className="preview-csv-menu-item" type="button" role="menuitem" disabled={saving}
        onClick={() => { insertRow(menu.fileRow, 1); focusGrid(); setMenu(null); }}>向下插入一行</button>
      <div className="preview-csv-menu-sep" role="separator" />
      <button className="preview-csv-menu-item preview-csv-menu-danger" type="button" role="menuitem" disabled={saving}
        onClick={() => { removeRow(menu.fileRow); focusGrid(); setMenu(null); }}>删除行</button>
    </> : <>
      <button className="preview-csv-menu-item" type="button" role="menuitem" disabled={saving}
        onClick={() => { insertColumn(menu.col, -1); focusGrid(); setMenu(null); }}>左侧插入列</button>
      <button className="preview-csv-menu-item" type="button" role="menuitem" disabled={saving}
        onClick={() => { insertColumn(menu.col, 1); focusGrid(); setMenu(null); }}>右侧插入列</button>
      <div className="preview-csv-menu-sep" role="separator" />
      <button className="preview-csv-menu-item preview-csv-menu-danger" type="button" role="menuitem"
        disabled={saving || columnsCount <= 1} onClick={() => { removeColumn(menu.col); focusGrid(); setMenu(null); }}>删除列</button>
    </>}
  </div>;

  return <div className="preview-csv" ref={gridRef} tabIndex={-1} onKeyDown={keyDown}>
    {status}
    <ResizablePage pageClassName="preview-csv-page" onScroll={() => { focusGridAfterOverlay(); setMenu(null); setOpenFilter(null); }}>
      {doc.rows.length === 0 ? <div className="preview-csv-empty">
        <span className="preview-csv-grip preview-csv-grip-row preview-csv-grip-empty" role="button" aria-label="新增行或列"
          title="右键新增行或列"
          onMouseDown={(event) => event.stopPropagation()}
          onContextMenu={(event) => {
            event.preventDefault();
            event.stopPropagation();
            openMenu({ kind: 'corner' }, event.clientX, event.clientY);
          }}>
          <i /><i /><i />
        </span>
        <span>空 CSV</span>
        <span className="preview-csv-empty-actions">
          <button className="preview-csv-empty-action" type="button" disabled={saving} onClick={addRow}>新增行</button>
          <button className="preview-csv-empty-action" type="button" disabled={saving} onClick={addColumn}>新增列</button>
        </span>
      </div> : <>
      <div className="preview-csv-viewport" ref={viewportRef}>
      <div className="preview-csv-top-gutter" aria-hidden="true" />
      <table ref={tableElementRef}>
        <thead>
          {table.getHeaderGroups().map((group) => <tr key={group.id}>
            {group.headers.map((header) => {
              const col = Number(header.column.id.slice(4));
              const name = String(header.column.columnDef.header ?? `列 ${col + 1}`);
              const width = columnWidths[col];
              const widthStyle = width === undefined
                ? (Number.isFinite(widthLimit) ? { maxWidth: widthLimit } : undefined)
                : { width: Math.min(width, widthLimit), maxWidth: Math.min(width, widthLimit) };
              const dragging = drag?.axis === 'column' && drag.col === col;
              const colDropSide = drop?.axis === 'column' && drop.col === col ? drop.side : undefined;
              const editingHeader = editing?.fileRow === 0 && editing.col === col;
              const classes = `${editingHeader ? ' preview-csv-editing-cell' : ''}${dragging ? ' preview-csv-dragging' : ''}${colDropSide ? ` preview-csv-col-drop-${colDropSide}` : ''}${guideCol === col ? ' preview-csv-resize-guide' : ''}${col === columnsCount - 1 ? ' preview-csv-col-last' : ''}`.trim();
              return <th key={header.id} className={classes || undefined} style={widthStyle}
                onDragOver={(event) => columnDragOver(event, col)} onDrop={(event) => dropColumn(event, col)}
                onContextMenu={(event) => {
                  event.preventDefault();
                  openMenu({ kind: 'column', col }, event.clientX, event.clientY);
                }}
                onDoubleClick={(event) => {
                  if ((event.target as HTMLElement).closest('button, .preview-csv-editor, .preview-csv-grip, .preview-csv-col-resizer')) return;
                  startEdit(0, col, doc.rows[0]?.[col] ?? '');
                }}>
                {col === 0 && <span className="preview-csv-grip preview-csv-grip-row preview-csv-grip-first-row"
                  role="button" aria-label="新增行或列" title="右键新增行或列"
                  onMouseDown={(event) => event.stopPropagation()}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    openMenu({ kind: 'corner' }, event.clientX, event.clientY);
                  }}>
                  <i /><i /><i />
                </span>}
                <div className="preview-csv-col-head">
                  {editingHeader
                    ? <CsvCellEditor header initial={editing.value} onCommit={commitEdit} onCancel={cancelEdit} />
                    : <span className="preview-csv-col-name" title={name}>{name}</span>}
                  <button className={`preview-csv-filter-btn${isCsvFilterActive(getColumnFilter(col)) ? ' preview-csv-filter-btn-active' : ''}${openFilter?.col === col ? ' preview-csv-filter-btn-open' : ''}`}
                    type="button" data-csv-filter={col} aria-label={`过滤列 ${name}`} aria-expanded={openFilter?.col === col}
                    title={isCsvFilterActive(getColumnFilter(col)) ? '过滤该列（已启用）' : '过滤该列'}
                    onClick={(event) => openColumnFilter(col, event.currentTarget)}>
                    <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2 3h12l-4.5 5v4.5l-3 1V8z" /></svg>
                  </button>
                </div>
                <span className={`preview-csv-grip preview-csv-grip-col${saving ? ' preview-csv-grip-disabled' : ''}`} draggable={!saving}
                  role="button" aria-label={`拖动列 ${name}`} aria-disabled={saving}
                  title={saving ? '保存中' : '拖动以移动该列'}
                  onDragStart={(event) => startDrag(event, { axis: 'column', col })} onDragEnd={endDrag}>
                  <i /><i /><i />
                </span>
                <span className="preview-csv-col-resizer" role="separator" aria-label={`调整列 ${name} 宽度`} aria-orientation="vertical"
                  onPointerEnter={() => setHoverResizeCol(col)} onPointerLeave={() => setHoverResizeCol(null)}
                  onPointerDown={(event) => startResize(event, col)} onPointerMove={moveResize}
                  onPointerUp={endResize} onPointerCancel={endResize} onLostPointerCapture={endResize}
                  onDoubleClick={() => resetColumnWidth(col)} />
              </th>;
            })}
          </tr>)}
        </thead>
        <tbody>
          {table.getRowModel().rows.map((row, visibleRow) => {
            const fileRow = row.original.fileRow;
            const dragging = drag?.axis === 'row' && drag.fileRow === fileRow;
            const dropSide = drop?.axis === 'row' && drop.fileRow === fileRow ? drop.side : undefined;
            const classes = `${dragging ? ' preview-csv-dragging' : ''}${dropSide ? ` preview-csv-drop-${dropSide}` : ''}`.trim();
            return <tr key={row.id} className={classes || undefined}
              onDragOver={(event) => rowDragOver(event, fileRow)} onDrop={(event) => dropRow(event, fileRow)}
              onContextMenu={(event) => {
                event.preventDefault();
                openMenu({ kind: 'row', fileRow }, event.clientX, event.clientY);
              }}>
              {row.getAllCells().map((cell) => {
                const col = Number(cell.column.id.slice(4));
                const value = String(cell.getValue() ?? '');
                const width = columnWidths[col];
                const widthStyle = width === undefined
                  ? (Number.isFinite(widthLimit) ? { maxWidth: widthLimit } : undefined)
                  : { width: Math.min(width, widthLimit), maxWidth: Math.min(width, widthLimit) };
                const isEditing = editing?.fileRow === fileRow && editing.col === col;
                const selected = selectionBounds !== null
                  && visibleRow >= selectionBounds.visibleRowStart && visibleRow <= selectionBounds.visibleRowEnd
                  && col >= selectionBounds.colStart && col <= selectionBounds.colEnd;
                const selTop = selected && selectionBounds !== null && visibleRow === selectionBounds.visibleRowStart;
                const selBottom = selected && selectionBounds !== null && visibleRow === selectionBounds.visibleRowEnd;
                const selLeft = selected && selectionBounds !== null && col === selectionBounds.colStart;
                const selRight = selected && selectionBounds !== null && col === selectionBounds.colEnd;
                const colDropSide = drop?.axis === 'column' && drop.col === col ? drop.side : undefined;
                const className = [
                  'preview-csv-cell',
                  isEditing ? 'preview-csv-editing-cell' : '',
                  selected ? 'preview-csv-selected' : '',
                  selTop ? 'preview-csv-sel-top' : '',
                  selBottom ? 'preview-csv-sel-bottom' : '',
                  selLeft ? 'preview-csv-sel-left' : '',
                  selRight ? 'preview-csv-sel-right' : '',
                  colDropSide ? `preview-csv-col-drop-${colDropSide}` : '',
                  selected && copiedCount !== null ? 'preview-csv-copied' : '',
                  guideCol === col ? 'preview-csv-resize-guide' : '',
                  col === columnsCount - 1 ? 'preview-csv-col-last' : '',
                ].filter(Boolean).join(' ');
                return <td key={cell.id} className={className} style={widthStyle}
                  title={value ? `${value}\n点击或拖动选择，双击编辑` : '点击或拖动选择，双击编辑'}
                  onMouseDown={(event) => {
                    if ((event.target as HTMLElement).closest('.preview-csv-editor, .preview-csv-col-resizer')) return;
                    if (event.button !== 0) return;
                    event.preventDefault();
                    gridRef.current?.focus({ preventScroll: true });
                    const point = { visibleRow, col };
                    const range = { anchor: point, focus: point };
                    selectingRef.current = true;
                    selectPointer.current = null;
                    selectionRef.current = range;
                    setCopiedCount(null);
                    setSelection(range);
                    if (selectionFrame.current === undefined) {
                      const step = () => {
                        if (!selectingRef.current) {
                          selectionFrame.current = undefined;
                          return;
                        }
                        extendSelection();
                        selectionFrame.current = requestAnimationFrame(step);
                      };
                      selectionFrame.current = requestAnimationFrame(step);
                    }
                  }}
                  onMouseEnter={() => {
                    if (!selectingRef.current) return;
                    const current = selectionRef.current;
                    if (!current || (current.focus.visibleRow === visibleRow && current.focus.col === col)) return;
                    const range = { anchor: current.anchor, focus: { visibleRow, col } };
                    selectionRef.current = range;
                    setSelection(range);
                  }}
                  onDoubleClick={(event) => {
                    if ((event.target as HTMLElement).closest('.preview-csv-editor, .preview-csv-grip, .preview-csv-col-resizer')) return;
                    startEdit(fileRow, col, value);
                  }}>
                  {col === 0 && editing === null && <span className={`preview-csv-grip preview-csv-grip-row${saving || filtering ? ' preview-csv-grip-disabled' : ''}`}
                    draggable={!saving && !filtering} role="button" aria-label={`拖动行 ${fileRow - dataStart + 1}`}
                    aria-disabled={saving || filtering}
                    title={saving ? '保存中' : filtering ? '清除过滤后可拖动该行' : '拖动以移动该行'}
                    onMouseDown={(event) => event.stopPropagation()}
                    onDragStart={(event) => startDrag(event, { axis: 'row', fileRow })} onDragEnd={endDrag}>
                    <i /><i /><i />
                  </span>}
                  {isEditing
                    ? <CsvCellEditor initial={editing.value} onCommit={commitEdit} onCancel={cancelEdit} />
                    : <span className="preview-csv-cell-text">{value}</span>}
                  <span className="preview-csv-col-resizer" aria-hidden="true"
                    onPointerEnter={() => setHoverResizeCol(col)} onPointerLeave={() => setHoverResizeCol(null)}
                    onPointerDown={(event) => startResize(event, col)} onPointerMove={moveResize}
                    onPointerUp={endResize} onPointerCancel={endResize} onLostPointerCapture={endResize}
                    onDoubleClick={() => resetColumnWidth(col)} />
                </td>;
              })}
            </tr>;
          })}
        </tbody>
      </table>
      </div>
      {horizontalRange > 0 && <div className="preview-csv-hscroll" ref={hscrollRef}
        onScroll={(event) => {
          if (resizeRef.current) return;
          const pan = event.currentTarget.scrollLeft;
          if (Math.abs(pan - panRef.current) <= 0.5) return;
          panRef.current = pan;
          if (tableElementRef.current) tableElementRef.current.style.marginLeft = pan === 0 ? '' : `-${pan}px`;
        }}>
        <div style={{ width: tableWidth }} />
      </div>}
      {table.getRowModel().rows.length === 0 && <div className="preview-csv-empty-state">
        <span>{data.length === 0 ? '没有数据行' : '没有匹配的行'}</span>
        {data.length === 0 && <span className="preview-csv-empty-actions">
          <button className="preview-csv-empty-action" type="button" disabled={saving} onClick={addRow}>新增行</button>
          <button className="preview-csv-empty-action" type="button" disabled={saving} onClick={addColumn}>新增列</button>
        </span>}
      </div>}
      </>}
    </ResizablePage>
    {menuView}
    {doc.rows.length > 0 && openFilter && <div className="preview-csv-filter-popover" data-csv-filter={openFilter.col} style={{ left: openFilter.x, top: openFilter.y }}>
      <CsvFilterField label={headers[openFilter.col] ?? `列 ${openFilter.col + 1}`} value={getColumnFilter(openFilter.col)}
        options={columnOptions[openFilter.col] ?? []} onChange={(value) => setColumnFilter(openFilter.col, value)}
        onDone={() => { focusGrid(); setOpenFilter(null); }} />
      <div className="preview-csv-filter-foot">
        <button className="preview-csv-filter-action" type="button" disabled={!isCsvFilterActive(getColumnFilter(openFilter.col))}
          onClick={() => setColumnFilter(openFilter.col, '')}>清除</button>
        <button className="preview-csv-filter-action" type="button" onClick={() => { focusGrid(); setOpenFilter(null); }}>完成</button>
      </div>
    </div>}
  </div>;
}

// A changed picture is decoded before it replaces the one on screen, so the old picture stays up until the decode attempt settles.
function ImagePage({ src, alt }: { src: string; alt: string }) {
  const [shown, setShown] = useState(src);
  useEffect(() => {
    if (src === shown) return;
    let live = true;
    const image = new Image();
    image.src = src;
    const show = () => { if (live) setShown(src); };
    image.decode().then(show).catch((error: Error) => {
      // The img element still loads the source itself; swap so its own load state replaces the stale picture.
      context.log.warn(`Preview decode: ${error.message}`);
      show();
    });
    return () => { live = false; };
  }, [src, shown]);
  return <img src={shown} alt={alt} />;
}

// A page of Markdown fills the tab from its left edge, and the divider on the page's right narrows it when moved. A link
// in it asks the tab where it goes; fragment links stay in the page, and other clicks do nothing here.
function MarkdownPage({ text, onLink }: { text: string; onLink: LinkClick }) {
  return <ResizablePage pageClassName="preview-markdown" pageTag="article">
    <Markdown remarkPlugins={[remarkGfm]} skipHtml
      urlTransform={(url) => /^(?:(?:cgi|file):\/\/|data:image\/)/i.test(url) ? url : defaultUrlTransform(url)}
      components={{ a: ({ href, children }) => <a href={href} onClick={(event) => {
      if (!href) {
        event.preventDefault();
        return;
      }
      if (href.startsWith('#')) return;
      event.preventDefault();
      onLink(href);
    }}>{children}</a> }}>{text}</Markdown>
  </ResizablePage>;
}

type ScrollPosition = { x: number; y: number };
const scrollMessage = '__wangcaiPreviewScroll';
const updateMessage = '__wangcaiPreviewUpdate';
const readyMessage = '__wangcaiPreviewReady';
const openMessage = '__wangcaiPreviewOpen';
const clickMessage = '__wangcaiPreviewClick';
// Core's preview shell handles links on a freshly loaded document, but an in-place update replaces its listener.
// The tracker intercepts links itself, waiting for the event dispatch so a page handler that cancels the click wins.
const linkTracker = (token: string) => `(() => {
  globalThis.__wangcaiLinkTracker = true;
  const report = (href) => window.parent.postMessage({ ${JSON.stringify(openMessage)}: href, ${JSON.stringify(clickMessage)}: ${JSON.stringify(token)} }, '*');
  const actionFor = (href) => {
    if (/^(?:cgi|file):\\/\\//i.test(href)) return href;
    let address;
    try { address = new URL(href, document.baseURI); } catch { return null; }
    if (address.protocol === 'http:' || address.protocol === 'https:') return address.href;
    return null;
  };
  addEventListener('click', (event) => {
    if (!event.isTrusted || event.defaultPrevented || event.button !== 0) return;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const pathNodes = typeof event.composedPath === 'function' ? event.composedPath() : [event.target, document, window];
    const anchor = pathNodes.find((item) => item && /^(a|area)$/i.test(item.tagName ?? ''));
    if (!anchor) return;
    const raw = anchor.getAttribute('href') ?? anchor.getAttributeNS('http://www.w3.org/1999/xlink', 'href');
    if (raw === null) return;
    const href = raw.trim();
    if (!href || href.startsWith('#') || /^javascript:/i.test(href)) return;
    if (anchor.hasAttribute && anchor.hasAttribute('download')) return;
    // Patching event hooks is best-effort; frozen hooks keep their normal behavior.
    const originalPrevent = event.preventDefault.bind(event);
    let pagePrevented = false;
    let guardPrevented = false;
    let finished = false;
    let stopped = false;
    const restore = [];
    const finish = (afterStop) => {
      if (finished) return;
      finished = true;
      removeEventListener('click', onBubble, false);
      for (const undo of restore) undo();
      if (pagePrevented) return;
      if (!afterStop && event.defaultPrevented && !guardPrevented) return;
      if (!guardPrevented) {
        guardPrevented = true;
        originalPrevent();
      }
      queueMicrotask(() => {
        if (pagePrevented) return;
        const hrefToOpen = actionFor(href);
        if (hrefToOpen) report(hrefToOpen);
      });
    };
    const stop = () => {
      if (stopped || finished) return;
      stopped = true;
      if (!event.defaultPrevented) {
        guardPrevented = true;
        originalPrevent();
      } else pagePrevented = true;
      queueMicrotask(() => finish(true));
    };
    const onBubble = (currentEvent) => {
      if (currentEvent === event) finish(false);
    };
    addEventListener('click', onBubble, false);
    try {
      event.preventDefault = function () {
        pagePrevented = true;
        return originalPrevent();
      };
    } catch {}
    try {
      const descriptor = Object.getOwnPropertyDescriptor(Event.prototype, 'returnValue');
      if (descriptor && descriptor.get && descriptor.set) {
        Object.defineProperty(event, 'returnValue', {
          configurable: true,
          get() { return descriptor.get.call(this); },
          set(value) { if (!value) pagePrevented = true; descriptor.set.call(this, value); },
        });
      }
    } catch {}
    const originalStop = event.stopPropagation.bind(event);
    const originalStopImmediate = event.stopImmediatePropagation.bind(event);
    try {
      event.stopPropagation = function () { originalStop(); stop(); };
    } catch {}
    try {
      event.stopImmediatePropagation = function () { originalStopImmediate(); stop(); };
    } catch {}
    try {
      const descriptor = Object.getOwnPropertyDescriptor(Event.prototype, 'cancelBubble');
      if (descriptor && descriptor.get && descriptor.set) {
        Object.defineProperty(event, 'cancelBubble', {
          configurable: true,
          get() { return descriptor.get.call(this); },
          set(value) { if (value) { event.stopPropagation(); return; } descriptor.set.call(this, value); },
        });
      }
    } catch {}
    for (const node of pathNodes) {
      if (!node) continue;
      let handler;
      try { handler = node.onclick; } catch { continue; }
      if (typeof handler !== 'function' || handler.__wangcaiGuard) continue;
      const wrapped = function (wrappedEvent) {
        const result = handler.call(this, wrappedEvent);
        if (result === false) pagePrevented = true;
        return result;
      };
      try {
        Object.defineProperty(wrapped, '__wangcaiGuard', { value: true });
        node.onclick = wrapped;
        restore.push(() => {
          try { if (node.onclick === wrapped) node.onclick = handler; } catch {}
        });
      } catch {}
    }
    if (event.cancelBubble) stop();
  }, true);
})();`;
// Reports the page's scroll position, keeps the preview shell's base font, and replaces the same frame's document when
// the watched file changes.
const pageTracker = ({ x, y }: ScrollPosition, token: string) => `<script>(() => {
  const base = () => document.querySelector('style[data-wangcai-base]')
    ?? (document.head?.firstElementChild?.tagName === 'STYLE' ? document.head.firstElementChild : null);
  const report = () => window.parent.postMessage({ ${JSON.stringify(scrollMessage)}: { x: window.scrollX, y: window.scrollY } }, '*');
  window.addEventListener('scroll', report, { passive: true });
  const idle = new WeakMap();
  document.addEventListener('scroll', (event) => {
    const target = event.target instanceof Element ? event.target : document.documentElement;
    target.setAttribute('data-scrolling', '');
    clearTimeout(idle.get(target));
    idle.set(target, setTimeout(() => target.removeAttribute('data-scrolling'), 5000));
  }, { capture: true, passive: true });
  ${linkTracker(token)}
  window.addEventListener('message', (event) => {
    const next = event.source === window.parent && event.data && event.data[${JSON.stringify(updateMessage)}];
    if (!next) return;
    const css = base()?.textContent;
    document.open();
    document.write(next);
    document.close();
    if (!css || !document.head) return;
    const style = document.createElement('style');
    style.setAttribute('data-wangcai-base', '');
    style.textContent = css;
    document.head.prepend(style);
  });
  requestAnimationFrame(() => {
    window.scrollTo({ left: ${x}, top: ${y}, behavior: 'instant' });
    report();
    requestAnimationFrame(() => {
      base()?.setAttribute('data-wangcai-base', '');
      window.parent.postMessage({ ${JSON.stringify(readyMessage)}: true }, '*');
    });
  });
  document.currentScript?.remove();
})();</script>`;

// Put the tracker after the doctype and leading comments, before any tag or script the parser could run.
const insertTracker = (html: string, tracker: string) => {
  const at = htmlPrologueEnd(html);
  return `${html.slice(0, at)}${tracker}${html.slice(at)}`;
};

// The document asks for its content once, when it loads; the listener goes in before the frame loads, which is when
// the document asks for what to show.
function HtmlFrame({ text, version, onLink }: { text: string; version: number; onLink: LinkClick }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const onLinkRef = useRef(onLink);
  const token = useRef(crypto.randomUUID());
  const scroll = useRef<ScrollPosition>({ x: 0, y: 0 });
  const latest = useRef(text);
  const latestVersion = useRef(version);
  const sent = useRef<string | null>(null);
  const sentVersion = useRef(-1);
  const shell = useRef(false);
  const ready = useRef(false);
  const readyEver = useRef(false);
  const untracked = useRef(false);
  const fallback = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [generation, setGeneration] = useState(0);

  const arm = () => {
    clearTimeout(fallback.current);
    // A page whose CSP blocks the tracker never reports ready; its frame can still be reloaded with the new text.
    fallback.current = setTimeout(() => {
      if (ready.current) return;
      if (!readyEver.current && sent.current === latest.current && sentVersion.current === latestVersion.current) {
        untracked.current = true;
        return;
      }
      setGeneration((value) => value + 1);
    }, 1000);
  };
  const sync = () => {
    const target = frame.current?.contentWindow;
    if (!target || !shell.current) return;
    if (untracked.current) { untracked.current = false; setGeneration((value) => value + 1); return; }
    if (!ready.current) return;
    const next = latest.current;
    const nextVersion = latestVersion.current;
    if (sent.current === next && sentVersion.current === nextVersion) return;
    sent.current = next;
    sentVersion.current = nextVersion;
    ready.current = false;
    arm();
    target.postMessage({ [updateMessage]: insertTracker(next, pageTracker(scroll.current, token.current)) }, '*');
  };

  useLayoutEffect(() => {
    onLinkRef.current = onLink;
  });
  useLayoutEffect(() => {
    latest.current = text;
    latestVersion.current = version;
    sync();
  }, [text, version]);
  useLayoutEffect(() => {
    shell.current = false;
    ready.current = false;
    readyEver.current = false;
    untracked.current = false;
    sent.current = null;
    sentVersion.current = -1;
    clearTimeout(fallback.current);
  }, [generation]);
  useLayoutEffect(() => {
    const deliver = (event: MessageEvent) => {
      const target = frame.current?.contentWindow;
      if (!target || event.source !== target) return;
      if (event.data === preview.message) {
        if (shell.current) return;
        shell.current = true;
        ready.current = false;
        const next = latest.current;
        sent.current = next;
        sentVersion.current = latestVersion.current;
        arm();
        target.postMessage(insertTracker(next, pageTracker(scroll.current, token.current)), '*');
        return;
      }
      if (event.data?.[readyMessage]) {
        clearTimeout(fallback.current);
        ready.current = true;
        readyEver.current = true;
        untracked.current = false;
        sync();
        return;
      }
      const href = event.data?.[openMessage];
      const clicked = event.data?.[clickMessage] === token.current && navigator.userActivation.isActive;
      if (typeof href === 'string' && clicked && /^https?:/i.test(href)) {
        void context.host.open(href).catch((error: Error) => context.notify.error(error.message));
        return;
      }
      if (typeof href === 'string' && clicked && (
        /^(?:cgi|file):\/\//i.test(href)
        || (!/^[a-z][a-z0-9+.-]*:/i.test(href) && !href.startsWith('//'))
      )) {
        onLinkRef.current(href);
        return;
      }
      const at = event.data?.[scrollMessage] as ScrollPosition | undefined;
      if (at && typeof at.x === 'number' && typeof at.y === 'number') scroll.current = at;
    };
    addEventListener('message', deliver);
    return () => {
      removeEventListener('message', deliver);
      clearTimeout(fallback.current);
    };
  }, []);
  return <iframe key={generation} className="preview-frame" ref={frame} title="HTML 预览" sandbox="allow-scripts" src={preview.url} />;
}

export function mount(_container: HTMLElement, ui: UiContext) {
  context = ui;
  font = ui.host.config.font;
  preview = ui.host.preview;
  const offWorkspace = ui.global.subscribe<WorkspaceActive | null>('workspace:active', (value) => {
    activeWorkspaceId = value?.workspaceId;
    activeMachine = value?.machine;
    const key = activeWorkspaceId ?? '';
    const unassigned = tabs.get('');
    if (activeWorkspaceId !== undefined && unassigned) {
      // Core moves an unscoped tab into the first selected workspace.
      tabs.delete(unassigned.key);
      unassigned.key = key;
      tabs.set(key, unassigned);
    }
    // A file waits for the tab of the workspace it was sent from: once that workspace is left behind, it is stale.
    for (const pending of waiting.keys()) if (pending !== key) waiting.delete(pending);
  });
  void ui.global.publish('workspace:query', null)
    .catch((error: Error) => context.notify.error(error.message));
  const offOpen = ui.window.subscribe<FileClick>('preview:open', receive);
  const offClick = ui.window.subscribe<UriClick | FileClick | { type?: string }>('onclick', (click) => {
    if (click.type === 'cgi') void receiveUri(click as UriClick);
  });
  const offChanged = ui.ui.subscribe<string>('changed', (holder) => {
    for (const tab of tabs.values()) {
      const current = tab.visit;
      if (current?.holder === holder) {
        scheduleRefresh(tab, current, Boolean(current.file.command) || kindOf(current.file.path) === 'html');
        break;
      }
    }
  });
  const offStatusQuery = ui.ui.subscribe<{ nonce?: unknown; workspaceId?: unknown }>('status-query', ({ nonce, workspaceId } = {}) => {
    if (typeof nonce !== 'number') return;
    const asked = typeof workspaceId === 'string' ? workspaceId : undefined;
    if (asked !== undefined && activeWorkspaceId !== asked) return;
    const tab = tabs.get(asked ?? activeWorkspaceId ?? '');
    const file = tab && tab.index >= 0 ? tab.history[tab.index] : undefined;
    if (!file) return;
    void ui.ui.request('status-reply', { nonce, file }).catch((error: Error) => {
      context.log.warn(`Preview status reply: ${error.message}`);
    });
  });
  return () => { offWorkspace(); offOpen(); offClick(); offChanged(); offStatusQuery(); waiting.clear(); };
}
