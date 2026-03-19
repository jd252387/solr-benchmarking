#!/usr/bin/env npx tsx

import { config } from "dotenv";
import { Command } from "commander";
import { readFileSync, writeFileSync } from "fs";
import { resolve, dirname, basename, extname, join } from "path";
import { pathToFileURL } from "url";
import { pathToFileURL } from "url";
import {
  parseISO,
  differenceInMilliseconds,
  addMilliseconds,
} from "date-fns";

// Load environment variables from .env file
config({ quiet: true });

// Regex patterns
const RANGE_PATTERN = /(\w+):\[([^\]]+)\s+TO\s+([^\]]+)\]/g;
const EXACT_MATCH_PATTERN = /(\w+):"([^"]+)"/g;
const ISO8601_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z?$/;
const NOW_PATTERN = /^NOW(?:\/[A-Z]+)?(?:[+-]\d+[A-Z]+(?:\/[A-Z]+)?)*$/;

interface DatetimeRange {
  field: string;
  startDate: string;
  endDate: string;
  originalString: string;
  startIsWildcard: boolean;
  endIsWildcard: boolean;
}

interface ExactDateMatch {
  field: string;
  dateValue: string;
  originalString: string;
}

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
 * Recursively find all datetime range patterns in a value
 */
function findDatetimeRanges(value: unknown): DatetimeRange[] {
  const ranges: DatetimeRange[] = [];

  if (typeof value === "string") {
    const regex = new RegExp(RANGE_PATTERN.source, "g");
    let match: RegExpExecArray | null;
    match = regex.exec(value);
    while (match !== null) {
      const [fullMatch, field, startDate, endDate] = match;

      // Skip if BOTH are wildcards (nothing to normalize)
      if (startDate === "*" && endDate === "*") {
        continue;
      }

      const startIsWildcard = startDate === "*";
      const endIsWildcard = endDate === "*";

      // Check if parseable (wildcards count as parseable for our purposes)
      const isStartParseable =
        startIsWildcard || ISO8601_PATTERN.test(startDate) || NOW_PATTERN.test(startDate);
      const isEndParseable =
        endIsWildcard || ISO8601_PATTERN.test(endDate) || NOW_PATTERN.test(endDate);

      if (isStartParseable && isEndParseable) {
        ranges.push({
          field,
          startDate,
          endDate,
          originalString: fullMatch,
          startIsWildcard,
          endIsWildcard,
        });
      }
      match = regex.exec(value);
    }
  } else if (Array.isArray(value)) {
    for (const item of value) {
      ranges.push(...findDatetimeRanges(item));
    }
  } else if (value !== null && typeof value === "object") {
    for (const key of Object.keys(value)) {
      ranges.push(...findDatetimeRanges((value as Record<string, unknown>)[key]));
    }
  }

  return ranges;
}

/**
 * Recursively find all exact-match date patterns in a value
 */
function findExactDateMatches(value: unknown): ExactDateMatch[] {
  const matches: ExactDateMatch[] = [];

  if (typeof value === "string") {
    const regex = new RegExp(EXACT_MATCH_PATTERN.source, "g");
    let match: RegExpExecArray | null = regex.exec(value);
    while (match !== null) {
      const [fullMatch, field, dateValue] = match;

      // Check if the value is a parseable date (ISO8601 or NOW expression)
      const isParseable =
        ISO8601_PATTERN.test(dateValue) || NOW_PATTERN.test(dateValue);

      if (isParseable) {
        matches.push({
          field,
          dateValue,
          originalString: fullMatch,
        });
      }
      match = regex.exec(value);
    }
  } else if (Array.isArray(value)) {
    for (const item of value) {
      matches.push(...findExactDateMatches(item));
    }
  } else if (value !== null && typeof value === "object") {
    for (const key of Object.keys(value)) {
      matches.push(...findExactDateMatches((value as Record<string, unknown>)[key]));
    }
  }

  return matches;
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
  // Box-Muller transform for normal distribution
  const u1 = Math.random();
  const u2 = Math.random();
  const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);

  const minTime = stats.min.getTime();
  const maxTime = stats.max.getTime();
  const meanTime = stats.mean.getTime();

  // Maximum deviation is 6 months (~182 days in milliseconds)
  // stddev = maxDeviation / 3 so 99.7% of values fall within ±6 months
  const maxDeviationMs = 6 * 30 * 24 * 60 * 60 * 1000; // ~6 months
  const stddev = maxDeviationMs / 3;

  let randomTime = meanTime + z * stddev;
  // Clamp to valid range (in case mean is near min/max)
  randomTime = Math.max(minTime, Math.min(maxTime, randomTime));

  return new Date(randomTime);
}

/**
 * Format a Date to ISO8601 string with milliseconds
 */
function formatDatetime(date: Date): string {
  return date.toISOString();
}

/**
 * Deep clone an object
 */
function deepClone<T>(obj: T): T {
  return JSON.parse(JSON.stringify(obj));
}

/**
 * Replace all occurrences of a substring in an object recursively
 */
function replaceInObject(
  obj: unknown,
  oldStr: string,
  newStr: string
): unknown {
  if (typeof obj === "string") {
    return obj.split(oldStr).join(newStr);
  }

  if (Array.isArray(obj)) {
    return obj.map((item) => replaceInObject(item, oldStr, newStr));
  }

  if (obj !== null && typeof obj === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(obj)) {
      result[key] = replaceInObject(value, oldStr, newStr);
    }
    return result;
  }

  return obj;
}

/**
 * Set the field list in all queries
 */
function setFieldList(queries: unknown[], fl: string): unknown[] {
  return queries.map(query => {
    if (query && typeof query === 'object' && 'json' in query) {
      const q = query as { json: Record<string, unknown> };
      return {
        ...q,
        json: {
          ...q.json,
          fields: fl
        }
      };
    }
    return query;
  });
}

/**
 * Set the number of rows (limit) in all queries
 */
function setRows(queries: unknown[], rows: number): unknown[] {
  return queries.map(query => {
    if (query && typeof query === 'object' && 'json' in query) {
      const q = query as { json: Record<string, unknown> };
      return {
        ...q,
        json: {
          ...q.json,
          limit: rows
        }
      };
    }
    return query;
  });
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
  try {
    const content = readFileSync(queryFilePath, "utf-8");
    queries = JSON.parse(content);
    if (!Array.isArray(queries)) {
      throw new Error("Query file must contain a JSON array");
    }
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

  const allRanges: DatetimeRange[] = [];
  for (const query of queries) {
    allRanges.push(...findDatetimeRanges(query));
  }

  const allExactMatches: ExactDateMatch[] = [];
  for (const query of queries) {
    allExactMatches.push(...findExactDateMatches(query));
  }

  if (allRanges.length === 0 && allExactMatches.length === 0) {
    console.warn("Warning: No datetime ranges or exact-match dates found in queries");
    if (!dryRun) {
      writeFileSync(outputPath, JSON.stringify(queries, null, 2));
      console.log(`Wrote unchanged queries to ${outputPath}`);
    }
    return;
  }

  console.log(`Found ${allRanges.length} datetime range(s)`);
  console.log(`Found ${allExactMatches.length} exact-match date(s)`);

  const uniqueFields = [
    ...new Set([
      ...allRanges.map((r) => r.field),
      ...allExactMatches.map((m) => m.field),
    ]),
  ];
  console.log(`Unique datetime fields: ${uniqueFields.join(", ")}`);

  console.log(`
Querying Solr at ${solrUrl} for field stats...`);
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

  const replacements: Array<{ original: string; replacement: string }> = [];
  const referenceDate = new Date();

  for (const range of allRanges) {
    const stats = fieldStatsMap.get(range.field);
    if (!stats) {
      console.warn(`Skipping range for field "${range.field}" - no stats available`);
      continue;
    }

    try {
      let newString: string;

      if (range.startIsWildcard && !range.endIsWildcard) {
        const newEnd = normalRandomDateAroundMean(stats);
        newString = `${range.field}:[* TO ${formatDatetime(newEnd)}]`;
      } else if (!range.startIsWildcard && range.endIsWildcard) {
        const newStart = normalRandomDateAroundMean(stats);
        newString = `${range.field}:[${formatDatetime(newStart)} TO *]`;
      } else {
        const originalStart = parseDatetime(range.startDate, referenceDate);
        const originalEnd = parseDatetime(range.endDate, referenceDate);
        const durationMs = differenceInMilliseconds(originalEnd, originalStart);
        const availableEndForStart = addMilliseconds(stats.max, -durationMs);

        if (availableEndForStart < stats.min) {
          console.warn(
            `Warning: Duration (${durationMs}ms) exceeds available range for field "${range.field}". Clamping to min/max.`
          );
          newString = `${range.field}:[${formatDatetime(stats.min)} TO ${formatDatetime(stats.max)}]`;
        } else {
          let newStart = normalRandomDateAroundMean(stats);
          if (newStart.getTime() > availableEndForStart.getTime()) {
            newStart = availableEndForStart;
          }
          const newEnd = addMilliseconds(newStart, durationMs);
          newString = `${range.field}:[${formatDatetime(newStart)} TO ${formatDatetime(newEnd)}]`;
        }
      }

      replacements.push({ original: range.originalString, replacement: newString });

      if (dryRun) {
        console.log(`
Would replace:`);
        console.log(`  ${range.originalString}`);
        console.log(`  -> ${newString}`);
      }
    } catch (error) {
      console.warn(
        `Warning: Failed to process range "${range.originalString}":`,
        error instanceof Error ? error.message : error
      );
    }
  }

  for (const exactMatch of allExactMatches) {
    const stats = fieldStatsMap.get(exactMatch.field);
    if (!stats) {
      console.warn(`Skipping exact match for field "${exactMatch.field}" - no stats available`);
      continue;
    }

    try {
      const newDate = normalRandomDateAroundMean(stats);
      const newString = `${exactMatch.field}:"${formatDatetime(newDate)}"`;

      replacements.push({ original: exactMatch.originalString, replacement: newString });

      if (dryRun) {
        console.log(`
Would replace:`);
        console.log(`  ${exactMatch.originalString}`);
        console.log(`  -> ${newString}`);
      }
    } catch (error) {
      console.warn(
        `Warning: Failed to process exact match "${exactMatch.originalString}":`,
        error instanceof Error ? error.message : error
      );
    }
  }

  let modifiedQueries = deepClone(queries);
  for (const { original, replacement } of replacements) {
    modifiedQueries = replaceInObject(modifiedQueries, original, replacement) as unknown[];
  }

  if (options.fl) {
    modifiedQueries = setFieldList(modifiedQueries, options.fl);
    if (!dryRun) {
      console.log(`Set fields to "${options.fl}" in all queries`);
    }
  }

  if (options.rows !== undefined) {
    modifiedQueries = setRows(modifiedQueries, options.rows);
    if (!dryRun) {
      console.log(`Set rows to ${options.rows} in all queries`);
    }
  }

  if (dryRun) {
    console.log(`
--- Dry run complete ---`);
    console.log(`Would write to: ${outputPath}`);
    console.log(`Total replacements: ${replacements.length}`);
    if (options.fl) {
      console.log(`Would set fields to "${options.fl}" in all queries`);
    }
    if (options.rows !== undefined) {
      console.log(`Would set rows to ${options.rows} in all queries`);
    }
  } else {
    writeFileSync(outputPath, JSON.stringify(modifiedQueries, null, 2));
    console.log(`
Wrote ${queries.length} normalized queries to ${outputPath}`);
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
