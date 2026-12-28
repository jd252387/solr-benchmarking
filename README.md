# Solr Benchmarking Tool

A K6-based benchmarking tool for Apache Solr that now ships with a `solr-benchmarking` CLI for exporting, normalizing, and running benchmark workflows without remembering npm script names.

## Requirements

- **K6 v0.57+** - Required for native TypeScript support via esbuild
- **Apache Solr** - A running Solr instance with a collection to test against

### Installing K6

See the [official K6 installation guide](https://grafana.com/docs/k6/latest/set-up/install-k6/) for your platform.

**Linux (Debian/Ubuntu):**
```bash
sudo gpg -k
sudo gpg --no-default-keyring --keyring /usr/share/keyrings/k6-archive-keyring.gpg --keyserver hkp://keyserver.ubuntu.com:80 --recv-keys C5AD17C747E3415A3642D57D77C6C491D6AC1D69
echo "deb [signed-by=/usr/share/keyrings/k6-archive-keyring.gpg] https://dl.k6.io/deb stable main" | sudo tee /etc/apt/sources.list.d/k6.list
sudo apt-get update
sudo apt-get install k6
```

**macOS:**
```bash
brew install k6
```

**Windows:**
```bash
choco install k6
```

## Installation

```bash
# Clone the repository
git clone <repository-url>
cd solr-benchmarking

# Install dependencies and the local CLI binary
npm install
```

## CLI Usage

After `npm install`, use the local CLI with `npx solr-benchmarking` (or `./bin/solr-benchmarking.js`).

```bash
# Show all commands
npx solr-benchmarking --help

# Export queries from Elasticsearch logs
npx solr-benchmarking export --limit 100

# Normalize a query file
npx solr-benchmarking normalize --query-file ./data/queries.json --fl item_id --rows 10

# Run export then normalize in one command
npx solr-benchmarking export-and-normalize --limit 100 --fl item_id --rows 10

# Run the benchmark (artifacts go to ./my_bench/)
npx solr-benchmarking run my_bench

# Publish this run's metrics to InfluxDB v2 via the xk6 extension
npx solr-benchmarking run my_bench --publish-influxdb

# Compare two benchmark runs and emit JSON output
npx solr-benchmarking compare my_bench my_other_bench
```

## Query File Format

Queries are defined in a JSON file as an array of objects. Each query object has:

- `json` - The JSON body to send to Solr (using the JSON Request API)
- `request_handler` - The Solr request handler path (e.g., `/select`)

### Example Query File

Create your query file at `./data/queries.json`:

```json
[
  {
    "json": {
      "query": "*:*",
      "limit": 10
    },
    "request_handler": "/select"
  },
  {
    "json": {
      "query": "category:electronics",
      "facet": {
        "brands": { "type": "terms", "field": "brand" }
      }
    },
    "request_handler": "/select"
  },
  {
    "json": {
      "query": "price:[100 TO 500]",
      "limit": 20,
      "sort": "price asc"
    },
    "request_handler": "/select"
  }
]
```

See `examples/sample-queries.json` for more examples.

### Exporting Queries from Elasticsearch Logs

If you have Solr query logs stored in Elasticsearch, you can export them directly using the export script.

**Setup:**
1. Set `ES_URL` in your `.env` file (e.g., `ES_URL=http://localhost:9200/solr-logs`)
2. Create `./export-query.json` with your Elasticsearch query (see `examples/elasticsearch-query-example.json`)

**Usage:**
```bash
# Export 100 queries using defaults from .env
npx solr-benchmarking export --limit 100

# Or override with command-line options
npx solr-benchmarking export \
  --es-url http://localhost:9200/custom-index \
  --query-file ./custom-query.json \
  --limit 100 \
  --output ./data/queries.json
```

**Required Elasticsearch log fields:**
- `param.json.val` - URL-encoded Solr JSON DSL query
- `request_handler` - Solr request handler path

The script will:
1. Read ES URL from `.env` file (ES_URL) or `--es-url` flag
2. Read query from `./export-query.json` or `--query-file` flag
3. Use scroll API to efficiently fetch documents in batches
4. URL-decode the queries (handling `+` as spaces)
5. Extract the `_id` from each log entry as the query identifier
6. Export to the standard query format used by this tool

### Combined Export and Normalize

For a complete workflow, use the combined script to export from Elasticsearch and normalize in one command:

```bash
# Export and normalize queries in one step
npx solr-benchmarking export-and-normalize --limit 100 --fl field1,field2
```

This will:
1. Export queries from Elasticsearch (using `ES_URL` from `.env`)
2. Save to `./data/queries.json`
3. Normalize datetime ranges (using `SOLR_URL` from `.env`)
4. Apply field list if specified
5. Save normalized queries to `./data/queries-normalized.json`

**Prerequisites:**
- Set `ES_URL` in `.env` (e.g., `http://localhost:9200/solr-logs`)
- Set `SOLR_URL` in `.env` (e.g., `http://localhost:8983/solr/collection1`)
- Create `./export-query.json` with your Elasticsearch query

## Configuration Options

Configuration is done via environment variables passed to K6:

| Variable | Default | Description |
|----------|---------|-------------|
| `SOLR_URL` | `http://localhost:8983/solr/collection1` | Solr base URL including collection |
| `QUERY_FILE` | `./data/queries.json` | Path to the query JSON file |
| `UNIQUE_ID_FIELD` | `id` | Document ID field, unless the response profile sets `idField` |
| `RESPONSE_PROFILES_FILE` | (none) | Path to a response profiles JSON file |
| `VUS` | `10` | Number of virtual users (concurrent clients) |
| `THINK_TIME` | `0.5` | Seconds to wait between requests |
| `ENABLE_INFLUXDB` | `false` | Enable publishing `run` command metrics to InfluxDB v2 by default |
| `K6_INFLUXDB_ADDR` | `http://localhost:8086` | InfluxDB v2 server URL passed to `--out xk6-influxdb=...` |
| `K6_INFLUXDB_ORGANIZATION` | `(required when publishing)` | InfluxDB v2 organization name for the xk6 output |
| `K6_INFLUXDB_BUCKET` | `(required when publishing)` | InfluxDB v2 bucket that receives the k6 metrics |
| `K6_INFLUXDB_TOKEN` | `(required when publishing)` | InfluxDB v2 API token used by the xk6 output |

## Response Profiles

Standard and grouped Solr responses (`group.format=grouped`, `group.format=simple`, `group.query`, `group.main`) work without configuration. For other response shapes, set `RESPONSE_PROFILES_FILE` to a JSON file keyed by request handler:

```json
{
  "/custom-search": {
    "docsPath": "result.items",
    "totalPath": "result.total",
    "idField": "item_id"
  }
}
```

- `docsPath` (required): path to the document list. `*` and `[*]` match every key or array item, e.g. `grouped.*.groups[*].doclist.docs`.
- `totalPath` (optional): path to the hit count. Multiple matches are summed.
- `idField` (optional): document ID field, defaults to `UNIQUE_ID_FIELD`.

A handler can also have a list of profiles, and the first one whose `docsPath` exists is used. A configured handler no longer uses the built-in profiles. See `examples/response-profiles.json`.

A query fails if no `docsPath` matches, if `totalPath` is missing, or if a returned document has no ID.

The CLI resolves a relative `RESPONSE_PROFILES_FILE` from the repository root. When calling `k6 run` directly, use an absolute path.

## Date Normalization

`normalize` moves the dates in each query onto real documents:

1. It runs the query with its date clauses relaxed to `field:[* TO *]` and picks one matching document, avoiding timestamps outside the 1st-99th percentile of the field.
2. It shifts all dates of a field by the same amount, so durations are kept and the range contains that document's timestamp.
3. If no document matches, it uses a timestamp sampled from the whole collection.

This sends one extra request per query with dates. Samples are random if the schema has a `random_*` dynamic field (`solr.RandomSortField`); otherwise they follow the default result order. Use `--seed` to choose a different sample.

Normalize once and use the same file for every run you want to compare.

## Usage

### Basic Run

```bash
# Run with default settings
k6 run src/solr-benchmark.ts

# Or use the CLI (writes artifacts under ./my_bench/)
npx solr-benchmarking test my_bench
```

### Custom Configuration

```bash
# Run with custom Solr URL and query file
k6 run \
  -e SOLR_URL=http://localhost:8983/solr/my_collection \
  -e QUERY_FILE=./data/my-queries.json \
  src/solr-benchmark.ts

# Run with more virtual users
k6 run \
  -e SOLR_URL=http://localhost:8983/solr/my_collection \
  -e VUS=50 \
  -e THINK_TIME=0.2 \
  src/solr-benchmark.ts
```


### Benchmark output directories

The `run` command requires a benchmark name argument. That name becomes a directory at the project root, and benchmark artifacts are written there.

The `run` command can also publish metrics to InfluxDB v2. Set `ENABLE_INFLUXDB=true` in `.env` to enable it by default, or override it per run with `--publish-influxdb` / `--no-publish-influxdb`. When enabled, the CLI runs the repository-root `./k6-xk6-influxdb2.exe` binary, passes `--out xk6-influxdb=<K6_INFLUXDB_ADDR>`, and tags the metrics with `benchmarkDir=<benchmarkName>`. You must also set `K6_INFLUXDB_ORGANIZATION`, `K6_INFLUXDB_BUCKET`, and `K6_INFLUXDB_TOKEN` before publishing.

A minimal `.env` for InfluxDB v2 publishing looks like:

```bash
ENABLE_INFLUXDB=true
K6_INFLUXDB_ADDR=http://localhost:8086
K6_INFLUXDB_ORGANIZATION=my-org
K6_INFLUXDB_BUCKET=k6
K6_INFLUXDB_TOKEN=replace-with-your-influxdb-token
```

For example, `npx solr-benchmarking run my_bench` streams K6's progress, logs, and summary to the console while writing benchmark artifacts to:

- `./my_bench/summary.json`
- `./my_bench/dashboard.html`
- `./my_bench/results.txt`
- `./my_bench/results-sorted.txt`

To compare two completed runs, use `npx solr-benchmarking compare <first-run> <second-run>`. The CLI will read `results-sorted.txt` when present (falling back to `results.txt`), compare each query's returned document IDs and total hits, and write `comparison.json` under `./comparison-<first-run>-<second-run>/`. The JSON report includes overall statistics for comparable queries, missing queries, average result deltas, empty-result deltas, summary metric differences (when `summary.json` is available), and per-query lists of IDs unique to each run. Queries that are missing from one run are tracked in `changedQueryDetails` but are excluded from `changedQueries`, `changedQueriesPercentage`, and empty-result counters.

Each comparison ends with a verdict:

| Verdict | Meaning | Exit code |
|---------|---------|-----------|
| `pass` | Enough queries returned hits, and all of them match | 0 |
| `fail` | Results differ, a query failed in either run, or a query is missing from one run | 1 |
| `inconclusive` | Nothing differs, but too few queries returned hits | 1 |

Queries with zero hits in both runs are inconclusive and are not counted as unchanged. By default 80% of comparable queries must return hits; change it with `--min-conclusive <percent>`.

### Using K6 Native Options

You can also use K6's native options:

```bash
# Run for a specific duration
k6 run --duration 30s -e SOLR_URL=http://localhost:8983/solr/my_collection src/solr-benchmark.ts

# Run with ramping VUs
k6 run --stage 10s:10,30s:50,10s:0 src/solr-benchmark.ts
```

## Metrics

The benchmark tracks the following custom metrics:

| Metric | Type | Description |
|--------|------|-------------|
| `solr_qtime` | Trend | Solr query time (QTime) in milliseconds |
| `solr_errors` | Counter | Number of failed requests |
| `solr_success_rate` | Rate | Percentage of successful requests |

### Default Thresholds

- `solr_qtime`: p(95) < 1000ms, p(99) < 2000ms
- `solr_success_rate`: > 95%

## Output

### Console Output

The benchmark displays real-time progress and a summary including:
- Min, max, avg, median QTime
- p(90), p(95), p(99) percentiles
- Success rate
- Error count

### HTML Report

An HTML report is automatically generated at:
```
./reports/solr-benchmark-<timestamp>.html
```

### JSON Summary

A JSON summary is saved to:
```
./reports/latest-summary.json
```

## Interpreting Results

### QTime Metrics

- **avg**: Average query time - good for general performance
- **p(95)**: 95th percentile - 95% of queries complete within this time
- **p(99)**: 99th percentile - useful for identifying outliers
- **max**: Maximum query time - helps identify worst-case scenarios

### What to Look For

1. **High p(99) vs avg**: Large variance indicates inconsistent performance
2. **Increasing QTime over time**: May indicate cache warming or resource exhaustion
3. **High error rate**: Check Solr logs for query errors
4. **QTime vs HTTP time**: Large difference indicates network latency

## Project Structure

```
solr-benchmarking/
├── src/
│   └── solr-benchmark.ts     # Main K6 benchmark script
├── data/
│   └── queries.json          # Your query file (gitignored)
├── examples/
│   └── sample-queries.json   # Example query format
├── reports/                  # Generated reports (gitignored)
├── package.json              # NPM configuration
├── tsconfig.json             # TypeScript config (IDE support)
├── README.md                 # This file
└── .gitignore
```

## License

MIT
