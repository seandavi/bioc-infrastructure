# Contributing

This repository holds the bioc-infrastructure platform: its code under `packages/` and its
documentation in `packages/docs` (the site) and `notes`. Corrections are valuable in both: if a page says
something the system no longer does, that is a bug.

By participating you agree to the [Code of Conduct](CODE_OF_CONDUCT.md).

## Getting set up

```bash
git clone https://github.com/seandavi/bioc-infrastructure
cd bioc-infrastructure
```

Then work in the package you are changing. Each has its own README, and the code packages
have their own CONTRIBUTING with setup and tests:
[registry](packages/registry/CONTRIBUTING.md), [edge](packages/edge/CONTRIBUTING.md).
No credentials are needed to contribute; deploys are manual and maintainer-only.

## Rules that span packages

- **Packages don't reach into each other.** They meet only through documented R2 keys and HTTP
  artifacts. `./check-seams.sh` must pass; CI runs it on every pull request.
- **A change to a contract updates both sides in the same pull request**: the producer, the
  consumer, and the documentation of the contract (for the registry, `docs/api.md` and
  `src/openapi.ts`).
- **Issues go in this repository's tracker**, labelled `area:<package>`.

## Documentation

Two places, both public ([ADR 0023](notes/adr/0023-the-site-is-for-readers-the-rest-is-in-notes.md)):

- **The site, `packages/docs`**: what a package developer, a user or a mirror operator needs to do something.
- **[`notes/`](notes)**: everything else. Decisions, incidents, runbooks, plans, dated records.

For a page on the site:

- It answers a question that a reader would ask, and says early who it is for.
- It describes the present. Change it when the system changes. No history, no plans, and no measurement that needs a date to be true.
- It makes sense without the notes. Link to them for the reasons.
- A new page needs an entry in the sidebar (`packages/docs/_quarto.yml`) and in `packages/docs/llms.txt`.
- A page that moves to the notes gets a line in `packages/docs/redirects.tsv`.

For a note:

- Plain Markdown that reads well on GitHub: no Quarto syntax. `python3 notes/check-links.py` checks the links.
- **Runbooks (`ops/`)** are kept up to date. **Records and incidents** have a date and are not: correct them if they were
  *wrong at the time*, or add a dated outcome.
- **ADRs are immutable.** To change a decision, write a new ADR that supersedes the old one, and link both ways. Clearly dated
  amendments are fine; silent edits are not. An ADR with status Draft may be edited in place, with each edit dated in its Revisions section.

For both: each fact has one home, and everything else links to it. What must never be written down here (credentials, internal
hosts, people's informal remarks) is in [ADR 0001](notes/adr/0001-public-docs-site-with-a-publication-boundary.md#decision).

## Pull requests

Small and single-topic. If a change alters a number, say where the new number was measured.

Documentation is licensed [CC BY 4.0](packages/docs/LICENSE); code is Apache 2.0 (each code
package's `LICENSE`).
