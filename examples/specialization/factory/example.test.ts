import test from "node:test";
import assert from "node:assert/strict";
import { correction, createPublication } from "./domain.ts";

test("la sous-factory applique les outils du correcteur", async () => {
  const { publisher, editor, roles } = createPublication();
  assert.ok(roles[0].instructions.length);
  assert.equal(await publisher.request(editor.address, correction, "  Bravo... ", "doc/1"), "Bravo…");
  await assert.rejects(publisher.request(editor.address, correction, "", "doc/2"));
  editor.disconnect();
  await assert.rejects(publisher.request(editor.address, correction, "Bravo", "doc/3"));
  publisher.disconnect();
});
