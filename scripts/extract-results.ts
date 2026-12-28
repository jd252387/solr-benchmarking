#!/usr/bin/env npx tsx
/**
 * Extracts query results from k6 output and streams them in real-time.
 *
 * Usage:
 *   k6 run src/solr-benchmark.ts 2>&1 | npx tsx scripts/extract-results.ts
 *   k6 run src/solr-benchmark.ts 2>&1 | npx tsx scripts/extract-results.ts --output my_bench/results.txt
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as readline from "node:readline";
import { type QueryResult, formatQueryResult } from "../src/run-results.ts";

const RESULT_PREFIX = "RESULT::";

function getArgValue(flag: string): string | null {
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && idx + 1 < process.argv.length) {
    return process.argv[idx + 1];
  }
  return null;
}

const outputPath = getArgValue("--output");
let outputStream: fs.WriteStream | null = null;

if (outputPath) {
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  outputStream = fs.createWriteStream(outputPath);
}

function parseLoggedResult(loggedJson: string): QueryResult {
  try {
    return JSON.parse(loggedJson) as QueryResult;
  } catch {
    return JSON.parse(loggedJson.replace(/\\"/g, '"').replace(/\\\\/g, "\\")) as QueryResult;
  }
}

let resultCount = 0;

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

rl.on("line", (line: string) => {
  const prefixIndex = line.indexOf(RESULT_PREFIX);
  if (prefixIndex === -1) {
    process.stdout.write(`${line}\n`);
    return;
  }

  const raw = line.slice(prefixIndex + RESULT_PREFIX.length).trim();
  const jsonEnd = raw.lastIndexOf("}");
  if (jsonEnd === -1) {
    return;
  }

  const jsonStr = raw.slice(0, jsonEnd + 1);
  try {
    const formatted = formatQueryResult(parseLoggedResult(jsonStr));
    if (outputStream) {
      outputStream.write(formatted);
    }
    resultCount++;
  } catch (e) {
    console.error(`Failed to parse result: ${jsonStr}`, e);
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
