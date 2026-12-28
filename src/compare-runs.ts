import fs from 'node:fs';
import path from 'node:path';
import { type QueryResult, parseQueryResults } from './run-results.ts';

interface QueryComparisonDetail {
  queryId: string;
  firstRunDocCount: number;
  secondRunDocCount: number;
  sharedDocCount: number;
  uniqueToFirstRun: string[];
  uniqueToSecondRun: string[];
  missingFromFirstRun?: boolean;
  missingFromSecondRun?: boolean;
  firstRunTotal?: number;
  secondRunTotal?: number;
  firstRunError?: string;
  secondRunError?: string;
}

export interface ComparisonVerdict {
  status: 'pass' | 'fail' | 'inconclusive';
  reasons: string[];
}

interface RunSummaryMetrics {
  solrErrors?: number | null;
  solrSuccessRate?: number | null;
  solrQTimeAvg?: number | null;
  httpReqDurationAvg?: number | null;
  checksPassRate?: number | null;
}

interface ParsedRunData {
  runName: string;
  runDir: string;
  resultFile: string;
  queries: Map<string, QueryResult>;
  summaryMetrics: RunSummaryMetrics;
}

interface CompareRunsOptions {
  firstRunName: string;
  secondRunName: string;
  minConclusivePercentage?: number;
}

export const DEFAULT_MIN_CONCLUSIVE_PERCENTAGE = 80;
const RESULT_FILE_CANDIDATES = ['results-sorted.txt', 'results.txt'];

function findResultFile(runDir: string): string {
  for (const candidate of RESULT_FILE_CANDIDATES) {
    const filePath = path.join(runDir, candidate);
    if (fs.existsSync(filePath)) {
      return filePath;
    }
  }

  throw new Error(`Could not find a results file in ${runDir}. Expected one of: ${RESULT_FILE_CANDIDATES.join(', ')}`);
}

function readMetricValue(summary: Record<string, any>, metricName: string, field: string): number | null {
  const metric = summary.metrics?.[metricName];
  const rawValue = metric?.values?.[field];
  return typeof rawValue === 'number' ? rawValue : null;
}

function parseSummaryMetrics(runDir: string): RunSummaryMetrics {
  const summaryPath = path.join(runDir, 'summary.json');
  if (!fs.existsSync(summaryPath)) {
    return {};
  }

  try {
    const summary = JSON.parse(fs.readFileSync(summaryPath, 'utf-8')) as Record<string, any>;
    return {
      solrErrors: readMetricValue(summary, 'solr_errors', 'count'),
      solrSuccessRate: readMetricValue(summary, 'solr_success_rate', 'rate'),
      solrQTimeAvg: readMetricValue(summary, 'solr_qtime', 'avg'),
      httpReqDurationAvg: readMetricValue(summary, 'http_req_duration', 'avg'),
      checksPassRate: readMetricValue(summary, 'checks', 'rate'),
    };
  } catch (error) {
    console.warn(`Warning: failed to parse ${summaryPath}:`, error instanceof Error ? error.message : error);
    return {};
  }
}

function loadRunData(repoRoot: string, runName: string): ParsedRunData {
  const runDir = path.join(repoRoot, '/reports', runName);
  if (!fs.existsSync(runDir) || !fs.statSync(runDir).isDirectory()) {
    throw new Error(`Run directory does not exist: ${runDir}`);
  }

  const resultFile = findResultFile(runDir);

  return {
    runName,
    runDir,
    resultFile,
    queries: parseQueryResults(fs.readFileSync(resultFile, 'utf-8')),
    summaryMetrics: parseSummaryMetrics(runDir),
  };
}

function calculatePercentage(part: number, total: number): number {
  if (total === 0) {
    return 0;
  }

  return Number(((part / total) * 100).toFixed(2));
}

function average(values: number[]): number {
  if (values.length === 0) {
    return 0;
  }

  return Number((values.reduce((sum, value) => sum + value, 0) / values.length).toFixed(4));
}

function toSortedArray(values: Iterable<string>): string[] {
  return Array.from(values).sort((a, b) => a.localeCompare(b));
}

function compareQueryResults(firstDocIds: string[], secondDocIds: string[]): Omit<QueryComparisonDetail, 'queryId'> {
  const firstSet = new Set(firstDocIds);
  const secondSet = new Set(secondDocIds);

  const uniqueToFirstRun = toSortedArray(firstSet).filter((id) => !secondSet.has(id));
  const uniqueToSecondRun = toSortedArray(secondSet).filter((id) => !firstSet.has(id));
  const sharedDocCount = toSortedArray(firstSet).filter((id) => secondSet.has(id)).length;

  return {
    firstRunDocCount: firstSet.size,
    secondRunDocCount: secondSet.size,
    sharedDocCount,
    uniqueToFirstRun,
    uniqueToSecondRun,
  };
}

function hasHits(result: QueryResult): boolean {
  return result.docIds.length > 0 || (result.total ?? 0) > 0;
}

function describeResults(first?: QueryResult, second?: QueryResult): Partial<QueryComparisonDetail> {
  return {
    ...(first?.total !== undefined && { firstRunTotal: first.total }),
    ...(second?.total !== undefined && { secondRunTotal: second.total }),
    ...(first?.error !== undefined && { firstRunError: first.error }),
    ...(second?.error !== undefined && { secondRunError: second.error }),
  };
}

function totalsDiffer(first: QueryResult, second: QueryResult): boolean {
  return first.total !== undefined && second.total !== undefined && first.total !== second.total;
}

function decideVerdict(counts: {
  changed: number;
  errored: number;
  missing: number;
  conclusivePercentage: number;
  minConclusivePercentage: number;
}): ComparisonVerdict {
  const failures = [
    counts.changed > 0 && `${counts.changed} queries returned different results`,
    counts.errored > 0 && `${counts.errored} queries failed in at least one run`,
    counts.missing > 0 && `${counts.missing} queries are missing from one run`,
  ].filter((reason): reason is string => typeof reason === 'string');

  if (failures.length > 0) {
    return { status: 'fail', reasons: failures };
  }
  if (counts.conclusivePercentage < counts.minConclusivePercentage) {
    return {
      status: 'inconclusive',
      reasons: [`only ${counts.conclusivePercentage}% of comparable queries returned hits (minimum ${counts.minConclusivePercentage}%)`],
    };
  }
  return { status: 'pass', reasons: [] };
}

export function compareRuns(
  repoRoot: string,
  options: CompareRunsOptions
): Record<string, unknown> & { verdict: ComparisonVerdict } {
  const firstRun = loadRunData(repoRoot, options.firstRunName);
  const secondRun = loadRunData(repoRoot, options.secondRunName);
  const allQueryIds = toSortedArray(new Set([...firstRun.queries.keys(), ...secondRun.queries.keys()]));

  const changedQueries: QueryComparisonDetail[] = [];
  const diffMagnitudes: number[] = [];
  const docCountDiffs: number[] = [];
  let queriesMissingInFirstRun = 0;
  let queriesMissingInSecondRun = 0;
  let emptyResultsInFirstRun = 0;
  let emptyResultsInSecondRun = 0;
  let emptyResultStatusChanged = 0;
  let erroredQueries = 0;
  let changedConclusiveQueries = 0;
  const inconclusiveQueryIds: string[] = [];

  for (const queryId of allQueryIds) {
    const firstResult = firstRun.queries.get(queryId);
    const secondResult = secondRun.queries.get(queryId);
    const comparison = {
      queryId,
      ...compareQueryResults(firstResult?.docIds ?? [], secondResult?.docIds ?? []),
      ...describeResults(firstResult, secondResult),
    };

    if (!firstResult) {
      queriesMissingInFirstRun++;
    }
    if (!secondResult) {
      queriesMissingInSecondRun++;
    }
    if (firstResult && firstResult.error === undefined && !hasHits(firstResult)) {
      emptyResultsInFirstRun++;
    }
    if (secondResult && secondResult.error === undefined && !hasHits(secondResult)) {
      emptyResultsInSecondRun++;
    }

    if (!firstResult || !secondResult) {
      changedQueries.push({
        ...comparison,
        missingFromFirstRun: !firstResult,
        missingFromSecondRun: !secondResult,
      });
      continue;
    }

    if (firstResult.error !== undefined || secondResult.error !== undefined) {
      erroredQueries++;
      changedQueries.push(comparison);
      continue;
    }

    if (!hasHits(firstResult) && !hasHits(secondResult)) {
      inconclusiveQueryIds.push(queryId);
      continue;
    }

    if (hasHits(firstResult) !== hasHits(secondResult)) {
      emptyResultStatusChanged++;
    }

    const diffMagnitude = comparison.uniqueToFirstRun.length + comparison.uniqueToSecondRun.length;
    diffMagnitudes.push(diffMagnitude);
    docCountDiffs.push(Math.abs(comparison.firstRunDocCount - comparison.secondRunDocCount));

    if (diffMagnitude > 0 || totalsDiffer(firstResult, secondResult)) {
      changedConclusiveQueries++;
      changedQueries.push(comparison);
    }
  }

  const missingQueries = queriesMissingInFirstRun + queriesMissingInSecondRun;
  const comparableQueryCount = allQueryIds.length - missingQueries - erroredQueries;
  const conclusiveQueryCount = comparableQueryCount - inconclusiveQueryIds.length;
  const conclusivePercentage = calculatePercentage(conclusiveQueryCount, comparableQueryCount);
  const verdict = decideVerdict({
    changed: changedConclusiveQueries,
    errored: erroredQueries,
    missing: missingQueries,
    conclusivePercentage,
    minConclusivePercentage: options.minConclusivePercentage ?? DEFAULT_MIN_CONCLUSIVE_PERCENTAGE,
  });
  const outputDirName = `comparison-${options.firstRunName}-${options.secondRunName}`;
  const outputDir = path.join(repoRoot, outputDirName);
  fs.mkdirSync(outputDir, { recursive: true });

  const comparisonReport = {
    generatedAt: new Date().toISOString(),
    verdict,
    runs: {
      first: {
        name: firstRun.runName,
        directory: firstRun.runDir,
        resultFile: firstRun.resultFile,
        queryCount: firstRun.queries.size,
        summaryMetrics: firstRun.summaryMetrics,
      },
      second: {
        name: secondRun.runName,
        directory: secondRun.runDir,
        resultFile: secondRun.resultFile,
        queryCount: secondRun.queries.size,
        summaryMetrics: secondRun.summaryMetrics,
      },
    },
    overallStatistics: {
      totalQueriesAcrossBothRuns: allQueryIds.length,
      comparableQueries: comparableQueryCount,
      conclusiveQueries: conclusiveQueryCount,
      conclusiveQueriesPercentage: conclusivePercentage,
      inconclusiveQueries: inconclusiveQueryIds.length,
      erroredQueries,
      changedQueries: changedConclusiveQueries,
      changedQueriesPercentage: calculatePercentage(changedConclusiveQueries, conclusiveQueryCount),
      unchangedQueries: conclusiveQueryCount - changedConclusiveQueries,
      queriesMissingInFirstRun,
      queriesMissingInSecondRun,
      emptyResultsInFirstRun,
      emptyResultsInSecondRun,
      emptyResultStatusChanged,
      avgDiffBetweenQueryResults: average(diffMagnitudes),
      avgDocCountDifference: average(docCountDiffs),
      maxDiffBetweenQueryResults: diffMagnitudes.length > 0 ? Math.max(...diffMagnitudes) : 0,
      maxDocCountDifference: docCountDiffs.length > 0 ? Math.max(...docCountDiffs) : 0,
      summaryMetricDifferences: {
        solrErrorsCountDiff: (secondRun.summaryMetrics.solrErrors ?? 0) - (firstRun.summaryMetrics.solrErrors ?? 0),
        solrSuccessRateDiff: Number(((secondRun.summaryMetrics.solrSuccessRate ?? 0) - (firstRun.summaryMetrics.solrSuccessRate ?? 0)).toFixed(4)),
        solrQTimeAvgDiff: Number(((secondRun.summaryMetrics.solrQTimeAvg ?? 0) - (firstRun.summaryMetrics.solrQTimeAvg ?? 0)).toFixed(4)),
        httpReqDurationAvgDiff: Number(((secondRun.summaryMetrics.httpReqDurationAvg ?? 0) - (firstRun.summaryMetrics.httpReqDurationAvg ?? 0)).toFixed(4)),
        checksPassRateDiff: Number(((secondRun.summaryMetrics.checksPassRate ?? 0) - (firstRun.summaryMetrics.checksPassRate ?? 0)).toFixed(4)),
      },
    },
    changedQueryDetails: changedQueries,
    inconclusiveQueryIds,
  };

  fs.writeFileSync(path.join(outputDir, 'comparison.json'), `${JSON.stringify(comparisonReport, null, 2)}\n`);
  return comparisonReport;
}
