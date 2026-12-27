import { createRoot } from 'react-dom/client';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { WorkspaceActive } from '@lengmoxxl/sdk';
import type { TabRecord, UiContext } from '@lengmoxxl/sdk/channel';
import { imageMime, kindOf, machineKey, noPreview, pieceSize, type FileClick, type Font } from './shared';
import './style.css';

let preview: { url: string; message: string };
let font: Font;
let activeWorkspaceId: string | undefined;
let context: UiContext;

type Shown = { file?: FileClick; content?: string; failed?: boolean };
type VisitState = {
  file: FileClick;
  holder?: string;
  reading?: AbortController;
  timer?: ReturnType<typeof setTimeout>;
  result?: { content: string } | { failed: true };
};
type Tab = {
  key: string;
  visit?: VisitState;
  history: FileClick[];
  index: number;
  paint: () => void;
};
const tabs = new Map<string, Tab>();
// The sender publishes the file before asking Core to open the tab.
const waiting = new Map<string, FileClick>();
const identity = { id: 'preview', title: '预览' };
export const title = identity.title;

const readContent = async ({ machine, path }: FileClick, signal: AbortSignal) => {
  const pieces: Uint8Array<ArrayBuffer>[] = [];
  for (let index = 0; ; index++) {
    const piece = await context.ui.request<Uint8Array<ArrayBuffer>>('read', { machine, path, index });
    signal.throwIfAborted();
    pieces.push(piece);
    if (piece.length < pieceSize) break;
  }
  const mime = imageMime(path);
  if (mime) {
    // The browser's policy allows a data URL here.
    return new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as string);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(new Blob(pieces, { type: mime }));
    });
  }
  // A UTF-8 character can straddle two pieces.
  const decoder = new TextDecoder('utf-8', { fatal: true });
  try { return pieces.map((piece, at) => decoder.decode(piece, { stream: at < pieces.length - 1 })).join(''); }
  catch { throw new Error(noPreview); }
};

const refresh = async (tab: Tab, visit: VisitState) => {
  visit.reading?.abort();
  const reading = visit.reading = new AbortController();
  let same = false;
  try {
    const content = await readContent(visit.file, reading.signal);
    if (reading.signal.aborted) return;
    same = visit.result !== undefined && 'content' in visit.result && visit.result.content === content;
    visit.result = { content };
  } catch (problem) {
    if (reading.signal.aborted) return;
    context.notify.error((problem as Error).message);
    visit.result = { failed: true };
  }
  visit.reading = undefined;
  if (!same) tab.paint();
};

// A save reaches a file in more than one event (truncate, write, rename), so changes wait out the burst before a read.
const watchDelay = 80;
const scheduleRefresh = (tab: Tab, visit: VisitState) => {
  clearTimeout(visit.timer);
  visit.timer = setTimeout(() => {
    visit.timer = undefined;
    void refresh(tab, visit);
  }, watchDelay);
};

const watch = (holder: string, file?: FileClick) => {
  void context.ui.request('watch', file ? { holder, machine: file.machine, path: file.path } : { holder }).catch((error: Error) => {
    // Watching only adds auto-refresh; a failed watch leaves the current preview readable and reloadable.
    context.log.warn(`Preview watch: ${error.message}`);
  });
};

const reload = (tab: Tab) => {
  const visit = tab.visit;
  if (!visit?.holder) return;
  watch(visit.holder, visit.file);
  if (visit.result && 'failed' in visit.result) {
    visit.result = undefined;
    tab.paint();
  }
  void refresh(tab, visit);
};

const stopShowing = (tab: Tab) => {
  const visit = tab.visit;
  tab.visit = undefined;
  clearTimeout(visit?.timer);
  visit?.reading?.abort();
  if (visit?.holder) watch(visit.holder);
};

const show = (tab: Tab, file: FileClick) => {
  stopShowing(tab);
  // History can return the same file object, but its read and watch belong to this visit.
  const holder = kindOf(file.path) === 'other' ? undefined : crypto.randomUUID();
  const visit = tab.visit = { file, holder };
  tab.paint();
  if (holder) {
    watch(holder, file);
    void refresh(tab, visit);
  }
};

const navigate = (tab: Tab, file: FileClick) => {
  const standing = tab.history[tab.index];
  if (standing?.path === file.path && machineKey(standing.machine) === machineKey(file.machine)) return;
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

const linkPath = (href: string, page: FileClick) => {
  const named = href.split(/[?#]/)[0];
  if (!named) return undefined;
  let written = named;
  try {
    written = decodeURIComponent(named);
  } catch {
    // A name the browser cannot decode is taken as it was written, which is what the file is called.
  }
  const from = written.startsWith('/') ? '' : page.path.slice(0, page.path.lastIndexOf('/') + 1);
  const steps: string[] = [];
  for (const part of `${from}${written}`.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') steps.pop();
    else steps.push(part);
  }
  return `/${steps.join('/')}`;
};

const follow = async (tab: Tab, href: string) => {
  const source = tab.visit;
  if (!source) return;
  const page = source.file;
  if (/^https?:/i.test(href)) {
    void context.host.open(href).catch((error: Error) => context.notify.error(error.message));
    return;
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(href)) return;
  const path = linkPath(href, page);
  if (!path) return;
  const file: FileClick = { type: 'file', machine: page.machine, path };
  if (kindOf(path) !== 'other') {
    navigate(tab, file);
    return;
  }
  // A name this view does not draw may be a directory, and the files view is the plugin that draws those.
  const directory = await context.ui.request<boolean | null>('stat', { machine: page.machine, path }).catch((error: Error) => {
    // If the type cannot be read, open it as a file; the files view can still resolve a directory from there.
    context.log.warn(`Preview stat for ${path}: ${error.message}`);
    return null;
  });
  // Revisiting the same path still invalidates a link from the previous visit.
  if (tab.visit !== source) return;
  void context.window.publish('onclick', { ...file, type: directory === true ? 'directory' : 'file' })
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

export function open(scope: UiContext, record?: TabRecord) {
  if (record && record.id !== identity.id) return;
  const workspaceId = record?.workspaceId ?? activeWorkspaceId;
  const key = workspaceId ?? '';
  const view: Tab = { key, history: [], index: -1, paint: () => {} };
  tabs.set(key, view);
  scope.host.tabs({ ...identity, workspaceId, mount(container) {
    const root = createRoot(container);
    view.paint = () => root.render(<Page shown={{ file: view.visit?.file, ...view.visit?.result }}
      back={view.index > 0 ? () => step(view, -1) : undefined}
      forward={view.history[view.index + 1] ? () => step(view, 1) : undefined}
      reload={view.visit?.holder ? () => reload(view) : undefined}
      follow={(href) => void follow(view, href)} />);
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

function Header({ file, back, forward, reload }: { file?: FileClick; back?: () => void; forward?: () => void; reload?: () => void }) {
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
    <input className="preview-path" aria-label="路径" title={file?.path ?? ''} value={file?.path ?? ''} readOnly />
  </header>;
}

type LinkClick = (href: string) => void;

function Page({ shown, back, forward, reload, follow }: {
  shown: Shown;
  back?: () => void;
  forward?: () => void;
  reload?: () => void;
  follow: LinkClick;
}) {
  const file = shown.file;
  const kind = file && kindOf(file.path);
  return <section className="preview" aria-label={identity.title} style={{ fontFamily: font.family, fontSize: font.size }}>
    <Header file={file} back={back} forward={forward} reload={reload} />
    {!file ? <div className="preview-message">在 editor 里点「预览」把文件送到这里</div>
      : kind === 'other' ? <div className="preview-message">{noPreview}</div>
      : shown.content === undefined ? <div className="preview-message">{shown.failed ? '读取失败' : '正在读取…'}</div>
      : kind === 'image' ? <div className="preview-image"><ImagePage src={shown.content} alt={file.path} /></div>
      : kind === 'markdown' ? <MarkdownPage text={shown.content} onLink={follow} />
      : <HtmlFrame text={shown.content} />}
  </section>;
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

// The width a page takes is kept as the share of the tab it filled, so a tab that is widened or narrowed later keeps the
// line the reader chose.
const widthKey = 'preview-page-width';
const minPageWidth = 200;

// A page of Markdown fills the tab from its left edge, and the divider on the page's right narrows it when moved. A link
// in it asks the tab where it goes; the click itself takes nothing anywhere.
function MarkdownPage({ text, onLink }: { text: string; onLink: LinkClick }) {
  const scroller = useRef<HTMLDivElement>(null);
  const page = useRef<HTMLElement>(null);
  const divider = useRef<HTMLDivElement>(null);
  const dragged = useRef({ at: 0, width: 0 });

  // The room the page may take: the tab, less the width the divider takes.
  const room = () => Math.max(0, scroller.current!.clientWidth - divider.current!.offsetWidth);
  // The divider's range and the page's width are one thing, so paint writes both.
  const paint = (width: number) => {
    const painted = Math.min(room(), Math.max(minPageWidth, Math.round(width)));
    page.current!.style.width = `${painted}px`;
    divider.current!.setAttribute('aria-valuemin', String(minPageWidth));
    divider.current!.setAttribute('aria-valuemax', String(room()));
    divider.current!.setAttribute('aria-valuenow', String(painted));
  };
  // Moving the divider is what decides the width, so it is also what keeps it.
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

  return <div className="preview-scroll" ref={scroller}>
    <div className="preview-page-row">
      <article className="preview-markdown" ref={page}>
        <Markdown remarkPlugins={[remarkGfm]} skipHtml components={{ a: ({ href, children }) => <a href={href} onClick={(event) => {
          event.preventDefault();
          if (href) onLink(href);
        }}>{children}</a> }}>{text}</Markdown>
      </article>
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

type ScrollPosition = { x: number; y: number };
const scrollMessage = '__wangcaiPreviewScroll';
const updateMessage = '__wangcaiPreviewUpdate';
const readyMessage = '__wangcaiPreviewReady';
const openMessage = '__wangcaiPreviewOpen';
// Core's preview shell handles links on a freshly loaded document, but an in-place update replaces its listener.
const linkTracker = `window.addEventListener('click', (click) => {
    const node = click.composedPath().find((item) => item && /^(a|area)$/i.test(item.tagName ?? ''));
    if (!node) return;
    const href = (node.getAttribute('href') ?? node.getAttributeNS('http://www.w3.org/1999/xlink', 'href') ?? '').trim();
    if (href.startsWith('#')) return;
    click.preventDefault();
    let address;
    try { address = new URL(href, document.baseURI); } catch { return; }
    if (address.protocol === 'http:' || address.protocol === 'https:') {
      window.parent.postMessage({ ${JSON.stringify(openMessage)}: address.href }, '*');
    }
  }, true);`;
// Reports the page's scroll position, keeps the preview shell's base font, and replaces the same frame's document when
// the watched file changes.
const pageTracker = ({ x, y }: ScrollPosition, followLinks: boolean) => `<script>(() => {
  const base = () => document.querySelector('style[data-wangcai-base]')
    ?? (document.head?.firstElementChild?.tagName === 'STYLE' ? document.head.firstElementChild : null);
  const report = () => window.parent.postMessage({ ${JSON.stringify(scrollMessage)}: { x: window.scrollX, y: window.scrollY } }, '*');
  window.addEventListener('scroll', report, { passive: true });
  const idle = new WeakMap();
  document.addEventListener('scroll', (event) => {
    const target = event.target instanceof Element ? event.target : document.documentElement;
    target.setAttribute('data-scrolling', '');
    clearTimeout(idle.get(target));
    idle.set(target, setTimeout(() => target.removeAttribute('data-scrolling'), 700));
  }, { capture: true, passive: true });
  ${followLinks ? linkTracker : ''}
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

// The document asks for its content once, when it loads; the listener goes in before the frame loads, which is when
// the document asks for what to show.
function HtmlFrame({ text }: { text: string }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const scroll = useRef<ScrollPosition>({ x: 0, y: 0 });
  const latest = useRef(text);
  const sent = useRef<string | null>(null);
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
      if (!readyEver.current && sent.current === latest.current) { untracked.current = true; return; }
      setGeneration((value) => value + 1);
    }, 1000);
  };
  const sync = () => {
    const target = frame.current?.contentWindow;
    if (!target || !shell.current) return;
    if (untracked.current) { untracked.current = false; setGeneration((value) => value + 1); return; }
    if (!ready.current) return;
    const next = latest.current;
    if (sent.current === next) return;
    sent.current = next;
    ready.current = false;
    arm();
    target.postMessage({ [updateMessage]: next + pageTracker(scroll.current, true) }, '*');
  };

  useLayoutEffect(() => {
    latest.current = text;
    sync();
  }, [text]);
  useLayoutEffect(() => {
    shell.current = false;
    ready.current = false;
    readyEver.current = false;
    untracked.current = false;
    sent.current = null;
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
        arm();
        target.postMessage(next + pageTracker(scroll.current, false), '*');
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
      if (typeof href === 'string' && /^https?:/i.test(href)) {
        void context.host.open(href).catch((error: Error) => context.notify.error(error.message));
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
  const offChanged = ui.ui.subscribe<string>('changed', (holder) => {
    for (const tab of tabs.values()) {
      const current = tab.visit;
      if (current?.holder === holder) { scheduleRefresh(tab, current); break; }
    }
  });
  return () => { offWorkspace(); offOpen(); offChanged(); waiting.clear(); };
}
