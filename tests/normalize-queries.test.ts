import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { runNormalizeQueries } from '../src/normalize-queries.ts';

type SolrRequest = { handler: string; body: Record<string, any> };
type SolrReply = { status?: number; body: unknown };

const HOUR = 60 * 60 * 1000;

async function normalize(
  queries: unknown[],
  reply: (request: SolrRequest) => SolrReply,
  options: { fl?: string; rows?: number } = {}
) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'normalize-queries-'));
  const queryFile = path.join(tempDir, 'queries.json');
  const output = path.join(tempDir, 'queries-normalized.json');
  fs.writeFileSync(queryFile, JSON.stringify(queries));

  const original = { fetch: globalThis.fetch, log: console.log, warn: console.warn };
  const requests: SolrRequest[] = [];
  const logs: string[] = [];
  console.log = console.warn = (...args: unknown[]) => {
    logs.push(args.join(' '));
  };
  globalThis.fetch = async (input, init) => {
    const request = {
      handler: String(input).replace('http://solr.example.test/collection1', ''),
      body: JSON.parse(String(init?.body)),
    };
    requests.push(request);
    const { status = 200, body } = reply(request);
    return new Response(JSON.stringify(body), { status });
  };

  try {
    await runNormalizeQueries({ solrUrl: 'http://solr.example.test/collection1', queryFile, output, ...options });
  } finally {
    globalThis.fetch = original.fetch;
    console.log = original.log;
    console.warn = original.warn;
  }

  return { normalized: JSON.parse(fs.readFileSync(output, 'utf8')), requests, logs };
}

const docs = (...documents: unknown[]): SolrReply => ({ body: { response: { docs: documents } } });

function readRange(text: string, field: string): [number, number] {
  const [, start, end] = text.match(new RegExp(`${field}:\\[(\\S+) TO (\\S+)\\]`))!;
  return [Date.parse(start), Date.parse(end)];
}

test('ranges keep their duration and move around one matching document', async () => {
  const matching = { created_dt: '2024-03-01T12:00:00Z', updated_dt: ['2024-03-05T12:00:00Z'] };
  const { normalized, requests, logs } = await normalize(
    [
      {
        id: 'query-1',
        request_handler: '/custom',
        json: {
          query: 'team:a AND created_dt:[2026-01-01T00:00:00Z TO 2026-01-01T01:00:00Z]',
          filter: ['updated_dt:"NOW-1DAY"'],
          facet: { teams: 'unique(team)' },
          params: { group: 'true', 'group.field': 'team', defType: 'edismax' },
        },
      },
    ],
    ({ handler }) =>
      handler === '/custom' ? docs(matching) : docs({ created_dt: '2023-01-01T00:00:00Z', updated_dt: '2023-01-01T00:00:00Z' }),
    { fl: 'id,title', rows: 25 }
  );

  const [{ json }] = normalized;
  const [start, end] = readRange(json.query, 'created_dt');
  const created = Date.parse(matching.created_dt);
  assert.equal(end - start, HOUR);
  assert.ok(start <= created && created <= end);
  assert.deepEqual(json.filter, ['updated_dt:"2024-03-05T12:00:00.000Z"']);
  assert.equal(json.fields, 'id,title');
  assert.equal(json.limit, 25);
  assert.deepEqual(json.facet, { teams: 'unique(team)' });

  const sampling = requests.find((request) => request.handler === '/custom')!.body;
  assert.equal(sampling.query, 'team:a AND created_dt:[* TO *]');
  assert.deepEqual(sampling.filter, ['updated_dt:[* TO *]']);
  assert.equal(sampling.facet, undefined);
  assert.deepEqual(sampling.params, { defType: 'edismax', group: 'false', hl: 'false', facet: 'false', stats: 'false' });
  assert.ok(logs.some((entry) => entry.includes('1 queries used a matching document')));
});

test('queries without matching documents use the collection sample', async () => {
  const collectionDate = '2024-03-01T12:00:00Z';
  const { normalized, logs } = await normalize(
    [{ request_handler: '/select', json: { query: 'team:none AND created_dt:[2026-01-01T00:00:00Z TO 2026-01-01T01:00:00Z]' } }],
    ({ body }) => (body.query === '*:*' ? docs({ created_dt: collectionDate }) : docs())
  );

  const [start, end] = readRange(normalized[0].json.query, 'created_dt');
  assert.ok(start <= Date.parse(collectionDate) && Date.parse(collectionDate) <= end);
  assert.ok(logs.some((entry) => entry.includes('1 queries had no usable matching document')));
});

test('sampling works without a random sort field in the schema', async () => {
  const { requests, logs } = await normalize(
    [{ request_handler: '/select', json: { query: 'created_dt:[NOW-1DAY TO NOW]' } }],
    ({ body }) =>
      body.sort
        ? { status: 400, body: { error: { msg: `sort param field can't be found: ${body.sort.split(' ')[0]}` } } }
        : docs({ created_dt: '2024-03-01T12:00:00Z' })
  );

  assert.equal(requests.filter((request) => request.body.sort).length, 1);
  assert.equal(logs.filter((entry) => entry.includes('random_*')).length, 1);
});

test('field list and rows apply to queries without dates', async () => {
  const { normalized, requests } = await normalize(
    [{ request_handler: '/select', json: { query: 'price:[* TO 100]' } }],
    () => docs(),
    { fl: 'id', rows: 5 }
  );

  assert.deepEqual(normalized[0].json, { query: 'price:[* TO 100]', fields: 'id', limit: 5 });
  assert.equal(requests.length, 0);
});
