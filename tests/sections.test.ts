import { describe, expect, it } from "vitest";
import { BundleSearch } from "../src/search.js";
import type { Concept } from "../src/types.js";

function concept(id: string, body: string, options: Partial<Concept> = {}): Concept {
  return { id, path: `${id}.md`, body, type: "Guide", frontmatter: {}, tags: [], ...options };
}

function bundle(...concepts: Concept[]): BundleSearch {
  return new BundleSearch(new Map(concepts.map((item) => [item.id, item])));
}

function variant(label: string, body: string): string {
  const hex = Buffer.from(label, "utf8").toString("hex");
  return `<!-- okfy:variant ${hex} -->\n\n**${label}**\n\n${body}\n\n<!-- okfy:endvariant -->`;
}

function bash(command: string): string {
  return `\`\`\`bash\n${command}\n\`\`\``;
}

const projected = { frontmatter: { "x-okfy-mdx": 1 }, resource: "https://example.org/guide.mdx" };

describe("section search", () => {
  it.each([false, true])("chooses the requested operation and manager (reverse=%s)", (reverse) => {
    const operation = (verb: string) => {
      const branches = [
        variant("npm", bash(`npm ${verb} example`)),
        variant("pnpm", bash(`pnpm ${verb} example`))
      ];
      return `## ${verb}\n\nUse one of the commands below.\n\n${(reverse ? branches.reverse() : branches).join("\n\n")}`;
    };
    const search = bundle(
      concept("tools", ["# Tool guide", operation("Install"), operation("Remove")].join("\n\n"), {
        ...projected,
        title: "Tool guide"
      })
    );

    for (const verb of ["Install", "Remove"]) {
      const [hit] = search.search(`${verb} pnpm`);
      expect(hit?.section?.breadcrumb).toEqual([verb, "pnpm"]);
      expect(hit?.snippet).toContain(`pnpm ${verb} example`);
      const read = search.readSection(hit!.id, hit!.section!.id);
      expect(read?.body).toContain(bash(`pnpm ${verb} example`));
      expect(read?.body).toContain("Use one of the commands below.");
      expect(read?.body).not.toContain(bash(`npm ${verb} example`));
      expect(read?.body).not.toContain("okfy:variant");
    }

    const [ambiguous] = search.search("install");
    expect(ambiguous?.choices).toEqual(reverse ? ["pnpm", "npm"] : ["npm", "pnpm"]);
    expect(ambiguous?.section).toBeUndefined();
    expect(search.search("install pnpm npm")[0]?.choices).toEqual(ambiguous?.choices);
  });

  it("does not infer an operation from another branch", () => {
    const search = bundle(
      concept(
        "tool",
        [
          "## Install",
          variant("npm", bash("npm install demo")),
          variant("Yarn", bash("yarn add demo")),
          "## Remove",
          variant("pnpm", bash("pnpm remove demo"))
        ].join("\n\n"),
        { ...projected, title: "Install and remove packages" }
      )
    );
    expect(search.search("install pnpm")[0]?.section).toBeUndefined();
  });

  it("uses nearby lead-ins to distinguish repeated variants under one heading", () => {
    const body = [
      "## Commands",
      "Install the package.",
      variant("npm", bash("npm i example")),
      variant("pnpm", bash("pnpm add example")),
      "<!-- okfy:endgroup -->",
      "Remove the package.",
      variant("npm", bash("npm uninstall example")),
      variant("pnpm", bash("pnpm rm example")),
      "<!-- okfy:endgroup -->"
    ].join("\n\n");
    const search = bundle(concept("package", body, projected));
    const hit = search.search("remove pnpm")[0]!;
    expect(hit.snippet).toContain("pnpm rm example");
    const read = search.readSection(hit.id, hit.section!.id);
    expect(read?.body).toContain("Remove the package.");
    expect(read?.body).toContain("pnpm rm example");
    expect(read?.body).not.toContain("pnpm add example");
    expect(read?.body).not.toContain("okfy:endgroup");
  });

  it("declines commands split across siblings or adjacent groups even with matching metadata", () => {
    const options = {
      ...projected,
      description: "Install the package.",
      tags: ["install", "pnpm"]
    };
    const twoGroups = [
      "## Commands",
      variant("npm", bash("npm install demo")),
      variant("Yarn", bash("yarn install demo")),
      "<!-- okfy:endgroup -->",
      variant("pnpm", bash("pnpm remove demo")),
      variant("Bun", bash("bun remove demo")),
      "<!-- okfy:endgroup -->"
    ];
    for (const blocks of [
      twoGroups,
      twoGroups.filter((block) => !block.includes("okfy:endgroup"))
    ]) {
      const search = bundle(concept("package", blocks.join("\n\n"), options));
      const hit = search.search("install pnpm")[0]!;
      expect(hit.section).toBeUndefined();
      expect(hit.snippet).not.toMatch(/npm install demo|pnpm remove demo/);
      expect(search.search("remove pnpm")[0]?.snippet).toContain("pnpm remove demo");
    }
  });

  it("keeps the ordered step, nested variant context and shared text", () => {
    const insideStep = [
      "Use the package manager for your project.",
      variant("npm", bash("npm add example")),
      variant(
        "pnpm",
        [
          "Use corepack.",
          variant("Offline", bash("pnpm --offline add example")),
          variant("Online", bash("pnpm --prefer-online add example")),
          "Check the lockfile."
        ].join("\n\n")
      ),
      "<!-- okfy:endgroup -->",
      "Restart the server."
    ]
      .join("\n\n")
      .split("\n")
      .map((line) => (line ? `   ${line}` : ""))
      .join("\n");
    const body = `## Install\n\n1. Prepare the directory.\n\n2. Add the dependency.\n\n${insideStep}\n\n3. Run the tests.\n\nDone!\n\n## Next\n\nUnrelated.`;
    const search = bundle(concept("tool", body, projected));
    const hit = search.search("install pnpm offline")[0]!;
    expect(hit.section?.breadcrumb).toEqual(["Install", "pnpm", "Offline"]);
    const read = search.readSection(hit.id, hit.section!.id);
    expect(read?.body).toContain("2. Add the dependency.");
    expect(read?.body).toContain("Use the package manager");
    expect(read?.body).toContain("Use corepack.");
    expect(read?.body).toContain("pnpm --offline add example");
    expect(read?.body).toContain("Check the lockfile.");
    expect(read?.body).toContain("Restart the server.");
    expect(read?.body).toContain("3. Run the tests.");
    expect(read?.body).not.toMatch(/npm add|prefer-online|Unrelated|okfy:/);
    const ambiguous = search.search("install pnpm")[0]!;
    expect(ambiguous.choices).toEqual(["Offline", "Online"]);
    expect(ambiguous.section).toBeUndefined();
  });

  it("retains an ordered item when its first child is a variant", () => {
    const branches = [variant("npm", bash("npm add demo")), variant("pnpm", bash("pnpm add demo"))];
    const content = branches.join("\n\n").replace(/\n(?=[^\n])/g, "\n   ");
    const search = bundle(concept("tool", `## Setup\n\n1. ${content}\n\n2. Test it.`, projected));
    const hit = search.search("pnpm")[0]!;
    const read = search.readSection(hit.id, hit.section!.id);
    expect(read?.body).toContain("1. \n   **pnpm**");
    expect(read?.body).toContain("2. Test it.");
    expect(read?.body).not.toMatch(/okfy:variant|npm add demo\b(?<!pnpm add demo)/);
  });

  it("treats headings in quoted or fenced content as local text and preserves complete blocks", () => {
    const table = "| Option | Setting |\n| - | - |\n| turbo | true |";
    const fake = bash("## Wrong heading\n<!-- okfy:variant 66616b65 -->\nliteral");
    const body = [
      "A headingless preamble documents installation.",
      "## Configure",
      "> ### Quoted heading\n> Keep this quote whole.",
      fake,
      table,
      "## Configure",
      "Use debug logging here."
    ].join("\n\n");
    const search = bundle(concept("tool", body, projected));
    const preamble = search.search("installation")[0]!;
    expect(preamble.section?.breadcrumb).toEqual([]);
    expect(search.readSection(preamble.id, preamble.section!.id)?.body).toBe(
      "A headingless preamble documents installation."
    );
    const tableHit = search.search("turbo")[0]!;
    expect(tableHit.section?.breadcrumb).toEqual(["Configure"]);
    const tableRead = search.readSection(tableHit.id, tableHit.section!.id);
    expect(tableRead?.body).toContain(table);
    expect(tableRead?.body).toContain(fake);
    expect(tableRead?.body).toContain("> ### Quoted heading\n> Keep this quote whole.");
    expect(tableRead?.body).not.toContain("debug logging");
    expect(search.search("debug logging")[0]?.section?.id).not.toBe(tableHit.section?.id);
  });

  it("moves the preview and read to a command after a long lead-in", () => {
    const command = bash("npx dotenvx run -- node ./dist/server/entry.mjs");
    const body = `## Environment variables\n\n${"Background paragraph. ".repeat(850)}\n\nHere is the command.\n\n${command}`;
    const search = bundle(concept("node", body));
    const hit = search.search("node dotenvx")[0]!;
    expect(hit.section?.breadcrumb).toEqual(["Environment variables"]);
    expect(hit.snippet).toContain("npx dotenvx run");
    expect(search.readSection(hit.id, hit.section!.id)?.body).toBe(
      `Here is the command.\n\n${command}`
    );
  });

  it("preserves shared prose after variant-local headings", () => {
    const body = [
      "## Configure",
      variant("Fast", "### Dev mode\n\nUse watch reload."),
      variant("Slow", "### Stable mode\n\nUse delayed compilation."),
      "Check the log."
    ].join("\n\n");
    const search = bundle(concept("tool", body, projected));
    const hit = search.search("fast watch reload")[0]!;
    expect(hit.section?.breadcrumb).toEqual(["Configure", "Fast", "Dev mode"]);
    const read = search.readSection(hit.id, hit.section!.id);
    expect(read?.body).toContain("Check the log.");
    expect(read?.body).not.toContain("Stable mode");
    const shared = search.search("check log")[0]!;
    expect(shared.section?.breadcrumb).toEqual(["Configure"]);
  });

  it("leaves metadata-only, wildcard, typo and malformed hits at concept level", () => {
    const page = concept("guide", "# Tool guide\n\nUse checkout.", {
      title: "Tool guide",
      tags: ["gateway"],
      aliases: ["Customer Passport"]
    });
    const malformed = concept(
      "malformed",
      "## Setup\n\n<!-- okfy:variant 66617374 -->\n\nRun fast setup.",
      projected
    );
    const search = bundle(page, malformed);
    for (const query of ["Tool guide", "gateway", "Customer Passport", "chckout", ""]) {
      const hit = search.search(query).find(({ id }) => id === page.id);
      expect(hit).toBeDefined();
      expect(hit?.section).toBeUndefined();
    }
    expect(search.search("fast setup")[0]?.section).toBeUndefined();
  });

  it("keeps leading spaces in indented code and validates the title-dependent passage scope", () => {
    const body = "# Setup\n\n    run task --report";
    const page = concept("task", body, { title: "Setup" });
    const search = bundle(page);
    const hit = search.search("report")[0]!;
    expect(search.readSection(hit.id, hit.section!.id)?.body).toBe(body);
    expect(
      bundle({ ...page, title: "Other" }).readSection(hit.id, hit.section!.id)
    ).toBeUndefined();
    const standalone = bundle(concept("script", "    run task --report"));
    const script = standalone.search("report")[0]!;
    expect(standalone.readSection(script.id, script.section!.id)?.body).toBe(
      "    run task --report"
    );
  });

  it("filters before the candidate cap and validates position, concept, source and revision", () => {
    const id = "wanted";
    const body = "See the routine for decommissioning.";
    const wanted = concept(id, body, { type: "Special", tags: ["include"] });
    const search = bundle(
      ...Array.from({ length: 110 }, (_, index) =>
        concept(`decoy-${index}`, "decommissioning", { title: "decommissioning" })
      ),
      wanted
    );
    const hit = search.search("decommissioning", { type: "Special", tags: ["include"] })[0]!;
    expect(hit.id).toBe(id);
    expect(bundle(wanted).readSection(id, hit.section!.id)?.body).toBe(body);
    expect(
      bundle({ ...wanted, body: `${body} Change.` }).readSection(id, hit.section!.id)
    ).toBeUndefined();
    expect(bundle(concept("other", body)).readSection("other", hit.section!.id)).toBeUndefined();
    expect(search.readSection(id, hit.section!.id, "different")).toBeUndefined();
    expect(search.readSection(id, `ff${hit.section!.id.slice(2)}`)).toBeUndefined();
    expect(search.readSection(id, "not a section")).toBeUndefined();
  });
});
