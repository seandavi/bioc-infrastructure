# bioc-registry-client

`bioc-registry`, a command-line client for the Bioconductor package registry at
<https://registry.bioconductor.org>: what it published, what it blocked and why. Read-only, no
credentials, Python 3.11 or later and nothing but its standard library. It uses only the registry's
documented public routes ([`/openapi.json`](https://registry.bioconductor.org/openapi.json),
[README](../registry-next/README.md#api)). Plan:
[#328](https://github.com/seandavi/bioc-infrastructure/issues/328).

```sh
uvx --from 'git+https://github.com/seandavi/bioc-infrastructure#subdirectory=packages/registry-client' bioc-registry status
```

| Command | Answers |
|---|---|
| `status` | Is the registry healthy: its cron steps, coverage of release and devel, queues, and the publications still copied from bioconductor.org (`origin: bioconductor`) |
| `pkg NAME -v VER` | What is published of a package, the newest upstream build seen, and its files |
| `why NAME -v VER` | The gate's latest decision, rule by rule. For a blocked package also its failed jobs, all of them: the API does not say which ones the gate counted |
| `job ID` | One build job: verdict, commit, where its log and check output are, and the version's other jobs. `--log` or `--check` prints the log or the check output itself |
| `changes -v VER --since N` | What was published after revision `N`, and the revision to resume from |

`VER` is `3.24`, `release`, `devel` or `RELEASE_3_24`. A job `ID` is a GitHub Actions job id, as `why`
prints them.

- **`--json`** prints the registry's own response, except that `why` prints
  `{bioc_version, package, published, decision, failing_rules, failed_jobs, failure}`, and `job` adds
  `log` or `check_output` (text by file name) when asked for it.
- **`--url`**, or `BIOC_REGISTRY_URL`, names another registry. Both go after the command.
- **Exit status**: 0 when the registry answered, blocked package or not; 1 when it did not, or does not
  know the package or job (the reason is on stderr); 2 for a bad command line.
- **Published here is not always what bioconductor.org serves.** The registry is
  [partly in production](../registry-next/README.md): install packages from bioconductor.org, with
  BiocManager.

## Development

```sh
uv run pytest -q          # canned responses, no network
uv run ruff check
uv run pyright
```

The versioned path root (`/api/v1`) is in one constant, `API`, because it may move
([#344](https://github.com/seandavi/bioc-infrastructure/issues/344)).
