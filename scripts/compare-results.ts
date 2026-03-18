#!/usr/bin/env npx tsx
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

interface ParsedQueryResult {
  queryId: string;
  docIds: string[];
  isNoResults: boolean;
}

interface QueryDiff {
  queryId: string;
  status: "changed" | "missing_in_first" | "missing_in_second";
  firstRun: {
    present: boolean;
    docIds: string[];
    totalDocIds: number;
    isNoResults: boolean;
  };
  secondRun: {
    present: boolean;
    docIds: string[];
    totalDocIds: number;
    isNoResults: boolean;
  };
  uniqueToFirstRun: string[];
  uniqueToSecondRun: string[];
  sharedDocIds: string[];
  symmetricDifferenceCount: number;
  overlapCount: number;
  overlapRatio: number;
}

const RESULT_FILE_CANDIDATES = ["results-sorted.txt", "results.txt"];
const NO_RESULTS_MARKER = "# NO_RESULTS";

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

function parseArgs(): { firstDir: string; secondDir: string } {
  const [, , firstDir, secondDir, ...rest] = process.argv;

  if (!firstDir || !secondDir || rest.length > 0) {
    fail("Usage: npx tsx scripts/compare-results.ts <first-results-dir> <second-results-dir>");
  }

  return { firstDir, secondDir };
}

function resolveResultsFile(resultsDir: string): string {
  const resolvedDir = path.resolve(resultsDir);

  let stats;
  try {
    stats = statSync(resolvedDir);
  } catch {
    fail(`Results directory not found: ${resultsDir}`);
  }

  if (!stats.isDirectory()) {
    fail(`Expected a directory but received: ${resultsDir}`);
  }

  for (const candidate of RESULT_FILE_CANDIDATES) {
    const candidatePath = path.join(resolvedDir, candidate);
    try {
      if (statSync(candidatePath).isFile()) {
        return candidatePath;
      }
    } catch {
      // Keep looking.
    }
  }

  const txtFiles = readdirSync(resolvedDir)
    .filter((entry) => entry.endsWith(".txt"))
    .sort((a, b) => a.localeCompare(b));

  if (txtFiles.length === 1) {
    return path.join(resolvedDir, txtFiles[0]);
  }

  if (txtFiles.length > 1) {
    fail(
      `Could not determine which results file to use in ${resultsDir}. Found: ${txtFiles.join(", ")}`
    );
  }

  fail(`No results file found in ${resultsDir}. Expected one of: ${RESULT_FILE_CANDIDATES.join(", ")}`);
}

function parseResultsFile(resultsFile: string): Map<string, ParsedQueryResult> {
  const content = readFileSync(resultsFile, "utf8").trim();
  const blocks = content === "" ? [] : content.split(/\n\s*\n/).filter((block) => block.trim() !== "");
  const results = new Map<string, ParsedQueryResult>();

  for (const block of blocks) {
    const lines = block
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "");

    if (lines.length === 0) {
      continue;
    }

    const [queryId, ...rawDocIds] = lines;
    const isNoResults = rawDocIds.length === 1 && rawDocIds[0] === NO_RESULTS_MARKER;
    const docIds = isNoResults ? [] : rawDocIds;

    if (results.has(queryId)) {
      fail(`Duplicate query id '${queryId}' found in ${resultsFile}`);
    }

    results.set(queryId, { queryId, docIds, isNoResults });
  }

  return results;
}

function sortStrings(values: Iterable<string>): string[] {
  return [...values].sort((a, b) => a.localeCompare(b));
}

function average(values: number[]): number {
  if (values.length === 0) {
    return 0;
  }

  const sum = values.reduce((acc, value) => acc + value, 0);
  return sum / values.length;
}

function buildQueryDiff(
  queryId: string,
  first: ParsedQueryResult | undefined,
  second: ParsedQueryResult | undefined
): QueryDiff {
  const firstSet = new Set(first?.docIds ?? []);
  const secondSet = new Set(second?.docIds ?? []);

  const uniqueToFirstRun = sortStrings([...firstSet].filter((docId) => !secondSet.has(docId)));
  const uniqueToSecondRun = sortStrings([...secondSet].filter((docId) => !firstSet.has(docId)));
  const sharedDocIds = sortStrings([...firstSet].filter((docId) => secondSet.has(docId)));
  const symmetricDifferenceCount = uniqueToFirstRun.length + uniqueToSecondRun.length;
  const overlapCount = sharedDocIds.length;
  const unionCount = overlapCount + symmetricDifferenceCount;
  const overlapRatio = unionCount === 0 ? 1 : overlapCount / unionCount;

  let status: QueryDiff["status"] = "changed";
  if (!first) {
    status = "missing_in_first";
  } else if (!second) {
    status = "missing_in_second";
  }

  return {
    queryId,
    status,
    firstRun: {
      present: Boolean(first),
      docIds: first?.docIds ?? [],
      totalDocIds: first?.docIds.length ?? 0,
      isNoResults: first?.isNoResults ?? false,
    },
    secondRun: {
      present: Boolean(second),
      docIds: second?.docIds ?? [],
      totalDocIds: second?.docIds.length ?? 0,
      isNoResults: second?.isNoResults ?? false,
    },
    uniqueToFirstRun,
    uniqueToSecondRun,
    sharedDocIds,
    symmetricDifferenceCount,
    overlapCount,
    overlapRatio,
  };
}

function main(): void {
  const { firstDir, secondDir } = parseArgs();
  const firstFile = resolveResultsFile(firstDir);
  const secondFile = resolveResultsFile(secondDir);
  const firstResults = parseResultsFile(firstFile);
  const secondResults = parseResultsFile(secondFile);

  const allQueryIds = sortStrings(new Set([...firstResults.keys(), ...secondResults.keys()]));
  const diffQueries: QueryDiff[] = [];
  let identicalQueryCount = 0;

  for (const queryId of allQueryIds) {
    const first = firstResults.get(queryId);
    const second = secondResults.get(queryId);

    const firstDocIds = first?.docIds ?? [];
    const secondDocIds = second?.docIds ?? [];
    const hasSamePresence = Boolean(first) === Boolean(second);
    const hasSameLength = firstDocIds.length === secondDocIds.length;
    const hasSameOrder = hasSameLength && firstDocIds.every((docId, index) => docId === secondDocIds[index]);

    if (hasSamePresence && hasSameOrder) {
      identicalQueryCount++;
      continue;
    }

    diffQueries.push(buildQueryDiff(queryId, first, second));
  }

  const changedQueryCount = diffQueries.length;
  const totalQueryCount = allQueryIds.length;
  const missingInFirstCount = diffQueries.filter((query) => query.status === "missing_in_first").length;
  const missingInSecondCount = diffQueries.filter((query) => query.status === "missing_in_second").length;
  const changedWithDifferentMembershipCount = diffQueries.filter((query) => query.symmetricDifferenceCount > 0).length;
  const changedWithReorderedOnlyCount = diffQueries.filter(
    (query) => query.status === "changed" && query.symmetricDifferenceCount === 0
  ).length;
  const emptyResultChangesCount = diffQueries.filter(
    (query) => query.firstRun.isNoResults !== query.secondRun.isNoResults
  ).length;
  const queriesWithNoResultsInEitherRunCount = allQueryIds.filter((queryId) => {
    const first = firstResults.get(queryId);
    const second = secondResults.get(queryId);
    return (first?.isNoResults ?? false) || (second?.isNoResults ?? false);
  }).length;

  const summary = {
    firstRun: {
      directory: path.resolve(firstDir),
      resultsFile: firstFile,
      queryCount: firstResults.size,
    },
    secondRun: {
      directory: path.resolve(secondDir),
      resultsFile: secondFile,
      queryCount: secondResults.size,
    },
    overall: {
      totalDistinctQueries: totalQueryCount,
      identicalQueries: identicalQueryCount,
      changedQueries: changedQueryCount,
      changedQueriesPct: totalQueryCount === 0 ? 0 : changedQueryCount / totalQueryCount,
      changedQueriesWithDifferentMembership: changedWithDifferentMembershipCount,
      changedQueriesWithReorderedOnlyResults: changedWithReorderedOnlyCount,
      queriesMissingInFirstRun: missingInFirstCount,
      queriesMissingInSecondRun: missingInSecondCount,
      queriesWithNoResultsInEitherRun: queriesWithNoResultsInEitherRunCount,
      changedQueriesWhereNoResultsStatusChanged: emptyResultChangesCount,
      avgSymmetricDifferenceCount: average(diffQueries.map((query) => query.symmetricDifferenceCount)),
      avgUniqueToFirstRunCount: average(diffQueries.map((query) => query.uniqueToFirstRun.length)),
      avgUniqueToSecondRunCount: average(diffQueries.map((query) => query.uniqueToSecondRun.length)),
      avgSharedDocCountForChangedQueries: average(diffQueries.map((query) => query.sharedDocIds.length)),
      avgOverlapRatioForChangedQueries: average(diffQueries.map((query) => query.overlapRatio)),
      maxSymmetricDifferenceCount: diffQueries.reduce(
        (max, query) => Math.max(max, query.symmetricDifferenceCount),
        0
      ),
    },
    changedQueries: diffQueries,
  };

  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
}

main();
