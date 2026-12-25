#!/usr/bin/env node
import { runUtility } from "./index.js";

const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  console.log("Usage: erasable-codemod [--json] [--strict] <input>");
  process.exit(0);
}
if (args.includes("--version") || args.includes("-v")) {
  console.log("0.1.0");
  process.exit(0);
}

const asJson = args.includes("--json");
const strict = args.includes("--strict");
const positional = args.filter((a) => !a.startsWith("-")).join(" ");

try {
  const output = runUtility(positional, { strict });
  if (asJson) {
    console.log(JSON.stringify({ ok: true, output }));
  } else {
    console.log(output);
  }
} catch (err) {
  const message = err instanceof Error ? err.message : String(err);
  if (asJson) {
    console.error(JSON.stringify({ ok: false, error: message }));
  } else {
    console.error(message);
  }
  process.exit(1);
}
