export const RANGE_PATTERN = /(\w+):([[{])([^\]}]+?)\s+TO\s+([^\]}]+)([\]}])/g;
export const EXACT_MATCH_PATTERN = /(\w+):"([^"]+)"/g;
export const ISO8601_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z?$/;
export const NOW_PATTERN = /^NOW(?:\/[A-Z]+)?(?:[+-]\d+[A-Z]+(?:\/[A-Z]+)?)*$/;

export interface DateClause {
  field: string;
  start?: Date;
  end?: Date;
  exact?: Date;
}

export type DateParser = (value: string) => Date;

function isDate(value: string): boolean {
  return ISO8601_PATTERN.test(value) || NOW_PATTERN.test(value);
}

export function isDateRange(start: string, end: string): boolean {
  const bounds = [start, end].filter((bound) => bound !== "*");
  return bounds.length > 0 && bounds.every(isDate);
}

export function isExactDate(value: string): boolean {
  return isDate(value);
}

export function mapStrings(value: unknown, transform: (text: string) => string): unknown {
  if (typeof value === "string") {
    return transform(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => mapStrings(item, transform));
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, mapStrings(item, transform)])
    );
  }
  return value;
}

export function collectDateClauses(value: unknown, parseDate: DateParser): DateClause[] {
  const clauses: DateClause[] = [];

  mapStrings(value, (text) => {
    for (const [, field, , start, end] of text.matchAll(RANGE_PATTERN)) {
      if (isDateRange(start, end)) {
        clauses.push({
          field,
          ...(start !== "*" && { start: parseDate(start) }),
          ...(end !== "*" && { end: parseDate(end) }),
        });
      }
    }
    for (const [, field, date] of text.matchAll(EXACT_MATCH_PATTERN)) {
      if (isExactDate(date)) {
        clauses.push({ field, exact: parseDate(date) });
      }
    }
    return text;
  });

  return clauses;
}

export function matchAnyDate(value: unknown): unknown {
  return mapStrings(value, (text) =>
    text
      .replace(RANGE_PATTERN, (clause, field, _open, start, end) =>
        isDateRange(start, end) ? `${field}:[* TO *]` : clause
      )
      .replace(EXACT_MATCH_PATTERN, (clause, field, date) =>
        isExactDate(date) ? `${field}:[* TO *]` : clause
      )
  );
}

export function calculateShift(clauses: DateClause[], timestamp: number, random: () => number): number {
  const exact = clauses.find((clause) => clause.exact)?.exact;
  if (exact) {
    return timestamp - exact.getTime();
  }

  const shiftIntoWindow = (start: number, end: number): number =>
    timestamp - start - Math.floor(random() * (end - start));

  const closedRange = clauses.find((clause) => clause.start && clause.end);
  if (closedRange) {
    return shiftIntoWindow(closedRange.start!.getTime(), closedRange.end!.getTime());
  }

  const starts = clauses.flatMap((clause) => (clause.start ? [clause.start.getTime()] : []));
  const ends = clauses.flatMap((clause) => (clause.end ? [clause.end.getTime()] : []));
  const latestStart = Math.max(...starts);
  const earliestEnd = Math.min(...ends);

  if (starts.length > 0 && ends.length > 0 && latestStart <= earliestEnd) {
    return shiftIntoWindow(latestStart, earliestEnd);
  }
  return starts.length > 0 ? timestamp - latestStart - 1 : timestamp - earliestEnd + 1;
}
