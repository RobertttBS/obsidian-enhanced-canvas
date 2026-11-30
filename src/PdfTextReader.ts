import { loadPdfJs, TFile, Vault } from 'obsidian';
import { isRecord } from './CanvasUtils';
import type { OcrLine } from './OcrTypes';

interface PdfTextItem {
    str?: string;
    hasEOL?: boolean;
}

interface PdfTextContent {
    items: PdfTextItem[];
}

interface PdfPageProxy {
    getTextContent(): Promise<PdfTextContent>;
    cleanup(): void;
}

interface PdfDocumentProxy {
    numPages: number;
    destroy(): Promise<void>;
    getPage(i: number): Promise<PdfPageProxy>;
}

interface PdfLoadingTask {
    promise: Promise<PdfDocumentProxy>;
}

interface PdfDocumentInitParams {
    data: ArrayBuffer;
    password?: string;
    cMapUrl: string;
    cMapPacked: boolean;
}

interface PdfJsLib {
    getDocument(src: PdfDocumentInitParams): PdfLoadingTask;
}

function isPdfJsLib(value: unknown): value is PdfJsLib {
    return isRecord(value) && typeof value.getDocument === 'function';
}

/**
 * Math fonts without a Unicode map give control characters for − · ×: unsearchable noise.
 * A tab separates words, so it becomes a space instead.
 */
function stripControlChars(line: string): string {
    let out = '';
    for (let i = 0; i < line.length; i++) {
        const code = line.charCodeAt(i);
        if (code === 9) {
            out += ' ';
        } else if (code >= 0x20 && code !== 0x7f) {
            out += line[i];
        }
    }
    return out.trim();
}

/**
 * A PDF's embedded text with Obsidian's own pdf.js: no OCR, so a scanned PDF indexes as empty.
 * Measured on 302 PDFs against macOS PDFKit (docs/design-ocr-index-per-device.md): same text, a bit faster.
 * 'locked' = needs a password (none given, or a wrong one). Only a user password locks: an owner password
 * (no printing, copying…) opens without one.
 */
export async function readPdf(
    vault: Vault,
    file: TFile,
    isAlive: () => boolean,
    password?: string,
): Promise<OcrLine[] | null | 'locked'> {
    let doc: PdfDocumentProxy | undefined;
    try {
        const rawPdfJs: unknown = await loadPdfJs();
        if (!isPdfJsLib(rawPdfJs)) throw new Error('pdf.js unavailable');
        // Without the CMaps, CJK text in CID fonts (e.g. LaTeX output) comes out mostly empty. Same URL as Obsidian's PDF view.
        const pdf = doc = await rawPdfJs.getDocument({
            data: await vault.readBinary(file),
            password,
            cMapUrl: '/lib/pdfjs/cmaps/',
            cMapPacked: true,
        }).promise;
        const lines: OcrLine[] = [];
        for (let i = 1; i <= pdf.numPages; i++) {
            if (!isAlive()) return null; // disabled or rebuilding: the caller drops this batch
            const page = await pdf.getPage(i);
            let cur = '';
            const flush = () => {
                for (const t of cur.split(/\r\n|\r|\n/)) {
                    const s = stripControlChars(t);
                    if (s) lines.push([s, i]);
                }
                cur = '';
            };
            for (const it of (await page.getTextContent()).items) {
                cur += it.str ?? '';
                if (it.hasEOL) flush();
            }
            flush();
            page.cleanup();
        }
        return lines;
    } catch (e: unknown) {
        if (isRecord(e) && e.name === 'PasswordException') return 'locked'; // retrying without a password won't change that
        console.error('Enhanced Canvas OCR: reading the PDF failed', file.path, e);
        return null;
    } finally {
        void doc?.destroy();
    }
}
