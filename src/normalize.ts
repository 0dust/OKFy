import * as cheerio from "cheerio";
import TurndownService from "turndown";
import { parseMarkdown } from "./markdown-ast.js";
import { projectMdx } from "./mdx.js";
import type { DocumentDiagnostic, NormalizedDocument, RawDocument } from "./types.js";

const turndown = new TurndownService({
  codeBlockStyle: "fenced",
  headingStyle: "atx",
  bulletListMarker: "-"
});

turndown.keep(["table"]);

export function extractHeadings(
  markdown: string
): Array<{ depth: number; text: string; slug: string }> {
  return parseMarkdown(markdown).headings.map(({ depth, text, slug }) => ({ depth, text, slug }));
}

export function extractMarkdownLinks(markdown: string): Array<{ href: string; text: string }> {
  return parseMarkdown(markdown).markdownLinks;
}

export function inferType(title: string, sourceId: string, markdown: string): string {
  const haystack = `${title} ${sourceId} ${markdown.slice(0, 2000)}`.toLowerCase();
  if (/\breadme\b/.test(haystack)) return "README";
  if (/\b(api|reference|sdk|endpoint|parameter|request|response)\b/.test(haystack))
    return "API Reference";
  if (/\b(quickstart|guide|tutorial|walkthrough|get started)\b/.test(haystack)) return "Guide";
  if (/\bdocs?\b/.test(haystack)) return "Documentation Page";
  return "Concept";
}

export function inferTags(
  title: string,
  sourceId: string,
  headings: Array<{ text: string }>
): string[] {
  const raw = `${sourceId} ${title} ${headings
    .slice(0, 3)
    .map((h) => h.text)
    .join(" ")}`;
  const words = raw
    .toLowerCase()
    .replace(/https?:\/\/[^/]+/g, "")
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length >= 3 && word.length <= 24)
    .filter((word) => !["html", "markdown", "index", "docs", "page", "guide"].includes(word));
  return [...new Set(words)].slice(0, 6);
}

function titleFromMarkdown(rootHeadingTitle: string | undefined, fallback: string): string {
  if (rootHeadingTitle) return plainTitle(rootHeadingTitle);
  return fallback;
}

function plainTitle(title: string): string {
  return title
    .replace(/\[([^\]]+)]\([^)]+\)/g, "$1")
    .replace(/[`*_#]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function fallbackTitle(sourceId: string): string {
  const leaf = sourceId.split(/[/?#]/).filter(Boolean).pop() ?? "Index";
  return leaf
    .replace(/\.[a-z0-9]+$/i, "")
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((word) => word.slice(0, 1).toUpperCase() + word.slice(1))
    .join(" ");
}

function deduplicateTags(tags: string[]): string[] {
  const seen = new Set<string>();
  return tags.filter((tag) => {
    const key = tag.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function invalidFrontmatterDiagnostic(
  sourcePath: string,
  property: "title" | "description" | "type" | "aliases" | "tags"
): DocumentDiagnostic {
  const expected = ["aliases", "tags"].includes(property)
    ? "a non-empty string or an array of non-empty strings"
    : "a non-empty string";
  return {
    severity: "warning",
    code: "invalid_frontmatter_property",
    message: `Invalid frontmatter property ${JSON.stringify(property)} in ${sourcePath}; expected ${expected}.`,
    sourcePath,
    rawTarget: property,
    property
  };
}

export function normalizeDocument(raw: RawDocument): NormalizedDocument {
  let markdown = raw.raw;
  let title = fallbackTitle(raw.url ?? raw.filePath ?? raw.sourceId);

  if (raw.contentType === "html") {
    const $ = cheerio.load(raw.raw);
    $("script,style,noscript,svg,header,footer,nav,aside").remove();
    title = $("h1").first().text().trim() || $("title").first().text().trim() || title;
    const main = $("main, article, [role='main'], .markdown-body, .docs-content").first();
    const html = (main.length ? main : $("body")).html() ?? raw.raw;
    markdown = turndown.turndown(html).trim();
  } else if (raw.contentType === "text") {
    markdown = `# ${title}\n\n\`\`\`text\n${raw.raw.trim()}\n\`\`\``;
  }

  const sourceId = raw.url ?? raw.filePath ?? raw.sourceId;
  const sourcePath = raw.filePath ?? sourceId;
  const projected = raw.contentType === "mdx" ? projectMdx(markdown, sourcePath) : undefined;
  const parsed = parseMarkdown(projected?.markdown ?? markdown.replace(/\r\n/g, "\n"));
  markdown = parsed.content;
  title = (
    parsed.properties?.title ?? titleFromMarkdown(parsed.rootHeadingTitle, plainTitle(title))
  )
    .replace(/\s+/g, " ")
    .trim();
  const headings = parsed.headings.map(({ depth, text, slug }) => ({ depth, text, slug }));
  const links = parsed.markdownLinks;
  const inferredTags = inferTags(title, sourceId, headings);
  const tags = deduplicateTags([
    ...(parsed.properties?.tags ?? []),
    ...parsed.inlineTags.map((inlineTag) => inlineTag.tag),
    ...inferredTags
  ]);

  const diagnostics = [...parsed.invalidFrontmatterProperties]
    .sort()
    .map((property) => invalidFrontmatterDiagnostic(sourcePath, property));
  if (projected) {
    if (!markdown && typeof parsed.properties?.data.source === "string") {
      projected.warnings.push("The MDX document points to source content without a visible body.");
    }
    if (projected.warnings.length) {
      diagnostics.push({
        severity: "warning",
        code: "unresolved_mdx",
        message: projected.warnings.join(" "),
        sourcePath,
        rawTarget: sourcePath
      });
    }
  }

  return {
    sourceId,
    title,
    markdown,
    resource: raw.url,
    sourcePath: raw.filePath,
    ...(projected ? { projectedMdx: true } : {}),
    headings,
    links,
    tags,
    type: parsed.properties?.type ?? inferType(title, sourceId, markdown),
    ...(parsed.properties ? { properties: parsed.properties } : {}),
    ...(parsed.properties?.aliases.length ? { aliases: parsed.properties.aliases } : {}),
    ...(diagnostics.length ? { diagnostics } : {}),
    ...(parsed.semanticLinks.length ? { semanticLinks: parsed.semanticLinks } : {}),
    ...(parsed.blockIds.length ? { blockIds: parsed.blockIds } : {}),
    ...(parsed.inlineTags.length ? { inlineTags: parsed.inlineTags } : {})
  };
}

export function descriptionFromMarkdown(markdown: string): string {
  const text = markdown
    .replace(/^---[\s\S]*?---\s*/m, "")
    .replace(/^#{1,6}\s+.+$/gm, "")
    .replace(/```[\s\S]*?```/g, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[`*_>#-]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return text.slice(0, 180) || "Generated OKF concept.";
}
