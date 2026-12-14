// Regenerates src/entities.ts from the WHATWG named character references (dev-only dependency).
import { characterEntities as e } from "character-entities";
import fs from "node:fs";
const parts = Object.entries(e).map(([k, v]) => k + " " + [...v].map((c) => c.codePointAt(0).toString(36)).join(","));
const src = fs.readFileSync(new URL("../src/entities.ts", import.meta.url), "utf8");
fs.writeFileSync(new URL("../src/entities.ts", import.meta.url), src.replace(/const DATA = ".*";/, "const DATA = " + JSON.stringify(parts.join("|")) + ";"));
console.log(parts.length, "entities");
