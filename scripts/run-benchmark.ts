#!/usr/bin/env npx tsx
import { spawnSync } from "node:child_process";
import path from "node:path";

function getBenchmarkName(): string {
  const [, , maybeName, ...rest] = process.argv;

  if (!maybeName || maybeName.startsWith("-")) {
    console.error(
      `Usage: npm run ${process.env.BENCHMARK_MODE} <benchmark-name>`
    );
    process.exit(1);
  }

  if (rest.length > 0) {
    console.error("Pass exactly one benchmark name.");
    process.exit(1);
  }

  return maybeName;
}

function runCommand(command: string, args: string[], benchmarkName: string): void {
  const benchmarkDir = path.resolve(process.cwd(), benchmarkName);
  const result = spawnSync(command, args, {
    stdio: "inherit",
    env: {
      ...process.env,
      BENCHMARK_NAME: benchmarkName,
      BENCHMARK_DIR: benchmarkDir,
      K6_WEB_DASHBOARD: "true",
      K6_WEB_DASHBOARD_EXPORT: path.join(benchmarkDir, "html-report.html"),
    },
  });

  if (result.error) {
    throw result.error;
  }

  process.exit(result.status ?? 1);
}

const benchmarkName = getBenchmarkName();
const mode = process.env.BENCHMARK_MODE;

if (mode === "test:results") {
  runCommand("bash", ["-lc", "npx dotenv-cli -- k6 run src/solr-benchmark.ts 2>&1 | npx tsx scripts/extract-results.ts --output \"$BENCHMARK_DIR/results.txt\" && npx tsx scripts/sort-results.ts \"$BENCHMARK_DIR/results.txt\""], benchmarkName);
} else {
  runCommand("bash", ["-lc", "npx dotenv-cli -- k6 run src/solr-benchmark.ts --http-debug"], benchmarkName);
}
