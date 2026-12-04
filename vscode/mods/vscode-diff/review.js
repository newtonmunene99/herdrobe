// Shared module lib/review.js: every mod that imports it carries an identical copy, so change all
// copies together (in the source home, edit lib/review.js and sync-lib.sh copies it on save).
// Review notes on a diff, and the messages sent to an agent about them. Pure; tests in
// lib/review.test.js.
//
// A note is { id, path, kind, hash?, short?, side, first, last, code, text }: `path`, `kind`,
// `hash` and `short` come from the diff request (see diff-open.js), `side` is "old" or "new",
// `first`..`last` are that side's line numbers, `code` the lines as they were when noted (so the
// message still makes sense after the file changes), and `text` what the person wrote.

// Shared key: repo key → { notes, overall, agent }, the unsent review of each repo. `agent` is
// the address of the session last sent to.
export const REVIEW = "vscode-diff.review";

// The most quoted lines a note carries into a message.
const MAX_QUOTED = 12;

// The key a repo's review is kept under: its machine and root.
export const repoKey = (req) => `${req.on ?? ""}:${req.repo}`;

// The repo's folder name, for the message.
export const repoName = (req) => req.repo.replace(/\/+$/, "").split("/").pop() || req.repo;

// The lines of `side` ("old" | "new") in rows `from`..`to` (either order): { first, last, code },
// or null when that side has no line there (the empty cells beside added or removed lines).
export function pickLines(rows, side, from, to) {
  const cells = rows.slice(Math.min(from, to), Math.max(from, to) + 1)
    .map((r) => (r.kind === "pair" ? (side === "old" ? r.left : r.right) : null)).filter(Boolean);
  if (!cells.length) return null;
  return { first: cells[0].n, last: cells[cells.length - 1].n, code: cells.map((c) => c.text) };
}

// Whether `note` is on the diff `req` shows: the same file, compared the same way.
export const onRequest = (note, req) =>
  note.path === req.path && note.kind === req.kind && (note.hash ?? null) === (req.hash ?? null);

// The note of `notes` that covers line `n` of `side` in the diff `req` shows, if any.
export const noteAt = (notes, req, side, n) =>
  notes.find((x) => onRequest(x, req) && x.side === side && n >= x.first && n <= x.last) ?? null;

// Where a note is, for people and the agent: "src/a.go, lines 4-6 (new side, working tree)".
export function where(note) {
  const lines = note.first === note.last ? `line ${note.first}` : `lines ${note.first}-${note.last}`;
  const what = note.kind === "commit" ? `commit ${note.short ?? String(note.hash).slice(0, 7)}`
    : note.kind === "staged" ? "staged" : note.kind === "untracked" ? "new file" : "working tree";
  return `${note.path}, ${lines} (${note.side} side, ${what})`;
}

// A note's code as a quote, cut after MAX_QUOTED lines.
function quote(code) {
  const shown = code.slice(0, MAX_QUOTED).map((line) => `> ${line}`);
  if (code.length > MAX_QUOTED) shown.push(`> … (${code.length - MAX_QUOTED} more lines)`);
  return shown.join("\n");
}

// The message for one question sent on its own. A blank question asks for an explanation.
export function askMessage(repo, note) {
  return `About ${where(note)} in ${repo}:\n${quote(note.code)}\n\n${note.text.trim() || "Explain this change."}`;
}

// The message for a whole review: the overall note, then every note numbered, in file and line
// order. Returns "" when there is nothing to send.
export function reviewMessage(repo, notes, overall) {
  const sorted = [...notes].sort((a, b) => a.path.localeCompare(b.path) || a.first - b.first);
  const general = (overall ?? "").trim();
  if (!sorted.length && !general) return "";
  const count = sorted.length === 1 ? "1 note" : `${sorted.length} notes`;
  const parts = [`Review of ${repo}: ${sorted.length ? count : "one overall note"}`];
  if (general) parts.push(`Overall: ${general}`);
  sorted.forEach((note, i) => parts.push(`${i + 1}. ${where(note)}\n${quote(note.code)}\n${note.text.trim() || "Explain this change."}`));
  return parts.join("\n\n");
}

// The session a review goes to by default. `agents` are agents() entries, each given `cwd` (its
// pane's folder). The one remembered for the repo wins while it is still open; else the agents of
// the shown space come first, then those working inside `repo`, then the most recently active.
export function pickAgent(agents, { remembered, space, repo }) {
  if (!agents.length) return null;
  const kept = agents.find((a) => a.address === remembered);
  if (kept) return kept;
  const inside = (a) => Boolean(a.cwd) && (a.cwd === repo || a.cwd.startsWith(repo.replace(/\/+$/, "") + "/"));
  const score = (a) => (a.space === space ? 2 : 0) + (inside(a) ? 1 : 0);
  return [...agents].sort((a, b) => score(b) - score(a) || b.seq - a.seq)[0];
}
