# Solr Benchmarking

A TypeScript-first benchmarking toolkit for Apache Solr built around [k6](https://grafana.com/docs/k6/latest/).

This project now supports a **full query lifecycle**:

1. Export Solr JSON queries from Elasticsearch logs
2. Normalize datetime filters against a target Solr collection
3. Benchmark each query exactly once with k6 (`shared-iterations`)
4. Extract and sort query result IDs for diff-friendly comparisons

## Features

- k6 benchmark runner for Solr JSON Request API queries
- Query execution with configurable VUs, think time, and query file path
- Optional Solr basic authentication
- Per-query result logging (`RESULT::...`) with extracted document IDs
- Query normalization utility for datetime ranges and exact datetime filters
- Elasticsearch export utility using scroll API
- Optional Elasticsearch basic authentication
- Helper scripts for extracting and sorting benchmark result sets

## Requirements

- **k6 v1.5.0+** (native TypeScript support)
- **Node.js 18+** (for CLI utilities run with `tsx`)
- A running **Apache Solr** instance
- (Optional) Elasticsearch access for query export workflow

## Installation

```bash
git clone <repository-url>
cd solr-benchmarking
npm install
```

## Configuration

Configuration is loaded from `.env` for npm scripts via `dotenv-cli`.

```bash
cp .env.example .env
```

### Environment variables

| Variable | Default | Description |
|---|---|---|
| `SOLR_URL` | `http://localhost:8983/solr/collection1` | Solr base URL including collection |
| `SOLR_USERNAME` | _(none)_ | Optional Solr basic auth username |
| `SOLR_PASSWORD` | _(none)_ | Optional Solr basic auth password |
| `QUERY_FILE` | `../data/sample-queries.json` | Query JSON file used by benchmark script |
| `VUS` | `10` | Number of virtual users |
| `THINK_TIME` | `0.5` | Delay between requests (seconds) |
| `UNIQUE_ID_FIELD` | `id` | Document field extracted into result output |
| `ES_URL` | _(none)_ | Elasticsearch URL including index (`http://host:9200/index`) |
| `ES_USERNAME` | _(none)_ | Optional Elasticsearch basic auth username |
| `ES_PASSWORD` | _(none)_ | Optional Elasticsearch basic auth password |

> You can override benchmark env vars directly with `k6 run -e KEY=value ...`.

## Query file format

Queries are JSON arrays. Each item should contain:

- `id` (optional): stable query identifier
- `json`: Solr JSON Request body
- `request_handler`: handler path, e.g. `/select`

Example file: `data/sample-queries.json`.

## Usage

### 1) Run benchmark

```bash
# Uses .env values via dotenv-cli
npm test

# Or run k6 directly
k6 run src/solr-benchmark.ts
```

With overrides:

```bash
k6 run \
  -e SOLR_URL=http://localhost:8983/solr/my_collection \
  -e QUERY_FILE=./data/my-queries.json \
  -e VUS=20 \
  -e THINK_TIME=0.2 \
  -e UNIQUE_ID_FIELD=item_id \
  src/solr-benchmark.ts
```

### 2) Normalize query datetimes

```bash
npm run normalize -- --query-file ./data/queries.json
```

Useful options:

```bash
npm run normalize -- \
  --query-file ./data/queries.json \
  --solr-url http://localhost:8983/solr/collection1 \
  --fl item_id,title \
  --rows 10
```

What normalization does:

- Finds datetime ranges like `field:[start TO end]` (including `NOW` expressions and wildcards)
- Finds exact datetime matches like `field:"2024-01-01T00:00:00Z"`
- Pulls `min/max/mean` field stats from Solr
- Rewrites datetime values using a normal distribution around field mean
- Preserves original duration for bounded ranges

### 3) Export queries from Elasticsearch logs

```bash
npm run export-es -- --limit 100
```

Common options:

```bash
npm run export-es -- \
  --es-url http://localhost:9200/solr-logs \
  --query-file ./export-query.json \
  --limit 100 \
  --output ./data/queries.json
```

Required log fields:

- `param.json.val` (URL-encoded Solr JSON request)
- `request_handler`

Example ES query template: `examples/elasticsearch-query-example.json`.

### 4) Export and normalize in one flow

```bash
npm run export-and-normalize -- --limit 100 --fl item_id --rows 10
```

This runs export first, then normalization on the exported file.

## Metrics and outputs

### k6 custom metrics

- `solr_qtime` (`Trend`)
- `solr_errors` (`Counter`)
- `solr_success_rate` (`Rate`)

Default thresholds:

- `solr_qtime`: `p(95) < 1000`, `p(99) < 2000`
- `solr_success_rate`: `rate > 0.95`

### Benchmark output files

- `reports/summary.json` (from `handleSummary`)
- Console lines prefixed with `RESULT::` for each query

### Extracting sortable result snapshots

```bash
npm run test:results
```

This pipeline:

1. Runs benchmark
2. Extracts `RESULT::` lines into timestamped `reports/results-<timestamp>.txt`
3. Sorts `reports/results.txt` lexicographically by query ID (when present)

## Project structure

```text
solr-benchmarking/
├── src/
│   ├── solr-benchmark.ts
│   ├── normalize-queries.ts
│   └── export-from-elasticsearch.ts
├── scripts/
│   ├── extract-results.ts
│   └── sort-results.ts
├── data/
│   ├── sample-queries.json
│   └── sample-queries-normalized.json
├── examples/
│   └── elasticsearch-query-example.json
├── reports/
├── .env.example
└── README.md
```

## License

MIT
