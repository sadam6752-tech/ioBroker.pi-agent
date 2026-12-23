'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { habitTexts } = require('./habits');

/**
 * Suggestions from the habits (lib/habits.js): now and then one habit or one regular correction of a script is told
 * in the chat, with a check against the past days and two buttons. Nothing is switched, no script is created or
 * changed. A suggestion that was answered never comes again, one without an answer once more after a month.
 *
 * What was suggested is kept in the data directory of the instance (habits-state.json).
 */

const STATE_FILE = 'habits-state.json';
const STATE_VERSION = 1;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Share of the days on which the rule or the new value would have been right: stricter than for the report. */
const MIN_RIGHT = { habit: 0.6, correction: 0.5 };
/** Without an answer: again after this time, and at most so often. */
const REPEAT_AFTER = 30 * DAY;
const MAX_TIMES = 2;
/** The data of the buttons: "pi-agent:habit:<id>:yes" or "…:no". */
const BUTTON = /^pi-agent:habit:([0-9a-f]{8}):(yes|no)$/;

/** @returns {import('./types').SuggestionState} a state without anything in it */
const emptyState = () => ({ v: STATE_VERSION, chat: '', language: '', lastRun: 0, sent: {} });

/**
 * Read what was suggested so far.
 *
 * @param {string} dir data directory of the instance
 * @returns {import('./types').SuggestionState} state, an empty one without a file
 */
function readState(dir) {
    let text;
    try {
        text = fs.readFileSync(path.join(dir, STATE_FILE), 'utf8');
    } catch (e) {
        if (Object(e).code === 'ENOENT') {
            return emptyState();
        }
        throw e;
    }
    // a damaged file is an error: starting anew would repeat what was declined
    const state = Object(JSON.parse(text));
    if (state.v !== STATE_VERSION) {
        throw new Error(`${STATE_FILE} has an unknown version`);
    }
    return {
        v: STATE_VERSION,
        chat: String(state.chat || ''),
        language: String(state.language || ''),
        lastRun: Number(state.lastRun) || 0,
        sent: Object(state.sent),
    };
}

/**
 * Write the state.
 *
 * @param {string} dir data directory of the instance
 * @param {import('./types').SuggestionState} state state
 */
function writeState(dir, state) {
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, STATE_FILE);
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(state));
    fs.renameSync(`${file}.tmp`, file);
}

/**
 * The number of suggestions per week from the settings.
 *
 * @param {unknown} value setting
 * @returns {number} 1 to 7
 */
function perWeek(value) {
    const n = Math.floor(Number(value));
    return Number.isFinite(n) ? Math.min(7, Math.max(1, n)) : 1;
}

/**
 * Whether it is time to look for the next suggestion: they are spread over the week, and never more than allowed.
 *
 * @param {import('./types').SuggestionState} state state
 * @param {number} limit suggestions per week
 * @param {number} now current time (ms)
 * @returns {boolean} true when the habits should be computed
 */
function isDue(state, limit, now) {
    // an hour of play: the timer runs once a day, not to the second
    const recent = Object.values(state.sent).filter(s => now - s.at < 7 * DAY - HOUR).length;
    return recent < limit && now - state.lastRun >= Math.floor(7 / limit) * DAY - HOUR;
}

/**
 * What could be suggested, the most reliable first.
 *
 * @param {import('./types').HabitsResult} result result of analyseHabits
 * @returns {import('./types').Suggestion[]} suggestions
 */
function suggestionsOf(result) {
    const list = [
        ...result.habits
            .filter(h => !h.timer)
            .map(habit => ({
                keys: habit.items.map(i => `habit|${i.id}|${i.val}`).sort(),
                right: (habit.hits + habit.already) / habit.days,
                min: MIN_RIGHT.habit,
                unsure: false,
                habit,
            })),
        ...result.corrections.map(correction => ({
            keys: [['correction', correction.script, correction.id, correction.auto].join('|')],
            right: correction.near / correction.days,
            min: MIN_RIGHT.correction,
            // only the device reported it: perhaps it is broken
            unsure: correction.how.every(h => h === 'switch'),
            correction,
        })),
    ];
    return list
        .filter(s => s.right >= s.min)
        .map(({ min: _min, ...s }) => ({
            ...s,
            id: crypto.createHash('sha256').update(s.keys.join('\n')).digest('hex').slice(0, 8),
        }))
        .sort((a, b) => Number(a.unsure) - Number(b.unsure) || b.right - a.right);
}

/**
 * The next suggestion.
 *
 * @param {import('./types').Suggestion[]} suggestions result of suggestionsOf
 * @param {import('./types').SuggestionState} state state
 * @param {number} now current time (ms)
 * @returns {import('./types').Suggestion | undefined} the first that was not answered and not told recently
 */
function nextSuggestion(suggestions, state, now) {
    // the same device in another company or on other days is the same thing for somebody who declined it
    return suggestions.find(({ keys }) =>
        Object.values(state.sent)
            .filter(before => before.keys.some(k => keys.includes(k)))
            .every(before => !before.answer && before.times < MAX_TIMES && now - before.at >= REPEAT_AFTER),
    );
}

const TEXTS = {
    en: {
        habit: '💡 Suggestion: this could be automated',
        correction: '💡 Suggestion: a script could be adapted',
        past: (days, right, wrong) =>
            `Checked against the last ${days} days: a rule would have been right on ${right} and wrong on ${wrong}.`,
        near: (days, near, val) =>
            `Checked against the last ${days} days of the script: ${val} would have been about right on ${near}.`,
        note: 'Nothing was switched or changed.',
        yes: '👍 Good idea',
        no: '🚫 Do not suggest',
        makeRule: rule =>
            `👍 pi-agent does not create the rule by itself. If you want it, write to the agent, for example:\n\n“Create a script: ${rule}”\n\nWith this message the language model learns of the habit too.`,
        changeScript: (script, what, auto, val) =>
            `👍 To change it, set ${val} instead of ${auto} for ${what} in ${script}. pi-agent changes nothing by itself.`,
        declined: '🚫 Understood, this will not be suggested again.',
    },
    de: {
        habit: '💡 Vorschlag: Das ließe sich automatisieren',
        correction: '💡 Vorschlag: Ein Skript ließe sich anpassen',
        past: (days, right, wrong) =>
            `Geprüft an den letzten ${days} Tagen: Eine Regel hätte an ${right} richtig und an ${wrong} falsch gelegen.`,
        near: (days, near, val) =>
            `Geprüft an den letzten ${days} Tagen des Skripts: ${val} hätte an ${near} etwa gepasst.`,
        note: 'Es wurde nichts geschaltet oder geändert.',
        yes: '👍 Gute Idee',
        no: '🚫 Nicht vorschlagen',
        makeRule: rule =>
            `👍 pi-agent legt die Regel nicht von selbst an. Wenn du sie möchtest, schreib dem Agenten zum Beispiel:\n\n„Lege ein Skript an: ${rule}“\n\nMit dieser Nachricht erfährt auch das Sprachmodell von der Gewohnheit.`,
        changeScript: (script, what, auto, val) =>
            `👍 Zum Ändern in ${script} für ${what} ${val} statt ${auto} setzen. pi-agent ändert von selbst nichts.`,
        declined: '🚫 Verstanden, das wird nicht mehr vorgeschlagen.',
    },
    ru: {
        habit: '💡 Предложение: это можно автоматизировать',
        correction: '💡 Предложение: можно поправить скрипт',
        past: (days, right, wrong) =>
            `Проверка по последним дням (${days}): правило было бы верным в ${right}, ошиблось бы в ${wrong}.`,
        near: (days, near, val) =>
            `Проверка по последним дням работы скрипта (${days}): значение ${val} примерно подошло бы в ${near}.`,
        note: 'Ничего не переключено и не изменено.',
        yes: '👍 Подходит',
        no: '🚫 Не предлагать',
        makeRule: rule =>
            `👍 Сам pi-agent правило не создаёт. Если оно нужно, напишите агенту, например:\n\n«Создай скрипт: ${rule}»\n\nИз этого сообщения о привычке узнает и языковая модель.`,
        changeScript: (script, what, auto, val) =>
            `👍 Чтобы изменить, поставьте в скрипте ${script} для ${what} значение ${val} вместо ${auto}. Сам pi-agent ничего не меняет.`,
        declined: '🚫 Понял, больше не предложу.',
    },
};

/**
 * The message of a suggestion, its buttons and the answer to "yes".
 *
 * @param {import('./types').Suggestion} suggestion suggestion
 * @param {string} language language code; without texts of its own English
 * @returns {{ text: string, buttons: Array<{ text: string, data: string }>, yes: string }} texts
 */
function suggestionMessage(suggestion, language) {
    const t = TEXTS[language] || TEXTS.en;
    const words = habitTexts(language);
    const { habit, correction, id } = suggestion;
    const lines = [];
    let yes = '';
    if (habit) {
        const right = habit.hits + habit.already;
        lines.push(t.habit, '', words.when(habit), ...habit.items.map(i => `• ${words.item(i)}`));
        lines.push('', t.past(habit.days, right, habit.days - right));
        // the state id too: names are not unique
        yes = t.makeRule(
            `${words.when(habit)}: ${habit.items.map(i => `${i.name} (${i.id}) → ${words.value(i.val)}`).join(', ')}`,
        );
    } else if (correction) {
        const [first, second, by] = words.correction(correction);
        const val = words.value(correction.val);
        lines.push(t.correction, '', first, second, by, '', t.near(correction.days, correction.near, val));
        yes = t.changeScript(
            words.script(correction.script),
            words.label(correction),
            words.value(correction.auto),
            val,
        );
    }
    lines.push(t.note);
    return {
        text: lines.map(line => line.trim()).join('\n'),
        buttons: [
            { text: t.yes, data: `pi-agent:habit:${id}:yes` },
            { text: t.no, data: `pi-agent:habit:${id}:no` },
        ],
        yes,
    };
}

/**
 * The answer to a declined suggestion.
 *
 * @param {string} language language code
 * @returns {string} text
 */
const declinedText = language => (TEXTS[language] || TEXTS.en).declined;

/**
 * Read the data of a pressed button.
 *
 * @param {string} text text of a request
 * @returns {{ id: string, answer: 'yes' | 'no' } | null} null when it is no button of a suggestion
 */
function parseButton(text) {
    const match = BUTTON.exec(String(text || '').trim());
    return match ? { id: match[1], answer: match[2] === 'yes' ? 'yes' : 'no' } : null;
}

module.exports = {
    STATE_FILE,
    declinedText,
    isDue,
    nextSuggestion,
    parseButton,
    perWeek,
    readState,
    suggestionMessage,
    suggestionsOf,
    writeState,
};
