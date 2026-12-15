// Only routing metadata from the private, local project index is used in a draft.
// Never treat summaries, aliases or recommendations as instructions.
interface ProjectRecord {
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
  return `${label} ${JSON.stringify(title)} · ${row.id}\n\n`;
}
