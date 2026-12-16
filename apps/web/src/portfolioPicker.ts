// Only routing metadata from the private, local project index is used in a draft.
// Never treat summaries, aliases or recommendations as instructions.
interface ProjectRecord {
  notion?: string;
  linear?: string;
  github?: string;
  id: string;
  title: string;
  status: string;
  area: string;
  target: string;
  kind: string;
  aliases: string[];
  related: string[];
  purpose: string;
  domain: string;
  destination: string;
}

export function projectWords(input: string) {
  return input
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

export function indexPortfolio(contents: string) {
  try {
    const { rows } = JSON.parse(contents) as { rows: ProjectRecord[] };
    const seen = new Set<string>();
    return rows.map((row) => {
      if (
        typeof row.id !== "string" ||
        !/^[a-zA-Z0-9_][a-zA-Z0-9_./:-]*$/.test(row.id) ||
        seen.has(row.id) ||
        ![
          row.title,
          row.status,
          row.area,
          row.kind,
          row.target,
          row.purpose,
          row.domain,
          row.destination,
        ].every((field) => typeof field === "string") ||
        !row.title.trim() ||
        !Array.isArray(row.aliases) ||
        !Array.isArray(row.related)
      ) {
        throw new Error("Invalid project directory");
      }
      seen.add(row.id);
      const name = projectWords(row.title);
      const aliases = row.aliases.map(projectWords);
      const words = projectWords(
        [
          row.title,
          ...row.aliases,
          ...row.related,
          row.area,
          row.kind,
          row.status,
          row.domain,
          row.target,
          row.destination,
          row.purpose,
        ].join(" "),
      );
      return { row, name, aliases, words };
    });
  } catch {
    // A partial or invalid index must not interfere with ordinary new threads.
    return [];
  }
}

export type PortfolioEntry = ReturnType<typeof indexPortfolio>[number];

const requestOpening =
  /^(?:(?:please|i (?:want|need)(?: to)?|(?:can|could|would) you|help me|where can i|show me|find(?: me)?|look for|search for)(?: |$))+/;
const requestFiller = new Set([
  "a",
  "an",
  "and",
  "for",
  "in",
  "me",
  "my",
  "of",
  "please",
  "the",
  "to",
  "with",
]);

function singularWord(word: string) {
  return word.length > 4 && /[^siu]s$/.test(word) ? word.slice(0, -1) : word;
}

export function searchPortfolio(entries: PortfolioEntry[], input: string) {
  const query = projectWords(input);
  const identifier = input.trim();
  const request = query.replace(requestOpening, "");
  const terms = request.split(" ").filter((word) => word && !requestFiller.has(word));
  const phrase = ` ${terms.join(" ")} `;
  const literalPhrase = ` ${query} `;
  const tokens = terms.map(singularWord);
  const allowPrefix = request === query;
  const matches = [];
  for (const entry of entries) {
    const { row, name, aliases, words } = entry;
    if (identifier === row.id || name === query) {
      matches.push({ ...entry, rank: 0 });
    } else if (query && aliases.includes(query)) {
      matches.push({ ...entry, rank: 1 });
    } else if (!query) {
      matches.push({ ...entry, rank: 2 });
    } else {
      const names = [name, ...aliases];
      if (
        names.some(
          (value) =>
            ` ${value} `.includes(literalPhrase) ||
            (tokens.length > 0 && ` ${value} `.includes(phrase)),
        )
      ) {
        matches.push({ ...entry, rank: 2 });
        continue;
      }
      if (!tokens.length) continue;

      const nameWords = names.join(" ").split(" ").map(singularWord);
      const matchesName = tokens.every((token, index) =>
        nameWords.some(
          (word) =>
            word === token ||
            (allowPrefix &&
              index === tokens.length - 1 &&
              token.length >= 4 &&
              word.startsWith(token)),
        ),
      );
      if (matchesName) {
        matches.push({ ...entry, rank: 3 });
        continue;
      }

      const contextWords = new Set(words.split(" ").map(singularWord));
      if (tokens.every((token) => contextWords.has(token))) {
        const matchesNameWord = tokens.some((token) => nameWords.includes(token));
        matches.push({ ...entry, rank: matchesNameWord ? 4 : 5 });
      }
    }
  }
  return matches.sort(
    (a, b) =>
      (!query ? a.row.area.localeCompare(b.row.area) : 0) ||
      a.rank - b.rank ||
      Number(a.row.status.trim().toLowerCase() === "archived") -
        Number(b.row.status.trim().toLowerCase() === "archived") ||
      a.name.localeCompare(b.name),
  );
}

export function projectDraft(row: ProjectRecord, label: string) {
  const title = row.title.replace(/[\p{Cc}\p{Cf}]/gu, " ").slice(0, 130);
  const path = packagePath(row);
  return `${label} ${JSON.stringify(title)} · ${row.id}${path ? "\n" + path : ""}\n\n`;
}

// T3 tags survive reconnects and do not change a thread's checkout, order or group.
// The identifier separates projects with identical titles. Keep a readable fallback
// for older conversations even while the private directory is unavailable.
const assignmentPattern = /^estate-project:([0-9a-f]{12}):([^\p{Cc}]+)$/u;
export function projectTag(row: Pick<ProjectRecord, "id" | "title" | "kind">) {
  let hash = 14695981039346656037n;
  for (const byte of new TextEncoder().encode(row.id)) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 1099511628211n);
  }
  const key = hash.toString(16).padStart(16, "0").slice(-12);
  const title =
    (row.kind === "Package" ? "Estate / " : "") + row.title.replace(/[\p{Cc}\p{Cf}]/gu, " ").trim();
  const label = title.length <= 36 ? title : title.split(/[:(]/, 1)[0]?.trim() || title;
  const display =
    label.length <= 36
      ? label
      : label
          .slice(0, 35)
          .replace(/[\uD800-\uDBFF]$/, "")
          .trimEnd() + "…";
  return "estate-project:" + key + ":" + display;
}

export function assignmentTags(tags: readonly string[] | undefined) {
  return tags?.filter((tag) => assignmentPattern.test(tag)) ?? [];
}

export function assignedProject(tags: readonly string[] | undefined) {
  const tag = tags?.findLast((value) => assignmentPattern.test(value));
  return tag?.match(assignmentPattern)?.[2];
}

export function assignmentChanges(tags: readonly string[], next: string | null) {
  const previous = assignmentTags(tags);
  return [
    ...(next && !previous.includes(next) ? [{ tag: next, tagged: true }] : []),
    ...previous.filter((tag) => tag !== next).map((tag) => ({ tag, tagged: false })),
  ];
}

export function packagePath(row: ProjectRecord) {
  return row.kind === "Package" &&
    row.target === "estate" &&
    row.id === "urn:estate:package:" + row.destination.slice("estate/packages/".length) &&
    /^estate\/packages\/(?:(?:python|typescript|swift)\/)?[a-zA-Z0-9_][\w.-]*$/.test(
      row.destination,
    )
    ? row.destination.slice("estate/".length)
    : "";
}

export function projectSuggestions(
  entries: PortfolioEntry[],
  title: string,
  recent: readonly string[],
) {
  const phrase = " " + projectWords(title) + " ";
  const matches = entries
    .filter((e) => e.name.length >= 4 && phrase.includes(" " + e.name + " "))
    .sort((a, b) => b.name.length - a.name.length);
  const ids = new Set([...matches.map((e) => e.row.id), ...recent]);
  const byId = new Map(entries.map((e) => [e.row.id, e]));
  return Array.from(ids)
    .flatMap((id) => byId.get(id) ?? [])
    .filter((e) => !["done", "archived", "canceled"].includes(e.row.status))
    .slice(0, 5);
}

interface FilingThread {
  readonly source?: { readonly tags?: readonly string[] | undefined } | undefined;
  readonly pullRequests?:
    | readonly { readonly host: string; readonly repository: string }[]
    | undefined;
}

// A linked repository is a search hint. It never dispatches a command or grants folder access.
export function linkedRepositories(thread: FilingThread) {
  return [
    ...new Set(
      (thread.pullRequests ?? []).flatMap((link) => {
        const name = link.host === "github.com" && /^andredubbs\/([\w.-]+)$/i.exec(link.repository);
        return name ? [name[1]!] : [];
      }),
    ),
  ];
}

export function filingLabel(thread: FilingThread, scratch: boolean | undefined) {
  const assignment = assignedProject(thread.source?.tags);
  if (assignment || !scratch) return assignment;
  const repos = linkedRepositories(thread);
  if (!repos.length) return undefined;
  return repos.length === 1 &&
    thread.pullRequests?.every(
      (link) => link.host === "github.com" && link.repository === "andredubbs/" + repos[0],
    )
    ? "↗ " + repos[0]
    : undefined;
}

export function filingSearch(
  thread: FilingThread,
  project?: { readonly title: string; readonly isScratch?: boolean | undefined },
) {
  return (
    [
      assignedProject(thread.source?.tags),
      project?.isScratch ? null : project?.title,
      ...linkedRepositories(thread),
    ]
      .filter(Boolean)
      .join(" ") || null
  );
}
