import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";

const MAX_JS_BYTES = 120 * 1024;
const MAX_DTS_BYTES = 16 * 1024;

const JS_FILE_RE = /\.(?:m|c)?js$/;
const DTS_FILE_RE = /\.d\.(?:m|c)?ts$/;

const TS_BUNDLE_MARKERS = [
  { pattern: /node_modules\/typescript\b/, label: "node_modules/typescript" },
  { pattern: /\bversionMajorMinor\b/, label: "versionMajorMinor" },
  { pattern: /\bcreateTypeChecker\b/, label: "createTypeChecker" },
];

const DTS_TS_REF_MARKERS = [
  { pattern: /from\s+["']typescript["']/, label: 'from "typescript"' },
  { pattern: /import\s*\(\s*["']typescript["']\s*\)/, label: 'import("typescript")' },
  {
    pattern: /\/\/\/\s*<reference\s+types=["']typescript["']/,
    label: '/// <reference types="typescript"',
  },
];

function formatKiB(bytes) {
  return `${(bytes / 1024).toFixed(2)} KiB`;
}

function walkDist(dirUrl, displayPrefix, out) {
  const entries = readdirSync(dirUrl, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  for (const entry of entries) {
    const displayPath = `${displayPrefix}/${entry.name}`;
    if (entry.isDirectory()) {
      walkDist(new URL(`${entry.name}/`, dirUrl), displayPath, out);
    } else if (entry.isFile()) {
      const fileUrl = new URL(entry.name, dirUrl);
      const size = statSync(fileUrl).size;
      out.push({ displayPath, fileUrl, size });
    }
  }
}

const distUrl = new URL("../dist/", import.meta.url);
const failures = [];

if (!existsSync(distUrl)) {
  console.error("size check failed: dist/ does not exist. Run `pnpm build` first.");
  process.exitCode = 1;
} else {
  const files = [];
  walkDist(distUrl, "dist", files);

  const jsFiles = files.filter((file) => JS_FILE_RE.test(file.displayPath));
  const dtsFiles = files.filter((file) => DTS_FILE_RE.test(file.displayPath));

  const totalJsBytes = jsFiles.reduce((sum, file) => sum + file.size, 0);
  const totalDtsBytes = dtsFiles.reduce((sum, file) => sum + file.size, 0);

  if (jsFiles.length === 0) {
    failures.push("dist/ contains no JS output files.");
  }
  if (dtsFiles.length === 0) {
    failures.push("dist/ contains no .d.ts output files.");
  }

  if (totalJsBytes > MAX_JS_BYTES) {
    failures.push(
      `JS bundle size ${totalJsBytes} bytes (${formatKiB(totalJsBytes)}) exceeds budget of ${MAX_JS_BYTES} bytes (${formatKiB(MAX_JS_BYTES)}).`,
    );
  }
  if (totalDtsBytes > MAX_DTS_BYTES) {
    failures.push(
      `.d.ts size ${totalDtsBytes} bytes (${formatKiB(totalDtsBytes)}) exceeds budget of ${MAX_DTS_BYTES} bytes (${formatKiB(MAX_DTS_BYTES)}).`,
    );
  }

  for (const file of jsFiles) {
    const content = readFileSync(file.fileUrl, "utf8");
    for (const marker of TS_BUNDLE_MARKERS) {
      if (marker.pattern.test(content)) {
        failures.push(
          `typescript appears to be bundled in ${file.displayPath} (matched ${marker.label}).`,
        );
      }
    }
  }

  for (const file of dtsFiles) {
    const content = readFileSync(file.fileUrl, "utf8");
    for (const marker of DTS_TS_REF_MARKERS) {
      if (marker.pattern.test(content)) {
        failures.push(
          `declaration file ${file.displayPath} references typescript (matched ${marker.label}).`,
        );
      }
    }
  }

  console.log(
    `dist JS: ${jsFiles.length} file(s), ${totalJsBytes} bytes (${formatKiB(totalJsBytes)}) / ${formatKiB(MAX_JS_BYTES)}`,
  );
  console.log(
    `dist .d.ts: ${dtsFiles.length} file(s), ${totalDtsBytes} bytes (${formatKiB(totalDtsBytes)}) / ${formatKiB(MAX_DTS_BYTES)}`,
  );

  if (failures.length > 0) {
    for (const failure of failures) {
      console.error(`FAIL: ${failure}`);
    }
    process.exitCode = 1;
  } else {
    console.log("size check passed.");
  }
}
