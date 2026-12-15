import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildGraph, extractInternalLinks } from "../src/graph.js";
import { importLocal } from "../src/importer.js";
import { IMPORT_DIAGNOSTICS_FILE } from "../src/import-diagnostics.js";
import { parseMarkdown } from "../src/markdown-ast.js";
import { normalizeDocument } from "../src/normalize.js";
import { readBundle } from "../src/reader.js";
import { analyzeBundle, validateBundle } from "../src/validate.js";
import { resolveVaultDocuments } from "../src/vault-index.js";
import { assertSafeForceOutDir, writeOkfBundle } from "../src/writer.js";
import type { Concept, NormalizedDocument, RawDocument } from "../src/types.js";

const fixtureRoot = path.resolve("test-fixtures");
const tempDirs: string[] = [];

async function tempOut(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "okfy-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

function raw(
  partial: Omit<RawDocument, "discoveredAt" | "contentType" | "raw"> & { raw: string }
): RawDocument {
  return { ...partial, contentType: "markdown", discoveredAt: "2026-06-14T00:00:00.000Z" };
}

describe("writer and validator", () => {
  it("preserves opening brackets in portable wikilink labels", async () => {
    const outDir = await tempOut();
    const documents = [
      normalizeDocument(
        raw({
          sourceId: "source.md",
          filePath: "source.md",
          raw: "# Source\n\n[[Target|A [ bracket]]"
        })
      ),
      normalizeDocument(raw({ sourceId: "Target.md", filePath: "Target.md", raw: "# Target" }))
    ];

    expect(resolveVaultDocuments(documents)).toEqual([]);
    await writeOkfBundle(documents, { outDir, timestamp: "2026-06-14T00:00:00.000Z" });

    const source = await fs.readFile(path.join(outDir, "source.md"), "utf8");
    const parsed = parseMarkdown(source);
    expect(source).toContain("[A \\[ bracket](./target.md)");
    expect(parsed.markdownLinks).toEqual([{ href: "./target.md", text: "A [ bracket" }]);
  });

  it.each([
    { label: "Markdown", contentType: "markdown" as const, extension: "md" },
    { label: "MDX", contentType: "mdx" as const, extension: "mdx" }
  ])("renders punctuation-heavy Obsidian aliases as literal $label link text", async (variant) => {
    const outDir = await tempOut();
    const aliases = ["*stars*", "_under_", "`tick`", "~~strike~~", "&copy;", "<x>"];
    const embedAlias = "*embedded*";
    const sourcePath = `source.${variant.extension}`;
    const source = normalizeDocument({
      ...raw({
        sourceId: sourcePath,
        filePath: sourcePath,
        raw: `# Source\n\n${aliases
          .map((alias) => `[[Target|${alias}]]`)
          .join(" ")} ![[Target|${embedAlias}]]`
      }),
      contentType: variant.contentType
    });
    const target = normalizeDocument(
      raw({ sourceId: "Target.md", filePath: "Target.md", raw: "# Target" })
    );

    expect(source.semanticLinks?.map((link) => [link.kind, link.text])).toEqual([
      ...aliases.map((alias) => ["wikilink", alias]),
      ["note_embed", embedAlias]
    ]);
    expect(resolveVaultDocuments([source, target])).toEqual([]);
    await writeOkfBundle([source, target], {
      outDir,
      timestamp: "2026-06-14T00:00:00.000Z"
    });

    const concepts = await readBundle(outDir);
    const renderedSource = concepts.get("source")!;
    const parsed = parseMarkdown(renderedSource.body);
    expect(parsed.markdownLinks.map((link) => link.text)).toEqual([...aliases, embedAlias]);
    expect(parsed.semanticLinks).toHaveLength(aliases.length + 1);
    expect(buildGraph(concepts).outbound.get("source")).toEqual(["target"]);
    await expect(validateBundle(outDir)).resolves.toMatchObject({ valid: true, warningCount: 0 });
  });

  it.each([
    { label: "Markdown", contentType: "markdown" as const, extension: "md" },
    { label: "MDX", contentType: "mdx" as const, extension: "mdx" }
  ])("escapes a generated $label title as literal heading text", async (variant) => {
    const outDir = await tempOut();
    const sourcePath = `source.${variant.extension}`;
    const title = "<x> { [[Missing]] *stars* _under_ `tick` ~~strike~~ &copy;";
    const document = normalizeDocument({
      ...raw({
        sourceId: sourcePath,
        filePath: sourcePath,
        raw: [
          "---",
          `title: ${JSON.stringify(title)}`,
          "---",
          "",
          "Body without a leading H1."
        ].join("\n")
      }),
      contentType: variant.contentType
    });
    expect(document.title).toBe(title);

    await writeOkfBundle([document], {
      outDir,
      timestamp: "2026-06-14T00:00:00.000Z"
    });

    const concepts = await readBundle(outDir);
    const renderedSource = concepts.get("source")!;
    const parsed = parseMarkdown(renderedSource.body);
    expect(renderedSource.title).toBe(title);
    expect(parsed.headings[0]?.text).toBe(title);
    expect(parsed.semanticLinks).toEqual([]);
    expect(buildGraph(concepts).outbound.get("source")).toEqual([]);
    await expect(validateBundle(outDir)).resolves.toMatchObject({ valid: true, warningCount: 0 });
  });

  it("keeps leading indented Markdown code inert when adding a title", async () => {
    const outDir = await tempOut();
    const sourcePath = "source.md";
    const code = "    [[Missing]] #hidden ^block";
    const document = normalizeDocument(
      raw({ sourceId: sourcePath, filePath: sourcePath, raw: code })
    );
    document.title = "Source";

    expect(document.markdown).toBe(code);
    expect(document.semanticLinks).toBeUndefined();
    expect(document.inlineTags).toBeUndefined();
    expect(document.blockIds).toBeUndefined();
    await writeOkfBundle([document], {
      outDir,
      timestamp: "2026-06-14T00:00:00.000Z"
    });

    const concepts = await readBundle(outDir);
    const renderedSource = concepts.get("source")!;
    expect(renderedSource.body).toBe(`# Source\n\n${code}`);
    const parsed = parseMarkdown(renderedSource.body);
    expect(parsed.semanticLinks).toEqual([]);
    expect(parsed.inlineTags).toEqual([]);
    expect(parsed.blockIds).toEqual([]);
    expect(buildGraph(concepts).outbound.get("source")).toEqual([]);
    await expect(validateBundle(outDir)).resolves.toMatchObject({ valid: true, warningCount: 0 });
  });

  it("persists source wikilink fragment warnings without relabeling portable Markdown", async () => {
    const root = await tempOut();
    const input = path.join(root, "vault");
    const outDir = path.join(root, "bundle");
    await fs.mkdir(input);
    await fs.writeFile(
      path.join(input, "Source.md"),
      "# Source\n\n[[Target#Target]] [[Target#Absent]]\n",
      "utf8"
    );
    await fs.writeFile(
      path.join(input, "Target.md"),
      "---\ntitle: Target\n---\n\nBody without a leading H1.\n",
      "utf8"
    );

    const imported = await importLocal({
      inputPath: input,
      outDir,
      force: true,
      timestamp: "2026-06-14T00:00:00.000Z"
    });
    const importedFragments = imported.diagnostics.filter(
      (diagnostic) => diagnostic.code === "missing_wikilink_fragment"
    );

    expect(importedFragments).toEqual([
      {
        severity: "warning",
        code: "missing_wikilink_fragment",
        message:
          'Missing fragment in Obsidian reference "Target#Absent" from Source.md to Target.md.',
        sourcePath: "Source.md",
        rawTarget: "Target#Absent",
        candidates: ["Target.md"]
      }
    ]);
    await expect(fs.readFile(path.join(outDir, "target.md"), "utf8")).resolves.toContain(
      "# Target\n\nBody without a leading H1."
    );
    const manifestPath = path.join(outDir, IMPORT_DIAGNOSTICS_FILE);
    const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
    expect(manifest).toEqual({
      schemaVersion: 1,
      entries: [
        {
          code: "missing_wikilink_fragment",
          sourceConceptPath: "source.md",
          sourcePath: "Source.md",
          rawTarget: "Target#Absent",
          targetConceptPath: "target.md",
          targetPath: "Target.md",
          fragmentKind: "heading",
          emittedFragment: "absent",
          emittedLinkRaw: "[Absent](./target.md#absent)",
          baselineLinkCount: 1,
          targetFragmentPresent: false
        }
      ]
    });

    const report = await validateBundle(outDir);
    expect(report.issues.filter((item) => item.code === "missing_wikilink_fragment")).toEqual(
      importedFragments.map(({ sourcePath, ...diagnostic }) => ({
        ...diagnostic,
        path: sourcePath
      }))
    );

    await fs.appendFile(
      path.join(outDir, "source.md"),
      "\nUnrelated generated-bundle note.\n",
      "utf8"
    );
    const editedSourceReport = await validateBundle(outDir);
    expect(
      editedSourceReport.issues.filter((item) => item.code === "missing_wikilink_fragment")
    ).toEqual(report.issues.filter((item) => item.code === "missing_wikilink_fragment"));

    await fs.writeFile(
      manifestPath,
      `${JSON.stringify({ ...manifest, entries: [...manifest.entries, ...manifest.entries] }, null, 2)}\n`,
      "utf8"
    );
    const duplicateReport = await validateBundle(outDir);
    expect(
      duplicateReport.issues.filter((item) => item.code === "missing_wikilink_fragment")
    ).toHaveLength(1);

    await fs.appendFile(path.join(outDir, "target.md"), "\n## Absent\n", "utf8");
    const repairedReport = await validateBundle(outDir);
    expect(
      repairedReport.issues.filter((item) => item.code === "missing_wikilink_fragment")
    ).toEqual([]);
  });

  it("does not let an ordinary Markdown link retain a removed converted-link warning", async () => {
    const root = await tempOut();
    const input = path.join(root, "vault");
    const outDir = path.join(root, "bundle");
    await fs.mkdir(input);
    await fs.writeFile(
      path.join(input, "Source.md"),
      "# Source\n\n[[Target#Absent|converted]]\n",
      "utf8"
    );
    await fs.writeFile(path.join(input, "Target.md"), "# Target\n", "utf8");

    await importLocal({
      inputPath: input,
      outDir,
      force: true,
      timestamp: "2026-06-14T00:00:00.000Z"
    });

    const sourcePath = path.join(outDir, "source.md");
    const convertedSource = await fs.readFile(sourcePath, "utf8");
    const mixedSource = `${convertedSource.trimEnd()}\n\n[ordinary](./target.md#absent)\n`;
    await fs.writeFile(sourcePath, mixedSource, "utf8");

    const mixedReport = await validateBundle(outDir);
    const mixedWarnings = mixedReport.issues.filter(
      (item) => item.code === "missing_wikilink_fragment"
    );
    expect(mixedWarnings).toHaveLength(1);

    await fs.writeFile(
      sourcePath,
      mixedSource.replace("\n\n[ordinary](./target.md#absent)\n", "\n"),
      "utf8"
    );
    const ordinaryRemoved = await validateBundle(outDir);
    expect(
      ordinaryRemoved.issues.filter((item) => item.code === "missing_wikilink_fragment")
    ).toEqual(mixedWarnings);

    await fs.writeFile(
      sourcePath,
      mixedSource.replace("[converted](./target.md#absent)\n\n", ""),
      "utf8"
    );
    const convertedRemoved = await validateBundle(outDir);
    expect(
      convertedRemoved.issues.filter((item) => item.code === "missing_wikilink_fragment")
    ).toEqual([]);
  });

  it("suppresses exact-signature warnings when their baseline multiplicity changes", async () => {
    const root = await tempOut();
    const input = path.join(root, "vault");
    const outDir = path.join(root, "bundle");
    await fs.mkdir(input);
    await fs.writeFile(
      path.join(input, "Source.md"),
      "# Source\n\n[[Target#Absent|same]] [[Target#Absent|same]]\n",
      "utf8"
    );
    await fs.writeFile(path.join(input, "Target.md"), "# Target\n", "utf8");

    await importLocal({
      inputPath: input,
      outDir,
      force: true,
      timestamp: "2026-06-14T00:00:00.000Z"
    });

    const manifest = JSON.parse(
      await fs.readFile(path.join(outDir, IMPORT_DIAGNOSTICS_FILE), "utf8")
    );
    expect(manifest.entries).toHaveLength(2);
    expect(manifest.entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          emittedLinkRaw: "[same](./target.md#absent)",
          baselineLinkCount: 2
        })
      ])
    );
    expect(
      manifest.entries.every(
        (entry: { baselineLinkCount: number }) => entry.baselineLinkCount === 2
      )
    ).toBe(true);

    const fresh = await validateBundle(outDir);
    expect(fresh.issues.filter((item) => item.code === "missing_wikilink_fragment")).toHaveLength(
      2
    );

    const sourcePath = path.join(outDir, "source.md");
    const source = await fs.readFile(sourcePath, "utf8");
    const emittedLinkRaw = "[same](./target.md#absent)";
    expect(source.split(emittedLinkRaw)).toHaveLength(3);
    await fs.writeFile(sourcePath, source.replace(`${emittedLinkRaw} `, ""), "utf8");

    const edited = await validateBundle(outDir);
    expect(edited.issues.filter((item) => item.code === "missing_wikilink_fragment")).toEqual([]);
  });

  it("replays encoded and generated-anchor fragment warnings with exact source paths", async () => {
    const root = await tempOut();
    const input = path.join(root, "vault");
    const outDir = path.join(root, "bundle");
    await fs.mkdir(input);
    await fs.writeFile(
      path.join(input, "Source#Part.md"),
      [
        "# Source",
        "",
        "[[Target#Café]] [[Target#^missing)block]] [[Target#!]] [[Target#setup-1]] [[Target#^html-only]]"
      ].join("\n"),
      "utf8"
    );
    await fs.writeFile(
      path.join(input, "Target.md"),
      ["---", "title: Setup", "---", "", "## Setup", "", '<a id="html-only"></a>'].join("\n"),
      "utf8"
    );

    const imported = await importLocal({
      inputPath: input,
      outDir,
      force: true,
      timestamp: "2026-06-14T00:00:00.000Z"
    });
    const importedFragments = imported.diagnostics.filter(
      (diagnostic) => diagnostic.code === "missing_wikilink_fragment"
    );

    expect(importedFragments).toHaveLength(5);
    expect(importedFragments).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sourcePath: "Source#Part.md", rawTarget: "Target#Café" }),
        expect.objectContaining({
          sourcePath: "Source#Part.md",
          rawTarget: "Target#^missing)block"
        }),
        expect.objectContaining({ sourcePath: "Source#Part.md", rawTarget: "Target#!" }),
        expect.objectContaining({ sourcePath: "Source#Part.md", rawTarget: "Target#setup-1" }),
        expect.objectContaining({ sourcePath: "Source#Part.md", rawTarget: "Target#^html-only" })
      ])
    );

    const source = await fs.readFile(path.join(outDir, "source-part.md"), "utf8");
    expect(source).toContain("[Café](./target.md#caf%C3%A9)");
    expect(source).toContain("[missing\\)block](./target.md#missing%29block)");
    expect(source).toContain("[\\!](./target.md#%21)");

    const report = await validateBundle(outDir);
    expect(report.issues.filter((item) => item.code === "missing_wikilink_fragment")).toEqual(
      importedFragments.map(({ sourcePath, ...diagnostic }) => ({
        ...diagnostic,
        path: sourcePath
      }))
    );
  });

  it("does not guess between warnings that collapse to the same Markdown destination", async () => {
    const root = await tempOut();
    const input = path.join(root, "vault");
    const outDir = path.join(root, "bundle");
    await fs.mkdir(input);
    await fs.writeFile(
      path.join(input, "Source.md"),
      "# Source\n\n[[Target#Foo Bar|spaced]] [[Target#Foo-Bar|hyphenated]]\n",
      "utf8"
    );
    await fs.writeFile(path.join(input, "Target.md"), "# Target\n", "utf8");

    const imported = await importLocal({
      inputPath: input,
      outDir,
      force: true,
      timestamp: "2026-06-14T00:00:00.000Z"
    });
    const importedFragments = imported.diagnostics.filter(
      (diagnostic) => diagnostic.code === "missing_wikilink_fragment"
    );
    expect(importedFragments).toHaveLength(2);

    const sourcePath = path.join(outDir, "source.md");
    const source = await fs.readFile(sourcePath, "utf8");
    expect(source.match(/\.\/target\.md#foo-bar/g)).toHaveLength(2);
    const fresh = await validateBundle(outDir);
    expect(fresh.issues.filter((item) => item.code === "missing_wikilink_fragment")).toEqual(
      importedFragments.map(({ sourcePath, ...diagnostic }) => ({
        ...diagnostic,
        path: sourcePath
      }))
    );

    await fs.writeFile(
      sourcePath,
      source.replace(" [hyphenated](./target.md#foo-bar)", ""),
      "utf8"
    );
    const edited = await validateBundle(outDir);
    expect(edited.issues.filter((item) => item.code === "missing_wikilink_fragment")).toEqual(
      importedFragments
        .filter((diagnostic) => diagnostic.rawTarget === "Target#Foo Bar")
        .map(({ sourcePath, ...diagnostic }) => ({ ...diagnostic, path: sourcePath }))
    );
  });

  it("keeps links to source headings correct when a generated H1 has the same title", async () => {
    const outDir = await tempOut();
    const source = normalizeDocument(
      raw({ sourceId: "Source.md", filePath: "Source.md", raw: "# Source\n\n[[Target#Setup]]" })
    );
    const target = normalizeDocument(
      raw({
        sourceId: "Target.md",
        filePath: "Target.md",
        raw: ["---", "title: Setup", "---", "", "## Setup", "", "Detailed steps."].join("\n")
      })
    );

    expect(resolveVaultDocuments([source, target])).toEqual([]);
    await writeOkfBundle([source, target], {
      outDir,
      timestamp: "2026-06-14T00:00:00.000Z"
    });

    await expect(fs.readFile(path.join(outDir, "source.md"), "utf8")).resolves.toContain(
      "[Setup](./target.md#setup-1)"
    );
    await expect(fs.readFile(path.join(outDir, "target.md"), "utf8")).resolves.toContain(
      "# Setup\n\n## Setup"
    );
  });

  it("writes valid OKF bundles with index and rewritten internal source links", async () => {
    const outDir = await tempOut();
    const docs: NormalizedDocument[] = [
      normalizeDocument(
        raw({
          sourceId: "https://docs.example.com/guides/quickstart",
          url: "https://docs.example.com/guides/quickstart",
          raw: "# Quickstart\n\nSee [API](https://docs.example.com/reference/api?utm_source=noise#tools)."
        })
      ),
      normalizeDocument(
        raw({
          sourceId: "https://docs.example.com/reference/api",
          url: "https://docs.example.com/reference/api",
          raw: "# API Reference\n\nSearch concepts with MCP."
        })
      )
    ];

    const written = await writeOkfBundle(docs, {
      outDir,
      title: "Docs",
      timestamp: "2026-06-14T00:00:00.000Z"
    });

    expect(written).toEqual([
      "guides/index.md",
      "guides/quickstart.md",
      "index.md",
      "reference/api.md",
      "reference/index.md"
    ]);
    const quickstart = await fs.readFile(path.join(outDir, "guides/quickstart.md"), "utf8");
    expect(quickstart).toContain('title: "Quickstart"');
    expect(quickstart).toContain("[API](../reference/api.md).");
    const rootIndex = await fs.readFile(path.join(outDir, "index.md"), "utf8");
    const folderIndex = await fs.readFile(path.join(outDir, "guides/index.md"), "utf8");
    expect(rootIndex).not.toMatch(/^---/);
    expect(folderIndex).not.toMatch(/^---/);
    expect(rootIndex).toContain("* [Quickstart](guides/quickstart.md) - ");
    expect(folderIndex).toContain("* [Quickstart](quickstart.md) - ");

    const report = await validateBundle(outDir);
    expect(report.valid).toBe(true);
    expect(report.conceptCount).toBe(2);
    expect(report.issues.filter((issue) => issue.severity === "error")).toEqual([]);
  });

  it("renders hostile frontmatter titles as literal text in generated indexes", async () => {
    const outDir = await tempOut();
    const title = "[Click](https://evil.example) <img src=x onerror=alert(1)> [[Missing]]";
    const document = normalizeDocument(
      raw({
        sourceId: "notes/hostile.md",
        filePath: "notes/hostile.md",
        raw: ["---", `title: ${JSON.stringify(title)}`, "---", "", "Safe body."].join("\n")
      })
    );

    await writeOkfBundle([document], {
      outDir,
      timestamp: "2026-06-14T00:00:00.000Z"
    });

    const rootIndex = await fs.readFile(path.join(outDir, "index.md"), "utf8");
    const parsed = parseMarkdown(rootIndex);
    expect(parsed.markdownLinks).toEqual([{ href: "notes/hostile.md", text: title }]);
    expect(parsed.semanticLinks).toHaveLength(1);
    expect(rootIndex).not.toMatch(/(?<!\\)<img/);
    expect(rootIndex).not.toContain("](https://evil.example)");
  });

  it("does not write root or folder index source pages as concept documents", async () => {
    const outDir = await tempOut();
    const docs = [
      normalizeDocument(
        raw({
          sourceId: "https://docs.example.com/",
          url: "https://docs.example.com/",
          raw: "# Home\n\nWelcome to the docs."
        })
      ),
      normalizeDocument(
        raw({
          sourceId: "https://docs.example.com/guides/",
          url: "https://docs.example.com/guides/",
          raw: "# Guides\n\nUse the guide."
        })
      )
    ];

    const written = await writeOkfBundle(docs, {
      outDir,
      title: "Docs",
      timestamp: "2026-06-14T00:00:00.000Z"
    });

    expect(written).toEqual(["guides/index.md", "guides/overview.md", "home.md", "index.md"]);
    const concepts = await readBundle(outDir);
    expect(
      [...new Set([...concepts.values()].map((concept) => concept.id)).values()].sort()
    ).toEqual(["guides/overview", "home"]);
    const report = await validateBundle(outDir);
    expect(report).toMatchObject({ valid: true, conceptCount: 2 });
  });

  it("assigns colliding output paths deterministically by source key", async () => {
    const firstOutDir = await tempOut();
    const secondOutDir = await tempOut();
    const alpha = normalizeDocument(
      raw({
        sourceId: "https://docs.example.com/page?a=1",
        url: "https://docs.example.com/page?a=1",
        raw: "# Alpha\n\nAlpha query variant."
      })
    );
    const beta = normalizeDocument(
      raw({
        sourceId: "https://docs.example.com/page?b=2",
        url: "https://docs.example.com/page?b=2",
        raw: "# Beta\n\nBeta query variant."
      })
    );

    await writeOkfBundle([beta, alpha], {
      outDir: firstOutDir,
      title: "Docs",
      timestamp: "2026-06-14T00:00:00.000Z"
    });
    await writeOkfBundle([alpha, beta], {
      outDir: secondOutDir,
      title: "Docs",
      timestamp: "2026-06-14T00:00:00.000Z"
    });

    await expect(fs.readFile(path.join(firstOutDir, "page.md"), "utf8")).resolves.toContain(
      'title: "Alpha"'
    );
    await expect(fs.readFile(path.join(firstOutDir, "page-2.md"), "utf8")).resolves.toContain(
      'title: "Beta"'
    );
    await expect(fs.readFile(path.join(firstOutDir, "page.md"), "utf8")).resolves.toBe(
      await fs.readFile(path.join(secondOutDir, "page.md"), "utf8")
    );
    await expect(fs.readFile(path.join(firstOutDir, "page-2.md"), "utf8")).resolves.toBe(
      await fs.readFile(path.join(secondOutDir, "page-2.md"), "utf8")
    );
  });

  it("merges source properties into one canonical deterministic frontmatter block", async () => {
    const outDir = await tempOut();
    const doc = normalizeDocument(
      raw({
        sourceId: "notes/canonical.md",
        filePath: "notes/canonical.md",
        raw: [
          "---",
          "timestamp: 1999-01-01",
          "zeta: last",
          "resource: https://malicious.example/override",
          "description: Source-authored description",
          "aliases: [Canonical, Stable Note]",
          "tags: [Explicit, shared]",
          "title: Canonical Title",
          "type: Runbook",
          "alpha:",
          "  owner: docs",
          "  flags: [stable, reviewed]",
          "---",
          "",
          "# Inferred Title",
          "",
          "Untouched body with #Shared and #InlineTag."
        ].join("\n")
      })
    );

    await writeOkfBundle([doc], {
      outDir,
      timestamp: "2026-06-14T00:00:00.000Z"
    });

    const rendered = await fs.readFile(path.join(outDir, "notes/canonical.md"), "utf8");
    const concept = (await readBundle(outDir)).get("notes/canonical");
    const orderedKeys = [...rendered.matchAll(/^([a-z][a-z0-9_-]*):/gm)].map((match) => match[1]);

    expect(orderedKeys).toEqual([
      "type",
      "title",
      "description",
      "resource",
      "tags",
      "aliases",
      "timestamp",
      "alpha",
      "zeta"
    ]);
    expect(rendered.match(/^---$/gm)).toHaveLength(2);
    expect(rendered).not.toContain("https://malicious.example/override");
    expect(rendered).not.toContain("timestamp: 1999-01-01");
    expect(concept).toMatchObject({
      type: "Runbook",
      title: "Canonical Title",
      description: "Source-authored description",
      resource: "notes/canonical.md",
      aliases: ["Canonical", "Stable Note"],
      frontmatter: {
        alpha: { owner: "docs", flags: ["stable", "reviewed"] },
        zeta: "last"
      },
      body: "# Inferred Title\n\nUntouched body with #Shared and #InlineTag."
    });
    expect(concept?.tags.slice(0, 3)).toEqual(["explicit", "shared", "inlinetag"]);
  });

  it("rejects cyclic and excessively deep frontmatter values with useful errors", async () => {
    const importedOutDir = await tempOut();
    const imported = normalizeDocument(
      raw({
        sourceId: "notes/cyclic.md",
        filePath: "notes/cyclic.md",
        raw: ["---", "payload: &payload [*payload]", "---", "", "# Cyclic"].join("\n")
      })
    );

    await expect(
      writeOkfBundle([imported], {
        outDir: importedOutDir,
        timestamp: "2026-06-14T00:00:00.000Z"
      })
    ).rejects.toThrow(
      'Cannot serialize frontmatter property "payload": cyclic value at payload[0].'
    );

    const programmedCycleOutDir = await tempOut();
    const programmedCycle = normalizeDocument(
      raw({
        sourceId: "notes/programmed-cycle.md",
        filePath: "notes/programmed-cycle.md",
        raw: "# Programmed cycle"
      })
    );
    const cyclicValue: unknown[] = [];
    cyclicValue.push(cyclicValue);
    programmedCycle.properties = {
      data: { payload: cyclicValue },
      range: { start: 0, end: 0 },
      aliases: [],
      tags: []
    };

    await expect(
      writeOkfBundle([programmedCycle], {
        outDir: programmedCycleOutDir,
        timestamp: "2026-06-14T00:00:00.000Z"
      })
    ).rejects.toThrow(
      'Cannot serialize frontmatter property "payload": cyclic value at payload[0].'
    );

    const programmedOutDir = await tempOut();
    const programmed = normalizeDocument(
      raw({
        sourceId: "notes/deep.md",
        filePath: "notes/deep.md",
        raw: "# Deep"
      })
    );
    let deepValue: Record<string, unknown> = {};
    programmed.properties = {
      data: { payload: deepValue },
      range: { start: 0, end: 0 },
      aliases: [],
      tags: []
    };
    for (let depth = 0; depth < 101; depth += 1) {
      const child: Record<string, unknown> = {};
      deepValue.child = child;
      deepValue = child;
    }

    await expect(
      writeOkfBundle([programmed], {
        outDir: programmedOutDir,
        timestamp: "2026-06-14T00:00:00.000Z"
      })
    ).rejects.toThrow(
      'Cannot serialize frontmatter property "payload": nesting exceeds 100 levels.'
    );
  });

  it("rejects frontmatter alias expansion that exceeds the serialization budget", async () => {
    const outDir = await tempOut();
    const layers = ["  seed: &seed [leaf]"];
    for (let depth = 1; depth <= 14; depth += 1) {
      const previous = depth === 1 ? "seed" : `layer${depth - 1}`;
      layers.push(`  layer${depth}: &layer${depth} [*${previous}, *${previous}]`);
    }
    layers.push("  value: [*layer14, *layer14]");
    const document = normalizeDocument(
      raw({
        sourceId: "notes/alias-expansion.md",
        filePath: "notes/alias-expansion.md",
        raw: ["---", "payload:", ...layers, "---", "", "# Alias expansion"].join("\n")
      })
    );

    await expect(
      writeOkfBundle([document], {
        outDir,
        timestamp: "2026-06-14T00:00:00.000Z"
      })
    ).rejects.toThrow(
      'Cannot serialize frontmatter property "payload": expansion exceeds 10000 values; reduce nested collections or YAML aliases.'
    );
  });

  it("renders resolved semantic links after reserved-name and collision-safe path assignment", async () => {
    const outDir = await tempOut();
    const documents = [
      normalizeDocument(
        raw({
          sourceId: "source.md",
          filePath: "source.md",
          raw: [
            "# Source",
            "",
            "Keep  two spaces, *emphasis*, and punctuation exactly.",
            "",
            "Use [[index#Install Guide|installation steps]], [[index#Missing Heading]], and [[log#^step]].",
            "Read [ordinary][shared] twice via [the same target][shared].",
            "Keep an inline label that matches its destination: [./index.md](./index.md).",
            "Embed ![[Context]] but keep ![[diagram.png|600]] readable.",
            "",
            '[shared]: ./index.md "Shared title"',
            '[shared]: ./log.md "Ignored duplicate"',
            "",
            "`[[index]]` and `[not an edge](./ghost.md)` stay literal."
          ].join("\n")
        })
      ),
      normalizeDocument(
        raw({
          sourceId: "home.md",
          filePath: "home.md",
          raw: "# Existing Home\n\nOccupies home.md."
        })
      ),
      normalizeDocument(
        raw({
          sourceId: "index.md",
          filePath: "index.md",
          raw: "# Index Target\n\n## Install Guide\n\nInstall here."
        })
      ),
      normalizeDocument(
        raw({
          sourceId: "change-log.md",
          filePath: "change-log.md",
          raw: "# Existing Change Log\n\nOccupies change-log.md."
        })
      ),
      normalizeDocument(
        raw({
          sourceId: "log.md",
          filePath: "log.md",
          raw: "# Log Target\n\nStable block. ^step"
        })
      ),
      normalizeDocument(
        raw({
          sourceId: "Context.md",
          filePath: "Context.md",
          raw: "# Context\n\nShared context only."
        })
      )
    ];
    resolveVaultDocuments(documents);

    await writeOkfBundle(documents, {
      outDir,
      timestamp: "2026-06-14T00:00:00.000Z"
    });

    const source = await fs.readFile(path.join(outDir, "source.md"), "utf8");
    expect(source).toContain("Keep  two spaces, *emphasis*, and punctuation exactly.");
    expect(source).toContain(
      "Use [installation steps](./home-2.md#install-guide), [Missing Heading](./home-2.md#missing-heading), and [step](./change-log-2.md#step)."
    );
    expect(source).toContain("Read [ordinary][shared] twice via [the same target][shared].");
    expect(source).toContain('[shared]: ./home-2.md "Shared title"');
    expect(source).toContain('[shared]: ./log.md "Ignored duplicate"');
    expect(source).toContain(
      "Keep an inline label that matches its destination: [./index.md](./home-2.md)."
    );
    expect(source).toContain(
      "Embed [Context](./context.md) but keep ![[diagram.png|600]] readable."
    );
    expect(source).toContain("`[[index]]` and `[not an edge](./ghost.md)` stay literal.");
    await expect(fs.readFile(path.join(outDir, "change-log-2.md"), "utf8")).resolves.toContain(
      'Stable block. <a id="step"></a>'
    );

    const concepts = await readBundle(outDir);
    const graph = buildGraph(concepts);
    expect(graph.outbound.get("source")).toEqual(["change-log-2", "context", "home-2"]);
    expect(graph.backlinks.get("context")).toEqual(["source"]);
    expect(graph.backlinks.get("home-2")).toEqual(["source"]);
    expect(graph.outbound.get("source")).not.toContain("ghost");
  });

  it("preserves escaped and entity-decoded semantic lookalikes around a real rewritten link", async () => {
    const outDir = await tempOut();
    const escapedLine = String.raw`Emoji 🧭 escaped \!\[\[Target\]\], \#escaped, and \^escaped-block beside [[Target]].`;
    const entityLine =
      "Entities &#33;&#91;&#91;Entity&#93;&#93;, &#35;entity, and &#94;entity-block.";
    const documents = [
      normalizeDocument(
        raw({
          sourceId: "source.md",
          filePath: "source.md",
          raw: ["# Source", "", escapedLine, entityLine].join("\n")
        })
      ),
      normalizeDocument(
        raw({
          sourceId: "Target.md",
          filePath: "Target.md",
          raw: "# Target"
        })
      )
    ];
    const sourceDocument = documents[0]!;

    expect(sourceDocument.semanticLinks?.map((link) => [link.kind, link.target])).toEqual([
      ["wikilink", "Target"]
    ]);
    expect(sourceDocument.inlineTags).toBeUndefined();
    expect(sourceDocument.blockIds).toBeUndefined();
    expect(resolveVaultDocuments(documents)).toEqual([]);

    await writeOkfBundle(documents, {
      outDir,
      timestamp: "2026-06-14T00:00:00.000Z"
    });

    const rendered = await fs.readFile(path.join(outDir, "source.md"), "utf8");
    const expectedBody = [
      "# Source",
      "",
      escapedLine.replace("[[Target]]", "[Target](./target.md)"),
      entityLine
    ].join("\n");
    expect(rendered).toContain(expectedBody);

    const concepts = await readBundle(outDir);
    expect(concepts.get("source")?.body).toBe(expectedBody);
    const graph = buildGraph(concepts);
    expect(graph.outbound.get("source")).toEqual(["target"]);
  });

  it("keeps MDX links and heading fragments usable after renamed files reload", async () => {
    const root = await tempOut();
    const input = path.join(root, "vault");
    const outDir = path.join(root, "bundle");
    await fs.mkdir(input);
    await fs.writeFile(
      path.join(input, "Source.mdx"),
      [
        "# Source",
        "",
        '<Aside type="tip">',
        "",
        "[First](./Index.mdx#setup) [Second](./Index.mdx#setup-1) [Block](./Index.mdx#anchor)",
        "",
        "[[Index.mdx#Missing]]",
        "",
        "</Aside>"
      ].join("\n"),
      "utf8"
    );
    await fs.writeFile(
      path.join(input, "Index.mdx"),
      [
        "---",
        "title: Setup",
        "---",
        "",
        "Shared instructions. ^anchor",
        "",
        "## Setup",
        "",
        "First.",
        "",
        "## Setup",
        "",
        "[Within the second section](#setup-1)"
      ].join("\n"),
      "utf8"
    );

    await fs.writeFile(
      path.join(input, "Plain.md"),
      "# Plain\n\n[Guide setup](./Index.mdx#setup-1)\n",
      "utf8"
    );

    const imported = await importLocal({
      inputPath: input,
      outDir,
      timestamp: "2026-06-14T00:00:00.000Z"
    });
    await fs.rename(input, path.join(root, "offline-sources"));
    const concepts = await readBundle(outDir);
    const source = concepts.get("source")!;
    const target = concepts.get("home")!;
    expect(source.resource).toEqual("Source.mdx");
    expect(target.resource).toEqual("Index.mdx");
    expect(parseMarkdown(source.body).markdownLinks).toEqual([
      { href: "./home.md#setup-1", text: "First" },
      { href: "./home.md#setup-2", text: "Second" },
      { href: "./home.md#anchor", text: "Block" },
      { href: "./home.md#missing", text: "Missing" }
    ]);
    const parsedTarget = parseMarkdown(target.body);
    expect(parsedTarget.markdownLinks).toEqual([
      { href: "#setup-2", text: "Within the second section" }
    ]);
    expect(parsedTarget.headings.map((heading) => heading.slug)).toEqual([
      "setup",
      "setup-1",
      "setup-2"
    ]);
    expect(parsedTarget.htmlAnchors.map((anchor) => anchor.id)).toEqual(["anchor"]);

    const { graph, validation } = await analyzeBundle(outDir);
    expect(graph.outbound).toEqual(buildGraph(concepts).outbound);
    expect(graph.outbound.get("source")).toEqual(["home"]);
    expect(graph.outbound.get("home")).toEqual([]);
    expect(graph.backlinks.get("home")).toEqual(["plain", "source"]);
    expect(parseMarkdown(concepts.get("plain")!.body).markdownLinks).toEqual([
      { href: "./home.md#setup-2", text: "Guide setup" }
    ]);
    expect(validation.valid).toEqual(true);
    expect(validation.issues).toEqual(
      imported.diagnostics.map(({ sourcePath, ...item }) => ({ ...item, path: sourcePath }))
    );
  });

  it("keeps links inside MDX expressions out of graph edges", () => {
    const concept: Concept = {
      id: "source",
      path: "source.md",
      frontmatter: {},
      type: "Concept",
      resource: "notes/source.mdx",
      tags: [],
      body: '{"[expression](./ghost.md)"}\n\n[real](./target.md)'
    };

    expect(extractInternalLinks(concept)).toEqual(["target"]);
  });

  it.skipIf(process.platform === "win32")(
    "rejects force output paths with symlink ancestors under cwd",
    async () => {
      const root = await tempOut();
      const outside = await tempOut();
      await fs.mkdir(path.join(root, "docs"));
      await fs.symlink(outside, path.join(root, "linked-output"), "dir");
      const previousCwd = process.cwd();

      try {
        process.chdir(root);
        await expect(
          assertSafeForceOutDir("linked-output/missing/bundle", {
            outDir: "linked-output/missing/bundle",
            force: true,
            inputPath: "docs"
          })
        ).rejects.toThrow(/symlink ancestor/);
      } finally {
        process.chdir(previousCwd);
      }

      await expect(fs.access(path.join(outside, "missing"))).rejects.toMatchObject({
        code: "ENOENT"
      });
    }
  );

  it("rejects force output paths that contain the current working directory", async () => {
    const root = await tempOut();
    const project = path.join(root, "project");
    await fs.mkdir(path.join(project, "docs"), { recursive: true });
    const previousCwd = process.cwd();

    try {
      process.chdir(project);
      await expect(
        assertSafeForceOutDir("..", {
          outDir: "..",
          force: true,
          inputPath: "docs"
        })
      ).rejects.toThrow(/ancestor of current working directory/);
    } finally {
      process.chdir(previousCwd);
    }
  });

  it("rejects force output paths that contain an input path through higher ancestors", async () => {
    const root = await tempOut();
    const inputPath = path.join(root, "project", "docs");
    await fs.mkdir(inputPath, { recursive: true });

    await expect(
      assertSafeForceOutDir(root, {
        outDir: root,
        force: true,
        inputPath
      })
    ).rejects.toThrow(/ancestor of input path/);
  });

  it("rejects force output paths that contain OKFY_HOME", async () => {
    const root = await tempOut();
    const okfyHome = path.join(root, "okfy-home");
    await fs.mkdir(okfyHome, { recursive: true });
    const previousOkfyHome = process.env.OKFY_HOME;
    process.env.OKFY_HOME = okfyHome;

    try {
      await expect(
        assertSafeForceOutDir(root, {
          outDir: root,
          force: true
        })
      ).rejects.toThrow(/ancestor of OKFY_HOME/);
    } finally {
      if (previousOkfyHome === undefined) {
        delete process.env.OKFY_HOME;
      } else {
        process.env.OKFY_HOME = previousOkfyHome;
      }
    }
  });

  it("reports only Google OKF conformance errors for malformed concept docs", async () => {
    const report = await validateBundle(path.join(fixtureRoot, "okf-invalid"));

    expect(report.valid).toBe(false);
    expect(
      report.issues
        .filter((issue) => issue.severity === "error")
        .map((issue) => issue.code)
        .sort()
    ).toEqual(["malformed_frontmatter", "missing_frontmatter", "missing_type"]);
  });

  it("validates committed Google-style fixture bundle without counting reserved files as concepts", async () => {
    const report = await validateBundle(path.join(fixtureRoot, "okf-valid"));

    expect(report.valid).toBe(true);
    expect(report.conceptCount).toBe(2);
    expect(report.issues.filter((issue) => issue.severity === "error")).toEqual([]);
  });

  it("keeps broken internal links as warnings and preserves bundle validity", async () => {
    const report = await validateBundle(path.join(fixtureRoot, "okf-broken-link-valid"));

    expect(report.valid).toBe(true);
    expect(report.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          severity: "warning",
          code: "broken_internal_link",
          path: "tables/orders.md"
        })
      ])
    );
  });

  it("reproduces deterministic Obsidian semantic warnings from a generated bundle", async () => {
    const outDir = await tempOut();
    const documents = [
      normalizeDocument({
        ...raw({
          sourceId: "notes/source.mdx",
          filePath: "notes/source.mdx",
          raw: [
            "# Source",
            "",
            "[[Missing <script>]] [[Setup]] [[index#Home]] [[index#^step]] [[index#Absent Heading]]",
            "",
            "`[[Code Only]]`",
            "",
            "<span>[[HTML Only]]</span>",
            "",
            "![[diagram.png|600]]"
          ].join("\n")
        }),
        contentType: "mdx"
      }),
      normalizeDocument(
        raw({ sourceId: "one/Setup.md", filePath: "one/Setup.md", raw: "# Setup One" })
      ),
      normalizeDocument(
        raw({ sourceId: "two/Setup.md", filePath: "two/Setup.md", raw: "# Setup Two" })
      ),
      normalizeDocument(
        raw({
          sourceId: "index.md",
          filePath: "index.md",
          raw: "# Home\n\nStable block. ^step"
        })
      )
    ];
    resolveVaultDocuments(documents);
    await writeOkfBundle(documents, {
      outDir,
      timestamp: "2026-06-14T00:00:00.000Z"
    });

    const report = await validateBundle(outDir);
    const semanticIssues = report.issues.filter((item) => item.code.includes("wikilink"));

    expect(report.valid).toBe(true);
    expect(semanticIssues).toEqual([
      {
        severity: "warning",
        code: "unresolved_wikilink",
        message: 'Unresolved Obsidian reference "Missing <script>" in notes/source.mdx.',
        path: "notes/source.mdx",
        rawTarget: "Missing <script>"
      },
      {
        severity: "warning",
        code: "ambiguous_wikilink",
        message:
          'Ambiguous Obsidian reference "Setup" in notes/source.mdx: one/Setup.md, two/Setup.md.',
        path: "notes/source.mdx",
        rawTarget: "Setup",
        candidates: ["one/Setup.md", "two/Setup.md"]
      },
      {
        severity: "warning",
        code: "missing_wikilink_fragment",
        message:
          'Missing fragment in Obsidian reference "index#Absent Heading" from notes/source.mdx to index.md.',
        path: "notes/source.mdx",
        rawTarget: "index#Absent Heading",
        candidates: ["index.md"]
      }
    ]);
    expect(report.warningCount).toBe(3);
    expect(report.issues.filter((item) => item.code === "broken_internal_link")).toEqual([]);
  });

  it("does not accept block anchors written inside code literals", async () => {
    const outDir = await tempOut();
    const documents = [
      normalizeDocument(
        raw({
          sourceId: "source.md",
          filePath: "source.md",
          raw: "# Source\n\n![[target#^code-only]]"
        })
      ),
      normalizeDocument(
        raw({
          sourceId: "target.md",
          filePath: "target.md",
          raw: '# Target\n\n`<a id="code-only"></a>`'
        })
      )
    ];
    expect(resolveVaultDocuments(documents)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "missing_wikilink_fragment",
          rawTarget: "target#^code-only"
        })
      ])
    );
    await writeOkfBundle(documents, {
      outDir,
      timestamp: "2026-06-14T00:00:00.000Z"
    });

    const report = await validateBundle(outDir);
    expect(report.issues.filter((item) => item.code === "missing_wikilink_fragment")).toEqual([
      {
        severity: "warning",
        code: "missing_wikilink_fragment",
        message:
          'Missing fragment in Obsidian reference "target#^code-only" from source.md to target.md.',
        path: "source.md",
        rawTarget: "target#^code-only",
        candidates: ["target.md"]
      }
    ]);
  });

  it("resolves absolute bundle-relative links from bundle root", async () => {
    const bundle = await readBundle(path.join(fixtureRoot, "okf-absolute-link-valid"));
    const graph = buildGraph(bundle);

    expect(graph.outbound.get("tables/orders")).toEqual(["tables/customers"]);
    expect(graph.backlinks.get("tables/customers")).toEqual(["tables/orders"]);
    const report = await validateBundle(path.join(fixtureRoot, "okf-absolute-link-valid"));
    expect(report).toMatchObject({ valid: true, conceptCount: 2 });
  });

  it("allows root index.md to declare only okf_version frontmatter", async () => {
    const report = await validateBundle(path.join(fixtureRoot, "okf-root-version-valid"));

    expect(report).toMatchObject({ valid: true, conceptCount: 1 });
    expect(report.issues.filter((issue) => issue.severity === "error")).toEqual([]);
  });

  it("accepts UTF-8 BOM before YAML frontmatter", async () => {
    const outDir = await tempOut();
    await fs.mkdir(path.join(outDir, "guides"), { recursive: true });
    await fs.writeFile(
      path.join(outDir, "index.md"),
      '\uFEFF---\nokf_version: "0.1"\n---\n# Docs\n\n* [Start](guides/start.md)\n',
      "utf8"
    );
    await fs.writeFile(path.join(outDir, "guides/index.md"), "# Guides\n", "utf8");
    await fs.writeFile(
      path.join(outDir, "guides/start.md"),
      '\uFEFF---\ntype: "guide"\ntitle: "Start"\ndescription: "Start here."\nresource: "https://docs.example.com/start"\ntags:\n  - "setup"\ntimestamp: "2026-06-14T00:00:00.000Z"\n---\n\n# Start\n\nFollow the setup guide.\n',
      "utf8"
    );

    const report = await validateBundle(outDir);
    const bundle = await readBundle(outDir);
    const concept = bundle.get("guides/start");

    expect(report).toMatchObject({ valid: true, conceptCount: 1 });
    expect(report.issues.filter((issue) => issue.severity === "error")).toEqual([]);
    expect(concept).toMatchObject({
      type: "guide",
      title: "Start",
      tags: ["setup"],
      body: "# Start\n\nFollow the setup guide."
    });
  });

  it("treats empty YAML frontmatter as parseable metadata", async () => {
    const outDir = await tempOut();
    await fs.mkdir(path.join(outDir, "guides"), { recursive: true });
    await fs.writeFile(path.join(outDir, "index.md"), "# Docs\n", "utf8");
    await fs.writeFile(path.join(outDir, "guides/index.md"), "# Guides\n", "utf8");
    await fs.writeFile(
      path.join(outDir, "guides/empty.md"),
      "---\n---\n# Empty\n\nBody without typed metadata.\n",
      "utf8"
    );

    const report = await validateBundle(outDir);
    const concept = (await readBundle(outDir)).get("guides/empty");

    expect(report.valid).toBe(false);
    expect(report.issues.map((issue) => issue.code)).toContain("missing_type");
    expect(report.issues.map((issue) => issue.code)).not.toContain("malformed_frontmatter");
    expect(concept).toMatchObject({
      frontmatter: {},
      type: "",
      body: "# Empty\n\nBody without typed metadata."
    });
  });
});
