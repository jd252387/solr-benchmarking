import fs from 'node:fs';
import path from 'node:path';

interface QueryComparisonDetail {
  queryId: string;
  firstRunDocCount: number;
  secondRunDocCount: number;
  sharedDocCount: number;
  uniqueToFirstRun: string[];
  uniqueToSecondRun: string[];
  missingFromFirstRun?: boolean;
  missingFromSecondRun?: boolean;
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
  queries: Map<string, string[]>;
  summaryMetrics: RunSummaryMetrics;
}

interface CompareRunsOptions {
  firstRunName: string;
  secondRunName: string;
}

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

function parseResultsFile(filePath: string): Map<string, string[]> {
  const content = fs.readFileSync(filePath, 'utf-8');
  const blocks = content.split(/\n\n/).filter((block) => block.trim() !== '');
  const queries = new Map<string, string[]>();

  for (const block of blocks) {
    const [queryIdLine, ...docLines] = block
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '');

    if (!queryIdLine) {
      continue;
    }

    const docIds = docLines.filter((line) => line !== '# NO_RESULTS');
    queries.set(queryIdLine, docIds);
  }

  return queries;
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
    queries: parseResultsFile(resultFile),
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

export function compareRuns(repoRoot: string, options: CompareRunsOptions): Record<string, unknown> {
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

  for (const queryId of allQueryIds) {
    const existsInFirstRun = firstRun.queries.has(queryId);
    const existsInSecondRun = secondRun.queries.has(queryId);
    const firstDocIds = firstRun.queries.get(queryId) ?? [];
    const secondDocIds = secondRun.queries.get(queryId) ?? [];

    if (!existsInFirstRun) {
      queriesMissingInFirstRun++;
    }
    if (!existsInSecondRun) {
      queriesMissingInSecondRun++;
    }

    if (existsInFirstRun && firstDocIds.length === 0) {
      emptyResultsInFirstRun++;
    }
    if (existsInSecondRun && secondDocIds.length === 0) {
      emptyResultsInSecondRun++;
    }
    if (existsInFirstRun && existsInSecondRun && (firstDocIds.length === 0) !== (secondDocIds.length === 0)) {
      emptyResultStatusChanged++;
    }

    const comparison = compareQueryResults(firstDocIds, secondDocIds);

    if (!existsInFirstRun || !existsInSecondRun) {
      changedQueries.push({
        queryId,
        ...comparison,
        missingFromFirstRun: !existsInFirstRun,
        missingFromSecondRun: !existsInSecondRun,
      });
      continue;
    }

    const diffMagnitude = comparison.uniqueToFirstRun.length + comparison.uniqueToSecondRun.length;
    const docCountDiff = Math.abs(comparison.firstRunDocCount - comparison.secondRunDocCount);

    diffMagnitudes.push(diffMagnitude);
    docCountDiffs.push(docCountDiff);

    if (diffMagnitude > 0) {
      changedQueries.push({
        queryId,
        ...comparison,
      });
    }
  }

  const comparableQueryCount = allQueryIds.length - queriesMissingInFirstRun - queriesMissingInSecondRun;
  const changedComparableQueries = changedQueries.filter((query) => !query.missingFromFirstRun && !query.missingFromSecondRun).length;
  const outputDirName = `comparison-${options.firstRunName}-${options.secondRunName}`;
  const outputDir = path.join(repoRoot, outputDirName);
  fs.mkdirSync(outputDir, { recursive: true });

  const comparisonReport = {
    generatedAt: new Date().toISOString(),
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
      changedQueries: changedComparableQueries,
      changedQueriesPercentage: calculatePercentage(changedComparableQueries, comparableQueryCount),
      unchangedQueries: comparableQueryCount - changedComparableQueries,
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
  };

  fs.writeFileSync(path.join(outputDir, 'comparison.json'), `${JSON.stringify(comparisonReport, null, 2)}\n`);
  return comparisonReport;
}
