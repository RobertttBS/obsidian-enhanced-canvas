import {
    Menu,
} from "obsidian";
import { around } from "monkey-around";

import EnhancedCanvas from "../main";
import { Canvas, Position } from "../Canvas";
import { getAnyCanvas, isRecord } from "./CanvasUtils";
import { AdvancedTagSuggestModal } from "./AdvancedTagSuggestModal";

type ShowCreationMenuFn = (this: Canvas, menu: Menu, position: Position, ...args: unknown[]) => unknown;

/**
 * Adds a Canvas context-menu action for importing all markdown files that match
 * a selected tag.
 */
export class CanvasTagImport {
    private plugin: EnhancedCanvas;
    private patched = false;
    private menus = new WeakSet<Menu>();

    constructor(plugin: EnhancedCanvas) {
        this.plugin = plugin;
    }

    register(): void {
        this.plugin.registerLazyPatcher(() => this.patchCanvasCreationMenu());
    }

    private patchCanvasCreationMenu(): boolean {
        if (this.patched) return true;

        const canvas = getAnyCanvas(this.plugin.app);
        if (!canvas) return false;
        const proto = Reflect.getPrototypeOf(canvas);
        if (!isRecord(proto) || typeof proto.showCreationMenu !== "function") return false;

        const plugin = this.plugin;
        const addMenuItem = (menu: Menu, c: Canvas, position: Position) => this.addMenuItem(menu, c, position);
        const uninstall = around(proto as { showCreationMenu: ShowCreationMenuFn }, {
            showCreationMenu: (next: ShowCreationMenuFn) => {
                return function(this: Canvas, menu: Menu, position: Position, ...args: unknown[]) {
                    const result = Reflect.apply(next, this, [menu, position, ...args]);
                    addMenuItem(menu, this, position);
                    return result;
                };
            }
        });

        plugin.register(uninstall);
        this.patched = true;
        return true;
    }

    private addMenuItem(menu: Menu, canvas: Canvas, position: Position): void {
        if (!canvas || canvas.readonly || this.menus.has(menu)) return;
        this.menus.add(menu);

        menu.addItem((item) => {
            item
                .setTitle("Add notes by tag...")
                .setIcon("hashtag")
                .setSection("create")
                .onClick(() => {
                    new AdvancedTagSuggestModal(this.plugin.app, this.plugin, canvas, position).open();
                });
        });
    }
}
