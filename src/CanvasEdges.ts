import { App } from 'obsidian';
import { CanvasEdgeData } from 'obsidian/canvas';
import { Canvas, CanvasNode } from '../Canvas';
import { randomId } from './utils';

/**
 * Scans the selected nodes to identify underlying file references and automatically
 * generates visual connections where valid links exist between files but edges are
 * currently missing on the canvas.
 */
export function createMissingEdgesFromLinks(app: App, canvas: Canvas): void {
	const selectedNodes = Array.from(canvas.selection);
	const fileNodes = selectedNodes.filter((node) => Boolean(node?.filePath));
	if (fileNodes.length < 2) return;

	const resolvedLinks = app.metadataCache.resolvedLinks;
	const currentData = canvas.getData();
	if (!Array.isArray(currentData.edges)) {
		currentData.edges = [];
	}

	const existingEdgesMap = new Map<string, CanvasEdgeData>();
	for (const edge of currentData.edges) {
		existingEdgesMap.set(`${edge.fromNode}->${edge.toNode}`, edge);
	}

	const filePathToNodeMap = new Map<string, CanvasNode>();
	for (const node of fileNodes) {
		if (node.filePath) {
			filePathToNodeMap.set(node.filePath, node);
		}
	}

	const newEdges: CanvasEdgeData[] = [];

	for (const sourceNode of fileNodes) {
		if (!sourceNode.filePath) continue;
		const links = resolvedLinks[sourceNode.filePath];
		if (!links) continue;

		for (const targetPath of Object.keys(links)) {
			const targetNode = filePathToNodeMap.get(targetPath);
			if (targetNode && targetNode !== sourceNode) {
				const edgeKey = `${sourceNode.id}->${targetNode.id}`;
				if (!existingEdgesMap.has(edgeKey)) {
					// No sides: Canvas picks the nearest ones itself on import.
					const newEdge: CanvasEdgeData = { id: randomId(), fromNode: sourceNode.id, toNode: targetNode.id };
					newEdges.push(newEdge);
					existingEdgesMap.set(edgeKey, newEdge);
				}
			}
		}
	}

	if (newEdges.length > 0) {
		currentData.edges.push(...newEdges);
		canvas.setData(currentData);
		canvas.requestSave(false);
	}
}

/**
 * Recomputes the connection anchor points for all edges contained within the
 * current selection to ensure optimal visual alignment and routing.
 */
export function optimizeEdgesBetweenSelectedNodes(canvas: Canvas): void {
	const selectedNodes = Array.from(canvas.selection);
	if (selectedNodes.length < 2) return;

	const currentData = canvas.getData();
	if (!Array.isArray(currentData.edges)) return;

	const selectedNodeIds = new Set(selectedNodes.map((node) => node.id));

	// Edge.setData recomputes any missing side with Canvas's own nearest-side rule.
	let didUpdateEdges = false;
	for (const edge of currentData.edges) {
		if (selectedNodeIds.has(edge.fromNode) && selectedNodeIds.has(edge.toNode)) {
			delete edge.fromSide;
			delete edge.toSide;
			didUpdateEdges = true;
		}
	}

	if (didUpdateEdges) {
		canvas.setData(currentData);
		canvas.requestSave(false);
	}
}

export function deleteEdges(canvas: Canvas): void {
	const selectedNodes = Array.from(canvas.selection);
	if (selectedNodes.length === 0) return;

	const selectedNodeIds = new Set(selectedNodes.map((node) => node.id));
	const currentData = canvas.getData();
	if (!Array.isArray(currentData.edges)) return;

	const edgeCount = currentData.edges.length;
	currentData.edges = currentData.edges.filter((edge) => {
		return !(selectedNodeIds.has(edge.fromNode) && selectedNodeIds.has(edge.toNode));
	});
	// Nothing removed: skip the empty undo entry and save.
	if (currentData.edges.length === edgeCount) return;

	canvas.setData(currentData);
	canvas.requestSave(false);
}
