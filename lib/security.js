'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { compareVersions, repositoryJson } = require('./updates');
const { formatLocal } = require('./time');
const { watch, writeState, findingKey } = require('./security-watch');

/**
 * Security check of the host pi-agent runs on (tool security_check), stage 1: known malicious and vulnerable
 * package versions (OSV.dev), where the adapters come from, and the configuration of the host. It only reads and only
 * warns: it never deletes or changes a package. It finds what is known or looks suspicious; it does not prove that
 * the system is clean, and a malicious adapter runs with the same rights as pi-agent.
 *
 * - Inventory: package-lock.json in the ioBroker root of the host (all packages with versions; for each the adapters
 *   that pull it in), no network.
 * - OSV.dev querybatch (ecosystem npm), only package names and versions are sent: MAL- entries (known malicious
 *   versions) are critical, vulnerabilities count from high (CVSS) on. Results are cached for a day.
 * - Origin of the adapters: in the active ioBroker repository or not, installed from npm or from elsewhere (a note),
 *   the installed version published on npm or not.
 * - Configuration: admin and web without authentication, listening on all interfaces without HTTPS, the process
 *   running as root, an outdated Node.js or js-controller. No login is tried.
 * - Stage 2 (lib/security-watch.js): code files changed without a new version, and what is new since the last check
 *   (adapters, install scripts, scripts with risky calls); the findings not seen in the last check are marked "new".
 */

/** Severities, the worst first. */
const SEVERITIES = ['critical', 'high', 'medium', 'low', 'note'];
/** Cache of OSV and npm answers in the data directory of the instance. */
const CACHE_FILE = 'security-cache.json';
const DAY_MS = 24 * 60 * 60_000;
const OSV_BATCH_URL = 'https://api.osv.dev/v1/querybatch';
const OSV_VULN_URL = 'https://api.osv.dev/v1/vulns/';
/** OSV takes at most 1000 queries per batch. */
const OSV_BATCH = 500;
/** At most this many vulnerability records are read in detail in one check. */
const MAX_VULN_DETAILS = 400;
/** Requests at once for details and npm. */
const PARALLEL = 8;
const OSV_TIMEOUT_MS = 30_000;
const DETAIL_TIMEOUT_MS = 10_000;
const NPM_TIMEOUT_MS = 10_000;
/** At most this many findings go to the model; the counts cover all. */
const MAX_FINDINGS = 150;
/**
 * Findings of the parts that a check may have to leave out (the quick check, no network, an unreadable
 * package-lock.json). Such a part keeps what the last check found as seen and accepted; otherwise the next complete
 * check would report everything again and forget what the user accepted.
 */
const OSV_FINDING = /^(?:malicious package|vulnerable package)\|/;
const NPM_FINDING = /^origin\|(?:not-on-npm|version-not-on-npm)\|/;
const FILES_FINDING = /^changed files\|/;
/** At most this many adapters are named for a package. */
const MAX_NAMED_ADAPTERS = 5;

/** The end of support of the Node.js versions (https://github.com/nodejs/release#release-schedule). */
const NODE_END_OF_LIFE = {
    18: '2025-04-30',
    20: '2026-04-30',
    22: '2027-04-30',
    24: '2028-04-30',
    26: '2029-04-30',
};

/** "iobroker.telegram@1.2.3": how js-controller writes common.installedFrom for an install from npm. */
const FROM_NPM = /^iobroker\.[a-z0-9_.-]+@\d[\w.+-]*$/i;

const rank = severity => {
    const at = SEVERITIES.indexOf(severity);
    return at < 0 ? SEVERITIES.length : at;
};

/**
 * Sort findings, the worst first, then by kind, adapter, package and id, so a repeated check gives the same list.
 *
 * @param {import('./types').SecurityFinding[]} findings findings
 * @returns {import('./types').SecurityFinding[]} sorted copy
 */
function sortFindings(findings) {
    const key = f => [f.kind, f.adapter, f.package, f.version, f.id].map(v => String(v ?? '')).join('\u0000');
    return [...findings].sort((a, b) => rank(a.severity) - rank(b.severity) || key(a).localeCompare(key(b)));
}

/**
 * The name of a package from its path in package-lock.json: "node_modules/a/node_modules/@s/b" -> "@s/b".
 *
 * @param {string} where key of "packages"
 * @returns {string} package name
 */
function packageNameOf(where) {
    const at = where.lastIndexOf('node_modules/');
    return at < 0 ? '' : where.slice(at + 'node_modules/'.length);
}

/**
 * All packages of package-lock.json (lockfile 2 or 3) with their version and the adapters that pull them in:
 * the dependencies of each top-level iobroker.* package are followed the way Node.js resolves them (nested first,
 * then the folders above).
 *
 * @param {unknown} lock parsed package-lock.json
 * @returns {{ packages: Array<{ name: string, version: string, adapters: string[] }>, adapters: number } | null} inventory, null without "packages" (lockfile 1)
 */
function inventory(lock) {
    const entries = Object(Object(lock).packages);
    if (!Object.keys(entries).length) {
        return null;
    }
    // path in the lockfile -> the adapters that pull it in
    const users = new Map();
    const resolve = (from, dep) => {
        let base = from;
        for (;;) {
            const candidate = `${base ? `${base}/` : ''}node_modules/${dep}`;
            if (entries[candidate]) {
                return candidate;
            }
            if (!base) {
                return '';
            }
            const at = base.lastIndexOf('/node_modules/');
            base = at < 0 ? '' : base.slice(0, at);
        }
    };
    const roots = Object.keys(entries).filter(p => /^node_modules\/iobroker\.[^/]+$/.test(p));
    for (const root of roots) {
        const adapter = root.slice('node_modules/iobroker.'.length);
        const queue = [root];
        const seen = new Set(queue);
        while (queue.length) {
            const current = queue.shift();
            if (!users.has(current)) {
                users.set(current, new Set());
            }
            users.get(current).add(adapter);
            const entry = Object(entries[current]);
            const deps = { ...Object(entry.dependencies), ...Object(entry.optionalDependencies) };
            for (const dep of Object.keys(deps)) {
                const found = resolve(current, dep);
                if (found && !seen.has(found)) {
                    seen.add(found);
                    queue.push(found);
                }
            }
        }
    }
    /** name@version -> adapters */
    const byVersion = new Map();
    for (const [where, value] of Object.entries(entries)) {
        const entry = Object(value);
        const name = String(entry.name || packageNameOf(where));
        const version = String(entry.version || '');
        if (!where || entry.link || !name || !/^\d/.test(version)) {
            continue;
        }
        const key = `${name}@${version}`;
        if (!byVersion.has(key)) {
            byVersion.set(key, { name, version, adapters: new Set() });
        }
        for (const adapter of users.get(where) ?? []) {
            byVersion.get(key).adapters.add(adapter);
        }
    }
    const packages = [...byVersion.values()]
        .map(p => ({ name: p.name, version: p.version, adapters: [...p.adapters].sort() }))
        .sort((a, b) => `${a.name}@${a.version}`.localeCompare(`${b.name}@${b.version}`));
    return { packages, adapters: roots.length };
}

/**
 * The adapters as a field of a finding: the first few names, "…" when there are more.
 *
 * @param {string[]} adapters names
 * @param {Set<string>} active adapters with an enabled instance on this host (and js-controller); the others are
 *     marked "(off)"
 * @returns {string} e.g. "telegram, discovery (off)"
 */
function adaptersText(adapters, active) {
    if (!adapters.length) {
        return '';
    }
    // the adapters in use first: they matter more
    const sorted = [...adapters].sort((a, b) => Number(active.has(b)) - Number(active.has(a)) || a.localeCompare(b));
    const named = sorted.slice(0, MAX_NAMED_ADAPTERS).map(a => (active.has(a) ? a : `${a} (off)`));
    const more = adapters.length > MAX_NAMED_ADAPTERS ? `, … (${adapters.length} adapters)` : '';
    return named.join(', ') + more;
}

/**
 * The base score of a CVSS 3.x vector, e.g. "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H" -> 9.8.
 *
 * @param {string} vector CVSS vector
 * @returns {number | null} score, null when it is no CVSS 3 vector
 */
function cvss3Score(vector) {
    if (!/^CVSS:3\.[01]\//.test(String(vector))) {
        return null;
    }
    const m = Object.fromEntries(
        String(vector)
            .split('/')
            .slice(1)
            .map(part => part.split(':')),
    );
    const changed = m.S === 'C';
    const av = { N: 0.85, A: 0.62, L: 0.55, P: 0.2 }[m.AV];
    const ac = { L: 0.77, H: 0.44 }[m.AC];
    const pr = { N: 0.85, L: changed ? 0.68 : 0.62, H: changed ? 0.5 : 0.27 }[m.PR];
    const ui = { N: 0.85, R: 0.62 }[m.UI];
    const cia = v => ({ H: 0.56, L: 0.22, N: 0 })[v];
    const [c, i, a] = [cia(m.C), cia(m.I), cia(m.A)];
    if ([av, ac, pr, ui, c, i, a].some(v => v === undefined) || !['U', 'C'].includes(m.S)) {
        return null;
    }
    const iss = 1 - (1 - c) * (1 - i) * (1 - a);
    const impact = changed ? 7.52 * (iss - 0.029) - 3.25 * Math.pow(iss - 0.02, 15) : 6.42 * iss;
    if (impact <= 0) {
        return 0;
    }
    const exploit = 8.22 * av * ac * pr * ui;
    const roundUp = x => {
        const int = Math.round(x * 100_000);
        return int % 10_000 === 0 ? int / 100_000 : (Math.floor(int / 10_000) + 1) / 10;
    };
    return roundUp(Math.min((changed ? 1.08 : 1) * (impact + exploit), 10));
}

/**
 * The severity of an OSV record: critical for a known malicious version (MAL-), else from the severity the database
 * gives (GitHub: database_specific.severity) or the CVSS 3 vector.
 *
 * @param {import('./types').OsvRecord} vuln OSV record
 * @returns {string} critical, high, medium, low, or "" when unknown
 */
function vulnSeverity(vuln) {
    if (String(vuln.id).startsWith('MAL-')) {
        return 'critical';
    }
    const named = String(Object(vuln.database_specific).severity || '').toLowerCase();
    if (named) {
        return { critical: 'critical', high: 'high', moderate: 'medium', medium: 'medium', low: 'low' }[named] || '';
    }
    let best = null;
    for (const s of Array.isArray(vuln.severity) ? vuln.severity : []) {
        const score = cvss3Score(s?.score);
        if (score !== null && (best === null || score > best)) {
            best = score;
        }
    }
    if (best === null) {
        return '';
    }
    return best >= 9 ? 'critical' : best >= 7 ? 'high' : best >= 4 ? 'medium' : 'low';
}

/**
 * The lowest version that fixes the record for this package and is newer than the installed one.
 *
 * @param {import('./types').OsvRecord} vuln OSV record
 * @param {string} name package
 * @param {string} version installed version
 * @returns {string} version, or ""
 */
function fixedVersion(vuln, name, version) {
    const fixed = [];
    for (const affected of Array.isArray(vuln.affected) ? vuln.affected : []) {
        if (affected?.package?.name !== name) {
            continue;
        }
        for (const range of Array.isArray(affected.ranges) ? affected.ranges : []) {
            for (const event of Array.isArray(range?.events) ? range.events : []) {
                if (event?.fixed && compareVersions(event.fixed, version) > 0) {
                    fixed.push(String(event.fixed));
                }
            }
        }
    }
    return fixed.sort(compareVersions)[0] || '';
}

/**
 * Run tasks with at most a few at once.
 *
 * @template T
 * @param {T[]} items items
 * @param {(item: T) => Promise<void>} work work per item
 */
async function inParallel(items, work) {
    let next = 0;
    const worker = async () => {
        while (next < items.length) {
            await work(items[next++]);
        }
    };
    await Promise.all(Array.from({ length: Math.min(PARALLEL, items.length) }, worker));
}

/**
 * The security check.
 *
 * @param {object} adapter pi-agent (getForeignObjectAsync, getObjectViewAsync, host, log)
 * @param {object} options where and how
 * @param {string} options.rootDir the ioBroker root of this host (with package-lock.json)
 * @param {() => string} options.dataDir data directory of the instance (cache)
 * @param {() => boolean} options.osv whether OSV.dev may be asked (setting)
 * @param {typeof fetch} [options.fetchImpl] fetch, replaceable in tests
 * @param {() => number} [options.now] clock, replaceable in tests
 * @param {() => string} [options.timeZone] time zone of the house, for checkedAt
 * @param {() => ({ findings: (formatTime: (ts: number) => string) => { findings: import('./types').SecurityFinding[], notChecked: string[] } } | null)} [options.behaviour] stage 3: ports, connections and CPU (lib/security-behaviour.js), null when off
 * @param {{ version: string, uid: number | null }} [options.processInfo] Node.js version and user id, for tests
 * @returns {{ run: (scope?: string) => Promise<import('./types').SecurityReport> }} the check
 */
function createSecurityCheck(adapter, options) {
    const fetchImpl = options.fetchImpl || fetch;
    const now = options.now || Date.now;
    const processInfo = options.processInfo || {
        version: process.version,
        uid: typeof process.getuid === 'function' ? process.getuid() : null,
    };
    const cacheFile = () => path.join(options.dataDir(), CACHE_FILE);

    function readCache() {
        try {
            const cache = JSON.parse(fs.readFileSync(cacheFile(), 'utf8'));
            return { osv: Object(cache.osv), vulns: Object(cache.vulns), npm: Object(cache.npm) };
        } catch {
            return { osv: {}, vulns: {}, npm: {} };
        }
    }

    function writeCache(cache) {
        const fresh = entries =>
            Object.fromEntries(Object.entries(entries).filter(([, v]) => now() - Number(v?.ts) < DAY_MS));
        try {
            fs.mkdirSync(options.dataDir(), { recursive: true });
            fs.writeFileSync(
                cacheFile(),
                JSON.stringify({ osv: fresh(cache.osv), vulns: fresh(cache.vulns), npm: fresh(cache.npm) }),
            );
        } catch (e) {
            adapter.log.debug(`Security check: cache not written: ${e.message}`);
        }
    }

    const fresh = entry => entry && now() - Number(entry.ts) < DAY_MS;

    /**
     * GET or POST and read the JSON answer; an answer other than 2xx is an error with its status.
     *
     * @param {string} url address
     * @param {RequestInit} init method, headers, body
     * @param {number} timeoutMs time limit
     * @returns {Promise<Record<string, unknown>>} the answer
     */
    async function getJson(url, init, timeoutMs) {
        const response = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
        if (!response.ok) {
            const error = new Error(`${url.split('?')[0]} answered ${response.status}`);
            // @ts-expect-error a status for the caller
            error.status = response.status;
            throw error;
        }
        return Object(await response.json());
    }

    /**
     * Known malicious and vulnerable versions among the packages (OSV.dev).
     *
     * @param {Array<{ name: string, version: string, adapters: string[] }>} packages inventory
     * @param {ReturnType<typeof readCache>} cache cache
     * @param {import('./types').SecurityFinding[]} findings findings to add to
     * @param {string[]} notChecked what could not be checked
     * @param {Set<string>} active adapters with an enabled instance on this host
     * @returns {Promise<boolean>} true when all packages were checked
     */
    async function checkOsv(packages, cache, findings, notChecked, active) {
        const open = packages.filter(p => !fresh(cache.osv[`${p.name}@${p.version}`]));
        try {
            for (let i = 0; i < open.length; i += OSV_BATCH) {
                const batch = open.slice(i, i + OSV_BATCH);
                const answer = await getJson(
                    OSV_BATCH_URL,
                    {
                        method: 'POST',
                        headers: { 'content-type': 'application/json' },
                        body: JSON.stringify({
                            queries: batch.map(p => ({
                                package: { name: p.name, ecosystem: 'npm' },
                                version: p.version,
                            })),
                        }),
                    },
                    OSV_TIMEOUT_MS,
                );
                const results = Array.isArray(answer?.results) ? answer.results : [];
                batch.forEach((p, at) => {
                    const vulns = Array.isArray(results[at]?.vulns) ? results[at].vulns : [];
                    cache.osv[`${p.name}@${p.version}`] = { ts: now(), ids: vulns.map(v => String(v.id)).sort() };
                });
            }
        } catch (e) {
            notChecked.push(
                `OSV: osv.dev could not be reached (${e.message}); known malicious and vulnerable versions were not checked`,
            );
            return false;
        }
        const hits = packages.flatMap(p =>
            (cache.osv[`${p.name}@${p.version}`]?.ids ?? []).map(id => ({ ...p, id: String(id) })),
        );
        const ids = [...new Set(hits.map(h => h.id))].sort();
        const toRead = ids.filter(id => !fresh(cache.vulns[id]));
        // malicious entries first: they matter most if the limit cuts the list
        toRead.sort((a, b) => Number(b.startsWith('MAL-')) - Number(a.startsWith('MAL-')) || a.localeCompare(b));
        const skipped = toRead.slice(MAX_VULN_DETAILS);
        let failed = 0;
        await inParallel(toRead.slice(0, MAX_VULN_DETAILS), async id => {
            try {
                const vuln = await getJson(`${OSV_VULN_URL}${encodeURIComponent(id)}`, {}, DETAIL_TIMEOUT_MS);
                cache.vulns[id] = {
                    ts: now(),
                    severity: vulnSeverity(vuln),
                    summary: String(vuln.summary || vuln.details || '').slice(0, 200),
                    // only what fixedVersion needs: the explicit version lists can be long
                    affected: (Array.isArray(vuln.affected) ? vuln.affected : []).map(a => ({
                        package: { name: a?.package?.name },
                        ranges: a?.ranges,
                    })),
                };
            } catch {
                failed++;
            }
        });
        // one finding per package version: the malicious entries, and all its vulnerabilities together
        let unknownSeverity = 0;
        /** "name@version|kind" -> the hits of that package version */
        const groups = new Map();
        for (const hit of hits) {
            const malicious = hit.id.startsWith('MAL-');
            const vuln = cache.vulns[hit.id];
            const severity = malicious ? 'critical' : vuln?.severity;
            if (!severity) {
                unknownSeverity += vuln ? 1 : 0;
                continue;
            }
            if (!['critical', 'high'].includes(severity)) {
                continue;
            }
            const key = `${hit.name}@${hit.version}|${malicious ? 'malicious' : 'vulnerable'}`;
            if (!groups.has(key)) {
                groups.set(key, { ...hit, malicious, entries: [] });
            }
            groups.get(key).entries.push({
                id: hit.id,
                severity,
                summary: vuln?.summary || '',
                fix: malicious ? '' : fixedVersion(vuln, hit.name, hit.version),
            });
        }
        for (const group of groups.values()) {
            // the worst first, then by id, so the first one names the group
            const entries = group.entries.sort(
                (a, b) => rank(a.severity) - rank(b.severity) || a.id.localeCompare(b.id),
            );
            const [worst] = entries;
            const by = adaptersText(group.adapters, active);
            const off = group.adapters.length > 0 && !group.adapters.some(a => active.has(a));
            const offText = off
                ? ' None of these adapters has an enabled instance on this host, so it matters less now.'
                : '';
            const ids = entries.map(e => e.id);
            const advisory = `https://osv.dev/vulnerability/${worst.id}`;
            if (group.malicious) {
                findings.push({
                    severity: 'critical',
                    kind: 'malicious package',
                    adapter: by,
                    package: group.name,
                    version: group.version,
                    id: ids.join(', '),
                    detail: `Known malicious version${worst.summary ? `: ${worst.summary}` : ''}`,
                    fix: `Treat the host as compromised: stop the adapter${by ? ` (${by})` : ''} that pulls it in, check the advisory ${advisory}, change passwords and tokens used on this host, and reinstall from a clean source`,
                });
                continue;
            }
            const fixes = entries.map(e => e.fix);
            const needed = fixes.filter(Boolean).sort(compareVersions).pop() || '';
            const unfixed = fixes.filter(f => !f).length;
            const count =
                entries.length > 1 ? `${entries.length} known vulnerabilities, the worst: ` : 'Known vulnerability: ';
            const fixText = needed
                ? `Update the adapter${by ? ` ${by}` : ''} to a version that uses ${group.name} ${needed} or newer (or ask its author)${unfixed ? `; for ${unfixed} of them no fixed version is known yet` : ''}. Not known here whether such a version exists: a newer adapter version helps only if it ships ${group.name} ${needed} or newer, so check its changelog first; details: ${advisory}`
                : `No fixed version is known yet; check ${advisory} and whether the adapter${by ? ` ${by}` : ''} is needed`;
            findings.push({
                severity: worst.severity,
                kind: 'vulnerable package',
                adapter: by,
                package: group.name,
                version: group.version,
                id: ids.join(', '),
                detail: `${count}${worst.summary || worst.id}.${offText}`,
                fix: fixText,
            });
        }
        if (skipped.length || failed) {
            notChecked.push(
                `OSV: ${skipped.length + failed} of ${ids.length} reported records could not be read in detail; their severity is unknown`,
            );
        }
        if (unknownSeverity) {
            notChecked.push(`OSV: ${unknownSeverity} reported records give no severity and are not listed`);
        }
        return !skipped.length && !failed;
    }

    /**
     * The installed version of each adapter on npm (full check).
     *
     * @param {Array<{ name: string, version: string, fromNpm: boolean }>} adapters adapters of this host
     * @param {ReturnType<typeof readCache>} cache cache
     * @param {import('./types').SecurityFinding[]} findings findings to add to
     * @param {string[]} notChecked what could not be checked
     * @returns {Promise<boolean>} true when npm answered for all adapters
     */
    async function checkNpm(adapters, cache, findings, notChecked) {
        const failed = [];
        await inParallel(
            adapters.filter(a => !fresh(cache.npm[a.name])),
            async a => {
                try {
                    const doc = await getJson(
                        `https://registry.npmjs.org/iobroker.${encodeURIComponent(a.name)}`,
                        { headers: { accept: 'application/vnd.npm.install-v1+json' } },
                        NPM_TIMEOUT_MS,
                    );
                    cache.npm[a.name] = { ts: now(), versions: Object.keys(Object(doc?.versions)) };
                } catch (e) {
                    if (e.status === 404) {
                        cache.npm[a.name] = { ts: now(), versions: null };
                    } else {
                        failed.push(a.name);
                    }
                }
            },
        );
        for (const a of adapters) {
            const known = cache.npm[a.name];
            if (!known || !a.fromNpm) {
                continue; // not asked, or installed from elsewhere: that is already a note
            }
            if (known.versions === null) {
                findings.push({
                    severity: 'medium',
                    kind: 'origin',
                    adapter: a.name,
                    package: `iobroker.${a.name}`,
                    version: a.version,
                    id: 'not-on-npm',
                    detail: `iobroker.${a.name} is not on npm, although it counts as installed from npm`,
                    fix: 'Check where this adapter came from; remove it if nobody installed it on purpose',
                });
            } else if (!known.versions.includes(a.version)) {
                findings.push({
                    severity: 'medium',
                    kind: 'origin',
                    adapter: a.name,
                    package: `iobroker.${a.name}`,
                    version: a.version,
                    id: 'version-not-on-npm',
                    detail: `The installed version ${a.version} of iobroker.${a.name} is not published on npm`,
                    fix: 'Check where this version came from; reinstall a published version from the repository or npm',
                });
            }
        }
        if (failed.length) {
            notChecked.push(`npm: the published versions of ${failed.sort().join(', ')} could not be read`);
        }
        return !failed.length;
    }

    /**
     * Instances of admin and web (and others with the same settings) on this host: authentication and HTTPS.
     *
     * @param {Array<{ id: string, value: ioBroker.Object }>} instances instance objects
     * @param {import('./types').SecurityFinding[]} findings findings to add to
     */
    function checkInstances(instances, findings) {
        for (const { id, value } of instances) {
            const common = Object(value?.common);
            const native = Object(value?.native);
            const instance = id.replace('system.adapter.', '');
            const name = String(common.name || instance.replace(/\.\d+$/, ''));
            if (common.enabled !== true || (common.host && common.host !== adapter.host)) {
                continue;
            }
            const bind = String(native.bind ?? '');
            const everywhere = bind === '0.0.0.0' || bind === '::' || bind === '';
            const local = /^(127\.|::1$|localhost$)/.test(bind);
            if (['admin', 'web'].includes(name) && native.auth === false && !local) {
                findings.push({
                    severity: 'high',
                    kind: 'configuration',
                    adapter: instance,
                    package: '',
                    version: '',
                    id: 'no-authentication',
                    detail: `${instance} needs no login${everywhere ? ' and listens on all network interfaces' : ` (listens on ${bind})`}: anybody in the network can use it`,
                    fix: `Switch on "Authentication" in the settings of ${instance}, or let it listen only on 127.0.0.1 behind a reverse proxy with a login`,
                });
            }
            if ('secure' in native && 'bind' in native && native.secure === false && everywhere) {
                findings.push({
                    severity: name === 'admin' || name === 'web' ? 'medium' : 'low',
                    kind: 'configuration',
                    adapter: instance,
                    package: '',
                    version: '',
                    id: 'no-https',
                    detail: `${instance} listens on all network interfaces without HTTPS: logins and data go unencrypted through the network`,
                    fix: `Switch on HTTPS (with a certificate) in the settings of ${instance}, or let it listen only on the address that is needed`,
                });
            }
        }
    }

    /**
     * The process, Node.js and js-controller of this host.
     *
     * @param {Record<string, unknown>} repository adapters of the active repository
     * @param {import('./types').SecurityFinding[]} findings findings to add to
     */
    async function checkHost(repository, findings) {
        if (processInfo.uid === 0) {
            findings.push({
                severity: 'high',
                kind: 'configuration',
                adapter: 'js-controller',
                package: '',
                version: '',
                id: 'runs-as-root',
                detail: 'ioBroker runs as root: every adapter, and every package it pulls in, can change the whole system',
                fix: 'Let ioBroker run as its own user (the installer creates "iobroker"); the ioBroker fixer (iob fix) sets this up',
            });
        }
        const major = Number.parseInt(String(processInfo.version).replace(/^v/, ''), 10);
        const end = NODE_END_OF_LIFE[major];
        const today = new Date(now()).toISOString().slice(0, 10);
        if (major % 2 === 1) {
            findings.push({
                severity: 'medium',
                kind: 'configuration',
                adapter: 'js-controller',
                package: 'node',
                version: processInfo.version,
                id: 'node-not-lts',
                detail: `Node.js ${processInfo.version} is no long-term support version and gets security fixes only for a short time`,
                fix: 'Install the Node.js version ioBroker recommends (an even, LTS version), e.g. with iob nodejs-update',
            });
        } else if ((end && end < today) || (!end && major < 18)) {
            findings.push({
                severity: 'high',
                kind: 'configuration',
                adapter: 'js-controller',
                package: 'node',
                version: processInfo.version,
                id: 'node-end-of-life',
                detail: `Node.js ${processInfo.version} gets no security fixes any more${end ? ` (since ${end})` : ''}`,
                fix: 'Update Node.js to the version ioBroker recommends, e.g. with iob nodejs-update',
            });
        }
        const host = await adapter.getForeignObjectAsync(`system.host.${adapter.host}`).catch(() => null);
        const installed = String(host?.common?.installedVersion || '');
        const available = String(Object(repository['js-controller']).version || '');
        if (installed && available && compareVersions(available, installed) > 0) {
            const majorBehind = Number.parseInt(available, 10) > Number.parseInt(installed, 10);
            findings.push({
                severity: majorBehind ? 'medium' : 'low',
                kind: 'configuration',
                adapter: 'js-controller',
                package: 'iobroker.js-controller',
                version: installed,
                id: 'js-controller-outdated',
                detail: `js-controller ${installed} is older than ${available} of the repository`,
                fix: `Update js-controller to ${available} (stop ioBroker, then iob upgrade self), after a backup`,
            });
        }
    }

    return {
        /**
         * Check this host.
         *
         * @param {string} [scope] "quick" (no network) or "full"
         * @returns {Promise<import('./types').SecurityReport>} findings, checkedAt, notChecked and counts
         */
        async run(scope = 'full') {
            const full = scope !== 'quick';
            const findings = [];
            const notChecked = [];
            const cache = readCache();

            // what pulls which package in, from package-lock.json of this host
            let packages = [];
            let lock = null;
            const lockFile = path.join(options.rootDir, 'package-lock.json');
            try {
                lock = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
                const result = inventory(lock);
                if (result) {
                    packages = result.packages;
                } else {
                    notChecked.push(`packages: ${lockFile} lists no packages (old lockfile format)`);
                }
            } catch (e) {
                notChecked.push(`packages: ${lockFile} could not be read (${e.code || e.message})`);
            }

            // the adapters and instances, and the other hosts
            const range = { startkey: 'system.adapter.', endkey: 'system.adapter.香' };
            const adapterRows = (await adapter.getObjectViewAsync('system', 'adapter', range))?.rows || [];
            const instanceRows = (await adapter.getObjectViewAsync('system', 'instance', range))?.rows || [];
            const hostRows =
                (
                    await adapter.getObjectViewAsync('system', 'host', {
                        startkey: 'system.host.',
                        endkey: 'system.host.香',
                    })
                )?.rows || [];
            for (const row of hostRows) {
                const name = row.id.slice('system.host.'.length);
                if (name && !name.includes('.') && name !== adapter.host) {
                    notChecked.push(`host ${name}: only the host of pi-agent (${adapter.host}) is checked`);
                }
            }
            // adapters in use: an enabled instance on this host; js-controller always runs
            const active = new Set(['js-controller']);
            for (const r of instanceRows) {
                const c = r.value?.common;
                if (c?.enabled === true && (c.host || adapter.host) === adapter.host) {
                    active.add(String(c.name || r.id.slice('system.adapter.'.length).replace(/\.\d+$/, '')));
                }
            }
            const { json: repository } = await repositoryJson(adapter).catch(() => ({ json: {} }));
            const onThisHost = name =>
                instanceRows.some(
                    r =>
                        r.id.startsWith(`system.adapter.${name}.`) &&
                        (r.value?.common?.host || adapter.host) === adapter.host,
                );
            const adapters = adapterRows
                .filter(row => row.value?.common)
                .map(row => {
                    const common = row.value.common;
                    const name = String(common.name || row.id.slice('system.adapter.'.length));
                    const installedFrom = String(common.installedFrom || '');
                    return {
                        name,
                        version: String(common.version || common.installedVersion || ''),
                        installedFrom,
                        fromNpm: !installedFrom || FROM_NPM.test(installedFrom),
                    };
                })
                .filter(a => a.name !== 'js-controller' && onThisHost(a.name));

            for (const a of adapters) {
                if (!a.fromNpm) {
                    findings.push({
                        severity: 'note',
                        kind: 'origin',
                        adapter: adaptersText([a.name], active),
                        package: `iobroker.${a.name}`,
                        version: a.version,
                        id: 'installed-from-elsewhere',
                        detail: `Installed not from npm but from ${a.installedFrom} (a file or GitHub): it may differ from the version published on npm. This is not the same as "not in the repository"`,
                        fix: 'Fine if you installed it this way on purpose (a test version, GitHub); otherwise reinstall it from the repository',
                    });
                }
                if (Object.keys(repository).length && !repository[a.name]) {
                    findings.push({
                        severity: 'note',
                        kind: 'origin',
                        adapter: adaptersText([a.name], active),
                        package: `iobroker.${a.name}`,
                        version: a.version,
                        id: 'not-in-repository',
                        detail: `${a.name} is not in the ioBroker repository chosen in admin: nobody from ioBroker reviewed it`,
                        fix: 'Fine if you know where it comes from; otherwise check its source before you keep it',
                    });
                }
            }
            if (!Object.keys(repository).length) {
                notChecked.push(
                    'repository: no ioBroker repository is loaded, so it was not checked which adapters are in it',
                );
            }

            checkInstances(instanceRows, findings);
            await checkHost(repository, findings);

            let osvDone = false;
            let npmDone = false;
            if (!full) {
                notChecked.push('OSV and npm: not asked in the quick check (scope "full" asks them)');
            } else {
                if (options.osv()) {
                    if (packages.length) {
                        osvDone = await checkOsv(packages, cache, findings, notChecked, active);
                    }
                } else {
                    notChecked.push(
                        'OSV: switched off in the settings of pi-agent; known malicious and vulnerable versions were not checked',
                    );
                }
                npmDone = await checkNpm(adapters, cache, findings, notChecked);
                writeCache(cache);
            }

            const zone = (options.timeZone && options.timeZone()) || 'UTC';
            // stage 3: ports, connections and CPU, sampled by pi-agent in the background
            const behaviour = options.behaviour ? options.behaviour() : null;
            if (behaviour) {
                const seen = behaviour.findings(ts => formatLocal(ts, zone));
                findings.push(...seen.findings);
                notChecked.push(...seen.notChecked);
            } else if (options.behaviour) {
                notChecked.push('behaviour (ports, connections, CPU): switched off in the settings of pi-agent');
            }

            // stage 2: changed files, what is new since the last check
            const scriptView = await adapter
                .getObjectViewAsync('system', 'script', { startkey: 'script.js.', endkey: 'script.js.香' })
                .catch(() => null);
            if (!scriptView) {
                notChecked.push('scripts: the scripts of the javascript adapter could not be read');
            }
            const watched = await watch({
                rootDir: options.rootDir,
                dataDir: options.dataDir(),
                entries: lock ? Object(Object(lock).packages) : null,
                adapters,
                scripts:
                    scriptView &&
                    (scriptView.rows || [])
                        .filter(r => typeof r.value?.common?.source === 'string')
                        .map(r => ({
                            id: r.id,
                            name: String(r.value.common.name || ''),
                            source: r.value.common.source,
                        })),
                adaptersText: names => adaptersText(names, active),
                formatTime: ts => formatLocal(ts, zone),
                now,
            });
            findings.push(...watched.findings);
            const { previous, next } = watched;
            const accepted = previous?.accepted || {};
            let acceptedNow = 0;
            const marked = [];
            for (const f of findings) {
                const key = findingKey(f);
                next.seen[key] = f.kind;
                if (key in accepted) {
                    // accepted by the administrator: kept while the finding is there, not shown, not reported
                    next.accepted[key] = accepted[key];
                    acceptedNow++;
                    continue;
                }
                marked.push(previous && !(key in previous.seen) ? { ...f, key, new: true } : { ...f, key });
            }
            if (previous) {
                const leftOut = [
                    ...(osvDone ? [] : [OSV_FINDING]),
                    ...(npmDone ? [] : [NPM_FINDING]),
                    ...(lock ? [] : [FILES_FINDING]),
                ];
                for (const [key, kind] of Object.entries(previous.seen)) {
                    if (leftOut.some(re => re.test(key))) {
                        next.seen[key] = kind;
                        if (key in accepted && !(key in next.accepted)) {
                            next.accepted[key] = accepted[key];
                        }
                    }
                }
            }
            try {
                writeState(options.dataDir(), next);
            } catch (e) {
                adapter.log.warn(`Security check: the state for the next check was not written: ${e.message}`);
            }

            const sorted = sortFindings(marked);
            const counts = Object.fromEntries(
                SEVERITIES.map(s => [s, sorted.filter(f => f.severity === s).length]).filter(([, n]) => n),
            );
            return {
                host: adapter.host,
                scope: full ? 'full' : 'quick',
                checkedAt: formatLocal(now(), zone),
                ...(previous ? { lastCheck: formatLocal(previous.at, zone) } : { firstCheck: true }),
                newFindings: sorted.filter(f => f.new).length,
                packages: packages.length,
                adapters: adapters.length,
                counts,
                findings: sorted.slice(0, MAX_FINDINGS),
                ...(sorted.length > MAX_FINDINGS ? { more: sorted.length - MAX_FINDINGS } : {}),
                ...(acceptedNow ? { accepted: acceptedNow } : {}),
                notChecked: [...new Set(notChecked)].sort(),
                limit: 'This check finds known and suspicious things; it does not prove that the system is clean. It warns, it does not protect: a malicious adapter runs with the same rights as pi-agent.',
            };
        },
    };
}

module.exports = { createSecurityCheck, inventory, cvss3Score, vulnSeverity, fixedVersion, sortFindings, SEVERITIES };
