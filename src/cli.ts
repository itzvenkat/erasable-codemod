#!/usr/bin/env node
import { EXIT_CODES } from "./errors.js";
import { HELP_TEXT } from "./help.js";
import { VERSION } from "./version.js";

function main(argv: readonly string[]): number {
  // Options end at `--`; --help / --version take precedence over everything else.
  const endOfOptions = argv.indexOf("--");
  const options = endOfOptions === -1 ? argv : argv.slice(0, endOfOptions);
  if (options.includes("--help") || options.includes("-h")) {
    process.stdout.write(`${HELP_TEXT}\n`);
    return EXIT_CODES.OK;
  }
  if (options.includes("--version") || options.includes("-v")) {
    process.stdout.write(`${VERSION}\n`);
    return EXIT_CODES.OK;
  }
  process.stderr.write("erasable-codemod: not implemented yet; try --help\n");
  return EXIT_CODES.USAGE;
}

process.exitCode = main(process.argv.slice(2));
