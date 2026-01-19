import http from "k6/http";
import { check, sleep } from "k6";
import { Counter, Rate, Trend } from "k6/metrics";
import { SharedArray } from "k6/data";

// Types for query structure
interface SolrQuery {
  id?: string;
  json: Record<string, unknown>;
  request_handler: string;
}

interface SolrResponse {
  responseHeader?: {
    QTime?: number;
    status?: number;
  };
  response?: {
    docs?: Array<Record<string, unknown>>;
  };
  error?: {
    msg?: string;
  };
}

// Result entry for collecting query results
interface QueryResult {
  queryId: string;
  docIds: string[];
}

// Environment variables with defaults
const SOLR_URL = __ENV.SOLR_URL || "http://localhost:8983/solr/collection1";
const QUERY_FILE = __ENV.QUERY_FILE || "../data/sample-queries.json";
const VUS = parseInt(__ENV.VUS || "10", 10);
const THINK_TIME = parseFloat(__ENV.THINK_TIME || "0.5");
const UNIQUE_ID_FIELD = __ENV.UNIQUE_ID_FIELD || "id";

// Results collector (populated during execution)
const results: QueryResult[] = [];

// Load queries using SharedArray for memory efficiency
const queries = new SharedArray<SolrQuery>("queries", () => {
  const file = open(QUERY_FILE);
  return JSON.parse(file) as SolrQuery[];
});

// Custom metrics
const solrQTime = new Trend("solr_qtime", true);
const solrErrors = new Counter("solr_errors");
const solrSuccessRate = new Rate("solr_success_rate");

// K6 options - use shared-iterations to run each query exactly once
export const options = {
  scenarios: {
    unique_queries: {
      executor: "shared-iterations",
      vus: VUS,
      iterations: queries.length,
      maxDuration: "1h",
    },
  },
  thresholds: {
    solr_qtime: ["p(95)<1000", "p(99)<2000"],
    solr_success_rate: ["rate>0.95"],
  },
};

export default function (): void {
  // Each iteration runs exactly once, so __ITER maps directly to query index
  const queryIndex = __ITER ?? 0;
  const query = queries[queryIndex];

  // Build the endpoint URL
  const endpoint = SOLR_URL + query.request_handler;

  // Send POST request with JSON body
  const response = http.post(endpoint, JSON.stringify(query.json), {
    headers: {
      "Content-Type": "application/json",
    },
    tags: {
      name: `query_${queryIndex}`,
      request_handler: query.request_handler,
    },
  });

  // Parse response
  let solrResponse: SolrResponse | null = null;
  try {
    solrResponse = JSON.parse(response.body as string) as SolrResponse;
  } catch {
    solrErrors.add(1);
    solrSuccessRate.add(false);
    console.error(`Failed to parse response for query ${queryIndex}`);
    // Collect result entry for parse failures
    const queryId = query.id || `query-${queryIndex}`;
    results.push({ queryId, docIds: [] });
    sleep(THINK_TIME);
    return;
  }

  // Check response validity
  const isSuccess = check(response, {
    "status is 200": (r) => r.status === 200,
    "response has QTime": () =>
      solrResponse?.responseHeader?.QTime !== undefined,
    "no error in response": () => solrResponse?.error === undefined,
  });

  if (isSuccess && solrResponse?.responseHeader?.QTime !== undefined) {
    // Record QTime metric
    solrQTime.add(solrResponse.responseHeader.QTime);
    solrSuccessRate.add(true);

    // Collect result document IDs
    const queryId = query.id || `query-${queryIndex}`;
    const docs = solrResponse.response?.docs || [];
    const docIds = docs.map((doc) => String(doc[UNIQUE_ID_FIELD] || ""));
    results.push({ queryId, docIds });
  } else {
    solrErrors.add(1);
    solrSuccessRate.add(false);

    // Still collect result entry for failed queries
    const queryId = query.id || `query-${queryIndex}`;
    results.push({ queryId, docIds: [] });

    if (solrResponse?.error) {
      console.error(
        `Solr error for query ${queryIndex}: ${solrResponse.error.msg}`
      );
    }
  }

  // Think time between requests
  sleep(THINK_TIME);
}

// Format results for diff-friendly output
function formatResults(queryResults: QueryResult[]): string {
  // Sort by query ID for consistent ordering
  const sorted = [...queryResults].sort((a, b) =>
    a.queryId.localeCompare(b.queryId)
  );

  const lines: string[] = [];
  for (const result of sorted) {
    lines.push(result.queryId);
    if (result.docIds.length === 0) {
      lines.push("# NO_RESULTS");
    } else {
      lines.push(...result.docIds);
    }
    lines.push(""); // Blank line between queries
  }

  return lines.join("\n");
}

// K6 summary handler - writes results and reports
export function handleSummary(data: object): Record<string, string> {
  console.log(results.length)
  const resultsText = formatResults(results);
  return {
    "reports/results.txt": resultsText,
    "reports/summary.json": JSON.stringify(data, null, 2),
  };
}