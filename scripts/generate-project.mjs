import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

// A deterministic synthetic cage project for benchmarks and compatibility tests:
// no randomness, no timestamps. Same arguments, same bytes.
export const MARKER = ".cage-generated";
export const HELPER_FILE = "tests/support/helper.ts";
const PER_MODULE = 4;

const pad = (value, width) => String(value).padStart(width, "0");
const unit = index => `Unit${pad(index + 1, 4)}`;
const moduleName = index => `m${pad(index + 1, 3)}`;
const factor = index => (index % 7) + 2;

export const designFile = index => `src/${moduleName(Math.floor(index / PER_MODULE))}/${moduleName(Math.floor(index / PER_MODULE))}.cage.mdx`;
export const testFile = index => `tests/${moduleName(Math.floor(index / PER_MODULE))}/${unit(index).toLowerCase()}.test.ts`;

/** The files of a project with `contracts` contracts, as project-relative path → text. */
export function projectFiles(contracts) {
  const files = {
    "package.json": JSON.stringify({ private: true, type: "module", scripts: { test: "node --test 'tests/**/*.test.ts'" } }, null, 2) + "\n",
    "tsconfig.json": JSON.stringify({
      compilerOptions: { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", strict: true, noEmit: true, allowImportingTsExtensions: true, types: ["node"] },
      include: ["src/**/*.ts", "tests/**/*.ts"],
    }, null, 2) + "\n",
    ".cage/config.json": JSON.stringify({ version: 1, coverage: "require", examples: "require" }, null, 2) + "\n",
    [HELPER_FILE]: [
      'import assert from "node:assert/strict";',
      "",
      "/** Shared assertion of every generated test. */",
      "export function expectScaled(actual: number, expected: number): void {",
      "  assert.equal(actual, expected);",
      "}",
      "",
    ].join("\n"),
  };
  const modules = Math.ceil(contracts / PER_MODULE);
  for (let m = 0; m < modules; m++) {
    const name = moduleName(m);
    const members = [];
    for (let i = m * PER_MODULE; i < Math.min(contracts, (m + 1) * PER_MODULE); i++) members.push(i);
    const rules = members.flatMap(i => {
      const k = factor(i);
      return [
        `  @${unit(i)}.scale`,
        `  Rule: positive — ${unit(i)} multiplies a positive amount by ${k}`,
        `    Example: ${unit(i)} scales 2 to ${2 * k}`,
        "      Given an amount of 2",
        `      When ${unit(i)} scales it`,
        `      Then the result is ${2 * k}`,
        "",
        `  @${unit(i)}.scale`,
        `  Rule: non-positive — ${unit(i)} maps an amount that is not positive to zero`,
        `    Example: ${unit(i)} maps -1 to 0`,
        "      Given an amount of -1",
        `      When ${unit(i)} scales it`,
        "      Then the result is 0",
        "",
      ];
    });
    // Within a module each contract uses the previous one; the first contract
    // of a module uses the first contract of the previous module.
    const imported = m > 0 ? unit((m - 1) * PER_MODULE) : undefined;
    const declarations = members.map(i => {
      const uses = i % PER_MODULE > 0 ? unit(i - 1) : imported;
      return [
        "/**",
        " * @contract",
        ` * @description Scales amounts by ${factor(i)}.`,
        ...(uses ? [` * @uses ${uses}`] : []),
        " */",
        `export interface ${unit(i)} {`,
        "  scale(amount: number): number;",
        "}",
      ].join("\n");
    });
    files[`src/${name}/${name}.cage.mdx`] = [
      `# Module ${name}`,
      "",
      "```gherkin design",
      `Feature: Scaling ${name}`,
      "  Each unit scales an amount by its own factor.",
      "  Not: rounding.",
      "",
      ...rules,
      "```",
      "",
      "## Glossary",
      "- **Amount** — a number a unit scales.",
      "",
      "```ts design",
      ...(imported ? [`import type { ${imported} } from "../${moduleName(m - 1)}/${moduleName(m - 1)}.cage.mdx";`, ""] : []),
      declarations.join("\n\n"),
      "```",
      "",
    ].join("\n");
    for (const i of members) {
      const k = factor(i);
      files[`src/${name}/${unit(i).toLowerCase()}.ts`] = [
        `/** @implements ${unit(i)} */`,
        `export class ${unit(i)}Impl {`,
        "  scale(amount: number): number {",
        `    return amount > 0 ? amount * ${k} : 0;`,
        "  }",
        "}",
        "",
      ].join("\n");
      files[testFile(i)] = [
        'import { describe, it } from "node:test";',
        `import { ${unit(i)}Impl } from "../../src/${name}/${unit(i).toLowerCase()}.ts";`,
        'import { expectScaled } from "../support/helper.ts";',
        "",
        `/** @tests ${unit(i)} */`,
        `describe("${unit(i)}", () => {`,
        "  /** @covers positive */",
        `  it("${unit(i)} scales 2 to ${2 * k}", () => {`,
        `    expectScaled(new ${unit(i)}Impl().scale(2), ${2 * k});`,
        "  });",
        "",
        "  /** @covers non-positive */",
        `  it("${unit(i)} maps -1 to 0", () => {`,
        `    expectScaled(new ${unit(i)}Impl().scale(-1), 0);`,
        "  });",
        "});",
        "",
      ].join("\n");
    }
  }
  return files;
}

/** Writes the project into `out`: an absent or empty directory, or one this generator wrote before. */
export function generateProject(contracts, out) {
  assert.ok(Number.isInteger(contracts) && contracts > 0 && contracts <= 10000, "contracts must be an integer from 1 to 10000");
  if (fs.existsSync(out)) {
    const entries = fs.readdirSync(out);
    if (entries.length > 0) {
      assert.ok(entries.includes(MARKER), `refusing to write into ${out}: it is not empty and was not created by this generator`);
      for (const entry of entries) fs.rmSync(path.join(out, entry), { recursive: true, force: true });
    }
  }
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, MARKER), "Generated by scripts/generate-project.mjs; the directory may be replaced.\n");
  for (const [file, text] of Object.entries(projectFiles(contracts))) {
    fs.mkdirSync(path.dirname(path.join(out, file)), { recursive: true });
    fs.writeFileSync(path.join(out, file), text);
  }
}

if (path.resolve(process.argv[1] ?? "") === import.meta.filename) {
  const { values } = parseArgs({ options: { contracts: { type: "string", default: "100" }, out: { type: "string" } } });
  const contracts = Number(values.contracts);
  const out = path.resolve(values.out ?? path.join(import.meta.dirname, "..", "test", ".tmp", `generated-${contracts}`));
  try {
    generateProject(contracts, out);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exit(2);
  }
  process.stderr.write(`generated ${contracts} contracts in ${out}\n`);
  console.log(out);
}
