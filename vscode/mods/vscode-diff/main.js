// A file's diff side by side (old left, new right), as a tab or pane in the editor area. Opened by
// vscode-changes and vscode-history through diff-open.js:
//   props { preview: true, key }  a preview: shows whatever its entry in shared PREVIEW asks for,
//                                 replaced by the next click (see openDiff)
//   props { request }             a kept tab (Keep open): one fixed diff, saved with the tab
// The header says what is compared and offers Whole file (all unchanged lines too) and, on a
// preview, Keep open. Unstaged and staged diffs re-read when Changes writes (CHANGED) and every
// 10 s; a commit's never changes.
//
// Review: click, shift-click or drag line numbers to pick lines of one side, then write a note in
// the bar at the bottom. Rows of a virtual list can't carry handlers, so the list's box takes the
// presses and works out the side and row from where they land (see hit). Send now asks one session about just those lines; Add to review keeps
// the note (kept per repo in shared REVIEW, see review.js) until the Review panel sends them all
// as one numbered message with `hc send`.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, v_virtual_list, VirtualListScrollHandle, Scrollbar, InputState, Input } from "gpui-base";
import { exec, hc, readTextFile, shared, setShared, run, theme, settings, focused, panes, props, agents, spaces, notify } from "herdr";
import { PREVIEW, diffName } from "./diff-open.js";
import { pairRows, addedRows, rowCounts } from "./diff-pairs.js";
import { READ } from "./git-read.js";
import { REVIEW, repoKey, repoName, pickLines, noteAt, onRequest, where, askMessage, reviewMessage, pickAgent } from "./review.js";

// Shared key vscode-changes sets after it stages, unstages, commits or discards.
const CHANGED = "vscode-changes.changed";
// The path of one of this mod's icons, as svg() wants it.
const ICON = (name) => `mods/vscode-diff/${name}.svg`;
// Height of a diff row in px (the virtual list needs every row the same), the most rows shown,
// and the longest line drawn, in characters.
const ROW = 20, MAX_ROWS = 1500, MAX_LINE = 4000;
// The most lines, and characters of each, a note keeps of the code it is on.
const NOTE_LINES = 200, NOTE_CHARS = 400;
// Width in px of a cell's line-number column: its 3px bar and the number.
const GUTTER = 44;
// What each kind of request compares, for the header.
const COMPARES = { staged: "HEAD ↔ index", unstaged: "index ↔ working tree", untracked: "new file" };
// Reads and writes this copy's own small settings (Whole file); storage can be missing.
const load = (key, fallback) => { try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; } };
const save = (key, value) => { try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* a nicety only */ } };

// The side-by-side rows for `req` (see diff-open.js), with every unchanged line when `whole`.
// Throws with a short reason for binary or unreadable files and when git fails; [] means no
// changes left.
async function readDiff(req, whole) {
  if (req.kind === "untracked") {
    const text = await readTextFile(`${req.repo}/${req.path}`, { on: req.on }).catch(() => null);
    if (text === null) throw new Error("Cannot read this file (binary, too large, or gone)");
    if (text.includes("\0")) throw new Error("Binary file · no text diff");
    return addedRows(text.slice(0, 400000));
  }
  const context = whole ? ["-U99999"] : [];
  const args = req.kind === "commit"
    ? ["diff-tree", "-p", "--root", "-m", "--first-parent", "--no-color", "--no-ext-diff", ...context, req.hash, "--", req.path]
    : ["diff", ...(req.kind === "staged" ? ["--cached"] : []), "--no-color", "--no-ext-diff", "--no-textconv", ...context, "--", req.path];
  const r = await exec("git", [...READ, ...args], { cwd: req.repo, on: req.on });
  if (r.code !== 0) throw new Error((r.stderr || "git diff failed").trim());
  const lines = r.stdout.replace(/\n$/, "").split("\n"), first = lines.findIndex((l) => l.startsWith("@@"));
  if (first >= 0) return pairRows(lines.slice(first));
  if (/^Binary files /m.test(r.stdout)) throw new Error("Binary file changed");
  return [];
}

// The diff viewer: a header over the side-by-side rows.
export default class Diff extends View {
  // Reads its role from props, restores Whole file, records its pane for openDiff, and re-reads
  // working-tree diffs every 10 s for changes made outside Herdr.
  init(initial, cx) {
    const p = initial ?? props() ?? {};
    this.key = p.preview ? p.key : null; this.fixed = p.request ?? null;
    this.whole = load("whole", false);
    this.rows = []; this.counts = { add: 0, del: 0 }; this.note = null; this.limited = false; this.shown = null;
    // Review: the picked lines { side: "old" | "new", from, to } (row indexes), whether a drag is
    // extending them, the note being edited (its id), whether the Review panel and its session
    // list are open, and whether a send is under way. InputState.new throws inside render, so
    // both boxes are made here.
    // `down` is where the last press landed (see hit), `dragged` whether it moved to another row,
    // `scroll` the list's position, and `box` the list's bounds from the last pointer move.
    this.down = null; this.dragged = false; this.box = null; this.scroll = VirtualListScrollHandle.new();
    this.sel = null; this.dragging = false; this.editing = null; this.panel = false; this.picking = false; this.sending = false;
    this.noteInput = InputState.new({ placeholder: "Ask or suggest…  Enter adds to review, Cmd-Enter sends now" });
    this.noteInput.on("submit", (e, cx) => { if (e.secondary && !this.editing) this.sendNow(cx); else this.keepNote(cx); });
    this.overallInput = InputState.new({ placeholder: "Overall note (optional)" });
    this.overallInput.on("blur", () => this.saveOverall());
    this.claim(p.pane);
    cx.timer.every(10000, (cx) => { if (this.request() && this.request().kind !== "commit") this.reload(cx); });
  }

  // The request shown: the kept one, or the preview entry's.
  request() { return this.fixed ?? shared(PREVIEW)?.[this.key]?.request ?? null; }

  // Records this preview's pane and tab in its entry, so openDiff reuses it instead of opening
  // another. The pane is `pane` from props when Herdr gives one, else the focused vscode-diff pane
  // (tab.new and pane.split focus the new pane). Runs again on render until it succeeds.
  claim(pane) {
    if (!this.key) return;
    const all = shared(PREVIEW) ?? {}, entry = all[this.key];
    if (!entry || entry.pane === (this.pane ?? pane)) return;
    const taken = new Set(Object.values(all).map((e) => e.pane).filter(Boolean));
    const id = pane ?? focused()?.pane;
    const mine = panes().find((p) => p.pane === id && p.mod === "vscode-diff" && (!taken.has(p.pane) || entry.pane === p.pane));
    if (!mine) return;
    this.pane = mine.pane;
    setShared(PREVIEW, { ...all, [this.key]: { ...entry, pane: mine.pane, tab: mine.tab } });
  }

  // Reads the diff for the current request; a newer reload wins.
  reload(cx) {
    const req = this.request(), token = {};
    this.token = token;
    if (!req) { this.rows = []; this.note = null; return; }
    cx.spawn(async (cx) => {
      let rows = [], note = null;
      try { rows = await readDiff(req, this.whole); } catch (e) { note = String(e.message ?? e); }
      if (this.token !== token) return;
      if (!rows.length && !note) note = `No changes left in ${diffName(req)}`;
      // Picked rows are indexes: keep them only while they still hold the same lines.
      const held = this.sel && JSON.stringify(pickLines(this.rows, this.sel.side, this.sel.from, this.sel.to));
      if (this.sel && held !== JSON.stringify(pickLines(rows.slice(0, MAX_ROWS), this.sel.side, this.sel.from, this.sel.to))) this.unpick();
      this.rows = rows.slice(0, MAX_ROWS); this.limited = rows.length > MAX_ROWS; this.counts = rowCounts(rows); this.note = note;
      cx.notify();
    });
  }

  // Turns the preview into a tab of its own: opens a kept tab with the request in its props
  // (saved with the tab), then closes the preview tab or pane and forgets its entry, so the next
  // click starts a fresh preview.
  keepOpen() {
    const req = this.request(), all = { ...shared(PREVIEW) }, entry = all[this.key];
    if (!req) return;
    run("tab.new", { mod: "vscode-diff", props: { request: req }, name: diffName(req) });
    delete all[this.key];
    setShared(PREVIEW, all);
    if (this.key.startsWith("pane:")) { if (entry?.pane) run("pane.close", { pane: entry.pane }); }
    else if (entry?.tab) run("tab.close", { id: entry.tab });
  }

  // This repo's unsent review: { notes, overall, agent }.
  review(req) { return { notes: [], overall: "", agent: null, ...(req ? shared(REVIEW)?.[repoKey(req)] : null) }; }

  // Writes `patch` into this repo's review.
  saveReview(req, patch) { setShared(REVIEW, { ...shared(REVIEW), [repoKey(req)]: { ...this.review(req), ...patch } }); }

  // Keeps what the overall box holds (on blur and before a send, not on every key).
  saveOverall() {
    const req = this.request();
    if (req && this.review(req).overall !== this.overallInput.value()) this.saveReview(req, { overall: this.overallInput.value() });
  }

  // Drops the picked lines and any note being edited.
  unpick() { this.sel = null; this.dragging = false; this.editing = null; }

  // Where a pointer event over the list landed: { side, gutter, row, shift }, with `gutter` true
  // on a line-number column and `row` the row index under it. Event positions are window px and
  // the list's sizes logical, so the zoom is divided out. null when the box isn't known yet.
  hit(e) {
    const box = e.bounds ?? this.box, zoom = settings().zoom || 1;
    const at = e.local_position ?? (box ? { x: e.position.x - box.x, y: e.position.y - box.y } : null);
    if (!at || !box) return null;
    const x = at.x / zoom, half = (box.width / zoom - 1) / 2, side = x < half ? "old" : "new";
    const row = Math.floor((at.y / zoom + this.scroll.offset().y) / ROW);
    return { side, gutter: (side === "old" ? x : x - half - 1) < GUTTER, row: Math.max(0, Math.min(this.rows.length - 1, row)), shift: Boolean(e.modifiers?.shift) };
  }

  // A drag from a line number: starts picking at the pressed row once the pointer reaches
  // another row, then stretches the picked lines to the row under the pointer.
  drag(e, cx) {
    if (e.bounds) this.box = e.bounds;
    if (e.pressed_button !== "left" || !this.down?.gutter) return;
    const here = this.hit(e);
    if (!here) return;
    if (!this.dragging) {
      if (here.row === this.down.row) return;
      this.press(this.down.side, this.down.row, false);
      // An empty cell or a line with a note doesn't start picking: leave what is picked alone.
      if (this.editing || this.sel?.side !== this.down.side || this.sel.from !== this.down.row || this.sel.to !== this.down.row) { this.down = null; return; }
      this.dragging = true;
    }
    if (this.sel.to !== here.row) { this.sel.to = here.row; this.dragged = true; cx.notify(); }
  }

  // A click on row `i`'s line number on `side`: with shift it extends the picked lines; on a line
  // that has a note it opens that note; else it picks that line.
  press(side, i, shift) {
    const req = this.request(), row = this.rows[i], cell = row?.kind === "pair" ? (side === "old" ? row.left : row.right) : null;
    if (!req || !cell) return;
    if (shift && this.sel?.side === side) { this.sel.to = i; return; }
    const note = noteAt(this.review(req).notes, req, side, cell.n);
    if (note) return this.edit(note);
    this.sel = { side, from: i, to: i }; this.editing = null;
    this.noteInput.set_value("");
  }

  // Opens `note` in the bar, with its lines picked.
  edit(note) {
    const at = (r) => { const c = r.kind === "pair" ? (note.side === "old" ? r.left : r.right) : null; return c && c.n >= note.first && c.n <= note.last; };
    const from = this.rows.findIndex(at), to = this.rows.findLastIndex(at);
    if (from < 0) return;
    this.sel = { side: note.side, from, to }; this.dragging = false; this.editing = note.id;
    this.noteInput.set_value(note.text); this.noteInput.focus();
  }

  // The note the bar would make from the picked lines and its text, or null with nothing picked.
  draft(req) {
    const picked = this.sel && pickLines(this.rows, this.sel.side, this.sel.from, this.sel.to);
    if (!req || !picked) return null;
    return { path: req.path, kind: req.kind, hash: req.hash, short: req.short, side: this.sel.side, first: picked.first, last: picked.last,
      code: picked.code.slice(0, NOTE_LINES).map((line) => line.slice(0, NOTE_CHARS)), text: this.noteInput.value().trim() };
  }

  // Adds the bar's note to the review, or saves the one being edited.
  keepNote(cx) {
    const req = this.request(), note = this.draft(req);
    if (!note) return;
    const notes = this.review(req).notes;
    this.saveReview(req, { notes: this.editing ? notes.map((x) => (x.id === this.editing ? { ...x, text: note.text } : x))
      : [...notes, { ...note, id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}` }] });
    this.unpick(); cx.notify();
  }

  // Removes a note from the review.
  dropNote(id, cx) {
    const req = this.request();
    this.saveReview(req, { notes: this.review(req).notes.filter((x) => x.id !== id) });
    if (this.editing === id) this.unpick();
    cx.notify();
  }

  // Every agent session, each with its pane's folder (pickAgent wants it).
  sessions() { const all = panes(); return agents().map((a) => ({ ...a, cwd: all.find((p) => p.pane === a.pane)?.cwd ?? null })); }

  // The session a send goes to: the one picked for this repo, else pickAgent's choice.
  session(req) {
    return pickAgent(this.sessions(), { remembered: this.review(req).agent, space: spaces().find((s) => s.active)?.id, repo: req.repo });
  }

  // A session's name for people: its program and tab, and its space when that isn't the shown one.
  sessionName(a) {
    const here = spaces().find((s) => s.active)?.id === a.space;
    return `${a.program?.name ?? a.app ?? "Agent"} · ${a.tab_name || a.tab_index}${here ? "" : ` · ${a.space_name}`}`;
  }

  // Pastes `message` into the session and submits it (`hc send` waits while the person has an
  // unfinished draft there), then runs `done`. Says how it went in a toast.
  deliver(req, message, done, cx) {
    const to = this.session(req);
    if (!to) { notify({ title: "No agent session open", body: "Start an agent, then send again.", level: "warning" }); return; }
    if (this.sending) return;
    this.sending = true; cx.notify();
    cx.spawn(async (cx) => {
      try {
        const r = await hc(["send", to.address, message]);
        if (r.code !== 0) throw new Error((r.stderr || r.stdout || "hc send failed").trim());
        done(to);
        notify({ title: `Sent to ${this.sessionName(to)}`, level: "success", timeout: 2500 });
      } catch (e) { notify({ title: "Could not send", body: String(e.message ?? e), level: "error" }); }
      this.sending = false; cx.notify();
    });
  }

  // Sends the bar's note on its own, without adding it to the review.
  sendNow(cx) {
    const req = this.request(), note = this.draft(req);
    if (note) this.deliver(req, askMessage(repoName(req), note), (to) => { this.saveReview(req, { agent: to.address }); this.unpick(); }, cx);
  }

  // Sends the whole review as one message, then empties it.
  sendReview(cx) {
    const req = this.request();
    this.saveOverall();
    const { notes, overall } = this.review(req), message = reviewMessage(repoName(req), notes, overall);
    if (!message) return;
    this.deliver(req, message, (to) => {
      this.saveReview(req, { notes: [], overall: "", agent: to.address });
      this.overallInput.set_value(""); this.panel = false; this.unpick();
    }, cx);
  }

  // A text button in the header; `on` marks a toggle that is switched on.
  button(id, label, tip, on, action, t) {
    return div().id(id).h(22).px(8).flex().flex_none().items_center().rounded(5).text_size(11.5).cursor_pointer()
      .bg(on ? t.selected : t.background).border_1().border_color(on ? t.accent : t.input).text_color(on ? t.foreground : t.muted)
      .hover((st) => st.bg(t.hover).text_color(t.foreground)).tooltip(tip).on_click((_e, cx) => action(cx)).child(label);
  }

  // The 36px header: the file (folder dimmed), what is compared, line counts, Whole file and,
  // on a preview, Keep open.
  header(req, t) {
    const parts = req ? req.path.split("/") : [], name = parts.pop() ?? "";
    const compares = !req ? "" : req.kind === "commit" ? `${req.short}^ ↔ ${req.short}` : COMPARES[req.kind];
    const toggle = (cx) => { this.whole = !this.whole; save("whole", this.whole); this.shown = null; cx.notify(); };
    return h_flex().h(36).flex_none().px(12).gap(8).items_center().border_b(1).border_color(t.border).text_size(12.5)
      .child(svg(ICON("file-diff")).size(14).flex_none().text_color(t.muted))
      .child(h_flex().min_w(0).flex_shrink(1)
        .when(parts.length > 0, (e) => e.child(div().truncate().text_color(t.dim).child(parts.join("/") + "/")))
        .child(div().flex_none().font_semibold().child(name || "Diff")))
      .when(Boolean(compares), (e) => e.child(div().flex_none().text_size(11).text_color(t.dim).child(compares)))
      .when(this.counts.add > 0, (e) => e.child(div().flex_none().text_size(11).text_color(t.ansi2).child(`+${this.counts.add}`)))
      .when(this.counts.del > 0, (e) => e.child(div().flex_none().text_size(11).text_color(t.ansi1).child(`−${this.counts.del}`)))
      .child(div().flex_1())
      .when(Boolean(req), (e) => { const n = this.review(req).notes.length; return e.child(this.button("review", n ? `Review (${n})` : "Review", "Notes to send to an agent", this.panel || n > 0, (cx) => { this.panel = !this.panel; this.picking = false; cx.notify(); }, t)); })
      .when(Boolean(req) && req.kind !== "untracked", (e) => e.child(this.button("whole", "Whole file", "Show the unchanged lines too", this.whole, toggle, t)))
      .when(Boolean(req) && Boolean(this.key), (e) => e.child(this.button("keep", "Keep open", "Keep this diff in a tab of its own", false, () => this.keepOpen(), t)));
  }

  // One side of row `i`: a 3px bar (accent while picked, yellow where a note is), the line number
  // and the text, tinted removed or added; null is an empty cell.
  cell(side, which, i, look, t) {
    const el = h_flex().flex_1().min_w(0).h_full().items_center();
    if (!side) return el.bg(t.raised + "80");
    const picked = look.sel?.side === which && i >= look.lo && i <= look.hi, noted = Boolean(noteAt(look.notes, look.req, which, side.n));
    const tint = picked ? t.accent + "33" : side.type === "-" ? t.ansi1 + "22" : side.type === "+" ? t.ansi2 + "22" : null;
    return el.when(Boolean(tint), (e) => e.bg(tint))
      .child(div().w(3).h_full().flex_none().when(picked || noted, (e) => e.bg(picked ? t.accent : t.ansi3)))
      .child(div().w(GUTTER - 3).flex_none().pr(8).text_right().text_color(picked || noted ? t.foreground : t.dim)
        .child(String(side.n)))
      .child(div().flex_1().min_w(0).truncate().child(side.text.slice(0, MAX_LINE) || " "));
  }

  // Row `i`: a hunk header across both sides, or the old and new line side by side.
  row(r, i, look, t) {
    if (r.kind === "hunk") return div().w_full().h(ROW).px(12).flex().items_center().bg(t.raised).text_color(t.dim).truncate().child(r.text);
    return h_flex().w_full().h(ROW).child(this.cell(r.left, "old", i, look, t)).child(div().w(1).h_full().flex_none().bg(t.border)).child(this.cell(r.right, "new", i, look, t));
  }

  // A text field in a rounded box; presses inside stay in it.
  field(id, state, t) {
    return div().id(id).flex_1().min_w(0).h(28).px(8).flex().items_center().rounded(6).border_1().border_color(t.input).bg(t.background).cursor_text()
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .child(Input.new(state).h_full().text_size(12).text_color(t.foreground));
  }

  // The bar under the diff while lines are picked: where they are, the note box, and Send now /
  // Add to review (or Save / Delete for a note being edited). × (or Esc in the box) puts the lines back.
  bar(req, t) {
    const note = this.draft(req);
    if (!note) return null;
    const cancel = (cx) => { this.unpick(); cx.notify(); };
    const to = this.session(req);
    return v_flex().id("note-bar").flex_none().px(12).py(8).gap(6).border_t(1).border_color(t.border).bg(t.surface).text_size(12)
      .on_key_down((e, cx) => { if (e.key === "escape") { cancel(cx); cx.stop_propagation(); } })
      .child(h_flex().gap(8).items_center()
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(`${this.editing ? "Note on" : "On"} ${where(note)}`))
        .when(!this.editing, (e) => e.child(div().flex_none().text_size(11).text_color(t.dim).child(to ? `Send now goes to ${this.sessionName(to)}` : "No agent session open"))))
      .child(h_flex().gap(6).items_center()
        .child(this.field("note-field", this.noteInput, t))
        .when(Boolean(this.editing), (e) => e
          .child(this.button("note-delete", "Delete", "Remove this note from the review", false, (cx) => this.dropNote(this.editing, cx), t))
          .child(this.button("note-save", "Save", "Save the note (Enter)", true, (cx) => this.keepNote(cx), t)))
        .when(!this.editing, (e) => e
          .child(this.button("note-send", this.sending ? "Sending…" : "Send now", "Ask the session about just these lines (Cmd-Enter)", false, (cx) => this.sendNow(cx), t))
          .child(this.button("note-add", "Add to review", "Keep the note and send it with the rest (Enter)", true, (cx) => this.keepNote(cx), t)))
        .child(this.button("note-cancel", "×", "Cancel", false, cancel, t)));
  }

  // The Review panel, under the header's right end, over the diff: the notes (click one on this diff to edit it,
  // × removes it), the overall note, the session to send to (click to choose another) and
  // Clear / Send.
  reviewPanel(req, t) {
    const { notes, overall } = this.review(req), all = this.sessions(), to = this.session(req);
    const sorted = [...notes].sort((a, b) => a.path.localeCompare(b.path) || a.first - b.first);
    const empty = !notes.length && !(this.overallInput.value().trim() || overall.trim());
    const line = (x, i) => h_flex().id(`rn-${x.id}`).h(24).px(10).gap(6).items_center().flex_none().cursor_pointer().hover((st) => st.bg(t.hover))
      .on_click((_e, cx) => { if (onRequest(x, req)) { this.edit(x); cx.notify(); } })
      .child(div().flex_none().w(16).text_color(t.dim).child(String(i + 1)))
      .child(div().flex_none().text_color(t.muted).child(`${x.path.split("/").pop()}:${x.first}${x.last > x.first ? `-${x.last}` : ""}`))
      .child(div().flex_1().min_w(0).truncate().child(x.text || "Explain this change."))
      .child(div().id(`rx-${x.id}`).flex_none().w(18).h(18).flex().items_center().justify_center().rounded(4).text_color(t.dim).hover((st) => st.bg(t.raised).text_color(t.foreground))
        .tooltip("Remove this note").on_click((_e, cx) => { this.dropNote(x.id, cx); cx.stop_propagation(); }).child("×"));
    const session = (a) => h_flex().id(`rs-${a.address}`).h(24).px(10).gap(6).items_center().flex_none().cursor_pointer().hover((st) => st.bg(t.hover))
      .on_click((_e, cx) => { this.saveReview(req, { agent: a.address }); this.picking = false; cx.notify(); })
      .child(div().flex_none().w(7).h(7).rounded(4).bg(t[a.status] ?? t.unknown))
      .child(div().flex_1().min_w(0).truncate().text_color(a.address === to?.address ? t.foreground : t.muted).child(this.sessionName(a)))
      .when(a.address === to?.address, (e) => e.child(div().flex_none().text_color(t.accent).child("✓")));
    return v_flex().id("review-panel").absolute().top(42).right(14).w(420).max_h(460).py(8).gap(6).rounded(8).border_1().border_color(t.border).bg(t.popover).shadow_lg()
      .text_size(12)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_scroll_wheel((_e, cx) => cx.stop_propagation())
      .child(h_flex().px(10).items_center().child(div().flex_1().font_semibold().child(`Review of ${repoName(req)}`))
        .child(div().text_size(11).text_color(t.dim).child(notes.length === 1 ? "1 note" : `${notes.length} notes`)))
      .when(!notes.length, (e) => e.child(div().px(10).text_size(11.5).text_color(t.dim).child("Click a line number (shift-click or drag for more lines) to add a note.")))
      .when(notes.length > 0, (e) => e.child(v_flex().id("review-notes").max_h(190).overflow_y_scrollbar().children(sorted.map(line))))
      .child(h_flex().px(10).child(this.field("overall-field", this.overallInput, t)))
      .child(h_flex().id("review-session").h(26).px(10).gap(6).items_center().cursor_pointer().hover((st) => st.bg(t.hover))
        .on_click((_e, cx) => { this.picking = !this.picking; cx.notify(); })
        .child(div().flex_none().text_color(t.dim).child("Send to"))
        .child(div().flex_1().min_w(0).truncate().child(to ? this.sessionName(to) : "No agent session open"))
        .when(all.length > 1, (e) => e.child(div().flex_none().text_color(t.dim).child(this.picking ? "▴" : "▾"))))
      .when(this.picking && all.length > 1, (e) => e.child(v_flex().id("review-sessions").max_h(130).overflow_y_scrollbar().children(all.map(session))))
      .child(h_flex().px(10).pt(2).gap(6).justify_end()
        .child(this.button("review-clear", "Clear", "Remove every note", false, (cx) => { this.saveReview(req, { notes: [], overall: "" }); this.overallInput.set_value(""); this.unpick(); cx.notify(); }, t))
        .child(this.button("review-send", this.sending ? "Sending…" : "Send", empty ? "Nothing to send yet" : "Send every note as one message", !empty && Boolean(to), (cx) => this.sendReview(cx), t)));
  }

  // Draws the viewer; reloads first when the request, its seq, Whole file or a Changes write
  // has moved on since the last draw.
  render(cx) {
    if (this.key && !this.pane) this.claim();
    const req = this.request(), seq = this.key ? shared(PREVIEW)?.[this.key]?.seq : 0;
    const sig = JSON.stringify([req, seq, this.whole, req?.kind === "commit" ? 0 : shared(CHANGED)]);
    if (sig !== this.shown) { this.shown = sig; this.reload(cx); }
    // Another file, comparison or Whole file moves every row: start picking afresh. Another repo
    // has its own overall note.
    const shows = JSON.stringify([req, this.whole]);
    if (shows !== this.shows) { this.shows = shows; this.unpick(); }
    const repo = req ? repoKey(req) : null;
    if (repo !== this.repo) { this.repo = repo; this.overallInput.set_value(this.review(req).overall); }
    const t = theme(), rows = this.rows;
    const look = { req, notes: req ? this.review(req).notes : [], sel: this.sel, lo: this.sel ? Math.min(this.sel.from, this.sel.to) : -1, hi: this.sel ? Math.max(this.sel.from, this.sel.to) : -1 };
    const message = !req ? "Click a file in Changes or History to see its diff here." : this.note;
    const bar = message ? null : this.bar(req, t);
    return v_flex().id("diff").relative().size_full().min_h(0).bg(t.background).text_color(t.foreground)
      // A drag over the line numbers ends wherever the button comes up; the note box takes over.
      .on_window_mouse_up("left", (_e, cx) => { if (!this.dragging) return; this.dragging = false; this.noteInput.focus(); cx.notify(); })
      .child(this.header(req, t))
      .when(Boolean(message), (e) => e.child(div().flex_1().min_h(0).p(16).text_size(12.5).text_color(t.dim).child(message)))
      .when(!message, (e) => e.child(div().id("diff-list").flex_1().min_h(0).relative()
        // The press says which side and whether it is on a line number; the click that follows
        // (on_item_click, keyed by row index) says which row. A drag is followed here.
        .on_mouse_down("left", (e) => { this.down = this.hit(e); this.dragged = false; })
        .on_mouse_move((e, cx) => this.drag(e, cx))
        .font_family(settings().font_family ?? "JetBrains Mono").text_size(11.5)
        .child(v_virtual_list("diff-rows", rows.length, ROW, (i) => String(i), (range) => rows.slice(range.start, range.end).map((r, k) => this.row(r, range.start + k, look, t))).track_scroll(this.scroll).size_full()
          .on_item_click((key, cx) => {
            // One press, one click: a click the list reports without a press here (one the
            // Review panel took) does nothing.
            const down = this.down;
            this.down = null;
            if (!down?.gutter || this.dragged) return;
            this.press(down.side, Number(key), down.shift);
            if (this.sel) this.noteInput.focus();
            cx.notify();
          }))
        .child(Scrollbar.vertical("diff-rows").viewport_from_layout().absolute().inset_0())))
      .when(!message && this.limited, (e) => e.child(div().px(12).py(4).text_size(11).text_color(t.dim).child(`Showing the first ${MAX_ROWS} rows`)))
      .when(Boolean(bar), (e) => e.child(bar))
      .when(Boolean(req) && this.panel, (e) => e.child(this.reviewPanel(req, t)));
  }
}
