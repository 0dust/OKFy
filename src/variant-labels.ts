interface LabelSpan {
  label: string;
  start: number;
  end: number;
}

const wordStart = /^[\p{L}\p{N}\p{M}_+#]/u;
const wordEnd = /[\p{L}\p{N}\p{M}_+#]$/u;

function normalize(text: string): string {
  return text.normalize("NFC").toLowerCase().trim().replace(/\s+/gu, " ");
}

function length(span: LabelSpan): number {
  return span.end - span.start;
}

export function matchingLabels(labels: string[], query: string): Set<string> {
  const text = normalize(query);
  const spans: LabelSpan[] = [];
  for (const label of labels) {
    const needle = normalize(label);
    if (!needle) continue;
    for (let start = text.indexOf(needle); start !== -1; start = text.indexOf(needle, start + 1)) {
      const end = start + needle.length;
      if (!wordEnd.test(text.slice(0, start)) && !wordStart.test(text.slice(end))) {
        spans.push({ label, start, end });
      }
    }
  }

  const accepted: LabelSpan[] = [];
  for (const span of spans.sort((first, second) => length(second) - length(first))) {
    if (
      !accepted.some(
        (other) => length(other) > length(span) && other.start < span.end && span.start < other.end
      )
    ) {
      accepted.push(span);
    }
  }
  return new Set(accepted.map(({ label }) => label));
}
