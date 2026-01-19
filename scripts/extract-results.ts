#!/usr/bin/env npx tsx
/**
 * Extracts query results from k6 output.
 *
 * Usage:
 *   k6 run src/solr-benchmark.ts 2>&1 | npx tsx scripts/extract-results.ts > reports/results.txt
 */

import * as readline from "readline";

interface QueryResult {
  queryId: string;
  docIds: string[];
}

const RESULT_PREFIX = "RESULT::";

function formatResults(queryResults: QueryResult[]): string {
  // Sort by query ID for consistent ordering
  const sorted = [...queryResults].sort((a, b) =>
    a.queryId.localeCompare(b.queryId)
  );

  const lines: string[] = [];
  for (const result of sorted) {
    lines.push(result.queryId);
    if (result.docIds.length === 0) {
      lines.push("# NO_RESULTS");
    } else {
      lines.push(...result.docIds);
    }
    lines.push(""); // Blank line between queries
  }

  return lines.join("\n");
}

const results: QueryResult[] = [];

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
      results.push(result);
    } catch (e) {
      console.error(`Failed to parse result: ${jsonStr}`, e);
    }
  }
});

rl.on("close", () => {
  if (results.length > 0) {
    console.log(formatResults(results));
  } else {
    console.error("No results found in input");
    process.exit(1);
  }
});
