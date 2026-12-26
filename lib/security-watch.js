'use strict';

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { scriptLanguage } = require('./answer-language');
const crypto = require('node:crypto');

/**
 * Security check, stage 2: what changed since the last check (lib/security.js runs it).
 *
 * - Baseline: a hash of every code file of every installed package (adapters and their dependencies). A file that
 *   changed while the package kept its version and its lockfile integrity is what a replaced package looks like.
 *   After the first check only the files whose size or time changed are read again.
 * - New since the last check: new adapters and adapter versions, packages that run a script at install
 *   (preinstall, install, postinstall), and new or changed javascript scripts with risky calls.
 * - The findings of the last check, so a report can mark the new ones.
 *
 * The state is kept in the data directory of the instance (security-state.json.gz).
 */

const STATE_FILE = 'security-state.json.gz';
const STATE_VERSION = 1;
/** Files that run: a change of anything else (data, docs) is not looked at. */
const CODE_FILE = /\.(?:js|cjs|mjs|node|sh)$/i;
/** Larger files are compared by size only. */
const MAX_HASH_BYTES = 20 * 1024 * 1024;
/** At most this many changed files are named per package. */
const MAX_NAMED_FILES = 5;
/** The npm scripts that run at install. */
const INSTALL_SCRIPTS = ['preinstall', 'install', 'postinstall'];

/** Calls in a script a person should look at twice (the same idea as RISKY of lib/scripts.js, for reading). */
const RISKY_CALLS = [
    { re: /\bexec(?:Sync)?\s*\(/, label: 'exec', strong: true },
    { re: /child_process|\bspawn(?:Sync)?\s*\(/, label: 'child_process', strong: true },
    { re: /\beval\s*\(|new\s+Function\s*\(/, label: 'eval', strong: true },
    { re: /\brequire\s*\(/, label: 'require', strong: false },
    { re: /\b(?:writeFile|delFile|unlink|rename|mkdir)\w*\s*\(/, label: 'file access', strong: false },
    { re: /\b(?:httpGet|httpPost|fetch|axios)\b/, label: 'network', strong: false },
];

/**
 * The installed packages of the ioBroker root as npm lists them: "packages" of package-lock.json. Some hosts have
 * none (deleted, or npm is set to write none); npm then still keeps the same list of what it installed in
 * node_modules/.package-lock.json. A package-lock.json that is there but cannot be read counts as an error: npm may
 * be writing it at the moment.
 *
 * @param {string} rootDir the ioBroker root of the host
 * @returns {Record<string, unknown>} path of the package -> its entry
 */
function readPackages(rootDir) {
    const packagesOf = file => {
        const packages = Object(JSON.parse(fs.readFileSync(file, 'utf8'))).packages;
        return Object.keys(Object(packages)).length ? packages : null;
    };
    const main = path.join(rootDir, 'package-lock.json');
    let reason = 'lists no packages (old lockfile format)';
    try {
        const packages = packagesOf(main);
        if (packages) {
            return packages;
        }
    } catch (e) {
        reason = `could not be read (${e.code || e.message})`;
        if (e.code !== 'ENOENT') {
            throw new Error(`${main} ${reason}`);
        }
    }
    try {
        const packages = packagesOf(path.join(rootDir, 'node_modules', '.package-lock.json'));
        if (packages) {
            return packages;
        }
    } catch {
        // neither list: the reason of the first one is told
    }
    throw new Error(`${main} ${reason}`);
}

/**
 * Read the state of the last check; null when there is none or it cannot be read.
 *
 * @param {string} dir data directory of the instance
 * @returns {import('./types').WatchState | null} state
 */
function readState(dir) {
    try {
        const state = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(dir, STATE_FILE))).toString('utf8'));
        if (state?.v !== STATE_VERSION) {
            return null;
        }
        return {
            v: STATE_VERSION,
            at: Number(state.at) || 0,
            packages: Object(state.packages),
            adapters: Object(state.adapters),
            installScripts: Array.isArray(state.installScripts) ? state.installScripts.map(String) : [],
            scripts: Object(state.scripts),
            seen: Object(state.seen),
            accepted: Object(state.accepted),
        };
    } catch {
        return null;
    }
}

/**
 * Write the state (gzip: the hashes of all code files are a few MB as text).
 *
 * @param {string} dir data directory of the instance
 * @param {import('./types').WatchState} state state
 */
function writeState(dir, state) {
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, STATE_FILE);
    fs.writeFileSync(`${file}.tmp`, zlib.gzipSync(JSON.stringify(state)));
    fs.renameSync(`${file}.tmp`, file);
}

/**
 * The code files of a package, without its nested node_modules.
 *
 * @param {string} dir folder of the package
 * @returns {Promise<Array<{ rel: string, size: number, mtime: number }>>} files, sorted
 */
async function codeFiles(dir) {
    const found = [];
    const walk = async rel => {
        let entries;
        try {
            entries = await fs.promises.readdir(path.join(dir, rel), { withFileTypes: true });
        } catch {
            return;
        }
        for (const entry of entries) {
            const child = rel ? `${rel}/${entry.name}` : entry.name;
            if (entry.isDirectory()) {
                if (entry.name !== 'node_modules' && entry.name !== '.git') {
                    await walk(child);
                }
            } else if (entry.isFile() && CODE_FILE.test(entry.name)) {
                try {
                    const stat = await fs.promises.stat(path.join(dir, child));
                    found.push({ rel: child, size: stat.size, mtime: Math.round(stat.mtimeMs) });
                } catch {
                    // gone meanwhile
                }
            }
        }
    };
    await walk('');
    return found.sort((a, b) => a.rel.localeCompare(b.rel));
}

/**
 * Hash the code files of a package; a file with the same size and time as in the last digest keeps its hash.
 *
 * @param {string} dir folder of the package
 * @param {string} key version and lockfile integrity
 * @param {import('./types').PackageDigest | undefined} previous digest of the last check
 * @returns {Promise<import('./types').PackageDigest>} digest
 */
async function digestPackage(dir, key, previous) {
    const files = new Map();
    const same = previous?.key === key ? previous.files : {};
    for (const file of await codeFiles(dir)) {
        const before = same[file.rel];
        if (before && before[0] === file.size && before[1] === file.mtime) {
            files.set(file.rel, before);
            continue;
        }
        let hash = '';
        if (file.size <= MAX_HASH_BYTES) {
            try {
                hash = crypto
                    .createHash('sha256')
                    .update(await fs.promises.readFile(path.join(dir, file.rel)))
                    .digest('hex');
            } catch {
                continue;
            }
        }
        files.set(file.rel, [file.size, file.mtime, hash]);
    }
    return { key, files: Object.fromEntries(files) };
}

/**
 * What a file is: its hash, or its size when it is too big to hash.
 *
 * @param {[number, number, string]} file size, time and hash
 * @returns {string} id
 */
const fileId = file => file[2] || `size:${file[0]}`;

/**
 * The files of a package that differ from the baseline while its version and integrity stayed the same. The
 * baseline of such a file is kept (in "base" of the digest), so it is reported until it is as before again or the
 * package is installed anew.
 *
 * @param {import('./types').PackageDigest | undefined} previous digest of the last check
 * @param {import('./types').PackageDigest} current digest now; gets "base"
 * @returns {string[]} paths in the package
 */
function changedFiles(previous, current) {
    if (!previous || previous.key !== current.key) {
        return [];
    }
    const base = new Map();
    for (const rel of Object.keys(current.files)) {
        const before = previous.files[rel];
        const original = previous.base && rel in previous.base ? previous.base[rel] : before ? fileId(before) : '';
        if (original !== fileId(current.files[rel])) {
            base.set(rel, original);
        }
    }
    if (base.size) {
        current.base = Object.fromEntries(base);
    }
    return [...base.keys()];
}

/**
 * The install scripts a package declares, from its package.json on disk.
 *
 * @param {string} dir folder of the package
 * @returns {string} e.g. 'postinstall: "node build.js"', "" when none can be read
 */
function installScriptsOf(dir) {
    try {
        const scripts = Object(JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).scripts);
        return INSTALL_SCRIPTS.filter(name => scripts[name])
            .map(name => `${name}: ${JSON.stringify(String(scripts[name]).slice(0, 200))}`)
            .join('; ');
    } catch {
        return '';
    }
}

/**
 * The risky calls of a script source.
 *
 * @param {string} source source
 * @returns {{ labels: string[], strong: boolean }} labels, and whether one runs commands or code
 */
function riskyCalls(source) {
    const hits = RISKY_CALLS.filter(({ re }) => re.test(source));
    return { labels: hits.map(h => h.label), strong: hits.some(h => h.strong) };
}

/**
 * A key that names a finding across checks: what was found where, without the "(off)" mark and the counts.
 *
 * @param {{ id: string, package: string, version: string, adapter: string, kind: string }} finding finding
 * @returns {string} key
 */
function findingKey(finding) {
    const adapter = String(finding.adapter || '')
        .replace(/ \(off\)/g, '')
        .replace(/, …$/, '');
    return [finding.kind, finding.id, finding.package, finding.version, adapter].join('|');
}

/**
 * Stage 2 for one check: the baseline of the code files, what is new since the last check, and the marks of the
 * new findings.
 *
 * @param {object} options where and what
 * @param {string} options.rootDir the ioBroker root of this host
 * @param {string} options.dataDir data directory of the instance
 * @param {Record<string, unknown> | null} options.entries "packages" of package-lock.json, null when it could not be
 *   read: the baseline of the last check is kept then
 * @param {Array<{ name: string, version: string }>} options.adapters adapters of this host
 * @param {Array<{ id: string, name: string, source: string }> | null} options.scripts javascript scripts, null when
 *   they could not be read
 * @param {(names: string[]) => string} options.adaptersText adapters as a finding names them
 * @param {(ts: number) => string} options.formatTime local time
 * @param {() => number} options.now clock
 * @returns {Promise<{ findings: import('./types').SecurityFinding[], previous: import('./types').WatchState | null, next: import('./types').WatchState }>} findings of stage 2 and the states
 */
async function watch(options) {
    const previous = readState(options.dataDir);
    const since = previous ? ` since the last check (${options.formatTime(previous.at)})` : '';
    const findings = [];

    // the baseline: every package of the lockfile, keyed by version and integrity
    const packages = new Map();
    const installScripts = [];
    // the last checks may have had no list of the packages: then nothing is known about what came in since
    const knownPackages = previous && Object.keys(previous.packages).length > 0;
    for (const [where, value] of Object.entries(options.entries || {})) {
        const entry = Object(value);
        if (!where || entry.link || !/^\d/.test(String(entry.version || ''))) {
            continue;
        }
        const at = where.lastIndexOf('node_modules/');
        const name = String(entry.name || (at < 0 ? '' : where.slice(at + 'node_modules/'.length)));
        const version = String(entry.version);
        const dir = path.join(options.rootDir, where);
        const key = `${version}|${String(entry.integrity || entry.resolved || '')}`;
        const digest = await digestPackage(dir, key, previous?.packages[where]);
        packages.set(where, digest);
        const changed = changedFiles(previous?.packages[where], digest);
        if (changed.length) {
            // the content is part of the key: another change later is a new finding, also after an accepted one
            const content = crypto
                .createHash('sha256')
                .update(changed.map(rel => `${rel}:${fileId(digest.files[rel])}`).join('\n'))
                .digest('hex')
                .slice(0, 12);
            const adapter = name.startsWith('iobroker.') ? name.slice('iobroker.'.length) : '';
            findings.push({
                severity: 'high',
                kind: 'changed files',
                adapter: adapter ? options.adaptersText([adapter]) : '',
                package: name,
                version,
                id: `changed-without-new-version ${content}`,
                detail: `${changed.length} code file(s) of ${name} ${version} changed${since} although its version stayed the same: ${changed.slice(0, MAX_NAMED_FILES).join(', ')}${changed.length > MAX_NAMED_FILES ? ', …' : ''}. This is how a replaced package looks; a patch you applied yourself looks the same`,
                fix: `If nobody changed these files on purpose, reinstall ${name} ${version} from npm and have the changed files looked at before you trust the host`,
            });
        }
        if (entry.hasInstallScript) {
            const id = `${name}@${version}`;
            installScripts.push(id);
            if (knownPackages && !previous.installScripts.includes(id)) {
                const scripts = installScriptsOf(dir);
                findings.push({
                    severity: 'medium',
                    kind: 'install script',
                    adapter: '',
                    package: name,
                    version,
                    id: 'new-install-script',
                    detail: `${name} ${version} came in${since} and runs a script when it is installed${scripts ? ` (${scripts})` : ''}`,
                    fix: 'Usual for packages that build native code; if the package is unknown to you, look at the script and at who pulls the package in',
                });
            }
        }
    }

    // new adapters and versions
    const adapters = Object.fromEntries(options.adapters.map(a => [a.name, a.version]));
    if (previous) {
        for (const a of options.adapters) {
            const before = previous.adapters[a.name];
            if (before === a.version) {
                continue;
            }
            findings.push({
                severity: 'note',
                kind: 'new',
                adapter: options.adaptersText([a.name]),
                package: `iobroker.${a.name}`,
                version: a.version,
                id: before ? 'new-adapter-version' : 'new-adapter',
                detail: before
                    ? `${a.name} was updated from ${before} to ${a.version}${since}`
                    : `${a.name} ${a.version} was installed${since}`,
                fix: 'Fine if you installed or updated it yourself',
            });
        }
    }

    // new and changed scripts with risky calls
    const scripts = new Map();
    for (const script of options.scripts || []) {
        const hash = crypto.createHash('sha256').update(script.source).digest('hex');
        scripts.set(script.id, hash);
        if (!previous || previous.scripts[script.id] === hash) {
            continue;
        }
        const risky = riskyCalls(script.source);
        if (!risky.labels.length) {
            continue;
        }
        const isNew = !(script.id in previous.scripts);
        findings.push({
            severity: risky.strong ? 'medium' : 'low',
            kind: 'script',
            adapter: 'javascript',
            package: '',
            version: '',
            id: isNew ? 'new-script' : 'changed-script',
            detail: `The script ${script.id}${script.name ? ` ("${script.name}")` : ''} was ${isNew ? 'added' : 'changed'}${since} and uses ${risky.labels.join(', ')}`,
            fix: 'Fine if you or the agent wrote it; otherwise look at it before it runs again',
        });
    }

    return {
        findings,
        previous,
        next: {
            v: STATE_VERSION,
            at: options.now(),
            packages: options.entries || !previous ? Object.fromEntries(packages) : previous.packages,
            adapters,
            installScripts: options.entries || !previous ? installScripts.sort() : previous.installScripts,
            scripts: options.scripts || !previous ? Object.fromEntries(scripts) : previous.scripts,
            seen: {},
            accepted: {},
        },
    };
}

/** Kinds that cannot be accepted: a malicious package stays a warning. */
const NOT_ACCEPTABLE = new Set(['malicious package']);

/**
 * Accept a finding of the last check, or take an acceptance back. The finding must be one of the last check.
 *
 * @param {string} dir data directory of the instance
 * @param {string} key key of the finding (field "key" of security_check)
 * @param {{ undo?: boolean, note?: string, now: number }} options take back, why, time
 * @returns {{ key: string, kind: string, what: string, accepted: boolean }} what was done
 */
function acceptFinding(dir, key, options) {
    const state = readState(dir);
    if (!state) {
        throw new Error('There was no security check yet: run security_check first');
    }
    const [kind, id, pkg, version, adapter] = String(key).split('|');
    const what = pkg ? `${pkg} ${version || ''}`.trim() : adapter || id || kind;
    if (options.undo) {
        if (!(key in state.accepted)) {
            throw new Error(`The finding "${key}" is not accepted`);
        }
        delete state.accepted[key];
    } else {
        if (!(key in state.seen)) {
            throw new Error(
                `"${key}" is no finding of the last check: copy the field "key" of a finding of security_check`,
            );
        }
        if (NOT_ACCEPTABLE.has(kind)) {
            throw new Error(`A finding of the kind "${kind}" cannot be accepted: it stays a warning`);
        }
        state.accepted[key] = {
            at: options.now,
            kind,
            what,
            ...(options.note ? { note: String(options.note).slice(0, 200) } : {}),
        };
    }
    writeState(dir, state);
    return { key, kind, what, accepted: !options.undo };
}

/**
 * The accepted findings.
 *
 * @param {string} dir data directory of the instance
 * @param {(ts: number) => string} formatTime local time
 * @returns {Array<{ key: string, kind: string, what: string, acceptedAt: string, note?: string }>} list
 */
function acceptedFindings(dir, formatTime) {
    const state = readState(dir);
    return Object.entries(state?.accepted || {}).map(([key, a]) => ({
        key,
        kind: a.kind,
        what: a.what,
        acceptedAt: formatTime(a.at),
        ...(a.note ? { note: a.note } : {}),
    }));
}

/** Words that only German among the languages of the texts uses often. */
const GERMAN =
    /[äöüß]|\b(?:ich|und|ist|nicht|bitte|der|die|das|wie|was|mein|meine|mir|mich|auf|mit|sind|kannst|wird|einen?|heute|warum)\b/gi;
const ENGLISH = /\b(?:the|and|is|not|please|what|how|my|me|with|are|can|you|will|today|why|check|does)\b/gi;

/**
 * The language of what a user wrote, for the messages of the check: ru, uk, zh by the letters, de or en by
 * frequent words; "" when it does not tell.
 *
 * @param {string} text what the user wrote
 * @returns {string} language code or ""
 */
function textLanguage(text) {
    const byLetters = scriptLanguage(text);
    if (byLetters) {
        return byLetters;
    }
    const german = (String(text).match(GERMAN) || []).length;
    const english = (String(text).match(ENGLISH) || []).length;
    return german > english ? 'de' : english > german ? 'en' : '';
}

/**
 * Whether the messages of the check have texts in this language.
 *
 * @param {string} language language code
 * @returns {boolean} true for en, de and ru
 */
function hasTexts(language) {
    return Object.hasOwn(TEXTS, language);
}

/** Texts of the automatic check, by the language of the system; English for the others. */
const TEXTS = {
    en: {
        first: (host, counts) =>
            `Security check of ${host} is on. Found now: ${counts}. From now on only new findings are reported.`,
        new: (host, n) => `Security check of ${host}: ${n} new finding(s).`,
        more: n => `… and ${n} more.`,
        ask: 'What it means and what to do: ask the agent "check the security".',
        severity: { critical: 'critical', high: 'high', medium: 'medium', low: 'low', note: 'note' },
        none: 'nothing',
    },
    de: {
        first: (host, counts) =>
            `Sicherheitsprüfung von ${host} ist an. Jetzt gefunden: ${counts}. Ab jetzt werden nur neue Funde gemeldet.`,
        new: (host, n) => `Sicherheitsprüfung von ${host}: ${n} neue(r) Fund(e).`,
        more: n => `… und ${n} weitere.`,
        ask: 'Was das bedeutet und was zu tun ist: den Agenten „prüfe die Sicherheit“ fragen.',
        severity: { critical: 'kritisch', high: 'hoch', medium: 'mittel', low: 'niedrig', note: 'Hinweis' },
        none: 'nichts',
    },
    ru: {
        first: (host, counts) =>
            `Проверка безопасности ${host} включена. Сейчас найдено: ${counts}. Дальше сообщаю только о новых находках.`,
        new: (host, n) => `Проверка безопасности ${host}: новых находок — ${n}.`,
        more: n => `… и ещё ${n}.`,
        ask: 'Что это значит и что делать — спросите агента «проверь безопасность».',
        severity: { critical: 'критично', high: 'высокий', medium: 'средний', low: 'низкий', note: 'заметка' },
        none: 'ничего',
    },
};
const ICONS = { critical: '🔴', high: '🟠', medium: '🟡', low: '🔵', note: '⚪' };
/** At most this many findings are listed in a message. */
const MAX_LISTED = 8;

/**
 * The message of the automatic check: after the first check the counts, later the new findings except notes.
 *
 * @param {import('./types').SecurityReport} report report of the check
 * @param {string} language language of the system, e.g. "de"
 * @returns {string} message, "" when there is nothing to tell
 */
function notifyText(report, language) {
    const t = TEXTS[language] || TEXTS.en;
    if (report.firstCheck) {
        const counts =
            Object.entries(report.counts)
                .filter(([severity]) => severity !== 'note')
                .map(([severity, n]) => `${n} ${t.severity[severity] || severity}`)
                .join(', ') || t.none;
        return `${t.first(report.host, counts)}\n${t.ask}`;
    }
    const fresh = report.findings.filter(f => f.new && f.severity !== 'note');
    if (!fresh.length) {
        return '';
    }
    const lines = fresh.slice(0, MAX_LISTED).map(f => {
        const what = f.package ? `${f.package} ${f.version}`.trim() : f.adapter;
        const first = String(f.detail)
            .split(/(?<=[.:])\s/)[0]
            .slice(0, 200);
        return `${ICONS[f.severity] || '•'} ${what}: ${first}`;
    });
    if (fresh.length > MAX_LISTED) {
        lines.push(t.more(fresh.length - MAX_LISTED));
    }
    return [t.new(report.host, fresh.length), ...lines, t.ask].join('\n');
}

/**
 * The most serious of the new findings, for the kind of the ioBroker notification.
 *
 * @param {import('./types').SecurityReport} report report of the check
 * @returns {boolean} true when a new finding (or, at the first check, any finding) is critical or high
 */
function isAlert(report) {
    return report.findings.some(
        f => (report.firstCheck || f.new) && (f.severity === 'critical' || f.severity === 'high'),
    );
}

module.exports = {
    readPackages,
    STATE_FILE,
    notifyText,
    textLanguage,
    hasTexts,
    acceptFinding,
    acceptedFindings,
    isAlert,
    readState,
    writeState,
    codeFiles,
    digestPackage,
    changedFiles,
    riskyCalls,
    findingKey,
    watch,
};
