/** layers.bin access (render/cut/): the finer surface of a cut-paper study, fetched once by
 * whichever thread draws it (the worker, or the page without one). */
import { decodeLayers, layersSize, type Layers, type LayersMeta } from "../render/cut/data";
import { gridBytes } from "./elevation";

const cache = new Map<string, Promise<Layers>>();

export function loadLayers(url: string, meta: LayersMeta): Promise<Layers> {
  let p = cache.get(url);
  if (!p) {
    p = gridBytes(url, layersSize(meta)).then((b) => decodeLayers(new Uint8Array(b), meta));
    p.catch(() => cache.delete(url));
    cache.set(url, p);
  }
  return p;
}
