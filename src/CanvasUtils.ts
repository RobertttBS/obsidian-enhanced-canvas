import { App, ItemView, MetadataCache, TFile } from 'obsidian';
import { Canvas, CanvasNode, CanvasView } from '../Canvas';

export function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseJsonUnknown(raw: string): unknown {
    return JSON.parse(raw) as unknown;
}

export function getErrorMessage(error: unknown): string {
    if (error instanceof Error) return error.message || error.name;
    if (typeof error === 'string') return error;
    if (isRecord(error) && typeof error.message === 'string') return error.message;
    try {
        return JSON.stringify(error) ?? String(error);
    } catch {
        return String(error);
    }
}

export function getFrontmatterRecord(metadataCache: MetadataCache, file: TFile): Record<string, unknown> | undefined {
    const fm: unknown = metadataCache.getFileCache(file)?.frontmatter;
    return isRecord(fm) ? fm : undefined;
}

export function isCanvasView(view: unknown): view is CanvasView {
    return view instanceof ItemView && view.getViewType() === 'canvas' && 'canvas' in view && isRecord(view.canvas);
}

export function getActiveCanvas(app: App): Canvas | null {
    const view = app.workspace.getActiveViewOfType(ItemView);
    return isCanvasView(view) ? view.canvas : null;
}

export function getAnyCanvas(app: App): Canvas | null {
    for (const leaf of app.workspace.getLeavesOfType('canvas')) {
        if (isCanvasView(leaf.view)) {
            return leaf.view.canvas;
        }
    }
    return null;
}

export function selectCanvasNodes(canvas: Canvas, nodes: Iterable<CanvasNode>): void {
    canvas.deselectAll();
    for (const node of nodes) {
        canvas.select(node);
    }
}

export function generateNonEmbedLink(app: App, targetFile: TFile, sourcePath: string): string {
    return app.fileManager.generateMarkdownLink(targetFile, sourcePath).replace(/^!(\[\[.*\]\])$/, '$1');
}

export function createMockEvent(): { preventDefault: () => void; stopPropagation: () => void } {
    return {
        preventDefault: () => {},
        stopPropagation: () => {},
    };
}

export function stripCanvasExtension(name: string): string {
    return name.endsWith('.canvas') ? name.slice(0, -'.canvas'.length) : name;
}
