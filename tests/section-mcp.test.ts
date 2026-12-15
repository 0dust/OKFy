import { describe, expect, it } from "vitest";
import { createMcpServer } from "../src/mcp.js";
import { BundleSearch } from "../src/search.js";
import type { Concept } from "../src/types.js";
import { mcpHandler } from "./support/mcp-handler.js";

const resource = "https://docs.example.com/guide";
const fixture: Concept = {
  id: "guide",
  path: "guide.md",
  type: "Guide",
  tags: ["setup"],
  title: "Application Guide",
  frontmatter: { type: "Guide", title: "Application Guide" },
  resource,
  body: "# Application Guide\n\nRead this first.\n"
};

async function bundleServer(concepts: Concept[], maxResultChars?: number) {
  const search = new BundleSearch(new Map(concepts.map((concept) => [concept.id, concept])));
  const server = await createMcpServer({
    bundleDir: "/unused",
    search,
    maxResultChars
  });
  return mcpHandler(server, "tools/call");
}

function request(name: string, args: Record<string, unknown>) {
  return { method: "tools/call", params: { name, arguments: args } };
}

describe("bounded MCP section retrieval", () => {
  it("reads the matching section past the default body window using the search hit", async () => {
    const command = "```sh\nnode --env-file=.env ./dist/server.mjs\n```";
    const configuration = "```js\nexport default { experimental: { mdxRs: true } };\n```";
    const call = await bundleServer([
      {
        ...fixture,
        body: [
          "# Application Guide",
          "## Overview",
          "Background. ".repeat(1_700),
          "## Environment variables",
          "Launch the Astro Node adapter with an environment file.",
          command,
          "## Rust compiler",
          "Enable the experimental Rust MDX compiler in Next.js.",
          configuration
        ].join("\n\n")
      }
    ]);

    for (const example of [
      {
        query: "Astro Node adapter",
        expected: command,
        other: configuration,
        heading: "Environment variables"
      },
      {
        query: "Rust MDX compiler",
        expected: configuration,
        other: command,
        heading: "Rust compiler"
      }
    ]) {
      const result = await call(request("search_concepts", { query: example.query }));
      const hits = JSON.parse(result.content[0]!.text);
      expect(result.structuredContent).toEqual({ results: hits });
      expect(hits[0]).toMatchObject({
        id: fixture.id,
        resource,
        section: {
          id: expect.any(String),
          breadcrumb: expect.arrayContaining([example.heading])
        }
      });

      const read = await call(
        request("read_concept", {
          id: hits[0].id,
          section_id: hits[0].section.id
        })
      );
      const payload = JSON.parse(read.content[0]!.text);
      expect(read.structuredContent).toEqual(payload);
      expect(payload.markdown_body).toContain(example.expected);
      expect(payload.markdown_body).not.toContain(example.other);
      expect(payload.source_resource).toBe(resource);
      expect(payload.breadcrumb).toEqual(hits[0].section.breadcrumb);
      expect(payload.partial).toBeUndefined();
      expect(payload.next_cursor).toBeUndefined();
    }
  });

  it("reconstructs section and ordinary reads across escaped and Unicode pages", async () => {
    const body =
      [
        "# Application Guide",
        "## Marathon output",
        "Render the marathon encoded sample.",
        "```txt",
        '😀 "quoted" \\ escaped\t\t🎉\n'.repeat(135),
        "```"
      ].join("\n\n") + "\n";
    const maxResultChars = 380;
    const call = await bundleServer(
      [
        {
          ...fixture,
          body,
          frontmatter: { title: fixture.title, large: "x".repeat(4_000) }
        }
      ],
      maxResultChars
    );
    const search = await call(request("search_concepts", { query: "marathon encoded sample" }));
    const [hit] = JSON.parse(search.content[0]!.text);
    expect(hit.section.id).toEqual(expect.any(String));

    for (const sectionId of [undefined, hit.section.id]) {
      const args = { id: fixture.id, section_id: sectionId };
      const pages: string[] = [];
      let cursor: string | undefined;
      const visited = new Set<string>();
      for (let page = 0; page < 100; page += 1) {
        const result = await call(request("read_concept", { ...args, cursor, max_chars: 199 }));
        const text = result.content[0]!.text;
        expect(text.length).toBeLessThanOrEqual(maxResultChars);
        const payload = JSON.parse(text);
        expect(result.isError).toBe(false);
        expect(result.structuredContent).toEqual(payload);
        expect(payload.source_resource).toBe(resource);
        if (sectionId) expect(payload.breadcrumb).toEqual(hit.section.breadcrumb);
        else expect(payload.metadata_omitted).toBe(true);
        expect(payload.markdown_body.length).toBeGreaterThan(0);
        expect(payload.markdown_body.length).toBeLessThanOrEqual(199);
        expect(payload.markdown_body).not.toMatch(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/u);
        pages.push(payload.markdown_body);
        cursor = payload.next_cursor;
        if (cursor === undefined) {
          expect(payload.partial).toBeUndefined();
          break;
        }
        expect(payload.partial).toBe(true);
        expect(visited.has(cursor)).toBe(false);
        visited.add(cursor);
      }
      expect(visited.size).toBeGreaterThan(2);
      expect(cursor).toBeUndefined();
      if (!sectionId) expect(pages.join("")).toBe(body);
      else {
        const joined = pages.join("");
        expect(joined).toContain('😀 "quoted" \\ escaped\t\t🎉\n'.repeat(135));
        expect(body).toContain(joined);
      }
    }
  });

  it("preserves the shape of short ordinary reads with and without max_chars", async () => {
    const call = await bundleServer([fixture]);
    for (const maxChars of [undefined, fixture.body.length]) {
      const result = await call(request("read_concept", { id: fixture.id, max_chars: maxChars }));
      expect(JSON.parse(result.content[0]!.text)).toEqual({
        frontmatter: fixture.frontmatter,
        markdown_body: fixture.body,
        outbound_links: [],
        backlinks: [],
        source_resource: resource
      });
    }
  });

  it("rejects malformed, wrong-target, and stale cursors", async () => {
    const other = { ...fixture, id: "other", path: "other.md" };
    const call = await bundleServer([fixture, other]);
    const read = await call(request("read_concept", { id: fixture.id, max_chars: 8 }));
    const { next_cursor: cursor } = JSON.parse(read.content[0]!.text);
    expect(cursor).toEqual(expect.any(String));
    const updated = await bundleServer([{ ...fixture, body: fixture.body + "More." }]);

    for (const [reader, id, value] of [
      [call, fixture.id, ""],
      [call, fixture.id, `0.${cursor.split(".")[1]}`],
      [call, fixture.id, `z.${cursor.split(".")[1]}`],
      [call, other.id, cursor],
      [updated, fixture.id, cursor]
    ] as const) {
      const result = await reader(request("read_concept", { id, cursor: value }));
      expect(result.isError).toBe(true);
      expect(JSON.parse(result.content[0]!.text)).toMatchObject({
        error: { code: "invalid_cursor" }
      });
    }
  });

  it("fits ranked search rows and reports oversized essential metadata as an error", async () => {
    const query = "marathon encoded sample";
    const first = {
      ...fixture,
      title: `${query} ${"x".repeat(1_000)}`,
      description: "x".repeat(2_000),
      body: `# Guide\n\n## Marathon options\n\n${query}.\n`
    };
    const second = {
      ...fixture,
      id: "backup",
      path: "backup.md",
      body: `# Other\n\n## Alternative\n\n${query}.\n`
    };
    const call = await bundleServer([first, second], 330);
    const search = await call(request("search_concepts", { query }));
    const rows = JSON.parse(search.content[0]!.text);
    expect(search.content[0]!.text.length).toBeLessThanOrEqual(330);
    expect(search.isError).toBe(false);
    expect(search.structuredContent).toEqual({ results: rows });
    expect(rows[0]).toMatchObject({
      id: first.id,
      resource,
      section: { id: expect.any(String) }
    });

    const tooLarge = await bundleServer([{ ...first, resource: "x".repeat(1_000) }], 200);
    const tiny = await bundleServer([fixture], 2);
    for (const [reader, name, args, code] of [
      [tooLarge, "search_concepts", { query }, "result_too_large"],
      [tooLarge, "read_concept", { id: first.id }, "result_too_large"],
      [tiny, "search_concepts", { query }, "result_too_large"],
      [tiny, "read_concept", { id: fixture.id }, "result_too_large"],
      [tiny, "read_concept", { id: "x".repeat(1_000) }, "unknown_concept"]
    ] as const) {
      const result = await reader(request(name, args));
      expect(result.isError).toBe(true);
      const error = JSON.parse(result.content[0]!.text);
      expect(result.structuredContent).toEqual(error);
      expect(error).toMatchObject({ error: { code } });
    }
  });
});
