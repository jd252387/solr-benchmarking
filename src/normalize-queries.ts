#!/usr/bin/env npx tsx

import { Command } from "commander";
import {
  addMilliseconds,
  differenceInMilliseconds,
  parseISO,
} from "date-fns";
import { config } from "dotenv";
import { readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

// Load environment variables from .env file
config({ quiet: true });

// Regex patterns
const RANGE_PATTERN = /(\w+):\[([^\]]+)\s+TO\s+([^\]]+)\]/g;
const EXACT_MATCH_PATTERN = /(\w+):"([^"]+)"/g;
const ISO8601_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z?$/;
const NOW_PATTERN = /^NOW(?:\/[A-Z]+)?(?:[+-]\d+[A-Z]+(?:\/[A-Z]+)?)*$/;

interface FieldStats {
  min: Date;
  max: Date;
  mean: Date;
}

interface SolrStatsResponse {
  response?: {
    numFound?: number;
  };
  stats?: {
    stats_fields?: {
      [field: string]: {
        min?: string;
        max?: string;
        mean?: string;
      };
    };
  };
}

interface QueryScanStats {
  rangeCount: number;
  exactMatchCount: number;
  fields: Set<string>;
}

interface NormalizationSummary {
  replacements: number;
  normalizedQueries: number;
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

/**
 * Scan a string for datetime ranges and exact-match dates.
 */
function scanStringForDatePatterns(value: string, stats: QueryScanStats): void {
  RANGE_PATTERN.lastIndex = 0;
  let rangeMatch = RANGE_PATTERN.exec(value);
  while (rangeMatch !== null) {
    const [, field, startDate, endDate] = rangeMatch;
    const startIsWildcard = startDate === "*";
    const endIsWildcard = endDate === "*";
    const isStartParseable =
      startIsWildcard || ISO8601_PATTERN.test(startDate) || NOW_PATTERN.test(startDate);
    const isEndParseable =
      endIsWildcard || ISO8601_PATTERN.test(endDate) || NOW_PATTERN.test(endDate);

    if ((startIsWildcard || endIsWildcard || (isStartParseable && isEndParseable)) && !(startIsWildcard && endIsWildcard)) {
      stats.rangeCount += 1;
      stats.fields.add(field);
    }

    rangeMatch = RANGE_PATTERN.exec(value);
  }

  EXACT_MATCH_PATTERN.lastIndex = 0;
  let exactMatch = EXACT_MATCH_PATTERN.exec(value);
  while (exactMatch !== null) {
    const [, field, dateValue] = exactMatch;
    if (ISO8601_PATTERN.test(dateValue) || NOW_PATTERN.test(dateValue)) {
      stats.exactMatchCount += 1;
      stats.fields.add(field);
    }

    exactMatch = EXACT_MATCH_PATTERN.exec(value);
  }
}

/**
 * Scan the parsed query array for date fields while the JSON is being parsed.
 */
function parseQueries(content: string): { queries: unknown[]; scanStats: QueryScanStats } {
  const scanStats: QueryScanStats = {
    rangeCount: 0,
    exactMatchCount: 0,
    fields: new Set<string>(),
  };

  const parsed = JSON.parse(content, (_key, value) => {
    if (typeof value === "string") {
      scanStringForDatePatterns(value, scanStats);
    }
    return value;
  });

  if (!Array.isArray(parsed)) {
    throw new Error("Query file must contain a JSON array");
  }

  return { queries: parsed, scanStats };
}

/**
 * Build fetch headers with optional basic auth
 */
function buildFetchHeaders(): HeadersInit {
  const headers: HeadersInit = {};

  const solrUsername = process.env.SOLR_USERNAME;
  const solrPassword = process.env.SOLR_PASSWORD;

  if (solrUsername && solrPassword) {
    const credentials = Buffer.from(`${solrUsername}:${solrPassword}`).toString("base64");
    headers.Authorization = `Basic ${credentials}`;
  }

  return headers;
}

/**
 * Query Solr for min/max stats of a datetime field
 */
async function getFieldStats(
  solrUrl: string,
  field: string
): Promise<FieldStats | null> {
  const statsUrl = new URL(`${solrUrl}/select`);
  statsUrl.searchParams.set("q", "*:*");
  statsUrl.searchParams.set("rows", "0");
  statsUrl.searchParams.set("stats", "true");
  statsUrl.searchParams.set("stats.field", `{!min=true max=true mean=true}${field}`);
  statsUrl.searchParams.set("wt", "json");

  try {
    const response = await fetch(statsUrl.toString(), {
      headers: buildFetchHeaders(),
    });
    if (!response.ok) {
      console.warn(
        `Warning: Failed to get stats for field "${field}": ${response.status} ${response.statusText}`
      );
      return null;
    }

    const data: SolrStatsResponse = await response.json();
    const fieldStats = data.stats?.stats_fields?.[field];

    if (!fieldStats?.min || !fieldStats?.max || !fieldStats?.mean) {
      console.warn(
        `Warning: No min/max/mean stats available for field "${field}". Field may not exist or have no values.`
      );
      return null;
    }

    return {
      min: parseISO(fieldStats.min),
      max: parseISO(fieldStats.max),
      mean: parseISO(fieldStats.mean),
    };
  } catch (error) {
    console.warn(
      `Warning: Error fetching stats for field "${field}":`,
      error instanceof Error ? error.message : error
    );
    return null;
  }
}

/**
 * Generate a normally-distributed random date centered on the mean
 * Uses Box-Muller transform; stddev = 6 months / 3 so ~99.7% falls within ±6 months of mean
 */
function normalRandomDateAroundMean(stats: FieldStats): Date {
  const u1 = Math.random();
  const u2 = Math.random();
  const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);

  const minTime = stats.min.getTime();
  const maxTime = stats.max.getTime();
  const meanTime = stats.mean.getTime();

  const maxDeviationMs = 6 * 30 * 24 * 60 * 60 * 1000;
  const stddev = maxDeviationMs / 3;

  let randomTime = meanTime + z * stddev;
  randomTime = Math.max(minTime, Math.min(maxTime, randomTime));

  return new Date(randomTime);
}

/**
 * Format a Date to ISO8601 string with milliseconds
 */
function formatDatetime(date: Date): string {
  return date.toISOString();
}

function normalizeStringValue(
  value: string,
  fieldStatsMap: Map<string, FieldStats>,
  referenceDate: Date,
  dryRun: boolean,
  summary: NormalizationSummary
): string {
  let nextValue = value.replace(RANGE_PATTERN, (fullMatch, field, startDate, endDate) => {
    if (startDate === "*" && endDate === "*") {
      return fullMatch;
    }

    const startIsWildcard = startDate === "*";
    const endIsWildcard = endDate === "*";
    const isStartParseable =
      startIsWildcard || ISO8601_PATTERN.test(startDate) || NOW_PATTERN.test(startDate);
    const isEndParseable =
      endIsWildcard || ISO8601_PATTERN.test(endDate) || NOW_PATTERN.test(endDate);

    if (!isStartParseable || !isEndParseable) {
      return fullMatch;
    }

    const stats = fieldStatsMap.get(field);
    if (!stats) {
      console.warn(`Skipping range for field "${field}" - no stats available`);
      return fullMatch;
    }

    try {
      let replacement: string;

      if (startIsWildcard && !endIsWildcard) {
        const newEnd = normalRandomDateAroundMean(stats);
        replacement = `${field}:[* TO ${formatDatetime(newEnd)}]`;
      } else if (!startIsWildcard && endIsWildcard) {
        const newStart = normalRandomDateAroundMean(stats);
        replacement = `${field}:[${formatDatetime(newStart)} TO *]`;
      } else {
        const originalStart = parseDatetime(startDate, referenceDate);
        const originalEnd = parseDatetime(endDate, referenceDate);
        const durationMs = differenceInMilliseconds(originalEnd, originalStart);
        const availableEndForStart = addMilliseconds(stats.max, -durationMs);

        if (availableEndForStart < stats.min) {
          console.warn(
            `Warning: Duration (${durationMs}ms) exceeds available range for field "${field}". Clamping to min/max.`
          );
          replacement = `${field}:[${formatDatetime(stats.min)} TO ${formatDatetime(stats.max)}]`;
        } else {
          let newStart = normalRandomDateAroundMean(stats);
          if (newStart.getTime() > availableEndForStart.getTime()) {
            newStart = availableEndForStart;
          }
          const newEnd = addMilliseconds(newStart, durationMs);
          replacement = `${field}:[${formatDatetime(newStart)} TO ${formatDatetime(newEnd)}]`;
        }
      }

      if (replacement !== fullMatch) {
        summary.replacements += 1;
        if (dryRun) {
          console.log(`\nWould replace:`);
          console.log(`  ${fullMatch}`);
          console.log(`  -> ${replacement}`);
        }
      }

      return replacement;
    } catch (error) {
      console.warn(
        `Warning: Failed to process range "${fullMatch}":`,
        error instanceof Error ? error.message : error
      );
      return fullMatch;
    }
  });

  nextValue = nextValue.replace(EXACT_MATCH_PATTERN, (fullMatch, field, dateValue) => {
    if (!ISO8601_PATTERN.test(dateValue) && !NOW_PATTERN.test(dateValue)) {
      return fullMatch;
    }

    const stats = fieldStatsMap.get(field);
    if (!stats) {
      console.warn(`Skipping exact match for field "${field}" - no stats available`);
      return fullMatch;
    }

    try {
      const replacement = `${field}:"${formatDatetime(normalRandomDateAroundMean(stats))}"`;
      if (replacement !== fullMatch) {
        summary.replacements += 1;
        if (dryRun) {
          console.log(`\nWould replace:`);
          console.log(`  ${fullMatch}`);
          console.log(`  -> ${replacement}`);
        }
      }
      return replacement;
    } catch (error) {
      console.warn(
        `Warning: Failed to process exact match "${fullMatch}":`,
        error instanceof Error ? error.message : error
      );
      return fullMatch;
    }
  });

  return nextValue;
}

function normalizeValueInPlace(
  value: unknown,
  fieldStatsMap: Map<string, FieldStats>,
  referenceDate: Date,
  dryRun: boolean,
  summary: NormalizationSummary
): unknown {
  if (typeof value === "string") {
    return normalizeStringValue(value, fieldStatsMap, referenceDate, dryRun, summary);
  }

  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      value[i] = normalizeValueInPlace(value[i], fieldStatsMap, referenceDate, dryRun, summary);
    }
    return value;
  }

  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      record[key] = normalizeValueInPlace(record[key], fieldStatsMap, referenceDate, dryRun, summary);
    }
  }

  return value;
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
}

export function createNormalizeQueriesProgram() {
  return new Command()
    .name("normalize-queries")
    .description(
      "Normalize datetime queries in Solr query files by replacing dates with random values within the collection's actual range"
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
    .option("--rows <number>", "Number of rows to fetch in all queries", parseInt);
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

  let queries: unknown[];
  let scanStats: QueryScanStats;
  try {
    const content = readFileSync(queryFilePath, "utf-8");
    ({ queries, scanStats } = parseQueries(content));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(`Query file not found: ${queryFilePath}`);
    }
    if (error instanceof SyntaxError) {
      throw new Error(`Invalid JSON in query file: ${error.message}`);
    }
    throw new Error(
      error instanceof Error ? error.message : `Error reading query file: ${error}`
    );
  }

  console.log(`Loaded ${queries.length} queries from ${queryFilePath}`);

  if (scanStats.rangeCount === 0 && scanStats.exactMatchCount === 0) {
    console.warn("Warning: No datetime ranges or exact-match dates found in queries");
    if (!dryRun) {
      writeFileSync(outputPath, JSON.stringify(queries, null, 2));
      console.log(`Wrote unchanged queries to ${outputPath}`);
    }
    return;
  }

  console.log(`Found ${scanStats.rangeCount} datetime range(s)`);
  console.log(`Found ${scanStats.exactMatchCount} exact-match date(s)`);

  const uniqueFields = [...scanStats.fields];
  console.log(`Unique datetime fields: ${uniqueFields.join(", ")}`);

  console.log(`\nQuerying Solr at ${solrUrl} for field stats...`);
  const fieldStatsMap = new Map<string, FieldStats>();

  for (const field of uniqueFields) {
    const stats = await getFieldStats(solrUrl, field);
    if (stats) {
      fieldStatsMap.set(field, stats);
      console.log(
        `  ${field}: min=${formatDatetime(stats.min)}, max=${formatDatetime(stats.max)}, mean=${formatDatetime(stats.mean)}`
      );
    }
  }

  if (fieldStatsMap.size === 0) {
    throw new Error("Could not get stats for any datetime fields");
  }

  const summary: NormalizationSummary = { replacements: 0, normalizedQueries: 0 };
  const referenceDate = new Date();

  console.log(`\nNormalizing ${queries.length} quer${queries.length === 1 ? "y" : "ies"}...`);
  for (const query of queries) {
    normalizeValueInPlace(query, fieldStatsMap, referenceDate, dryRun, summary);
    summary.normalizedQueries += 1;
    printNormalizationProgress(summary.normalizedQueries, queries.length);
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
    console.log(`Total replacements: ${summary.replacements}`);
    if (options.fl) {
      console.log(`Would set fields to "${options.fl}" in all queries`);
    }
    if (options.rows !== undefined) {
      console.log(`Would set rows to ${options.rows} in all queries`);
    }
  } else {
    writeFileSync(outputPath, JSON.stringify(queries, null, 2));
    console.log(`\nWrote ${queries.length} normalized queries to ${outputPath}`);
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
