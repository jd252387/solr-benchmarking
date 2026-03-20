import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { runNormalizeQueries } from '../src/normalize-queries.ts';

function withMockedRandom(value: number, fn: () => Promise<void>): Promise<void> {
  const originalRandom = Math.random;
  Math.random = () => value;
  return fn().finally(() => {
    Math.random = originalRandom;
  });
}

test('runNormalizeQueries normalizes ranges and exact matches in place without changing query structure', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'normalize-queries-'));
  const queryFile = path.join(tempDir, 'queries.json');
  const outputFile = path.join(tempDir, 'queries-normalized.json');

  fs.writeFileSync(
    queryFile,
    JSON.stringify([
      {
        id: 'query-1',
        request_handler: '/select',
        json: {
          query: 'created_dt:[2024-01-01T00:00:00Z TO 2024-01-02T00:00:00Z] AND updated_dt:"NOW-1DAY"',
          filter: ['published_dt:[* TO NOW]'],
        },
      },
    ])
  );

  const originalFetch = globalThis.fetch;
  const originalLog = console.log;
  const logs: string[] = [];
  console.log = (...args: unknown[]) => {
    logs.push(args.map((arg) => String(arg)).join(' '));
  };

  globalThis.fetch = async (input: string | URL | Request) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
    const field = url.searchParams.get('stats.field')?.replace('{!min=true max=true mean=true}', '');
    const statsByField: Record<string, { min: string; max: string; mean: string }> = {
      created_dt: {
        min: '2024-01-01T00:00:00.000Z',
        max: '2024-12-31T00:00:00.000Z',
        mean: '2024-06-01T00:00:00.000Z',
      },
      updated_dt: {
        min: '2024-01-01T00:00:00.000Z',
        max: '2024-12-31T00:00:00.000Z',
        mean: '2024-06-15T00:00:00.000Z',
      },
      published_dt: {
        min: '2024-01-01T00:00:00.000Z',
        max: '2024-12-31T00:00:00.000Z',
        mean: '2024-07-01T00:00:00.000Z',
      },
    };

    const stats = field ? statsByField[field] : undefined;
    assert.ok(stats, `unexpected field stats lookup for ${field}`);

    return new Response(
      JSON.stringify({
        stats: {
          stats_fields: {
            [field as string]: stats,
          },
        },
      }),
      {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }
    );
  };

  try {
    await withMockedRandom(0.5, async () => {
      await runNormalizeQueries({
        solrUrl: 'http://solr.example.test/collection1',
        queryFile,
        output: outputFile,
        fl: 'id,title',
        rows: 25,
      });
    });
  } finally {
    globalThis.fetch = originalFetch;
    console.log = originalLog;
  }

  assert.ok(logs.some((entry) => entry.includes('Normalizing 1 query...')));
  assert.ok(logs.some((entry) => entry.includes('[########################] 1/1 queries normalized')));

  const normalized = JSON.parse(fs.readFileSync(outputFile, 'utf8'));
  assert.equal(normalized.length, 1);
  assert.equal(normalized[0].json.fields, 'id,title');
  assert.equal(normalized[0].json.limit, 25);
  assert.match(normalized[0].json.query, /created_dt:\[[^\]]+ TO [^\]]+\]/);
  assert.doesNotMatch(normalized[0].json.query, /2024-01-01T00:00:00Z TO 2024-01-02T00:00:00Z/);
  assert.match(normalized[0].json.query, /updated_dt:"\d{4}-\d{2}-\d{2}T/);
  assert.match(normalized[0].json.filter[0], /published_dt:\[\* TO \d{4}-\d{2}-\d{2}T/);
});

