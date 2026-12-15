import { parseMarkdownTree, type AstNode } from "./markdown-ast.js";

const DYNAMIC_OUTPUT = "[MDX content unavailable]";
const LITERAL_HTML = new Set([
  "b",
  "code",
  "div",
  "em",
  "i",
  "kbd",
  "mark",
  "pre",
  "samp",
  "span",
  "strong",
  "sub",
  "sup"
]);
const FLOW_LITERAL_HTML = new Set(["code", "kbd", "pre", "samp"]);
const BLOCK_COMPONENTS = new Set([
  "AppOnly",
  "CodeGroup",
  "PagesOnly",
  "Step",
  "Steps",
  "Tab",
  "TabItem",
  "Tabs"
]);
const CALLOUTS = new Map([
  ["aside", "Note"],
  ["callout", "Note"],
  ["caution", "Caution"],
  ["danger", "Danger"],
  ["info", "Info"],
  ["note", "Note"],
  ["tip", "Tip"],
  ["warning", "Warning"]
]);

type Projection = {
  markdown: string;
  warnings: string[];
};

function literalAttribute(node: AstNode, name: string): string | undefined {
  const value = node.attributes?.find(
    (attribute) => attribute.type === "mdxJsxAttribute" && attribute.name === name
  )?.value;
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim() || undefined : undefined;
}

function dynamicAttribute(node: AstNode, name: string): boolean {
  return (
    node.attributes?.some(
      (attribute) =>
        attribute.type === "mdxJsxExpressionAttribute" ||
        (attribute.name === name && typeof attribute.value !== "string")
    ) ?? false
  );
}

function literalCodeBlock(body: string): string {
  const length = [...body.matchAll(/\x60+/g)].reduce(
    (longest, run) => Math.max(longest, run[0].length + 1),
    3
  );
  const fence = String.fromCharCode(96).repeat(length);
  return [fence, body, fence].join("\n");
}

function escapeMarkdown(text: string): string {
  return text.replace(/[!-/:-@[-\x60{-~]/g, "\\$&");
}

function bold(label: string): string {
  return "**" + escapeMarkdown(label) + "**";
}

function safeLinkTarget(href: string): boolean {
  const scheme = /^[a-z][a-z0-9+.-]*:/i.exec(href)?.[0].toLowerCase();
  const supported = !scheme || ["http:", "https:", "mailto:", "tel:"].includes(scheme);
  return supported && !/[<>\\\p{Cc}]/u.test(href);
}

function variant(label: string, body: string): string {
  const hex = Buffer.from(label, "utf8").toString("hex");
  return ["<!-- okfy:variant " + hex + " -->", bold(label), body, "<!-- okfy:endvariant -->"]
    .filter(Boolean)
    .join("\n\n");
}

function codeLabel(node: AstNode): string | undefined {
  const meta = node.meta?.trim() ?? "";
  const titled = /(?:^|\s)(?:title=)?(?:"([^"]+)"|'([^']+)')|(?:^|\s)title=([^\s}]+)/.exec(meta);
  return titled?.slice(1).find(Boolean)?.trim() || node.lang || undefined;
}

function numberedStep(ordinal: number, body: string, title?: string): string {
  const prefix = ordinal + ". ";
  const content = [title ? bold(title) : "", body].filter(Boolean).join("\n\n");
  return prefix + content.replace(/\n(?=[^\n])/g, "\n" + " ".repeat(prefix.length));
}

function startOf(node: AstNode): number {
  return node.position?.start?.offset ?? 0;
}

function endOf(node: AstNode): number {
  return node.position?.end?.offset ?? 0;
}

function isFlow(node: AstNode): boolean {
  return node.type === "mdxJsxFlowElement" || node.type === "mdxFlowExpression";
}

class Projector {
  readonly warnings = new Set<string>();

  constructor(private readonly source: string) {}

  // The first line of a source slice loses its container prefix at the AST offset.
  // Subsequent lines carry it, including quote and ordered-list continuation syntax.
  private continuationPrefix(node: AstNode): string {
    const start = startOf(node);
    const lineStart = start === 0 ? 0 : this.source.lastIndexOf("\n", start - 1) + 1;
    const prefix = this.source.slice(lineStart, start);
    if (!/^(?:[ \t>]|(?:[-+*]|\d+[.)])[ \t]+)*$/.test(prefix)) return "";
    return prefix.replace(/[^ \t>]/g, " ");
  }

  private unindent(node: AstNode, markdown: string): string {
    const prefix = this.continuationPrefix(node);
    if (!prefix) return markdown;
    if (/^ +$/.test(prefix)) {
      return markdown.replace(new RegExp("\\n {1," + prefix.length + "}", "g"), "\n");
    }
    const lines = markdown.split("\n");
    return lines
      .map((line, index) =>
        index > 0 && line.startsWith(prefix) ? line.slice(prefix.length) : line
      )
      .join("\n");
  }

  private original(node: AstNode): string {
    return this.source.slice(startOf(node), endOf(node));
  }

  private block(node: AstNode): string {
    if (node.type === "code") {
      // The parser has already removed the opening fence's indentation from the payload.
      const raw = this.original(node);
      const firstLine = raw.split("\n", 1)[0] ?? "";
      const fence = /^(\x60{3,}|~{3,})/.exec(firstLine)?.[0];
      if (fence) return [firstLine, node.value ?? "", fence].join("\n");
    }
    return node.type.startsWith("mdx")
      ? this.renderMdx(node)
      : this.unindent(node, this.renderSource(node));
  }

  private blocks(nodes: readonly AstNode[]): string {
    return nodes
      .map((node) => this.block(node))
      .filter((body) => body.trim())
      .join("\n\n");
  }

  private inline(nodes: readonly AstNode[]): string {
    if (!nodes.length) return "";
    return this.renderSource({
      type: "inlineFragment",
      children: [...nodes],
      position: { start: nodes[0]?.position?.start, end: nodes.at(-1)?.position?.end }
    });
  }

  private label(node: AstNode, ordinal: number): string {
    const label =
      node.name === "Tab"
        ? (literalAttribute(node, "title") ??
          literalAttribute(node, "label") ??
          literalAttribute(node, "value"))
        : (literalAttribute(node, "label") ??
          literalAttribute(node, "value") ??
          literalAttribute(node, "title"));
    if (label) return label;
    this.warnings.add("A tab label could not be resolved.");
    return "Option " + ordinal;
  }

  private group(
    nodes: readonly AstNode[],
    isEntry: (node: AstNode) => boolean,
    renderEntry: (node: AstNode, ordinal: number) => string,
    endGroup = false
  ): string {
    let ordinal = 0;
    // JSX written on a single line is phrasing content, even inside a block component.
    const entries = nodes.flatMap((node) =>
      node.type === "paragraph" && node.children?.some(isEntry) ? node.children : [node]
    );
    const blocks = entries
      .map((node) => (isEntry(node) ? renderEntry(node, ++ordinal) : this.block(node)))
      .filter((body) => body.trim());
    if (endGroup && ordinal > 0) blocks.push("<!-- okfy:endgroup -->");
    return blocks.join("\n\n") || this.missingComponent();
  }

  private title(node: AstNode): string | undefined {
    const title = literalAttribute(node, "title");
    if (!title && dynamicAttribute(node, "title")) {
      this.warnings.add("A component title could not be resolved.");
    }
    return title;
  }

  private step(node: AstNode, ordinal: number): string {
    const title = this.title(node);
    const body = this.componentBody(node);
    if (!title && node.children?.[0]?.type === "list") return body;
    return numberedStep(ordinal, body || (!title ? this.missingComponent() : ""), title);
  }

  private componentBody(node: AstNode): string {
    return isFlow(node) ? this.blocks(node.children ?? []) : this.inline(node.children ?? []);
  }

  private missingComponent(): string {
    this.warnings.add("A component’s visible output could not be resolved.");
    return DYNAMIC_OUTPUT;
  }

  private renderElement(node: AstNode): string {
    const children = node.children ?? [];
    if (node.name === "Tabs") {
      return this.group(
        children,
        (child) => child.name === "Tab" || child.name === "TabItem",
        (child, ordinal) =>
          variant(this.label(child, ordinal), this.componentBody(child) || this.missingComponent()),
        true
      );
    }
    if (node.name === "CodeGroup") {
      return this.group(
        children,
        (child) => child.type === "code",
        (child, ordinal) => variant(codeLabel(child) ?? "Example " + ordinal, this.block(child)),
        true
      );
    }
    if (node.name === "Steps") {
      return this.group(
        children,
        (child) => child.name === "Step",
        (child, ordinal) => this.step(child, ordinal)
      );
    }

    if (node.name === "Step") return this.step(node, 1);
    const body = this.componentBody(node);
    if (node.name === "Tab" || node.name === "TabItem") {
      return variant(this.label(node, 1), body || this.missingComponent());
    }
    if (node.name === "AppOnly" || node.name === "PagesOnly") {
      return variant(
        node.name === "AppOnly" ? "App Router" : "Pages Router",
        body || this.missingComponent()
      );
    }
    if (!node.name) return body;
    if (node.name === "a") {
      const id = literalAttribute(node, "id");
      const href = literalAttribute(node, "href");
      const anchor = id && /^[A-Za-z0-9-]+$/.test(id) ? '<a id="' + id + '"></a>' : "";
      let label = body;
      if (href && safeLinkTarget(href)) {
        label =
          "[" +
          (body.replace(/(?<!\\)(?:\[|\])/g, "\\$&") || escapeMarkdown(href)) +
          "](<" +
          href +
          ">)";
      } else if (href || dynamicAttribute(node, "href")) {
        this.warnings.add("An anchor destination could not be preserved.");
      }
      return [anchor, label].filter(Boolean).join(isFlow(node) ? "\n\n" : "");
    }
    if (node.name === "br") return isFlow(node) ? "<br>" : "\\\n";
    const defaultSeverity = CALLOUTS.get(node.name.toLowerCase());
    if (defaultSeverity) {
      const severity = literalAttribute(node, "type") ?? literalAttribute(node, "severity");
      const title = this.title(node);
      const unresolved =
        !severity && (dynamicAttribute(node, "type") || dynamicAttribute(node, "severity"));
      if (unresolved) this.warnings.add("A callout severity could not be resolved.");
      const label = severity
        ? severity.charAt(0).toUpperCase() + severity.slice(1)
        : unresolved
          ? "Callout"
          : defaultSeverity;
      return [bold([label, title].filter(Boolean).join(" — ")), body]
        .filter(Boolean)
        .join(isFlow(node) ? "\n\n" : " ");
    }
    if (isFlow(node) && FLOW_LITERAL_HTML.has(node.name)) return literalCodeBlock(body);
    if (!isFlow(node) && LITERAL_HTML.has(node.name)) {
      return "<" + node.name + ">" + body + "</" + node.name + ">";
    }
    if (!body) return this.missingComponent();
    if (node.attributes?.length) {
      this.warnings.add("Only the static children of an unrecognized component were preserved.");
    }
    return body;
  }

  private renderMdx(node: AstNode): string {
    if (node.type === "mdxjsEsm") return "";
    if (node.type === "mdxTextExpression" || node.type === "mdxFlowExpression") {
      if (node.data?.estree?.body?.length === 0) return "";
      this.warnings.add("A dynamic MDX expression could not be resolved.");
      return DYNAMIC_OUTPUT;
    }
    return this.renderElement(node);
  }

  renderSource(node: AstNode): string {
    const stack: Array<{ node: AstNode; paragraph?: AstNode }> = (node.children ?? [])
      .map((child) => ({ node: child }))
      .reverse();
    const segments: string[] = [];
    let cursor = startOf(node);
    while (stack.length > 0) {
      const { node: child, paragraph } = stack.pop()!;
      if (!child.type.startsWith("mdx")) {
        for (let index = (child.children?.length ?? 0) - 1; index >= 0; index -= 1) {
          stack.push({
            node: child.children![index]!,
            paragraph: child.type === "paragraph" ? child : paragraph
          });
        }
        continue;
      }
      segments.push(this.source.slice(cursor, startOf(child)));
      const rendered = this.renderMdx(child);
      const blockElement = child.name && BLOCK_COMPONENTS.has(child.name);
      if (rendered && (isFlow(child) || blockElement)) {
        const prefix = this.continuationPrefix(paragraph ?? child);
        const boundary = isFlow(child) ? "\n" : "\n\n";
        segments.push((boundary + rendered + boundary).replace(/\n/g, "\n" + prefix));
      } else {
        segments.push(rendered);
      }
      cursor = endOf(child);
    }
    segments.push(this.source.slice(cursor, endOf(node)));
    return segments.join("");
  }
}

export function projectMdx(markdown: string, sourcePath: string): Projection {
  const source = markdown.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  let tree: AstNode;
  try {
    tree = parseMarkdownTree(source, true);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    const location =
      "line" in error && "column" in error ? ":" + error.line + ":" + error.column : "";
    throw new Error(sourcePath + location + " " + error.message, { cause: error });
  }
  const projector = new Projector(source);
  return { markdown: projector.renderSource(tree), warnings: [...projector.warnings] };
}
