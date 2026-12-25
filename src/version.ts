import { readFileSync } from "node:fs";

// `../package.json` resolves correctly from both `src/` and `dist/`.
const pkg = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
) as { version: string };

export const VERSION: string = pkg.version;
