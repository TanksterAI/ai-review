// A pasted unified diff (git diff, git format-patch body, diff -u) as the file
// list the reviewer's drafting code takes: [{filename, status, patch, additions,
// deletions}]. Text only; nothing here is executed or fetched. The patch keeps
// from its first "@@" line, as GitHub's API does.

const MAX_FILES = 50;
// Control, bidi and invisible format characters are stripped: a path is shown to people and models.
const clean = (s) => String(s).replace(/[\u0000-\u001f\u007f\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g, "").slice(0, 200);
const unquote = (p) => String(p).replace(/^"|"$/g, "");

// The prefixes git writes on the two sides of a diff: a/ b/ by default, and
// with diff.mnemonicPrefix c/ (commit), i/ (index), w/ (work tree) or o/
// (object); --no-index writes 1/ 2/. A pair is stripped only when both sides
// carry one, so with --no-prefix a real top-level a/ directory is kept.
const FROM = new Set(["a", "c", "i", "o", "w", "1"]);
const TO = new Set(["b", "c", "i", "o", "w", "2"]);
function pairName(from, to) {
  const f = unquote(from);
  const t = unquote(to);
  if (f[1] === "/" && t[1] === "/" && FROM.has(f[0]) && TO.has(t[0]) && f[0] !== t[0]) return { name: t.slice(2), prefixed: true };
  return { name: t, prefixed: false };
}
// One side of a header-less pair whose other side is /dev/null: its own
// prefix is stripped when it is one git writes on that side.
const oneSide = (p, set) => { const q = unquote(p); return q[1] === "/" && set.has(q[0]) ? q.slice(2) : q; };
// "diff --git X Y": the prefixed form, or (with --no-prefix) the same path twice.
// A path may itself contain " b/" (a file named "x b/y.js"), so the separator
// is found in linear time (a header is up to the diff's whole size, and a
// Worker has 10 ms of CPU):
// 1. a split whose two sides name the same file: both halves are equally long,
//    so it can only sit at the middle (one off when one side alone is quoted);
// 2. with --no-prefix, the same path written twice;
// 3. the first prefixed split (a rename, which its "rename to" line then names).
const prefixAt = (s, i, set) => {
  const q = s[i] === '"' ? i + 1 : i;
  return set.has(s[q]) && s[q + 1] === "/" ? s[q] : null;
};
function gitHeader(rest) {
  const from0 = prefixAt(rest, 0, FROM);
  if (from0) {
    const mid = Math.floor((rest.length - 1) / 2);
    for (const i of [mid, mid - 1, mid + 1]) {
      if (rest[i] !== " ") continue;
      const to0 = prefixAt(rest, i + 1, TO);
      if (!to0 || to0 === from0) continue;
      const p = pairName(rest.slice(0, i), rest.slice(i + 1));
      if (p.prefixed && unquote(rest.slice(0, i)).slice(2) === p.name) return p;
    }
  }
  const half = (rest.length - 1) / 2;
  if (Number.isInteger(half) && rest[half] === " " && rest.slice(0, half) === rest.slice(half + 1)) return { name: unquote(rest.slice(0, half)), prefixed: false };
  if (from0) {
    for (let i = rest.indexOf(" "); i > 0; i = rest.indexOf(" ", i + 1)) {
      const to0 = prefixAt(rest, i + 1, TO);
      if (to0 && to0 !== from0) return pairName(rest.slice(0, i), rest.slice(i + 1));
    }
  }
  const sp = rest.lastIndexOf(" ");
  return { name: unquote(sp >= 0 ? rest.slice(sp + 1) : rest), prefixed: false };
}

const nullPath = (l) => l.slice(4).split("\t")[0].trim() === "/dev/null";

export function parseUnifiedDiff(text) {
  const lines = String(text).replace(/\r\n/g, "\n").split("\n");
  const files = [];
  let cur = null;
  let linesOmitted = 0;
  const close = () => {
    if (!cur) return;
    const hunk = cur.lines.findIndex((l) => l.startsWith("@@"));
    const patch = hunk >= 0 ? cur.lines.slice(hunk).join("\n").replace(/\n+$/, "") : "";
    let additions = 0;
    let deletions = 0;
    if (hunk >= 0) for (const l of cur.lines.slice(hunk)) { if (l.startsWith("+")) additions++; else if (l.startsWith("-")) deletions++; }
    if (cur.name) files.push({ filename: cur.name, status: cur.status, ...(patch ? { patch } : {}), additions, deletions });
    cur = null;
  };
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    // Inside a hunk, the header's own line counts say what is content: a removed
    // line that starts "-- " or a line that mentions /dev/null is never a header.
    // The hunk ends when its counts run out, or at a line no hunk can hold (a
    // header after a hunk whose counts were too large), so it never swallows
    // the next file.
    if (cur?.rem) {
      const c = l[0];
      // A no-newline marker belongs to the line before it: dropped with an omitted one.
      if (c === "\\") { if (!cur.lastOmitted) cur.lines.push(l); continue; }
      cur.lastOmitted = false;
      // A plain diff's next file (---, +++, then @@) ends a hunk whose counts were too large.
      const plainHeader = l.startsWith("--- ") && lines[i + 1]?.startsWith("+++ ") && lines[i + 2]?.startsWith("@@");
      if ((cur.rem.o > 0 || cur.rem.n > 0) && !plainHeader && (l === "" || c === " " || c === "+" || c === "-")) {
        // Each line needs room on its own side(s): a deletion the old side,
        // an addition the new side, context both.
        const fits = c === "-" ? cur.rem.o > 0 : c === "+" ? cur.rem.n > 0 : cur.rem.o > 0 && cur.rem.n > 0;
        if (fits) {
          if (c === "-") cur.rem.o--; else if (c === "+") cur.rem.n--; else { cur.rem.o--; cur.rem.n--; }
          cur.lines.push(l);
          continue;
        }
        // A change beyond its side's count is left out and counted; the hunk
        // goes on, so a later change the other side still has room for is kept.
        if ((c === "+" || c === "-") && l !== "-- ") { linesOmitted++; cur.lastOmitted = true; continue; }
      }
      cur.rem = null;
    }
    const g = /^diff --git (.+)$/.exec(l);
    if (g) { close(); cur = { name: clean(gitHeader(g[1]).name), status: "modified", lines: [], hasHunk: false }; continue; }
    // A plain `diff -u` has no "diff --git" line: a ---/+++ pair opens a file.
    if (l.startsWith("--- ") && lines[i + 1]?.startsWith("+++ ") && (!cur || cur.hasHunk)) {
      close();
      const to = lines[i + 1].slice(4).split("\t")[0];
      const from = l.slice(4).split("\t")[0];
      const name = to === "/dev/null" ? oneSide(from, FROM) : from === "/dev/null" ? oneSide(to, TO) : pairName(from, to).name;
      cur = { name: clean(name), status: "modified", lines: [], hasHunk: false };
    }
    if (!cur) continue;
    const h = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(l);
    if (h) { cur.rem = { o: h[1] === undefined ? 1 : Number(h[1]), n: h[2] === undefined ? 1 : Number(h[2]) }; cur.hasHunk = true; cur.lines.push(l); continue; }
    // After a hunk, only a header or another hunk belongs to the diff: a
    // format-patch trailer ("-- ", the git version) and the like are dropped.
    // A +/- line there is a change the counts left out: it is not reviewed,
    // but it is counted, so the caller is told.
    if (cur.hasHunk) { if ((l[0] === "+" || l[0] === "-") && l !== "-- ") linesOmitted++; continue; }
    // Only a header whose whole path is /dev/null says added or removed (a file named dev/null.js does not).
    if (/^new file mode/.test(l) || (l.startsWith("--- ") && nullPath(l))) cur.status = "added";
    else if (/^deleted file mode/.test(l) || (l.startsWith("+++ ") && nullPath(l))) cur.status = "removed";
    else if (/^rename to /.test(l)) { cur.name = clean(unquote(l.slice(10))); cur.status = "renamed"; }
    cur.lines.push(l);
  }
  close();
  const kept = files.slice(0, MAX_FILES);
  kept.omitted = files.length - kept.length;
  kept.linesOmitted = linesOmitted;
  return kept;
}
