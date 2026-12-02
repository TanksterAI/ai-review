// A pasted unified diff (git diff, git format-patch body, diff -u) as the file
// list the reviewer's drafting code takes: [{filename, status, patch, additions,
// deletions}]. Text only; nothing here is executed or fetched. The patch keeps
// from its first "@@" line, as GitHub's API does.

const MAX_FILES = 50;
const clean = (s) => String(s).replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 200);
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
// "diff --git X Y": the prefixed form, or (with --no-prefix) the same path twice.
function gitHeader(rest) {
  const m = /^("?[a-z0-9]\/.+?"?) ("?[a-z0-9]\/.+?"?)$/.exec(rest);
  if (m) {
    const p = pairName(m[1], m[2]);
    if (p.prefixed) return p;
  }
  const half = (rest.length - 1) / 2;
  if (Number.isInteger(half) && rest[half] === " " && rest.slice(0, half) === rest.slice(half + 1)) return { name: unquote(rest.slice(0, half)), prefixed: false };
  const sp = rest.lastIndexOf(" ");
  return { name: unquote(sp >= 0 ? rest.slice(sp + 1) : rest), prefixed: false };
}

const nullPath = (l) => l.slice(4).split("\t")[0].trim() === "/dev/null";

export function parseUnifiedDiff(text) {
  const lines = String(text).replace(/\r\n/g, "\n").split("\n");
  const files = [];
  let cur = null;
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
      if (c === "\\") { cur.lines.push(l); continue; }
      if ((cur.rem.o > 0 || cur.rem.n > 0) && (l === "" || c === " " || c === "+" || c === "-")) {
        if (c === "-") cur.rem.o--; else if (c === "+") cur.rem.n--; else { cur.rem.o--; cur.rem.n--; }
        cur.lines.push(l);
        continue;
      }
      cur.rem = null;
    }
    const g = /^diff --git (.+)$/.exec(l);
    if (g) { close(); cur = { name: clean(gitHeader(g[1]).name), status: "modified", lines: [] }; continue; }
    // A plain `diff -u` has no "diff --git" line: a ---/+++ pair opens a file.
    if (l.startsWith("--- ") && lines[i + 1]?.startsWith("+++ ") && (!cur || cur.lines.some((x) => x.startsWith("@@")))) {
      close();
      const to = lines[i + 1].slice(4).split("\t")[0];
      const from = l.slice(4).split("\t")[0];
      cur = { name: clean(to === "/dev/null" ? unquote(from).replace(/^a\//, "") : pairName(from, to).name), status: "modified", lines: [] };
    }
    if (!cur) continue;
    const h = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(l);
    if (h) { cur.rem = { o: h[1] === undefined ? 1 : Number(h[1]), n: h[2] === undefined ? 1 : Number(h[2]) }; cur.lines.push(l); continue; }
    // After a hunk, only a header or another hunk belongs to the diff: a
    // format-patch trailer ("-- ", the git version) and the like are dropped.
    if (cur.lines.some((x) => x.startsWith("@@"))) continue;
    // Only a header whose whole path is /dev/null says added or removed (a file named dev/null.js does not).
    if (/^new file mode/.test(l) || (l.startsWith("--- ") && nullPath(l))) cur.status = "added";
    else if (/^deleted file mode/.test(l) || (l.startsWith("+++ ") && nullPath(l))) cur.status = "removed";
    else if (/^rename to /.test(l)) { cur.name = clean(unquote(l.slice(10))); cur.status = "renamed"; }
    cur.lines.push(l);
  }
  close();
  const kept = files.slice(0, MAX_FILES);
  kept.omitted = files.length - kept.length;
  return kept;
}
