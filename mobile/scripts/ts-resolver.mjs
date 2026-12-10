/**
 * Lets Node's test runner resolve the extensionless relative imports the app
 * uses everywhere else.
 *
 * Metro requires `./foo`; Node's ESM resolver requires `./foo.ts`. Rather than
 * write one style in the files tests touch and another in the rest -- which is
 * the sort of split that quietly decides which code gets tested -- this hook
 * teaches Node the bundler's rule for relative paths only. Node still resolves
 * packages, and an import that matches no file still fails.
 */
import { existsSync } from "node:fs";
import { dirname, resolve as resolvePath } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const EXTENSIONS = [".ts", ".tsx", "/index.ts", "/index.tsx"];

export async function resolve(specifier, context, nextResolve) {
  if (specifier.startsWith(".") && context.parentURL?.startsWith("file:")) {
    const base = resolvePath(dirname(fileURLToPath(context.parentURL)), specifier);
    if (!existsSync(base)) {
      for (const extension of EXTENSIONS) {
        const candidate = `${base}${extension}`;
        if (existsSync(candidate)) {
          return nextResolve(pathToFileURL(candidate).href, context);
        }
      }
    }
  }
  return nextResolve(specifier, context);
}
