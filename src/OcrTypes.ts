import { TAbstractFile, TFile } from 'obsidian';
import { isRecord } from './CanvasUtils';

export const IMAGE_EXT = /^(png|jpe?g|heic|webp|gif|tiff?|bmp)$/i;
export const BATCH = 50; // files per OCR process run; keeps argv short and saves progress often
export const PDF_BATCH = 5; // at most this many PDFs per batch: a large one takes seconds, and progress is saved per batch
export const MOBILE_SCAN_DELAY = 10_000; // after layout ready, before a phone starts reading PDFs
// localStorage (per vault, per device): `failed`, `reread`, `readBy`, `pdfLockChecked`, `broken`, `blockedBy`
export const DEVICE_KEY = 'enhanced-canvas-ocr-device';
// localStorage (per vault, per device), Windows only: 'builtin' or 'system'. Empty = the default, 'builtin': PowerShell
// starts only once the user picks Windows OCR (settings, or "Keep using Windows OCR").
export const ENGINE_KEY = 'enhanced-canvas-ocr-engine';
export type OcrEngine = 'system' | 'builtin';

// Crash guard for the system OCR (docs/design-ocr-consent-and-crash-guard.md, part B).
export const MARKER_LINGER = 10_000; // ponytail: a guess; EDR may kill Obsidian just after PowerShell ends. Tune once seen on an XDR machine.
/** Device-wide verdict (KILL_FILE): `kills` = times Obsidian was found killed mid-run; `continued` = the user chose to keep using the system OCR since. */
export type KillVerdict = { kills: number; continued: boolean };

export const PAGE = 50; // results the modal shows at first, and adds per "Show more"
export const MB = (bytes: number) => Math.round(bytes / 1e6);

// Shared image text (docs/design-ocr-index-per-device.md §5.4): files in the config folder's top level, the only place
// there Obsidian Sync carries to phones (subfolders and plugin data aren't). Each desktop writes only its own files:
// a base `enhanced-canvas-ocr.<id>.json` (split into `.<id>.1.json`… past PART_BYTES) and a delta `.<id>.new.json`.
export const SHARED_FILE = /^enhanced-canvas-ocr\.([0-9a-f]+)(?:\.(new|\d+))?\.json$/;
export const SHARED_ID_KEY = 'enhanced-canvas-ocr-id'; // localStorage (per vault, per device): this device's id in the file names
export const SHARED_DELAY = 30_000; // a write waits for this much quiet, so a burst of changes uploads once
export const DELTA_BYTES = 200_000; // a larger delta is merged into the base
export const PART_BYTES = 4_000_000; // per file, under Obsidian Sync Standard's 5 MB
export const utf8Bytes = (s: string) => new TextEncoder().encode(s).length; // not s.length: CJK is 3 bytes in UTF-8

/** Image: [text, x, y, w, h], box normalized to the image, origin top-left. PDF: [text, page], page 1-based. */
export type OcrLine = [string, number, number, number, number] | [string, number];
/**
 * `pw`: a PDF that needs a password. 'locked' = not read yet (`l` is empty); 'unlocked' = read with a password
 * the user typed in PdfUnlockModal, which isn't kept anywhere, so Rebuild keeps this entry instead of re-reading it.
 */
export type OcrEntry = { m: number; l: OcrLine[]; pw?: 'locked' | 'unlocked' };
export type OcrIndex = Record<string, OcrEntry>;

/** One entry as the shared files store it: images only, so never `pw`. Also the text compared to skip a write. */
export const entryJson = (e: OcrEntry) => JSON.stringify({ m: e.m, l: e.l });
/** An image entry read from another device's file; `w` is that file's `writtenAt`. */
export type SharedEntry = { e: OcrEntry; w: number };
/** Another device's shared files: `files` = path → mtime when read, to skip unchanged files. */
export type SharedDevice = { name: string; writtenAt: number; files: Record<string, number>; entries: Map<string, SharedEntry> };
/** This device's shared files as last read or written: `base` = path → entryJson in the base, `delta` = the delta's body. */
export type OwnShared = { id: string; base: Map<string, string>; delta: string | null; files: Map<string, number> };
/** Shared files by device id. */
export type SharedList = Map<string, { path: string; part: string | undefined }[]>;
/** A delta's comparable part (no `writtenAt`): `items` are `"path":entryJson`, in path order. */
export const deltaBody = (items: string[], removed: string[]) => `"entries":{${items.join(',')}},"removed":${JSON.stringify([...removed].sort())}`;

export const isImageFile = (f: TAbstractFile | null): f is TFile => f instanceof TFile && IMAGE_EXT.test(f.extension);
/** By the path alone: an index entry's file may be gone. */
export const isImagePath = (p: string) => { const dot = p.lastIndexOf('.'); return dot > p.lastIndexOf('/') && IMAGE_EXT.test(p.slice(dot + 1)); };
/** Files in the index: images (OCR) and PDFs (their embedded text layer only; scanned pages stay unsearchable). */
export const isPdf = (f: TFile) => f.extension.toLowerCase() === 'pdf';
export const isIndexedFile = (f: TAbstractFile | null): f is TFile => isImageFile(f) || (f instanceof TFile && isPdf(f));

// Formats every OCR backend can decode. Windows needs Store codecs for HEIC (HEIF Image Extensions, not
// preinstalled) and WebP (may be removed on LTSC/debloated systems): only these formats can tell "OCR is broken".
export const ALWAYS_DECODABLE = /^(png|jpe?g|gif|tiff?|bmp)$/i;
export const NEEDS_CODEC = /^(heic|webp)$/i;

/** Why image OCR can't run at all, as opposed to one image failing. Each pauses image reading until Rebuild. */
export type OcrBlock = 'no-language' | 'constrained' | 'blocked' | 'stopped' | 'missing' | 'killed';
export const BLOCK_HINT: Record<OcrBlock, string> = {
    'no-language': 'Windows has no OCR language installed. Add one in Settings → Time & language → Language & region: pick a language → Language options → Optical character recognition.',
    'constrained': 'PowerShell runs in Constrained Language Mode, set by your organization\'s security policy (AppLocker or WDAC), which blocks Windows OCR. Only your IT administrator can allow it. PDFs are still indexed.',
    'blocked': 'PowerShell was blocked or stopped, most likely by antivirus or a company security policy. Allow powershell.exe for Obsidian, or ask your IT administrator. PDFs are still indexed.',
    'stopped': 'PowerShell kept closing without an error message, which usually means antivirus or endpoint security (EDR) stopped it. Allow powershell.exe for Obsidian, or ask your IT administrator. PDFs are still indexed.',
    'missing': 'Windows PowerShell (powershell.exe) wasn\'t found on this system. PDFs are still indexed.',
    // Shown by noticeKilled(), which has its own wording and buttons; this is for completeness.
    'killed': 'Obsidian was closed while the system\'s OCR was running, possibly by company security software. PDFs are still indexed.',
};
export const isOcrBlock = (v: unknown): v is OcrBlock => typeof v === 'string' && v in BLOCK_HINT;
// AMSI (Defender and most antivirus) refusing the script text.
export const AV_BLOCKED = /ScriptContainedMaliciousContent|malicious content|antivirus/i;

// Windows OCR puts a space between CJK characters; drop it so "中文" matches.
// No lookbehind: iOS before 16.4 can't parse one, and the whole plugin would fail to load. Replace with '$1'.
export const CJK_GAP = /([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u3000-\u303f\uff00-\uffef]) (?=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u3000-\u303f\uff00-\uffef])/gu;

export type FileKind = 'all' | 'image' | 'pdf';
export const KIND_LABELS: Record<FileKind, string> = { all: 'All', image: 'Images', pdf: 'PDFs' };
export type ImageTextResult = { path: string; hits: OcrLine[]; terms: string[]; n: number; kind: FileKind };
export type ImageTextSearchResult = { results: ImageTextResult[]; counts: Record<FileKind, number> };

export function isOcrLine(v: unknown): v is OcrLine {
    if (!Array.isArray(v)) return false;
    const arr = v as unknown[];
    if (arr.length !== 2 && arr.length !== 5) return false;
    return typeof arr[0] === 'string' && arr.slice(1).every((n) => typeof n === 'number');
}

/** Reads a stored entry: a malformed line is dropped, not the whole entry (one bad line must not hide the file). */
export function toOcrEntry(v: unknown): OcrEntry | undefined {
    if (!isRecord(v) || typeof v.m !== 'number' || !Array.isArray(v.l)) return undefined;
    const entry: OcrEntry = { m: v.m, l: (v.l as unknown[]).filter(isOcrLine) };
    if (v.pw === 'locked' || v.pw === 'unlocked') entry.pw = v.pw;
    return entry;
}

/** Draws a highlight box over each OCR line on an element laid over the image. */
export function drawOcrBoxes(container: HTMLElement, lines: OcrLine[]) {
    for (const l of lines) {
        if (l.length !== 5) continue; // PDF text has no box
        const [, x, y, w, h] = l;
        const box = container.createDiv('ec-ocr-box');
        box.setCssStyles({ left: `${x * 100}%`, top: `${y * 100}%`, width: `${w * 100}%`, height: `${h * 100}%` });
    }
}
