# 0023 — The site is for developers and users; the rest is in notes

- **Status:** Accepted
- **Date:** 2026-12-25
- **Supersedes:** in part, [ADR 0001](0001-public-docs-site-with-a-publication-boundary.md): what the site publishes.
  Its list of what must never be written here stays in force, in both places.

## Context

The documentation site grew to 36 pages and 22 ADRs. It had everything we wrote down: how to install a package, next to
DNS inventories, plans, dated measurements and runbooks for one maintainer. Someone who wanted to know why their package was
not out yet had to find the one page of nearly sixty that says so, and to work out which of the others still held.

## Decision

1. **A page is on the site if a package developer, a user or a mirror operator needs it to do something.** Otherwise it is in
   [`notes/`](../README.md).
2. **The site describes the present.** History, plans, decisions and dated measurements are notes.
3. **A site page makes sense without the notes.** It can link to them for the reasons.
4. **Each fact has one home,** and everything else links to it.
5. **An incident is a note.** If it changes what readers should do, that goes on the site as well.
6. **Notes are plain Markdown,** read on GitHub: no Quarto syntax.
7. **Notes are public.** Not being on the site does not make them private.
8. **A page that leaves the site leaves a redirect,** in `packages/docs/redirects.tsv`.

Runbooks are notes, because only maintainers follow them.

## Consequences

- ADRs had been linked by their published URL, because it survived file moves. Those URLs now redirect. New links
  go to the file: relative inside this repository, and by GitHub URL from elsewhere.
- Moving the ADRs changed their links, figures and callouts to plain Markdown, and nothing they say.
- The notes are no longer in the site's search or `llms-full.txt`. `llms.txt` still lists them.
