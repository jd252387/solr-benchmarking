export interface QueryResult {
  queryId: string;
  docIds: string[];
  total?: number;
  error?: string;
}

const NO_RESULTS_LINE = "# NO_RESULTS";
const TOTAL_PREFIX = "# TOTAL ";
const ERROR_PREFIX = "# ERROR ";

export function formatQueryResult(result: QueryResult): string {
  const lines = [result.queryId];

  if (result.error !== undefined) {
    lines.push(`${ERROR_PREFIX}${result.error.replace(/\s+/g, " ").trim() || "unknown error"}`);
  } else {
    if (result.total !== undefined) {
      lines.push(`${TOTAL_PREFIX}${result.total}`);
    }
    lines.push(...(result.docIds.length > 0 ? result.docIds : [NO_RESULTS_LINE]));
  }

  return `${lines.join("\n")}\n\n`;
}

export function parseQueryResults(content: string): Map<string, QueryResult> {
  const results = new Map<string, QueryResult>();

  for (const block of content.split(/\r?\n\r?\n/)) {
    const [queryId, ...lines] = block
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "");

    if (!queryId) {
      continue;
    }

    const result: QueryResult = { queryId, docIds: [] };
    for (const line of lines) {
      if (line.startsWith(ERROR_PREFIX)) {
        result.error = line.slice(ERROR_PREFIX.length);
      } else if (line.startsWith(TOTAL_PREFIX)) {
        result.total = Number(line.slice(TOTAL_PREFIX.length));
      } else if (line !== NO_RESULTS_LINE) {
        result.docIds.push(line);
      }
    }
    results.set(queryId, result);
  }

  return results;
}
