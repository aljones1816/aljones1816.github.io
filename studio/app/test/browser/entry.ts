/** Bundle entry for the browser tests: the pipeline and the metadata inspector, as `window.P`. */
export { processImage, checkOriginal, canEncodeWebp, MediaError } from "../../src/media/pipeline.ts";
export { inspect, hasPrivateMetadata } from "../../../worker/src/imagemeta.ts";
