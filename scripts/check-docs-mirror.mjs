// AGENTS.md and CLAUDE.md are kept byte-identical (AGENTS.md for Codex,
// CLAUDE.md for Claude Code). Fail loudly if they drift.
import { readFileSync } from "node:fs";

const agents = readFileSync(new URL("../AGENTS.md", import.meta.url));
const claude = readFileSync(new URL("../CLAUDE.md", import.meta.url));
if (!agents.equals(claude)) {
  console.error("AGENTS.md and CLAUDE.md differ. Mirror the edit into both files.");
  process.exit(1);
}
