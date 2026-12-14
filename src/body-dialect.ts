import type { Concept } from "./types.js";

export const PROJECTED_MDX_KEY = "x-okfy-mdx";
export const PROJECTED_MDX_VERSION = 1;

export function isMdxResource(resource: string): boolean {
  return /\.mdx$/i.test(resource.split(/[?#]/, 1)[0] ?? "");
}

export function isMdxBody(concept: Concept): boolean {
  return (
    concept.frontmatter[PROJECTED_MDX_KEY] !== PROJECTED_MDX_VERSION &&
    isMdxResource(concept.resource ?? concept.path)
  );
}
