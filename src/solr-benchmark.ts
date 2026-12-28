import http from "k6/http";
import { check, sleep } from "k6";
import { Counter, Rate, Trend } from "k6/metrics";
import { SharedArray } from "k6/data";
import exec from "k6/execution";
import encoding from "k6/encoding";
import {
  type ExtractedResponse,
  type ResponseProfiles,
  extractResponse,
  parseResponseProfiles,
  profilesForHandler,
} from "./response-profiles.ts";
import type { QueryResult } from "./run-results.ts";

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
  error?: {
    msg?: string;
  };
}

// Environment variables with defaults
const SOLR_URL = __ENV.SOLR_URL || "http://localhost:8983/solr/collection1";
const QUERY_FILE = __ENV.QUERY_FILE || "../data/sample-queries.json";
const REPORTS_DIR = __ENV.BENCHMARK_DIR || __ENV.REPORTS_DIR || "reports";
const VUS = parseInt(__ENV.VUS || "10", 10);
const THINK_TIME = parseFloat(__ENV.THINK_TIME || "0.5");
const UNIQUE_ID_FIELD = __ENV.UNIQUE_ID_FIELD || "id";
const RESPONSE_PROFILES_FILE = __ENV.RESPONSE_PROFILES_FILE;
const responseProfiles: ResponseProfiles = RESPONSE_PROFILES_FILE
  ? parseResponseProfiles(open(RESPONSE_PROFILES_FILE))
  : {};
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

function recordFailure(queryId: string, error: string): void {
  solrErrors.add(1);
  solrSuccessRate.add(false);
  console.error(`Query ${queryId} failed: ${error}`);
  logResult({ queryId, docIds: [], error });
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
    recordFailure(queryId, `HTTP ${response.status}: response is not valid JSON`);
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
    let extracted: ExtractedResponse | null = null;
    try {
      extracted = extractResponse(
        solrResponse,
        profilesForHandler(responseProfiles, query.request_handler),
        UNIQUE_ID_FIELD
      );
    } catch (error) {
      recordFailure(queryId, (error as Error).message);
    }

    if (extracted) {
      solrQTime.add(solrResponse.responseHeader.QTime);
      solrSuccessRate.add(true);
      logResult({ queryId, ...extracted });
    }
  } else {
    recordFailure(
      queryId,
      solrResponse?.error?.msg ?? `HTTP ${response.status}: invalid Solr response`
    );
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
