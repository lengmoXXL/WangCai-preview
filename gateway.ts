import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { posix } from 'node:path';
import { brotliDecompressSync, gunzipSync, inflateRawSync, inflateSync } from 'node:zlib';
import type { MachineConnection, Process } from '@lengmoxxl/sdk';
import { decodePath, gatewayAbsPrefix, gatewayGlobalPrefix, gatewayUrlPath, htmlPrologueEnd, machineKey, resolveInDirectory, unescapeHtml, type FileClick } from './shared';

export type GatewaySession = {
  token: string; machine: FileClick['machine']; cwd: string; root: string; origin?: string;
  redirects?: Map<string, Array<{ status: number; expires: number }>>;
};

const sessionKey = (machine: FileClick['machine'], cwd: string, root: string, workspace?: string) =>
  JSON.stringify([machineKey(machine), cwd, root, workspace ?? '']);

export type GatewayDeps = {
  log: { warn(message: string): void };
  withConnection: <T>(machine: FileClick['machine'], run: (connection: MachineConnection) => Promise<T>) => Promise<T>;
};

const gatewayScriptExtensions = /\.(?:cgi|sh|bash|zsh|py|pl|rb|php)$/i;
const gatewayContentTypes: Record<string, string> = {
  css: 'text/css; charset=utf-8', html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8',
  js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8', json: 'application/json; charset=utf-8',
  txt: 'text/plain; charset=utf-8', svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
  gif: 'image/gif', webp: 'image/webp', ico: 'image/x-icon', bmp: 'image/bmp', avif: 'image/avif',
  woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf',
  mp4: 'video/mp4', webm: 'video/webm', mp3: 'audio/mpeg',
};

const runtimePath = '/__wangcai/runtime.js';
// Largest request body buffered for a CGI request before it is rejected.
const maxRequestBodyBytes = 15 * 1024 * 1024;
const maxHeaderBytes = 64 * 1024;
const maxStderrBytes = 64 * 1024;
const maxBufferedBytes = 64 * 1024 * 1024;
// A document frame carries the failure inside its preview page (so the frame keeps a real document and the shell does
// not log a failed resource); other callers still see the CGI error status.
const isDocumentRequest = (request: IncomingMessage) => {
  const destination = request.headers['sec-fetch-dest'];
  return destination === 'document' || destination === 'iframe' || destination === 'frame';
};
const errorStatus = (request: IncomingMessage) => isDocumentRequest(request) ? 200 : 502;

const runtimeScript = `(() => {
  const token = location.hostname.split('.')[0];
  const documentId = Date.now().toString(36) + Math.random().toString(36).slice(2);
  const redirect = Number(document.currentScript?.dataset.wangcaiRedirect || 0);
  const file = document.currentScript?.dataset.wangcaiFile || '';
  const pathInfo = document.currentScript?.dataset.wangcaiPathInfo || '';
  const send = (message) => {
    try { window.parent.postMessage({ __wangcaiCgi: { token, ...message } }, '*'); } catch {}
  };
  const path = () => location.pathname + location.search + location.hash;
  const report = (loaded = false) => send({
    kind: 'location', path: path(), document: documentId,
    ...(loaded ? { loaded: true } : {}),
    ...(redirect ? { redirect } : {}), ...(file ? { file } : {}), ...(pathInfo ? { pathInfo } : {}),
  });
  if (document.documentElement.dataset.wangcaiCgiError) {
    send({ kind: 'error', message: document.documentElement.dataset.wangcaiCgiError });
    return;
  }
  report();
  addEventListener('load', () => report(true));
  addEventListener('hashchange', report);
  addEventListener('popstate', report);
  const guardEvent = (event, type, prepare, act) => {
    if (!event.isTrusted || event.defaultPrevented) return;
    if (type === 'click' && (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)) return;
    const pathNodes = typeof event.composedPath === 'function' ? event.composedPath() : [event.target, document, window];
    const state = prepare(event, pathNodes);
    if (!state) return;
    const originalPrevent = event.preventDefault.bind(event);
    let pagePrevented = false;
    let guardPrevented = false;
    let finished = false;
    let stopped = false;
    const restore = [];
    const finish = (afterStop) => {
      if (finished) return;
      finished = true;
      removeEventListener(type, onBubble, false);
      for (const undo of restore) undo();
      if (pagePrevented) return;
      if (!afterStop && event.defaultPrevented && !guardPrevented) return;
      if (!guardPrevented) {
        guardPrevented = true;
        originalPrevent();
      }
      queueMicrotask(() => {
        if (pagePrevented) return;
        const action = act(state);
        if (action) send(action);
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
    addEventListener(type, onBubble, false);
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
    const handlerKey = 'on' + type;
    for (const node of pathNodes) {
      if (!node) continue;
      let handler;
      try { handler = node[handlerKey]; } catch { continue; }
      if (typeof handler !== 'function' || handler.__wangcaiGuard) continue;
      const wrapped = function (wrappedEvent) {
        const result = handler.call(this, wrappedEvent);
        if (result === false) pagePrevented = true;
        return result;
      };
      try {
        Object.defineProperty(wrapped, '__wangcaiGuard', { value: true });
        node[handlerKey] = wrapped;
        restore.push(() => {
          try { if (node[handlerKey] === wrapped) node[handlerKey] = handler; } catch {}
        });
      } catch {}
    }
    if (event.cancelBubble) stop();
  };
  const clickAction = (state) => {
    const raw = state.anchor.getAttribute('href') ?? state.anchor.getAttributeNS('http://www.w3.org/1999/xlink', 'href');
    if (raw === null) return null;
    const href = raw.trim();
    if (/^(?:cgi|file):\\/\\//i.test(href)) return { kind: 'open', href };
    let address;
    try { address = new URL(href, document.baseURI); } catch { return null; }
    if (address.protocol !== 'http:' && address.protocol !== 'https:') return null;
    const target = (state.anchor.getAttribute('target') || '').trim().toLowerCase();
    if ((target && target !== '_self') || address.host !== location.host) {
      return { kind: 'external', href: address.href };
    }
    return { kind: 'navigate', path: address.pathname + address.search + address.hash };
  };
  addEventListener('click', (event) => {
    guardEvent(event, 'click', (_event, pathNodes) => {
      const anchor = pathNodes.find((item) => item && /^(a|area)$/i.test(item.tagName || ''));
      if (!anchor) return undefined;
      const raw = anchor.getAttribute('href') ?? anchor.getAttributeNS('http://www.w3.org/1999/xlink', 'href');
      if (raw === null) return undefined;
      const href = raw.trim();
      if (!href || href.startsWith('#') || /^javascript:/i.test(href)) return undefined;
      if (anchor.hasAttribute('download')) return undefined;
      return { anchor };
    }, clickAction);
  }, true);
  const formAction = (form, submitter, bypassValidation) => {
    const rawMethod = (submitter?.getAttribute('formmethod') ?? form.getAttribute('method') ?? 'get').trim().toLowerCase();
    if (rawMethod === 'dialog') return { kind: 'native' };
    const method = rawMethod === 'post' ? 'post' : 'get';
    const noValidate = bypassValidation || form.noValidate || Boolean(submitter?.hasAttribute('formnovalidate'));
    if (!noValidate && typeof form.reportValidity === 'function' && !form.reportValidity()) return null;
    const fields = [];
    const data = new FormData(form, submitter || undefined);
    for (const [name, value] of data) fields.push([name, value]);
    const query = () => new URLSearchParams(fields.map(([name, value]) => [name, typeof value === 'string' ? value : value.name])).toString();
    const action = submitter?.getAttribute('formaction') ?? form.getAttribute('action') ?? '';
    let address;
    try { address = new URL(action || '', document.baseURI); } catch { return { kind: 'native' }; }
    if (address.protocol !== 'http:' && address.protocol !== 'https:') return { kind: 'native' };
    const target = (submitter?.getAttribute('formtarget') ?? form.getAttribute('target') ?? '').trim().toLowerCase();
    if (address.host !== location.host || (target && target !== '_self')) {
      if (method === 'post') return null;
      const hash = address.hash;
      address.search = query();
      address.hash = hash;
      return { kind: 'external', href: address.href };
    }
    if (method === 'post') {
      const rawEnctype = submitter?.hasAttribute('formenctype')
        ? submitter.getAttribute('formenctype') : form.getAttribute('enctype');
      const normalized = (rawEnctype || '').trim().toLowerCase();
      const enctype = normalized === 'multipart/form-data' || normalized === 'text/plain'
        ? normalized : 'application/x-www-form-urlencoded';
      return {
        kind: 'submit', method: 'post', path: address.pathname + address.search + address.hash, enctype, fields,
      };
    }
    const hash = address.hash;
    address.search = query();
    address.hash = hash;
    return { kind: 'navigate', path: address.pathname + address.search + address.hash };
  };
  addEventListener('submit', (event) => {
    guardEvent(event, 'submit', (currentEvent) => {
      const form = currentEvent.target;
      if (!(form instanceof HTMLFormElement)) return undefined;
      const submitter = currentEvent.submitter || null;
      const rawMethod = (submitter?.getAttribute('formmethod') ?? form.getAttribute('method') ?? 'get').trim().toLowerCase();
      if (rawMethod === 'dialog') return undefined;
      const action = submitter?.getAttribute('formaction') ?? form.getAttribute('action') ?? '';
      let address;
      try { address = new URL(action || '', document.baseURI); } catch { return undefined; }
      if (address.protocol !== 'http:' && address.protocol !== 'https:') return undefined;
      return { form, submitter };
    }, (state) => {
      const action = formAction(state.form, state.submitter, false);
      return action && action.kind !== 'native' ? action : null;
    });
  }, true);
  const nativeSubmit = HTMLFormElement.prototype.submit;
  HTMLFormElement.prototype.submit = function () {
    const action = formAction(this, null, true);
    if (!action) return;
    if (action.kind === 'native') {
      nativeSubmit.call(this);
      return;
    }
    send(action);
  };
})();`;

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (char) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]!
));

const decodeContentEncoding = (encoding: string, body: Buffer) => {
  const codings = encoding.split(',').map((part) => part.trim().toLowerCase()).filter((part) => part && part !== 'identity');
  const options = { maxOutputLength: maxBufferedBytes };
  let decoded = body;
  for (let at = codings.length - 1; at >= 0; at -= 1) {
    const coding = codings[at]!;
    if (coding === 'gzip' || coding === 'x-gzip') decoded = gunzipSync(decoded, options);
    else if (coding === 'deflate') {
      try { decoded = inflateSync(decoded, options); }
      catch { decoded = inflateRawSync(decoded, options); }
    } else if (coding === 'br') decoded = brotliDecompressSync(decoded, options);
    else throw new Error(`Unsupported content encoding: ${coding}`);
  }
  return decoded;
};

const fileUrlToGateway = (session: GatewaySession, raw: string) => {
  const rest = raw.trim().slice('file://'.length);
  const suffixAt = rest.search(/[?#]/);
  const cut = suffixAt >= 0 ? rest.slice(0, suffixAt) : rest;
  const suffix = suffixAt >= 0 ? rest.slice(suffixAt) : '';
  if (!cut) return raw;
  const path = resolveInDirectory(session.root, decodePath(cut));
  return `${gatewayUrlPath(session.root, path)}${suffix}`;
};

const gatewayHeaders = (response: ServerResponse, extra: Array<[string, string]> = []) => {
  response.setHeader('Access-Control-Allow-Origin', '*');
  response.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  response.setHeader('Access-Control-Allow-Headers', '*');
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('Referrer-Policy', 'no-referrer');
  for (const [name, value] of extra) response.appendHeader(name, value);
};

const trimOws = (value: string) => value.replace(/^[ \t]+|[ \t]+$/g, '');

const parseCgiHead = (head: string) => {
  const headers: Array<[string, string]> = [];
  let status = 200;
  let hasLocation = false;
  for (const line of head ? head.split(/\r?\n/) : []) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const name = trimOws(line.slice(0, colon));
    const value = trimOws(line.slice(colon + 1));
    const lower = name.toLowerCase();
    if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name)) continue;
    if (/[^\t\x20-\x7e\x80-\xff]/.test(value)) continue;
    if (lower === 'status') {
      const parsed = Number.parseInt(value, 10);
      if (Number.isFinite(parsed) && parsed >= 100 && parsed <= 599) status = parsed;
      continue;
    }
    if (lower === 'content-length' || lower === 'transfer-encoding' || lower === 'connection' || lower === 'keep-alive') continue;
    if (lower === 'location') hasLocation = true;
    headers.push([name, value]);
  }
  let contentType = 'text/html; charset=utf-8';
  for (const [name, value] of headers) {
    if (name.toLowerCase() === 'content-type') { contentType = value; break; }
  }
  if (!headers.some(([name]) => name.toLowerCase() === 'content-type')) headers.push(['Content-Type', contentType]);
  if (status === 200 && hasLocation) status = 302;
  return { status, headers, contentType };
};

const findHeaderEnd = (buffer: Buffer) => {
  const match = /\r?\n\r?\n/.exec(buffer.toString('latin1'));
  return match ? { at: match.index, size: match[0].length } : undefined;
};

const cssString = (value: string, quote: string) => {
  let out = '';
  for (const char of value) {
    const code = char.codePointAt(0)!;
    if (char === '\\' || char === quote) out += `\\${char}`;
    else if (char === '<' || code < 0x20 || code === 0x7f) out += `\\${code.toString(16)} `;
    else out += char;
  }
  return out;
};

const readCssEscape = (css: string, at: number) => {
  let index = at + 1;
  if (index >= css.length) return { text: '\\', end: index };
  const next = css[index]!;
  if (next === '\r') {
    if (css[index + 1] === '\n') index += 1;
    return { text: '', end: index + 1 };
  }
  if (next === '\n' || next === '\f') return { text: '', end: index + 1 };
  if (!/[0-9a-f]/i.test(next)) return { text: next, end: index + 1 };
  let hex = next;
  index += 1;
  while (hex.length < 6 && index < css.length && /[0-9a-f]/i.test(css[index]!)) {
    hex += css[index]!;
    index += 1;
  }
  if (index < css.length && /[ \t\r\n\f]/.test(css[index]!)) {
    if (css[index] === '\r' && css[index + 1] === '\n') index += 2;
    else index += 1;
  }
  const code = Number.parseInt(hex, 16);
  const text = code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)
    ? String.fromCodePoint(code) : '\uFFFD';
  return { text, end: index };
};

const readCssIdentifier = (css: string, at: number) => {
  let text = '';
  let end = at;
  while (end < css.length) {
    const char = css[end]!;
    if (char === '\\') {
      const escape = readCssEscape(css, end);
      text += escape.text;
      end = escape.end;
      continue;
    }
    if (/[-_a-zA-Z0-9]/.test(char)) {
      text += char;
      end += 1;
      continue;
    }
    break;
  }
  return { text, end };
};

const cssUnescape = (raw: string) => {
  let out = '';
  for (let at = 0; at < raw.length; at += 1) {
    const char = raw[at]!;
    if (char !== '\\') { out += char; continue; }
    if (at + 1 >= raw.length) { out += '\\'; break; }
    at += 1;
    const next = raw[at]!;
    if (next === '\r') { if (raw[at + 1] === '\n') at += 1; continue; }
    if (next === '\n' || next === '\f') continue;
    if (!/[0-9a-f]/i.test(next)) { out += next; continue; }
    let hex = next;
    while (hex.length < 6 && at + 1 < raw.length && /[0-9a-f]/i.test(raw[at + 1]!)) {
      at += 1;
      hex += raw[at]!;
    }
    if (at + 1 < raw.length && /[ \t\r\n\f]/.test(raw[at + 1]!)) {
      at += 1;
      if (raw[at] === '\r' && raw[at + 1] === '\n') at += 1;
    }
    const code = Number.parseInt(hex, 16);
    out += code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)
      ? String.fromCodePoint(code) : '\uFFFD';
  }
  return out;
};

const readCssString = (css: string, start: number) => {
  const quote = css[start]!;
  let at = start + 1;
  while (at < css.length) {
    const char = css[at]!;
    if (char === '\\') {
      if (at + 1 >= css.length) { at += 1; break; }
      at += css[at + 1] === '\r' && css[at + 2] === '\n' ? 3 : 2;
      continue;
    }
    if (char === quote) return { raw: css.slice(start + 1, at), end: at + 1, closed: true };
    if (char === '\n' || char === '\r' || char === '\f') return { raw: css.slice(start + 1, at), end: at, closed: false };
    at += 1;
  }
  return { raw: css.slice(start + 1), end: css.length, closed: false };
};

const rewriteCssFileUrls = (css: string, session: GatewaySession, quote = '"') => {
  let out = '';
  let at = 0;
  const whitespace = /[ \t\r\n\f]/;
  while (at < css.length) {
    if (css[at] === '/' && css[at + 1] === '*') {
      const end = css.indexOf('*/', at + 2);
      if (end < 0) { out += css.slice(at); break; }
      out += css.slice(at, end + 2);
      at = end + 2;
      continue;
    }
    if (css[at] === '"' || css[at] === "'") {
      const string = readCssString(css, at);
      const value = cssUnescape(string.raw).trim();
      if (string.closed && /^file:\/\//i.test(value)) {
        out += `${css[at]}${cssString(fileUrlToGateway(session, value), css[at]!)}${css[at]}`;
      } else {
        out += css.slice(at, string.end);
      }
      at = string.end;
      continue;
    }
    if (!/[-\w\\]/.test(css[at - 1] ?? '') && (css[at] === '\\' || /[a-zA-Z_]/.test(css[at]!))) {
      const identifier = readCssIdentifier(css, at);
      if (identifier.text.toLowerCase() === 'url' && css[identifier.end] === '(') {
        let next = identifier.end + 1;
        while (next < css.length && whitespace.test(css[next]!)) next += 1;
        let end = -1;
        let value = '';
        if (css[next] === '"' || css[next] === "'") {
          const string = readCssString(css, next);
          if (string.closed) {
            let close = string.end;
            while (close < css.length && whitespace.test(css[close]!)) close += 1;
            if (css[close] === ')') {
              end = close + 1;
              value = cssUnescape(string.raw).trim();
            }
          }
        } else {
          const start = next;
          while (next < css.length && css[next] !== ')') {
            if (css[next] === '\\' && next + 1 < css.length) next += 2;
            else next += 1;
          }
          if (next < css.length && css[next] === ')') {
            end = next + 1;
            value = cssUnescape(css.slice(start, next).trim());
          }
        }
        if (end > 0) {
          out += /^file:\/\//i.test(value)
            ? `url(${quote}${cssString(fileUrlToGateway(session, value), quote)}${quote})`
            : css.slice(at, end);
          at = end;
          continue;
        }
      }
    }
    out += css[at];
    at += 1;
  }
  return out;
};

const gatewayHtmlAttributes = (tag: string) => {
  const nameEnd = /^<[a-zA-Z][^\s/>]*/.exec(tag)?.[0].length ?? 0;
  const end = tag.length - 1;
  const pattern = /(\s+|\/)([^\s"'=<>`/]+)(?:(\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
  return [...tag.slice(nameEnd, end).matchAll(pattern)].map((match) => ({
    name: match[2]!.toLowerCase(), rawName: match[2]!, value: match[4] ?? match[5] ?? match[6] ?? '',
    quote: match[4] !== undefined ? '"' : match[5] !== undefined ? "'" : '', equals: match[3] ?? '',
    space: match[1]!, start: nameEnd + (match.index ?? 0), end: nameEnd + (match.index ?? 0) + match[0].length,
  }));
};

const rewriteGatewayTag = (tag: string, session: GatewaySession) => {
  const tagName = /^<([a-zA-Z][^\s/>]*)/.exec(tag)?.[1]?.toLowerCase() ?? '';
  const attributes = gatewayHtmlAttributes(tag);
  if (attributes.length === 0) return tag;
  let output = '';
  let last = 0;
  for (const attr of attributes) {
    let next: string | undefined;
    const decoded = unescapeHtml(attr.value);
    if (attr.name === 'style' && attr.equals) {
      const quote = attr.quote || '"';
      const css = rewriteCssFileUrls(decoded, session, quote === '"' ? "'" : '"');
      const safe = css.replace(/&/g, '&amp;').replace(quote === '"' ? /"/g : /'/g, quote === '"' ? '&quot;' : '&#39;');
      next = `${attr.space}${attr.rawName}${attr.equals}${quote}${safe}${quote}`;
    } else if ((attr.name === 'src' || attr.name === 'poster' || (attr.name === 'href' && tagName === 'link'))
      && /^file:\/\//i.test(decoded.trim())) {
      const url = fileUrlToGateway(session, decoded.trim());
      const quote = attr.quote || '"';
      next = `${attr.space}${attr.rawName}${attr.equals}${quote}${escapeHtml(url)}${quote}`;
    } else if (attr.name === 'srcset' && /file:\/\//i.test(decoded)) {
      const rewritten = (() => {
        let out = '';
        let at = 0;
        while (at < decoded.length) {
          while (at < decoded.length && /[\s,]/.test(decoded[at]!)) out += decoded[at++];
          if (at >= decoded.length) break;
          const start = at;
          while (at < decoded.length && !/\s/.test(decoded[at]!)) at += 1;
          let url = decoded.slice(start, at);
          const trailing = /,+$/.exec(url)?.[0] ?? '';
          if (trailing) {
            url = url.slice(0, -trailing.length);
            at -= trailing.length;
          }
          out += escapeHtml(/^file:\/\//i.test(url) ? fileUrlToGateway(session, url) : url);
          const descriptorStart = at;
          while (at < decoded.length && decoded[at] !== ',') at += 1;
          out += escapeHtml(decoded.slice(descriptorStart, at));
        }
        return out;
      })();
      const quote = attr.quote || '"';
      next = `${attr.space}${attr.rawName}${attr.equals}${quote}${rewritten}${quote}`;
    }
    if (next === undefined) continue;
    output += tag.slice(last, attr.start) + next;
    last = attr.end;
  }
  return output + tag.slice(last);
};

const sessionOrigin = (session: GatewaySession) => session.origin ?? `http://${session.token}.localhost`;
const runtimeTag = (session: GatewaySession, redirectStatus?: number, filePath?: string, pathInfo?: string) =>
  `<script src="${sessionOrigin(session)}${runtimePath}"${redirectStatus ? ` data-wangcai-redirect="${redirectStatus}"` : ''}${filePath ? ` data-wangcai-file="${escapeHtml(filePath)}"` : ''}${pathInfo ? ` data-wangcai-path-info="${escapeHtml(pathInfo)}"` : ''}></script>`;

const transformHtmlPart = (html: string, session: GatewaySession) => {
  const tokens = /<!--[\s\S]*?-->|<(script|style|textarea|title|xmp|iframe|noembed|noframes|noscript|template)\b((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/\1\s*>|<\/body\s*>|<\/html\s*>|<[a-zA-Z](?:[^>"']|"[^"]*"|'[^']*')*>/gi;
  return html.replace(tokens, (raw, special: string | undefined, attrs: string | undefined, inner: string | undefined) => {
    if (raw.startsWith('<!--')) return raw;
    if (special) {
      const open = rewriteGatewayTag(`<${special}${attrs ?? ''}>`, session);
      const content = special.toLowerCase() === 'style' ? rewriteCssFileUrls(inner ?? '', session) : inner ?? '';
      return `${open}${content}</${special}>`;
    }
    return rewriteGatewayTag(raw, session);
  });
};

const transformGatewayHtml = (html: string, session: GatewaySession, redirectStatus?: number, filePath?: string, pathInfo?: string) => {
  const tag = runtimeTag(session, redirectStatus, filePath, pathInfo);
  const splitAt = htmlPrologueEnd(html);
  return `${transformHtmlPart(html.slice(0, splitAt), session)}${tag}${transformHtmlPart(html.slice(splitAt), session)}`;
};

const gatewayDocumentStyle = `html { color-scheme: light dark; } body { margin: 0; padding: 12px 16px; font: 13px Menlo, monospace; } pre { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; }`;

const renderGatewayMarkdown = (markdown: string, session: GatewaySession, redirectStatus?: number, filePath?: string, pathInfo?: string) => {
  const safeUrl = (raw: string, image: boolean) => {
    const href = raw.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim();
    const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(href)?.[1]?.toLowerCase();
    if (!scheme) return href;
    if (scheme === 'http' || scheme === 'https' || scheme === 'file') return href;
    if (!image && scheme === 'cgi') return href;
    return '';
  };
  const inlinePattern = /`([^`]+)`|!\[([^\]]*)\]\(\s*<?([^)>\s]+)>?(?:\s+"[^"]*")?\s*\)|\[([^\]]*)\]\(\s*<?([^)>\s]+)>?(?:\s+"[^"]*")?\s*\)|\*\*([^*]+)\*\*|\*([^*]+)\*/g;
  const inline = (text: string) => {
    let out = '';
    let last = 0;
    for (const match of text.matchAll(inlinePattern)) {
      const at = match.index ?? 0;
      out += escapeHtml(text.slice(last, at));
      if (match[1] !== undefined) {
        out += `<code>${escapeHtml(match[1])}</code>`;
      } else if (match[0].startsWith('![')) {
        const href = unescapeHtml(match[3] ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim();
        const src = /^file:\/\//i.test(href) ? fileUrlToGateway(session, href) : safeUrl(href, true);
        out += `<img alt="${escapeHtml(match[2] ?? '')}" src="${escapeHtml(src)}">`;
      } else if (match[0].startsWith('[')) {
        const href = safeUrl(unescapeHtml(match[5] ?? ''), false);
        out += `<a href="${escapeHtml(href)}">${escapeHtml(match[4] ?? '')}</a>`;
      } else if (match[6] !== undefined) {
        out += `<strong>${escapeHtml(match[6])}</strong>`;
      } else {
        out += `<em>${escapeHtml(match[7] ?? '')}</em>`;
      }
      last = at + match[0].length;
    }
    return out + escapeHtml(text.slice(last));
  };
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const parts: string[] = [];
  let paragraph: string[] = [];
  let list: 'ul' | 'ol' | undefined;
  let fence = false;
  let code: string[] = [];
  const flushParagraph = () => {
    if (paragraph.length === 0) return;
    parts.push(`<p>${paragraph.map(inline).join('<br>')}</p>`);
    paragraph = [];
  };
  const flushList = () => {
    if (!list) return;
    parts.push(`</${list}>`);
    list = undefined;
  };
  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      if (!fence) {
        flushParagraph();
        flushList();
        fence = true;
        code = [];
      } else {
        parts.push(`<pre><code>${escapeHtml(code.join('\n'))}</code></pre>`);
        fence = false;
      }
      continue;
    }
    if (fence) { code.push(line); continue; }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      flushParagraph();
      flushList();
      const level = heading[1]!.length;
      parts.push(`<h${level}>${inline(heading[2]!)}</h${level}>`);
      continue;
    }
    const unordered = /^\s*[-*+]\s+(.*)$/.exec(line);
    const ordered = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    if (unordered || ordered) {
      flushParagraph();
      const next = unordered ? 'ul' : 'ol';
      if (list !== next) { flushList(); list = next; parts.push(`<${list}>`); }
      parts.push(`<li>${inline((unordered ?? ordered)![1]!)}</li>`);
      continue;
    }
    if (!line.trim()) {
      flushParagraph();
      flushList();
      continue;
    }
    flushList();
    paragraph.push(line);
  }
  if (fence) parts.push(`<pre><code>${escapeHtml(code.join('\n'))}</code></pre>`);
  flushParagraph();
  flushList();
  return `<!doctype html><html><head><meta charset="utf-8"><style>${gatewayDocumentStyle} .preview-markdown img { max-width: 100%; }</style></head><body><article class="preview-markdown">${parts.join('')}</article>${runtimeTag(session, redirectStatus, filePath, pathInfo)}</body></html>`;
};

const renderGatewayText = (text: string, session: GatewaySession, redirectStatus?: number, filePath?: string, pathInfo?: string) =>
  `<!doctype html><html><head><meta charset="utf-8"><style>${gatewayDocumentStyle}</style></head><body><pre class="preview-text">${escapeHtml(text)}</pre>${runtimeTag(session, redirectStatus, filePath, pathInfo)}</body></html>`;

const renderGatewayAsset = (session: GatewaySession, contentType: string, body: Buffer, source?: string, text?: () => string, redirectStatus?: number, filePath?: string, pathInfo?: string) => {
  const type = contentType.split(';')[0]!.trim().toLowerCase();
  const mediaStyle = `${gatewayDocumentStyle} img, video, audio, embed { display: block; max-width: 100%; }`;
  const wrap = (content: string) =>
    `<!doctype html><html><head><meta charset="utf-8"><style>${mediaStyle}</style></head><body>${content}${runtimeTag(session, redirectStatus, filePath, pathInfo)}</body></html>`;
  const src = source ?? `data:${type};base64,${body.toString('base64')}`;
  if (type.startsWith('image/')) return wrap(`<img alt="" src="${escapeHtml(src)}">`);
  if (type.startsWith('video/')) return wrap(`<video controls src="${escapeHtml(src)}"></video>`);
  if (type.startsWith('audio/')) return wrap(`<audio controls src="${escapeHtml(src)}"></audio>`);
  if (type === 'application/pdf') return wrap(`<embed type="application/pdf" src="${escapeHtml(src)}">`);
  return renderGatewayText(text ? text() : body.toString('utf8'), session, redirectStatus, filePath, pathInfo);
};

const errorDocument = (message: string) => `<!doctype html><html data-wangcai-cgi-error="${escapeHtml(message)}"><head><meta charset="utf-8"><title>CGI 错误</title><style>${gatewayDocumentStyle}</style></head><body><pre class="preview-error">${escapeHtml(message)}</pre><script src="${runtimePath}"></script></body></html>`;

const gatewaySessionRoot = (root: string) => root === '/' ? '/' : root.replace(/\/+$/, '') || '/';

const workspaceUrlPath = (decoded: string) => decoded.startsWith('/@@') ? `/${decoded.slice(2)}` : decoded;

const gatewayFilePath = (session: GatewaySession, decoded: string) => {
  if (decoded === gatewayGlobalPrefix) return '/';
  if (decoded.startsWith(`${gatewayGlobalPrefix}/`)) {
    return posix.resolve('/', `.${decoded.slice(gatewayGlobalPrefix.length)}`);
  }
  if (decoded === gatewayAbsPrefix || decoded.startsWith(`${gatewayAbsPrefix}/`)) return undefined;
  const root = gatewaySessionRoot(session.root);
  const relative = workspaceUrlPath(decoded);
  const resolved = posix.resolve(root, `.${relative.startsWith('/') ? relative : `/${relative}`}`);
  if (root !== '/' && resolved !== root && !resolved.startsWith(`${root}/`)) return undefined;
  return resolved;
};

const resolveTarget = (session: GatewaySession, pathname: string) => {
  const decoded = decodePath(pathname);
  const filePath = gatewayFilePath(session, decoded);
  if (!filePath) return undefined;
  return { filePath, scriptName: decoded.startsWith('/') ? decoded : `/${decoded}`, pathInfo: '' };
};

// Normalize traversal within the mounted root so a global URL cannot lose its prefix and resolve in the workspace.
const normalizedScriptPath = (pathname: string) => {
  const decoded = decodePath(pathname);
  if (decoded !== gatewayGlobalPrefix && !decoded.startsWith(`${gatewayGlobalPrefix}/`)) return posix.normalize(decoded);
  const resolved = posix.resolve('/', `.${decoded.slice(gatewayGlobalPrefix.length)}`);
  return resolved === '/' ? gatewayGlobalPrefix : `${gatewayGlobalPrefix}${resolved}`;
};

const scriptCandidates = (session: GatewaySession, pathname: string) => {
  const decoded = normalizedScriptPath(pathname);
  const candidates: Array<{ filePath: string; scriptName: string; pathInfo: string }> = [];
  if (decoded === '/' && gatewayScriptExtensions.test(session.root)) {
    const filePath = gatewayFilePath(session, decoded);
    if (filePath) candidates.push({ filePath, scriptName: decoded, pathInfo: '' });
  }
  const add = (prefix: string, pathInfo: string) => {
    if (!gatewayScriptExtensions.test(prefix)) return;
    const filePath = gatewayFilePath(session, prefix);
    if (filePath) candidates.push({ filePath, scriptName: prefix, pathInfo });
  };
  for (let at = decoded.indexOf('/', 1); at > 0; at = decoded.indexOf('/', at + 1)) {
    add(decoded.slice(0, at), decoded.slice(at));
  }
  add(decoded, '');
  return candidates;
};

const staticContentType = (path: string) => gatewayContentTypes[posix.extname(path).slice(1).toLowerCase()] ?? 'application/octet-stream';

const readRequestBody = async (request: IncomingMessage) => {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of request) {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    length += data.length;
    if (length > maxRequestBodyBytes) throw new Error('Request body too large');
    chunks.push(data);
  }
  return Buffer.concat(chunks);
};

const buildCgiEnv = (session: GatewaySession, request: IncomingMessage, url: URL, target: { filePath: string; scriptName: string; pathInfo: string }, bodyLength: number) => {
  const env: Record<string, string> = {
    GATEWAY_INTERFACE: 'CGI/1.1',
    REQUEST_METHOD: request.method ?? 'GET',
    QUERY_STRING: url.search.slice(1),
    SCRIPT_NAME: target.scriptName,
    SCRIPT_FILENAME: target.filePath,
    PATH_INFO: target.pathInfo,
    DOCUMENT_ROOT: target.scriptName === gatewayGlobalPrefix || target.scriptName.startsWith(`${gatewayGlobalPrefix}/`)
      ? '/' : gatewaySessionRoot(session.root),
    CGI_GLOBAL_PREFIX: gatewayGlobalPrefix,
    SERVER_PROTOCOL: `HTTP/${request.httpVersion}`,
    SERVER_NAME: (request.headers.host ?? '').replace(/:\d+$/, ''),
    SERVER_PORT: request.socket.localPort ? String(request.socket.localPort) : '0',
    REMOTE_ADDR: request.socket.remoteAddress ?? '127.0.0.1',
    CONTENT_LENGTH: String(bodyLength),
  };
  const contentType = request.headers['content-type'];
  if (typeof contentType === 'string') env.CONTENT_TYPE = contentType;
  for (const [name, raw] of Object.entries(request.headers)) {
    if (raw === undefined || name === 'content-type' || name === 'content-length') continue;
    const value = Array.isArray(raw) ? raw.join(', ') : raw;
    env[`HTTP_${name.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`] = value;
  }
  return env;
};

export function createGateway(deps: GatewayDeps) {
  const sessions = new Map<string, GatewaySession>();
  const keys = new Map<string, GatewaySession>();
  const activeStops = new Set<() => Promise<void>>();
  let closed = false;

  const sendErrorDocument = (response: ServerResponse, status: number, message: string) => {
    const body = Buffer.from(errorDocument(message), 'utf8');
    response.statusCode = status;
    gatewayHeaders(response, [['Content-Type', 'text/html; charset=utf-8'], ['Content-Length', String(body.byteLength)]]);
    response.end(body);
  };

  const sendText = (response: ServerResponse, status: number, message: string) => {
    const body = Buffer.from(message, 'utf8');
    response.statusCode = status;
    gatewayHeaders(response, [['Content-Type', 'text/plain; charset=utf-8'], ['Content-Length', String(body.byteLength)]]);
    response.end(body);
  };
  const requestToken = (request: IncomingMessage) => {
    const host = (request.headers.host ?? '').replace(/:\d+$/, '').toLowerCase();
    return host.endsWith('.localhost') ? host.slice(0, -'.localhost'.length) : '';
  };
  const sendDocumentError = (request: IncomingMessage, response: ServerResponse, status: number, message: string) => {
    if (!isDocumentRequest(request)) { sendText(response, status, message); return; }
    const body = Buffer.from(errorDocument(message), 'utf8');
    response.statusCode = 200;
    gatewayHeaders(response, [['Content-Type', 'text/html; charset=utf-8'], ['Content-Length', String(body.byteLength)]]);
    response.end(request.method === 'HEAD' ? undefined : body);
  };

  const decodeBodyText = (body: Buffer, contentType: string) => {
    const charset = /;\s*charset\s*=\s*"?([^";\s]+)"?/i.exec(contentType)?.[1];
    if (!charset || /^utf-?8$/i.test(charset)) return body.toString('utf8');
    try { return new TextDecoder(charset).decode(body); }
    catch (error) {
      deps.log.warn(`Preview unsupported charset ${charset}: ${error instanceof Error ? error.message : String(error)}`);
      return body.toString('utf8');
    }
  };
  const utf8ContentType = (contentType: string) => {
    if (/;\s*charset\s*=/i.test(contentType)) return contentType.replace(/(;\s*charset\s*=\s*"?)[^";\s]+/i, '$1utf-8');
    return `${contentType}; charset=utf-8`;
  };
  const transformBody = (session: GatewaySession, contentType: string, body: Buffer, redirectStatus?: number, filePath?: string, pathInfo?: string) => {
    const type = contentType.split(';')[0]!.trim().toLowerCase();
    if (type === 'text/html' || type === 'application/xhtml+xml') {
      return {
        body: Buffer.from(transformGatewayHtml(decodeBodyText(body, contentType), session, redirectStatus, filePath, pathInfo), 'utf8'),
        contentType: utf8ContentType(contentType),
      };
    }
    if (type === 'text/markdown' || type === 'text/x-markdown') {
      return {
        body: Buffer.from(renderGatewayMarkdown(decodeBodyText(body, contentType), session, redirectStatus, filePath, pathInfo), 'utf8'),
        contentType: 'text/html; charset=utf-8',
      };
    }
    if (type === 'text/plain') {
      return {
        body: Buffer.from(renderGatewayText(decodeBodyText(body, contentType), session, redirectStatus, filePath, pathInfo), 'utf8'),
        contentType: 'text/html; charset=utf-8',
      };
    }
    return {
      body: Buffer.from(renderGatewayAsset(session, contentType, body, undefined, () => decodeBodyText(body, contentType), redirectStatus, filePath, pathInfo), 'utf8'),
      contentType: 'text/html; charset=utf-8',
    };
  };

  const redirectKey = (url: URL, method: string) => `${method.toUpperCase()} ${url.pathname}${url.search}`;
  const preservesMethod = (status: number) => status === 307 || status === 308;
  const followupMethod = (method: string, status: number) => {
    const upper = method.toUpperCase();
    if (preservesMethod(status) || upper === 'HEAD') return upper;
    if (upper === 'POST' || status === 303) return 'GET';
    return upper;
  };
  const findRedirectLocation = (headers: Array<[string, string]>) =>
    headers.find(([name, value]) => name.toLowerCase() === 'location' && value.trim())?.[1]?.trim();
  const redirectTargetKey = (request: IncomingMessage, location: string, status: number) => {
    try {
      const current = new URL(`http://${request.headers.host ?? 'localhost'}${(request.url ?? '/').startsWith('/') ? request.url ?? '/' : `/${request.url ?? ''}`}`);
      const target = new URL(location, current);
      return target.origin === current.origin
        ? redirectKey(target, followupMethod(request.method ?? 'GET', status)) : undefined;
    } catch { return undefined; }
  };
  const takeDocumentRedirect = (session: GatewaySession, url: URL, method?: string) => {
    if (!session.redirects) return undefined;
    const key = redirectKey(url, method ?? 'GET');
    const queue = session.redirects.get(key);
    if (!queue) return undefined;
    const now = Date.now();
    while (queue.length > 0 && queue[0]!.expires < now) queue.shift();
    const entry = queue.shift();
    if (queue.length === 0) session.redirects.delete(key);
    return entry?.status;
  };
  const recordDocumentRedirect = (session: GatewaySession, request: IncomingMessage, status: number,
    headers: Array<[string, string]>, priorStatus?: number) => {
    if (!isDocumentRequest(request) || ![301, 302, 303, 307, 308].includes(status)) return;
    // The status only matters for a form POST's method preservation; standalone GET redirects carry no metadata, so
    // their concurrent chains cannot take a POST chain's status.
    if (request.method !== 'POST' && priorStatus === undefined) return;
    const location = findRedirectLocation(headers);
    if (!location) return;
    const key = redirectTargetKey(request, location, status);
    if (!key) return;
    const effective = priorStatus !== undefined && (!preservesMethod(priorStatus) || !preservesMethod(status))
      ? (preservesMethod(status) ? 302 : status)
      : status;
    const now = Date.now();
    const redirects = session.redirects ?? (session.redirects = new Map<string, Array<{ status: number; expires: number }>>());
    for (const [queuedKey, entries] of redirects) {
      const live = entries.filter((entry) => entry.expires >= now);
      if (live.length === 0) redirects.delete(queuedKey);
      else if (live.length !== entries.length) redirects.set(queuedKey, live);
    }
    const queue = redirects.get(key) ?? [];
    queue.push({ status: effective, expires: now + 5000 });
    redirects.set(key, queue);
  };

  const maxStaticFallbackBytes = 64 * 1024 * 1024;
  const readStaticFile = async (connection: MachineConnection, path: string) => {
    try {
      return Buffer.from(await connection.fs.readFile(path));
    } catch (error) {
      const pieces: Buffer[] = [];
      let total = 0;
      for (let index = 0; ; index += 1) {
        const piece = await connection.subprocess.exec('dd', [`if=${path}`, 'bs=4194304', `skip=${index}`, 'count=1'], { cwd: '/' });
        if (piece.code !== 0) {
          const detail = Buffer.from(piece.stderr).toString('utf8').trim();
          throw new Error(`读取静态文件失败：${detail || `dd 退出码 ${piece.code}`}`, { cause: error });
        }
        const data = Buffer.from(piece.stdout);
        total += data.length;
        if (total > maxStaticFallbackBytes) throw new Error('File is too large');
        pieces.push(data);
        if (data.length < 4 * 1024 * 1024) break;
      }
      return Buffer.concat(pieces);
    }
  };

  const serveStatic = async (session: GatewaySession, request: IncomingMessage, url: URL, response: ServerResponse, redirectStatus?: number) => {
    const target = resolveTarget(session, url.pathname);
    if (!target) { sendDocumentError(request, response, 403, 'Forbidden'); return; }
    try {
      let filePath = target.filePath;
      let directory = false;
      const info = await deps.withConnection(session.machine, async (connection) => {
        const stat = await connection.fs.stat(filePath);
        if (!stat) return null;
        if (stat.isDirectory) {
          directory = true;
          if (!url.pathname.endsWith('/')) return undefined;
          filePath = posix.join(filePath, 'index.html');
          const index = await connection.fs.stat(filePath);
          if (!index || index.isDirectory) return null;
        }
        return readStaticFile(connection, filePath);
      });
      if (directory && !url.pathname.endsWith('/')) {
        const path = `/${url.pathname.replace(/^\/+/, '')}`;
        const location = `${path}/${url.search}`;
        recordDocumentRedirect(session, request, 302, [['Location', location]], redirectStatus);
        response.statusCode = 302;
        gatewayHeaders(response, [['Location', location]]);
        response.end();
        return;
      }
      if (!info) { sendDocumentError(request, response, 404, 'Not found'); return; }
      const type = staticContentType(filePath);
      let body = info;
      let responseType = type;
      if (isDocumentRequest(request)) {
        if (/^text\/html/i.test(type)) {
          body = Buffer.from(transformGatewayHtml(info.toString('utf8'), session, redirectStatus, filePath), 'utf8');
        } else {
          const source = `/${url.pathname.replace(/^\/+/, '')}${url.search}`;
          body = Buffer.from(renderGatewayAsset(session, type, info, source, undefined, redirectStatus, filePath), 'utf8');
          responseType = 'text/html; charset=utf-8';
        }
      } else if (/^text\/css\b/i.test(type)) {
        body = Buffer.from(rewriteCssFileUrls(info.toString('utf8'), session), 'utf8');
      }
      response.statusCode = 200;
      gatewayHeaders(response, [['Content-Type', responseType], ['Content-Length', String(body.byteLength)]]);
      if (request.method === 'HEAD') response.end();
      else response.end(body);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/ENOENT|No such file|not found/i.test(message)) sendDocumentError(request, response, 404, 'Not found');
      else if (/too large/i.test(message)) sendDocumentError(request, response, 404, message);
      else sendDocumentError(request, response, 502, message);
    }
  };

  const runCgi = async (session: GatewaySession, request: IncomingMessage, url: URL, body: Buffer, response: ServerResponse,
    script: { filePath: string; scriptName: string; pathInfo: string }, redirectStatus?: number) => {
    const env = buildCgiEnv(session, request, url, script, body.length);
    let temp: string | undefined;

    await deps.withConnection(session.machine, async (connection) => {
      if (closed) return;
      let process: Process | undefined;
      let processId: string | undefined;
      let finished = false;
      let aborting = false;
      let resolveAbort: ((code: number | undefined) => void) | undefined;
      const aborted = new Promise<number | undefined>((resolve) => { resolveAbort = resolve; });
      let headerBuffer = Buffer.alloc(0);
      let headParsed = false;
      let headError: string | undefined;
      let head = { status: 200, headers: [] as Array<[string, string]>, contentType: 'text/html; charset=utf-8' };
      const bodyChunks: Buffer[] = [];
      let bufferedLength = 0;
      const stderrChunks: Buffer[] = [];
      let stderrLength = 0;
      let streaming = false;
      let responseStarted = false;
      let offData: (() => void) | undefined;
      let setupTask: Promise<unknown> | undefined;
      let cleanupTask: Promise<void> | undefined;

      const cleanup = () => {
        if (cleanupTask) return cleanupTask;
        cleanupTask = (async () => {
          try {
            for (;;) {
              const pendingSetup = setupTask;
              if (pendingSetup) {
                await pendingSetup.catch(() => {});
                if (setupTask === pendingSetup) setupTask = undefined;
              }
              if (processId) {
                const id = processId;
                processId = undefined;
                await connection.subprocess.close(id).catch((error) => {
                  deps.log.warn(`Preview CGI process close ${id}: ${error instanceof Error ? error.message : String(error)}`);
                });
                continue;
              }
              if (temp) {
                const path = temp;
                temp = undefined;
                await connection.subprocess.exec('/bin/rm', ['-f', path], { cwd: '/' }).catch((error) => {
                  deps.log.warn(`Preview CGI temp cleanup: ${error instanceof Error ? error.message : String(error)}`);
                });
                continue;
              }
              if (!setupTask) break;
            }
          } finally {
            cleanupTask = undefined;
          }
        })();
        return cleanupTask;
      };

      const abortRun = () => {
        if (!finished) {
          finished = true;
          aborting = true;
          offData?.();
          resolveAbort?.(undefined);
        }
        return cleanup();
      };
      activeStops.add(abortRun);

      const startStreaming = () => {
        if (responseStarted) return;
        response.statusCode = head.status;
        const headers: Array<[string, string]> = head.headers.filter(([name]) => name.toLowerCase() !== 'content-type');
        headers.push(['Content-Type', head.contentType]);
        gatewayHeaders(response, headers);
        response.flushHeaders();
        responseStarted = true;
        streaming = true;
      };

      let finishTask: Promise<void> | undefined;
      const finish = (code: number | undefined) => {
        if (finishTask) return finishTask;
        finished = true;
        finishTask = (async () => {
          const stderr = Buffer.concat(stderrChunks).toString('utf8').trim();
          const failure = headError ?? (code !== 0 ? stderr || `CGI exited ${code ?? 'unknown'}` : undefined);
          if (streaming) {
            await cleanup();
            if (failure || response.destroyed) {
              if (!response.destroyed) response.destroy();
            } else if (!response.writableEnded) {
              response.end();
            }
            return;
          }
          if (aborting || response.destroyed) { await cleanup(); return; }
          if (failure) {
            await cleanup();
            if (response.headersSent) {
              if (!response.destroyed && !response.writableEnded) response.destroy();
            } else {
              sendErrorDocument(response, errorStatus(request), failure);
            }
            return;
          }
          let outHead = head;
          let rawBody: Buffer;
          if (headParsed) {
            rawBody = Buffer.concat(bodyChunks);
          } else {
            outHead = { status: 200, headers: [['Content-Type', 'text/html; charset=utf-8']], contentType: 'text/html; charset=utf-8' };
            rawBody = headerBuffer;
          }
          const encodingValues = outHead.headers
            .filter(([name]) => name.toLowerCase() === 'content-encoding')
            .map(([, value]) => value);
          let encoded = encodingValues.some((value) => value.split(',').some((part) => part.trim() && part.trim().toLowerCase() !== 'identity'));
          let bodyToTransform = rawBody;
          let responseHeaders = outHead.headers;
          if (encoded && isDocumentRequest(request)) {
            try {
              bodyToTransform = decodeContentEncoding(encodingValues.join(','), rawBody);
              responseHeaders = outHead.headers.filter(([name]) => name.toLowerCase() !== 'content-encoding');
              encoded = false;
            } catch {
              // An unknown or malformed encoding is passed through untouched.
            }
          }
          const transformed = encoded
            ? { body: rawBody, contentType: outHead.contentType }
            : isDocumentRequest(request)
              ? transformBody(session, outHead.contentType, bodyToTransform, redirectStatus, script.filePath, script.pathInfo)
              : /^text\/css\b/i.test(outHead.contentType)
                ? { body: Buffer.from(rewriteCssFileUrls(decodeBodyText(bodyToTransform, outHead.contentType), session), 'utf8'), contentType: utf8ContentType(outHead.contentType) }
                : { body: bodyToTransform, contentType: outHead.contentType };
          await cleanup();
          if (response.destroyed || response.writableEnded) return;
          recordDocumentRedirect(session, request, outHead.status, outHead.headers, redirectStatus);
          response.statusCode = outHead.status;
          const headers = responseHeaders.filter(([name]) => name.toLowerCase() !== 'content-length' && name.toLowerCase() !== 'content-type');
          headers.push(['Content-Type', transformed.contentType]);
          headers.push(['Content-Length', String(transformed.body.byteLength)]);
          gatewayHeaders(response, headers);
          response.end(request.method === 'HEAD' ? undefined : transformed.body);
        })();
        return finishTask;
      };

      const failOutput = (message: string) => {
        if (headError || finished) return;
        headError = message;
        void finish(undefined);
        resolveAbort?.(undefined);
      };

      const writeResponse = (data: Buffer) => {
        response.write(data);
        if (response.writableLength > maxBufferedBytes) failOutput('CGI response is too large');
      };

      const consumeStdout = (data: Buffer) => {
        if (finished) return;
        if (!headParsed) {
          headerBuffer = Buffer.concat([headerBuffer, data]);
          const end = findHeaderEnd(headerBuffer);
          if (!end) {
            if (headerBuffer.length > maxHeaderBytes) failOutput('CGI response headers are too large');
            return;
          }
          if (end.at > maxHeaderBytes) {
            failOutput('CGI response headers are too large');
            return;
          }
          head = parseCgiHead(headerBuffer.subarray(0, end.at).toString('latin1'));
          const rest = headerBuffer.subarray(end.at + end.size);
          headerBuffer = Buffer.alloc(0);
          headParsed = true;
          if (/^text\/event-stream\b/i.test(head.contentType)) {
            startStreaming();
            if (rest.length > 0) writeResponse(rest);
          } else if (rest.length > 0) {
            bodyChunks.push(rest);
            bufferedLength += rest.length;
            if (bufferedLength > maxBufferedBytes) failOutput('CGI response is too large');
          }
          return;
        }
        if (streaming) {
          writeResponse(data);
        } else {
          bodyChunks.push(data);
          bufferedLength += data.length;
          if (bufferedLength > maxBufferedBytes) failOutput('CGI response is too large');
        }
      };

      try {
        if (body.length > 0) {
          temp = `/tmp/wangcai-cgi-${randomBytes(8).toString('hex')}`;
          const writeTask = connection.fs.writeFile(temp, body);
          setupTask = writeTask;
          try { await writeTask; } finally { if (setupTask === writeTask) setupTask = undefined; }
        }
        if (aborting || finished || response.destroyed || closed) { await cleanup(); return; }
        const stdinPath = temp ?? '/dev/null';
        const spawnTask = (async () => {
          const info = await connection.subprocess.spawn('/bin/sh', [
            '-c', 'IFS= read -r _ || true; exec "$0" < "$1"', script.filePath, stdinPath,
          ], { cwd: session.cwd, env });
          processId = info.id;
          return info;
        })();
        setupTask = spawnTask;
        let info;
        try { info = await spawnTask; } finally { if (setupTask === spawnTask) setupTask = undefined; }
        if (aborting || finished || response.destroyed || closed) { await cleanup(); return; }
        process = await connection.subprocess.attach(info.id);
        if (aborting || finished || response.destroyed || closed) { await cleanup(); return; }

        const exitDone = new Promise<number | undefined>((resolve) => {
          process!.onExit((code) => resolve(code));
        });
        offData = process.onData((event) => {
          if (finished) return;
          if (event.stream === 'stderr') {
            if (stderrLength < maxStderrBytes) {
              const remaining = maxStderrBytes - stderrLength;
              const chunk = Buffer.from(event.data).subarray(0, remaining);
              stderrChunks.push(chunk);
              stderrLength += chunk.length;
            }
            return;
          }
          try { consumeStdout(Buffer.from(event.data)); }
          catch (error) { failOutput(error instanceof Error ? error.message : String(error)); }
        });
        response.on('close', () => {
          if (finished) return;
          if (!response.writableEnded || !response.writableFinished) void abortRun();
        });
        await process.write(Buffer.from('\n'));
        const code = await Promise.race([exitDone, aborted]);
        offData?.();
        if (aborting) { await cleanup(); return; }
        await finish(code);
      } catch (error) {
        finished = true;
        await cleanup();
        if (!response.headersSent && !response.destroyed && !response.writableEnded) {
          sendErrorDocument(response, errorStatus(request), error instanceof Error ? error.message : String(error));
        } else if (!response.destroyed && !response.writableEnded) {
          response.destroy();
        }
      } finally {
        activeStops.delete(abortRun);
      }
    });
  };

  const activeRequests = new Set<Promise<void>>();

  const handle = async (request: IncomingMessage, response: ServerResponse) => {
    try {
      if (closed) { response.destroy(); return; }
      const host = request.headers.host ?? 'localhost';
      const token = requestToken(request);
      const target = request.url ?? '/';
      const url = new URL(`http://${host}${target.startsWith('/') ? target : `/${target}`}`);
      if (url.pathname === runtimePath) {
        const body = Buffer.from(runtimeScript, 'utf8');
        response.statusCode = 200;
        gatewayHeaders(response, [['Content-Type', 'text/javascript; charset=utf-8'], ['Content-Length', String(body.byteLength)]]);
        response.end(body);
        return;
      }
      const session = token && !token.includes('.') ? sessions.get(token) : undefined;
      if (!session) { sendDocumentError(request, response, 404, 'Session not found'); return; }
      if (request.method === 'OPTIONS') {
        response.statusCode = 204;
        gatewayHeaders(response);
        response.end();
        return;
      }
      const documentRequest = isDocumentRequest(request);
      const redirectStatus = documentRequest ? takeDocumentRedirect(session, url, request.method) : undefined;
      let script: { filePath: string; scriptName: string; pathInfo: string } | undefined;
      for (const candidate of scriptCandidates(session, url.pathname)) {
        const exists = await deps.withConnection(session.machine, async (connection) => {
          const stat = await connection.fs.stat(candidate.filePath);
          return Boolean(stat && !stat.isDirectory);
        });
        if (exists) { script = candidate; break; }
      }
      if (closed) { response.destroy(); return; }
      if (!script) return await serveStatic(session, request, url, response, redirectStatus);
      const body = await readRequestBody(request);
      if (closed) { response.destroy(); return; }
      await runCgi(session, request, url, body, response, script, redirectStatus);
    } catch (error) {
      if (!response.destroyed && !response.writableEnded) {
        if (!response.headersSent) sendDocumentError(request, response, 500, error instanceof Error ? error.message : String(error));
        else response.end();
      }
    }
  };

  const handler = (request: IncomingMessage, response: ServerResponse) => {
    if (closed) { response.destroy(); return; }
    const task = handle(request, response).finally(() => { activeRequests.delete(task); });
    activeRequests.add(task);
  };
  const listen = (server: ReturnType<typeof createServer>, port: number, host: string) => new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => { server.off('listening', onListening); reject(error); };
    const onListening = () => { server.off('error', onError); resolve(); };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
  let servers: Array<ReturnType<typeof createServer>> = [];
  const ready = new Promise<number>((resolve, reject) => {
    const start = async () => {
      let lastError: unknown;
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const ipv4 = createServer(handler);
        const ipv6 = createServer(handler);
        try {
          await listen(ipv4, 0, '127.0.0.1');
          const address = ipv4.address();
          const port = typeof address === 'object' && address ? address.port : 0;
          try {
            await listen(ipv6, port, '::1');
          } catch (error) {
            const code = (error as { code?: string }).code;
            if (code === 'EADDRINUSE') {
              ipv4.close();
              ipv6.close();
              continue;
            }
            ipv6.close();
          }
          ipv4.unref();
          if (ipv6.listening) ipv6.unref();
          servers = ipv6.listening ? [ipv4, ipv6] : [ipv4];
          if (closed) { for (const server of servers) server.close(); reject(new Error('Gateway closed')); return; }
          resolve(port);
          return;
        } catch (error) {
          lastError = error;
          ipv4.close();
          ipv6.close();
        }
      }
      reject(lastError);
    };
    void start();
  });
  ready.catch((error) => deps.log.warn(`Preview CGI gateway: ${error instanceof Error ? error.message : String(error)}`));

  return {
    async session({ machine, cwd, root, workspace }: { machine: FileClick['machine']; cwd: string; root: string; workspace?: string }) {
      if (closed) throw new Error('Gateway closed');
      const normalizedRoot = gatewaySessionRoot(root);
      const key = sessionKey(machine, cwd, normalizedRoot, workspace);
      let session = keys.get(key);
      if (!session) {
        const token = randomBytes(16).toString('hex');
        session = { token, machine, cwd, root: normalizedRoot };
        keys.set(key, session);
        sessions.set(token, session);
      }
      const port = await ready;
      if (closed) throw new Error('Gateway closed');
      const origin = `http://${session.token}.localhost:${port}`;
      session.origin = origin;
      return { origin, token: session.token };
    },
    async close() {
      if (closed) return;
      closed = true;
      const stops = [...activeStops];
      activeStops.clear();
      await Promise.all(stops.map((stop) => stop()));
      for (const server of servers) {
        server.close();
        server.closeAllConnections();
      }
      servers = [];
      await Promise.allSettled([...activeRequests]);
      sessions.clear();
      keys.clear();
    },
  };
}
