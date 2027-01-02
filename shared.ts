import type { FileClick } from '@lengmoxxl/sdk';
export type { FileClick } from '@lengmoxxl/sdk';

// A content link click published on the window `onclick` bus; its type is the link's scheme.
export interface UriClick {
  type: 'cgi';
  uri: string;
  machine: FileClick['machine'];
  workspaceId?: string;
  cwd?: string;
}

// The font the text of a previewed file is drawn in, which main.ts declares the schema for.
export type Font = { family: string; size: number };

// What this plugin says about a file it has no view for, in the page and in the answer to reading one.
export const noPreview = '这种文件没有预览';
// A file is read a piece at a time, each piece the output of one command: the node reads a whole file only up to 16 MiB,
// and takes a command's output only up to 8 MiB.
export const pieceSize = 4 * 1024 * 1024;

// The identity of a machine: the id, plus the host that tells two machines with one id apart.
export const machineKey = (machine: FileClick['machine']) => JSON.stringify([machine.id, machine.host ?? '']);

const htmlEntities: Record<string, string> = {
  amp: '&', AMP: '&', lt: '<', LT: '<', gt: '>', GT: '>', quot: '"', QUOT: '"', apos: "'",
  colon: ':', Colon: '\u2237', sol: '/', bsol: '\\', period: '.', comma: ',', semi: ';', quest: '?',
  num: '#', percnt: '%', equals: '=', excl: '!', commat: '@', lpar: '(', rpar: ')', ast: '*',
  plus: '+', dollar: '$', lowbar: '_', hyphen: '\u2010', dash: '\u2010', nbsp: '\u00a0',
  Tab: '\t', NewLine: '\n',
};
export const unescapeHtml = (text: string) => text.replace(
  /&(?:#[xX]([0-9a-fA-F]+);?|#(\d+);?|([a-zA-Z][a-zA-Z0-9]+);)/g,
  (entity, hex: string | undefined, dec: string | undefined, named: string | undefined) => {
    const valid = (code: number) => Number.isSafeInteger(code) && code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff);
    if (hex !== undefined) {
      const code = Number.parseInt(hex, 16);
      return valid(code) ? String.fromCodePoint(code) : entity;
    }
    if (dec !== undefined) {
      const code = Number(dec);
      return valid(code) ? String.fromCodePoint(code) : entity;
    }
    return Object.prototype.hasOwnProperty.call(htmlEntities, named!) ? htmlEntities[named!]! : entity;
  },
);

// A CGI page gets its own virtual host, so a path from the root of that host and a relative path in the page
// both reach the same remote file. A workspace path starting with /@ is escaped so it cannot collide with the
// gateway's own prefix.
export const gatewayAbsPrefix = '/@abs';
export const gatewayGlobalPrefix = '/@global';
export const gatewayGlobalPath = (path: string) => `${gatewayGlobalPrefix}${path}`;
export const gatewayPath = (root: string, path: string) => {
  const base = root === '/' ? '/' : root.replace(/\/+$/, '');
  if (base === '/' ? path.startsWith('/') : path === base || path.startsWith(`${base}/`)) {
    const relative = base === '/' ? path : path.slice(base.length) || '/';
    return relative.startsWith('/@') ? `/@${relative.slice(1)}` : relative;
  }
  return gatewayGlobalPath(path);
};
export const encodeGatewayPath = (path: string) => path.split('/').map((part) => encodeURIComponent(part).replace(/'/g, '%27')).join('/');
export const gatewayUrlPath = (root: string, path: string, global = false) => {
  const urlPath = global ? gatewayGlobalPath(path) : gatewayPath(root, path);
  return urlPath === gatewayGlobalPrefix || urlPath.startsWith(`${gatewayGlobalPrefix}/`)
    ? `${gatewayGlobalPrefix}${encodeGatewayPath(urlPath.slice(gatewayGlobalPrefix.length))}`
    : encodeGatewayPath(urlPath);
};

// A malformed percent-escape cannot name a different path; keep the raw text as written.
export const decodePath = (path: string) => {
  try { return decodeURIComponent(path); }
  catch { return path; }
};

export const resolveInDirectory = (baseDir: string, written: string) => {
  const from = written.startsWith('/') ? '' : `${baseDir.replace(/\/$/, '')}/`;
  const steps: string[] = [];
  for (const part of `${from}${written}`.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') steps.pop();
    else steps.push(part);
  }
  return `/${steps.join('/')}`;
};

// An injected guard goes after the doctype and leading comments, before any tag or script that the parser could run.
export const htmlPrologueEnd = (html: string) => {
  let at = html.charCodeAt(0) === 0xfeff ? 1 : 0;
  while (at < html.length) {
    const whitespace = /^\s+/.exec(html.slice(at));
    if (whitespace) { at += whitespace[0].length; continue; }
    if (html.startsWith('<!--', at)) {
      const end = html.indexOf('-->', at + 4);
      if (end >= 0) { at = end + 3; continue; }
    }
    break;
  }
  const doctype = /^<!doctype\b[^>]*>/i.exec(html.slice(at));
  if (doctype) at += doctype[0].length;
  return at;
};

// An explicitly opened file outside the workspace gets a gateway root of its own, confined to a nearby ancestor
// directory instead of exposing the host root through an absolute-path prefix.
export function outsideGatewayRoot(path: string) {
  const normalized = resolveInDirectory('/', path);
  const directory = normalized.slice(0, normalized.lastIndexOf('/')) || '/';
  if (directory === '/') return normalized;
  const logicalDirectory = directory.toLowerCase().startsWith('/private/') ? directory.slice('/private'.length) : directory;
  if (logicalDirectory === '/') return normalized;
  const baseName = normalized.slice(normalized.lastIndexOf('/') + 1);
  const directoryParts = logicalDirectory.split('/').filter(Boolean);
  const tempRoot = '(?:(?:private\\/)?var\\/folders\\/[^/]+\\/[^/]+\\/t|(?:private\\/)?tmp|(?:private\\/)?var\\/tmp)';
  const userDirectory = /^\/(?:home|users)\/[^/]+$/i.test(logicalDirectory);
  if (baseName.startsWith('.') || directoryParts.length <= 1 || userDirectory
    || directoryParts.some((part) => part.startsWith('.'))
    || new RegExp(`^/${tempRoot}$`, 'i').test(directory)) return normalized;
  const parent = directory.slice(0, directory.lastIndexOf('/')) || '/';
  const tempDirectory = new RegExp(`^/${tempRoot}/[^/]+$`, 'i').test(parent);
  return tempDirectory ? parent : directory;
}

// Chromium renders these straight from a data URL.
const imageTypes: Partial<Record<string, string>> = {
  avif: 'image/avif', bmp: 'image/bmp', gif: 'image/gif', ico: 'image/x-icon',
  jpeg: 'image/jpeg', jpg: 'image/jpeg', png: 'image/png', svg: 'image/svg+xml', webp: 'image/webp',
};
export const imageMime = (path: string) => imageTypes[path.split('.').pop()?.toLowerCase() ?? ''];

// How a file is shown: a picture, Markdown, an HTML page, a CSV table, plain text, or nothing this view can read.
export type Kind = 'image' | 'markdown' | 'html' | 'csv' | 'text' | 'other';
export const kindOf = (path: string): Kind => imageMime(path) ? 'image'
  : /\.(md|markdown)$/i.test(path) ? 'markdown'
  : /\.html?$/i.test(path) ? 'html'
  : /\.csv$/i.test(path) ? 'csv'
  : 'other';
