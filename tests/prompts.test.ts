import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadPrompt } from "../src/prompts.ts";

test("projet, spécialisation, plugin et socle composent ou remplacent les instructions", t => {
  const dir = mkdtempSync(join(tmpdir(), "factory-prompts-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "project");
  const plugin = join(dir, "plugin");
  const m = { root, usine: dir, pluginRoots: [plugin] };
  const path = "prompts/ouvrier.md";
  const common = loadPrompt(m, path);
  for (const [base, label] of [[plugin, "plugin"], [join(dir, "factory"), "factory"], [root, "project"]]) {
    mkdirSync(join(base, "prompts"), { recursive: true });
    writeFileSync(join(base, path), label + " {{super}}");
  }
  assert.equal(loadPrompt(m, path), "project factory plugin " + common);
  writeFileSync(join(root, path), "remplacement");
  assert.equal(loadPrompt(m, path), "remplacement");
  writeFileSync(join(root, "absent.md"), "{{super}}");
  assert.throws(() => loadPrompt(m, "absent.md"), /parent introuvable/);
});
