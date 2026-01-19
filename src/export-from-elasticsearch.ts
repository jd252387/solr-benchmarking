#!/usr/bin/env npx tsx

import { program } from "commander";
import { readFileSync, writeFileSync } from "fs";
import { resolve, dirname, basename, extname, join } from "path";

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

interface ElasticsearchResponse {
  hits: {
    hits: ElasticsearchHit[];
  };
}

interface SolrQuery {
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
 * Fetch queries from Elasticsearch using a query from a file
 */
async function fetchQueriesFromElasticsearch(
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

  // Ensure the query has a size parameter
  const queryWithSize = {
    ...(typeof esQuery === "object" && esQuery !== null ? esQuery : {}),
    size: limit,
  };

  // Execute the Elasticsearch query
  console.log(`Querying Elasticsearch at ${esUrl}...`);
  const response = await fetch(`${esUrl}/_search`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify(queryWithSize),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(
      `Elasticsearch query failed: ${response.status} ${response.statusText}\n${errorText}`
    );
  }

  const data: ElasticsearchResponse = await response.json();
  console.log(`Retrieved ${data.hits.hits.length} log entries from Elasticsearch`);

  // Parse and transform the results
  const queries: SolrQuery[] = [];
  const skippedCount = { noJsonVal: 0, noRequestHandler: 0, parseError: 0 };

  for (const hit of data.hits.hits) {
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
}

/**
 * Main function
 */
async function main() {
  program
    .name("export-from-elasticsearch")
    .description(
      "Export Solr queries from Elasticsearch logs to a format compatible with the benchmark and normalize scripts"
    )
    .requiredOption(
      "--es-url <url>",
      "Elasticsearch base URL (e.g., http://localhost:9200/my-index)"
    )
    .requiredOption(
      "--query-file <path>",
      "Path to Elasticsearch query JSON file"
    )
    .requiredOption(
      "--limit <number>",
      "Number of queries to export",
      (value) => {
        const parsed = parseInt(value, 10);
        if (isNaN(parsed) || parsed < 1) {
          throw new Error("Limit must be a positive integer");
        }
        return parsed;
      }
    )
    .option(
      "--output <path>",
      "Output file path (defaults to ./data/queries.json)"
    )
    .parse();

  const options = program.opts<{
    esUrl: string;
    queryFile: string;
    limit: number;
    output?: string;
  }>();

  // Resolve paths
  const queryFilePath = resolve(options.queryFile);
  const outputPath = options.output || resolve("./data/queries.json");

  try {
    // Fetch and transform queries
    const queries = await fetchQueriesFromElasticsearch(
      options.esUrl,
      queryFilePath,
      options.limit
    );

    if (queries.length === 0) {
      console.error(
        "Error: No valid queries were extracted from Elasticsearch logs"
      );
      process.exit(1);
    }

    // Write output
    writeFileSync(outputPath, JSON.stringify(queries, null, 2));
    console.log(`\nSuccessfully exported ${queries.length} queries to ${outputPath}`);
  } catch (error) {
    console.error(
      "Error:",
      error instanceof Error ? error.message : error
    );
    process.exit(1);
  }
}

main().catch((error) => {
  console.error("Unexpected error:", error);
  process.exit(1);
});
