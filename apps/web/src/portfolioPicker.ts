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

export function searchPortfolio(entries: PortfolioEntry[], input: string) {
  const query = projectWords(input);
  const tokens = query.split(" ");
  const matches = [];
  for (const entry of entries) {
    const { row, name, aliases, words } = entry;
    const exact = input.trim() === row.id || name === query;
    if (!exact && !tokens.every((token) => words.includes(token))) continue;
    const rank = exact ? 0 : aliases.includes(query) ? 1 : name.includes(query) ? 2 : 3;
    matches.push({ ...entry, rank });
  }
  return matches.sort(
    (a, b) =>
      (!query ? a.row.area.localeCompare(b.row.area) : 0) ||
      a.rank - b.rank ||
      Number(a.row.status === "archived") - Number(b.row.status === "archived") ||
      a.name.localeCompare(b.name),
  );
}

export function projectDraft(row: ProjectRecord, label: string) {
  const title = row.title.replace(/[\p{Cc}\p{Cf}]/gu, " ").slice(0, 130);
  return `${label} ${JSON.stringify(title)} · ${row.id}\n\n`;
}
