import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const repoRoot = path.resolve(import.meta.dirname, '..');
const scriptPath = path.join(repoRoot, 'scripts/extract-results.ts');

test('extract-results preserves k6 logs on stdout while writing parsed results only to file', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'extract-results-'));
  const outputPath = path.join(tempDir, 'results.txt');
  const input = [
    'running (00m01.0s), 1/1 VUs, 1 complete and 0 interrupted iterations',
    'INFO[0001] warmup complete',
    'RESULT::{"queryId":"query-1","docIds":["doc-a","doc-b"]}',
    String.raw`time="2026-01-01" level=info msg="RESULT::{\"queryId\":\"query-2\",\"docIds\":[],\"error\":\"bad \\\"field\\\"\\nline\"}" source=console`,
    'RESULT::{"queryId":"query-3","docIds":[],"total":0}',
    'ERRO[0002] sample error log',
  ].join('\n');

  const result = spawnSync('node', ['--import', 'tsx', scriptPath, '--output', outputPath], {
    cwd: repoRoot,
    input,
    encoding: 'utf8',
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, [
    'running (00m01.0s), 1/1 VUs, 1 complete and 0 interrupted iterations',
    'INFO[0001] warmup complete',
    'ERRO[0002] sample error log',
    '',
  ].join('\n'));
  assert.equal(fs.readFileSync(outputPath, 'utf8'), [
    'query-1',
    'doc-a',
    'doc-b',
    '',
    'query-2',
    '# ERROR bad "field" line',
    '',
    'query-3',
    '# TOTAL 0',
    '# NO_RESULTS',
    '',
    '',
  ].join('\n'));
});
