# Shared workflows

The release flow every Unio website repo uses: websitestrategy, ultraoffice, unio-software and
unioapp-com.

- A pull request runs one check, `ci / check`, which main requires.
- A merge to main deploys staging.
- Production deploys only when someone runs "Release to production" from main (Actions > Release to
  production > Run workflow).

Each repo keeps three short files that call the two workflows here at `@main`, so a change here
reaches all four at their next run.

| Repo file | Calls | Runs on |
| --- | --- | --- |
| `.github/workflows/ci.yml` (job `ci`) | `website-ci.yml` | every pull request |
| `.github/workflows/deploy-staging.yml` | `website-deploy.yml` with `environment: staging` | push to main, or by hand |
| `.github/workflows/release.yml` | `website-deploy.yml` with `environment: production` | by hand, from main only |

The inputs at the top of each workflow cover the differences between repos: npm or no Node
dependencies, a Ruby build, the build and check commands, and the Worker and account each deploy
must reach.

## What each repo needs

- GitHub environments `staging` and `production`, each limited to the `main` branch, each holding
  `CLOUDFLARE_API_TOKEN` (Workers deploy rights on that account) and `CLOUDFLARE_ACCOUNT_ID`. The
  deploy job names the environment itself, so GitHub reads these environment secrets before any
  repository secret of the same name.
- The repository variable `STAGING_ENABLED` set to `true` once the staging address is ready (behind
  Cloudflare Access where the site is not public). Until then a merge deploys nothing.
- `wrangler.jsonc` with the production Worker at its top level and staging under `env.staging`.

## Safety built in

- **Check deploy target**: before any deploy, the run works out the Worker name and account id
  wrangler will use (from a build plugin's `.wrangler/deploy/config.json`, else `wrangler.jsonc`
  and its env) and stops unless both match the caller's `worker-name` and `account-id`.
- **Main only**: the deploy job runs only on `refs/heads/main`, and each environment's branch rule
  says the same.
- **Who may release**: a production run of websitestrategy stops unless Steve or Clint started it.
  A re-run counts as started by whoever clicked it.
- **No overlap**: one deploy at a time per environment in each repo; a running deploy is never
  cancelled.
- Actions are pinned to commit SHAs.

## Scoped Unio releases

UltraOffice and Unio Software set `scoped-site-release: true`. Their runs keep no Cloudflare token
in GitHub. The design is in unio-infra's
[site credential design](https://github.com/myunio/unio-infra/blob/main/docs/sites-deploy-tokens.md).

- The **build** job checks out the site, runs its install and build command with no `id-token`
  permission, and uploads only `build-output` (default `dist`).
- The **bundle** job, also with no `id-token` and no secrets, checks out `GITHUB_SHA` again and
  bundles the Worker with Wrangler. Bundling can read any file an import names, even
  `/proc/self/environ`, so it runs only where nothing secret exists. That empty environment is the
  protection: the child process gets only `PATH` and an empty home. A bundle with any module
  beside `index.js` is refused, but that check is a backstop, since esbuild inlines some imports
  (`with { type: "text" }`) into `index.js` itself. The job installs no site dependencies, so a
  Worker that imports npm packages cannot release. The job passes
  `index.js`'s sha256 and the artifact's ID as job outputs; the release job downloads by that ID
  and refuses a bundle with any other hash.
- The **release** job checks out `GITHUB_SHA` again into `site/`, and this repository at the
  workflow's own commit (`job.workflow_sha`), refusing an empty SHA, into `release-tools/`. It
  downloads the bundle into `RUNNER_TEMP`. It downloads the build output into a new top-level
  directory of `site/`, refusing a name the checkout already has, even as a symlink. It then runs
  `.github/release/site-release.mjs`, which:
  - checks the Wrangler config: only the keys these sites use (no module rules, blobs, aliases,
    other Workers' bindings, tail consumers or Logpush), the caller's Worker and account,
    `workers_dev`, `preview_urls` and every `observability` setting off, assets exactly
    `./<build-output>`, and `main` a reviewed file outside it. It refuses committed symlinks;
  - installs Wrangler 4.164.0 and its whole dependency tree with `npm ci` from
    `.github/release/package-lock.json`, under `RUNNER_TEMP`, with an empty npm user config and no
    install scripts;
  - reads the Worker's deploy token, `<worker>-deploy-token` in `opentofu-state-unio`, through
    Google workload identity as `<worker>@opentofu-state-unio.iam.gserviceaccount.com` (provider
    `<worker>` in pool `github-tofu`);
  - uploads one version with `wrangler versions upload --no-bundle --secrets-file`: the bundle job's
    `index.js` as it is, so the process holding the token resolves no import. Wrangler runs from a
    work folder under `RUNNER_TEMP` that holds its config, with the assets named by absolute path,
    so neither it nor esbuild reads the site's `tsconfig.json` or `package.json`. It sets a new
    `FORM_LIMIT_KEY`, checks its `FORM_LIMITS` binding, and deploys that version at 100%.
- Google gives the token only to the site's own staging or release workflow on main, run inside
  this workflow on main. Google cannot tell one job from another, so only the release job may ask
  for an OIDC token: `build` and the plain `deploy` job grant `contents: read` alone, and `deploy`
  refuses a scoped Worker's name. Production also needs Steve's `workflow_dispatch`, first attempt.
- On staging, once `.github/site-release.json` sets `verifyHostname`, the release checks that `/`,
  `/site.css` and `/api/lead/` on each staging URL redirect to the Unio Access login. The staging
  URLs are in the script's `SITES` map, so a site cannot change them.
- Production also needs Steve to dispatch the tip of main whose staging release and staging check
  both passed.
- Production also needs `staging.leadVerified: true` in `.github/site-release.json`. A site sets it
  in a reviewed pull request (the file is Steve's in CODEOWNERS) only after a real contact
  submission from staging reached staging Outport, and says where it was seen. Every release
  refuses a missing or non-boolean value, so each site pins it before this check reaches it.
