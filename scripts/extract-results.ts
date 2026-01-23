#!/usr/bin/env npx tsx
/**
 * Extracts query results from k6 output and streams them in real-time.
 *
 * Usage:
 *   k6 run src/solr-benchmark.ts 2>&1 | npx tsx scripts/extract-results.ts
 *   k6 run src/solr-benchmark.ts 2>&1 | npx tsx scripts/extract-results.ts --output reports/results.txt
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as readline from "node:readline";

interface QueryResult {
  queryId: string;
  docIds: string[];
}

const RESULT_PREFIX = "RESULT::";

// Parse --output flag
function getOutputPath(): string | null {
  const idx = process.argv.indexOf("--output");
  if (idx !== -1 && idx + 1 < process.argv.length) {
    return process.argv[idx + 1];
  }
  return null;
}

function appendTimestamp(filePath: string): string {
  const ext = path.extname(filePath);
  const base = filePath.slice(0, -ext.length || undefined);
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  return `${base}-${timestamp}${ext}`;
}

const rawOutputPath = getOutputPath();
const outputPath = rawOutputPath ? appendTimestamp(rawOutputPath) : null;
let outputStream: fs.WriteStream | null = null;

if (outputPath) {
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  outputStream = fs.createWriteStream(outputPath);
}

function formatResult(result: QueryResult): string {
  const lines: string[] = [result.queryId];

  if (result.docIds.length === 0) {
    lines.push("# NO_RESULTS");
  } else {
    lines.push(...result.docIds);
  }

  lines.push(""); // Blank line after each query
  return `${lines.join("\n")}\n`;
}

let resultCount = 0;

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

rl.on("line", (line: string) => {
  const prefixIndex = line.indexOf(RESULT_PREFIX);
  if (prefixIndex !== -1) {
    const raw = line.slice(prefixIndex + RESULT_PREFIX.length).trim();
    const jsonEnd = raw.lastIndexOf("}");
    if (jsonEnd === -1) return;
    const jsonStr = raw.slice(0, jsonEnd + 1);
    try {
      const unescaped = jsonStr.replace(/\\"/g, '"').replace(/\\\\/g, "\\");
      const result = JSON.parse(unescaped) as QueryResult;
      const formatted = formatResult(result);
      process.stdout.write(formatted);
      if (outputStream) {
        outputStream.write(formatted);
      }
      resultCount++;
    } catch (e) {
      console.error(`Failed to parse result: ${jsonStr}`, e);
    }
  }
});

rl.on("close", () => {
  if (outputStream) {
    outputStream.end();
  }
  if (resultCount === 0) {
    console.error("No results found in input");
    process.exit(1);
  }
});
