#!/usr/bin/env npx tsx

import { config } from "dotenv";
import { program } from "commander";
import { readFileSync, writeFileSync } from "fs";
import { resolve, dirname, basename, extname, join } from "path";
import {
  parseISO,
  differenceInMilliseconds,
  addMilliseconds,
  formatISO,
} from "date-fns";

// Load environment variables from .env file
config();

// Regex patterns
const RANGE_PATTERN = /(\w+):\[([^\]]+)\s+TO\s+([^\]]+)\]/g;
const ISO8601_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z?$/;
const NOW_PATTERN = /^NOW(?:\/[A-Z]+)?(?:[+-]\d+[A-Z]+(?:\/[A-Z]+)?)*$/;

interface DatetimeRange {
  field: string;
  startDate: string;
  endDate: string;
  originalString: string;
}

interface FieldStats {
  min: Date;
  max: Date;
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
  if (!isNaN(parsed.getTime())) {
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
    let match;
    const regex = new RegExp(RANGE_PATTERN.source, "g");
    while ((match = regex.exec(value)) !== null) {
      const [fullMatch, field, startDate, endDate] = match;
      // Only process if both dates are parseable (not wildcards)
      if (!(startDate !== "*" && endDate !== "*")) {
        const isStartParseable =
          ISO8601_PATTERN.test(startDate) || NOW_PATTERN.test(startDate);
        const isEndParseable =
          ISO8601_PATTERN.test(endDate) || NOW_PATTERN.test(endDate);

        if (isStartParseable || isEndParseable) {
          ranges.push({
            field,
            startDate,
            endDate,
            originalString: fullMatch,
          });
        }
      }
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
  statsUrl.searchParams.set("stats.field", `{!min=true max=true}${field}`);
  statsUrl.searchParams.set("wt", "json");

  try {
    const response = await fetch(statsUrl.toString());
    if (!response.ok) {
      console.warn(
        `Warning: Failed to get stats for field "${field}": ${response.status} ${response.statusText}`
      );
      return null;
    }

    const data: SolrStatsResponse = await response.json();
    const fieldStats = data.stats?.stats_fields?.[field];

    if (!fieldStats?.min || !fieldStats?.max) {
      console.warn(
        `Warning: No min/max stats available for field "${field}". Field may not exist or have no values.`
      );
      return null;
    }

    return {
      min: parseISO(fieldStats.min),
      max: parseISO(fieldStats.max),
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
 * Generate a random date within a range
 */
function randomDateInRange(min: Date, max: Date): Date {
  const minTime = min.getTime();
  const maxTime = max.getTime();
  const randomTime = minTime + Math.random() * (maxTime - minTime);
  return new Date(randomTime);
}

/**
 * Format a Date to ISO8601 string with milliseconds
 */
function formatDatetime(date: Date): string {
  return formatISO(date, { format: "extended" }).replace("+00:00", "Z");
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
 * Main function
 */
async function main() {
  program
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
    .parse();

  const options = program.opts<{
    solrUrl?: string;
    queryFile: string;
    output?: string;
    dryRun: boolean;
    fl?: string;
  }>();

  // Get Solr URL from CLI argument or environment variable
  const solrUrl = options.solrUrl || process.env.SOLR_URL;
  if (!solrUrl) {
    console.error(
      "Error: Solr URL is required. Provide it via --solr-url or set SOLR_URL in .env file"
    );
    process.exit(1);
  }

  // Resolve paths
  const queryFilePath = resolve(options.queryFile);
  const outputPath =
    options.output ||
    join(
      dirname(queryFilePath),
      `${basename(queryFilePath, extname(queryFilePath))}-normalized${extname(queryFilePath)}`
    );

  // Read and parse query file
  let queries: unknown[];
  try {
    const content = readFileSync(queryFilePath, "utf-8");
    queries = JSON.parse(content);
    if (!Array.isArray(queries)) {
      console.error("Error: Query file must contain a JSON array");
      process.exit(1);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      console.error(`Error: Query file not found: ${queryFilePath}`);
    } else if (error instanceof SyntaxError) {
      console.error(`Error: Invalid JSON in query file: ${error.message}`);
    } else {
      console.error(
        `Error reading query file:`,
        error instanceof Error ? error.message : error
      );
    }
    process.exit(1);
  }

  console.log(`Loaded ${queries.length} queries from ${queryFilePath}`);

  // Find all datetime ranges
  const allRanges: DatetimeRange[] = [];
  for (const query of queries) {
    allRanges.push(...findDatetimeRanges(query));
  }

  if (allRanges.length === 0) {
    console.warn("Warning: No datetime ranges found in queries");
    if (!options.dryRun) {
      writeFileSync(outputPath, JSON.stringify(queries, null, 2));
      console.log(`Wrote unchanged queries to ${outputPath}`);
    }
    return;
  }

  console.log(`Found ${allRanges.length} datetime range(s)`);

  // Get unique field names
  const uniqueFields = [...new Set(allRanges.map((r) => r.field))];
  console.log(`Unique datetime fields: ${uniqueFields.join(", ")}`);

  // Query Solr for stats on each field
  console.log(`\nQuerying Solr at ${solrUrl} for field stats...`);
  const fieldStatsMap = new Map<string, FieldStats>();

  for (const field of uniqueFields) {
    const stats = await getFieldStats(solrUrl, field);
    if (stats) {
      fieldStatsMap.set(field, stats);
      console.log(
        `  ${field}: ${formatDatetime(stats.min)} to ${formatDatetime(stats.max)}`
      );
    }
  }

  if (fieldStatsMap.size === 0) {
    console.error("Error: Could not get stats for any datetime fields");
    process.exit(1);
  }

  // Process each range and create replacements
  const replacements: Array<{ original: string; replacement: string }> = [];
  const referenceDate = new Date();

  for (const range of allRanges) {
    const stats = fieldStatsMap.get(range.field);
    if (!stats) {
      console.warn(
        `Skipping range for field "${range.field}" - no stats available`
      );
      continue;
    }

    try {
      // Parse original dates
      const originalStart = parseDatetime(range.startDate, referenceDate);
      const originalEnd = parseDatetime(range.endDate, referenceDate);
      const durationMs = differenceInMilliseconds(originalEnd, originalStart);

      // Calculate available range for new start
      const availableEndForStart = addMilliseconds(stats.max, -durationMs);

      if (availableEndForStart < stats.min) {
        console.warn(
          `Warning: Duration (${durationMs}ms) exceeds available range for field "${range.field}". Clamping to min/max.`
        );
        const newString = `${range.field}:[${formatDatetime(stats.min)} TO ${formatDatetime(stats.max)}]`;
        replacements.push({ original: range.originalString, replacement: newString });
        continue;
      }

      // Generate random start within valid range
      const newStart = randomDateInRange(stats.min, availableEndForStart);
      const newEnd = addMilliseconds(newStart, durationMs);

      const newString = `${range.field}:[${formatDatetime(newStart)} TO ${formatDatetime(newEnd)}]`;
      replacements.push({ original: range.originalString, replacement: newString });

      if (options.dryRun) {
        console.log(`\nWould replace:`);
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

  // Apply replacements
  let modifiedQueries = deepClone(queries);
  for (const { original, replacement } of replacements) {
    modifiedQueries = replaceInObject(
      modifiedQueries,
      original,
      replacement
    ) as unknown[];
  }

  // Apply field list if specified
  if (options.fl) {
    modifiedQueries = setFieldList(modifiedQueries, options.fl);
    if (!options.dryRun) {
      console.log(`Set fields to "${options.fl}" in all queries`);
    }
  }

  // Output results
  if (options.dryRun) {
    console.log(`\n--- Dry run complete ---`);
    console.log(`Would write to: ${outputPath}`);
    console.log(`Total replacements: ${replacements.length}`);
    if (options.fl) {
      console.log(`Would set fields to "${options.fl}" in all queries`);
    }
  } else {
    writeFileSync(outputPath, JSON.stringify(modifiedQueries, null, 2));
    console.log(`\nWrote ${replacements.length} normalized queries to ${outputPath}`);
  }
}

main().catch((error) => {
  console.error("Unexpected error:", error);
  process.exit(1);
});
