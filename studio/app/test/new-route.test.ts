// SEC-09: /new/:collection creates a document only on a user action, never on a plain GET.
import { describe, expect, it, vi } from "vitest";
import { newView } from "../src/views/new.ts";
import type { Match } from "../src/router.ts";

function setup(user: boolean, collection = "notes") {
  const createDocument = vi.fn(async () => ({ id: "d1" }));
  const navigate = vi.fn(async () => true);
  const ctx = { api: { createDocument }, router: { navigate } } as never;
  const m: Match = { name: "new", params: { collection }, query: new URLSearchParams(), path: `/new/${collection}`, user };
  return { createDocument, navigate, run: () => newView(m, ctx) };
}

describe("/new/:collection", () => {
  it("does not create anything on a load or back/forward; the button does", async () => {
    const s = setup(false);
    const view = await s.run();
    expect(s.createDocument).not.toHaveBeenCalled();
    const button = view.el.querySelector<HTMLButtonElement>("[data-testid=start-writing]")!;
    expect(button.textContent).toBe("Start writing");
    button.click();
    button.click(); // a double click creates one document
    await vi.waitFor(() => expect(s.navigate).toHaveBeenCalledWith("/doc/d1", { replace: true }));
    expect(s.createDocument).toHaveBeenCalledTimes(1);
    expect(s.createDocument).toHaveBeenCalledWith("notes");
  });

  it("creates at once after an in-app link click", async () => {
    const s = setup(true, "projects");
    await s.run();
    expect(s.createDocument).toHaveBeenCalledWith("projects");
  });

  it("refuses an unknown collection", async () => {
    await expect(setup(false, "__proto__").run()).rejects.toThrow(/No collection/);
  });
});
