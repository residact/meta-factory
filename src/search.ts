import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
const SKIP_DIRS = new Set([".git", ".cache", ".usine", "node_modules"]);
const TEXT_EXTS = new Set([".ts", ".tsx", ".jsx", ".py", ".rs", ".gd", ".wgsl", ".cs", ".js", ".mjs", ".html", ".css", ".glsl", ".json", ".md", ".yaml", ".yml", ".sculta"]);

/** Cherche les occurrences d'un symbole dans les dossiers du projet (sépare tests et code, sans shell). */
export function searchUsagesInDir(
  rootDir: string,
  symbol: string,
  subdirs: string[] = ["tests", "src"],
  maxResults = 60,
): { tests: string[]; code: string[]; truncated: boolean } {
  const needle = symbol.trim();
  const tests: string[] = [];
  const code: string[] = [];
  let truncated = false;
  if (!needle) return { tests, code, truncated };

  const visit = (dir: string, isTestBucket: boolean) => {
    if (truncated || !existsSync(dir)) return;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (truncated) return;
      if (SKIP_DIRS.has(ent.name) || ent.name.startsWith(".")) continue;
      const full = join(dir, ent.name);
      if (ent.isDirectory()) {
        visit(full, isTestBucket || ent.name === "tests");
      } else if (ent.isFile()) {
        const dot = ent.name.lastIndexOf(".");
        if (dot < 0 || !TEXT_EXTS.has(ent.name.slice(dot).toLowerCase())) continue;
        let text: string;
        try {
          if (statSync(full).size > 512_000) continue;
          text = readFileSync(full, "utf8");
        } catch { continue; }
        if (!text.includes(needle)) continue;
        const rel = relative(rootDir, full);
        const lines = text.split("\n");
        for (let i = 0; i < lines.length; i++) {
          if (!lines[i]!.includes(needle)) continue;
          const hit = `${rel}:${i + 1}: ${lines[i]!.trim().slice(0, 140)}`;
          if (isTestBucket || rel.includes("/tests/") || rel.startsWith("tests/")) tests.push(hit);
          else code.push(hit);
          if (tests.length + code.length >= maxResults) { truncated = true; return; }
        }
      }
    }
  };

  for (const sub of subdirs) {
    const clean = sub.replace(/^\/+|\/+$/g, "");
    if (!clean || clean.includes("..")) continue;
    visit(join(rootDir, clean), clean === "tests" || clean.startsWith("tests/") || clean.includes("/tests"));
  }
  return { tests, code, truncated };
}
