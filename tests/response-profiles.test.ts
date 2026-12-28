import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_PROFILES, extractResponse, parseResponseProfiles, profilesForHandler } from '../src/response-profiles.ts';

test('default profiles read standard and grouped responses', () => {
  const docs = [{ id: 'a' }, { id: 2 }];
  const responses = [
    { response: { numFound: 9, docs } },
    { grouped: { team: { matches: 9, groups: [{ doclist: { docs: [docs[0]] } }, { doclist: { docs: [docs[1]] } }] } } },
    { grouped: { 'team.name': { matches: 9, doclist: { numFound: 9, docs } } } },
  ];

  for (const response of responses) {
    assert.deepEqual(extractResponse(response, DEFAULT_PROFILES, 'id'), { docIds: ['a', '2'], total: 9 });
  }
});

test('a grouped response without groups is empty rather than an error', () => {
  const response = { grouped: { team: { matches: 0, groups: [] } } };
  assert.deepEqual(extractResponse(response, DEFAULT_PROFILES, 'id'), { docIds: [], total: 0 });
});

test('a handler profile controls the document, total and ID locations', () => {
  const profiles = parseResponseProfiles(
    fs.readFileSync(path.resolve(import.meta.dirname, '../examples/response-profiles.json'), 'utf8')
  );
  const response = { result: { total: 5, items: [{ item_id: 'x' }] } };

  assert.deepEqual(extractResponse(response, profilesForHandler(profiles, '/custom-search'), 'id'), {
    docIds: ['x'],
    total: 5,
  });
  assert.equal(profilesForHandler(profiles, '/select'), DEFAULT_PROFILES);
});

test('missing paths and IDs are errors', () => {
  const profile = [{ docsPath: 'response.docs', totalPath: 'response.total' }];

  assert.throws(() => extractResponse({ result: {} }, profile, 'id'), /docsPath not found.*response has: result/);
  assert.throws(() => extractResponse({ response: { docs: [] } }, profile, 'id'), /totalPath not found/);
  assert.throws(() => extractResponse({ response: { docs: {} } }, profile, 'id'), /not a list of documents/);
  assert.throws(() => extractResponse({ response: { docs: [{ name: 'a' }] } }, profile, 'id'), /ID field "id" is missing/);
});

test('invalid profile files are rejected', () => {
  assert.throws(() => parseResponseProfiles('[]'), /keyed by request handler/);
  assert.throws(() => parseResponseProfiles('{"/a":{}}'), /requires docsPath/);
  assert.throws(() => parseResponseProfiles('{"/a":{"docsPath":"a..b"}}'), /invalid docsPath/);
  assert.throws(() => parseResponseProfiles('{"/a":{"docsPath":"a","totlPath":"b"}}'), /unknown keys: totlPath/);
});
