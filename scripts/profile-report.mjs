import fs from "node:fs";
import { parseArgs } from "node:util";

// A readable summary of a CAGE_PROFILE document: the spans with the most self time, and the counters whose
// operations ran more often than they had distinct inputs.
const { values, positionals } = parseArgs({ allowPositionals: true, options: { top: { type: "string", default: "25" } } });
if (positionals.length !== 1) {
  process.stderr.write("usage: node scripts/profile-report.mjs <profile.json> [--top 25]\n");
  process.exit(2);
}
const top = Number(values.top);
const profile = JSON.parse(fs.readFileSync(positionals[0], "utf8"));

const spans = [];
const walk = (span, path) => {
  const here = path ? `${path} > ${span.name}` : span.name;
  spans.push({ path: here, ...span });
  for (const child of span.children) walk(child, here);
};
walk(profile.spans, "");

const table = (header, rows) => {
  const widths = header.map((title, column) => Math.max(title.length, ...rows.map((row) => String(row[column]).length)));
  const line = (cells) => cells.map((cell, column) => (column === cells.length - 1 ? String(cell) : String(cell).padStart(widths[column]))).join("  ");
  return [line(header), ...rows.map(line)].join("\n");
};
const fixed = (value) => (value === undefined ? "" : value.toFixed(3));

const ts = profile.typescript ? `TypeScript ${profile.typescript.version} (${profile.typescript.source})` : "TypeScript not loaded";
console.log(`cage ${profile.cage} on Node ${profile.node}, ${ts}: cage ${profile.argv.join(" ")}`);
console.log(`wall ${fixed(profile.wallSeconds)} s, cpu ${fixed(profile.cpuSeconds.user + profile.cpuSeconds.system)} s, max RSS ${profile.maxRssMb} MB\n`);

console.log(`Spans by self time (top ${top})`);
console.log(table(["self s", "incl s", "calls", "span"], spans.toSorted((a, b) => b.selfSeconds - a.selfSeconds).slice(0, top).map((span) => [fixed(span.selfSeconds), fixed(span.inclusiveSeconds), span.calls, span.path])));

const counters = Object.entries(profile.counters).map(([name, counter]) => ({ name, ...counter }));
console.log(`\nCounters by repeats (calls − distinct inputs)`);
console.log(table(["calls", "distinct", "repeats", "ratio", "max/key", "s", "repeat s", "counter"], counters.toSorted((a, b) => b.repeats - a.repeats || b.calls - a.calls).map((counter) => [
  counter.calls, counter.distinct, counter.repeats, (counter.calls / Math.max(1, counter.distinct)).toFixed(2), counter.maxPerKey, fixed(counter.seconds), fixed(counter.repeatSeconds), `${counter.name}${counter.value ? ` (value ${counter.value})` : ""}`,
])));
