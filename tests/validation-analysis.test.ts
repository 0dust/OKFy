import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { buildBundleInspectorReport } from "../src/inspector.js";
import { IMPORT_DIAGNOSTICS_FILE } from "../src/import-diagnostics.js";
import { analyzeBundle, validateBundle } from "../src/validate.js";

const tempDirs: string[] = [];
const execFileAsync = promisify(execFile);

async function tempBundle(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "okfy-validation-analysis-test-"));
  tempDirs.push(dir);
  await fs.writeFile(path.join(dir, "index.md"), "# Validation bundle\n", "utf8");
  return dir;
}

async function writeConcept(
  bundleDir: string,
  file: string,
  options: { body: string; resource?: string; title?: string; projectedMdx?: boolean }
): Promise<void> {
  const absolute = path.join(bundleDir, file);
  await fs.mkdir(path.dirname(absolute), { recursive: true });
  await fs.writeFile(
    absolute,
    [
      "---",
      'type: "Note"',
      `title: ${JSON.stringify(options.title ?? path.basename(file, path.extname(file)))}`,
      `resource: ${JSON.stringify(options.resource ?? file)}`,
      "tags: []",
      'timestamp: "2026-06-14T00:00:00.000Z"',
      ...(options.projectedMdx ? ["x-okfy-mdx: 1"] : []),
      "---",
      "",
      options.body
    ].join("\n"),
    "utf8"
  );
}

function importDiagnosticEntry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    code: "missing_wikilink_fragment",
    sourceConceptPath: "source.md",
    sourcePath: "source.md",
    rawTarget: "Target#Missing",
    targetConceptPath: "target.md",
    targetPath: "target.md",
    fragmentKind: "heading",
    emittedFragment: "missing",
    emittedLinkRaw: "[Missing](./target.md#missing)",
    baselineLinkCount: 1,
    targetFragmentPresent: false,
    ...overrides
  };
}

function importDiagnosticsManifest(overrides: Record<string, unknown>): string {
  return JSON.stringify({ schemaVersion: 1, entries: [importDiagnosticEntry(overrides)] });
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe("bundle validation analysis", () => {
  it("does not label ordinary Markdown custom fragments as Obsidian warnings", async () => {
    const bundleDir = await tempBundle();
    await writeConcept(bundleDir, "source.md", {
      body: "# Source\n\n[Custom section](./target.md#custom-anchor)"
    });
    await writeConcept(bundleDir, "target.md", {
      body: '# Target\n\n<section id="custom-anchor">Custom content</section>'
    });

    const report = await validateBundle(bundleDir);

    expect(report.issues.filter((item) => item.code === "missing_wikilink_fragment")).toEqual([]);
  });

  it("still reports missing fragments in actual Obsidian wikilinks", async () => {
    const bundleDir = await tempBundle();
    await writeConcept(bundleDir, "source.md", {
      body: "# Source\n\n[[Target#Missing]]"
    });
    await writeConcept(bundleDir, "target.md", { title: "Target", body: "# Target" });

    const report = await validateBundle(bundleDir);

    expect(report.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          severity: "warning",
          code: "missing_wikilink_fragment",
          path: "source.md",
          rawTarget: "Target#Missing"
        })
      ])
    );
  });

  it.each([
    {
      name: "invalid JSON",
      manifest: "{",
      message: `${IMPORT_DIAGNOSTICS_FILE} is not valid JSON.`
    },
    {
      name: "an unsupported schema",
      manifest: JSON.stringify({ schemaVersion: 2, entries: [] }),
      message: `${IMPORT_DIAGNOSTICS_FILE} has an unsupported schema.`
    },
    {
      name: "an unsafe entry",
      manifest: importDiagnosticsManifest({ sourceConceptPath: "../source.md" }),
      message: `${IMPORT_DIAGNOSTICS_FILE} contains an invalid entry.`
    },
    {
      name: "a missing emittedLinkRaw",
      manifest: importDiagnosticsManifest({ emittedLinkRaw: undefined }),
      message: `${IMPORT_DIAGNOSTICS_FILE} contains an invalid entry.`
    },
    {
      name: "an empty emittedLinkRaw",
      manifest: importDiagnosticsManifest({ emittedLinkRaw: "" }),
      message: `${IMPORT_DIAGNOSTICS_FILE} contains an invalid entry.`
    },
    {
      name: "a NUL emittedLinkRaw",
      manifest: importDiagnosticsManifest({ emittedLinkRaw: "[Missing]\0" }),
      message: `${IMPORT_DIAGNOSTICS_FILE} contains an invalid entry.`
    },
    ...[0, -1, 1.5, "1", Number.MAX_SAFE_INTEGER + 1].map((baselineLinkCount) => ({
      name: `an invalid baselineLinkCount (${String(baselineLinkCount)})`,
      manifest: importDiagnosticsManifest({ baselineLinkCount }),
      message: `${IMPORT_DIAGNOSTICS_FILE} contains an invalid entry.`
    }))
  ])("keeps $name import provenance non-fatal", async ({ manifest, message }) => {
    const bundleDir = await tempBundle();
    await writeConcept(bundleDir, "source.md", {
      body: "# Source\n\n[Missing](./target.md#missing)"
    });
    await writeConcept(bundleDir, "target.md", { title: "Target", body: "# Target" });
    await fs.writeFile(path.join(bundleDir, IMPORT_DIAGNOSTICS_FILE), manifest, "utf8");

    const report = await validateBundle(bundleDir);

    expect(report.valid).toBe(true);
    expect(report.issues.filter((item) => item.code === "invalid_import_diagnostics")).toEqual([
      {
        severity: "warning",
        code: "invalid_import_diagnostics",
        message,
        path: IMPORT_DIAGNOSTICS_FILE
      }
    ]);
    expect(report.issues.filter((item) => item.code === "missing_wikilink_fragment")).toEqual([]);
  });

  it("escapes terminal controls across plain and JSON validation output", async () => {
    const bundleDir = await tempBundle();
    await writeConcept(bundleDir, "source.md", {
      body: "# Source\n\n[Missing](./target.md#missing)"
    });
    await writeConcept(bundleDir, "target.md", { title: "Target", body: "# Target" });
    await fs.writeFile(
      path.join(bundleDir, IMPORT_DIAGNOSTICS_FILE),
      importDiagnosticsManifest({
        sourcePath: "vault/\u001b]52;c;YQ==\u0007source.md",
        targetPath: "vault/\u009b31mtarget.md"
      }),
      "utf8"
    );

    const cli = path.resolve("dist/cli.js");
    const { stdout } = await execFileAsync(process.execPath, [cli, "validate", bundleDir]);

    expect({
      containsEscape: stdout.includes("\u001b"),
      containsBell: stdout.includes("\u0007"),
      containsC1: stdout.includes("\u009b")
    }).toEqual({ containsEscape: false, containsBell: false, containsC1: false });
    expect(stdout).toBe(
      [
        "OKF bundle valid",
        "Concepts: 2",
        'WARNING missing_wikilink_fragment vault/\\u001b]52;c;YQ==\\u0007source.md: Missing fragment in Obsidian reference "Target#Missing" from vault/\\u001b]52;c;YQ==\\u0007source.md to vault/\\u009b31mtarget.md.',
        ""
      ].join("\n")
    );

    const { stdout: jsonStdout } = await execFileAsync(process.execPath, [
      cli,
      "validate",
      bundleDir,
      "--json"
    ]);
    expect({
      containsEscape: jsonStdout.includes("\u001b"),
      containsBell: jsonStdout.includes("\u0007"),
      containsC1: jsonStdout.includes("\u009b")
    }).toEqual({ containsEscape: false, containsBell: false, containsC1: false });

    const jsonReport = JSON.parse(jsonStdout) as {
      issues: Array<{ code: string; message: string; path?: string; rawTarget?: string }>;
    };
    const replayed = jsonReport.issues.find((item) => item.code === "missing_wikilink_fragment");
    expect(replayed).toMatchObject({
      path: "vault/\u001b]52;c;YQ==\u0007source.md",
      rawTarget: "Target#Missing"
    });
    expect(replayed?.message).toContain("vault/\u009b31mtarget.md");
  });

  it("validates legacy MDX expressions and projected Markdown by their stored dialect", async () => {
    const bundleDir = await tempBundle();
    await writeConcept(bundleDir, "legacy.md", {
      resource: "https://docs.example.com/legacy.mdx?ref=main",
      body: '# Legacy\n\n{"[inert](./ghost.md)"}\n\n[Visible](./projected.md)'
    });
    await writeConcept(bundleDir, "projected.md", {
      resource: "https://docs.example.com/projected.mdx?ref=main",
      projectedMdx: true,
      body: "# Projected\n\n<!-- okfy:variant 415049 -->\n\n[Visible](./legacy.md)"
    });

    const { validation, graph } = await analyzeBundle(bundleDir);
    expect(validation).toMatchObject({ valid: true, issues: [] });
    expect(graph.outbound.get("legacy")).toEqual(["projected"]);
    expect(graph.outbound.get("projected")).toEqual(["legacy"]);
  });

  it("reports malformed MDX per concept without aborting validation or Inspector", async () => {
    const bundleDir = await tempBundle();
    await writeConcept(bundleDir, "broken.md", {
      resource: "vault/broken.mdx",
      body: "# Broken\n\n<Unclosed>"
    });
    await writeConcept(bundleDir, "healthy.md", {
      resource: "vault/healthy.mdx",
      body: "# Healthy\n\nUsable content."
    });

    const validation = await validateBundle(bundleDir);
    expect(validation.valid).toBe(false);
    expect(validation.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          severity: "error",
          code: "malformed_markdown",
          path: "broken.md"
        })
      ])
    );

    const inspector = await buildBundleInspectorReport(bundleDir);
    expect(inspector.readiness).toMatchObject({
      availabilityStatus: "available",
      validationStatus: "invalid",
      conceptCount: 2
    });
    expect(inspector.concepts.map((concept) => concept.id)).toEqual(["broken", "healthy"]);
    expect(inspector.sources[0]?.validationIssues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "malformed_markdown", path: "broken.md" })
      ])
    );
  });
});
