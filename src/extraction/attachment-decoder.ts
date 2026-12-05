import { SaxesParser } from 'saxes';
import { unzipSync } from 'fflate';
import type * as PdfJs from 'pdfjs-dist';
const MIB = 1024 * 1024;
export const MAX_TEXT = 100_000;
export type FileFormat = 'pdf' | 'docx' | 'text';
function plainText(bytes: Uint8Array): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('shift_jis', { fatal: true }).decode(bytes);
  }
}
function wordText(bytes: Uint8Array): string {
  const target = 'word/document.xml';
  const xml = unzipSync(bytes, {
    filter: (entry) => entry.name === target && entry.originalSize <= 4 * MIB,
  })[target];
  if (!xml) throw new Error('word_text_unavailable');
  const parser = new SaxesParser({ xmlns: true });
  const paragraphs: string[] = [];
  const active: number[] = [];
  let textDepth = 0;
  let length = 0;
  parser.on('opentag', (tag) => {
    if (tag.local === 'p') active.push(paragraphs.push('') - 1);
    if (tag.local === 't') textDepth++;
  });
  parser.on('closetag', (tag) => {
    if (tag.local === 'p') active.pop();
    if (tag.local === 't') textDepth--;
  });
  const append = (text: string) => {
    if (!textDepth || !active.length) return;
    length += active.length * text.length;
    if (length > MAX_TEXT) throw new Error('word_text_limit');
    for (const i of active) paragraphs[i] += text;
  };
  parser.on('text', append);
  parser.on('cdata', append);
  parser.write(new TextDecoder().decode(xml)).close();
  return paragraphs.join('\n');
}
async function readPdfPages(
  task: PdfJs.PDFDocumentLoadingTask,
  signal?: AbortSignal,
): Promise<string> {
  const doc = await task.promise;
  if (doc.numPages > 80) throw new Error('pdf_page_limit');
  const pages: string[] = [];
  let length = 0;
  for (let n = 1; n <= doc.numPages; n++) {
    signal?.throwIfAborted();
    const page = await doc.getPage(n);
    const content = await page.getTextContent();
    const text = content.items
      .map((item) => ('str' in item ? item.str + (item.hasEOL ? '\n' : '') : ''))
      .join('');
    page.cleanup();
    length += text.length;
    if (length > MAX_TEXT) throw new Error('pdf_text_limit');
    pages.push(text);
  }
  const text = pages.join('\n');
  if (!text.trim()) throw new Error('pdf_no_text');
  return text;
}

interface PdfParser {
  readonly url: string;
  readonly worker: PdfJs.PDFWorker;
  readonly port: Worker | null;
}

let idleParser: PdfParser | null = null;
let idleTimer: ReturnType<typeof setTimeout> | undefined;

function disposeParser(parser: PdfParser): void {
  parser.worker.destroy();
  // pdf.js owns workers it creates internally. Caller-provided ports belong to us.
  parser.port?.terminate();
}

function clearIdleParser(): void {
  clearTimeout(idleTimer);
  if (idleParser) {
    idleParser.port?.removeEventListener('error', clearIdleParser);
    disposeParser(idleParser);
  }
  idleParser = null;
}

function borrowParser(pdf: typeof PdfJs, url: string): PdfParser {
  if (idleParser?.url === url) {
    const parser = idleParser;
    parser.port?.removeEventListener('error', clearIdleParser);
    idleParser = null;
    clearTimeout(idleTimer);
    return parser;
  }
  clearIdleParser();
  pdf.GlobalWorkerOptions.workerSrc = url;
  // Nested workers lack window.location, which pdf.js uses to resolve the default port.
  const port = 'document' in globalThis ? null : new Worker(url, { type: 'module' });
  try {
    return { url, port, worker: port ? pdf.PDFWorker.create({ port }) : new pdf.PDFWorker() };
  } catch (error) {
    port?.terminate();
    throw error;
  }
}

async function pdfText(
  bytes: Uint8Array<ArrayBuffer>,
  pdfBase: string,
  signal?: AbortSignal,
): Promise<string> {
  const pdf: typeof PdfJs = await import(new URL('pdf.min.mjs', pdfBase).href);
  signal?.throwIfAborted();
  const parser = borrowParser(pdf, new URL('pdf.worker.min.mjs', pdfBase).href);
  let reusable = false;
  try {
    const task = pdf.getDocument({
      data: bytes,
      worker: parser.worker,
      isEvalSupported: false,
      useWasm: false,
      useSystemFonts: false,
      useWorkerFetch: true,
      cMapUrl: new URL('cmaps/', pdfBase).href,
      cMapPacked: true,
    });
    const stop = new AbortController();
    const stopped = new Promise<never>((_resolve, reject) => {
      stop.signal.addEventListener('abort', () => reject(stop.signal.reason), { once: true });
    });
    const abort = () => stop.abort(new Error('body_fetch_cancelled'));
    const portFailed = () => stop.abort(new Error('pdf_worker_unavailable'));
    const timeout = setTimeout(() => stop.abort(new Error('pdf_read_timeout')), 20_000);
    signal?.addEventListener('abort', abort, { once: true });
    parser.port?.addEventListener('error', portFailed, { once: true });
    let cleanup: Promise<void> | undefined;
    try {
      const text = await Promise.race([readPdfPages(task, signal), stopped]);
      cleanup = task.destroy();
      await Promise.race([cleanup, stopped]);
      reusable = true;
      return text;
    } catch (error) {
      // A dead worker cannot acknowledge cleanup. Retire its exclusive lease immediately.
      void (cleanup ?? task.destroy()).catch(() => undefined);
      throw error;
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', abort);
      parser.port?.removeEventListener('error', portFailed);
    }
  } finally {
    if (reusable && !idleParser) {
      idleParser = parser;
      parser.port?.addEventListener('error', clearIdleParser, { once: true });
      idleTimer = setTimeout(clearIdleParser, 30_000);
    } else disposeParser(parser);
  }
}

export async function decodeAttachment(
  kind: FileFormat,
  file: Blob,
  pdfBase: string,
  signal?: AbortSignal,
): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  signal?.throwIfAborted();
  return kind === 'pdf'
    ? pdfText(bytes, pdfBase, signal)
    : kind === 'docx'
      ? wordText(bytes)
      : plainText(bytes);
}
