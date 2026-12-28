import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { compareRuns } from '../src/compare-runs.ts';

function writeResultsFile(runDir: string, contents: string): void {
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, 'results-sorted.txt'), contents);
}

test('compare ignores missing queries in changed and empty-result statistics while reporting them in details', () => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'compare-runs-'));
  const firstRunDir = path.join(repoRoot, 'reports', 'run-a');
  const secondRunDir = path.join(repoRoot, 'reports', 'run-b');

  writeResultsFile(firstRunDir, ['only-in-first', 'doc-a', '', 'shared-empty', '# NO_RESULTS', '', 'shared-changed', 'doc-1', ''].join('\n'));
  writeResultsFile(secondRunDir, ['only-in-second', 'doc-z', '', 'shared-empty', '# NO_RESULTS', '', 'shared-changed', 'doc-2', ''].join('\n'));

  const comparison = compareRuns(repoRoot, { firstRunName: 'run-a', secondRunName: 'run-b' }) as {
    overallStatistics: Record<string, number>;
    changedQueryDetails: Array<Record<string, unknown>>;
  };

  assert.deepEqual(comparison.overallStatistics, {
    totalQueriesAcrossBothRuns: 4,
    comparableQueries: 2,
    conclusiveQueries: 1,
    conclusiveQueriesPercentage: 50,
    inconclusiveQueries: 1,
    erroredQueries: 0,
    changedQueries: 1,
    changedQueriesPercentage: 100,
    unchangedQueries: 0,
    queriesMissingInFirstRun: 1,
    queriesMissingInSecondRun: 1,
    emptyResultsInFirstRun: 1,
    emptyResultsInSecondRun: 1,
    emptyResultStatusChanged: 0,
    avgDiffBetweenQueryResults: 2,
    avgDocCountDifference: 0,
    maxDiffBetweenQueryResults: 2,
    maxDocCountDifference: 0,
    summaryMetricDifferences: {
      solrErrorsCountDiff: 0,
      solrSuccessRateDiff: 0,
      solrQTimeAvgDiff: 0,
      httpReqDurationAvgDiff: 0,
      checksPassRateDiff: 0,
    },
  });

  assert.deepEqual(comparison.changedQueryDetails, [
    {
      queryId: 'only-in-first',
      firstRunDocCount: 1,
      secondRunDocCount: 0,
      sharedDocCount: 0,
      uniqueToFirstRun: ['doc-a'],
      uniqueToSecondRun: [],
      missingFromFirstRun: false,
      missingFromSecondRun: true,
    },
    {
      queryId: 'only-in-second',
      firstRunDocCount: 0,
      secondRunDocCount: 1,
      sharedDocCount: 0,
      uniqueToFirstRun: [],
      uniqueToSecondRun: ['doc-z'],
      missingFromFirstRun: true,
      missingFromSecondRun: false,
    },
    {
      queryId: 'shared-changed',
      firstRunDocCount: 1,
      secondRunDocCount: 1,
      sharedDocCount: 0,
      uniqueToFirstRun: ['doc-1'],
      uniqueToSecondRun: ['doc-2'],
    },
  ]);
});

function compareResults(first: string[], second: string[], minConclusivePercentage?: number) {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'compare-runs-'));
  writeResultsFile(path.join(repoRoot, 'reports', 'run-a'), first.join('\n'));
  writeResultsFile(path.join(repoRoot, 'reports', 'run-b'), second.join('\n'));
  return compareRuns(repoRoot, { firstRunName: 'run-a', secondRunName: 'run-b', minConclusivePercentage });
}

test('verdict passes only when enough queries return matching hits', () => {
  const hit = ['q1', '# TOTAL 1', 'doc-1', ''];
  const empty = ['q2', '# TOTAL 0', '# NO_RESULTS', ''];

  assert.equal(compareResults(hit, hit).verdict.status, 'pass');
  assert.equal(compareResults([...hit, ...empty], [...hit, ...empty]).verdict.status, 'inconclusive');
  assert.equal(compareResults([...hit, ...empty], [...hit, ...empty], 50).verdict.status, 'pass');
});

test('verdict fails on errors, lost hits and different totals', () => {
  const hit = ['q1', '# TOTAL 1', 'doc-1', ''];
  const error = ['q1', '# ERROR docsPath not found', ''];

  assert.equal(compareResults(error, error).verdict.status, 'fail');
  assert.equal(compareResults(hit, ['q1', '# TOTAL 0', '# NO_RESULTS', '']).verdict.status, 'fail');
  assert.equal(compareResults(hit, ['q1', '# TOTAL 2', 'doc-1', '']).verdict.status, 'fail');
});
