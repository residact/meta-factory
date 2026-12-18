import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { execFileSync } from "node:child_process";

const target = resolve(process.argv[2] ?? ".");
const name = basename(target);
if (!/^[a-z][a-z0-9-]*-factory$/.test(name) || !process.argv[2])
  throw new Error("Usage : node --import tsx examples/create-factory.ts ../publication-factory");
const core = resolve(import.meta.dirname, "..");
const { dependencies, devDependencies } = JSON.parse(readFileSync(join(core, "package.json"), "utf8"));
mkdirSync(target); // Refuser tout remplacement, y compris d'un répertoire vide.
cpSync(join(import.meta.dirname, "specialization"), target, { recursive: true });
function json(file: string, value: unknown) {
  writeFileSync(join(target, file), JSON.stringify(value, null, 2) + "\n");
}
json("package.json", {
  name, private: true, type: "module", engines: { node: ">=24" },
  scripts: { start: "node --import tsx factory/main.ts", check: "tsc --noEmit", test: "node --import tsx --test factory/example.test.ts" },
  dependencies: { "meta-factory": "file:" + relative(target, core), express: dependencies.express, tsx: dependencies.tsx },
  devDependencies,
});
json("tsconfig.json", { compilerOptions: { strict: true, target: "ES2023", module: "NodeNext",
  noEmit: true, allowImportingTsExtensions: true, skipLibCheck: true, types: ["node"] }, include: ["factory/**/*.ts"] });
writeFileSync(join(target, ".gitignore"), "node_modules/\n.usine/\n.env\n");
writeFileSync(join(target, "AGENTS.md"), "Lire le guide des extensions dans " + relative(target, core) + "/docs/FACTORY.md avant modification.\n");
for (const file of ["CLAUDE.md", "GEMINI.md"]) writeFileSync(join(target, file), "Lire et appliquer AGENTS.md.\n");
execFileSync("git", ["init", "-q", "-b", "main"], { cwd: target });
console.log("Factory créée dans", target, "— npm install puis npm run check, npm test et npm start.");
