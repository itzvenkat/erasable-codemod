import { spawnSync } from "node:child_process";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { runCodemod } from "../src/index.js";
import type { TransformName } from "../src/types.js";
import { makeProject } from "./helpers.js";

function supportsNativeTypeStripping(version: string): boolean {
  const match = /^(\d+)\.(\d+)/.exec(version);
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major > 22 || (major === 22 && minor >= 18);
}

const NODE_SUPPORTS_TYPE_STRIPPING = supportsNativeTypeStripping(process.versions.node);

const FIXTURE_TSCONFIG: Record<string, unknown> = {
  compilerOptions: {
    target: "ES2022",
    module: "NodeNext",
    moduleResolution: "NodeNext",
    strict: true,
    noEmit: true,
    skipLibCheck: true,
    verbatimModuleSyntax: true,
    rewriteRelativeImportExtensions: true,
  },
};

const FIXTURE_PACKAGE_JSON = `${JSON.stringify({ type: "module" }, null, 2)}\n`;

interface DiagnosticsResult {
  readonly all: string[];
  readonly nonTs1294: string[];
  readonly ts1294Count: number;
}

function collectDiagnostics(dir: string, forceErasableSyntaxOnly: boolean): DiagnosticsResult {
  const configPath = path.join(dir, "tsconfig.json");
  const readResult = ts.readConfigFile(configPath, (file) => ts.sys.readFile(file));
  if (readResult.error) {
    const msg = ts.flattenDiagnosticMessageText(readResult.error.messageText, "\n");
    throw new Error(`Failed to read fixture tsconfig: TS${readResult.error.code} ${msg}`);
  }

  const overrides: ts.CompilerOptions = {
    noEmit: true,
    ...(forceErasableSyntaxOnly ? { erasableSyntaxOnly: true } : {}),
  };
  const parsed = ts.parseJsonConfigFileContent(
    readResult.config,
    ts.sys,
    dir,
    overrides,
    configPath,
  );
  if (parsed.errors.length > 0) {
    const msgs = parsed.errors.map(
      (d) => `TS${d.code} ${ts.flattenDiagnosticMessageText(d.messageText, "\n")}`,
    );
    throw new Error(`Failed to parse fixture tsconfig: ${msgs.join("; ")}`);
  }

  const program = ts.createProgram({
    rootNames: parsed.fileNames,
    options: parsed.options,
  });
  const diagnostics = ts.getPreEmitDiagnostics(program);
  const all: string[] = [];
  const nonTs1294: string[] = [];
  let ts1294Count = 0;

  for (const diag of diagnostics) {
    const message = ts.flattenDiagnosticMessageText(diag.messageText, "\n");
    const loc =
      diag.file && diag.start !== undefined
        ? (() => {
            const { line, character } = diag.file.getLineAndCharacterOfPosition(diag.start);
            const rel = path.relative(dir, diag.file.fileName).replaceAll(path.sep, "/");
            return `${rel}:${line + 1}:${character + 1}`;
          })()
        : "<project>";
    const formatted = `${loc}: TS${diag.code} ${message}`;
    all.push(formatted);
    if (diag.code === 1294) {
      ts1294Count++;
    } else {
      nonTs1294.push(formatted);
    }
  }

  return { all, nonTs1294, ts1294Count };
}

interface FixtureSpec {
  readonly name: string;
  readonly files: Record<string, string>;
  readonly expectedMinChanges: Partial<Record<TransformName, number>>;
  readonly expectedOutput: Record<string, unknown>;
}

const FIXTURES: readonly FixtureSpec[] = [
  {
    name: "enums",
    files: {
      "package.json": FIXTURE_PACKAGE_JSON,
      "src/types.ts": [
        "export enum Status {",
        '  Pending = "pending",',
        '  Done = "done",',
        "}",
        "",
        "export enum Priority {",
        "  Low = -1,",
        "  Normal,",
        "  High = Normal + 4,",
        "}",
        "",
        "export const enum Flag {",
        "  Read = 1,",
        "  Write = 2,",
        "  ReadWrite = Read | Write,",
        "}",
        "",
        "enum Empty {}",
        "type EmptyType = Empty;",
        "export const emptyMarker: EmptyType | null = null;",
        "",
      ].join("\n"),
      "src/entry.ts": [
        'import { emptyMarker, Flag, Priority, Status } from "./types.ts";',
        "",
        "const finalStatus: Status.Done = Status.Done;",
        "const levels: readonly Priority[] = [Priority.Low, Priority.Normal, Priority.High];",
        "const mask: Flag = Flag.ReadWrite;",
        "",
        "console.log(JSON.stringify({ finalStatus, levels, mask, emptyMarker }));",
        "",
      ].join("\n"),
    },
    expectedMinChanges: {
      enums: 4,
    },
    expectedOutput: {
      finalStatus: "done",
      levels: [-1, 0, 4],
      mask: 3,
      emptyMarker: null,
    },
  },
  {
    name: "param-props",
    files: {
      "package.json": FIXTURE_PACKAGE_JSON,
      "src/base.ts": [
        "export class Base {",
        '  constructor(public readonly id: string, protected label = "default") {}',
        "}",
        "",
      ].join("\n"),
      "src/entry.ts": [
        'import { Base } from "./base.ts";',
        "",
        "class Service extends Base {",
        "  constructor(",
        "    id: string,",
        "    label: string,",
        "    private readonly port: number,",
        "    public host?: string,",
        "  ) {",
        "    super(id, label);",
        "  }",
        "",
        "  describe(): { id: string; label: string; port: number; host: string | null } {",
        "    return {",
        "      id: this.id,",
        "      label: this.label,",
        "      port: this.port,",
        "      host: this.host ?? null,",
        "    };",
        "  }",
        "}",
        "",
        'const svc = new Service("svc-1", "api", 8080, "localhost");',
        "console.log(JSON.stringify(svc.describe()));",
        "",
      ].join("\n"),
    },
    expectedMinChanges: {
      "parameter-properties": 2,
    },
    expectedOutput: {
      id: "svc-1",
      label: "api",
      port: 8080,
      host: "localhost",
    },
  },
  {
    name: "assertions",
    files: {
      "package.json": FIXTURE_PACKAGE_JSON,
      "src/entry.ts": [
        "const rawNum: unknown = 41;",
        "const rawText: unknown = \"hello\";",
        "const init = <number>rawNum;",
        "const incremented = <number>rawNum + 1;",
        "const upper = (<string>rawText).toUpperCase();",
        "const nested = <number><unknown>rawNum;",
        'const tuple = <const>["a", "b"];',
        "const makeObj = () => <{ ok: boolean }>{ ok: true };",
        "",
        "console.log(JSON.stringify({ init, incremented, upper, nested, tuple, obj: makeObj() }));",
        "",
      ].join("\n"),
    },
    expectedMinChanges: {
      "angle-bracket-assertions": 6,
    },
    expectedOutput: {
      init: 41,
      incremented: 42,
      upper: "HELLO",
      nested: 41,
      tuple: ["a", "b"],
      obj: { ok: true },
    },
  },
  {
    name: "mixed",
    files: {
      "package.json": FIXTURE_PACKAGE_JSON,
      "src/models.ts": [
        "export enum Role {",
        '  Admin = "admin",',
        '  Member = "member",',
        "}",
        "",
        "export class Entity {",
        "  constructor(public readonly id: number) {}",
        "}",
        "",
      ].join("\n"),
      "src/entry.ts": [
        'import { Entity, Role } from "./models.ts";',
        "",
        "enum Perm {",
        "  None = 0,",
        "  Read = 1 << 0,",
        "  Write = 1 << 1,",
        "  All = Read | Write,",
        "}",
        "",
        "class Account extends Entity {",
        "  constructor(",
        "    id: number,",
        "    public readonly name: string,",
        "    private readonly role: Role.Admin | Role.Member,",
        "  ) {",
        "    super(id);",
        "  }",
        "",
        "  toJSON(): { id: number; name: string; role: Role; perms: number } {",
        "    return {",
        "      id: this.id,",
        "      name: this.name,",
        "      role: this.role,",
        "      perms: <number>Perm.All,",
        "    };",
        "  }",
        "}",
        "",
        "const rawName: unknown = \"alice\";",
        'const account = new Account(7, <string>rawName, Role.Admin);',
        "console.log(JSON.stringify(account.toJSON()));",
        "",
      ].join("\n"),
    },
    expectedMinChanges: {
      enums: 2,
      "parameter-properties": 2,
      "angle-bracket-assertions": 2,
    },
    expectedOutput: {
      id: 7,
      name: "alice",
      role: "admin",
      perms: 3,
    },
  },
];

describe("integration tests on fixture repositories", () => {
  for (const fixture of FIXTURES) {
    describe(`fixture: ${fixture.name}`, () => {
      it("passes erasableSyntaxOnly with zero TS1294 and zero new diagnostics after write", () => {
        const proj = makeProject(fixture.files, FIXTURE_TSCONFIG);
        try {
          const baseline = collectDiagnostics(proj.dir, false);
          expect(baseline.nonTs1294, baseline.nonTs1294.join("\n")).toEqual([]);

          const report = runCodemod({ cwd: proj.dir, write: true });
          expect(report.mode).toBe("write");
          expect(report.remainingViolations).toBe(0);
          expect(report.summary.filesWritten).toBeGreaterThan(0);
          expect(report.summary.skipped).toBe(0);
          expect(report.summary.manual).toBe(0);
          expect(report.summary.verifyRollbacks).toBe(0);

          for (const [transform, minCount] of Object.entries(fixture.expectedMinChanges)) {
            expect(
              report.summary.changes[transform as TransformName],
              `${fixture.name} ${transform} count`,
            ).toBeGreaterThanOrEqual(minCount);
          }

          const after = collectDiagnostics(proj.dir, true);
          expect(after.ts1294Count).toBe(0);
          expect(after.all, after.all.join("\n")).toEqual([]);

          const rerun = runCodemod({ cwd: proj.dir, write: true });
          expect(rerun.summary.filesChanged).toBe(0);
          expect(rerun.summary.filesWritten).toBe(0);
          expect(rerun.remainingViolations).toBe(0);
        } finally {
          proj.cleanup();
        }
      }, 30_000);

      it.skipIf(!NODE_SUPPORTS_TYPE_STRIPPING)(
        `executes written entry under Node native type-stripping (skipped when Node < 22.18; current: ${process.versions.node})`,
        () => {
          const proj = makeProject(fixture.files, FIXTURE_TSCONFIG);
          try {
            const report = runCodemod({ cwd: proj.dir, write: true });
            expect(report.remainingViolations).toBe(0);

            const entryPath = path.join(proj.dir, "src", "entry.ts");
            const result = spawnSync(process.execPath, [entryPath], {
              cwd: proj.dir,
              encoding: "utf8",
            });

            expect(result.error).toBeUndefined();
            expect(result.stderr).toBe("");
            expect(result.status).toBe(0);
            expect(JSON.parse(result.stdout)).toEqual(fixture.expectedOutput);
          } finally {
            proj.cleanup();
          }
        },
        30_000,
      );
    });
  }
});
