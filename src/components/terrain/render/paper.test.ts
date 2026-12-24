import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { SITE_PAPER_HEX } from "./paper.ts";

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");

test("the terrain's page colour is the site's --color-paper", () => {
  const css = /--color-paper:\s*(#[0-9a-f]{6})/i.exec(read("../../../styles/global.css"))?.[1];
  assert.equal(css?.toUpperCase(), SITE_PAPER_HEX);
  assert.match(read("../../../layouts/BaseLayout.astro"), new RegExp(`theme-color" content="${SITE_PAPER_HEX}"`, "i"));
});
