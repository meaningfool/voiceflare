// Loads `.md` modules as their text in Node, as Alchemy's `Text` rule loads them in a Worker.
// Alchemy's plan imports a stack's module graph in Node, whose loader refuses the extension
// ("Unknown file extension"), and Lab's Effect-native Worker module is part of that graph. `pnpm
// dev` registers this in every Node process it starts (stack/textModules.register.ts); the
// harness's Vite configuration loads them for its tests (stack/vitest.config.ts).
import { readFileSync } from "node:fs";

/** The extensions Lab's Worker imports as text. */
const textModuleExtensions = [".md"];

export const isTextModule = (path: string) =>
  textModuleExtensions.some((extension) => path.endsWith(extension));

/** A module whose default export is the file's text. */
export const textModuleSource = (path: string) =>
  `export default ${JSON.stringify(readFileSync(path, "utf8"))};`;
