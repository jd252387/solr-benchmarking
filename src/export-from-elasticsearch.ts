#!/usr/bin/env npx tsx

import { config } from "dotenv";
import { Command } from "commander";
import { readFileSync, writeFileSync } from "fs";
import { resolve } from "path";
import { pathToFileURL } from "url";
import { Client } from "@elastic/elasticsearch";

// Load environment variables from .env file
config({ quiet: true });

interface ElasticsearchHit {
  _id: string;
  _source: {
    param?: {
      json?: {
        val?: string;
      };
    };
    request_handler?: string;
  };
}

export interface SolrQuery {
  id: string;
  json: Record<string, unknown>;
  request_handler: string;
}

/**
 * URL decode a string, handling + symbols as spaces
 */
function urlDecode(str: string): string {
  // Replace + with spaces, then use decodeURIComponent
  return decodeURIComponent(str.replace(/\+/g, " "));
}

/**
 * Parse Elasticsearch URL to extract node URL and index name
 */
function parseElasticsearchUrl(esUrl: string): { node: string; index: string } {
  try {
    const url = new URL(esUrl);
    const pathParts = url.pathname.split("/").filter(Boolean);

    if (pathParts.length === 0) {
      throw new Error("No index specified in Elasticsearch URL");
    }

    const index = pathParts[pathParts.length - 1];
    const node = `${url.protocol}//${url.host}`;

    return { node, index };
  } catch (error) {
    throw new Error(
      `Invalid Elasticsearch URL: ${error instanceof Error ? error.message : error}`
    );
  }
}

/**
 * Process a batch of hits and extract Solr queries
 */
function processHits(
  hits: ElasticsearchHit[],
  queries: SolrQuery[],
  skippedCount: { noJsonVal: number; noRequestHandler: number; parseError: number }
): void {
  for (const hit of hits) {
    const paramJsonVal = hit._source.param?.json?.val;
    const requestHandler = hit._source.request_handler;

    // Skip if missing required fields
    if (!paramJsonVal) {
      skippedCount.noJsonVal++;
      console.warn(
        `Warning: Skipping log entry ${hit._id} - missing param.json.val field`
      );
      continue;
    }

    if (!requestHandler) {
      skippedCount.noRequestHandler++;
      console.warn(
        `Warning: Skipping log entry ${hit._id} - missing request_handler field`
      );
      continue;
    }

    try {
      // URL decode the query string
      const decodedQuery = urlDecode(paramJsonVal);

      // Parse the decoded JSON
      const jsonQuery = JSON.parse(decodedQuery);

      queries.push({
        id: hit._id,
        json: jsonQuery,
        request_handler: requestHandler,
      });
    } catch (error) {
      skippedCount.parseError++;
      console.warn(
        `Warning: Skipping log entry ${hit._id} - failed to parse query: ${error instanceof Error ? error.message : error}`
      );
    }
  }
}

/**
 * Fetch queries from Elasticsearch using scroll API
 */
export async function fetchQueriesFromElasticsearch(
  esUrl: string,
  queryFile: string,
  limit: number
): Promise<SolrQuery[]> {
  // Read the query file
  let esQuery: unknown;
  try {
    const content = readFileSync(queryFile, "utf-8");
    esQuery = JSON.parse(content);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(`Query file not found: ${queryFile}`);
    } else if (error instanceof SyntaxError) {
      throw new Error(`Invalid JSON in query file: ${error.message}`);
    } else {
      throw new Error(
        `Error reading query file: ${error instanceof Error ? error.message : error}`
      );
    }
  }

  // Parse ES URL to get node and index
  const { node, index } = parseElasticsearchUrl(esUrl);

  // Create Elasticsearch client with optional basic auth
  const clientOptions: { node: string; tls: { rejectUnauthorized: boolean }; auth?: { username: string; password: string } } = {
    node,
    tls: { rejectUnauthorized: false },
  };

  // Add basic auth if credentials are provided
  const esUsername = process.env.ES_USERNAME;
  const esPassword = process.env.ES_PASSWORD;
  if (esUsername && esPassword) {
    clientOptions.auth = { username: esUsername, password: esPassword };
    console.log(`Using basic auth for Elasticsearch (user: ${esUsername})`);
  }

  const client = new Client(clientOptions);

  // Prepare the query
  const searchBody =
    typeof esQuery === "object" && esQuery !== null ? esQuery : {};

  console.log(`Querying Elasticsearch at ${esUrl}...`);
  console.log(`Using scroll API to fetch up to ${limit} documents...`);

  const queries: SolrQuery[] = [];
  const skippedCount = { noJsonVal: 0, noRequestHandler: 0, parseError: 0 };
  let scrollId: string | undefined;

  try {
    // Initial search with scroll
    const searchResponse = await client.search({
      index,
      scroll: "1m",
      size: Math.min(limit, 1000), // ES default max is 10000, but 1000 is a good batch size
      body: searchBody,
    });

    scrollId = searchResponse._scroll_id;
    let hits = searchResponse.hits.hits as ElasticsearchHit[];

    console.log(`Retrieved ${hits.length} log entries in first batch`);
    processHits(hits, queries, skippedCount);

    // Continue scrolling until we have enough queries or run out of results
    while (queries.length < limit && hits.length > 0) {
      if (!scrollId) {
        throw new Error("Scroll ID is missing");
      }

      const scrollResponse = await client.scroll({
        scroll_id: scrollId,
        scroll: "1m",
      });

      scrollId = scrollResponse._scroll_id;
      hits = scrollResponse.hits.hits as ElasticsearchHit[];

      if (hits.length === 0) {
        console.log("No more results available from Elasticsearch");
        break;
      }

      console.log(`Retrieved ${hits.length} log entries in next batch`);
      processHits(hits, queries, skippedCount);

      // Check if we have enough queries
      if (queries.length >= limit) {
        console.log(`Reached target limit of ${limit} queries`);
        break;
      }
    }

    // Trim to exact limit if we have more than requested
    if (queries.length > limit) {
      queries.splice(limit);
    }

    console.log(`\nTotal valid queries extracted: ${queries.length}`);

    // Log summary of skipped entries
    const totalSkipped =
      skippedCount.noJsonVal +
      skippedCount.noRequestHandler +
      skippedCount.parseError;
    if (totalSkipped > 0) {
      console.log(`\nSkipped ${totalSkipped} entries:`);
      if (skippedCount.noJsonVal > 0) {
        console.log(`  - ${skippedCount.noJsonVal} missing param.json.val`);
      }
      if (skippedCount.noRequestHandler > 0) {
        console.log(`  - ${skippedCount.noRequestHandler} missing request_handler`);
      }
      if (skippedCount.parseError > 0) {
        console.log(`  - ${skippedCount.parseError} failed to parse JSON`);
      }
    }

    return queries;
  } catch (error) {
    throw new Error(
      `Elasticsearch query failed: ${error instanceof Error ? error.message : error}`
    );
  } finally {
    // Clear the scroll context
    if (scrollId) {
      try {
        await client.clearScroll({ scroll_id: scrollId });
      } catch (_error) {
        // Ignore errors when clearing scroll
        console.warn("Warning: Failed to clear scroll context");
      }
    }
  }
}

/**
 * Main function
 */
export interface ExportFromElasticsearchOptions {
  esUrl?: string;
  queryFile: string;
  limit: number;
  output?: string;
}

export function createExportFromElasticsearchProgram() {
  return new Command()
    .name("export-from-elasticsearch")
    .description(
      "Export Solr queries from Elasticsearch logs to a format compatible with the benchmark and normalize scripts"
    )
    .option(
      "--es-url <url>",
      "Elasticsearch base URL (e.g., http://localhost:9200/my-index). Defaults to ES_URL from .env"
    )
    .option(
      "--query-file <path>",
      "Path to Elasticsearch query JSON file",
      "./export-query.json"
    )
    .requiredOption(
      "--limit <number>",
      "Number of queries to export",
      (value) => {
        const parsed = parseInt(value, 10);
        if (Number.isNaN(parsed) || parsed < 1) {
          throw new Error("Limit must be a positive integer");
        }
        return parsed;
      }
    )
    .option(
      "--output <path>",
      "Output file path (defaults to ./data/queries.json)"
    );
}

export async function runExportFromElasticsearch(options: ExportFromElasticsearchOptions): Promise<void> {
  const esUrl = options.esUrl || process.env.ES_URL;
  if (!esUrl) {
    throw new Error(
      "Elasticsearch URL is required. Provide it via --es-url or set ES_URL in .env file"
    );
  }

  const queryFilePath = resolve(options.queryFile);
  const outputPath = options.output || resolve("./data/queries.json");
  const queries = await fetchQueriesFromElasticsearch(esUrl, queryFilePath, options.limit);

  if (queries.length === 0) {
    throw new Error("No valid queries were extracted from Elasticsearch logs");
  }

  writeFileSync(outputPath, JSON.stringify(queries, null, 2));
  console.log(`
Successfully exported ${queries.length} queries to ${outputPath}`);
}

export async function main(argv = process.argv): Promise<void> {
  const command = createExportFromElasticsearchProgram();
  command.parse(argv);
  const options = command.opts<ExportFromElasticsearchOptions>();
  await runExportFromElasticsearch(options);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error("Error:", error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
