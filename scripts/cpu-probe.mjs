// Preloaded with `node --import` by scripts/benchmark-scenarios.mjs: on exit the
// process writes its own CPU time (all threads) and peak RSS to the file named by
// CAGE_BENCH_PROBE. maxRSS is in kilobytes on every platform.
import fs from "node:fs";

const file = process.env.CAGE_BENCH_PROBE;
if (file) {
  process.on("exit", () => {
    const { user, system } = process.cpuUsage();
    fs.writeFileSync(file, JSON.stringify({ userMicros: user, systemMicros: system, maxRssKb: process.resourceUsage().maxRSS }));
  });
}
