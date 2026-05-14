import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { TestCase } from "./store.js";

export interface CompileResult {
  ok: boolean;
  binary?: string;
  stderr: string;
}

export interface RunResult {
  stdout: string;
  stderr: string;
  exit_code: number | null;
  signal: NodeJS.Signals | null;
  duration_ms: number;
  timed_out: boolean;
}

export type Verdict = "AC" | "WA" | "TLE" | "RE" | "CE";

export interface TestVerdict {
  label: string;
  verdict: Verdict;
  duration_ms: number;
  input: string;
  expected: string;
  actual: string;
  stderr: string;
  exit_code: number | null;
}

export async function compileCpp(sourcePath: string): Promise<CompileResult> {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "compete-"));
  const binary = path.join(tmpDir, "sol");
  return new Promise((resolve) => {
    const proc = spawn(
      "g++",
      ["-std=c++17", "-O2", "-Wall", "-Wno-unused-result", "-o", binary, sourcePath],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let stderr = "";
    proc.stderr.on("data", (d: Buffer) => {
      stderr += d.toString();
    });
    proc.on("error", (err) => {
      resolve({ ok: false, stderr: `failed to spawn g++: ${err.message}` });
    });
    proc.on("exit", (code) => {
      if (code === 0) resolve({ ok: true, binary, stderr });
      else resolve({ ok: false, stderr });
    });
  });
}

export async function runOnce(
  binary: string,
  input: string,
  timeoutMs: number,
): Promise<RunResult> {
  return new Promise((resolve) => {
    const start = Date.now();
    const proc = spawn(binary, [], { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill("SIGKILL");
    }, timeoutMs);

    proc.stdout.on("data", (d: Buffer) => {
      stdout += d.toString();
    });
    proc.stderr.on("data", (d: Buffer) => {
      stderr += d.toString();
    });

    proc.on("error", () => {
      clearTimeout(timer);
      resolve({
        stdout,
        stderr,
        exit_code: -1,
        signal: null,
        duration_ms: Date.now() - start,
        timed_out: false,
      });
    });

    proc.on("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({
        stdout,
        stderr,
        exit_code: code,
        signal,
        duration_ms: Date.now() - start,
        timed_out: timedOut,
      });
    });

    proc.stdin.on("error", () => {
      // Process may have exited before we finished writing — ignore EPIPE.
    });
    proc.stdin.end(input);
  });
}

export function normalizeOutput(s: string): string {
  return s
    .split("\n")
    .map((line) => line.replace(/[ \t\r]+$/g, ""))
    .join("\n")
    .replace(/\n+$/g, "");
}

export function compareOutput(expected: string, actual: string): boolean {
  return normalizeOutput(expected) === normalizeOutput(actual);
}

export async function gradeSubmission(
  binary: string,
  tests: TestCase[],
  timeoutMs: number,
): Promise<TestVerdict[]> {
  const verdicts: TestVerdict[] = [];
  for (const t of tests) {
    const r = await runOnce(binary, t.input, timeoutMs);
    let verdict: Verdict;
    if (r.timed_out) verdict = "TLE";
    else if (r.exit_code !== 0 || r.signal) verdict = "RE";
    else if (compareOutput(t.expected_output, r.stdout)) verdict = "AC";
    else verdict = "WA";

    verdicts.push({
      label: t.label,
      verdict,
      duration_ms: r.duration_ms,
      input: t.input,
      expected: t.expected_output,
      actual: r.stdout,
      stderr: r.stderr,
      exit_code: r.exit_code,
    });
  }
  return verdicts;
}
