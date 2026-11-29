// A pasted unified diff (git diff, git format-patch body, diff -u) as the file
// list the reviewer's drafting code takes: [{filename, status, patch, additions,
// deletions}]. Text only; nothing here is executed or fetched. The patch keeps
// from its first "@@" line, as GitHub's API does.

const MAX_FILES = 50;
const clean = (s) => String(s).replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 200);
const strip = (p) => clean(p.replace(/^"|"$/g, "").replace(/^[ab]\//, ""));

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
    const g = /^diff --git (?:"?a\/)(.+?)"? "?b\/(.+?)"?$/.exec(l);
    if (g) { close(); cur = { name: strip(g[2]), status: "modified", lines: [] }; continue; }
    // A plain `diff -u` has no "diff --git" line: a ---/+++ pair opens a file.
    if (l.startsWith("--- ") && lines[i + 1]?.startsWith("+++ ") && (!cur || cur.lines.some((x) => x.startsWith("@@")))) {
      close();
      const to = lines[i + 1].slice(4).split("\t")[0];
      const from = l.slice(4).split("\t")[0];
      cur = { name: strip(to === "/dev/null" ? from : to), status: "modified", lines: [] };
    }
    if (!cur) continue;
    if (/^new file mode/.test(l) || (l.startsWith("--- ") && l.includes("/dev/null"))) cur.status = "added";
    else if (/^deleted file mode/.test(l) || (l.startsWith("+++ ") && l.includes("/dev/null"))) cur.status = "removed";
    else if (/^rename to /.test(l)) { cur.name = strip(l.slice(10)); cur.status = "renamed"; }
    cur.lines.push(l);
  }
  close();
  return files.slice(0, MAX_FILES);
}
