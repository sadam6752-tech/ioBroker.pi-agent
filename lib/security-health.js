'use strict';

/**
 * The findings of the security check for the page "Health" of admin (message `getHealth`, flag
 * `common.supportedMessages.health`, see docs/systemHealth.md of ioBroker.admin).
 *
 * Admin asks during every deep check and waits at most 10 seconds, so the answer comes from the last full check
 * (kept in REPORT_FILE), never from a new one. Admin checks the configuration itself (servers without login or HTTPS,
 * Node.js without security updates): those findings are left out, so that none is shown twice. Notes are left out
 * too; accepted findings are left out even when they were accepted after the check.
 */

const fs = require('node:fs');
const path = require('node:path');

/** The last full check, next to the state of the security check. */
const REPORT_FILE = 'security-report.json';

/** Findings admin takes from one instance. */
const MAX_FINDINGS = 20;

/** Configuration findings that admin finds itself. */
const ADMIN_CHECKS = new Set(['no-authentication', 'no-https', 'node-not-lts', 'node-end-of-life']);

/** Severity of the security check -> severity of admin; a missing one is not reported. */
const SEVERITY = { critical: 'error', high: 'warning', medium: 'warning', low: 'info' };

/** Kind of finding -> check name of admin and the heading of its findings. */
const KINDS = {
    'malicious package': ['maliciousPackage', 'Malicious packages', 'Schadpakete', 'Вредоносные пакеты'],
    'vulnerable package': ['vulnerablePackage', 'Vulnerable packages', 'Verwundbare Pakete', 'Уязвимые пакеты'],
    origin: [
        'origin',
        'Adapters from unusual sources',
        'Adapter aus ungewöhnlichen Quellen',
        'Адаптеры из необычных источников',
    ],
    configuration: ['configuration', 'Risky settings', 'Riskante Einstellungen', 'Рискованные настройки'],
    'changed files': [
        'changedFiles',
        'Code changed without a new version',
        'Code ohne neue Version geändert',
        'Код изменён без новой версии',
    ],
    'install script': ['installScript', 'New install scripts', 'Neue Installationsskripte', 'Новые скрипты установки'],
    new: ['newAdapter', 'New adapters and versions', 'Neue Adapter und Versionen', 'Новые адаптеры и версии'],
    script: [
        'riskyScript',
        'Scripts with risky calls',
        'Skripte mit riskanten Aufrufen',
        'Скрипты с рискованными вызовами',
    ],
    'new port': ['newPort', 'New open ports', 'Neue offene Ports', 'Новые открытые порты'],
    'new process': ['newProcess', 'New processes', 'Neue Prozesse', 'Новые процессы'],
    'new connection': [
        'newConnection',
        'New outgoing connections',
        'Neue ausgehende Verbindungen',
        'Новые исходящие соединения',
    ],
    'suspicious connection': [
        'suspiciousConnection',
        'Connections to mining pools',
        'Verbindungen zu Mining-Pools',
        'Соединения с майнинг-пулами',
    ],
    'high load': ['highLoad', 'Long high CPU load', 'Lange hohe CPU-Last', 'Долгая высокая нагрузка CPU'],
};

/**
 * Keep the last full check for getHealth.
 *
 * @param {string} dir instance data directory
 * @param {import('./types').SecurityReport} report answer of the full check
 */
function saveReport(dir, report) {
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, REPORT_FILE);
    fs.writeFileSync(`${file}.tmp`, JSON.stringify({ findings: report.findings || [] }));
    fs.renameSync(`${file}.tmp`, file);
}

/**
 * The findings of the last full check, or [] when there was none.
 *
 * @param {string} dir instance data directory
 * @returns {import('./types').SecurityFinding[]} findings
 */
function readReport(dir) {
    try {
        const findings = JSON.parse(fs.readFileSync(path.join(dir, REPORT_FILE), 'utf8')).findings;
        return Array.isArray(findings) ? findings : [];
    } catch {
        return [];
    }
}

/**
 * The findings for admin.
 *
 * @param {import('./types').SecurityFinding[]} findings of the last full check, the worst first
 * @param {Set<string>} [accepted] keys of the accepted findings
 * @returns {Array<{check: string, severity: string, lens: string, subject: string, title: Record<string, string>, message: string}>} at most MAX_FINDINGS
 */
function healthFindings(findings, accepted = new Set()) {
    const out = [];
    const subjects = new Set();
    for (const f of findings) {
        const severity = SEVERITY[f.severity];
        if (!severity || ADMIN_CHECKS.has(f.id) || (f.key && accepted.has(f.key))) {
            continue;
        }
        const [check, en, de, ru] = KINDS[f.kind] || [
            String(f.kind || 'finding').replace(/[^A-Za-z0-9_-]+/g, '-'),
            'Security check',
            'Sicherheitsprüfung',
            'Проверка безопасности',
        ];
        let subject = [f.package, f.version].filter(Boolean).join(' ') || f.adapter || f.id || check;
        if (subjects.has(`${check}|${subject}`)) {
            subject = `${subject} (${f.id})`;
        }
        if (subjects.has(`${check}|${subject}`)) {
            continue;
        }
        subjects.add(`${check}|${subject}`);
        out.push({
            check,
            severity,
            lens: 'security',
            subject,
            title: { en, de, ru },
            message: [f.detail, f.fix].filter(Boolean).join(' '),
        });
        if (out.length >= MAX_FINDINGS) {
            break;
        }
    }
    return out;
}

module.exports = { REPORT_FILE, MAX_FINDINGS, saveReport, readReport, healthFindings };
