# Notes

What we write down about the Bioconductor infrastructure that its developers and users don't need: why it is the way it is, how
it is run, and what we measured. The [documentation site](https://seandavi.github.io/bioc-infrastructure/) is for everyone else. Which
goes where: [CONTRIBUTING](../CONTRIBUTING.md#documentation).

**These files are public,** though they are not on the site. What must never be written here is in
[ADR 0001](adr/0001-public-docs-site-with-a-publication-boundary.md#decision).

| Folder | What | Kept up to date? |
|---|---|---|
| [`adr/`](adr) | Decisions, and why | No: a new one supersedes an old one |
| [`incidents/`](incidents) | What broke, why, and what changed | No, except for a dated outcome |
| [`ops/`](ops) | Runbooks, deploys, caches, storage, scheduled jobs. Start with the [map of the system](ops/estate.md) and [operations](ops/operations.md) | **Yes** |
| [`plans/`](plans) | Proposals and migrations not finished yet | Until done, then moved to `records/` |
| [`records/`](records) | Audits, measurements and finished migrations, each with its date | No |
| [`communications/`](communications) | Blog posts | No |
| [`diagrams/`](diagrams) | Figures, with the scripts that draw them | With their page |

`python3 notes/check-links.py` checks the links between files and the redirects of pages that moved here from the site.
