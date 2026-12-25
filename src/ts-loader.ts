import { createRequire } from "node:module";
import type * as TS from "typescript";
import { CodemodError, toCodemodError } from "./errors.js";

let cachedTs: typeof TS | undefined;

/** Validates that a TypeScript version string is `>= 5.8`, throwing `CodemodError` (`INTERNAL`) otherwise. */
export function assertSupportedTsVersion(version: string): void {
  const match = /^(\d+)\.(\d+)/.exec(version.trim());
  const major = match?.[1] !== undefined ? Number(match[1]) : Number.NaN;
  const minor = match?.[2] !== undefined ? Number(match[2]) : Number.NaN;
  if (!Number.isInteger(major) || !Number.isInteger(minor) || major < 5 || (major === 5 && minor < 8)) {
    throw new CodemodError(
      "INTERNAL",
      `Unsupported TypeScript version "${version}"; requires TypeScript >= 5.8`,
    );
  }
}

/** Lazily loads and memoizes the bundled `typescript` compiler API. */
export function loadTs(): typeof TS {
  if (cachedTs !== undefined) {
    return cachedTs;
  }
  let loaded: typeof TS;
  try {
    const req = createRequire(import.meta.url);
    loaded = req("typescript") as typeof TS;
  } catch (error) {
    throw toCodemodError(error);
  }
  assertSupportedTsVersion(loaded.version);
  cachedTs = loaded;
  return loaded;
}
