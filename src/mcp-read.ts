import { createHash } from "node:crypto";
import type { z } from "zod";
import type { readSchema } from "./mcp-contract.js";
import {
  boundedJson,
  endAtCodePoint,
  fitsJsonResult,
  toolError,
  type ToolResult
} from "./mcp-results.js";
import type { BundleSearch } from "./search.js";
import type { Concept } from "./types.js";

type ReadRequest = z.infer<typeof readSchema>;
type ReadTarget = {
  concept: Concept;
  search: BundleSearch;
  bundleIdentity: string;
  workspaceSource?: { name: string; kind: string; seedUrl?: string };
};

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("base64url");
}

function readCursor(revision: string, offset: number): string {
  return `${offset.toString(36)}.${digest([revision, offset]).slice(0, 22)}`;
}

function cursorOffset(cursor: string, revision: string, body: string): number | undefined {
  const match = /^([1-9a-z][0-9a-z]{0,10})\.[A-Za-z0-9_-]{22}$/.exec(cursor);
  if (!match) return;
  const offset = Number.parseInt(match[1], 36);
  if (offset >= body.length || endAtCodePoint(body, offset) !== offset) return;
  if (readCursor(revision, offset) === cursor) return offset;
}

function largestPage(
  offset: number,
  upperBound: number,
  body: string,
  payloadAt: (end: number) => Record<string, unknown>,
  maxChars: number
): number {
  // The last page has no cursor and can be smaller even when it has more body.
  if (fitsJsonResult(payloadAt(upperBound), maxChars)) return endAtCodePoint(body, upperBound);

  let best = offset;
  let low = offset + 1;
  let high = upperBound - 1;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const end = endAtCodePoint(body, middle);
    if (fitsJsonResult(payloadAt(end), maxChars)) {
      best = end;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return best;
}

export function readResult(request: ReadRequest, target: ReadTarget, maxChars: number): ToolResult {
  const { concept, search, workspaceSource } = target;
  const section =
    request.section_id === undefined
      ? undefined
      : search.readSection(concept.id, request.section_id, workspaceSource?.name);
  if (request.section_id !== undefined && !section) {
    return toolError(
      {
        code: "stale_section",
        message:
          "The section is invalid for this concept or source. Run search_concepts again for a current section_id."
      },
      maxChars
    );
  }

  const body = section?.body ?? concept.body;
  const source = workspaceSource && {
    sourceName: workspaceSource.name,
    ref: `${workspaceSource.name}:${concept.id}`
  };
  const essentialMetadata = {
    ...source,
    source_resource: section ? (concept.resource ?? null) : concept.resource,
    ...(section && { breadcrumb: section.breadcrumb })
  };
  const metadata = {
    ...essentialMetadata,
    ...(workspaceSource && {
      sourceKind: workspaceSource.kind,
      seedUrl: workspaceSource.seedUrl
    }),
    ...(!section && {
      frontmatter: concept.frontmatter,
      outbound_links: search.graph.outbound.get(concept.id) ?? [],
      backlinks: search.graph.backlinks.get(concept.id) ?? []
    })
  };

  let revision: string | undefined;
  const activeRevision = () =>
    (revision ??= digest([
      target.bundleIdentity,
      workspaceSource?.name,
      concept.id,
      concept.body,
      concept.resource,
      request.section_id
    ]));
  const offset =
    request.cursor === undefined ? 0 : cursorOffset(request.cursor, activeRevision(), body);
  if (offset === undefined) {
    return toolError(
      {
        code: "invalid_cursor",
        message:
          "The cursor is invalid or stale. Start a new read for this concept or search again for its section."
      },
      maxChars
    );
  }

  const upperBound = endAtCodePoint(
    body,
    Math.min(body.length, offset + Math.min(request.max_chars ?? maxChars, maxChars))
  );
  const payloadAt = (fields: Record<string, unknown>, end: number) => ({
    ...fields,
    markdown_body: body.slice(offset, end),
    ...(end < body.length && {
      partial: true,
      next_cursor: readCursor(activeRevision(), end)
    })
  });
  let best: { end: number; payload: Record<string, unknown> } | undefined;
  const variants = [metadata, { ...essentialMetadata, metadata_omitted: true }];
  for (const fields of variants) {
    const pageAt = (end: number) => payloadAt(fields, end);
    const end = largestPage(offset, upperBound, body, pageAt, maxChars);
    if (end === offset && offset < body.length) continue;
    const payload = pageAt(end);
    if (fitsJsonResult(payload, maxChars) && (!best || end > best.end)) best = { end, payload };
    if (best?.end === upperBound) break;
  }
  if (best) return boundedJson(best.payload, maxChars);

  return toolError(
    {
      code: "result_too_large",
      message:
        "Read metadata or the next character exceeds the response limit. Increase max_chars or the server response limit."
    },
    maxChars
  );
}
