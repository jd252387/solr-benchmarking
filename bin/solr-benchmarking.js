#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Command } from 'commander';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');
const BENCHMARK_NAME_PATTERN = /^[A-Za-z0-9_-]+$/;

function stringifyOption(value) {
  return String(value);
}

function appendOption(args, flag, value) {
  if (value === undefined || value === null || value === false) {
    return;
  }

  args.push(flag);

  if (value !== true) {
    args.push(stringifyOption(value));
  }
}

function spawnOrExit(command, args, options = {}) {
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

function runTsxScript(scriptPath, args) {
  process.exit(spawnOrExit('node', ['--import', 'tsx', scriptPath, ...args]));
}

function runShellCommand(command, env = process.env) {
  process.exit(spawnOrExit(command, [], { shell: true, env }));
}

function parsePositiveInteger(value, label) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`${label} must be a positive integer.`);
  }
  return parsed;
}

function validateBenchmarkName(benchmarkName) {
  if (!BENCHMARK_NAME_PATTERN.test(benchmarkName)) {
    console.error('Benchmark name must use only letters, numbers, hyphens, and underscores.');
    process.exit(1);
  }
}

function ensureBenchmarkDir(benchmarkName) {
  const benchmarkDir = path.join(repoRoot, benchmarkName);
  fs.mkdirSync(benchmarkDir, { recursive: true });
  return benchmarkDir;
}

function buildBenchmarkEnv(benchmarkName) {
  const benchmarkDir = ensureBenchmarkDir(benchmarkName);

  return {
    ...process.env,
    BENCHMARK_NAME: benchmarkName,
    BENCHMARK_DIR: benchmarkDir,
    REPORTS_DIR: benchmarkDir,
    K6_WEB_DASHBOARD_EXPORT: path.join(benchmarkDir, 'dashboard.html'),
  };
}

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
  .action((options) => {
    const args = ['--limit', stringifyOption(options.limit)];
    appendOption(args, '--es-url', options.esUrl);
    appendOption(args, '--query-file', options.queryFile);
    appendOption(args, '--output', options.output);
    runTsxScript('./src/export-from-elasticsearch.ts', args);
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
  .action((options) => {
    const args = ['--query-file', options.queryFile];
    appendOption(args, '--solr-url', options.solrUrl);
    appendOption(args, '--output', options.output);
    appendOption(args, '--dry-run', options.dryRun);
    appendOption(args, '--fl', options.fl);
    appendOption(args, '--rows', options.rows);
    runTsxScript('./src/normalize-queries.ts', args);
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
  .action((options) => {
    const exportArgs = [
      '--limit', stringifyOption(options.limit),
      '--query-file', options.queryFile,
    ];
    appendOption(exportArgs, '--es-url', options.esUrl);
    appendOption(exportArgs, '--output', options.output);

    const exportStatus = spawnOrExit('node', ['--import', 'tsx', './src/export-from-elasticsearch.ts', ...exportArgs]);
    if (exportStatus !== 0) {
      process.exit(exportStatus);
    }

    const normalizeArgs = ['--query-file', options.output || './data/queries.json'];
    appendOption(normalizeArgs, '--solr-url', options.solrUrl);
    appendOption(normalizeArgs, '--output', options.normalizedOutput);
    appendOption(normalizeArgs, '--dry-run', options.dryRun);
    appendOption(normalizeArgs, '--fl', options.fl);
    appendOption(normalizeArgs, '--rows', options.rows);
    runTsxScript('./src/normalize-queries.ts', normalizeArgs);
  });

program
  .command('test')
  .description('Run the k6 Solr benchmark with HTTP debug enabled')
  .allowUnknownOption(true)
  .argument('<benchmarkName>', 'Benchmark name used for the output directory')
  .argument('[k6Args...]', 'Additional arguments to pass to k6 after the default command')
  .action((benchmarkName, k6Args = []) => {
    validateBenchmarkName(benchmarkName);
    const benchmarkEnv = buildBenchmarkEnv(benchmarkName);
    process.exit(spawnOrExit('npx', ['dotenv', '--', 'k6', 'run', 'src/solr-benchmark.ts', '--http-debug', ...k6Args], { env: benchmarkEnv }));
  });

program
  .command('test:results')
  .description('Run the benchmark, extract result IDs, and sort the output files')
  .allowUnknownOption(true)
  .argument('<benchmarkName>', 'Benchmark name used for the output directory')
  .argument('[k6Args...]', 'Additional arguments to pass to k6 after the default command')
  .action((benchmarkName, k6Args = []) => {
    validateBenchmarkName(benchmarkName);
    const benchmarkEnv = buildBenchmarkEnv(benchmarkName);
    const benchmarkDir = benchmarkEnv.BENCHMARK_DIR;
    const resultFile = path.join(benchmarkDir, 'results.txt');
    const sortedResultFile = path.join(benchmarkDir, 'results.txt-sorted.txt');
    const escapedArgs = k6Args.map((arg) => JSON.stringify(arg)).join(' ');
    const argSuffix = escapedArgs ? ` ${escapedArgs}` : '';
    const extractCommand = `node --import tsx ./scripts/extract-results.ts --output ${JSON.stringify(resultFile)}`;
    const sortCommand = `node --import tsx ./scripts/sort-results.ts --input ${JSON.stringify(resultFile)} --output ${JSON.stringify(sortedResultFile)}`;
    runShellCommand(`npx dotenv -- k6 run src/solr-benchmark.ts${argSuffix} 2>&1 | ${extractCommand} && ${sortCommand}`, benchmarkEnv);
  });

program.parse(process.argv);
