// src/SendToCanvas.ts

import {
    TFile,
    App,
    FuzzySuggestModal,
    MarkdownView,
    Notice,
} from "obsidian";

import EnhancedCanvas from '../main';
import { AllCanvasNodeData, CanvasData } from '../Canvas';
import { isCanvasView, isRecord, parseJsonUnknown } from './CanvasUtils';
import { randomId } from './utils';

const DEFAULT_NODE_X = -200;
const DEFAULT_NODE_Y = -200;
const NODE_GAP = 100;

/**
 * Orchestrates the workflow for pushing active markdown context into Canvas workspaces, 
 * managing the lifecycle of target canvas selection and providing interface feedback 
 * to streamline the integration of textual notes into visual boards.
 */
export class SendToCanvas {
    plugin: EnhancedCanvas;

    constructor(plugin: EnhancedCanvas) {
        this.plugin = plugin;
    }

    selectedCanvas: TFile | null = null;
    statusBarItemEl: HTMLElement | null = null;

    handleSendToCanvas(): void {
        const currentFile = this.getCurrentMarkdownFile();

        if (!currentFile) {
            new Notice("Please open a Markdown file to send to the Canvas.");
            return;
        }
        
        this.promptCanvasSelectionAndInsert(currentFile);
    }

    handleSendToSelectedCanvas(): void {
        const currentFile = this.getCurrentMarkdownFile();

        if (!currentFile) {
            new Notice("Please open a Markdown file to send to the Canvas.");
            return;
        }

        if (this.selectedCanvas) {
            void this.addFileNodeToCanvas(currentFile, this.selectedCanvas);
            new Notice(`Using previously selected Canvas: ${this.selectedCanvas.name}`);
        } else {
            new Notice("No Canvas selected yet. Choose one now.");
            this.promptCanvasSelectionAndInsert(currentFile);
        }
    }

    getCurrentMarkdownFile(): TFile | null {
        const view = this.plugin.app.workspace.getActiveViewOfType(MarkdownView);
        if (!view?.file || view.file.extension !== 'md') return null;
        return view.file;
    }

    promptCanvasSelectionAndInsert(targetFile: TFile) {
        const canvasFiles = this.getCanvasFiles();

        if (!canvasFiles.length) {
            new Notice("No Canvas files found in vault.");
            return;
        }

        const modal = new CanvasFileSuggestModal(
            this.plugin.app,
            canvasFiles,
            (canvasFile: TFile) => {    
                this.selectedCanvas = canvasFile;
                this.updateStatusBar();

                void this.addFileNodeToCanvas(targetFile, canvasFile);
            },
        );
        modal.open();
    }
    
    /**
     * Incorporates a file into a Canvas board as a visual node and establishes a bidirectional reference between the document and the workspace.
     *
     * @param targetFile - The file to be added to the visualization.
     * @param canvasFile - The target Canvas file.
     */
    async addFileNodeToCanvas(targetFile: TFile, canvasFile: TFile): Promise<void> {
        if (!canvasFile || !canvasFile.name) return;

        const openLeaf = this.plugin.app.workspace.getLeavesOfType('canvas').find(
            (leaf) => isCanvasView(leaf.view) && leaf.view.file?.path === canvasFile.path
        );
        const openCanvas = openLeaf && isCanvasView(openLeaf.view) ? openLeaf.view.canvas : null;

        if (openCanvas) {
            const canvasData: CanvasData = openCanvas.getData();
            if (!Array.isArray(canvasData.nodes)) canvasData.nodes = [];
            if (!Array.isArray(canvasData.edges)) canvasData.edges = [];

            const existingNode = canvasData.nodes.find((node) => node.type === 'file' && node.file === targetFile.path);
            if (existingNode) {
                new Notice(`${targetFile.basename} already exists in Canvas.`);
                return;
            }

            const newNode = this.createNodeAtBottom(targetFile, canvasData.nodes);
            canvasData.nodes.push(newNode);

            try {
                openCanvas.setData(canvasData);
                // setData already pushed the undo snapshot.
                openCanvas.requestSave(false);

                // Basename-matched and idempotent; for an open canvas the addNode patch already queued the same write.
                this.plugin.addProperty({ file: targetFile.path }, canvasFile);
                new Notice(`Added ${targetFile.basename} to Canvas: ${canvasFile.basename}`);
            } catch (e) {
                new Notice(`Failed to add to Canvas: ${canvasFile.name}`);
                console.error("Canvas Modify Error:", e);
            }
            return;
        }

        const result: { outcome: 'added' | 'exists' | 'invalid' } = { outcome: 'added' };
        try {
            await this.plugin.app.vault.process(canvasFile, (canvasContent) => {
                let parsed: unknown;
                try {
                    parsed = parseJsonUnknown(canvasContent || '{"nodes":[], "edges":[]}');
                } catch (e) {
                    console.error("Canvas JSON Parse Error:", e);
                    result.outcome = 'invalid';
                    return canvasContent;
                }
                if (!isRecord(parsed)) {
                    result.outcome = 'invalid';
                    return canvasContent;
                }

                const rawNodes: unknown[] = Array.isArray(parsed.nodes) ? (parsed.nodes as unknown[]) : [];
                const rawEdges: unknown[] = Array.isArray(parsed.edges) ? (parsed.edges as unknown[]) : [];
                const exists = rawNodes.some((node) => isRecord(node) && node.type === 'file' && node.file === targetFile.path);
                if (exists) {
                    result.outcome = 'exists';
                    return canvasContent;
                }

                const positionedNodes = rawNodes.filter(isRecord);
                const newNode = this.createNodeAtBottom(targetFile, positionedNodes);
                result.outcome = 'added';
                return JSON.stringify({ ...parsed, nodes: [...rawNodes, newNode], edges: rawEdges }, null, '\t'); // Obsidian's own canvas indentation
            });
        } catch (e) {
            new Notice(`Failed to add to Canvas: ${canvasFile.name}`);
            console.error("Canvas Modify Error:", e);
            return;
        }

        if (result.outcome === 'invalid') {
            new Notice(`Error reading Canvas JSON for ${canvasFile.name}.`);
            return;
        }
        if (result.outcome === 'exists') {
            new Notice(`${targetFile.basename} already exists in Canvas.`);
            return;
        }

        // Closed canvas: no addNode patch runs, so this is the only frontmatter write.
        this.plugin.addProperty({ file: targetFile.path }, canvasFile);
        new Notice(`Added ${targetFile.basename} to Canvas: ${canvasFile.basename}`);
    }

    /**
     * Creates a new node for a file at the bottom of the canvas.
     *
     * @param file - The file to create a node for.
     * @param existingNodes - The existing nodes in the canvas.
     * @returns The new node.
     */
    createNodeAtBottom(file: TFile, existingNodes: readonly { y?: unknown; height?: unknown }[]): AllCanvasNodeData {
        const id = randomId();
        const width = this.plugin.settings.defaultFileNodeWidth;
        const height = this.plugin.settings.defaultFileNodeHeight;

        const bottomEdges = existingNodes
            .filter((node): node is { y: number; height: number } =>
                typeof node.y === 'number' && Number.isFinite(node.y) &&
                typeof node.height === 'number' && Number.isFinite(node.height)
            )
            .map((node) => node.y + node.height);

        const startY = bottomEdges.length > 0
            ? Math.max(...bottomEdges) + NODE_GAP
            : DEFAULT_NODE_Y;

        return {
            id: id,
            x: DEFAULT_NODE_X,
            y: startY,
            width: width,
            height: height,
            type: "file",
            file: file.path,
        };
    }
    
    getCanvasFiles(): TFile[] {
        return this.plugin.app.vault.getFiles().filter((file) => file.extension === "canvas");
    }
    
    updateStatusBar(): void {
        const file = this.selectedCanvas;
        
        if (file) {
            if (!this.statusBarItemEl) {
                this.statusBarItemEl = this.plugin.addStatusBarItem();
                this.statusBarItemEl.addClass("scs-status-canvas");
                
                this.plugin.registerDomEvent(this.statusBarItemEl, 'click', (evt) => this.handleStatusBarClick(evt));
            }
            
            this.statusBarItemEl.empty();
            this.statusBarItemEl.setText(`Selected Canvas: ${file.name}`);
            this.statusBarItemEl.title = `Click to clear selection: ${file.name}`;
            this.statusBarItemEl.addClass("is-active"); 
            
        } else {
            this.clearStatusBar();
        }
    }
    
    handleStatusBarClick(evt: MouseEvent): void {
        evt.preventDefault();
        this.clearSelectedCanvas();
    }
    
    clearSelectedCanvas(showNotice = true): void {
        if (this.selectedCanvas) {
            const fileName = this.selectedCanvas.name;
            this.selectedCanvas = null; 
            this.clearStatusBar(); 
            
            if (showNotice) {
                new Notice(`Cleared selected Canvas: ${fileName}`);
            }

        } else if (showNotice) {
            new Notice("No Canvas file is currently selected.");
        }
    }
    
    clearStatusBar(): void {
        if (this.statusBarItemEl) {
            this.statusBarItemEl.remove();
            this.statusBarItemEl = null; 
        }
    }
}

class CanvasFileSuggestModal extends FuzzySuggestModal<TFile> {
    files: TFile[];
    onSelect: (file: TFile) => void;

    constructor(app: App, files: TFile[], onSelect: (file: TFile) => void) {
        super(app);
        this.files = files;
        this.onSelect = onSelect;
        this.setPlaceholder("Select a Canvas file...");
    }

    getItems(): TFile[] {
        return this.files;
    }

    getItemText(file: TFile): string {
        return file.path;
    }

    onChooseItem(file: TFile, _evt: MouseEvent | KeyboardEvent): void {
        this.onSelect(file);
        this.close();
    }
}
