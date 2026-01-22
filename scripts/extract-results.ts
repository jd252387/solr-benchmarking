#!/usr/bin/env npx tsx
/**
 * Extracts query results from k6 output and streams them in real-time.
 *
 * Usage:
 *   k6 run src/solr-benchmark.ts 2>&1 | npx tsx scripts/extract-results.ts
 */

import * as readline from "readline";

interface QueryResult {
  queryId: string;
  docIds: string[];
}

const RESULT_PREFIX = "RESULT::";

function formatResult(result: QueryResult): string {
  const lines: string[] = [result.queryId];

  if (result.docIds.length === 0) {
    lines.push("# NO_RESULTS");
  } else {
    lines.push(...result.docIds);
  }

  lines.push(""); // Blank line after each query
  return lines.join("\n");
}

let resultCount = 0;

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

rl.on("line", (line: string) => {
  const prefixIndex = line.indexOf(RESULT_PREFIX);
  if (prefixIndex !== -1) {
    const jsonStr = line.slice(prefixIndex + RESULT_PREFIX.length).trim();
    try {
      const result = JSON.parse(jsonStr) as QueryResult;
      // Stream result immediately to stdout
      process.stdout.write(formatResult(result));
      resultCount++;
    } catch (e) {
      console.error(`Failed to parse result: ${jsonStr}`, e);
    }
  }
});

rl.on("close", () => {
  if (resultCount === 0) {
    console.error("No results found in input");
    process.exit(1);
  }
});
