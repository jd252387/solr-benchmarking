#!/usr/bin/env npx tsx
import { readFileSync, writeFileSync } from "fs";

const RESULTS_FILE = "reports/results.txt";

const content = readFileSync(RESULTS_FILE, "utf-8");

// Split into query blocks (separated by blank lines)
const blocks = content.split(/\n\n/).filter((block) => block.trim() !== "");

// Sort blocks lexicographically by first line (queryID)
blocks.sort((a, b) => {
  const idA = a.split("\n")[0];
  const idB = b.split("\n")[0];
  return idA.localeCompare(idB);
});

// Write back with blank line separators and trailing newline
writeFileSync(RESULTS_FILE, blocks.join("\n\n") + "\n");
