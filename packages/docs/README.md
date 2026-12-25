# docs

The documentation site, published at <https://seandavi.github.io/bioc-infrastructure/>. It is for package developers, users and
mirror operators. Everything else is in [`notes/`](../../notes). Which goes where: [CONTRIBUTING](../../CONTRIBUTING.md#documentation).

## Rendering locally

```sh
cd packages/docs
quarto preview     # live reload on :4200
quarto render      # static build -> _site/
```

## Layout

| Path | What it is |
|---|---|
| `*.qmd` | The pages |
| `_quarto.yml` | Site structure; the sidebar is the table of contents |
| `llms.txt` | The list of pages and notes for language models, written by hand |
| `redirects.tsv` | Pages that moved to `notes/`: the old path, a tab, the path under `notes/`. `llms-post-render.sh` writes the redirects |
| `build-system/` | A standalone page on our own package builds, written by its `make.py`: edit that, not the HTML |
| `mirror-sync.sh` | The script mirror operators download from `mirror-how-to.qmd`; `test-mirror-sync.sh` tests it |
| `docs-check.sh` | Weekly stale-content check (`docs-check` workflow) |
| `diagrams/` | The site's figures |

## Publishing

`docs.yml` renders and deploys to GitHub Pages on every push to `main` that touches `packages/docs`. There is no draft state:
**writing here is writing in public.**

## License

[CC BY 4.0](LICENSE). Use it, quote it, build on it, with attribution.
