# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

K6-based benchmarking tool for Apache Solr that reads queries from a JSON file, executes them against a Solr cluster, measures QTime from responses, and generates reports.

**Requirements**: K6 v1.5.0+ (native TypeScript support via esbuild), Node.js (for normalize script)

## Commands

```bash
# Run benchmark with defaults (loads config from .env)
npx solr-benchmarking test

# Run benchmark directly with k6
k6 run src/solr-benchmark.ts

# Run with custom configuration
k6 run \
  -e SOLR_URL=http://localhost:8983/solr/my_collection \
  -e QUERY_FILE=./data/my-queries.json \
  -e VUS=20 \
  src/solr-benchmark.ts

# Normalize datetime ranges in queries to match collection's actual date range
npx solr-benchmarking normalize --query-file ./data/queries.json

# Or with custom Solr URL
npx solr-benchmarking normalize --solr-url http://localhost:8983/solr/collection1 --query-file ./data/queries.json

# Export queries from Elasticsearch logs (ES_URL from .env, default query file)
npx solr-benchmarking export --limit 100

# Or specify custom options
npx solr-benchmarking export --es-url http://localhost:9200/my-logs --query-file ./custom-query.json --limit 100 --output ./data/queries.json

# Export from Elasticsearch and normalize in one command (uses SOLR_URL and ES_URL from .env)
npx solr-benchmarking export-and-normalize --limit 100 --fl field1,field2

# Install dependencies (TypeScript types, dotenv-cli)
npm install
```

## Configuration

Configuration is loaded from a `.env` file using `dotenv-cli`. Copy `.env.example` to `.env` and customize:

```bash
cp .env.example .env
```

### Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `SOLR_URL` | `http://localhost:8983/solr/collection1` | Solr base URL including collection |
| `SOLR_USERNAME` | (none) | Solr basic auth username (optional) |
| `SOLR_PASSWORD` | (none) | Solr basic auth password (optional) |
| `QUERY_FILE` | `./data/queries.json` | Path to query JSON file |
| `ES_URL` | `http://localhost:9200/solr-logs` | Elasticsearch URL for query export (format: http://host:port/index) |
| `ES_USERNAME` | (none) | Elasticsearch basic auth username (optional) |
| `ES_PASSWORD` | (none) | Elasticsearch basic auth password (optional) |
| `VUS` | `10` | Number of virtual users |
| `THINK_TIME` | `0.5` | Seconds between requests |
| `UNIQUE_ID_FIELD` | `id` | Field name containing unique document ID for results output |
| `RESPONSE_PROFILES_FILE` | (none) | Response profiles JSON file keyed by request handler (optional) |

Variables can also be overridden via command line with `-e` flags. The benchmark runs each query exactly once using K6's `shared-iterations` executor.

## Architecture

### Main Benchmark (`src/solr-benchmark.ts`)

K6 benchmark script that:

1. **Query Loading**: Uses K6's `SharedArray` to load queries from JSON file (memory-efficient across VUs)
2. **Request Execution**: Sends POST requests with JSON body to `SOLR_URL + request_handler`
3. **Metrics Collection**: Tracks custom metrics - `solr_qtime` (Trend), `solr_errors` (Counter), `solr_success_rate` (Rate)
4. **Report Generation**: Uses `handleSummary` to output results to `./reports/`

### Response Profiles (`src/response-profiles.ts`)

Defines where documents, totals and IDs are in a response, per request handler. Standard and grouped responses are built in. A missing path is an error, never an empty result. Shared by the K6 script and the normalize script, so it must not import Node.js modules.

### Compare (`src/compare-runs.ts`)

Compares two runs and returns a `pass`, `fail` or `inconclusive` verdict. Queries with zero hits in both runs are inconclusive.

### Normalize Script (`src/normalize-queries.ts`)

Node.js CLI tool (run via `tsx`) that normalizes datetime ranges in query files:

1. Reads Solr URL from `SOLR_URL` environment variable (or `--solr-url` flag)
2. Parses ISO8601 dates and Solr NOW expressions from queries
3. Samples timestamps from documents matching each query, or from the whole collection if none match (`src/timestamp-sampler.ts`)
4. Shifts all dates of a field by the same amount so the range contains the sampled timestamp, preserving duration (`src/date-clauses.ts`)
5. Optionally sets field list (fl parameter) and/or rows (limit parameter) for all queries
6. Outputs normalized query file for benchmarking against different data sets

### Export from Elasticsearch Script (`src/export-from-elasticsearch.ts`)

Node.js CLI tool (run via `tsx`) that exports Solr queries from Elasticsearch logs:

1. Reads Elasticsearch URL from `ES_URL` environment variable (or `--es-url` flag)
2. Reads query definition from `./export-query.json` by default (or `--query-file` flag)
3. Fetches logs from Elasticsearch using scroll API for efficient bulk retrieval
4. Extracts and URL-decodes the `param.json.val` field (Solr JSON DSL queries)
5. Exports queries in the format expected by normalize and benchmark scripts
6. Uses Elasticsearch document `_id` as the query identifier

Required Elasticsearch log fields:
- `param.json.val`: URL-encoded Solr JSON DSL query (spaces as + symbols)
- `request_handler`: Solr request handler path (e.g., `/select`)

Default query file location: `./export-query.json` (create this file with your ES query, see `examples/elasticsearch-query-example.json` for format)

### Combined Export and Normalize Workflow

For convenience, use the `export-and-normalize` script to export from Elasticsearch and normalize in one command:

```bash
npx solr-benchmarking export-and-normalize --limit 100 --fl field1,field2 --rows 10
```

This script:
1. Runs `export-es` to fetch queries from Elasticsearch (using `ES_URL` from `.env`)
2. Exports to `./data/queries.json` (default output)
3. Runs `normalize` on the exported queries (using `SOLR_URL` from `.env`)
4. Outputs normalized queries to `./data/queries-normalized.json`

**Requirements**: Set both `ES_URL` and `SOLR_URL` in your `.env` file before using this script.

## Query Format

Queries are JSON arrays where each object has:
- `id` (optional): Query identifier for results output (defaults to `query-N`)
- `json`: The Solr JSON Request API body
- `request_handler`: The Solr request handler path (e.g., `/select`)

Example in `examples/sample-queries.json`, user queries go in `data/queries.json` (gitignored).

## Results Output

After execution, query results are written to `reports/results.txt` in a diff-friendly format:

```
query-1
# TOTAL 3
doc-123
doc-456
doc-789

query-2
doc-abc
doc-def

query-3
# TOTAL 0
# NO_RESULTS

query-4
# ERROR docsPath not found in response
```

Each query's ID is followed by its result document IDs (one per line), with queries separated by blank lines. Queries with no results show `# NO_RESULTS`, and failed queries show `# ERROR` with the reason.

**Note**: For complete results when using multiple VUs, run with `VUS=1` to ensure all results are collected in a single execution context.

## Default Thresholds

- `solr_qtime`: p(95) < 1000ms, p(99) < 2000ms
- `solr_success_rate`: > 95%

## Development Guidelines

**Always verify changes work by running the corresponding npm script.** After making changes to any script, run it to confirm the expected output is produced:

| Script Modified | Verification Command |
|-----------------|---------------------|
| `src/normalize-queries.ts` | `npx solr-benchmarking normalize --query-file ./data/queries.json` |
| `src/export-from-elasticsearch.ts` | `npx solr-benchmarking export --limit 10` |
| `src/solr-benchmark.ts` | `npx solr-benchmarking test` or `k6 run src/solr-benchmark.ts` |
| CLI workflow | `npx solr-benchmarking export-and-normalize --limit 10` |

Check that the script:
1. Runs without errors
2. Produces the expected output format
3. Handles edge cases appropriately (e.g., missing env vars, invalid input)
