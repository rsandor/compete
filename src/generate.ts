import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod";
import {
  type Problem,
  type ProblemMeta,
  type TestCase,
  slugify,
  uniqueId,
} from "./store.js";
import { compileCpp, runOnce, normalizeOutput } from "./runner.js";

const ProblemSchema = z.object({
  title: z
    .string()
    .describe("Short, descriptive problem title (3-8 words). No quotes."),
  statement: z
    .string()
    .describe(
      "Full problem statement in Markdown: narrative description of what the program must do. Do NOT include input/output format or constraints sections here — those go in their own fields.",
    ),
  input_format: z
    .string()
    .describe("Description of the input format (one or more lines)."),
  output_format: z
    .string()
    .describe("Description of the expected output format."),
  constraints: z
    .string()
    .describe(
      "Constraints on inputs (sizes, value ranges). Plain text or short bullet list.",
    ),
  time_limit_ms: z
    .number()
    .int()
    .describe("Per-test time limit in milliseconds (typical: 1000-3000)."),
  memory_limit_mb: z
    .number()
    .int()
    .describe("Memory limit in MB (typical: 256)."),
  reference_solution_cpp: z
    .string()
    .describe(
      "A complete, self-contained C++ reference solution that reads from stdin and writes to stdout. MUST compile with `g++ -std=c++17 -O2`. MUST be correct and efficient enough to pass under the time limit. Include all needed `#include` directives.",
    ),
  test_cases: z
    .array(
      z.object({
        label: z
          .string()
          .describe(
            "Short label, e.g. 'sample 1', 'edge: empty input', 'large random', 'boundary: max n'.",
          ),
        input: z
          .string()
          .describe(
            "Exact stdin content for this test, including all newlines. Do NOT prefix with the label.",
          ),
        expected_output: z
          .string()
          .describe(
            "Exact stdout the reference solution should produce for this input.",
          ),
      }),
    )
    .describe(
      "Between 6 and 10 test cases: 2 small samples matching the statement, 2-3 edge cases (empty, single element, max constraints), 2-3 medium random cases.",
    ),
});

export type GeneratedProblem = z.infer<typeof ProblemSchema>;

const SYSTEM_PROMPT = `You are a competitive programming problem setter. You write clean, unambiguous problems with:
- a clear narrative,
- precise input/output formats,
- explicit constraints,
- a correct, efficient C++17 reference solution, and
- a small but thorough test set (samples + edge cases + random cases).

The reference solution must read from stdin and write to stdout, compile under \`g++ -std=c++17 -O2\`, and run well within the stated time limit on all provided test cases. Prefer simple, readable code over micro-optimizations.

Test inputs and expected outputs must be byte-exact: include trailing newlines only where your reference solution produces them. Do not include the test label inside the input string.

Pick problems that are well-suited to the requested topic and difficulty. Avoid problems that require interactive judging or special judges — outputs must be uniquely determined by the input.`;

export interface GenerateOptions {
  topic: string;
  difficulty: string;
  notes?: string;
  apiKey?: string;
}

export interface GenerateResult {
  problem: Problem;
  validation: {
    reference_compiled: boolean;
    compile_stderr: string;
    tests_corrected: number;
    tests_failed: number;
    failures: { label: string; reason: string }[];
  };
}

export async function generateProblem(opts: GenerateOptions): Promise<GenerateResult> {
  const client = new Anthropic(opts.apiKey ? { apiKey: opts.apiKey } : {});

  const userPrompt = [
    `Generate one competitive programming problem.`,
    ``,
    `Topic: ${opts.topic}`,
    `Difficulty: ${opts.difficulty}`,
    opts.notes ? `Additional notes: ${opts.notes}` : null,
  ]
    .filter(Boolean)
    .join("\n");

  const response = await client.messages.parse({
    model: "claude-opus-4-7",
    max_tokens: 16000,
    thinking: { type: "adaptive" },
    output_config: {
      effort: "high",
      format: zodOutputFormat(ProblemSchema),
    },
    system: SYSTEM_PROMPT,
    messages: [{ role: "user", content: userPrompt }],
  });

  if (!response.parsed_output) {
    throw new Error(
      `Claude did not return a valid structured problem (stop_reason: ${response.stop_reason}).`,
    );
  }
  const gen = response.parsed_output;

  // Validate by running the reference solution against every test case
  // and replacing expected_output with what the reference actually produces.
  const validation = await validateAgainstReference(gen);

  const baseSlug = slugify(gen.title) || "problem";
  const id = await uniqueId(baseSlug);

  const meta: ProblemMeta = {
    id,
    title: gen.title,
    topic: opts.topic,
    difficulty: opts.difficulty,
    time_limit_ms: gen.time_limit_ms,
    memory_limit_mb: gen.memory_limit_mb,
    created_at: new Date().toISOString(),
  };

  const statement = renderStatement(gen);

  const problem: Problem = {
    meta,
    statement,
    reference_cpp: gen.reference_solution_cpp,
    tests: validation.corrected_tests,
  };

  return {
    problem,
    validation: {
      reference_compiled: validation.reference_compiled,
      compile_stderr: validation.compile_stderr,
      tests_corrected: validation.corrected_count,
      tests_failed: validation.failures.length,
      failures: validation.failures,
    },
  };
}

function renderStatement(gen: GeneratedProblem): string {
  return [
    `# ${gen.title}`,
    ``,
    gen.statement.trim(),
    ``,
    `## Input`,
    ``,
    gen.input_format.trim(),
    ``,
    `## Output`,
    ``,
    gen.output_format.trim(),
    ``,
    `## Constraints`,
    ``,
    gen.constraints.trim(),
    ``,
    `## Limits`,
    ``,
    `- Time: ${gen.time_limit_ms} ms`,
    `- Memory: ${gen.memory_limit_mb} MB`,
    ``,
  ].join("\n");
}

interface ValidationOutcome {
  reference_compiled: boolean;
  compile_stderr: string;
  corrected_tests: TestCase[];
  corrected_count: number;
  failures: { label: string; reason: string }[];
}

async function validateAgainstReference(
  gen: GeneratedProblem,
): Promise<ValidationOutcome> {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "compete-ref-"));
  const refSrc = path.join(tmpDir, "reference.cpp");
  await fs.writeFile(refSrc, gen.reference_solution_cpp);

  const compile = await compileCpp(refSrc);
  if (!compile.ok || !compile.binary) {
    return {
      reference_compiled: false,
      compile_stderr: compile.stderr,
      // Best-effort: keep Claude's outputs as-is so the problem is at least browsable.
      corrected_tests: gen.test_cases,
      corrected_count: 0,
      failures: gen.test_cases.map((t) => ({
        label: t.label,
        reason: "reference solution failed to compile",
      })),
    };
  }

  // Be generous with the validator timeout — 4x the stated limit.
  const timeoutMs = Math.max(gen.time_limit_ms * 4, 5000);

  const correctedTests: TestCase[] = [];
  const failures: { label: string; reason: string }[] = [];
  let corrected = 0;

  for (const t of gen.test_cases) {
    const r = await runOnce(compile.binary, t.input, timeoutMs);
    if (r.timed_out) {
      failures.push({ label: t.label, reason: "reference solution timed out" });
      correctedTests.push(t);
      continue;
    }
    if (r.exit_code !== 0 || r.signal) {
      failures.push({
        label: t.label,
        reason: `reference solution exited with code=${r.exit_code} signal=${r.signal}; stderr: ${r.stderr.slice(0, 200)}`,
      });
      correctedTests.push(t);
      continue;
    }
    const refOutput = r.stdout;
    if (normalizeOutput(refOutput) !== normalizeOutput(t.expected_output)) {
      corrected += 1;
      correctedTests.push({ ...t, expected_output: refOutput });
    } else {
      correctedTests.push(t);
    }
  }

  return {
    reference_compiled: true,
    compile_stderr: compile.stderr,
    corrected_tests: correctedTests,
    corrected_count: corrected,
    failures,
  };
}
