import { describe, expect, it } from "vitest";
import { parseMarkdown, parseMarkdownTree, type AstNode } from "../src/markdown-ast.js";
import { projectMdx } from "../src/mdx.js";

const fence = "\x60\x60\x60";

function allNodes(node: AstNode): AstNode[] {
  return [node, ...(node.children ?? []).flatMap(allNodes)];
}

describe("MDX projection", () => {
  it("retains author frontmatter, static callouts, links and literal code", () => {
    const frontmatter = "---\ntitle: Find a booking\nsource: help/bookings\n---";
    const example = [
      fence + 'js title="example.js"',
      'import Example from "not-loaded";',
      "const example = <Widget value={call()} />;",
      'const literal = "<!-- okfy:variant 61 -->";',
      fence
    ].join("\n");
    const input = [
      frontmatter,
      "",
      'import { Aside } from "missing";',
      'export const hidden = "author only";',
      "",
      "{/* editorial directions */}",
      "",
      ' <Aside type="warning" title="ID > reference">',
      "  Use the booking ID, then see [the guide](./guide.mdx#keys).",
      "",
      "  Literal &lt;booking&gt; and \x60{a < b}\x60.",
      "",
      "  " + example.replace(/\n/g, "\n  "),
      "</Aside>",
      "",
      "Shared finish."
    ].join("\n");
    const projected = projectMdx(input, "booking.mdx");
    expect(projected.warnings).toEqual([]);
    expect(projected.markdown.startsWith(frontmatter)).toBe(true);
    expect(projected.markdown).toContain("**Warning — ID \\> reference**");
    expect(projected.markdown).toContain("Literal &lt;booking&gt; and \x60{a < b}\x60.");
    const code = allNodes(parseMarkdownTree(projected.markdown)).find(
      (node) => node.type === "code"
    );
    expect(code).toMatchObject({
      lang: "js",
      meta: 'title="example.js"',
      value: example.split("\n").slice(1, -1).join("\n")
    });
    expect(projected.markdown).not.toMatch(/editorial|author only|missing|<Aside/);
    expect(parseMarkdown(projected.markdown).markdownLinks).toEqual([
      { text: "the guide", href: "./guide.mdx#keys" }
    ]);
  });

  it("retains nested alternatives and shared instructions inside a numbered step", () => {
    const input = [
      "<Steps>",
      "7. Install 🧭",
      "",
      "   <Tabs>",
      '     <TabItem label="pnpm 🧪">',
      "     ## Install commands",
      "",
      "     " + fence + "sh",
      "     pnpm install",
      "       needs two spaces",
      "     " + fence,
      "",
      "     <CodeGroup>",
      "     " + fence + 'js title="Choose [JS]"',
      "     useJavaScript();",
      "     " + fence,
      "     " + fence + 'js "Choose JS again"',
      "     anotherExample();",
      "     " + fence,
      "     </CodeGroup>",
      "     </TabItem>",
      '     <TabItem value="npm">',
      "     npm install",
      "     </TabItem>",
      "   </Tabs>",
      "",
      "   Shared [cleanup](./cleanup.md#done) #after",
      "",
      "8. Finish.",
      "</Steps>",
      "",
      "Shared ending."
    ].join("\r\n");
    const projected = projectMdx("\uFEFF" + input, "steps.mdx");
    expect(projected.warnings).toEqual([]);
    expect(projected.markdown).not.toMatch(/\r|<Steps|<CodeGroup|<Tab/);
    expect(projected.markdown).toContain("7. Install 🧭");
    expect(projected.markdown).toContain("8. Finish.");
    expect(projected.markdown).toContain("**Choose \\[JS\\]**");
    const tree = parseMarkdownTree(projected.markdown);
    const list = tree.children?.find((node) => node.type === "list");
    expect(list?.children).toHaveLength(2);
    const firstStep = allNodes(list!.children![0]!);
    const markers = firstStep.filter((node) => node.type === "html").map((node) => node.value);
    const variant = (label: string) =>
      "<!-- okfy:variant " + Buffer.from(label).toString("hex") + " -->";
    expect(markers).toEqual([
      variant("pnpm 🧪"),
      variant("Choose [JS]"),
      "<!-- okfy:endvariant -->",
      variant("Choose JS again"),
      "<!-- okfy:endvariant -->",
      "<!-- okfy:endgroup -->",
      "<!-- okfy:endvariant -->",
      variant("npm"),
      "<!-- okfy:endvariant -->",
      "<!-- okfy:endgroup -->"
    ]);
    expect(
      firstStep.filter((node) => node.type === "code").map((node) => [node.lang, node.value])
    ).toEqual([
      ["sh", "pnpm install\n  needs two spaces"],
      ["js", "useJavaScript();"],
      ["js", "anotherExample();"]
    ]);
    const parsed = parseMarkdown(projected.markdown);
    expect(
      parsed.headings.map((heading) => parsed.content.slice(heading.range.start, heading.range.end))
    ).toEqual(["## Install commands"]);
    for (const token of [...parsed.semanticLinks, ...parsed.inlineTags]) {
      expect(parsed.content.slice(token.range.start, token.range.end)).toBe(token.raw);
    }
    expect(parsed.content).toContain("Shared ending.");
  });

  it("renders explicit Step titles and separate router alternatives", () => {
    const input = [
      "<Steps>",
      '<Step title="Install">',
      "Install the package.",
      "</Step>",
      "",
      "<Step>",
      "Run the command.",
      "</Step>",
      "</Steps>",
      "",
      "<AppOnly>",
      "App content.",
      "</AppOnly>",
      "<PagesOnly>",
      "Pages content.",
      "</PagesOnly>"
    ].join("\n");
    const { markdown, warnings } = projectMdx(input, "router.mdx");
    expect(warnings).toEqual([]);
    expect(markdown).toContain("1. **Install**\n\n   Install the package.\n\n2. Run the command.");
    expect(markdown).toContain("**App Router**\n\nApp content.");
    expect(markdown).toContain("**Pages Router**\n\nPages content.");
  });

  it("keeps variants on standalone lines when authored as inline JSX", () => {
    const source = [
      "<Tabs>",
      '<Tab title="npm">npm install</Tab>',
      '<Tab title="pnpm">pnpm install</Tab>',
      "</Tabs>",
      "",
      "Before <PagesOnly>router details.</PagesOnly> After"
    ].join("\n");
    const { markdown } = projectMdx(source, "inline.mdx");
    const tree = parseMarkdownTree(markdown);
    expect(tree.children?.filter((node) => node.type === "html").map((node) => node.value)).toEqual(
      [
        "<!-- okfy:variant 6e706d -->",
        "<!-- okfy:endvariant -->",
        "<!-- okfy:variant 706e706d -->",
        "<!-- okfy:endvariant -->",
        "<!-- okfy:endgroup -->",
        "<!-- okfy:variant 506167657320526f75746572 -->",
        "<!-- okfy:endvariant -->"
      ]
    );
    expect(markdown).toContain("**pnpm**\n\npnpm install");
    expect(markdown).toContain("Before");
    expect(markdown).toContain("After");
  });

  it("keeps anchor IDs and safe link destinations available without exposing executable URLs", () => {
    const { markdown, warnings } = projectMdx(
      [
        '<a id="provided" />',
        "",
        'Before <a id="inline" href="./Index.mdx#setup">setup</a> and [after](./after.md).',
        "",
        '<a href="javascript:runCode()">Unsafe</a> <a href={computePath()}>Dynamic</a>'
      ].join("\n"),
      "anchors.mdx"
    );
    const parsed = parseMarkdown(markdown);
    expect(parsed.htmlAnchors.map((anchor) => anchor.id)).toEqual(["provided", "inline"]);
    expect(parsed.markdownLinks).toEqual([
      { text: "setup", href: "./Index.mdx#setup" },
      { text: "after", href: "./after.md" }
    ]);
    const range = parsed.semanticLinks[0]?.destinationRange;
    expect(range && parsed.content.slice(range.start, range.end)).toBe("./Index.mdx#setup");
    expect(markdown).toContain("Unsafe Dynamic");
    expect(markdown).not.toMatch(/javascript:|computePath/);
    expect(warnings).toEqual(["An anchor destination could not be preserved."]);
  });

  it("leaves expressions, attributes, and empty widgets inert and warns without revealing code", () => {
    const input = [
      'import "./does-not-exist.js";',
      "",
      "Before {(() => { throw new Error('never-executed'); })()} after.",
      "",
      "{/* scheduled review */}",
      "",
      "<Tabs>",
      "<TabItem label={readDynamicLabel()}>",
      "First body.",
      "</TabItem>",
      '<TabItem label={readDynamicLabel()} value="literal">',
      "Second body.",
      "</TabItem>",
      "</Tabs>",
      "",
      "<Widget value={loadPrivateValue()} />",
      "",
      '<Unknown data="hidden prop">Static <span>content</span>.</Unknown>'
    ].join("\n");
    const { markdown, warnings } = projectMdx(input, "dynamic.mdx");
    expect(markdown).toContain("Before [MDX content unavailable] after.");
    expect(markdown).toContain("**Option 1**\n\nFirst body.");
    expect(markdown).toContain("**literal**\n\nSecond body.");
    expect(markdown).toContain("Static <span>content</span>.");
    expect(markdown).not.toMatch(
      /never-executed|loadPrivateValue|readDynamicLabel|scheduled review|hidden prop|<Widget/
    );
    expect(warnings).toEqual([
      "A dynamic MDX expression could not be resolved.",
      "A tab label could not be resolved.",
      "A component’s visible output could not be resolved.",
      "Only the static children of an unrecognized component were preserved."
    ]);
  });

  it("keeps multiline literal HTML code from becoming Markdown hints", () => {
    const projected = projectMdx(
      [
        "<pre>",
        "[[Example]] #demo [fake](./ghost.md)",
        fence + "js",
        "const x = 1;",
        fence,
        "</pre>",
        "",
        "<code>",
        "[[Hidden]] #also-hidden",
        "</code>",
        "",
        "See [real](./real.md)."
      ].join("\n"),
      "literal.mdx"
    );
    const parsed = parseMarkdown(projected.markdown);
    const code = allNodes(parseMarkdownTree(projected.markdown)).filter(
      (node) => node.type === "code"
    );
    expect(code[0]?.value).toContain("[[Example]] #demo [fake](./ghost.md)");
    expect(code[0]?.value).toContain(fence + "js");
    expect(code[1]?.value).toBe("[[Hidden]] #also-hidden");
    expect(parsed.markdownLinks).toEqual([{ text: "real", href: "./real.md" }]);
    expect(parsed.semanticLinks).toHaveLength(1);
    expect(parsed.inlineTags).toEqual([]);
  });

  it("shows computed callout severity and titles as unavailable", () => {
    const { markdown, warnings } = projectMdx(
      [
        '<Aside type={critical ? "danger" : "caution"} title={details()}>',
        "Delete existing records.",
        "</Aside>",
        "<Steps>",
        "<Step title={details()}>Run the job.</Step>",
        "</Steps>"
      ].join("\n"),
      "computed.mdx"
    );
    expect(markdown).toContain("**Callout**\n\nDelete existing records.");
    expect(markdown).toContain("1. Run the job.");
    expect(markdown).not.toMatch(/Note|critical|details/);
    expect(warnings).toEqual([
      "A component title could not be resolved.",
      "A callout severity could not be resolved."
    ]);
  });

  it("reports malformed MDX with the original source location", () => {
    expect(() => projectMdx("# Title\r\n\r\n<Widget>\r\n</Other>", "docs/broken.mdx")).toThrow(
      /docs\/broken\.mdx:4:\d+/
    );
  });
});
