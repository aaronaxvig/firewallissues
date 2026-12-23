/** Disk state, rate limiting, and the single-request "step". */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { buildQueue, evaluatePage, parseSitemap } from './panos.mjs';

export const SITEMAP_URL = 'https://docs.paloaltonetworks.com/sitemap.xml';
export const MIN_INTERVAL_MS = 5 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 60 * 1000;
const MAX_CONSECUTIVE_ERRORS = 3;
const ADDRESSED_REFRESHES_PER_DAY = 5;
const USER_AGENT = process.env.CRAWLER_USER_AGENT || 'release-notes-fetcher/1.0';

const iso = ms => new Date(ms).toISOString();

function writeAtomic(path, content) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(`${path}.tmp`, content);
    renameSync(`${path}.tmp`, path);
}

export function loadState(stateDir) {
    const path = join(stateDir, 'state.json');
    // A corrupt file throws on purpose: starting over would refetch everything.
    return existsSync(path)
        ? JSON.parse(readFileSync(path, 'utf8'))
        : { pages: {}, sitemapPages: [], consecutiveErrors: 0 };
}

const saveState = (stateDir, state) =>
    writeAtomic(join(stateDir, 'state.json'), `${JSON.stringify(state, null, 2)}\n`);

function listVersions(root, extension) {
    const keys = [];
    for (const type of ['addressed', 'known']) {
        const directory = join(root, type);
        for (const name of existsSync(directory) ? readdirSync(directory) : []) {
            if (name.endsWith(extension)) {
                keys.push(`${type}/${name.slice(0, -extension.length)}`);
            }
        }
    }
    return keys;
}

export function readRepository(repoRoot) {
    const root = join(repoRoot, 'reference', 'PAN-OS');
    const dates = new Map();
    try {
        const log = execFileSync(
            'git', ['log', '--format=@%cI', '--name-only', '--relative', '--', '.'],
            { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] }
        );
        let date = '';
        for (const line of log.split('\n')) {
            if (line.startsWith('@')) {
                date = line.slice(1);
            } else if (line.endsWith('.html') && !dates.has(line.slice(0, -5))) {
                dates.set(line.slice(0, -5), date);
            }
        }
    } catch {
        // Not a git checkout: existing references count as up to date.
    }
    return {
        references: new Map(listVersions(root, '.html').map(key => [key, dates.get(key) ?? ''])),
        published: new Set(listVersions(join(repoRoot, 'web', 'data', 'issues', 'PAN-OS'), '.md')),
    };
}

export function planQueue({ repoRoot, state, pages = state.sitemapPages, now = Date.now(), capped = true }) {
    const usedToday = state.refreshes?.day === iso(now).slice(0, 10) ? state.refreshes.count : 0;
    return buildQueue({
        pages,
        records: state.pages,
        addressedRefreshesLeft: capped ? Math.max(0, ADDRESSED_REFRESHES_PER_DAY - usedToday) : Infinity,
        ...readRepository(repoRoot),
    });
}

function acquireLock(stateDir) {
    mkdirSync(stateDir, { recursive: true });
    const path = join(stateDir, 'lock');
    const create = () => writeFileSync(path, String(process.pid), { flag: 'wx' });
    try {
        create();
    } catch (error) {
        if (error.code !== 'EEXIST') {
            throw error;
        }
        const pid = Number(readFileSync(path, 'utf8'));
        try {
            process.kill(pid, 0);
            return null;
        } catch (killError) {
            if (killError.code === 'EPERM') {
                return null;
            }
        }
        rmSync(path);
        create();
    }
    return () => rmSync(path, { force: true });
}

/** Makes at most one HTTP request, and none within MIN_INTERVAL_MS of the last. */
export async function step(options) {
    const release = acquireLock(options.stateDir);
    if (!release) {
        return { action: 'busy' };
    }
    try {
        return await runStep(options);
    } finally {
        release();
    }
}

async function runStep({ repoRoot, stateDir, fetch = globalThis.fetch, now = Date.now() }) {
    const state = loadState(stateDir);
    if (state.pausedUntil && now < Date.parse(state.pausedUntil)) {
        return { action: 'paused', until: state.pausedUntil, reason: state.pauseReason };
    }
    if (state.lastRequestAt && now - Date.parse(state.lastRequestAt) < MIN_INTERVAL_MS) {
        return { action: 'waiting', until: iso(Date.parse(state.lastRequestAt) + MIN_INTERVAL_MS) };
    }

    const sitemapDue = !state.sitemapFetchedAt || now - Date.parse(state.sitemapFetchedAt) >= DAY_MS;
    const page = sitemapDue ? null : planQueue({ repoRoot, state, now })[0];
    if (!sitemapDue && !page) {
        return { action: 'idle' };
    }
    const url = page?.url ?? SITEMAP_URL;

    // Saved before the request so a crash cannot cause a rapid retry.
    state.lastRequestAt = iso(now);
    saveState(stateDir, state);

    let status = 0;
    let body;
    let problem;
    let retryAfter = null;
    try {
        const response = await fetch(url, {
            headers: { 'user-agent': USER_AGENT },
            redirect: 'manual',
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        status = response.status;
        retryAfter = response.headers.get('retry-after');
        if (status === 200) {
            body = await response.text();
        } else {
            problem = `HTTP ${status}`;
        }
    } catch (error) {
        problem = error.message;
    }

    let sitemapPages;
    if (body !== undefined && !page) {
        sitemapPages = parseSitemap(body);
        if (sitemapPages.length === 0) {
            problem = 'sitemap contained no PAN-OS issue pages';
        }
    }

    if (problem) {
        return recordProblem({ state, stateDir, url, page, status, problem, retryAfter, now });
    }

    state.consecutiveErrors = 0;
    delete state.pausedUntil;
    delete state.pauseReason;

    if (!page) {
        state.sitemapPages = sitemapPages;
        state.sitemapFetchedAt = iso(now);
        saveState(stateDir, state);
        return { action: 'sitemap', pages: sitemapPages.length };
    }

    writeAtomic(join(stateDir, 'raw', page.type, `${page.version}.html`), body);
    const referencePath = join(repoRoot, 'reference', 'PAN-OS', page.type, `${page.version}.html`);
    const existing = existsSync(referencePath) ? readFileSync(referencePath, 'utf8') : undefined;
    const { html, ...outcome } = await evaluatePage({ html: body, version: page.version, type: page.type, existing });
    if (html) {
        writeAtomic(referencePath, html);
    }

    state.pages[url] = { lastmod: page.lastmod, fetchedAt: iso(now), ...outcome };
    delete state.failures?.[url];
    if (page.tier === 'addressed-changed') {
        const day = iso(now).slice(0, 10);
        state.refreshes = { day, count: (state.refreshes?.day === day ? state.refreshes.count : 0) + 1 };
    }
    saveState(stateDir, state);
    return { action: 'page', url, version: page.version, type: page.type, tier: page.tier, ...outcome };
}

function recordProblem({ state, stateDir, url, page, status, problem, retryAfter, now }) {
    const refused = status === 403 || status === 429;
    if (page && !refused) {
        const gone = status === 404 || status === 410 || (status >= 300 && status < 400);
        state.failures ??= {};
        state.failures[url] = (state.failures[url] ?? 0) + 1;
        if (gone || state.failures[url] >= MAX_CONSECUTIVE_ERRORS) {
            // Flag it and move on, so one bad page cannot block the queue.
            state.pages[url] = { lastmod: page.lastmod, fetchedAt: iso(now), result: 'review', reason: problem };
            delete state.failures[url];
        }
    }
    state.consecutiveErrors = (state.consecutiveErrors ?? 0) + 1;

    if (refused || state.consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
        const seconds = Number(retryAfter);
        const requested = retryAfter === null
            ? 0
            : Number.isFinite(seconds) ? seconds * 1000 : (Date.parse(retryAfter) - now || 0);
        state.pausedUntil = iso(now + Math.max(DAY_MS, requested));
        state.pauseReason = `${problem} from ${url}`;
        state.consecutiveErrors = 0;
    }
    saveState(stateDir, state);
    return { action: 'error', url, reason: problem, pausedUntil: state.pausedUntil };
}
