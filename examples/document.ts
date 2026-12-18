import { FactoryNode, Network, type Contract, workshops, dispatch } from "meta-factory";

function text(value: unknown) {
  if (typeof value !== "string") throw new Error("Texte attendu");
  return value;
}

const edit: Contract<string, string> = { name: "document.edit/v1", input: text, output: text };
const network = new Network();
const publisher = new FactoryNode("publication", network);
const editor = new FactoryNode("correction", network);
const typography = new FactoryNode("typographie", network);
typography.handle(edit, value => value.replaceAll("...", "…"));
editor.handle(edit, (value, message) =>
  editor.request("typographie", edit, value.trim(), message.requestId + "/typo"));

const chapters = ["  Préambule... ", " Conclusion... "];
publisher.use(workshops(() => chapters.map((chapter, i) => ({
  id: String(i),
  tasks: [{ id: String(i), priority: i, depends: [] }],
  status: () => "ready" as const,
  resource: task => task.id,
  validate: () => [],
  reject: async () => {},
  async start(task) {
    console.log(await publisher.request("correction", edit, chapter, "chapter/" + task.id));
  },
}))));
await publisher.request("publication", dispatch, chapters.length, "publication/1");
