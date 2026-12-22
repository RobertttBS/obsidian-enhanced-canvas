import { defineConfig, globalIgnores } from "eslint/config";
import obsidianmd from "eslint-plugin-obsidianmd";
import tseslint from "typescript-eslint";

export default defineConfig([
  globalIgnores(["node_modules", "main.js", "esbuild.config.mjs", "scripts", "Attachments", "docs"]),
  ...obsidianmd.configs.recommended,
  {
    files: ["**/*.ts"],
    plugins: { "@typescript-eslint": tseslint.plugin },
    rules: {
      // Zero any / @ts-ignore / non-null assertions: extend Canvas.d.ts and use
      // src/CanvasUtils.ts runtime guards instead (see AGENTS.md Conventions).
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/no-non-null-assertion": "error",
      "@typescript-eslint/ban-ts-comment": ["error", {
        "ts-ignore": true,
        "ts-expect-error": true,
        "ts-nocheck": true,
        "ts-check": false,
      }],
      // Use randomId in src/utils.ts instead of Math.random().
      "no-restricted-properties": ["error", {
        object: "Math",
        property: "random",
        message: "Use randomId from src/utils.ts instead of Math.random().",
      }],
    },
  },
  {
    languageOptions: {
      parserOptions: {
        projectService: { allowDefaultProject: ["eslint.config.*", "src/ocr-worker.js"] },
      },
    },
  },
]);
