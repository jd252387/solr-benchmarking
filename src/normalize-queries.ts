#!/usr/bin/env npx tsx

import { Command } from "commander";
import { parseISO } from "date-fns";
import { config } from "dotenv";
import { readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  EXACT_MATCH_PATTERN,
  ISO8601_PATTERN,
  NOW_PATTERN,
  RANGE_PATTERN,
  calculateShift,
  collectDateClauses,
  isDateRange,
  isExactDate,
  mapStrings,
} from "./date-clauses.ts";
import { type ResponseProfiles, parseResponseProfiles } from "./response-profiles.ts";
import { createSeededRandom, createTimestampSampler } from "./timestamp-sampler.ts";

// Load environment variables from .env file
config({ quiet: true });

export const DEFAULT_SEED = 1;

interface NormalizationSummary {
  replacements: number;
  sampledFromMatches: number;
  sampledFromCollection: number;
  skippedQueries: number;
}

/**
 * Parse a datetime string (ISO8601 or NOW expression) to a Date object
 */
function parseDatetime(dateStr: string, referenceDate: Date = new Date()): Date {
  // Handle ISO8601 dates
  if (ISO8601_PATTERN.test(dateStr)) {
    return parseISO(dateStr);
  }

  // Handle NOW expressions
  if (NOW_PATTERN.test(dateStr)) {
    return parseNowExpression(dateStr, referenceDate);
  }

  // Handle wildcard
  if (dateStr === "*") {
    throw new Error("Wildcard dates cannot be parsed to specific dates");
  }

  // Try parsing as ISO anyway
  const parsed = parseISO(dateStr);
  if (!Number.isNaN(parsed.getTime())) {
    return parsed;
  }

  throw new Error(`Unable to parse datetime: ${dateStr}`);
}

/**
 * Parse NOW expressions like NOW, NOW-1DAY, NOW/MONTH+6MONTHS, etc.
 */
function parseNowExpression(expr: string, referenceDate: Date): Date {
  let date = new Date(referenceDate);

  // Remove "NOW" prefix
  let remaining = expr.substring(3);

  // Process rounding and offset operations
  while (remaining.length > 0) {
    // Handle rounding (e.g., /DAY, /MONTH)
    const roundMatch = remaining.match(/^\/([A-Z]+)/);
    if (roundMatch) {
      const unit = roundMatch[1];
      date = roundToUnit(date, unit);
      remaining = remaining.substring(roundMatch[0].length);
      continue;
    }

    // Handle offset (e.g., +1DAY, -6MONTHS)
    const offsetMatch = remaining.match(/^([+-])(\d+)([A-Z]+)/);
    if (offsetMatch) {
      const sign = offsetMatch[1] === "+" ? 1 : -1;
      const amount = parseInt(offsetMatch[2], 10) * sign;
      const unit = offsetMatch[3];
      date = addToDate(date, amount, unit);
      remaining = remaining.substring(offsetMatch[0].length);
      continue;
    }

    break;
  }

  return date;
}

/**
 * Round a date to the start of a unit (DAY, MONTH, YEAR, etc.)
 */
function roundToUnit(date: Date, unit: string): Date {
  const result = new Date(date);

  switch (unit) {
    case "SECOND":
      result.setMilliseconds(0);
      break;
    case "MINUTE":
      result.setSeconds(0, 0);
      break;
    case "HOUR":
      result.setMinutes(0, 0, 0);
      break;
    case "DAY":
      result.setHours(0, 0, 0, 0);
      break;
    case "WEEK":
      result.setHours(0, 0, 0, 0);
      result.setDate(result.getDate() - result.getDay());
      break;
    case "MONTH":
      result.setHours(0, 0, 0, 0);
      result.setDate(1);
      break;
    case "YEAR":
      result.setHours(0, 0, 0, 0);
      result.setMonth(0, 1);
      break;
    default:
      console.warn(`Unknown rounding unit: ${unit}`);
  }

  return result;
}

/**
 * Add/subtract time to a date
 */
function addToDate(date: Date, amount: number, unit: string): Date {
  const result = new Date(date);

  switch (unit) {
    case "MILLISECOND":
    case "MILLISECONDS":
      result.setMilliseconds(result.getMilliseconds() + amount);
      break;
    case "SECOND":
    case "SECONDS":
      result.setSeconds(result.getSeconds() + amount);
      break;
    case "MINUTE":
    case "MINUTES":
      result.setMinutes(result.getMinutes() + amount);
      break;
    case "HOUR":
    case "HOURS":
      result.setHours(result.getHours() + amount);
      break;
    case "DAY":
    case "DAYS":
      result.setDate(result.getDate() + amount);
      break;
    case "WEEK":
    case "WEEKS":
      result.setDate(result.getDate() + amount * 7);
      break;
    case "MONTH":
    case "MONTHS":
      result.setMonth(result.getMonth() + amount);
      break;
    case "YEAR":
    case "YEARS":
      result.setFullYear(result.getFullYear() + amount);
      break;
    default:
      console.warn(`Unknown time unit: ${unit}`);
  }

  return result;
}

function readQueries(queryFilePath: string): unknown[] {
  try {
    const queries: unknown = JSON.parse(readFileSync(queryFilePath, "utf-8"));
    if (!Array.isArray(queries)) {
      throw new Error("Query file must contain a JSON array");
    }
    return queries;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(`Query file not found: ${queryFilePath}`);
    }
    if (error instanceof SyntaxError) {
      throw new Error(`Invalid JSON in query file: ${error.message}`);
    }
    throw error;
  }
}

function loadResponseProfiles(): ResponseProfiles {
  const profilesFile = process.env.RESPONSE_PROFILES_FILE;
  return profilesFile ? parseResponseProfiles(readFileSync(resolve(profilesFile), "utf-8")) : {};
}

/**
 * Build fetch headers with optional basic auth
 */
function buildFetchHeaders(): Record<string, string> {
  const headers: Record<string, string> = {};

  const solrUsername = process.env.SOLR_USERNAME;
  const solrPassword = process.env.SOLR_PASSWORD;

  if (solrUsername && solrPassword) {
    const credentials = Buffer.from(`${solrUsername}:${solrPassword}`).toString("base64");
    headers.Authorization = `Basic ${credentials}`;
  }

  return headers;
}

/**
 * Format a Date to ISO8601 string with milliseconds
 */
function formatDatetime(date: Date): string {
  return date.toISOString();
}

function shiftDates(
  query: unknown,
  shifts: Map<string, number>,
  referenceDate: Date,
  onReplace: (original: string, replacement: string) => void
): unknown {
  const shiftDate = (value: string, shift: number): string =>
    formatDatetime(new Date(parseDatetime(value, referenceDate).getTime() + shift));
  const shiftBound = (value: string, shift: number): string => (value === "*" ? value : shiftDate(value, shift));

  const replaceClause = (original: string, replacement: string): string => {
    onReplace(original, replacement);
    return replacement;
  };

  return mapStrings(query, (text) =>
    text
      .replace(RANGE_PATTERN, (clause, field, open, start, end, close) => {
        const shift = shifts.get(field);
        return shift === undefined || !isDateRange(start, end)
          ? clause
          : replaceClause(clause, `${field}:${open}${shiftBound(start, shift)} TO ${shiftBound(end, shift)}${close}`);
      })
      .replace(EXACT_MATCH_PATTERN, (clause, field, date) => {
        const shift = shifts.get(field);
        return shift === undefined || !isExactDate(date)
          ? clause
          : replaceClause(clause, `${field}:"${shiftDate(date, shift)}"`);
      })
  );
}

function renderProgressBar(completed: number, total: number, width = 24): string {
  if (total <= 0) {
    return "[" + "-".repeat(width) + "]";
  }

  const filledWidth = Math.min(width, Math.round((completed / total) * width));
  return `[${"#".repeat(filledWidth)}${"-".repeat(width - filledWidth)}]`;
}

function printNormalizationProgress(completed: number, total: number): void {
  const progressMessage = `${renderProgressBar(completed, total)} ${completed}/${total} queries normalized`;

  if (process.stdout.isTTY) {
    process.stdout.clearLine(0);
    process.stdout.cursorTo(0);
    process.stdout.write(progressMessage);
    if (completed === total) {
      process.stdout.write("\n");
    }
    return;
  }

  console.log(progressMessage);
}

/**
 * Set the field list in all queries
 */
function setFieldList(queries: unknown[], fl: string): void {
  for (const query of queries) {
    if (query && typeof query === "object" && "json" in query) {
      const q = query as { json: Record<string, unknown> };
      q.json.fields = fl;
    }
  }
}

/**
 * Set the number of rows (limit) in all queries
 */
function setRows(queries: unknown[], rows: number): void {
  for (const query of queries) {
    if (query && typeof query === "object" && "json" in query) {
      const q = query as { json: Record<string, unknown> };
      q.json.limit = rows;
    }
  }
}

/**
 * Main function
 */
export interface NormalizeQueriesOptions {
  solrUrl?: string;
  queryFile: string;
  output?: string;
  dryRun?: boolean;
  fl?: string;
  rows?: number;
  seed?: number;
}

export function createNormalizeQueriesProgram() {
  return new Command()
    .name("normalize-queries")
    .description(
      "Normalize datetime queries in Solr query files by shifting dates onto timestamps sampled from the collection's documents"
    )
    .option(
      "--solr-url <url>",
      "Solr base URL including collection (e.g., http://localhost:8983/solr/collection1). Defaults to SOLR_URL from .env"
    )
    .requiredOption("--query-file <path>", "Path to query JSON file")
    .option(
      "--output <path>",
      "Output file path (defaults to input-normalized.json)"
    )
    .option("--dry-run", "Show changes without writing", false)
    .option("--fl <fields>", "Field list to set in all queries (comma-separated)")
    .option("--rows <number>", "Number of rows to fetch in all queries", parseInt)
    .option("--seed <number>", "Seed for choosing sampled timestamps", parseInt, DEFAULT_SEED);
}

export async function runNormalizeQueries(options: NormalizeQueriesOptions): Promise<void> {
  const dryRun = options.dryRun ?? false;
  const solrUrl = options.solrUrl || process.env.SOLR_URL;
  if (!solrUrl) {
    throw new Error(
      "Solr URL is required. Provide it via --solr-url or set SOLR_URL in .env file"
    );
  }

  const solrUsername = process.env.SOLR_USERNAME;
  const solrPassword = process.env.SOLR_PASSWORD;
  if (solrUsername && solrPassword) {
    console.log(`Using basic auth for Solr (user: ${solrUsername})`);
  }

  const queryFilePath = resolve(options.queryFile);
  const outputPath =
    options.output ||
    join(
      dirname(queryFilePath),
      `${basename(queryFilePath, extname(queryFilePath))}-normalized${extname(queryFilePath)}`
    );

  const queries = readQueries(queryFilePath);
  console.log(`Loaded ${queries.length} queries from ${queryFilePath}`);

  const referenceDate = new Date();
  const parseDate = (value: string): Date => parseDatetime(value, referenceDate);
  const clausesByQuery = queries.map((query) => collectDateClauses(query, parseDate));
  const dateClauses = clausesByQuery.flat();

  if (dateClauses.length === 0) {
    console.warn("Warning: No datetime ranges or exact-match dates found in queries");
  } else {
    const uniqueFields = [...new Set(dateClauses.map((clause) => clause.field))];
    console.log(`Found ${dateClauses.length} datetime clause(s) in fields: ${uniqueFields.join(", ")}`);

    const seed = options.seed ?? DEFAULT_SEED;
    const random = createSeededRandom(seed);
    const sampler = createTimestampSampler({
      solrUrl,
      headers: buildFetchHeaders(),
      profiles: loadResponseProfiles(),
      random,
      seed,
    });

    console.log(`\nSampling timestamps from ${solrUrl} (seed: ${seed})...`);
    const sampledFields = new Set<string>();
    for (const field of uniqueFields) {
      if (await sampler.loadFieldSample(field)) {
        sampledFields.add(field);
      }
    }
    if (sampledFields.size === 0) {
      throw new Error("Could not sample timestamps for any datetime fields");
    }

    const summary: NormalizationSummary = {
      replacements: 0,
      sampledFromMatches: 0,
      sampledFromCollection: 0,
      skippedQueries: 0,
    };

    console.log(`\nNormalizing ${queries.length} quer${queries.length === 1 ? "y" : "ies"}...`);
    for (const [index, clauses] of clausesByQuery.entries()) {
      const fields = [...new Set(clauses.map((clause) => clause.field))].filter((field) => sampledFields.has(field));

      if (fields.length > 0) {
        const { timestamps, isFromMatchingDocument } = await sampler.sampleForQuery(queries[index], fields);
        const shifts = new Map(
          fields.map((field) => [
            field,
            calculateShift(clauses.filter((clause) => clause.field === field), timestamps.get(field)!, random),
          ])
        );

        queries[index] = shiftDates(queries[index], shifts, referenceDate, (original, replacement) => {
          summary.replacements += 1;
          if (dryRun) {
            console.log(`\nWould replace:\n  ${original}\n  -> ${replacement}`);
          }
        });
        summary[isFromMatchingDocument ? "sampledFromMatches" : "sampledFromCollection"] += 1;
      } else if (clauses.length > 0) {
        summary.skippedQueries += 1;
      }
      printNormalizationProgress(index + 1, queries.length);
    }

    console.log(`Replaced ${summary.replacements} date clause(s)`);
    console.log(`  - ${summary.sampledFromMatches} queries used a matching document`);
    console.log(`  - ${summary.sampledFromCollection} queries had no usable matching document and used the whole collection`);
    if (summary.skippedQueries > 0) {
      console.log(`  - ${summary.skippedQueries} queries were left unchanged because their fields have no timestamps`);
    }
  }

  if (options.fl) {
    setFieldList(queries, options.fl);
    if (!dryRun) {
      console.log(`Set fields to "${options.fl}" in all queries`);
    }
  }

  if (options.rows !== undefined) {
    setRows(queries, options.rows);
    if (!dryRun) {
      console.log(`Set rows to ${options.rows} in all queries`);
    }
  }

  if (dryRun) {
    console.log(`\n--- Dry run complete ---`);
    console.log(`Would write to: ${outputPath}`);
    if (options.fl) {
      console.log(`Would set fields to "${options.fl}" in all queries`);
    }
    if (options.rows !== undefined) {
      console.log(`Would set rows to ${options.rows} in all queries`);
    }
  } else {
    writeFileSync(outputPath, JSON.stringify(queries, null, 2));
    console.log(`\nWrote ${queries.length} queries to ${outputPath}`);
  }
}

export async function main(argv = process.argv): Promise<void> {
  const command = createNormalizeQueriesProgram();
  command.parse(argv);
  const options = command.opts<NormalizeQueriesOptions>();
  await runNormalizeQueries(options);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error("Error:", error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
