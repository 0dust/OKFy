import { createHash } from "node:crypto";
import { toString } from "mdast-util-to-string";
import { isMdxBody, PROJECTED_MDX_KEY, PROJECTED_MDX_VERSION } from "./body-dialect.js";
import { parseMarkdownTree, type AstNode as Node } from "./markdown-ast.js";
import type { Concept, SourceRange } from "./types.js";
import { matchingLabels } from "./variant-labels.js";

export type SectionSelector = { id: string; breadcrumb: string[] };
export type SectionRead = { body: string; breadcrumb: string[] };

type Selection = { snippet: string; section?: SectionSelector; choices?: string[] };

type Heading = { title: string; depth: number; parent?: Heading; branch?: Branch };
type Branch = { label: string; group: Group; range: SourceRange; parent?: Branch };
type Group = { branches: Branch[]; lead?: Block };
type Block = {
  unit: number;
  range: SourceRange;
  heading?: Heading;
  branch?: Branch;
  tokens: Token[];
  kind: string;
};
type Token = { text: string; offset: number };
type Passage = { heading?: Heading; branch?: Branch; blocks: number[] };
type Marker = { range: SourceRange; label?: string; endGroup?: true; startsListItem?: true };
type Evidence = { terms: Set<string>; anchor: number; overlap: number };

const LEAD_IN_LIMIT = 2500;

function tokens(text: string): Token[] {
  return Array.from(text.matchAll(/[\p{L}\p{N}]+/gu), ({ 0: word, index }) => ({
    text: word.toLowerCase(),
    offset: index
  }));
}

function matches(tokens: Token[], terms: Set<string>): Set<string> {
  return new Set(tokens.filter((token) => terms.has(token.text)).map((token) => token.text));
}

function chain<T>(leaf?: T, parent?: (node: T) => T | undefined): T[] {
  const result: T[] = [];
  for (let node = leaf; node; node = parent?.(node)) result.unshift(node);
  return result;
}

function blockText(node: Node): string {
  if (node.type === "code") return node.value ?? "";
  if (node.type === "table" || node.type === "tableRow") {
    return (node.children ?? []).map(blockText).join(" ");
  }
  return toString(node);
}

function nodeRange(node: Node): SourceRange | undefined {
  const start = node.position?.start?.offset;
  const end = node.position?.end?.offset;
  if (start !== undefined && end !== undefined) return { start, end };
}

function lineRange(source: string, range: SourceRange): SourceRange {
  const end = source.indexOf("\n", range.end);
  return {
    start: range.start === 0 ? 0 : source.lastIndexOf("\n", range.start - 1) + 1,
    end: end < 0 ? source.length : end + 1
  };
}

function marker(source: string, node: Node): Marker | undefined {
  if (node.type !== "html") return;
  const location = nodeRange(node);
  const value = node.value?.trim() ?? "";
  if (!location || !/^<!-- okfy:(?:variant\b|endvariant\b|endgroup\b)/.test(value)) return;
  const range = lineRange(source, location);
  const prefix = source.slice(range.start, location.start);
  const suffix = source.slice(location.end, range.end);
  const startsListItem = /^[ >\t]*(?:[-+*]|[0-9]{1,9}[.)])[ \t]+$/.test(prefix);
  if ((!startsListItem && !/^[ >\t]*$/.test(prefix)) || suffix.trim()) return;
  const boundary: Marker = startsListItem
    ? { range: { ...range, start: location.start }, startsListItem: true }
    : { range };
  if (value === "<!-- okfy:endgroup -->") return { ...boundary, endGroup: true };
  if (value === "<!-- okfy:endvariant -->") return boundary;
  const label = value.match(/^<!-- okfy:variant ((?:[0-9a-f]{2})+) -->$/)?.[1];
  if (!label) throw new Error("Malformed variant marker");
  const bytes = Buffer.from(label, "hex");
  const decoded = bytes.toString("utf8");
  if (!decoded.trim() || Buffer.from(decoded, "utf8").toString("hex") !== label) {
    throw new Error("Invalid variant label");
  }
  return { ...boundary, label: decoded };
}

class BlockMap {
  readonly blocks: Block[] = [];
  readonly units: SourceRange[] = [];
  readonly markers: SourceRange[] = [];
  readonly markupAfterListPrefix = new Set<number>();
  readonly branches: Branch[] = [];
  readonly passages: Passage[] = [];
  pageTitleUnit?: number;
  private heading?: Heading;

  constructor(
    private readonly source: string,
    root: Node[],
    private readonly projected: boolean,
    private readonly pageTitle?: string
  ) {
    for (const node of root) {
      const range = nodeRange(node);
      this.units.push(range ? lineRange(source, range) : { start: 0, end: 0 });
    }
    this.walk(root);

    const byHeading = new Map<Heading | undefined, Map<Branch | undefined, Passage>>();
    for (const [index, block] of this.blocks.entries()) {
      const byBranch = byHeading.get(block.heading) ?? new Map<Branch | undefined, Passage>();
      byHeading.set(block.heading, byBranch);
      let passage = byBranch.get(block.branch);
      if (!passage) {
        passage = { heading: block.heading, branch: block.branch, blocks: [] };
        byBranch.set(block.branch, passage);
        this.passages.push(passage);
      }
      passage.blocks.push(index);
    }
  }

  private walk(nodes: Node[], parent?: Branch, rootUnit?: number): void {
    const stack: Array<{ branch: Branch; heading?: Heading }> = [];
    let previousGroup: Group | undefined;
    for (const [index, node] of nodes.entries()) {
      const boundary = this.projected ? marker(this.source, node) : undefined;
      if (boundary) {
        this.markers.push(boundary.range);
        if (boundary.startsListItem) this.markupAfterListPrefix.add(boundary.range.start);
        if (boundary.endGroup) {
          previousGroup = undefined;
          continue;
        }
        if (boundary.label !== undefined) {
          const parentBranch = stack.at(-1)?.branch ?? parent;
          const previous = this.blocks.at(-1);
          const lead =
            previous &&
            previous.branch === parentBranch &&
            previous.heading === this.heading &&
            previous.kind === "paragraph"
              ? previous
              : undefined;
          const group = previousGroup ?? { branches: [], lead };
          const branch: Branch = {
            label: boundary.label,
            parent: parentBranch,
            group,
            range: { ...boundary.range }
          };
          stack.push({ branch, heading: this.heading });
          group.branches.push(branch);
          this.branches.push(branch);
          previousGroup = undefined;
        } else {
          const active = stack.pop();
          if (!active) throw new Error("Unpaired variant marker");
          active.branch.range.end = boundary.range.end;
          this.heading = active.heading;
          previousGroup = active.branch.group;
        }
        continue;
      }

      previousGroup = undefined;
      const branch = stack.at(-1)?.branch ?? parent;
      const unit = rootUnit ?? index;
      const range = nodeRange(node);
      if (!range) continue;
      if (node.type === "heading" && rootUnit === undefined) {
        const title = toString(node).trim();
        if (index === 0 && !branch && node.depth === 1 && title === this.pageTitle) {
          this.pageTitleUnit = unit;
          continue;
        }
        while (
          this.heading &&
          this.heading.depth >= (node.depth ?? 1) &&
          (!branch || this.heading.branch === branch)
        ) {
          this.heading = this.heading.parent;
        }
        this.heading = { title, depth: node.depth ?? 1, parent: this.heading, branch };
      }

      if (node.type === "list" || node.type === "listItem" || node.type === "blockquote") {
        this.walk(node.children ?? [], branch, unit);
      } else if (
        node.type !== "yaml" &&
        node.type !== "mdxjsEsm" &&
        node.type !== "mdxFlowExpression" &&
        node.type !== "html"
      ) {
        const raw = this.source.slice(range.start, range.end);
        const visible = blockText(node);
        this.blocks.push({
          unit,
          range,
          heading: this.heading,
          branch,
          tokens: tokens(visible || raw),
          kind: node.type
        });
      }
    }
    if (stack.length) throw new Error("Unclosed variant marker");
  }
}

function breadcrumb(passage: Passage): string[] {
  const headings = chain(passage.heading, (heading) => heading.parent);
  const branches = chain(passage.branch, (branch) => branch.parent);
  const trail: string[] = [];
  for (const heading of headings) {
    while (heading.branch && branches.includes(heading.branch) && branches.length) {
      const branch = branches.shift()!;
      trail.push(branch.label);
      if (branch === heading.branch) break;
    }
    trail.push(heading.title);
  }
  return [...trail, ...branches.map((branch) => branch.label)];
}

function includesBlock(passage: Passage, block: Block): boolean {
  for (let branch = passage.branch; block.branch !== branch; branch = branch?.parent) {
    if (!branch) return false;
  }
  if (block.heading === passage.heading) return true;
  // Include the shared lead-in before a heading introduced inside a variant.
  for (let heading = passage.heading; heading?.branch; heading = heading.parent) {
    if (heading.parent === block.heading) return true;
  }
  return false;
}

function blockEvidence(blocks: Block[], indices: number[], terms: Set<string>): Evidence {
  const seen = new Set<string>();
  let anchor = indices[0]!;
  let overlap = -1;
  for (const index of indices) {
    const hits = matches(blocks[index]!.tokens, terms);
    hits.forEach((term) => seen.add(term));
    if (
      hits.size > overlap ||
      (hits.size === overlap && blockPriority(blocks[index]!) > blockPriority(blocks[anchor]!))
    ) {
      anchor = index;
      overlap = hits.size;
    }
  }
  return { terms: seen, anchor, overlap };
}

function blockPriority(block: Block): number {
  if (block.kind === "code") return 2;
  return block.kind === "heading" ? 0 : 1;
}

function shortPreview(source: string, block: Block, terms: Set<string>): string {
  const text = source.slice(block.range.start, block.range.end).replace(/\s+/g, " ").trim();
  const hits = tokens(text).filter((token) => terms.has(token.text));
  const nearby = hits.find((token, index) => {
    const next = hits[index + 1];
    return next && token.text !== next.text && next.offset - token.offset < 130;
  });
  const word = nearby ?? hits[0];
  const start = Math.max(0, (word?.offset ?? 0) - 72);
  return text.slice(start, start + 240);
}

export class SectionIndex {
  private readonly map: BlockMap;
  private readonly revision: string;

  private constructor(
    private readonly concept: Concept,
    map: BlockMap
  ) {
    this.map = map;
    this.revision = createHash("sha256")
      .update(
        JSON.stringify([
          concept.id,
          concept.path,
          concept.resource,
          concept.title,
          concept.body,
          concept.frontmatter[PROJECTED_MDX_KEY]
        ])
      )
      .digest("hex");
  }

  static create(concept: Concept): SectionIndex | undefined {
    try {
      const source = concept.body;
      const projected = concept.frontmatter[PROJECTED_MDX_KEY] === PROJECTED_MDX_VERSION;
      const tree = parseMarkdownTree(source, isMdxBody(concept));
      return new SectionIndex(
        concept,
        new BlockMap(source, tree.children ?? [], projected, concept.title)
      );
    } catch {
      // Unparseable Markdown and invalid marker pairs remain available as concept reads.
    }
  }

  select(query: string, terms: Set<string>, source?: string): Selection | undefined {
    if (!terms.size) return;
    const groups = new Map<Group, Set<string>>();
    const pageTerms = matches(tokens(this.concept.title ?? ""), terms);
    const candidates = this.map.passages
      .map((passage, index) => {
        const branches = chain(passage.branch, (branch) => branch.parent);
        for (const { group } of branches) {
          if (!groups.has(group)) {
            groups.set(
              group,
              matchingLabels(
                group.branches.map(({ label }) => label),
                query
              )
            );
          }
        }
        const named = branches.filter(({ group, label }) => groups.get(group)?.has(label)).length;
        const operation = matches(tokens(passage.heading?.title ?? ""), terms);
        const context = matches(
          chain(passage.heading, (heading) => heading.parent).flatMap((heading) =>
            tokens(heading.title)
          ),
          terms
        );
        for (const { group } of branches) {
          if (group.lead) matches(group.lead.tokens, terms).forEach((word) => context.add(word));
        }
        const evidence = blockEvidence(this.map.blocks, passage.blocks, terms);
        const local = new Set([
          ...evidence.terms,
          ...context,
          ...branches.flatMap(({ label }) => [...matches(tokens(label), terms)])
        ]);
        return { passage, index, evidence, branches, named, local, context, operation };
      })
      .filter((row) => row.local.size > 0);

    const relevant = candidates.filter((row) => row.branches.length);
    const operation = new Set(relevant.flatMap((row) => [...row.operation]));
    const named = relevant.filter((row) => row.named);
    const signal = (row: (typeof candidates)[number]) =>
      [...row.local].filter((word) => !row.named || !pageTerms.has(word) || row.context.has(word))
        .length;
    const signalTerms = named.length
      ? new Set([...terms].filter((word) => !pageTerms.has(word)))
      : terms;
    const hasExample = (row: (typeof candidates)[number]) =>
      Number(row.passage.blocks.some((index) => this.map.blocks[index]!.kind === "code"));
    // A named branch in another operation cannot answer a request for this one.
    const compatible = named.length
      ? named.filter((row) => [...operation].every((word) => row.local.has(word)))
      : candidates;
    const ranked = compatible.length ? compatible : named;
    ranked.sort(
      (first, second) =>
        second.named - first.named ||
        signal(second) - signal(first) ||
        hasExample(second) - hasExample(first) ||
        (named.length ? 0 : second.evidence.overlap - first.evidence.overlap) ||
        first.index - second.index
    );
    const winner = ranked[0];
    if (!winner) return;

    const options = (group: Group) => ({
      choices: group.branches.map(({ label }) => label),
      snippet: this.sharedPreview(winner.passage, terms)
    });

    for (const branch of winner.branches) {
      const group = branch.group;
      const requested = groups.get(group)!;
      const siblings = relevant.filter((row) =>
        row.branches.some((item) => item.group === group && item !== branch)
      );
      const neighboring = relevant.filter(
        (row) =>
          row.passage.heading === winner.passage.heading &&
          row.branches.some((item) => item !== branch && item.parent === branch.parent)
      );
      const contradiction = [...siblings, ...neighboring].some((row) =>
        [...row.evidence.terms].some((word) => !winner.local.has(word))
      );
      const tiedSibling = siblings.some(
        (row) => row.local.size >= winner.local.size && row.named >= winner.named
      );
      if (
        requested.size > 1 ||
        (!requested.size && tiedSibling) ||
        (group.branches.filter(({ label }) => requested.has(label)).length > 1 && tiedSibling)
      ) {
        return options(group);
      }
      if (requested.size > 0 && contradiction) {
        return { snippet: this.sharedPreview(winner.passage, terms) };
      }
    }

    if (!compatible.length) return { snippet: this.sharedPreview(winner.passage, terms) };

    const tiedChild = relevant.find((row) => {
      // Shared evidence at the parent cannot select one of its nested alternatives.
      const next = row.branches[winner.branches.length];
      return (
        next &&
        next.parent === winner.passage.branch &&
        next.group.branches.length > 1 &&
        row.local.size === winner.local.size &&
        (row.passage.heading === winner.passage.heading || winner.passage.branch)
      );
    });
    if (tiedChild) return options(tiedChild.branches[winner.branches.length]!.group);

    const { passage } = winner;
    const evidence = winner.named
      ? blockEvidence(this.map.blocks, passage.blocks, signalTerms)
      : winner.evidence;
    const anchor = this.previewAnchor(passage, evidence.anchor);
    return {
      snippet: shortPreview(this.concept.body, this.map.blocks[anchor]!, terms),
      section: { id: this.selector(winner.index, anchor, source), breadcrumb: breadcrumb(passage) }
    };
  }

  private previewAnchor(passage: Passage, evidence: number): number {
    const anchor = this.map.blocks[evidence]!;
    if (anchor.kind === "code") return evidence;

    let best = evidence;
    let bestDistance = 901;
    for (const index of passage.blocks) {
      const block = this.map.blocks[index]!;
      if (block.kind !== "code") continue;
      const distance =
        index > evidence
          ? block.range.start - anchor.range.end
          : anchor.range.start - block.range.end;
      if (distance < bestDistance) {
        best = index;
        bestDistance = distance;
      }
    }
    return best;
  }

  private sharedPreview(passage: Passage, terms: Set<string>): string {
    const shared = this.map.blocks.find(
      (block) => !block.branch && block.heading === passage.heading
    );
    return shared ? shortPreview(this.concept.body, shared, terms) : (passage.heading?.title ?? "");
  }

  read(id: string, source?: string): SectionRead | undefined {
    if (!/^[0-9a-f]{80}$/.test(id)) return;
    const index = Number.parseInt(id.slice(0, 8), 16);
    const anchor = Number.parseInt(id.slice(8, 16), 16);
    const passage = this.map.passages[index];
    if (!passage?.blocks.includes(anchor) || id !== this.selector(index, anchor, source)) return;
    const selected = this.map.blocks[anchor]!;
    const units = [
      ...new Set(
        this.map.blocks.filter((block) => includesBlock(passage, block)).map((block) => block.unit)
      )
    ];
    const first = units.findIndex(
      (unit) =>
        unit === selected.unit ||
        this.map.units[selected.unit]!.start - this.map.units[unit]!.start <= LEAD_IN_LIMIT
    );
    const included = units.slice(first);
    if (this.map.pageTitleUnit !== undefined && included[0] === this.map.pageTitleUnit + 1)
      included.unshift(this.map.pageTitleUnit);
    const body = this.render(included, passage);
    return { body, breadcrumb: breadcrumb(passage) };
  }

  private selector(index: number, anchor: number, source?: string): string {
    const position = index.toString(16).padStart(8, "0") + anchor.toString(16).padStart(8, "0");
    return (
      position +
      createHash("sha256")
        .update(JSON.stringify(["1", this.revision, source, position]))
        .digest("hex")
    );
  }

  private render(units: number[], passage: Passage): string {
    const path = new Set(chain(passage.branch, (branch) => branch.parent));
    const omitted = [
      ...this.map.markers,
      ...this.map.branches.filter((branch) => !path.has(branch)).map(({ range }) => range)
    ].sort((first, second) => first.start - second.start);
    const source = this.concept.body;
    let previousUnit = -1;
    let previousEnd = 0;
    let result = "";
    let afterListPrefix = false;
    function append(fragment: string): void {
      if (afterListPrefix) {
        // With the marker removed, the first visible continuation must stay in its list item.
        fragment = fragment.replace(/^(?:[ \t>]*\r?\n)+/, "");
        if (!fragment.trim()) return;
        fragment = "\n" + fragment;
        afterListPrefix = false;
      }
      result += fragment;
    }

    for (const unit of units) {
      const { start, end } = this.map.units[unit]!;
      if (previousUnit !== -1) {
        const gap = source.slice(previousEnd, start);
        append(gap.trim() ? "\n" : gap);
      }
      let cursor = start;
      for (const cut of omitted) {
        if (cut.end <= cursor) continue;
        if (cut.start >= end) break;
        if (cut.start > cursor) append(source.slice(cursor, cut.start));
        if (this.map.markupAfterListPrefix.has(cut.start)) afterListPrefix = true;
        cursor = Math.max(cursor, cut.end);
      }
      if (cursor < end) append(source.slice(cursor, end));
      previousUnit = unit;
      previousEnd = end;
    }
    return result.replace(/^(?:[ \t]*\r?\n)+|(?:\r?\n[ \t]*)+$/g, "");
  }
}
