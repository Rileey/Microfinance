/** Installs `ts-resolver.mjs`. Used by `npm test` via `--import`. */
import { register } from "node:module";

register("./ts-resolver.mjs", import.meta.url);
