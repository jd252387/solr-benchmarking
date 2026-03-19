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
  const firstRunDir = path.join(repoRoot, 'run-a');
  const secondRunDir = path.join(repoRoot, 'run-b');

  writeResultsFile(firstRunDir, ['only-in-first', 'doc-a', '', 'shared-empty', '# NO_RESULTS', '', 'shared-changed', 'doc-1', ''].join('\n'));
  writeResultsFile(secondRunDir, ['only-in-second', 'doc-z', '', 'shared-empty', '# NO_RESULTS', '', 'shared-changed', 'doc-2', ''].join('\n'));

  const comparison = compareRuns(repoRoot, { firstRunName: 'run-a', secondRunName: 'run-b' }) as {
    overallStatistics: Record<string, number>;
    changedQueryDetails: Array<Record<string, unknown>>;
  };

  assert.deepEqual(comparison.overallStatistics, {
    totalQueriesAcrossBothRuns: 4,
    comparableQueries: 2,
    changedQueries: 1,
    changedQueriesPercentage: 50,
    unchangedQueries: 1,
    queriesMissingInFirstRun: 1,
    queriesMissingInSecondRun: 1,
    emptyResultsInFirstRun: 1,
    emptyResultsInSecondRun: 1,
    emptyResultStatusChanged: 0,
    avgDiffBetweenQueryResults: 1,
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
