import { FileSystemAdapter, Platform, TFile, Vault } from 'obsidian';
import { isRecord, parseJsonUnknown } from './CanvasUtils';
import { AV_BLOCKED, CJK_GAP, KillVerdict, MARKER_LINGER, OcrBlock, OcrEngine, OcrLine, isOcrLine } from './OcrTypes';

// macOS's built-in JavaScript for Automation calls Vision.framework (runs on the Neural
// Engine). Nothing to ship or install: osascript is on every Mac. PDFs don't go through it: see readPdf.
const OCR_SCRIPT = `ObjC.import('Vision');
function run(paths) {
  return JSON.stringify(paths.map(function (p) {
    try {
      var req = $.VNRecognizeTextRequest.alloc.init;
      req.recognitionLevel = 0; // accurate
      req.usesLanguageCorrection = true;
      // macOS 13+; older systems keep Vision's default languages.
      if (req.respondsToSelector('setAutomaticallyDetectsLanguage:')) req.automaticallyDetectsLanguage = true;
      var handler = $.VNImageRequestHandler.alloc.initWithURLOptions($.NSURL.fileURLWithPath(p), $({}));
      if (!handler.performRequestsError($([req]), null)) return null; // unreadable image, not "no text"
      var res = req.results, lines = [];
      for (var i = 0; i < res.count; i++) {
        var o = res.objectAtIndex(i), c = o.topCandidates(1), b = o.boundingBox;
        if (c.count) lines.push([c.objectAtIndex(0).string.js, b.origin.x, 1 - b.origin.y - b.size.height, b.size.width, b.size.height]);
      }
      return lines;
    } catch (e) { return null; } // script error, not "no text": the caller must not index it as empty
  }));
}`;

// Windows 10/11: Windows.Media.Ocr through Windows PowerShell 5.1 (powershell.exe, on every install;
// PowerShell 7 can't load WinRT types). The script itself goes in on stdin (`-Command -`), not as
// -EncodedCommand: an encoded command line is what antivirus/EDR flags first. So the paths can't use stdin:
// winOcrScript() puts them in the script as JSON. Writes the same JSON shape as
// OCR_SCRIPT. Exit 2 = no OCR language installed; exit 3 = Constrained Language Mode (AppLocker/WDAC), where
// the .NET calls below are blocked — checked first, before anything that mode forbids. Both set `broken`.
// Engine: the user's first Chinese/Japanese/Korean language (Settings order) that has OCR, else the first installed
// CJK OCR language (system order, not the user's), else the first user-profile one. One engine
// reads one language; a CJK engine still reads Latin text, an English one drops every CJK character silently.
// JSON is written by hand: ConvertTo-Json in 5.1 can wrap arrays in {"value":…,"Count":…}.
// PowerShell variable names are case-insensitive: $w would overwrite $W, so the word loop uses $wd.
// Stdin is run statement by statement, like typed input: one try block makes the whole script a single statement
// (so an error can't fall through to the next line), and the blank line at the end is what completes it.
const WIN_OCR_SCRIPT = `try {
if ($ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage') { exit 3 }
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1' } | Select-Object -First 1
function Await($op, [Type]$t) { $task = $asTask.MakeGenericMethod($t).Invoke($null, @($op)); [void]$task.Wait(-1); $task.Result }
$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics, ContentType = WindowsRuntime]
$null = [Windows.Graphics.Imaging.SoftwareBitmap, Windows.Graphics, ContentType = WindowsRuntime]
$null = [Windows.System.UserProfile.GlobalizationPreferences, Windows.System.UserProfile, ContentType = WindowsRuntime]
$null = [Windows.Globalization.Language, Windows.Globalization, ContentType = WindowsRuntime]
$cjk = @([Windows.System.UserProfile.GlobalizationPreferences]::Languages | Where-Object { $_ -match '^(zh|ja|ko)' } | ForEach-Object { New-Object Windows.Globalization.Language $_ } | Where-Object { [Windows.Media.Ocr.OcrEngine]::IsLanguageSupported($_) }) + @([Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages | Where-Object { $_.LanguageTag -match '^(zh|ja|ko)' }) | Select-Object -First 1
$engine = if ($cjk) { [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($cjk) } else { [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages() }
if ($null -eq $engine) { [Console]::Error.Write('No OCR language installed.'); exit 2 }
$max = [Windows.Media.Ocr.OcrEngine]::MaxImageDimension
$inv = [Globalization.CultureInfo]::InvariantCulture
function N($v) { ([double]$v).ToString('R', $inv) }
$paths = ConvertFrom-Json '__PATHS__' # assigned first: 5.1 emits the array as one object, so @(...) would nest it
$out = foreach ($p in $paths) {
  $fs = $null; $b = $null
  try {
    $fs = [IO.File]::OpenRead($p)
    $d = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync([IO.WindowsRuntimeStreamExtensions]::AsRandomAccessStream($fs))) ([Windows.Graphics.Imaging.BitmapDecoder])
    $k = [Math]::Min(1.0, $max / [Math]::Max($d.PixelWidth, $d.PixelHeight)) # larger images are rejected
    $tr = New-Object Windows.Graphics.Imaging.BitmapTransform
    $tr.ScaledWidth = [uint32][Math]::Max(1, [Math]::Floor($d.PixelWidth * $k))
    $tr.ScaledHeight = [uint32][Math]::Max(1, [Math]::Floor($d.PixelHeight * $k))
    $b = Await ($d.GetSoftwareBitmapAsync([Windows.Graphics.Imaging.BitmapPixelFormat]::Bgra8, [Windows.Graphics.Imaging.BitmapAlphaMode]::Premultiplied, $tr, [Windows.Graphics.Imaging.ExifOrientationMode]::RespectExifOrientation, [Windows.Graphics.Imaging.ColorManagementMode]::DoNotColorManage)) ([Windows.Graphics.Imaging.SoftwareBitmap])
    $r = Await ($engine.RecognizeAsync($b)) ([Windows.Media.Ocr.OcrResult])
    $W = $b.PixelWidth; $H = $b.PixelHeight
    $ls = foreach ($l in $r.Lines) {
      $x0 = [double]::MaxValue; $y0 = [double]::MaxValue; $x1 = 0.0; $y1 = 0.0
      foreach ($wd in $l.Words) { $q = $wd.BoundingRect; $x0 = [Math]::Min($x0, $q.X); $y0 = [Math]::Min($y0, $q.Y); $x1 = [Math]::Max($x1, $q.X + $q.Width); $y1 = [Math]::Max($y1, $q.Y + $q.Height) }
      '[' + (ConvertTo-Json ([string]$l.Text)) + ',' + (N ($x0 / $W)) + ',' + (N ($y0 / $H)) + ',' + (N (($x1 - $x0) / $W)) + ',' + (N (($y1 - $y0) / $H)) + ']'
    }
    '[' + ($ls -join ',') + ']'
  } catch { 'null' } finally { if ($b) { $b.Dispose() }; if ($fs) { $fs.Dispose() } }
}
[Console]::Out.Write('[' + ($out -join ',') + ']')
} catch { [Console]::Error.Write([string]$_); exit 1 }

`;

/** WIN_OCR_SCRIPT for these paths. ASCII-only JSON (\uXXXX escapes), so the console code page can't garble a path. */
function winOcrScript(paths: string[]) {
    const json = JSON.stringify(paths).replace(/[\u0080-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
    // A function, so `$` in a path isn't a replacement pattern; '' is a literal ' in a single-quoted PowerShell string.
    return WIN_OCR_SCRIPT.replace('__PATHS__', () => json.replace(/'/g, "''"));
}

// Files outside the vault (README: "Files outside the vault"). Sync fs on purpose: a write that's still queued when
// EDR kills the process is lost, and so is localStorage, which Chromium flushes to disk later.
// Node modules don't exist on mobile: loaded once by loadNode() on desktop, before enable(). Called earlier (or on
// mobile), the getters throw; every caller outside the scan path catches.
let node: { fs: typeof import('fs'); path: typeof import('path'); os: typeof import('os'); cp: typeof import('child_process') } | null = null;

export async function loadNode(): Promise<void> {
    // First statement, `isDesktop` not `isDesktopApp`: the Obsidian review bot's lint only accepts this exact guard.
    if (!Platform.isDesktop) return;
    if (node) return;
    const [fs, path, os, cp] = await Promise.all([import('fs'), import('path'), import('os'), import('child_process')]);
    node = { fs, path, os, cp };
}

const nodeMods = () => { if (!node) throw new Error('Enhanced Canvas OCR: Node modules not loaded'); return node; };
export const nodeFs = () => nodeMods().fs;
const nodePath = () => nodeMods().path;
const nodeOs = () => nodeMods().os;

/**
 * A Windows path PowerShell 5.1 can open past MAX_PATH (260) without LongPathsEnabled: `\\?\C:\…` or `\\?\UNC\server\…`.
 * Shorter paths are left alone. `\\?\` turns off normalization, so the path is resolved first (backslashes, no `.`/`..`).
 */
function longPath(p: string) {
    if (p.length < 260 || p.startsWith('\\\\?\\')) return p;
    const full = nodePath().win32.resolve(p);
    return full.startsWith('\\\\') ? `\\\\?\\UNC\\${full.slice(2)}` : `\\\\?\\${full}`;
}

/** Per vault, in the temp folder: present while a system OCR process runs (and MARKER_LINGER after). */
export const markerPath = (appId: string) => nodePath().join(nodeOs().tmpdir(), `enhanced-canvas-ocr-running-${appId}`);

/** Per computer, somewhere not synced, roaming or cleaned up: %LOCALAPPDATA% on Windows, Application Support on macOS. */
function killPath() {
    const path = nodePath(), os = nodeOs();
    const localAppData = typeof process !== 'undefined' ? process.env.LOCALAPPDATA : undefined;
    const base = Platform.isWin ? localAppData
        : Platform.isMacOS ? path.join(os.homedir(), 'Library', 'Application Support') : undefined;
    return path.join(base || os.tmpdir(), 'obsidian-enhanced-canvas', 'ocr-killed.json');
}

export function readKill(): KillVerdict | null {
    try {
        const v = parseJsonUnknown(nodeFs().readFileSync(killPath(), 'utf8'));
        return isRecord(v) && typeof v.kills === 'number' && v.kills > 0
            ? { kills: v.kills, continued: v.continued === true }
            : null;
    } catch { return null; } // none yet (or unreadable: same as before this guard existed)
}

export function writeKill(v: KillVerdict) {
    try {
        const fs = nodeFs(), p = killPath();
        fs.mkdirSync(nodePath().dirname(p), { recursive: true });
        fs.writeFileSync(p, JSON.stringify(v));
    } catch (e) { console.error('Enhanced Canvas OCR: saving the crash guard failed', e); }
}

export const unlinkQuiet = (p: string) => { try { nodeFs().unlinkSync(p); } catch { /* already gone */ } };

/** Hostname on desktop, falling back to OS label when unavailable or on mobile. */
export function nodeHostname(): string {
    try { const h = nodeOs().hostname(); if (h) return h; } catch { /* below */ }
    return Platform.isMacOS ? 'Mac' : Platform.isWin ? 'Windows' : Platform.isLinux ? 'Linux' : 'Computer';
}

export interface NativeOcrCallbacks {
    isAlive(): boolean;
    isEnabled(): boolean;
    onBlock(why: OcrBlock): void;
}

/** Manages the native system OCR child process, crash marker, and silent-kill counter. */
export class NativeOcrRunner {
    private proc: { kill(): void } | null = null;
    private markerTimer: number | null = null;
    silentRuns = 0; // Windows runs in a row that failed with no error text and weren't killed by us: a likely EDR kill

    stop(): void {
        this.proc?.kill();
        this.proc = null;
    }

    /** Removes this vault's crash marker now (sync), cancelling a pending delayed removal. */
    clearMarker(appId: string): void {
        if (this.markerTimer !== null) window.clearTimeout(this.markerTimer);
        this.markerTimer = null;
        if (Platform.isDesktop && node) unlinkQuiet(markerPath(appId));
    }

    /**
     * At startup: a marker left behind means Obsidian was closed while the system OCR ran (killed, most likely by EDR,
     * or a quit that fired no `quit` event).
     */
    checkMarker(
        appId: string,
        canChooseEngine: boolean,
        storedEngine: OcrEngine | null,
        saveEngine: (engine: OcrEngine) => void,
        currentEngine: () => OcrEngine,
    ): void {
        const p = markerPath(appId);
        if (!nodeFs().existsSync(p)) return;
        unlinkQuiet(p);
        if (canChooseEngine && storedEngine === null) saveEngine('system');
        if (currentEngine() === 'builtin') return;
        const prev = readKill();
        // A kill while the user had chosen to go on counts again; one already pending (another vault found it) doesn't.
        if (prev && !prev.continued) return;
        writeKill({ kills: (prev?.kills ?? 0) + 1, continued: false });
        console.warn('Enhanced Canvas OCR: Obsidian was closed while text recognition was running; it stays off until you choose.');
    }

    run(vault: Vault, files: TFile[], appId: string, cb: NativeOcrCallbacks): Promise<(OcrLine[] | null)[] | null> {
        const adapter = vault.adapter;
        if (!(adapter instanceof FileSystemAdapter)) return Promise.resolve(null);
        const { spawn } = nodeMods().cp;
        const paths = files.map((f) => Platform.isWin ? longPath(adapter.getFullPath(f.path)) : adapter.getFullPath(f.path));
        // A hung process must not stall indexing forever.
        const timeout = 20_000 + 2_000 * files.length;
        // Full path: a damaged PATH must not hide the PowerShell that every Windows 10/11 ships.
        const systemRoot = typeof process !== 'undefined' ? process.env.SystemRoot : undefined;
        const powershell = systemRoot ? `${systemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe` : 'powershell.exe';
        // Checked before every spawn, not only at startup: another vault on this computer may have found a kill since.
        if (readKill()?.continued === false) {
            cb.onBlock('killed');
            return Promise.resolve(null);
        }
        // The crash marker goes to disk before the spawn, synchronously: if EDR kills Obsidian now, it's already there.
        const marker = markerPath(appId);
        if (this.markerTimer !== null) window.clearTimeout(this.markerTimer);
        this.markerTimer = null;
        try {
            nodeFs().writeFileSync(marker, String(Date.now()));
        } catch (e) { console.warn('Enhanced Canvas OCR: couldn\'t write the crash marker', e); }
        const ended = (proc: object) => {
            // Disabled: disable() already removed it. A newer run: that run owns the marker now.
            if (!cb.isEnabled() || (this.proc && this.proc !== proc)) return;
            if (this.markerTimer !== null) window.clearTimeout(this.markerTimer);
            // Not at once: EDR may kill Obsidian just after the process ends, and a one-image run takes about a second.
            this.markerTimer = window.setTimeout(() => { this.markerTimer = null; unlinkQuiet(marker); }, MARKER_LINGER);
        };
        return new Promise((resolve) => {
            const proc = this.proc = Platform.isWin
                ? spawn(powershell, ['-NoProfile', '-NonInteractive', '-Command', '-'], { timeout, windowsHide: true })
                : spawn('osascript', ['-l', 'JavaScript', '-e', OCR_SCRIPT, ...paths], { timeout });
            if (Platform.isWin) proc.stdin?.end(winOcrScript(paths));
            let out = '', err = '';
            // Decode as one stream: a CJK character split across two chunks would otherwise be garbled.
            proc.stdout?.setEncoding('utf8');
            proc.stderr?.setEncoding('utf8');
            proc.stdout?.on('data', (d) => (out += d));
            proc.stderr?.on('data', (d) => (err += d));
            // 'close' may still follow 'error': handle only the first.
            let done = false;
            proc.on('error', (e: NodeJS.ErrnoException) => {
                if (done) return;
                done = true;
                this.silentRuns = 0;
                if (this.proc === proc) this.proc = null;
                ended(proc);
                // Couldn't start at all: missing, or refused by antivirus / Defender ASR (EPERM, EACCES, UNKNOWN).
                if (Platform.isWin && cb.isAlive()) cb.onBlock(e.code === 'ENOENT' ? 'missing' : 'blocked');
                console.error('Enhanced Canvas OCR:', e);
                resolve(null);
            });
            proc.on('close', (code, signal) => {
                if (done) return;
                done = true;
                if (this.proc === proc) this.proc = null;
                ended(proc);
                // A signal means our own kill (timeout or disable()); exit 2/3 or any stderr has a known cause.
                const silent = Platform.isWin && code !== 0 && code !== 2 && code !== 3 && signal === null && !err.trim();
                this.silentRuns = silent ? this.silentRuns + 1 : 0;
                try {
                    // No check for being killed from outside: on Windows that is just a nonzero code with no signal,
                    // and a signal only ever comes from our own kill (timeout, or disable() which changes gen).
                    if (Platform.isWin && cb.isAlive()) {
                        if (code === 2) cb.onBlock('no-language'); // every image would fail
                        else if (code === 3) cb.onBlock('constrained');
                        else if (AV_BLOCKED.test(err)) cb.onBlock('blocked');
                    }
                    // `-Command -` exits 0 on a parse-time failure (AMSI rejecting the script included): stderr, no output.
                    if (code !== 0 || (!out.trim() && err.trim())) throw new Error(err || `OCR process exited with ${code ?? signal}`);
                    const parsed = parseJsonUnknown(out);
                    if (!Array.isArray(parsed) || parsed.length !== files.length) {
                        throw new Error(`OCR returned ${Array.isArray(parsed) ? parsed.length : 'no'} results for ${files.length} images`);
                    }
                    const read: (OcrLine[] | null)[] = (parsed as unknown[]).map((entry) => {
                        if (!Array.isArray(entry)) return null;
                        const lines = (entry as unknown[]).filter(isOcrLine);
                        if (Platform.isWin) {
                            for (const x of lines) x[0] = x[0].replace(CJK_GAP, '$1');
                        }
                        return lines;
                    });
                    resolve(read);
                } catch (e) {
                    if (cb.isAlive()) console.error('Enhanced Canvas OCR:', e); // else killed by disable()
                    resolve(null);
                }
            });
        });
    }
}
