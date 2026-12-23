#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { loadState, MIN_INTERVAL_MS, planQueue, step } from './crawler.mjs';
import { parseSitemap, TIERS } from './panos.mjs';
import { publish } from './publish.mjs';

const USAGE = `Usage:
  node crawler/cli.mjs plan [--sitemap <file>]   Show the queue. Never uses the network.
  node crawler/cli.mjs step                      Make at most one request, then exit.
  node crawler/cli.mjs review                    List pages that need a person to look.
  node crawler/cli.mjs publish                   Open or update a pull request with new files.

Options:
  --state <dir>   Default: ~/.local/state/firewallissues-crawler`;

const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { sitemap: { type: 'string' }, state: { type: 'string' } },
});
const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const stateDir = values.state ?? join(
    process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'firewallissues-crawler'
);

switch (positionals[0]) {
    case 'plan': {
        const state = loadState(stateDir);
        const pages = values.sitemap ? parseSitemap(readFileSync(values.sitemap, 'utf8')) : state.sitemapPages;
        if (pages.length === 0) {
            console.error('No sitemap yet. Run "step" once, or pass --sitemap <file>.');
            process.exitCode = 1;
            break;
        }
        const { queue, held } = planQueue({ repoRoot, state, pages });
        for (const page of queue) {
            console.log([page.tier, page.version, page.type, page.lastmod.slice(0, 10), page.url].join('\t'));
        }
        const counts = TIERS.map(tier => `${tier} ${queue.filter(page => page.tier === tier).length}`);
        const hours = (queue.length * MIN_INTERVAL_MS / 3600000).toFixed(1);
        console.error(`\n${pages.length} PAN-OS issue pages in sitemap, ${queue.length} queued (${counts.join(', ')})`);
        console.error(`At least ${hours} hours of fetching. ${held} more pages have new dates and wait on a sample.`);
        break;
    }
    case 'step': {
        const result = await step({ repoRoot, stateDir });
        console.log(JSON.stringify(result));
        process.exitCode = result.action === 'error' ? 1 : 0;
        break;
    }
    case 'review':
        for (const [url, record] of Object.entries(loadState(stateDir).pages)) {
            if (record.result === 'review') {
                console.log(`${url}\n  ${record.reason}`);
            }
        }
        break;
    case 'publish':
        console.log(JSON.stringify(publish({ repoRoot, stateDir })));
        break;
    default:
        console.error(USAGE);
        process.exitCode = 2;
}
