import { matchAnyDate } from "./date-clauses.ts";
import {
  DEFAULT_PROFILES,
  type ResponseProfile,
  type ResponseProfiles,
  extractDocuments,
} from "./response-profiles.ts";

const FIELD_SAMPLE_SIZE = 1000;
const QUERY_SAMPLE_SIZE = 100;
const OUTLIER_FRACTION = 0.01;
const OVERRIDDEN_PARAMS = /^(rows|start|fl|sort|cursorMark|json\..*|(facet|hl|group|stats)(\..*)?)$/;

export interface SampledTimestamps {
  timestamps: Map<string, number>;
  isFromMatchingDocument: boolean;
}

export interface TimestampSampler {
  loadFieldSample(field: string): Promise<boolean>;
  sampleForQuery(query: unknown, fields: string[]): Promise<SampledTimestamps>;
}

interface TimestampSamplerOptions {
  solrUrl: string;
  headers: Record<string, string>;
  profiles: ResponseProfiles;
  random: () => number;
  seed: number;
}

export function createSeededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

export function trimOutliers(timestamps: number[]): number[] {
  const sorted = [...timestamps].sort((a, b) => a - b);
  const trimCount = Math.floor(sorted.length * OUTLIER_FRACTION);
  return sorted.slice(trimCount, sorted.length - trimCount);
}

function readTimestamps(document: Record<string, unknown>, field: string): number[] {
  return [document[field]].flat().map((value) => Date.parse(String(value))).filter(Number.isFinite);
}

function buildSamplingBody(json: Record<string, unknown>, fields: string[]): Record<string, unknown> {
  const { facet: _facet, sort: _sort, params, ...relaxed } = matchAnyDate(json) as Record<string, unknown>;
  const keptParams = Object.entries(params ?? {}).filter(([name]) => !OVERRIDDEN_PARAMS.test(name));

  return {
    ...relaxed,
    fields,
    limit: QUERY_SAMPLE_SIZE,
    offset: 0,
    params: { ...Object.fromEntries(keptParams), group: "false", hl: "false", facet: "false", stats: "false" },
  };
}

export function createTimestampSampler(options: TimestampSamplerOptions): TimestampSampler {
  const { solrUrl, headers, profiles, random, seed } = options;
  const fieldSamples = new Map<string, number[]>();
  let supportsRandomSort = true;

  const pick = <T>(items: T[]): T => items[Math.floor(random() * items.length)];

  async function postQuery(handler: string, body: Record<string, unknown>): Promise<unknown> {
    const response = await fetch(`${solrUrl}${handler}`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      const detail = (await response.json().catch(() => null)) as { error?: { msg?: string } } | null;
      throw new Error(`HTTP ${response.status}: ${detail?.error?.msg ?? response.statusText}`);
    }
    return response.json();
  }

  async function fetchDocuments(
    handler: string,
    body: Record<string, unknown>,
    responseProfiles: ResponseProfile[]
  ): Promise<Record<string, unknown>[]> {
    if (supportsRandomSort) {
      try {
        const response = await postQuery(handler, { ...body, sort: `random_${seed} asc` });
        return extractDocuments(response, responseProfiles);
      } catch (error) {
        if (!(error as Error).message.includes(`random_${seed}`)) {
          throw error;
        }
        supportsRandomSort = false;
        console.warn(
          'Warning: The schema has no "random_*" dynamic field, so samples follow the default result order'
        );
      }
    }
    return extractDocuments(await postQuery(handler, body), responseProfiles);
  }

  async function loadFieldSample(field: string): Promise<boolean> {
    try {
      const documents = await fetchDocuments(
        "/select",
        { query: "*:*", filter: [`${field}:[* TO *]`], fields: [field], limit: FIELD_SAMPLE_SIZE },
        DEFAULT_PROFILES
      );
      const timestamps = trimOutliers(documents.flatMap((document) => readTimestamps(document, field)));
      if (timestamps.length > 0) {
        fieldSamples.set(field, timestamps);
        return true;
      }
      console.warn(`Warning: No timestamps found for field "${field}"`);
    } catch (error) {
      console.warn(`Warning: Failed to sample field "${field}": ${(error as Error).message}`);
    }
    return false;
  }

  function isTypical(document: Record<string, unknown>, field: string): boolean {
    const sample = fieldSamples.get(field)!;
    return readTimestamps(document, field).some(
      (timestamp) => timestamp >= sample[0] && timestamp <= sample[sample.length - 1]
    );
  }

  async function fetchMatchingDocuments(query: unknown, fields: string[]): Promise<Record<string, unknown>[]> {
    const { json, request_handler: handler } = query as { json: Record<string, unknown>; request_handler: string };
    try {
      return await fetchDocuments(handler, buildSamplingBody(json, fields), [
        ...(profiles[handler] ?? []),
        ...DEFAULT_PROFILES,
      ]);
    } catch (error) {
      console.warn(`Warning: Failed to sample matching documents: ${(error as Error).message}`);
      return [];
    }
  }

  async function sampleForQuery(query: unknown, fields: string[]): Promise<SampledTimestamps> {
    const documents = await fetchMatchingDocuments(query, fields);
    const complete = documents.filter((document) =>
      fields.every((field) => readTimestamps(document, field).length > 0)
    );
    const typical = complete.filter((document) => fields.every((field) => isTypical(document, field)));
    const candidates = [typical, complete, documents].find((group) => group.length > 0);
    const document = candidates ? pick(candidates) : {};

    const timestamps = new Map(
      fields.map((field) => {
        const documentTimestamps = readTimestamps(document, field);
        return [field, pick(documentTimestamps.length > 0 ? documentTimestamps : fieldSamples.get(field)!)];
      })
    );
    return { timestamps, isFromMatchingDocument: complete.length > 0 };
  }

  return { loadFieldSample, sampleForQuery };
}
