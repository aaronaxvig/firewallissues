# firewallissues
An alternative view of issues documented by our favorite firewall vendor.

Feel free to host your own version, or use [the one I host](https://firewallissues.axvig.com/).

Inspired by [Pixi888's](https://www.reddit.com/user/Pixi888/) creation [bugidsearch.com](https://bugidsearch.com/).

## Data updates ##

The preferred way to add known and addressed issues for newly released versions
is to save the full issue-table HTML from the release notes webpage as a
reference file, then let the automated pipeline handle the rest.

### Workflow (preferred) ###

1. Navigate to the relevant Palo Alto Networks release notes page for the
   product and version you want to add.
2. Open DevTools, locate the `<table>` element containing the issue list, and
   copy its outer HTML.
3. Save the HTML as a file under `reference/<Product>/<addressed|known>/`.
   Name it with the exact version string and a `.html` extension
   (e.g. `reference/PAN-OS/addressed/11.1.13-h10.html`).
   Prisma Access Agent references use `PrismaAgent` (Windows/macOS),
   `PrismaAgent-Android`, `PrismaAgent-iOS`, or `PrismaAgent-Linux` as the
   product folder. These map to the website's `Prisma Access Agent` product
   names, with a platform suffix for Android, iOS, and Linux. Keep the
   version filename numeric (for example, `26.4.html`); the platform belongs
   in the product folder.
   GlobalProtect platforms use `GlobalProtect-Android`, `GlobalProtect-iOS`,
   and `GlobalProtect-Linux`; these folder names match their website product
   names directly. Use `GlobalProtect` for Windows/macOS release notes.
4. Optionally update `reference/urls.json` with the source URL for the page
   (currently tracked manually; the file is a reference for the deployment
   workflow).
5. Run `npm run update:generated`, then commit the reference HTML file(s) and
   `web/data/product-tree-manifest.json`, and submit a pull request.  Links that
   people share store positions in that list, so it is append-only and must be
   committed; the deployment fails if a new release is missing from it.

After a push to `main` (or a manual run from the Actions page), the Gitea
Actions deployment workflow automatically runs `npm run update:generated`,
which:
- Reads all reference HTML files from `reference/` and converts them to
  Markdown issue files in `web/data/issues/`.
- Regenerates `web/data/products.json` and the product-tree manifest.
- Runs the test suite before deploying the site.

After an intended change to how issues are displayed, run `npm run update:fixtures`
and review the changes it makes to `test/fixtures/`.

You can also run these steps locally:
```bash
npm run update:generated   # regenerate all derived files
npm test                   # verify everything is correct
```

### process.html ###

The `web/process.html` page is a browser-based manual testing tool that was
used historically to convert issue tables. It is **no longer the recommended
path** for data updates, but it remains available for one-off experimentation
or debugging the HTML-to-Markdown conversion logic.

### Notes ###

Generated files (`web/data/products.json`, `web/data/issues/`) are intentionally committed so a clone of the repository
contains a ready-to-serve snapshot of the website without requiring Node.js or
a build step. They may lag behind the reference source files when contributors
do not regenerate them before committing. The reference source files are
canonical; the Gitea deployment workflow regenerates the derived files before
testing and publishing the site, so the hosted version does not depend on the
committed snapshot being current.

Automated fetching of Palo Alto's website is deliberately slow, to avoid abuse of server resources: see [Crawler](#crawler).

Some data was collected early on when the HTMLTable -> Markdown code was kind of bad, so the formatting of the issue write-up tends to be bad on those.  Mostly PAN-OS 10 and 11 stuff.

## Crawler ##

`crawler/` keeps the PAN-OS reference files up to date.  Other products are still added by hand.

```bash
node crawler/cli.mjs plan      # show the queue; never uses the network
node crawler/cli.mjs step      # make at most one request, then exit
node crawler/cli.mjs review    # list pages that need a person to look
node crawler/cli.mjs publish   # open or update a pull request with new files
```

Run `step` from a timer; `crawler/systemd/` has example units.  Each run makes at most one request, and none within 5 minutes of the previous one, even if it
is started more often.  Once a day that request is for the sitemap, which is how new and changed pages are found.  Only
the page's HTML is requested, not its images or scripts.

- Order: releases missing from the site, releases with no reference file, changed known-issue pages, then changed
  addressed-issue pages.
- Palo Alto often gives every page for a PAN-OS version (such as 11.1) a new date at once, even if few or none of them
  really changed.  When more than 3 pages of one kind have new dates, only 3 are fetched: the newest release and the two
  checked longest ago.  If their issues are unchanged the rest are skipped until their dates change again; otherwise
  they are all fetched.  A small correction on a page outside the sample can be missed.
- A 403 or 429 response, or three errors in a row, stops all requests for at least 24 hours.
- A reference file is written only when its issues changed.  If a page looks wrong (different version in the heading,
  missing table, issue count down more than 20%) the file is left alone and the page is listed by `review`.
- Pages that list no issues are remembered, and checked again only when their date changes.

State and the raw pages are kept in `~/.local/state/firewallissues-crawler`.

`publish` puts everything the crawler has written since the last merge into one commit on top of `main`, rebuilds the
site and runs the tests in a temporary copy, and pushes to Gitea's `refs/for/main`, which opens a pull request.  While
that pull request is open, later runs update it.  Its description stays as it was on the first day; the commit message
always has the current list.  Only reference files and the append-only list behind shared
links (`web/data/product-tree-manifest.json`) are included.  If the tests fail the pull request says so.  If you
close it without merging, nothing is pushed until the crawler finds something new, and then everything is offered again.

### Setting it up ###

Use a separate clone, on a branch named `crawler-updates`.  `publish` resets that clone to match `main`, so it refuses
to run on any other branch or if anything besides reference files was changed.  Its `origin` must be a Gitea account
that can read the repository, with a token that has repository write scope:

```bash
git clone https://<bot>@git.example.com/<owner>/firewallissues.git /srv/firewallissues
cd /srv/firewallissues
git switch -c crawler-updates
git config user.name <bot>
git config user.email <bot address>
git config credential.helper "store --file <file with the token>"
npm ci
```

Then edit `User` and `WorkingDirectory` in both service files, and install the units:

```bash
sudo cp crawler/systemd/firewallissues-* /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now firewallissues-crawler.timer firewallissues-publish.timer
journalctl -u firewallissues-crawler -u firewallissues-publish    # one JSON line per run
```

To run either by hand, prefer `sudo systemctl start <service>`, so that the two cannot overlap.

## External references ##

The `external_refs.json` file allows for links to be added to other websites that have information or discussion about certain issues.

I have vague ideas of something similar for CVEs.

## Automatic deployment

The deployment workflow in
[`.gitea/workflows/deploy.yml`](.gitea/workflows/deploy.yml) syncs the
contents of `web/` to
`firewallissues-deploy@<DEPLOY_HOST>:/var/www/html/firewallissues/web/`.

Before the first deployment:

1. Enable Actions for the Gitea repository and make sure an `ubuntu-latest`
   runner is available.
2. Create a dedicated `firewallissues-deploy` account and SSH key pair. Install
   the public key for that account and give it ownership of
   `/var/www/html/firewallissues/web/`.
3. Add these repository Actions secrets in Gitea:

   - `DEPLOY_HOST`: the web server hostname or IP address as reached by the
     Actions runner.
   - `DEPLOY_SSH_KEY`: the complete private key, including its BEGIN and END
     lines.
   - `DEPLOY_KNOWN_HOSTS`: the web server's trusted SSH host-key line. Generate
     it from a trusted network with `ssh-keyscan -H <DEPLOY_HOST>`, then verify
     its fingerprint before saving it.

The deploy account only needs write access to the site's `web` directory.
