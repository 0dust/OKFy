import { type z } from "zod";
import type { SearchResult } from "./search.js";

export type ToolResult = {
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

export function json(value: unknown, maxChars = 12000): ToolResult {
  return toolResult(value, structuredContentFor(value), maxChars);
}

export function toolResult(
  textPayload: unknown,
  structuredContent: Record<string, unknown> | undefined,
  maxChars: number,
  isError = false
): ToolResult {
  const serialized = JSON.stringify(textPayload, null, 2);
  const boundedStructuredContent = serialized.length <= maxChars ? structuredContent : undefined;
  let text = serialized;
  if (text.length > maxChars) text = `${text.slice(0, maxChars)}\n...truncated`;
  return {
    content: [{ type: "text", text }],
    structuredContent: boundedStructuredContent,
    isError
  };
}

export function toolError(error: Record<string, unknown>, maxChars = 12000): ToolResult {
  const detailed = { error };
  if (fitsJsonResult(detailed, maxChars))
    return { ...boundedJson(detailed, maxChars), isError: true };

  const concise = { error: { code: error.code, message: error.message } };
  const payload = fitsJsonResult(concise, maxChars) ? concise : { error: { code: error.code } };
  return { ...boundedJson(payload, maxChars), isError: true };
}

export function fitsJsonResult(
  value: Record<string, unknown> | readonly unknown[],
  maxChars: number
): boolean {
  return (
    JSON.stringify(value).length <= maxChars &&
    (!Array.isArray(value) || JSON.stringify({ results: value }).length <= maxChars)
  );
}

export function boundedJson(
  value: Record<string, unknown> | unknown[],
  maxChars: number
): ToolResult {
  const pretty = JSON.stringify(value, null, 2);
  const text = pretty.length <= maxChars ? pretty : JSON.stringify(value);
  return {
    content: [{ type: "text", text }],
    structuredContent: structuredContentFor(value),
    isError: false
  };
}

export function endAtCodePoint(text: string, end: number): number {
  const previous = text.charCodeAt(end - 1);
  const next = text.charCodeAt(end);
  return previous >= 0xd800 && previous <= 0xdbff && next >= 0xdc00 && next <= 0xdfff
    ? end - 1
    : end;
}

type SearchRow = SearchResult & {
  sourceName?: string;
  ref?: string;
  sourceKind?: string;
  seedUrl?: string;
};

export function searchResult(rows: SearchRow[], maxChars: number): ToolResult {
  const fitted: SearchRow[] = [];
  for (const row of rows) {
    const withoutDescription = { ...row, description: undefined };
    const condensed = {
      ...withoutDescription,
      snippet: row.snippet.slice(0, endAtCodePoint(row.snippet, 100))
    };
    const minimal = {
      ...withoutDescription,
      title: undefined,
      tags: [],
      sourceKind: undefined,
      seedUrl: undefined,
      snippet: ""
    };
    const fittingRow = [row, condensed, { ...withoutDescription, snippet: "" }, minimal].find(
      (candidate) => fitsJsonResult([...fitted, candidate], maxChars)
    );
    if (!fittingRow) break;
    fitted.push(fittingRow);
  }

  if ((rows.length > 0 && fitted.length === 0) || !fitsJsonResult(fitted, maxChars)) {
    return toolError(
      {
        code: "result_too_large",
        message: "Search results exceed the server response limit. Increase the response limit."
      },
      maxChars
    );
  }
  return boundedJson(fitted, maxChars);
}

function structuredContentFor(value: unknown): Record<string, unknown> | undefined {
  if (Array.isArray(value)) return { results: value };
  if (value && typeof value === "object") return value as Record<string, unknown>;
  if (value === undefined) return undefined;
  return { value };
}

export function argumentError(error: z.ZodError): Record<string, unknown> {
  return {
    code: "invalid_arguments",
    message: "Invalid tool arguments.",
    issues: error.issues
  };
}
