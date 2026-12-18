import { FactoryNode, Network, ToolCatalog, worker, type Contract } from "meta-factory";
import { loadPrompt } from "meta-factory/prompts";

function text(value: unknown) {
  if (typeof value !== "string" || !value.trim()) throw new Error("Texte obligatoire");
  return value;
}

export const correction: Contract<string, string> = {
  name: "publication.correction/v1", input: text, output: text,
};

export function createPublication() {
  const network = new Network();
  const publisher = new FactoryNode("publication", network);
  const editor = new FactoryNode("publication/correction", network);
  const catalog = new ToolCatalog<{ name: string; run: (s: string) => string }>()
    .add({ name: "espaces", run: s => s.trim() }, { name: "ponctuation", run: s => s.replaceAll("...", "…") });
  const staff = {
    correcteur: worker({ tools: ["espaces"], prompt: "prompts/ouvrier.md" }, { tools: ["ponctuation"] }),
  };
  const roles = Object.entries(staff).map(([id, profile]) => ({
    id, tools: profile.tools, instructions: profile.prompts.map(path => loadPrompt({
      root: process.env.PROJECT_DIR || import.meta.dirname + "/../project",
      usine: import.meta.dirname + "/..",
    }, path)).join("\n"),
  }));
  editor.use({
    id: "correction",
    install(node) {
      node.handle(correction, input => catalog.resolve(staff.correcteur.tools).reduce((s, tool) => tool.run(s), input));
    },
  });
  return { publisher, editor, roles };
}
