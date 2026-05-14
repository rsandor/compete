import { promises as fs } from "node:fs";
import path from "node:path";

export interface TestCase {
  label: string;
  input: string;
  expected_output: string;
}

export interface ProblemMeta {
  id: string;
  title: string;
  topic: string;
  difficulty: string;
  time_limit_ms: number;
  memory_limit_mb: number;
  created_at: string;
}

export interface Problem {
  meta: ProblemMeta;
  statement: string;
  reference_cpp: string;
  tests: TestCase[];
}

const PROBLEMS_DIR = path.resolve("problems");

export function slugify(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
}

export async function problemDir(id: string): Promise<string> {
  return path.join(PROBLEMS_DIR, id);
}

export async function uniqueId(baseSlug: string): Promise<string> {
  await fs.mkdir(PROBLEMS_DIR, { recursive: true });
  let id = baseSlug;
  let n = 1;
  while (true) {
    try {
      await fs.access(path.join(PROBLEMS_DIR, id));
      n += 1;
      id = `${baseSlug}-${n}`;
    } catch {
      return id;
    }
  }
}

export async function saveProblem(problem: Problem): Promise<string> {
  const dir = await problemDir(problem.meta.id);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "meta.json"), JSON.stringify(problem.meta, null, 2));
  await fs.writeFile(path.join(dir, "statement.md"), problem.statement);
  await fs.writeFile(path.join(dir, "reference.cpp"), problem.reference_cpp);
  await fs.writeFile(path.join(dir, "tests.json"), JSON.stringify(problem.tests, null, 2));
  return dir;
}

export async function loadProblem(id: string): Promise<Problem> {
  const dir = await problemDir(id);
  const [meta, statement, reference_cpp, tests] = await Promise.all([
    fs.readFile(path.join(dir, "meta.json"), "utf8").then((s) => JSON.parse(s) as ProblemMeta),
    fs.readFile(path.join(dir, "statement.md"), "utf8"),
    fs.readFile(path.join(dir, "reference.cpp"), "utf8"),
    fs.readFile(path.join(dir, "tests.json"), "utf8").then((s) => JSON.parse(s) as TestCase[]),
  ]);
  return { meta, statement, reference_cpp, tests };
}

export async function listProblems(): Promise<ProblemMeta[]> {
  try {
    const entries = await fs.readdir(PROBLEMS_DIR);
    const metas = await Promise.all(
      entries.map(async (id) => {
        try {
          const raw = await fs.readFile(path.join(PROBLEMS_DIR, id, "meta.json"), "utf8");
          return JSON.parse(raw) as ProblemMeta;
        } catch {
          return null;
        }
      }),
    );
    return metas
      .filter((m): m is ProblemMeta => m !== null)
      .sort((a, b) => b.created_at.localeCompare(a.created_at));
  } catch {
    return [];
  }
}
