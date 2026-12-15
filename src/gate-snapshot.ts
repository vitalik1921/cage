import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { inputIdentity, REALPATH } from "./file-view.ts";

/**
 * The state of a project as the gate compares it: the inputs a run of the check read (`recordReads` of
 * `file-view.ts`), wherever they are (`node_modules`, sibling packages, outside the repository), each with its identity
 * — the content of every file read (size, modification and change times in nanoseconds, inode, mode), the listing of
 * every directory read (each one a recursive `include` visited too), every path looked up and not found, and every
 * real path asked for. A file can change what the check gives only through one of these, so a project whose inputs
 * all have their identities is in the state the run saw, whatever changed elsewhere in the repository.
 */

/** What a path holds without reading it: `missing`, or size, times in nanoseconds, inode and mode. `follow` reads through a final link. */
export function identity(file: string, follow = false): string {
  try {
    const stats = follow ? fs.statSync(file, { bigint: true }) : fs.lstatSync(file, { bigint: true });
    return `${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}:${stats.ino}:${stats.mode}`;
  } catch {
    return "missing";
  }
}

/** The inputs a run read (`recordReads` keys: paths, and real paths asked for), as `[key, identity now]`. */
export function inputIdentities(keys: readonly string[]): [string, string][] {
  return keys.map((key) => [key, inputIdentity(key)]);
}

/** Whether every recorded input is as it was. */
export const inputsUnchanged = (inputs: readonly (readonly [string, string])[]) => inputs.every(([key, known]) => inputIdentity(key) === known);

/** The inputs whose identity now is not the one they had when the run first read them. */
export const inputsMoved = (inputs: readonly (readonly [string, string])[], now: readonly (readonly [string, string])[]) =>
  inputs.some(([, first], index) => now[index][1] !== first);

const inNodeModules = (file: string) => file.split(path.sep).includes("node_modules");
const kindOf = (stats: fs.Stats | undefined) => (stats === undefined ? "-" : stats.isFile() ? "f" : stats.isDirectory() ? "d" : stats.isSymbolicLink() ? "l" : "o");

/**
 * What an input holds, for an input whose identity moved while its bytes may not have (a revert, a checkout, the same
 * content written again): the digest of a file's bytes, or of a directory's listing — each entry's name with its own
 * kind and, for a link, the kind it leads to. Null for a real path, a path that is not there or is neither, and for
 * whatever lies in a `node_modules` directory (after links): an install rewrites thousands of files there, and hashing
 * them is not worth what it costs.
 */
export function inputContent(key: string): string | null {
  if (key.startsWith(REALPATH)) return null;
  try {
    if (inNodeModules(key) && inNodeModules(fs.realpathSync(key))) return null;
    const stats = fs.statSync(key);
    if (stats.isFile()) return `f:${crypto.createHash("sha256").update(fs.readFileSync(key)).digest("hex").slice(0, 32)}`;
    if (!stats.isDirectory()) return null;
    const entries = fs.readdirSync(key, { withFileTypes: true }).map((entry) => {
      const own = entry.isFile() ? "f" : entry.isDirectory() ? "d" : entry.isSymbolicLink() ? "l" : "o";
      let led = own;
      if (own === "l") {
        try {
          led = kindOf(fs.statSync(path.join(key, entry.name)));
        } catch {
          led = "-";
        }
      }
      return `${entry.name}\0${own}${led}`;
    });
    return `d:${crypto.createHash("sha256").update(entries.sort().join("\0\0")).digest("hex").slice(0, 32)}`;
  } catch {
    return null;
  }
}

/**
 * Whether an input was written or changed at or after `since` (nanoseconds of the file system's clock, `fileClock`):
 * then a run that began then may have read it half-way, or before a change it did not see. A path that is not there
 * and a real path have no time: a change to them shows in their identity.
 */
export function inputsChangedSince(inputs: readonly (readonly [string, string])[], since: bigint): boolean {
  return inputs.some(([, known]) => {
    if (known === "missing" || known.startsWith(REALPATH)) return false;
    const [, mtime, ctime] = known.split(":");
    return BigInt(mtime) >= since || BigInt(ctime) >= since;
  });
}

/**
 * The time as the file system stamps a write now (nanoseconds): the mtime of a file just made in `directory`. Taken
 * from a file rather than the system clock because a kernel stamps files from a coarser clock that may lag it.
 */
export function fileClock(directory: string): bigint {
  const probe = path.join(directory, `cage-clock-${process.pid}-${crypto.randomBytes(6).toString("hex")}`);
  fs.writeFileSync(probe, "", { flag: "wx", mode: 0o600 });
  try {
    return fs.lstatSync(probe, { bigint: true }).mtimeNs;
  } finally {
    fs.rmSync(probe, { force: true });
  }
}
