'use strict';

// The findings of the security check for the page "Health" of admin (message getHealth).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startAgent, stopAgent } = require('./helpers/agent-harness');
const { saveReport, readReport, healthFindings, MAX_FINDINGS } = require('../lib/security-health');
const { writeState } = require('../lib/security-watch');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pi-agent-health-'));
const faux = () => import('@earendil-works/pi-ai/providers/faux');

/** A finding of the security check. */
const finding = (severity, kind, id, more = {}) => ({
    severity,
    kind,
    id,
    adapter: '',
    package: '',
    version: '',
    detail: `${id} found.`,
    fix: 'Do something.',
    ...more,
});

const FINDINGS = [
    finding('critical', 'malicious package', 'MAL-1', { package: 'evil', version: '1.0.0', key: 'k-evil' }),
    finding('high', 'vulnerable package', 'GHSA-1', { package: 'axios', version: '0.1.0', key: 'k-axios' }),
    finding('high', 'configuration', 'no-authentication', { adapter: 'web.0' }),
    finding('high', 'configuration', 'runs-as-root'),
    finding('medium', 'suspicious connection', 'mining-port', { adapter: 'javascript.0' }),
    finding('medium', 'suspicious connection', 'mining-port-2', { adapter: 'javascript.0' }),
    finding('note', 'origin', 'not-on-npm', { adapter: 'mine' }),
];

test('getHealth findings: severities of admin, no configuration admin checks itself, no notes, no accepted ones', () => {
    const out = healthFindings(FINDINGS, new Set(['k-axios']));
    assert.deepEqual(
        out.map(f => [f.check, f.severity, f.subject]),
        [
            ['maliciousPackage', 'error', 'evil 1.0.0'],
            ['configuration', 'warning', 'runs-as-root'],
            ['suspiciousConnection', 'warning', 'javascript.0'],
            ['suspiciousConnection', 'warning', 'javascript.0 (mining-port-2)'],
        ],
    );
    assert.ok(out.every(f => f.lens === 'security' && /^[A-Za-z0-9_-]+$/.test(f.check)));
    assert.deepEqual(out[0].title, { en: 'Malicious packages', de: 'Schadpakete', ru: 'Вредоносные пакеты' });
    assert.equal(out[0].message, 'MAL-1 found. Do something.');
});

test('getHealth findings: at most 20; the last full check is kept in a file', () => {
    const many = Array.from({ length: 30 }, (_, i) =>
        finding('high', 'vulnerable package', `GHSA-${i}`, { package: `p${i}`, version: '1.0.0' }),
    );
    assert.equal(healthFindings(many).length, MAX_FINDINGS);

    const dir = tmp();
    assert.deepEqual(readReport(dir), [], 'no check yet');
    saveReport(dir, /** @type {any} */ ({ findings: FINDINGS }));
    assert.deepEqual(readReport(dir), FINDINGS);
});

/** Send getHealth like admin does and return the answer. */
function getHealth(agent) {
    return new Promise(resolve => {
        const sendTo = agent.sendTo.bind(agent);
        agent.sendTo = (to, cmd, answer) => {
            agent.sendTo = sendTo;
            resolve(answer);
        };
        agent.onMessage({ command: 'getHealth', message: { lang: 'de' }, from: 'system.adapter.admin.0', callback: { id: 1 } });
    });
}

test('getHealth: answered from the last full check, without accepted findings; nothing when the check is off', async () => {
    const f = await faux();
    const dataDir = tmp();
    saveReport(dataDir, /** @type {any} */ ({ findings: FINDINGS }));
    writeState(dataDir, {
        v: 1,
        at: 0,
        packages: {},
        adapters: {},
        installScripts: [],
        scripts: {},
        seen: {},
        accepted: { 'k-evil': { at: 0, what: 'evil 1.0.0' } },
    });
    const on = await startAgent({ dataDir, responses: [f.fauxAssistantMessage('hi')] });
    assert.deepEqual(
        (await getHealth(on.agent)).map(h => h.check),
        ['vulnerablePackage', 'configuration', 'suspiciousConnection', 'suspiciousConnection'],
        'the malicious package accepted after the check is left out',
    );
    await stopAgent(on.agent);

    const off = await startAgent({
        dataDir,
        config: { securityEnabled: false },
        responses: [f.fauxAssistantMessage('hi')],
    });
    assert.deepEqual(await getHealth(off.agent), []);
    await stopAgent(off.agent);
});
