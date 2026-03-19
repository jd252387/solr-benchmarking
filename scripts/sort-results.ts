#!/usr/bin/env npx tsx
import { readFileSync, writeFileSync } from "fs";
import { dirname } from "path";
import { mkdirSync } from "fs";

function getArgValue(flag: string): string | null {
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && idx + 1 < process.argv.length) {
    return process.argv[idx + 1];
  }
  return null;
}

const inputFile = getArgValue("--input") || "reports/results.txt";
const outputFile = getArgValue("--output") || inputFile;
const content = readFileSync(inputFile, "utf-8");

// Split into query blocks (separated by blank lines)
const blocks = content.split(/\n\n/).filter((block) => block.trim() !== "");

// Sort blocks lexicographically by first line (queryID)
blocks.sort((a, b) => {
  const idA = a.split("\n")[0];
  const idB = b.split("\n")[0];
  return idA.localeCompare(idB);
});

mkdirSync(dirname(outputFile), { recursive: true });

// Write back with blank line separators and trailing newline
writeFileSync(outputFile, blocks.join("\n\n") + "\n");
