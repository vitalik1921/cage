import type { ProjectSource, SourceEntry, SourceRead } from "../src/project-source.ts";

/**
 * A project state in memory: `ProjectSource` over a map of paths to texts. Reading counts nothing and writes nothing,
 * so a few hundred states index in seconds.
 */
export function memorySource(files: Readonly<Record<string, string>>): ProjectSource {
  const paths = Object.keys(files).sort();
  const read = (file: string): SourceRead => (files[file] === undefined ? "missing" : { bytes: Buffer.from(files[file]), id: `memory:${file}` });
  const directories = new Set(paths.flatMap((file) => file.split("/").slice(0, -1).map((_, at, parts) => parts.slice(0, at + 1).join("/"))));
  return {
    label: "memory",
    entry: (file) => (files[file] !== undefined ? { path: file, kind: "file" } : directories.has(file) ? { path: file, kind: "directory" } : "missing"),
    list: (directory) => {
      const prefix = directory === "" ? "" : `${directory}/`;
      const children = new Map<string, SourceEntry>();
      for (const file of paths.filter((candidate) => candidate.startsWith(prefix))) {
        const [name, ...rest] = file.slice(prefix.length).split("/");
        children.set(name, { path: `${prefix}${name}`, kind: rest.length > 0 ? "directory" : "file" });
      }
      return { entries: [...children.values()], unusable: [] };
    },
    files: (enter) => ({ entries: paths.filter((file) => file.split("/").slice(0, -1).every((_, at, parts) => enter(parts.slice(0, at + 1).join("/")))).map((file) => ({ path: file, kind: "file" as const })), unusable: [] }),
    read,
    readFollowing: read,
    readMany: (wanted) => new Map(wanted.map((file) => [file, read(file)])),
  };
}
