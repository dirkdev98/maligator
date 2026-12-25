// An import of a name loads the file the catalog gives for it, so a server links no
// HTTP client. Only an import of the whole namespace loads this file.
export { fetch, proxy } from "./client.ts";
export { serve, serveAsset } from "./serve.ts";
