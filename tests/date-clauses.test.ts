import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateShift, collectDateClauses, matchAnyDate } from '../src/date-clauses.ts';
import { createSeededRandom, trimOutliers } from '../src/timestamp-sampler.ts';

const parseDate = (value: string): Date => new Date(value);
const timestamp = Date.parse('2024-06-01T00:00:00Z');

test('only date clauses are collected and relaxed', () => {
  const query = {
    query: 'created:{2026-01-01T00:00:00Z TO 2026-01-02T00:00:00Z] AND price:[* TO 100]',
    filter: ['updated:"2026-01-01T00:00:00Z"', 'name:"bob"', 'created:[* TO *]'],
  };

  assert.deepEqual(collectDateClauses(query, parseDate).map((clause) => clause.field), ['created', 'updated']);
  assert.deepEqual(matchAnyDate(query), {
    query: 'created:[* TO *] AND price:[* TO 100]',
    filter: ['updated:[* TO *]', 'name:"bob"', 'created:[* TO *]'],
  });
});

test('shifted clauses contain the sampled timestamp', () => {
  const start = new Date('2026-01-01T00:00:00Z');
  const end = new Date('2026-01-02T00:00:00Z');
  const clauseSets = [[{ start, end }], [{ start }], [{ end }], [{ start }, { end }], [{ exact: start }]];

  for (const clauses of clauseSets) {
    const shift = calculateShift(clauses.map((clause) => ({ field: 'created', ...clause })), timestamp, () => 0.5);
    for (const clause of clauses as Array<{ start?: Date; end?: Date; exact?: Date }>) {
      assert.ok(!clause.start || clause.start.getTime() + shift <= timestamp);
      assert.ok(!clause.end || clause.end.getTime() + shift >= timestamp);
      assert.ok(!clause.exact || clause.exact.getTime() + shift === timestamp);
    }
  }
});

test('outliers are trimmed from both ends', () => {
  const typical = Array.from({ length: 198 }, (_, index) => 1000 + index);
  const trimmed = trimOutliers([999999, ...typical, 0]);

  assert.equal(trimmed[0], 1001);
  assert.equal(trimmed.at(-1), 1196);
});

test('the same seed gives the same sequence', () => {
  const [first, second] = [createSeededRandom(7), createSeededRandom(7)];
  assert.deepEqual([first(), first(), first()], [second(), second(), second()]);
});
