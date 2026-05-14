#!/usr/bin/env -S npx tsx
import path from "node:path";
import { Command } from "commander";
import { generateProblem } from "./generate.js";
import { compileCpp, gradeSubmission, type TestVerdict } from "./runner.js";
import { listProblems, loadProblem, saveProblem } from "./store.js";

const program = new Command();

program
  .name("compete")
  .description("Generate competitive programming problems with Claude and grade C++ submissions.")
  .version("0.1.0");

program
  .command("generate")
  .description("Generate a new problem and save it to problems/<id>/.")
  .requiredOption("-t, --topic <topic>", "Problem topic, e.g. 'graphs', 'dp', 'strings'.")
  .requiredOption(
    "-d, --difficulty <level>",
    "Difficulty: easy | medium | hard (or a Codeforces-style rating like 1400).",
  )
  .option("-n, --notes <text>", "Extra constraints or hints for the setter.")
  .action(async (opts: { topic: string; difficulty: string; notes?: string }) => {
    if (!process.env.ANTHROPIC_API_KEY) {
      console.error("error: ANTHROPIC_API_KEY is not set.");
      process.exit(1);
    }
    console.log(`Generating ${opts.difficulty} problem on ${opts.topic}…`);
    const result = await generateProblem(opts);
    const dir = await saveProblem(result.problem);
    console.log(`\nSaved problem to ${dir}`);
    console.log(`  id:         ${result.problem.meta.id}`);
    console.log(`  title:      ${result.problem.meta.title}`);
    console.log(`  tests:      ${result.problem.tests.length}`);
    console.log(`  time limit: ${result.problem.meta.time_limit_ms} ms`);

    const v = result.validation;
    console.log(`\nValidation:`);
    if (!v.reference_compiled) {
      console.log(`  reference solution failed to compile:`);
      console.log(indent(v.compile_stderr, "    "));
    } else {
      console.log(`  reference compiled OK`);
      if (v.tests_corrected > 0) {
        console.log(
          `  rewrote ${v.tests_corrected} test output(s) to match the reference solution`,
        );
      }
      if (v.tests_failed > 0) {
        console.log(`  ${v.tests_failed} test(s) had problems:`);
        for (const f of v.failures) {
          console.log(`    - ${f.label}: ${f.reason}`);
        }
      }
      if (v.tests_corrected === 0 && v.tests_failed === 0) {
        console.log(`  all tests agree with the reference solution`);
      }
    }

    console.log(
      `\nTry it:\n  compete view ${result.problem.meta.id}\n  compete submit ${result.problem.meta.id} path/to/sol.cpp`,
    );
  });

program
  .command("list")
  .description("List saved problems, newest first.")
  .action(async () => {
    const metas = await listProblems();
    if (metas.length === 0) {
      console.log("No problems yet. Run `compete generate --topic ... --difficulty ...`.");
      return;
    }
    for (const m of metas) {
      console.log(
        `${m.id.padEnd(48)}  ${m.difficulty.padEnd(8)}  ${m.topic.padEnd(16)}  ${m.title}`,
      );
    }
  });

program
  .command("view <id>")
  .description("Print the problem statement.")
  .action(async (id: string) => {
    const problem = await loadProblem(id);
    console.log(problem.statement);
  });

program
  .command("submit <id> <cpp-path>")
  .description("Compile and grade a C++ submission against the saved tests.")
  .option(
    "--show <which>",
    "Which test cases to print details for: 'failed' (default), 'all', 'none'.",
    "failed",
  )
  .action(
    async (
      id: string,
      cppPath: string,
      opts: { show: "failed" | "all" | "none" },
    ) => {
      const problem = await loadProblem(id);
      const absPath = path.resolve(cppPath);
      console.log(`Compiling ${absPath}…`);
      const compile = await compileCpp(absPath);
      if (!compile.ok || !compile.binary) {
        console.log(`\n[CE] Compilation failed:\n`);
        console.log(compile.stderr);
        process.exit(1);
      }
      if (compile.stderr.trim()) {
        console.log(`(warnings)`);
        console.log(indent(compile.stderr, "  "));
      }

      const verdicts = await gradeSubmission(
        compile.binary,
        problem.tests,
        problem.meta.time_limit_ms,
      );

      const passed = verdicts.filter((v) => v.verdict === "AC").length;
      const total = verdicts.length;
      console.log(`\nResults: ${passed}/${total} passed`);
      console.log();
      for (const v of verdicts) {
        const mark = v.verdict === "AC" ? "✓" : "✗";
        console.log(
          `  ${mark} [${v.verdict}] ${v.label.padEnd(28)} ${String(v.duration_ms).padStart(6)} ms`,
        );
      }

      const showFailed = opts.show !== "none";
      const showAll = opts.show === "all";
      for (const v of verdicts) {
        if (v.verdict === "AC" && !showAll) continue;
        if (v.verdict !== "AC" && !showFailed) continue;
        console.log(`\n--- ${v.label} [${v.verdict}] ---`);
        console.log(`input:`);
        console.log(indent(truncate(v.input, 800), "  "));
        if (v.verdict === "WA") {
          console.log(`expected:`);
          console.log(indent(truncate(v.expected, 800), "  "));
          console.log(`actual:`);
          console.log(indent(truncate(v.actual, 800), "  "));
        } else if (v.verdict === "RE") {
          console.log(`exit code: ${v.exit_code}`);
          if (v.stderr.trim()) {
            console.log(`stderr:`);
            console.log(indent(truncate(v.stderr, 800), "  "));
          }
        } else if (v.verdict === "TLE") {
          console.log(`(exceeded ${problem.meta.time_limit_ms} ms)`);
        } else if (v.verdict === "AC") {
          console.log(`actual:`);
          console.log(indent(truncate(v.actual, 800), "  "));
        }
      }

      if (passed < total) process.exit(1);
    },
  );

function indent(s: string, prefix: string): string {
  return s
    .split("\n")
    .map((line) => prefix + line)
    .join("\n");
}

function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  return s.slice(0, max) + `\n… (${s.length - max} more chars)`;
}

program.parseAsync(process.argv).catch((err) => {
  console.error(err instanceof Error ? err.stack ?? err.message : err);
  process.exit(1);
});
