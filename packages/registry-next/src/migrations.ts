// Schema migrations, as SQL in TypeScript so the same list runs under node --test and in the
// Worker (POST /admin/migrate) without a bundler rule for .sql files. Append only: never edit
// a migration that has been applied anywhere.
import type { Sql, TransactionSql } from "postgres";

// `online`: statements for a table in use, that cannot be in a transaction or would hold its locks too long
// in one. Each must be harmless to repeat, and to stop after.
export const MIGRATIONS: { id: string; sql: string; online?: string[] }[] = [
  {
    id: "0001_init",
    sql: `
-- Bytes we hold. A row exists only for an object that is in R2 at cas/{sha256}.
create table cas_objects (
  sha256      text primary key check (sha256 ~ '^[0-9a-f]{64}$'),
  md5         text check (md5 ~ '^[0-9a-f]{32}$'),   -- null until a full read computed it
  size_bytes  bigint not null,
  source_url  text,                                  -- where the bytes were copied from
  created_at  timestamptz not null default now()
);

-- One row per source tarball. Everything here is a fact about those bytes, so it never
-- changes and never depends on what a builder reports later.
create table package_versions (
  src_sha256    text primary key references cas_objects,
  package       text not null,
  version       text not null,
  description   jsonb not null,                -- every DESCRIPTION field, as read.dcf returns it
  files         jsonb not null default '{}',   -- inventory read from the tarball (hasNEWS, vignettes, ...)
  meta          jsonb not null default '{}',   -- reported by the builder, not readable from the tarball
  git_url       text,
  git_branch    text,
  git_commit    text,
  git_commit_at timestamptz,
  created_at    timestamptz not null default now()
);
create index package_versions_name on package_versions (package, version);

-- What is, or was, served where. The current version of a package in a repository is the row
-- with superseded_at null; older rows are what src/contrib/Archive/ serves.
create table publications (
  id            bigint generated always as identity primary key,
  bioc_version  text not null,                 -- '3.24', never 'release' or a universe name
  repo          text not null check (repo in ('bioc', 'data/annotation', 'data/experiment', 'workflows')),
  package       text not null,
  version       text not null,
  src_sha256    text not null references package_versions,
  origin        text not null check (origin in ('r-universe', 'bioc-build', 'bioconductor')),
  bioccheck     text,
  archs         text[] not null default '{}',  -- gate families that passed; empty for a seed
  published_at  timestamptz not null default now(),
  superseded_at timestamptz
);
create unique index publications_current on publications (bioc_version, repo, package)
  where superseded_at is null;
create index publications_history on publications (bioc_version, repo, package, published_at desc);

-- Binaries of a publication. The source tarball is publications.src_sha256.
create table published_artifacts (
  publication_id bigint not null references publications on delete cascade,
  os        text not null check (os in ('win', 'mac', 'linux', 'wasm')),
  r_minor   text not null default '',
  arch      text not null default '',
  distro    text not null default '',
  filename  text not null,
  sha256    text not null references cas_objects,
  added_at  timestamptz not null default now(),
  primary key (publication_id, os, r_minor, arch)
);

-- Every gate verdict that changed, with each rule's result (ADR 0011), so "why is X not
-- available" is a query.
create table gate_decisions (
  id            bigint generated always as identity primary key,
  bioc_version  text not null,
  repo          text not null,
  package       text not null,
  version       text not null,
  origin        text not null,
  propagate     boolean not null,
  archs         text[] not null default '{}',
  reasons       jsonb not null,
  decided_at    timestamptz not null default now()
);
create index gate_decisions_latest on gate_decisions (bioc_version, repo, package, decided_at desc);
`,
  },
  {
    id: "0002_bioc_versions",
    sql: `
-- Bioconductor versions and the R line each gates on, from bioconductor.org's config.yaml.
-- role resolves the symbolic release/devel paths; at most one row holds each.
create table bioc_versions (
  bioc_version text primary key,            -- '3.24'
  r_minor      text not null,               -- the R line that version gates on, '4.6'
  role         text check (role in ('release', 'devel')),
  updated_at   timestamptz not null default now()
);
create unique index bioc_versions_role on bioc_versions (role) where role is not null;
`,
  },
  {
    id: "0003_observations",
    sql: `
-- The r-universe universe that builds a version, from config.yaml's r_universe_* keys. It can
-- run ahead of role during a release roll.
alter table bioc_versions add column universe text check (universe in ('bioc', 'bioc-release'));
create unique index bioc_versions_universe on bioc_versions (universe) where universe is not null;

create table observations (
  universe text not null, digest text not null, obs_ts timestamptz not null, r2_key text not null,
  seen_at timestamptz not null default now(), processed_at timestamptz,
  primary key (universe, digest)
);
-- The newest observation's job verdicts: one row per (universe, package, config).
create table jobs (
  universe text not null, package text not null, config text not null,
  bioc_version text, version text, r text, "check" text, time_s integer, job bigint, artifact text,
  obs_ts timestamptz not null,
  primary key (universe, package, config)
);
-- Package names published outside this registry (CRAN, Bioconductor repositories this registry
-- does not hold yet), for the gate's deps rule.
create table known_external_deps (
  bioc_version text not null, name text not null, primary key (bioc_version, name)
);
create index publications_src on publications (src_sha256);
create index published_artifacts_sha on published_artifacts (sha256);
`,
  },
  {
    id: "0004_books",
    sql: `
-- Books are a fifth repository on bioconductor.org, and r-universe builds them in the same
-- universes as software.
alter table publications drop constraint publications_repo_check;
alter table publications add constraint publications_repo_check
  check (repo in ('bioc', 'data/annotation', 'data/experiment', 'workflows', 'books'));
`,
  },
  {
    id: "0005_gate_decisions_version",
    sql: `
-- recordDecisions() reads the latest decision of one package version. Without version and id in
-- the key, that probe sorts every older version's decisions of the package to find it.
create index gate_decisions_version on gate_decisions (bioc_version, repo, package, version, decided_at desc, id desc);
`,
  },
  {
    id: "0006_job_runs",
    sql: `
-- poll() inserts an observation unparsed; observe() parses it and records its jobs once, setting
-- this. Every observation before this migration had its jobs recorded on insert.
alter table observations add column recorded_at timestamptz;
update observations set recorded_at = seen_at;

-- Every build job ever seen, append only: a row is inserted on first sight and afterwards only
-- last_obs_ts moves. jobs stays the newest observation's verdicts.
create table job_runs (
  builder      text not null default 'r-universe',
  universe     text not null,
  job          bigint not null,             -- the GitHub Actions job id
  package      text,
  version      text,
  src_sha256   text,
  config       text,
  r            text,
  "check"      text,
  time_s       integer,
  artifact     text,                        -- the GitHub Actions artifact id
  bioc_version text,
  commit       text,                        -- RemoteSha, or the failed commit
  failure      boolean not null default false,  -- from _failure: a newer commit's failed build
  built_at     timestamptz,                 -- _created
  expires_at   timestamptz,                 -- _expires: when the artifact goes upstream
  first_obs_ts timestamptz not null,
  last_obs_ts  timestamptz not null,
  primary key (builder, universe, job)
);
create index job_runs_package on job_runs (universe, package, first_obs_ts);

-- What is still to be copied from GitHub before it expires there: a job's log (and the build
-- environment read from it) and its check artifact's text.
create table capture_queue (
  builder         text not null default 'r-universe',
  universe        text not null,
  job             bigint not null,
  kind            text not null check (kind in ('log', 'check')),
  artifact        text,
  status          text not null default 'pending' check (status in ('pending', 'done', 'gone')),
  attempts        integer not null default 0,
  next_attempt_at timestamptz not null default now(),
  expires_at      timestamptz,
  last_error      text,
  done_at         timestamptz,
  lease           uuid,                     -- the drain holding the row (capture.ts claim())
  primary key (builder, universe, job, kind)
);
create index capture_queue_due on capture_queue (next_attempt_at, expires_at) where status = 'pending';
`,
  },
  {
    id: "0007_jobs_repo",
    sql: `
-- The repository a job's package belongs to, so checks.json lists a package with jobs that was
-- never gated (no source tarball: its source build failed). Null until the next observation.
alter table jobs add column repo text;
`,
  },
  {
    id: "0008_revisions",
    // Amended before it was first applied anywhere (#259): revisions are per version, not per
    // (version, repository), since a repository is an attribute of a publication.
    sql: `
-- Each version's publication revision (ADR 0015): publish() and addBinaries() increment it in the
-- transaction that changes a publication and stamp that row with it, so "changed since N" is the
-- current rows with revision > N. Everything published before this is revision 1.
create table version_revisions (
  bioc_version text primary key,
  revision     bigint not null
);
insert into version_revisions (bioc_version, revision)
  select distinct bioc_version, 1 from publications;
alter table publications add column revision bigint not null default 1;
alter table publications alter column revision drop default;
create index publications_revision on publications (bioc_version, revision) where superseded_at is null;
`,
  },
  {
    id: "0009_repo_is_an_attribute",
    sql: `
-- A publication's identity is (bioc_version, package); repo is an attribute of it (#259). Where
-- one package has two current rows, keep one: not the bioc row when another exists (bioc was the
-- fallback for a record r-universe did not classify), then the newest.
update publications set superseded_at = now() where id in (
  select id from (select id, row_number() over (partition by bioc_version, package
      order by repo = 'bioc', published_at desc, id desc) as n
    from publications where superseded_at is null) x
  where n > 1);
drop index publications_current;
create unique index publications_current on publications (bioc_version, package) where superseded_at is null;
drop index publications_history;
create index publications_history on publications (bioc_version, package, published_at desc);
-- A package's latest decision, whatever repository it was decided under.
drop index gate_decisions_latest;
create index gate_decisions_latest on gate_decisions (bioc_version, package, decided_at desc, id desc);
drop index gate_decisions_version;
create index gate_decisions_version on gate_decisions (bioc_version, package, version, decided_at desc, id desc);
`,
  },
  {
    id: "0010_cron_state",
    sql: `
-- Each cron step's last outcome (refresh, versions, poll/{universe}, observe/{universe}, capture),
-- upserted every time the step runs, for GET /status (#265). Public, so a classification and
-- counts only, never an error message.
create table cron_state (
  step   text primary key,
  at     timestamptz not null,
  ok     boolean not null,
  code   text,
  counts jsonb not null
);
`,
  },
  {
    id: "0011_linux_binaries",
    sql: `
-- Linux binaries in the ADR 0018 layout (#271). A Linux binary's slot names its distribution, so
-- a second one is a new slot, not a replacement.
alter table published_artifacts drop constraint published_artifacts_pkey;
alter table published_artifacts add primary key (publication_id, os, r_minor, arch, distro);
-- r-universe's record of the binary: its check verdict (OK, NOTE, WARNING, ERROR, FAIL), when it
-- was built and the GitHub Actions run. Null for binaries stored before this migration.
alter table published_artifacts add column "check" text, add column built_at timestamptz,
  add column build_url text;

-- Did a binary install and load in an image (ADR 0018: a compiled Linux binary is listed only
-- after it loads in the bioconductor_docker image of its version and architecture). One row per
-- (binary, image digest), replaced when checked again.
create table binary_checks (
  sha256     text not null references cas_objects,
  image      text not null,              -- 'bioconductor/bioconductor_docker@sha256:<digest>'
  image_tag  text,                       -- 'devel', as the checker pulled it
  arch       text,                       -- CRAN's spelling: x86_64, arm64
  ok         boolean not null,
  detail     text,                       -- the tail of the error, at most 2000 characters
  checked_at timestamptz not null default now(),
  primary key (sha256, image)
);
`,
  },
  {
    id: "0012_biocviews_vocab",
    sql: `
-- The biocViews term hierarchy each version's tree.json is rendered from (#256), read by refresh
-- from Bioconductor/biocViews' inst/dot/biocViewsVocab.dot at the version's branch (devel, or
-- RELEASE_x_y). edges is {parent: [children]}, children in the file's order. Replaced whole.
create table biocviews_vocab (
  bioc_version text primary key,
  ref          text not null,
  edges        jsonb not null,
  fetched_at   timestamptz not null default now()
);
`,
  },
  {
    id: "0013_failed_build_versions",
    sql: `
-- A failed build's Bioconductor version was taken from its record's RemoteRef, which is the
-- retained older source's (Cepo's 3.24 failure was recorded as 3.23), and a failure-only
-- record's jobs were recorded as builds, without the failure's version and commit (BAGS) (#316).
-- Forget those versions, and capture each failed build's log again: it is in the bucket, so the
-- drain reads it there, without GitHub, and sets the version the log itself names.
update job_runs set bioc_version = null where failure;
update capture_queue q set status = 'pending', next_attempt_at = now(), done_at = null, lease = null
  from job_runs r
  where r.failure and (q.builder, q.universe, q.job) = (r.builder, r.universe, r.job)
    and q.kind = 'log' and q.status = 'done';
-- Record and plan each universe's newest observation again: recordObservation now turns a job
-- recorded as a build into the failure it was, and requeues its log the same way.
update observations o set recorded_at = null, processed_at = null
  from (select distinct on (universe) universe, digest from observations
    order by universe, obs_ts desc, seen_at desc) n
  where (o.universe, o.digest) = (n.universe, n.digest);
`,
  },
  {
    id: "0014_pointer_sync",
    sql: `
-- Per repository, the package-file pointer changes (pkg/ in the bucket) its last rewrite left
-- undone for lack of budget; /status reports them until a backfill brings them to zero.
create table pointer_sync (
  bioc_version text not null,
  repo text not null,
  pending int not null,
  synced_at timestamptz not null default now(),
  primary key (bioc_version, repo)
);
`,
  },
  {
    id: "0015_workflow_dispatches",
    sql: `
-- The last workflow_dispatch the cron sent per GitHub workflow (dispatch.ts, #327), and for
-- checks-publish the live versions' revisions it was sent for.
create table workflow_dispatches (
  workflow  text primary key,           -- the workflow file, 'checks-publish.yml'
  at        timestamptz not null,
  revisions jsonb not null default '{}' -- {bioc_version: revision}
);
`,
  },
  {
    id: "0016_build_runs",
    sql: `
-- Builds read from an allowlisted builder's GitHub Actions runs (intake.ts, #297): one row per
-- run attempt, holding its record.json (build record v2, #288) and what the registry decided.
create table build_runs (
  gh_repo     text not null,
  run_id      bigint not null,
  run_attempt int not null,
  builder     text not null,                 -- the allowlist entry's id
  status      text not null check (status in ('ingested', 'refused', 'failed')),
  trust       text check (trust in ('report', 'publish')),  -- the registry's, never the record's; null when refused
  reasons     jsonb not null default '[]',   -- why trust is below the builder's, or why refused
  error       text,                          -- a failed ingest's, retried by the sweep
  tries       int not null default 1,
  head_branch text,
  package     text,
  version     text,
  src_sha256  text references cas_objects,
  record      jsonb,                         -- record.json as read, null when there was none
  first_seen_at timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  primary key (gh_repo, run_id, run_attempt)
);
create index build_runs_package on build_runs (package, version);

-- Every package file a run's record names, once its bytes are in cas/. Keyed by artifact, not
-- by (os, distro, arch, R): two configs can build the same file name (#297).
create table build_files (
  gh_repo     text not null,
  run_id      bigint not null,
  run_attempt int not null,
  artifact    text not null,
  config      text,                          -- 'source' for the tarball
  file        text not null,
  sha256      text not null references cas_objects,
  os          text,
  distro      text,
  arch        text,
  r_version   text,
  "check"     text,
  image       text,
  source_sha256 text,
  primary key (gh_repo, run_id, run_attempt, artifact),
  foreign key (gh_repo, run_id, run_attempt) references build_runs on delete cascade
);
`,
  },
  {
    id: "0017_pushed_builds",
    sql: `
-- Builds pushed by a builder (push.ts, #166) share build_runs with the pulled ones: 'incomplete'
-- until every file the record names is in cas/, then 'stored'.
alter table build_runs drop constraint build_runs_status_check,
  add constraint build_runs_status_check
    check (status in ('ingested', 'refused', 'failed', 'incomplete', 'stored')),
  add column received_at timestamptz,        -- the record's first push; null when only ever pulled
  add column stored_at timestamptz;          -- when the last file was in, and the receipt first given
create index build_runs_run on build_runs (run_id, run_attempt);
`,
  },
  {
    id: "0018_publish_pushed_builds",
    sql: `
-- Applied before the Worker that needs it takes traffic, so the one before runs on it for a while: only
-- additions, and nothing that reads a table while it holds the table's lock (0019 does that part).
-- What the registry decided about a stored build of an assigned package (builds.ts), with every rule's
-- result: null until it was looked at, 'waiting' while it is looked at again, 'failed' once it no longer is.
alter table build_runs
  add column outcome text,
  add column decision jsonb,                   -- [{rule, ok, detail}], public
  add column decided_at timestamptz,
  add column attempts int not null default 0;  -- times taken up in a row without coming to an end
alter table build_runs add constraint build_runs_outcome_check
  check (outcome in ('published', 'waiting', 'superseded', 'rejected', 'failed')) not valid;
-- The build a publication came from, '<run_id>-<run_attempt>', whose builder is then its origin.
alter table publications add column build_id text;
alter table publications drop constraint publications_origin_check,
  add constraint publications_origin_check
    check (origin in ('r-universe', 'bioc-build', 'bioconductor') or build_id is not null) not valid;
-- ASSIGNMENTS (record.ts) as the cron last saw it (syncAssignments()), where publish() can check it.
create table assignments (
  bioc_version text not null,
  package      text not null,
  builder      text not null,
  primary key (bioc_version, package)
);
`,
  },
  {
    id: "0019_publish_pushed_builds_online",
    sql: "",
    // The first undoes an index that a call stopped half way left unusable.
    online: [
      "drop index concurrently if exists publications_build",
      "create unique index concurrently publications_build on publications (build_id) where build_id is not null",
      "alter table build_runs validate constraint build_runs_outcome_check",
      "alter table publications validate constraint publications_origin_check",
    ],
  },
  {
    id: "0020_archive_packages",
    sql: `
-- The VIEWS file of each repository of the archived releases, up to 3.22 (archive.ts, #302). The
-- file itself is in cas/. sha256 is null where bioconductor.org has no VIEWS for the repository.
create table archive_views (
  bioc_version text not null references bioc_versions,
  repo         text not null check (repo in ('bioc', 'data/annotation', 'data/experiment', 'workflows', 'books')),
  source_url   text not null,
  sha256       text references cas_objects,
  imported_at  timestamptz not null default now(),   -- when it was read, not when anything was published
  primary key (bioc_version, repo)
);
-- One row per VIEWS record. A release can list a package in two repositories, and one file lists
-- a package at two versions, so neither is an error and every record is kept.
create table archive_packages (
  bioc_version text not null,
  repo         text not null,
  package      text not null,
  version      text not null,
  description  jsonb not null,                       -- the record's fields, as parseDcf returns them
  primary key (bioc_version, package, repo, version),
  foreign key (bioc_version, repo) references archive_views
);
create index archive_packages_package on archive_packages (package);

-- When a version was, or is due to be, released; null until config.yaml's release_dates says.
alter table bioc_versions add column released date;

-- What each release listed, archived or not: the one place to ask questions across releases. One
-- row per archive record, and per current publication from 3.23 on. has_source: there is a source
-- tarball of that version (for an archived release, VIEWS names one). VIEWS keeps the records of
-- packages removed during a release, without a source.ver, so listed is not installable. It is
-- compared by file name, within the package's records, because one file (greengenes13.5MgDb in 3.5
-- and 3.6) puts the newer version's source.ver on the older one's record.
create view release_packages as
select a.bioc_version, a.repo, a.package, a.version, 'archive' as origin,
  coalesce(max(a.description->>'source.ver') over (partition by a.bioc_version, a.repo, a.package)
    = 'src/contrib/' || a.package || '_' || a.version || '.tar.gz', false) as has_source,
  a.description->>'MD5sum' as md5, a.description->>'git_url' as git_url,
  a.description->>'git_branch' as git_branch, a.description->>'git_last_commit' as git_commit, a.description
from archive_packages a
union all
select p.bioc_version, p.repo, p.package, p.version, p.origin, true,
  c.md5, v.git_url, v.git_branch, v.git_commit, v.description
from publications p
join package_versions v on v.src_sha256 = p.src_sha256
join cas_objects c on c.sha256 = p.src_sha256
where p.superseded_at is null;
`,
  },
  {
    id: "0021_retention",
    sql: `
-- What the retention queries need (retention.ts, #386). Columns and unchecked constraints only: no table is
-- read or rewritten under its lock (0022 does the reading), and the Worker of before runs on it.
-- The Bioconductor version of a pushed build's branch, null while no version is known for it. The cron fills
-- it where it is null (fillBuildVersions(), builds.ts): the rows of before, and those the Worker of before
-- still writes.
alter table build_runs add column bioc_version text;
-- A file that retention deleted: the row stays and says when, its sha256 moves to expired_sha256, and with it
-- goes the reference that keeps the cas_objects row. (An unfinished build has no build_files rows.)
alter table build_files alter column sha256 drop not null,
  add column expired_at timestamptz, add column expired_sha256 text,
  add constraint build_files_expired_check check (num_nonnulls(sha256, expired_sha256) = 1
    and (expired_at is null) = (expired_sha256 is null)) not valid;
alter table published_artifacts alter column sha256 drop not null,
  add column expired_at timestamptz, add column expired_sha256 text,
  add constraint published_artifacts_expired_check check (num_nonnulls(sha256, expired_sha256) = 1
    and (expired_at is null) = (expired_sha256 is null)) not valid;
-- A capture's size in the bucket, as stored (gzipped); env_bytes, on a log's row, that of the build
-- environment read from it, null when it named none. Both null for what was stored before this, until
-- POST /admin/capture-sizes. An expired one stays 'done': it was captured, and 'gone' is lost upstream.
alter table capture_queue add column bytes bigint, add column env_bytes bigint, add column expired_at timestamptz;
`,
  },
  {
    id: "0022_retention_online",
    sql: "",
    // Who refers to a file, asked for one file at a time. Dropped first, as in 0019.
    online: [
      "drop index concurrently if exists build_files_sha256",
      "create index concurrently build_files_sha256 on build_files (sha256)",
      "drop index concurrently if exists build_runs_src_sha256",
      "create index concurrently build_runs_src_sha256 on build_runs (src_sha256)",
      "alter table build_files validate constraint build_files_expired_check",
      "alter table published_artifacts validate constraint published_artifacts_expired_check",
    ],
  },
  {
    id: "0023_job_build",
    sql: `
-- A pushed build's jobs are in job_runs too (push.ts, #384), under its builder's id in both builder and
-- universe, with their outputs in capture_queue as 'done'. This is the build, '<run_id>-<run_attempt>'; null
-- for r-universe's jobs.
alter table job_runs add column build_id text;
`,
  },
  {
    id: "0024_waiting_builds",
    sql: `
-- r-universe's builds that pass every rule but deps, and their files, copied while they wait (waiting.ts,
-- #387). A build is its source package. waiting: that is still so, as of the newest observation. replaced_at:
-- since when r-universe has shown another build of the package in its place; null while it shows this one.
create table waiting_builds (
  bioc_version  text not null,
  package       text not null,
  src_sha256    text not null,
  version       text not null,
  waiting       boolean not null default true,
  first_seen_at timestamptz not null default now(),
  replaced_at   timestamptz,
  primary key (bioc_version, package, src_sha256)
);
-- One row per file: wanted is what r-universe calls it, sha256 the same once it was copied. wanted is the
-- build's reference to the file, which retention.ts reads: the file can be in cas/ before it is copied.
create table waiting_files (
  bioc_version    text not null,
  package         text not null,
  src_sha256      text not null,
  wanted          text not null,
  sha256          text references cas_objects check (sha256 = wanted),
  attempts        int not null default 0,
  next_attempt_at timestamptz not null default now(),
  last_error      text,
  primary key (bioc_version, package, src_sha256, wanted),
  foreign key (bioc_version, package, src_sha256) references waiting_builds on delete cascade
);
create index waiting_files_sha256 on waiting_files (sha256);
-- When the plan that an observation's waiting builds were last recorded from was begun; null while they are
-- not recorded. Null for the newest one of before this too, which
-- observe() therefore plans once more: its builds could otherwise be replaced before they were ever listed.
alter table observations add column waiting_at timestamptz;
`,
  },
  {
    id: "0025_retention_reports",
    sql: `
-- What the cleanup's dry run found (cleanup.ts, #388), a row per run. 'due': what retention.ts says is due, by
-- class and builder. 'store': cas/ listed and compared with cas_objects over several calls, 'after' being the
-- last name compared, and 'report' all it found so far. finished_at is null while a run is under way, one at a
-- time of each kind, and stays null when a 'due' run failed.
create table retention_reports (
  id          bigint generated always as identity primary key,
  kind        text not null check (kind in ('due', 'store')),
  started_at  timestamptz not null default now(),
  finished_at timestamptz,
  after       text,
  report      jsonb not null
);
create unique index retention_reports_open on retention_reports (kind) where finished_at is null;
`,
  },
  {
    id: "0026_replan",
    sql: `
-- Set, to a new value each time, when what the gate goes by changed in the registry itself (planAgain(),
-- store.ts, #230): the newest observation of the version's universe is then planned again. observe() ends by
-- setting it back to null, if it is still the value it read before it planned.
alter table bioc_versions add column replan uuid;
`,
  },
  {
    id: "0027_unresolvable",
    sql: `
-- When setKnownExternal() last replaced a version's external names; null until it next does.
alter table bioc_versions add column names_at timestamptz;
-- The current publications whose hard dependencies cannot be resolved (unresolvable.ts, #168), per version
-- r-universe builds: [{package, version, origin, needs}], null when the version had no external names to check
-- against. revision and names_at are what was checked, so that nothing is checked twice.
create table unresolvable (
  bioc_version text primary key references bioc_versions,
  revision     bigint not null,
  names_at     timestamptz,
  packages     jsonb,
  checked_at   timestamptz not null default now()
);
`,
  },
  {
    id: "0028_repo_writes",
    sql: `
-- The repositories whose files are to be written, and are not yet (due.ts, #369). wanted goes up by one in every
-- transaction that changes what a repository's files show (markDue(), store.ts); written is what it was when the
-- last whole rewrite began, so the repository is due while wanted is higher. tried_at: when one last began.
create table repo_writes (
  bioc_version text not null,
  repo         text not null,
  wanted       integer not null default 0,
  written      integer not null default 0,
  tried_at     timestamptz,
  primary key (bioc_version, repo)
);
-- One row: until when one cron tick alone may write repository files. No row: no tick has asked yet, so the Worker
-- of before, which does not ask, may still be writing.
create table repo_writer (
  one          boolean primary key default true check (one),
  leased_until timestamptz not null
);
`,
  },
  {
    id: "0029_candidates",
    sql: `
-- What a repository index needs to list a waiting build (waiting.ts, #440): {description, binaries}. Null for one
-- recorded before this, until its universe is next observed.
alter table waiting_builds add column detail jsonb;
-- The fields a repository index needs of a pushed build's source package, read from it once it is wanted
-- (candidates.ts): null until then, {} when it cannot be used.
alter table build_runs add column description jsonb;
-- The build of each package that build jobs take dependencies from (candidates.ts): the newest version from any
-- trusted builder, whatever the gate says. build_id is a pushed build's. since: from when the repository's files had this version, null
-- until they do; another build of the same version does not change it.
create table candidates (
  bioc_version text not null references bioc_versions,
  package      text not null,
  version      text not null,
  builder      text not null,
  build_id     text,
  src_sha256   text not null references cas_objects,
  description  jsonb not null,
  binaries     jsonb not null,
  since        timestamptz,
  primary key (bioc_version, package)
);
`,
  },
  {
    id: "0030_rendered_documents",
    sql: `
-- What came of rendering a source package's documents (rendered.ts, #353), a row per document. renderer: the version of
-- the renderer that tried last, so a higher one makes them again. status none: the package has no NEWS; missed: the try
-- said nothing about the package (no download, no container), so there is another a day later. reason: of a failed or missed
-- one. bytes: of the object at rendered/{src_sha256}/{doc}; null when there is none. Both keep the one made before.
create table rendered_documents (
  src_sha256  text not null references package_versions,
  doc         text not null check (doc in ('manual.pdf', 'citation.html', 'NEWS')),
  renderer    int not null,
  status      text not null check (status in ('ok', 'failed', 'none', 'missed')),
  reason      text check ((reason is not null) = (status in ('failed', 'missed'))),
  bytes       bigint,
  rendered_at timestamptz not null default now(),
  primary key (src_sha256, doc)
);
`,
  },
];

// Applies pending migrations in order, each with `sql` in a transaction of its own, under an advisory lock so
// two callers cannot interleave. Never several in one: locks kept from one migration to the next deadlocked
// with the Worker's own queries, which take the same tables in another order (rehearsed 2026-12-23, #392). An
// `online` one is run statement by statement, each on its own, and noted once all are done. Returns the ids
// it applied.
export async function migrate(sql: Sql, list = MIGRATIONS): Promise<string[]> {
  const applied: string[] = [];
  const pending = async (db: Sql | TransactionSql) => {
    const done = new Set((await db`select id from schema_migrations`).map((r) => r.id as string));
    return list.filter((m) => !done.has(m.id));
  };
  for (;;) {
    const ran = await sql.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(7203113)`;
      // A migration waiting for a table's lock holds up every query that comes after it. So give up
      // soon: the transaction rolls back, nothing of it is applied, and the call can be made again.
      await tx`set local lock_timeout = '5s'`;
      await tx`create table if not exists schema_migrations (
        id text primary key, applied_at timestamptz not null default now())`;
      const [m] = await pending(tx);
      if (!m || m.online) return null;
      await tx.unsafe(m.sql);
      await tx`insert into schema_migrations (id) values (${m.id})`;
      return m.id;
    }) as string | null;
    if (ran) {
      applied.push(ran);
      continue;
    }
    const [next] = await pending(sql);
    if (!next) return applied;
    if (!next.online) continue;
    for (const statement of next.online) await sql.unsafe(statement);
    await sql`insert into schema_migrations (id) values (${next.id}) on conflict do nothing`;
    applied.push(next.id);
  }
}
