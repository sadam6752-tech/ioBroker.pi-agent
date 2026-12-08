'use strict';

// security_check, stage 1 (lib/security.js): known malicious and vulnerable versions from OSV.dev, the origin of the
// adapters, the configuration of the host. Only reads and warns.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createSecurityCheck, inventory, cvss3Score, vulnSeverity, fixedVersion } = require('../lib/security');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pi-agent-sec-'));
const NOW = Date.parse('2026-12-09T10:00:00Z');

/** package-lock.json of an ioBroker root: telegram pulls in evil-pkg (hoisted) and old-lib (nested). */
const LOCK = {
    lockfileVersion: 3,
    packages: {
        '': { dependencies: { 'iobroker.telegram': '1.0.0', 'iobroker.web': '6.0.0' } },
        'node_modules/iobroker.telegram': {
            version: '1.0.0',
            dependencies: { 'evil-pkg': '^1.0.0', 'old-lib': '^2.0.0' },
        },
        'node_modules/iobroker.telegram/node_modules/old-lib': { version: '2.1.0' },
        'node_modules/iobroker.web': {
            version: '6.0.0',
            dependencies: { 'old-lib': '^3.0.0', '@s/ok': '1', 'big-lib': '1' },
        },
        'node_modules/big-lib': { version: '1.0.0' },
        'node_modules/evil-pkg': { version: '1.0.3' },
        'node_modules/old-lib': { version: '3.0.0' },
        'node_modules/@s/ok': { version: '1.0.0' },
        'node_modules/linked': { link: true, resolved: 'x' },
    },
};

function fakeAdapter({ installedFrom = {}, instances = {}, hosts = ['iobroker'], telegramOff = false } = {}) {
    const adapters = { telegram: '1.0.0', web: '6.0.0', 'js-controller': '7.2.5' };
    const objects = {
        'system.repositories': {
            native: {
                repositories: {
                    stable: {
                        json: {
                            telegram: { version: '1.0.0' },
                            web: { version: '6.0.0' },
                            'js-controller': { version: '7.2.5' },
                        },
                    },
                },
            },
        },
        'system.config': { common: { activeRepo: ['stable'] } },
        'system.host.iobroker': { common: { installedVersion: '7.2.5' } },
    };
    const rows = {
        adapter: Object.entries(adapters).map(([name, version]) => ({
            id: `system.adapter.${name}`,
            value: {
                common: { name, version, ...(installedFrom[name] ? { installedFrom: installedFrom[name] } : {}) },
            },
        })),
        instance: [
            {
                id: 'system.adapter.telegram.0',
                value: { common: { name: 'telegram', enabled: !telegramOff, host: 'iobroker' }, native: {} },
            },
            {
                id: 'system.adapter.web.0',
                value: {
                    common: { name: 'web', enabled: true, host: 'iobroker' },
                    native: { bind: '0.0.0.0', secure: true, auth: true, ...instances['web.0'] },
                },
            },
        ],
        host: hosts.map(h => ({ id: `system.host.${h}`, value: { common: {} } })),
    };
    return {
        host: 'iobroker',
        log: { debug: () => {}, info: () => {}, warn: () => {} },
        getForeignObjectAsync: async id => objects[id] ?? null,
        getObjectViewAsync: async (design, search) => ({ rows: rows[search] }),
    };
}

/** OSV and npm as they answer: evil-pkg 1.0.3 is a known malicious version, old-lib 2.1.0 has a high vulnerability. */
function fakeNet({ osvDown = false } = {}) {
    const calls = [];
    const reply = (status, body) => ({ ok: status === 200, status, json: async () => body });
    const fetchImpl = async (url, init) => {
        calls.push(url);
        if (url.startsWith('https://api.osv.dev/')) {
            if (osvDown) {
                throw new Error('getaddrinfo ENOTFOUND api.osv.dev');
            }
            if (url.endsWith('/querybatch')) {
                const { queries } = JSON.parse(init.body);
                return reply(200, {
                    results: queries.map(q => {
                        const key = `${q.package.name}@${q.version}`;
                        if (key === 'evil-pkg@1.0.3') {
                            return { vulns: [{ id: 'MAL-2026-1234' }] };
                        }
                        if (key === 'big-lib@1.0.0') {
                            return {
                                vulns: [
                                    { id: 'GHSA-big1-0000-0000' },
                                    { id: 'GHSA-big2-0000-0000' },
                                    { id: 'GHSA-big3-0000-0000' },
                                ],
                            };
                        }
                        if (key === 'old-lib@2.1.0') {
                            return { vulns: [{ id: 'GHSA-aaaa-bbbb-cccc' }, { id: 'GHSA-low0-0000-0000' }] };
                        }
                        return {};
                    }),
                });
            }
            const id = decodeURIComponent(url.slice(url.lastIndexOf('/') + 1));
            const records = {
                'MAL-2026-1234': { id, summary: 'Malicious code in evil-pkg (npm)' },
                'GHSA-aaaa-bbbb-cccc': {
                    id,
                    summary: 'Prototype pollution in old-lib',
                    database_specific: { severity: 'HIGH' },
                    affected: [
                        {
                            package: { name: 'old-lib' },
                            ranges: [{ events: [{ introduced: '0' }, { fixed: '2.1.5' }] }],
                        },
                    ],
                },
                'GHSA-low0-0000-0000': { id, summary: 'minor', database_specific: { severity: 'LOW' } },
                'GHSA-big1-0000-0000': {
                    id,
                    summary: 'ReDoS in big-lib',
                    database_specific: { severity: 'HIGH' },
                    affected: [
                        {
                            package: { name: 'big-lib' },
                            ranges: [{ events: [{ introduced: '0' }, { fixed: '1.0.5' }] }],
                        },
                    ],
                },
                'GHSA-big2-0000-0000': {
                    id,
                    summary: 'Remote code execution in big-lib',
                    database_specific: { severity: 'CRITICAL' },
                    affected: [
                        {
                            package: { name: 'big-lib' },
                            ranges: [{ events: [{ introduced: '0' }, { fixed: '1.2.0' }] }],
                        },
                    ],
                },
                'GHSA-big3-0000-0000': {
                    id,
                    summary: 'Path traversal in big-lib',
                    database_specific: { severity: 'HIGH' },
                },
            };
            return reply(200, records[id]);
        }
        if (url.startsWith('https://registry.npmjs.org/')) {
            return reply(200, { versions: { '1.0.0': {}, '6.0.0': {} } });
        }
        throw new Error(`unexpected ${url}`);
    };
    return { calls, fetchImpl };
}

function setup(adapterOptions, netOptions, more = {}) {
    const root = tmp();
    fs.writeFileSync(path.join(root, 'package-lock.json'), JSON.stringify(LOCK));
    const data = tmp();
    const net = fakeNet(netOptions);
    const check = createSecurityCheck(fakeAdapter(adapterOptions), {
        rootDir: root,
        dataDir: () => data,
        osv: () => true,
        fetchImpl: net.fetchImpl,
        now: () => NOW,
        processInfo: { version: 'v24.11.0', uid: 1000 },
        ...more,
    });
    return { check, net, root };
}

test('inventory: every package version with the adapters that pull it in, nested and hoisted', () => {
    const { packages, adapters } = inventory(LOCK);
    assert.equal(adapters, 2);
    const by = Object.fromEntries(packages.map(p => [`${p.name}@${p.version}`, p.adapters]));
    assert.deepEqual(by['evil-pkg@1.0.3'], ['telegram']);
    assert.deepEqual(by['old-lib@2.1.0'], ['telegram']);
    assert.deepEqual(by['old-lib@3.0.0'], ['web']);
    assert.deepEqual(by['@s/ok@1.0.0'], ['web']);
    assert.equal(by.linked, undefined, 'links are no packages');
    assert.equal(inventory({ lockfileVersion: 1, dependencies: {} }), null);
});

test('a known malicious version is critical, a high vulnerability is listed with its fix, low ones are not', async () => {
    const { check } = setup();
    const result = await check.run('full');
    const mal = result.findings.find(f => f.id === 'MAL-2026-1234');
    assert.equal(mal.severity, 'critical');
    assert.equal(mal.kind, 'malicious package');
    assert.equal(`${mal.package}@${mal.version}`, 'evil-pkg@1.0.3');
    assert.equal(mal.adapter, 'telegram');
    assert.match(mal.fix, /compromised/);
    assert.equal(result.findings[0].severity, 'critical', 'the worst first');

    const vuln = result.findings.find(f => f.id === 'GHSA-aaaa-bbbb-cccc');
    assert.equal(vuln.severity, 'high');
    assert.match(vuln.fix, /old-lib 2\.1\.5 or newer/);
    assert.ok(!result.findings.some(f => f.id === 'GHSA-low0-0000-0000'), 'low severity is not reported');
    assert.deepEqual(result.counts, { critical: 2, high: 1 });
    assert.deepEqual(result.notChecked, []);
    assert.match(result.limit, /does not prove that the system is clean/);
});

test('an adapter installed from a file or GitHub is a note, not an alarm', async () => {
    const { check } = setup({
        installedFrom: { telegram: '/tmp/iobroker-cmd-x/iobroker.telegram-1.0.0.tgz', web: 'iobroker.web@6.0.0' },
    });
    const result = await check.run('quick');
    const origin = result.findings.filter(f => f.kind === 'origin');
    assert.deepEqual(
        origin.map(f => [f.severity, f.adapter, f.id]),
        [['note', 'telegram', 'installed-from-elsewhere']],
    );
    assert.match(origin[0].detail, /iobroker\.telegram-1\.0\.0\.tgz/);
});

test('the time of the check is given in the time zone of the house', async () => {
    const { check } = setup({}, {}, { timeZone: () => 'Europe/Berlin' });
    const result = await check.run('quick');
    assert.equal(result.checkedAt, '2026-12-09 11:00 (Europe/Berlin)');
});

test('OSV not reachable: the report comes with "not checked: OSV" instead of an error', async () => {
    const { check } = setup({}, { osvDown: true });
    const result = await check.run('full');
    assert.ok(
        result.notChecked.some(n => /^OSV: osv\.dev could not be reached/.test(n)),
        result.notChecked.join('\n'),
    );
    assert.ok(!result.findings.some(f => f.kind.endsWith('package')));
});

test('a repeated check gives the same result and asks the network only once a day', async () => {
    const { check, net } = setup();
    const first = await check.run('full');
    const asked = net.calls.length;
    const second = await check.run('full');
    assert.deepEqual(second, first);
    assert.equal(net.calls.length, asked, 'the second check is answered from the cache');
});

test('quick uses no network; OSV switched off is named', async () => {
    const quick = setup();
    const result = await quick.check.run('quick');
    assert.equal(quick.net.calls.length, 0);
    assert.ok(result.notChecked.some(n => /not asked in the quick check/.test(n)));

    const off = setup({}, {}, { osv: () => false });
    const full = await off.check.run('full');
    assert.ok(!off.net.calls.some(u => u.includes('osv.dev')));
    assert.ok(full.notChecked.some(n => /switched off in the settings/.test(n)));
});

test('configuration: web without login on all interfaces, no HTTPS, root, Node.js past its end; other hosts not checked', async () => {
    const { check } = setup(
        { instances: { 'web.0': { auth: false, secure: false, bind: '0.0.0.0' } }, hosts: ['iobroker', 'pi2'] },
        {},
        { processInfo: { version: 'v20.18.0', uid: 0 } },
    );
    const result = await check.run('quick');
    const ids = result.findings.filter(f => f.kind === 'configuration').map(f => `${f.severity} ${f.id}`);
    assert.deepEqual(ids.sort(), [
        'high no-authentication',
        'high node-end-of-life',
        'high runs-as-root',
        'medium no-https',
    ]);
    assert.ok(result.notChecked.some(n => /^host pi2: only the host of pi-agent/.test(n)));
});

test('a missing package-lock.json is named, the rest is still checked', async () => {
    const { check, root } = setup();
    fs.rmSync(path.join(root, 'package-lock.json'));
    const result = await check.run('quick');
    assert.ok(result.notChecked.some(n => /package-lock\.json could not be read/.test(n)));
    assert.equal(result.packages, 0);
});

test('severity from CVSS 3 when the database names none, and the fixed version', () => {
    assert.equal(cvss3Score('CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H'), 9.8);
    assert.equal(cvss3Score('CVSS:3.1/AV:N/AC:L/PR:N/UI:R/S:C/C:L/I:L/A:N'), 6.1);
    assert.equal(cvss3Score('CVSS:4.0/AV:N'), null);
    assert.equal(
        vulnSeverity({
            id: 'X',
            severity: [{ type: 'CVSS_V3', score: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H' }],
        }),
        'critical',
    );
    assert.equal(vulnSeverity({ id: 'MAL-1' }), 'critical');
    assert.equal(vulnSeverity({ id: 'X' }), '');
    const vuln = {
        affected: [{ package: { name: 'a' }, ranges: [{ events: [{ fixed: '1.2.0' }, { fixed: '2.0.1' }] }] }],
    };
    assert.equal(fixedVersion(vuln, 'a', '1.5.0'), '2.0.1');
    assert.equal(fixedVersion(vuln, 'b', '1.5.0'), '');
});

test('one finding per package version: the worst severity, all advisories, the version that fixes them all', async () => {
    const { check } = setup();
    const result = await check.run('full');
    const big = result.findings.filter(f => f.package === 'big-lib');
    assert.equal(big.length, 1);
    assert.equal(big[0].severity, 'critical');
    assert.equal(big[0].id, 'GHSA-big2-0000-0000, GHSA-big1-0000-0000, GHSA-big3-0000-0000');
    assert.match(big[0].detail, /^3 known vulnerabilities, the worst: Remote code execution in big-lib\.$/);
    assert.match(big[0].fix, /big-lib 1\.2\.0 or newer .*; for 1 of them no fixed version is known yet/);
});

test('an adapter without an enabled instance on this host is marked (off), and so is its package finding', async () => {
    const { check } = setup({ telegramOff: true, installedFrom: { telegram: 'https://github.com/x/telegram' } });
    const result = await check.run('full');
    const mal = result.findings.find(f => f.kind === 'malicious package');
    assert.equal(mal.adapter, 'telegram (off)');
    const old = result.findings.find(f => f.package === 'old-lib');
    assert.match(old.detail, /None of these adapters has an enabled instance on this host/);
    const big = result.findings.find(f => f.package === 'big-lib');
    assert.doesNotMatch(big.detail, /enabled instance/, 'web runs');
    assert.equal(result.findings.find(f => f.id === 'installed-from-elsewhere').adapter, 'telegram (off)');
});
