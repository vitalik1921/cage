// The planner moved into the CLI: `cage change` keeps a change's phases, records and keys in .cage/changes/<id>.json.
// This file stays only so that an old reference to it gets a pointer instead of a missing file.
process.stderr.write("route.mjs: replaced by `cage change` (cage change start <Contract> --kind feature|repair|refactor|migration|read-only; cage change schema <kind>).\n");
process.exit(2);
