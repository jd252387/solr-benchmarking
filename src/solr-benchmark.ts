import http from "k6/http";
import { check, sleep } from "k6";
import { Counter, Rate, Trend } from "k6/metrics";
import { SharedArray } from "k6/data";
import exec from "k6/execution";
import encoding from "k6/encoding";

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
const REPORTS_DIR = __ENV.BENCHMARK_DIR || __ENV.REPORTS_DIR || "reports";
const VUS = parseInt(__ENV.VUS || "10", 10);
const THINK_TIME = parseFloat(__ENV.THINK_TIME || "0.5");
const UNIQUE_ID_FIELD = __ENV.UNIQUE_ID_FIELD || "id";
const solrUsername = __ENV.SOLR_USERNAME;
const solrPassword = __ENV.SOLR_PASSWORD;
const encodedSolrCredentials = solrUsername && solrPassword
  ? encoding.b64encode(`${solrUsername}:${solrPassword}`)
  : null;
console.log(`Extracting Unique ID field: ${UNIQUE_ID_FIELD}`);
console.log(`Writing benchmark artifacts to: ${REPORTS_DIR}`);

// Log result to console for post-processing extraction
function logResult(result: QueryResult): void {
  console.log(`RESULT::${JSON.stringify(result)}`);
}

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
  // Use global iteration counter to ensure unique query assignment across VUs
  const queryIndex = exec.scenario.iterationInTest;
  const query = queries[queryIndex];

  // Build the endpoint URL
  const endpoint = SOLR_URL + query.request_handler;

  // Inject benchID into the params section of the JSON body
  const queryId = query.id || `query-${queryIndex}`;
  const body = {
    ...query.json,
    params: {
      ...(query.json.params as Record<string, unknown> | undefined),
      benchID: queryId,
    },
  };

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };

  if (encodedSolrCredentials) {
    headers.Authorization = `Basic ${encodedSolrCredentials}`;
  }

  // Send POST request with JSON body
  const response = http.post(endpoint, JSON.stringify(body), {
    headers,
    tags: {
      name: `${query.id}`,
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
    logResult({ queryId, docIds: [] });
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
    const docs = solrResponse.response?.docs || [];
    const docIds = docs.map((doc) => String(doc[UNIQUE_ID_FIELD] || ""));
    logResult({ queryId, docIds });
  } else {
    solrErrors.add(1);
    solrSuccessRate.add(false);

    // Still collect result entry for failed queries
    logResult({ queryId, docIds: [] });

    if (solrResponse?.error) {
      console.error(
        `Solr error for query ${queryIndex}: ${solrResponse.error.msg}`
      );
    }
  }

  // Think time between requests
  sleep(THINK_TIME);
}

// K6 summary handler - writes reports
export function handleSummary(data: object): Record<string, string> {
  return {
    [`${REPORTS_DIR}/summary.json`]: JSON.stringify(data, null, 2),
  };
}
