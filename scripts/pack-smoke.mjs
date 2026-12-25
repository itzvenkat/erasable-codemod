import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MAX_TARBALL_BYTES = 60 * 1024;
const ALLOWED_ROOT_FILES = new Set(["README.md", "LICENSE", "package.json"]);
const REQUIRED_FILES = [
  "README.md",
  "LICENSE",
  "package.json",
  "dist/index.js",
  "dist/index.d.ts",
  "dist/cli.js",
];
const EXPECTED_EXPORTS = [
  "CodemodError",
  "EXIT_CODES",
  "VERSION",
  "auditTsconfig",
  "createUnifiedDiff",
  "runCodemod",
  "transformSource",
];
const EXPECTED_EXIT_CODES = {
  OK: 0,
  FINDINGS: 1,
  USAGE: 2,
  PROJECT: 3,
  INTERNAL: 4,
};

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const pkg = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8"));
const failures = [];

function isAllowedPackedPath(filePath) {
  if (ALLOWED_ROOT_FILES.has(filePath)) return true;
  if (filePath.startsWith("dist/")) {
    const segments = filePath.split("/");
    return !segments.includes("..");
  }
  return false;
}

const cacheDir = mkdtempSync(path.join(tmpdir(), "erasable-codemod-pack-"));
try {
  const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
  const result = spawnSync(
    npmCmd,
    ["pack", "--dry-run", "--json", "--cache", cacheDir],
    {
      cwd: repoRoot,
      encoding: "utf8",
      env: { ...process.env, npm_config_cache: cacheDir },
    },
  );

  if (result.error) {
    failures.push(`Failed to run npm pack: ${result.error.message}`);
  } else if (result.status !== 0) {
    const details = (result.stderr || result.stdout || "").trim();
    failures.push(`npm pack --dry-run --json exited with code ${result.status}: ${details}`);
  } else {
    let parsed;
    try {
      parsed = JSON.parse(result.stdout);
    } catch (err) {
      failures.push(`Failed to parse npm pack JSON output: ${err instanceof Error ? err.message : String(err)}`);
    }

    if (!Array.isArray(parsed) || parsed.length < 1) {
      failures.push("npm pack --dry-run --json returned an empty or non-array result.");
    } else {
      const packInfo = parsed[0];
      if (typeof packInfo.size !== "number" || packInfo.size > MAX_TARBALL_BYTES) {
        failures.push(
          `Tarball size ${packInfo.size} bytes exceeds budget of ${MAX_TARBALL_BYTES} bytes (60 KiB).`,
        );
      }

      const fileList = Array.isArray(packInfo.files) ? packInfo.files : [];
      const packedPaths = new Set();

      for (const entry of fileList) {
        const filePath = entry?.path;
        if (typeof filePath !== "string" || !isAllowedPackedPath(filePath)) {
          failures.push(`Unexpected file in tarball: ${String(filePath)}`);
        } else {
          packedPaths.add(filePath);
        }
      }

      for (const required of REQUIRED_FILES) {
        if (!packedPaths.has(required)) {
          failures.push(`Missing required file in tarball: ${required}`);
        }
      }

      const cliSource = readFileSync(path.join(repoRoot, "dist", "cli.js"), "utf8");
      if (!cliSource.startsWith("#!/usr/bin/env node\n")) {
        failures.push("dist/cli.js is missing the required #!/usr/bin/env node shebang.");
      }

      if (failures.length === 0) {
        const distIndexUrl = new URL("../dist/index.js", import.meta.url).href;
        const mod = await import(distIndexUrl);
        const actualExports = Object.keys(mod).sort();

        if (JSON.stringify(actualExports) !== JSON.stringify(EXPECTED_EXPORTS)) {
          failures.push(
            `Unexpected dist/index.js exports: got [${actualExports.join(", ")}], expected [${EXPECTED_EXPORTS.join(", ")}].`,
          );
        }
        if (mod.VERSION !== pkg.version) {
          failures.push(`VERSION mismatch: got ${String(mod.VERSION)}, expected ${pkg.version}.`);
        }
        for (const fnName of [
          "runCodemod",
          "transformSource",
          "auditTsconfig",
          "createUnifiedDiff",
          "CodemodError",
        ]) {
          if (typeof mod[fnName] !== "function") {
            failures.push(`Expected export '${fnName}' to be a function, got ${typeof mod[fnName]}.`);
          }
        }
        if (JSON.stringify(mod.EXIT_CODES) !== JSON.stringify(EXPECTED_EXIT_CODES)) {
          failures.push(
            `EXIT_CODES mismatch: got ${JSON.stringify(mod.EXIT_CODES)}, expected ${JSON.stringify(EXPECTED_EXIT_CODES)}.`,
          );
        }

        if (failures.length === 0) {
          console.log(
            `pack:smoke passed: ${packInfo.filename} (${packInfo.size} bytes, ${packedPaths.size} files, ${actualExports.length} exports).`,
          );
        }
      }
    }
  }
} finally {
  rmSync(cacheDir, { recursive: true, force: true });
}

if (failures.length > 0) {
  for (const failure of failures) {
    console.error(`FAIL: ${failure}`);
  }
  process.exitCode = 1;
}
