import { EventRef, ItemView, Menu, TFile } from "obsidian"
import type { CanvasData } from "obsidian/canvas"

export type { AllCanvasNodeData, CanvasData, CanvasEdgeData, CanvasNodeData } from "obsidian/canvas"

declare module "obsidian" {
  interface App {
    /** Per-vault identifier used by Obsidian to key localStorage. */
    appId?: string
  }
  interface Workspace {
    on(name: 'canvas:node-menu', callback: (menu: Menu, node: CanvasNode) => unknown, ctx?: unknown): EventRef
  }
  interface MarkdownPostProcessorContext {
    /** Container element (e.g. `.cm-callout`) when post-processing a Live Preview widget. */
    containerEl?: HTMLElement
  }
  interface MetadataCache {
    getBacklinksForFile(file: TFile): { data: Map<string, unknown[]> }
    /** Includes parent tags of nested tags; skips "Excluded files". */
    getTags(): Record<string, number>
    /** True if the path matches Settings → Files and links → Excluded files. */
    isUserIgnored?(path: string): boolean
  }
  interface WorkspaceParent {
    /** True for a tab group in "Stacked tabs" mode. */
    isStacked?: boolean
  }
}

export interface Size {
  width: number
  height: number
}

export interface BBox {
  minX: number
  minY: number
  maxX: number
  maxY: number
}

export interface Position {
  x: number
  y: number
}

/** Reverse-engineered Canvas internals — only the members this plugin uses. */
export interface Canvas {
  view: CanvasView
  config: CanvasConfig

  getData(): CanvasData
  setData(data: CanvasData): void

  nodes: Map<string, CanvasNode>

  readonly: boolean

  /** Root element of the canvas; pointer events whose target is it hit empty canvas. */
  wrapperEl: HTMLElement

  selection: Set<CanvasNode>
  deselectAll(): void
  select(node: CanvasNode): void
  zoomToSelection(): void
  /** Fits the viewport to a canvas-space box (1.1× padding, zoom capped at 1). */
  zoomToBbox(bbox: BBox): void

  createFileNode(options: { [key: string]: unknown }): CanvasNode

  // Patched by this plugin (registerCanvasAutoLink).
  addNode(node: CanvasNode): void
  removeNode(node: CanvasNode): void
  addEdge(edge: CanvasEdge): void
  removeEdge(edge: CanvasEdge): void
  dragTempNode(dragEvent: unknown, nodeSize: Size, onDropped: (position: Position) => void): void

  requestSave(save?: boolean): void
  /** Debounced (250ms) history push that requestSave() queues. */
  requestPushHistory?: { cancel(): void }

  // Custom flag set by the clear() patch so node/edge removal hooks can skip
  // cleanup during a full canvas clear.
  isClearing?: boolean
  clear?(): void
  showCreationMenu?(menu: Menu, pos: Position, ...args: unknown[]): unknown
}

export interface CanvasConfig {
  defaultTextNodeDimensions: Size
  defaultFileNodeDimensions: Size
}

export interface CanvasView extends ItemView {
  file: TFile
  canvas: Canvas
  showSearch?(): void
}

export interface CanvasNode {
  id: string
  canvas: Canvas

  nodeEl: HTMLElement

  file?: TFile
  /** Path string for file-backed nodes; mirrors CanvasNodeData.file. */
  filePath?: string
  /** Heading/block subpath of a file node ("" when it shows the whole file). */
  subpath?: string
  /** Body text for text nodes; undefined for non-text nodes. */
  text?: string

  x: number
  y: number
  width: number
  height: number

  /** False while content is swapped for a placeholder (off-screen / zoomed below breakpoint). */
  isContentMounted?: boolean
  /** When true the canvas won't unmount/detach the node (native link nodes use this). */
  alwaysKeepLoaded?: boolean
  attach?(): void
  render?(): void
  mountContent?(): void
  /** Markdown child of text/file nodes; file nodes fill it via async loadFile(). */
  child?: {
    previewMode?: { renderer?: { onRendered(cb: () => void): void } }
    loadFile?(): Promise<void>
  } | null
  autoHeightEnabled?: boolean
  _autoHeightTimer?: number | null
  onResizeDblclick?(event: unknown, direction: string): void
  onResizePointerdown?(event: unknown, direction: string): void
  blur?(): void
  moveAndResize(bbox: Position & Size): void
  getBBox(): BBox
}

export interface CanvasEdge {
  canvas: Canvas

  from: {
    node: CanvasNode
  }
  to: {
    node: CanvasNode
  }
  update?(): void
}
