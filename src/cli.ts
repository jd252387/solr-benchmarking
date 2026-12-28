import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Command } from 'commander';
import { config } from 'dotenv';
import { runExportFromElasticsearch } from './export-from-elasticsearch.ts';
import { DEFAULT_SEED, runNormalizeQueries } from './normalize-queries.ts';
import { DEFAULT_MIN_CONCLUSIVE_PERCENTAGE, compareRuns } from './compare-runs.ts';

config({ quiet: true });

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');
const k6InfluxDbBinary = path.join(repoRoot, 'k6-xk6-influxdb2.exe');
const BENCHMARK_NAME_PATTERN = /^[A-Za-z0-9_-]+$/;

function stringifyOption(value: unknown): string {
  return String(value);
}

function spawnOrExit(command: string, args: string[], options: Parameters<typeof spawnSync>[2] = {}): number {
  const result = spawnSync(command, args, {
    cwd: repoRoot,
    stdio: 'inherit',
    env: process.env,
    ...options,
  });

  if (result.error) {
    console.error(`Failed to run ${command}:`, result.error.message);
    process.exit(1);
  }

  return result.status ?? 1;
}

function runShellCommand(command: string, env = process.env): never {
  process.exit(spawnOrExit(command, [], { shell: true, env }));
}

function parsePositiveInteger(value: string, label: string): number {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`${label} must be a positive integer.`);
  }
  return parsed;
}

function parsePercentage(value: string): number {
  const parsed = Number(value);
  if (value.trim() === '' || !(parsed >= 0 && parsed <= 100)) {
    throw new Error('Percentage must be between 0 and 100.');
  }
  return parsed;
}

function parseBooleanEnv(value: string | undefined, fallback = false): boolean {
  if (value === undefined) {
    return fallback;
  }

  switch (value.trim().toLowerCase()) {
    case '1':
    case 'true':
    case 'yes':
    case 'on':
      return true;
    case '0':
    case 'false':
    case 'no':
    case 'off':
      return false;
    default:
      throw new Error(`Invalid boolean value: ${value}`);
  }
}

function validateBenchmarkName(benchmarkName: string): void {
  if (!BENCHMARK_NAME_PATTERN.test(benchmarkName)) {
    console.error('Benchmark name must use only letters, numbers, hyphens, and underscores.');
    process.exit(1);
  }
}

function ensureBenchmarkDir(benchmarkName: string): string {
  const benchmarkDir = path.join(repoRoot, "/reports", benchmarkName);
  fs.mkdirSync(benchmarkDir, { recursive: true });
  return benchmarkDir;
}

function buildBenchmarkEnv(benchmarkName: string): NodeJS.ProcessEnv {
  const benchmarkDir = ensureBenchmarkDir(benchmarkName);

  return {
    ...process.env,
    BENCHMARK_NAME: benchmarkName,
    BENCHMARK_DIR: benchmarkDir,
    REPORTS_DIR: benchmarkDir,
    K6_WEB_DASHBOARD_EXPORT: path.join(benchmarkDir, 'dashboard.html'),
    ...(process.env.RESPONSE_PROFILES_FILE && {
      RESPONSE_PROFILES_FILE: path.resolve(repoRoot, process.env.RESPONSE_PROFILES_FILE),
    }),
  };
}

function resolveInfluxDbPublishSetting(explicitOption: boolean | undefined): boolean {
  if (typeof explicitOption === 'boolean') {
    return explicitOption;
  }

  return parseBooleanEnv(process.env.ENABLE_INFLUXDB, false);
}

function validateInfluxDbConfiguration(env: NodeJS.ProcessEnv): void {
  const requiredVariables = [
    'K6_INFLUXDB_ORGANIZATION',
    'K6_INFLUXDB_BUCKET',
    'K6_INFLUXDB_TOKEN',
  ];
  const missingVariables = requiredVariables.filter((name) => !env[name]);

  if (missingVariables.length > 0) {
    console.error(`InfluxDB publishing requires the following environment variables: ${missingVariables.join(', ')}`);
    process.exit(1);
  }
}

function printRunSummary(options: {
  benchmarkName: string;
  benchmarkDir: string;
  shouldPublishToInfluxDb: boolean;
  k6Args: string[];
}): void {
  const runOptionSummaries = [
    `- Benchmark name: ${options.benchmarkName}`,
    `- Output directory: ${options.benchmarkDir}`,
    `- InfluxDB publishing: ${options.shouldPublishToInfluxDb ? 'enabled' : 'disabled'}`,
    `- Additional k6 arguments: ${options.k6Args.length > 0 ? options.k6Args.join(' ') : 'none'}`,
  ];

  console.log('Run started with the following options:');
  console.log(runOptionSummaries.join('\n'));
  console.log('K6 Dashboard UI is available at http://localhost:5665');
}

export async function runCli(argv = process.argv): Promise<void> {
  const program = new Command();
  program
    .name('solr-benchmarking')
    .description('CLI for exporting, normalizing, and benchmarking Solr queries')
    .showHelpAfterError();

  program
    .command('export')
    .description('Export Solr queries from Elasticsearch logs')
    .requiredOption('--limit <number>', 'Number of queries to export', (value) => parsePositiveInteger(value, 'Limit'))
    .option('--es-url <url>', 'Elasticsearch base URL (defaults to ES_URL from .env)')
    .option('--query-file <path>', 'Path to the Elasticsearch query JSON file', './export-query.json')
    .option('--output <path>', 'Output file path (defaults to ./data/queries.json)')
    .action(async (options) => {
      await runExportFromElasticsearch({
        esUrl: options.esUrl,
        queryFile: options.queryFile,
        limit: options.limit,
        output: options.output,
      });
    });

  program
    .command('normalize')
    .description('Normalize exported Solr queries against a Solr collection')
    .requiredOption('--query-file <path>', 'Path to the query JSON file to normalize')
    .option('--solr-url <url>', 'Solr base URL including collection (defaults to SOLR_URL from .env)')
    .option('--output <path>', 'Output file path (defaults to input-normalized.json)')
    .option('--dry-run', 'Show proposed changes without writing files')
    .option('--fl <fields>', 'Field list to set in every query (comma-separated)')
    .option('--rows <number>', 'Rows/limit to set in every query', (value) => parsePositiveInteger(value, 'Rows'))
    .option('--seed <number>', 'Seed for choosing sampled timestamps', (value) => parsePositiveInteger(value, 'Seed'), DEFAULT_SEED)
    .action(async (options) => {
      await runNormalizeQueries({
        solrUrl: options.solrUrl,
        queryFile: options.queryFile,
        output: options.output,
        dryRun: options.dryRun,
        fl: options.fl,
        rows: options.rows,
        seed: options.seed,
      });
    });

  program
    .command('export-and-normalize')
    .description('Export queries from Elasticsearch and then normalize them')
    .requiredOption('--limit <number>', 'Number of queries to export', (value) => parsePositiveInteger(value, 'Limit'))
    .option('--es-url <url>', 'Elasticsearch base URL (defaults to ES_URL from .env)')
    .option('--query-file <path>', 'Path to the Elasticsearch query JSON file', './export-query.json')
    .option('--output <path>', 'Export output file path (defaults to ./data/queries.json)')
    .option('--solr-url <url>', 'Solr base URL including collection (defaults to SOLR_URL from .env)')
    .option('--normalized-output <path>', 'Normalized output file path (defaults to input-normalized.json)')
    .option('--dry-run', 'Show normalization changes without writing files')
    .option('--fl <fields>', 'Field list to set in every normalized query (comma-separated)')
    .option('--rows <number>', 'Rows/limit to set in every normalized query', (value) => parsePositiveInteger(value, 'Rows'))
    .option('--seed <number>', 'Seed for choosing sampled timestamps', (value) => parsePositiveInteger(value, 'Seed'), DEFAULT_SEED)
    .action(async (options) => {
      await runExportFromElasticsearch({
        esUrl: options.esUrl,
        queryFile: options.queryFile,
        limit: options.limit,
        output: options.output,
      });

      await runNormalizeQueries({
        solrUrl: options.solrUrl,
        queryFile: options.output || './data/queries.json',
        output: options.normalizedOutput,
        dryRun: options.dryRun,
        fl: options.fl,
        rows: options.rows,
        seed: options.seed,
      });
    });
    
  program
    .command('compare')
    .description('Compare result files from two benchmark runs and write a JSON report')
    .argument('<firstRunName>', 'Name of the first benchmark directory')
    .argument('<secondRunName>', 'Name of the second benchmark directory')
    .option(
      '--min-conclusive <percent>',
      'Minimum percentage of comparable queries that must return hits',
      parsePercentage,
      DEFAULT_MIN_CONCLUSIVE_PERCENTAGE
    )
    .action((firstRunName, secondRunName, options) => {
      validateBenchmarkName(firstRunName);
      validateBenchmarkName(secondRunName);
      const comparison = compareRuns(repoRoot, {
        firstRunName,
        secondRunName,
        minConclusivePercentage: options.minConclusive,
      });
      const outputDir = path.join(repoRoot, `comparison-${firstRunName}-${secondRunName}`);
      const outputFile = path.join(outputDir, 'comparison.json');
      console.log(`Comparison written to ${outputFile}`);
      console.log(JSON.stringify(comparison, null, 2));
      console.log(`Verdict: ${[comparison.verdict.status, ...comparison.verdict.reasons].join(' - ')}`);
      process.exitCode = comparison.verdict.status === 'pass' ? 0 : 1;
    });

  program
    .command('run')
    .description('Run the benchmark, extract result IDs, and sort the output files')
    .option('--publish-influxdb', 'Publish k6 metrics to InfluxDB for this run')
    .option('--no-publish-influxdb', 'Disable InfluxDB publishing for this run')
    .allowUnknownOption(true)
    .argument('<benchmarkName>', 'Benchmark name used for the output directory')
    .argument('[k6Args...]', 'Additional arguments to pass to k6 after the default command')
    .action((benchmarkName, k6Args = [], options) => {
      validateBenchmarkName(benchmarkName);
      const shouldPublishToInfluxDb = resolveInfluxDbPublishSetting(options.publishInfluxdb);
      const benchmarkEnv = buildBenchmarkEnv(benchmarkName);
      const benchmarkDir = benchmarkEnv.BENCHMARK_DIR!;
      const resultFile = path.join(benchmarkDir, 'results.txt');
      const sortedResultFile = path.join(benchmarkDir, 'results-sorted.txt');
      const escapedArgs = k6Args.map((arg: string) => JSON.stringify(arg)).join(' ');
      const argSuffix = escapedArgs ? ` ${escapedArgs}` : '';
      const extractCommand = `node --import tsx ./scripts/extract-results.ts --output ${JSON.stringify(resultFile)}`;
      const sortCommand = `node --import tsx ./scripts/sort-results.ts --input ${JSON.stringify(resultFile)} --output ${JSON.stringify(sortedResultFile)}`;
      const influxDbUrl = benchmarkEnv.K6_INFLUXDB_ADDR;
      const influxArgs = shouldPublishToInfluxDb
        ? ` --out ${JSON.stringify(`xk6-influxdb=${influxDbUrl}`)} --tag ${JSON.stringify(`benchmarkDir=${benchmarkName}`)}`
        : '';

      if (shouldPublishToInfluxDb) {
        if (!influxDbUrl) {
          console.error('ENABLE_INFLUXDB is enabled, but K6_INFLUXDB_ADDR is not set.');
          process.exit(1);
        }

        validateInfluxDbConfiguration(benchmarkEnv);
      }

      printRunSummary({
        benchmarkName,
        benchmarkDir,
        shouldPublishToInfluxDb,
        k6Args,
      });

      const k6Command = shouldPublishToInfluxDb
        ? JSON.stringify(k6InfluxDbBinary)
        : 'k6';

      runShellCommand(`npx dotenv -- ${k6Command} run${influxArgs} src/solr-benchmark.ts${argSuffix} 2>&1 | ${extractCommand} && ${sortCommand}`, benchmarkEnv);
    });

  await program.parseAsync(argv);
}

if (import.meta.url === new URL(process.argv[1], 'file:').href) {
  runCli().catch((error) => {
    console.error('Error:', error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
