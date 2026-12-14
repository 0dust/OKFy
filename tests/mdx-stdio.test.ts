import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { withBuiltCliMcpSession, type McpSession } from "./support/mcp-session.js";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

interface SearchHit {
  id: string;
  sourceName?: string;
  snippet: string;
  section?: { id: string; breadcrumb: string[] };
  choices?: string[];
}

interface ReadResult {
  markdown_body: string;
  source_resource: string;
  breadcrumb?: string[];
  partial?: boolean;
  next_cursor?: string;
}

function callTool(session: McpSession) {
  let id = 1;
  return async <T>(name: string, args: Record<string, unknown>): Promise<T> => {
    id += 1;
    session.send(id, "tools/call", { name, arguments: args });
    const { result } = await session.waitFor<{
      result: { content: Array<{ text: string }>; structuredContent?: unknown; isError?: boolean };
    }>(id);
    expect(result.isError ?? false, result.content[0]?.text).toBe(false);
    const parsed = JSON.parse(result.content[0]!.text) as T;
    expect(result.structuredContent).toEqual(Array.isArray(parsed) ? { results: parsed } : parsed);
    return parsed;
  };
}

async function importSnapshot(
  bundleName: string,
  filename: string,
  document: string
): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "okfy-mdx-stdio-"));
  tempDirs.push(root);
  const input = path.join(root, "input");
  const bundle = path.join(root, bundleName);
  await fs.mkdir(input);
  await fs.writeFile(path.join(input, filename), document);
  await execFileAsync(process.execPath, [
    path.resolve("dist/cli.js"),
    "import",
    input,
    "--out",
    bundle,
    "--stable-timestamps"
  ]);
  await fs.rm(input, { recursive: true });
  return bundle;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe("MDX retrieval through the built CLI", () => {
  it("reads and cites a complete late tab from an imported guide", async () => {
    const example = ["```sh", "dotenvx run -- node ./server/start.mjs", "```"].join("\n");
    const bundle = await importSnapshot(
      "node-docs",
      "node-adapter.mdx",
      [
        'import { Tabs, TabItem } from "@astrojs/starlight/components";',
        "# Node adapter",
        "## Deployment overview",
        "Prepare the release bundle and verify its deployment target.\n\n".repeat(280),
        "## Environment variables",
        "Choose how to load your environment variables before starting the server.",
        '<Tabs>\n<TabItem label="Inline">',
        "```sh\nPORT=8080 node ./server/start.mjs\n```",
        '</TabItem>\n<TabItem label="Dotenvx">',
        example,
        '</TabItem>\n<TabItem label="Docker">',
        "```sh\ndocker run --env-file .env app\n```",
        "</TabItem>\n</Tabs>"
      ].join("\n\n")
    );

    await withBuiltCliMcpSession(["serve", bundle, "--mcp"], {}, async (session) => {
      const call = callTool(session);
      const [hit] = await call<SearchHit[]>("search_concepts", {
        query: "node environment variables dotenvx"
      });
      expect(hit?.section?.breadcrumb.slice(-2)).toEqual(["Environment variables", "Dotenvx"]);
      expect(hit?.snippet).toContain("dotenvx run");

      const read = await call<ReadResult>("read_concept", {
        id: hit!.id,
        section_id: hit!.section!.id
      });
      expect(read).toMatchObject({
        source_resource: "node-adapter.mdx",
        breadcrumb: hit!.section!.breadcrumb
      });
      expect(read.markdown_body).toContain(example);
      expect(read.markdown_body).not.toMatch(/PORT=8080|docker run|<TabItem|import \{/);
      expect(read.partial).toBeUndefined();
    });
  });

  it("keeps package-manager matches within the requested operation", async () => {
    const bundle = await importSnapshot(
      "package-docs",
      "packages.mdx",
      [
        "# Package tasks",
        "Manage dependencies for the project.",
        "## Install",
        '<Tabs>\n<TabItem label="npm">',
        "```sh\nnpm install example\n```",
        '</TabItem>\n<TabItem label="yarn">',
        "```sh\nyarn add example\n```",
        "</TabItem>\n</Tabs>",
        "## Remove",
        '<Tabs>\n<TabItem label="pnpm">',
        "```sh\npnpm remove example\n```",
        '</TabItem>\n<TabItem label="bun">',
        "```sh\nbun remove example\n```",
        "</TabItem>\n</Tabs>"
      ].join("\n\n")
    );

    await withBuiltCliMcpSession(["serve", bundle, "--mcp"], {}, async (session) => {
      const call = callTool(session);
      const [unmatched] = await call<SearchHit[]>("search_concepts", { query: "install pnpm" });
      expect(unmatched).toMatchObject({
        id: "packages",
        tags: expect.arrayContaining(["install"])
      });
      expect(unmatched?.section).toBeUndefined();
      expect(unmatched?.snippet).not.toMatch(
        /(?:npm install|yarn add|pnpm remove|bun remove) example/
      );

      const [hit] = await call<SearchHit[]>("search_concepts", { query: "remove pnpm" });
      expect(hit?.section?.breadcrumb.slice(-2)).toEqual(["Remove", "pnpm"]);
      expect(hit?.snippet).toContain("pnpm remove example");
      const read = await call<ReadResult>("read_concept", {
        id: hit!.id,
        section_id: hit!.section!.id
      });
      expect(read.markdown_body).toContain("```sh\npnpm remove example\n```");
      expect(read.markdown_body).not.toMatch(/(?:npm install|yarn add|bun remove) example/);
    });
  });

  it("refines an ambiguous workspace hit and resumes the selected example", async () => {
    const example = [
      "```sh",
      "pnpm install --frozen-lockfile",
      ...Array.from({ length: 16 }, (_, index) => `printf "verified dependency ${index + 1}\\n"`),
      "pnpm run check-install",
      "```"
    ].join("\n");
    const [apiBundle, productBundle] = await Promise.all([
      importSnapshot(
        "api-docs",
        "guide.mdx",
        [
          "# API setup",
          "## Install",
          "Install the dependencies using your package manager.",
          '<Tabs>\n<TabItem label="Npm">',
          "```sh\nnpm ci\n```",
          '</TabItem>\n<TabItem label="Pnpm">',
          example,
          "</TabItem>\n</Tabs>"
        ].join("\n\n")
      ),
      importSnapshot(
        "product-docs",
        "guide.md",
        "# Product setup\n\n## Install\n\nInstall the product launcher with the setup wizard.\n"
      )
    ]);

    await withBuiltCliMcpSession(
      ["serve", apiBundle, productBundle, "--mcp"],
      {},
      async (session) => {
        const call = callTool(session);
        const hits = await call<SearchHit[]>("search_concepts", { query: "install" });
        const ambiguous = hits.find((hit) => hit.sourceName === "api-docs");
        const other = hits.find((hit) => hit.sourceName === "product-docs");
        expect(ambiguous?.id).toBe(other?.id);
        expect(ambiguous?.choices).toEqual(expect.arrayContaining(["Npm", "Pnpm"]));
        expect(ambiguous?.section).toBeUndefined();

        const [hit] = await call<SearchHit[]>("search_concepts", {
          query: "install pnpm",
          source: ambiguous!.sourceName
        });
        expect(hit?.section?.breadcrumb.slice(-2)).toEqual(["Install", "Pnpm"]);
        const args = { id: hit!.id, source: hit!.sourceName, section_id: hit!.section!.id };
        const complete = await call<ReadResult>("read_concept", args);
        expect(complete.partial).toBeUndefined();
        expect(complete.source_resource).toBe("guide.mdx");
        expect(complete.markdown_body).toContain(example);
        expect(complete.markdown_body).not.toMatch(/npm ci|setup wizard/);

        const boundedArgs = { ...args, max_chars: 180 };
        let page = await call<ReadResult>("read_concept", boundedArgs);
        expect(page.partial).toBe(true);
        let reconstructed = page.markdown_body;
        const usedCursors = new Set<string>();
        while (page.partial) {
          const cursor = page.next_cursor!;
          expect(cursor).toBeTruthy();
          expect(usedCursors.has(cursor)).toBe(false);
          usedCursors.add(cursor);
          page = await call<ReadResult>("read_concept", { ...boundedArgs, cursor });
          expect(page.markdown_body.length).toBeGreaterThan(0);
          expect(page.source_resource).toBe(complete.source_resource);
          reconstructed += page.markdown_body;
        }
        expect(page.next_cursor).toBeUndefined();
        expect(reconstructed).toBe(complete.markdown_body);
      }
    );
  });
});
