# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

K6-based benchmarking tool for Apache Solr that reads queries from a JSON file, executes them against a Solr cluster, measures QTime from responses, and generates HTML reports.

**Requirements**: K6 v0.57+ (native TypeScript support via esbuild)

## Commands

```bash
# Run benchmark with defaults
k6 run src/solr-benchmark.ts

# Run via npm
npm test

# Run with custom configuration
k6 run \
  -e SOLR_URL=http://localhost:8983/solr/my_collection \
  -e QUERY_FILE=./data/my-queries.json \
  -e VUS=20 \
  src/solr-benchmark.ts

# Install TypeScript types for IDE support (optional)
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
| `QUERY_FILE` | `./data/queries.json` | Path to query JSON file |
| `VUS` | `10` | Number of virtual users |
| `ITERATIONS` | `queries.length * 10` | Total iterations |
| `THINK_TIME` | `0.5` | Seconds between requests |
| `UNIQUE_ID_FIELD` | `id` | Field name containing unique document ID for results output |

Variables can also be overridden via command line with `-e` flags.

## Architecture

Single-file K6 benchmark script (`src/solr-benchmark.ts`) that:

1. **Query Loading**: Uses K6's `SharedArray` to load queries from JSON file (memory-efficient across VUs)
2. **Request Execution**: Sends POST requests with JSON body to `SOLR_URL + request_handler`
3. **Metrics Collection**: Tracks custom metrics - `solr_qtime` (Trend), `solr_errors` (Counter), `solr_success_rate` (Rate)
4. **Report Generation**: Uses `handleSummary` with k6-reporter to output HTML and JSON reports to `./reports/`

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
doc-123
doc-456
doc-789

query-2
doc-abc
doc-def

query-3
# NO_RESULTS
```

Each query's ID is followed by its result document IDs (one per line), with queries separated by blank lines. Queries with no results show `# NO_RESULTS`.

**Note**: For complete results when using multiple VUs, run with `VUS=1` to ensure all results are collected in a single execution context.

## Default Thresholds

- `solr_qtime`: p(95) < 1000ms, p(99) < 2000ms
- `solr_success_rate`: > 95%
