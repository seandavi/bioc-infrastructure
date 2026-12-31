# AGENTS.md

The bioc-infrastructure platform: `packages/registry`, `packages/edge`, `packages/traffic`,
`packages/health` and the documentation site `packages/docs`. `README.md` maps the repository;
each package's own `AGENTS.md` or `README.md` covers that package. These rules apply everywhere.

- **Checks:** `just check` at the root runs the commands of every package's test workflow, and
  `just <package>` runs one (`just install` once). The shell tests need Linux; the `justfile` header
  lists the tools.
- **Work in a git worktree**, never in the main checkout, and never in the operations clone at
  `/data/davsean/bioc-ops/bioc-infrastructure`, which production units run from. That clone follows
  `main` by itself, so **merging a change to `packages/edge` or `packages/traffic` scripts or units
  puts it in production**, usually within the hour (`packages/edge/systemd/README.md`).
- **Packages meet only through documented R2 keys and HTTP artifacts.** Don't import or name
  another package's source; `./check-seams.sh` must pass. A contract change updates the
  producer, the consumer and the contract's documentation in the same pull request.
- **Everything here is public**, and merging to `main` publishes `packages/docs` immediately.
  No credentials or secret values, internal hostnames, or people's informal remarks (ADR
  0001, `notes/adr/0001-public-docs-site-with-a-publication-boundary.md`).
- **One issue tracker: this repository's**, with `area:<package>` labels.
- **Workflows** are `.github/workflows/<package>-<name>.yml`, path-filtered to their package.
  A workflow that checks out the repository sets `defaults.run.working-directory:
  packages/<package>`; one that doesn't, mustn't.
- **Deploys follow [ADR 0019](https://github.com/seandavi/bioc-infrastructure/blob/main/notes/adr/0019-workers-builders-and-content-deploy-on-their-own.md)**
  (draft, in use). `bioc-site-dev` deploys through Cloudflare Workers Builds on a merge to `main` that
  changes `packages/edge/worker/`; the `edge / dev check` workflow checks dev once that deploy succeeds.
  Agents may deploy any dev environment without asking. Production Workers are still deployed by
  hand, from a clean checkout of `origin/main`, with `--tag <sha>`, until production follows dev
  (#309). Approval is still needed for migrations, Workflow class changes, DNS, buckets, credentials
  and R2 deletions.
- **The site (`packages/docs`) is for package developers, users and mirror operators; everything else we write down goes in
  `notes/`**: decisions, incidents, runbooks, plans, records. The rules are in `CONTRIBUTING.md`, "Documentation". Link to a note by its
  path in the repository, or by its GitHub URL from elsewhere; `python3 notes/check-links.py` must pass.
