import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import ts from "typescript";
import ts5 from "typescript-5";
import { missingPath, viewSystem, type FileView } from "../src/file-view.ts";
import { scratchDirectory, writeFile } from "./helpers.ts";

/** The disk as a view: what `check --staged` gives the compiler, minus the index. */
const disk: FileView = {
  readFile: (file) => fs.readFileSync(file),
  stat: (file) => {
    const stats = fs.statSync(file, { throwIfNoEntry: false });
    return stats?.isFile() ? "file" : stats?.isDirectory() ? "directory" : undefined;
  },
  lstat: (file) => {
    const stats = fs.lstatSync(file, { throwIfNoEntry: false });
    return stats?.isSymbolicLink() ? "symlink" : stats?.isFile() ? "file" : stats?.isDirectory() ? "directory" : undefined;
  },
  readdir: (directory) => fs.readdirSync(directory, { withFileTypes: true }),
  realpath: (file) => {
    try {
      return fs.realpathSync.native(file);
    } catch {
      throw missingPath("realpath", file);
    }
  },
};

const SPECS: [string[] | undefined, string[] | undefined][] = [
  [undefined, undefined],
  [["**/*"], undefined],
  [["src"], undefined],
  [["src/**/*.ts"], undefined],
  [["src/*"], ["src/b*"]],
  [["**/*"], ["**/node_modules", "lib/deep"]],
  [["src/**/*", "lib/**/*.d.ts", "Odd Name"], ["**/*.spec.ts"]],
  [["./src/../lib/**/*"], undefined],
  [["?rc/**/*", "lib/*/*.ts"], undefined],
  [["**/*.min.js", "**/*.js"], undefined],
  [["src/a.ts", "linked/**/*"], undefined],
  [["../outside/**/*"], undefined],
  [[], undefined],
  [["**"], undefined],
  [["src/**/*"], ["src"]],
];
const EXTENSIONS: (readonly string[] | undefined)[] = [[".ts", ".tsx", ".d.ts"], [".ts", ".tsx", ".d.ts", ".js", ".json"], undefined];

test("the expansion of include and exclude over a view lists what TypeScript lists on disk, in its order", (t) => {
  const scratch = scratchDirectory(t, "file-view");
  const root = path.join(scratch, "project");
  for (const file of [
    "src/a.ts", "src/b.ts", "src/b.spec.ts", "src/c.d.ts", "src/x.tsx", "src/.hidden.ts", "src/.dot/e.ts", "src/nested/deep/f.ts",
    "src/node_modules/m/index.ts", "src/lib.min.js", "src/lib.js", "src/data.json", "lib/g.d.ts", "lib/deep/h.ts", "lib/one/i.ts",
    "Odd Name/j.ts", "Upper/K.ts", "bower_components/z.ts", "node_modules/pkg/index.d.ts",
  ]) writeFile(root, file, "export {};\n");
  writeFile(scratch, "outside/o.ts", "export {};\n");
  fs.symlinkSync(path.join(root, "lib"), path.join(root, "linked"));
  fs.symlinkSync(path.join(root, "src/a.ts"), path.join(root, "src/a-link.ts"));
  fs.symlinkSync(path.join(root, "missing.ts"), path.join(root, "src/dangling.ts"));
  for (const compiler of [ts, ts5 as unknown as typeof ts]) {
    const system = viewSystem(compiler, disk);
    for (const [includes, excludes] of SPECS) {
      for (const extensions of EXTENSIONS) {
        for (const depth of [undefined, 1, 2]) {
          const expected = compiler.sys.readDirectory(root, extensions, excludes, includes, depth);
          assert.deepEqual(system.readDirectory(root, extensions, excludes, includes, depth), expected, `${compiler.version} ${JSON.stringify({ includes, excludes, extensions, depth })}`);
        }
      }
    }
    // As the compiler parses a tsconfig: its directory, its include and exclude, its extensions.
    writeFile(root, "tsconfig.json", JSON.stringify({ compilerOptions: { allowJs: true, resolveJsonModule: true }, include: ["src", "lib/**/*"], exclude: ["src/nested"] }));
    const parse = (host: ts.ParseConfigFileHost) => compiler.getParsedCommandLineOfConfigFile(path.join(root, "tsconfig.json"), undefined, host)?.fileNames;
    const noDiagnostic = () => assert.fail("the tsconfig is readable");
    assert.deepEqual(parse({ ...system, onUnRecoverableConfigFileDiagnostic: noDiagnostic }), parse({ ...compiler.sys, onUnRecoverableConfigFileDiagnostic: noDiagnostic }));
    assert.deepEqual(system.getDirectories(root), compiler.sys.getDirectories(root));
    assert.equal(system.realpath!(path.join(root, "linked/g.d.ts")), compiler.sys.realpath!(path.join(root, "linked/g.d.ts")));
  }
});
