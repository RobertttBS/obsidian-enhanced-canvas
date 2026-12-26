export interface EnhancedCanvasSettings {
    showReleaseNotes: boolean;
    previousRelease: string;
    enableFrontmatter: boolean;
    enableCustomCSS: boolean;
    /** Auto-write edge labels into the source note's properties when a canvas is saved. */
    enableEdgeLabelProperties: boolean;

    defaultTextNodeWidth: number;
    defaultTextNodeHeight: number;
    defaultFileNodeWidth: number;
    defaultFileNodeHeight: number;

    autoResizeOnSplit: boolean;
    chooseHeadingLevelOnSplit: boolean;
    maxAutoResizeHeight: number;

    enableImageTextSearch: boolean;
    imageTextInCoreSearch: boolean;
    /** imageTextInCoreSearch was turned on once for users who had the old default (off) saved. */
    coreSearchTurnedOn: boolean;
}

export const DEFAULT_SETTINGS: EnhancedCanvasSettings = {
    showReleaseNotes: true,
    previousRelease: "0.0.0",
    enableFrontmatter: true,
    enableCustomCSS: true,
    enableEdgeLabelProperties: false,

    defaultTextNodeWidth: 250,
    defaultTextNodeHeight: 60,
    defaultFileNodeWidth: 400,
    defaultFileNodeHeight: 400,

    autoResizeOnSplit: true,
    chooseHeadingLevelOnSplit: false,
    maxAutoResizeHeight: 1000,

    enableImageTextSearch: true,
    imageTextInCoreSearch: true,
    coreSearchTurnedOn: false,
};
