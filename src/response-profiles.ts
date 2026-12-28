export interface ResponseProfile {
  docsPath: string;
  totalPath?: string;
  idField?: string;
}

export type ResponseProfiles = Record<string, ResponseProfile[]>;

export interface ExtractedResponse {
  docIds: string[];
  total?: number;
}

export const DEFAULT_PROFILES: ResponseProfile[] = [
  { docsPath: "response.docs", totalPath: "response.numFound" },
  { docsPath: "grouped.*.groups[*].doclist.docs", totalPath: "grouped.*.matches" },
  { docsPath: "grouped.*.doclist.docs", totalPath: "grouped.*.doclist.numFound" },
];

const PROFILE_KEYS = ["docsPath", "totalPath", "idField"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parsePath(path: string): string[] {
  return path.replace(/\[(\*|\d+)\]/g, ".$1").split(".");
}

function parseProfile(handler: string, value: unknown): ResponseProfile {
  if (!isRecord(value)) {
    throw new Error(`Response profile for "${handler}" must be an object`);
  }

  const unknownKeys = Object.keys(value).filter((key) => !PROFILE_KEYS.includes(key));
  if (unknownKeys.length > 0) {
    throw new Error(`Response profile for "${handler}" has unknown keys: ${unknownKeys.join(", ")}`);
  }

  if (value.docsPath === undefined) {
    throw new Error(`Response profile for "${handler}" requires docsPath`);
  }

  for (const [key, setting] of Object.entries(value)) {
    const isValidPath = typeof setting === "string" && parsePath(setting).every((segment) => segment !== "");
    const isValidField = typeof setting === "string" && setting !== "";
    if (key === "idField" ? !isValidField : !isValidPath) {
      throw new Error(`Response profile for "${handler}" has an invalid ${key}: ${JSON.stringify(setting)}`);
    }
  }

  return value as unknown as ResponseProfile;
}

export function parseResponseProfiles(content: string): ResponseProfiles {
  const parsed: unknown = JSON.parse(content);
  if (!isRecord(parsed)) {
    throw new Error("Response profiles file must contain a JSON object keyed by request handler");
  }

  const profiles: ResponseProfiles = {};
  for (const [handler, value] of Object.entries(parsed)) {
    const candidates = Array.isArray(value) ? value : [value];
    if (candidates.length === 0) {
      throw new Error(`Response profile list for "${handler}" is empty`);
    }
    profiles[handler] = candidates.map((candidate) => parseProfile(handler, candidate));
  }
  return profiles;
}

export function profilesForHandler(profiles: ResponseProfiles, handler: string): ResponseProfile[] {
  return profiles[handler] ?? DEFAULT_PROFILES;
}

function resolvePath(value: unknown, segments: string[]): unknown[] | null {
  if (segments.length === 0) {
    return [value];
  }
  if (typeof value !== "object" || value === null) {
    return null;
  }

  const [segment, ...remaining] = segments;
  if (segment !== "*") {
    return Object.prototype.hasOwnProperty.call(value, segment)
      ? resolvePath((value as Record<string, unknown>)[segment], remaining)
      : null;
  }

  const resolved: unknown[] = [];
  for (const child of Object.values(value)) {
    const childValues = resolvePath(child, remaining);
    if (childValues === null) {
      return null;
    }
    resolved.push(...childValues);
  }
  return resolved;
}

function matchProfile(
  response: unknown,
  profiles: ResponseProfile[]
): { profile: ResponseProfile; docs: Record<string, unknown>[] } {
  for (const profile of profiles) {
    const docLists = resolvePath(response, parsePath(profile.docsPath));
    if (docLists === null) {
      continue;
    }

    const docs: Record<string, unknown>[] = [];
    for (const docList of docLists) {
      if (!Array.isArray(docList) || !docList.every(isRecord)) {
        throw new Error(`"${profile.docsPath}" is not a list of documents`);
      }
      docs.push(...docList);
    }
    return { profile, docs };
  }

  const expectedPaths = profiles.map((profile) => profile.docsPath).join(", ");
  const actualKeys = isRecord(response) ? Object.keys(response).join(", ") : typeof response;
  throw new Error(`docsPath not found in response (expected: ${expectedPaths}; response has: ${actualKeys})`);
}

export function extractDocuments(response: unknown, profiles: ResponseProfile[]): Record<string, unknown>[] {
  return matchProfile(response, profiles).docs;
}

function extractTotal(response: unknown, totalPath: string): number {
  const totals = resolvePath(response, parsePath(totalPath));
  if (totals === null) {
    throw new Error(`totalPath not found in response (expected: ${totalPath})`);
  }

  return totals.reduce<number>((sum, total) => {
    if (typeof total !== "number") {
      throw new Error(`"${totalPath}" is not a number`);
    }
    return sum + total;
  }, 0);
}

export function extractResponse(
  response: unknown,
  profiles: ResponseProfile[],
  defaultIdField: string
): ExtractedResponse {
  const { profile, docs } = matchProfile(response, profiles);
  const idField = profile.idField ?? defaultIdField;

  const docIds = docs.map((doc) => {
    const id = doc[idField];
    if (id === undefined || id === null || id === "") {
      throw new Error(`ID field "${idField}" is missing from a returned document`);
    }
    return String(id);
  });

  return profile.totalPath === undefined
    ? { docIds }
    : { docIds, total: extractTotal(response, profile.totalPath) };
}
