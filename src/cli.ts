#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
import tty from "node:tty";
import { runCli } from "./main.ts";
import { span, startProfile, writeProfile } from "./profile.ts";

/** The hook's input, when something is piped in. */
function readStdin(): string | undefined {
  if (process.stdin.isTTY) return undefined;
  try {
    return fs.readFileSync(0, "utf8");
  } catch {
    return undefined;
  }
}

/**
 * Questions for a person at the terminal: only when both stdin and stderr
 * are one. Lines are read synchronously from fd 0, which stays blocking
 * because `process.stdin` is not opened; Ctrl-C ends the process as usual.
 */
function terminalQuestions(): ((question: string) => string | null) | undefined {
  if (!tty.isatty(0) || !tty.isatty(2)) return undefined;
  let pending = Buffer.alloc(0);
  let ended = false;
  return (question) => {
    process.stderr.write(question);
    for (;;) {
      const newline = pending.indexOf(10);
      if (newline >= 0) {
        const line = pending.subarray(0, newline).toString("utf8").replace(/\r$/, "");
        pending = pending.subarray(newline + 1);
        return line;
      }
      if (ended) {
        // Ctrl-D after some text ends that text; on an empty line it ends the input.
        const rest = pending.length === 0 ? null : pending.toString("utf8");
        pending = Buffer.alloc(0);
        if (rest === null) process.stderr.write("\n");
        return rest;
      }
      const chunk = Buffer.alloc(1024);
      let read: number;
      try {
        read = fs.readSync(0, chunk, 0, chunk.length, null);
      } catch (cause) {
        const code = (cause as NodeJS.ErrnoException).code;
        if (code === "EAGAIN") {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
          continue;
        }
        if (code !== "EOF") throw cause;
        read = 0;
      }
      if (read === 0) ended = true;
      else pending = Buffer.concat([pending, chunk.subarray(0, read)]);
    }
  };
}

/**
 * This CLI again, detached, with its stdio ignored: a hook waits for a child that keeps its stdout or stderr open.
 * The profile variable is not passed on, so that a worker does not write over the profile of the run that started it.
 */
function startWorker(args: readonly string[], env: Readonly<Record<string, string>>): number | undefined {
  const environment: NodeJS.ProcessEnv = { ...process.env, ...env };
  delete environment.CAGE_PROFILE;
  try {
    const child = spawn(process.execPath, [...process.execArgv, process.argv[1], ...args], { cwd: process.cwd(), detached: true, stdio: "ignore", env: environment, windowsHide: true });
    child.on("error", () => {});
    child.unref();
    return child.pid;
  } catch {
    return undefined;
  }
}

// An internal measurement, off unless asked for in the environment; it changes nothing of what the command does.
startProfile(process.env.CAGE_PROFILE);
process.exitCode = span("cli", () => runCli(process.argv.slice(2), {
  cwd: process.cwd(),
  // The hooks' JSON, and a record piped to `change record -`.
  stdin: process.argv[2] === "gate" || (process.argv[2] === "change" && (process.argv[3] === "hook" || process.argv.includes("-"))) ? readStdin() : undefined,
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
  ask: process.argv[2] === "init" ? terminalQuestions() : undefined,
  startWorker,
}));
writeProfile(process.argv.slice(2));
