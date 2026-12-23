'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const suggestions = require('../lib/habit-suggestions');
const { startAgent, stopAgent } = require('./helpers/agent-harness');

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.parse('2026-12-23T17:00:00Z');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pi-agent-suggest-'));

const habit = (id, extra = {}) => ({
    kind: 'all',
    base: 'clock',
    at: 746,
    minute: 746,
    nearSun: '',
    timer: false,
    hits: 18,
    already: 1,
    wrong: 11,
    days: 30,
    how: ['app'],
    items: [{ id, name: `Lamp ${id}`, room: 'Office', val: 'on' }],
    ...extra,
});
const correction = (id, extra = {}) => ({
    id,
    name: 'Blind',
    room: 'Guest',
    script: 'script.js.Blinds.Up',
    auto: '25',
    val: '43',
    how: ['switch', 'app'],
    after: 40,
    hits: 16,
    near: 16,
    days: 30,
    ...extra,
});
const result = (habits, corrections = []) => ({
    start: NOW - 30 * DAY,
    end: NOW,
    events: 100,
    counts: {},
    buttons: [],
    habits,
    corrections,
});

test('suggestionsOf: only what was right often enough, timers never, an unsure one last', () => {
    const list = suggestions.suggestionsOf(
        result(
            [
                habit('a'),
                habit('rare', { hits: 15, already: 0, wrong: 15 }),
                habit('timer', { hits: 30, already: 0, wrong: 0, timer: true }),
            ],
            [
                correction('broken', { how: ['switch'], hits: 29, near: 29 }),
                correction('b'),
                correction('seldom', { hits: 11, near: 11 }),
                correction('scattered', { hits: 20, near: 8 }),
            ],
        ),
    );
    assert.deepEqual(
        list.map(s => s.keys[0]),
        ['habit|a|on', 'correction|script.js.Blinds.Up|b|25', 'correction|script.js.Blinds.Up|broken|25'],
    );
    assert.ok(list.every(s => /^[0-9a-f]{8}$/.test(s.id)));
});

test('nextSuggestion: answered never again, unanswered once more after a month', () => {
    const list = suggestions.suggestionsOf(result([habit('a'), habit('b', { hits: 17 })]));
    const state = suggestions.readState(tmp());
    const [a, b] = list;
    assert.equal(suggestions.nextSuggestion(list, state, NOW), a);
    state.sent[a.id] = { at: NOW, times: 1, keys: a.keys, yes: '' };
    assert.equal(suggestions.nextSuggestion(list, state, NOW + DAY), b);
    assert.equal(suggestions.nextSuggestion(list, state, NOW + 31 * DAY), a, 'no answer: once more');
    state.sent[a.id].times = 2;
    assert.equal(suggestions.nextSuggestion(list, state, NOW + 99 * DAY), b, 'but not a third time');
    state.sent[b.id] = { at: NOW, times: 1, keys: b.keys, yes: '', answer: 'no' };
    assert.equal(suggestions.nextSuggestion(list, state, NOW + 999 * DAY), undefined);
    // the declined lamp comes back together with another one, on other days
    const together = habit('b', { kind: 'workdays', items: [...habit('b').items, ...habit('c').items] });
    const later = suggestions.suggestionsOf(result([together]));
    assert.equal(suggestions.nextSuggestion(later, state, NOW + 999 * DAY), undefined);
});

test('isDue: spread over the week, never more than the limit', () => {
    for (const [limit, expected] of [
        [1, 5],
        [2, 9],
        [3, 13],
        [7, 28],
    ]) {
        const state = suggestions.readState(tmp());
        const sent = [];
        for (let day = 0; day < 28; day++) {
            // the timer is a little early or late
            const now = NOW + day * DAY + (day % 3) * 60_000;
            if (suggestions.isDue(state, limit, now)) {
                state.lastRun = now;
                state.sent[day] = { at: now, times: 1, keys: [String(day)], yes: '' };
                sent.push(day);
            }
        }
        assert.ok(sent.length >= expected - 2 && sent.length <= limit * 4, `${limit}: ${sent}`);
        for (const day of sent) {
            assert.ok(sent.filter(d => d >= day && d < day + 7).length <= limit, `${limit}: ${sent}`);
        }
    }
    assert.deepEqual([undefined, 0, 'x', 3, '2', 99].map(suggestions.perWeek), [1, 1, 1, 3, 2, 7]);
});

test('suggestionMessage: every language, no gaps, both buttons', () => {
    const [h, c] = suggestions.suggestionsOf(result([habit('hm.0.a')], [correction('sh.0.b')]));
    for (const language of ['en', 'de', 'ru', 'fr']) {
        const first = suggestions.suggestionMessage(h, language);
        assert.match(first.text, /16:26/);
        assert.match(first.text, /30.*19.*11/, 'days, right, wrong');
        assert.match(first.yes, /hm\.0\.a/, 'the id for the script');
        const second = suggestions.suggestionMessage(c, language);
        assert.match(second.text, /Blinds\.Up.*25.*43/);
        assert.match(second.yes, /43.*25|25.*43/);
        for (const m of [first, second]) {
            assert.doesNotMatch(m.text + m.yes, /undefined|NaN|=>|script\.js/);
            assert.deepEqual(
                m.buttons.map(b => suggestions.parseButton(b.data)?.answer),
                ['yes', 'no'],
            );
            assert.ok(m.buttons.every(b => b.data.length <= 64));
        }
    }
    assert.equal(suggestions.parseButton('pi-agent:yes'), null);
    assert.equal(suggestions.parseButton('pi-agent:habit:12345678:maybe'), null);
});

test('readState: a damaged file is an error, not a new start', () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, suggestions.STATE_FILE), '{"v":1,');
    assert.throws(() => suggestions.readState(dir));
    fs.writeFileSync(path.join(dir, suggestions.STATE_FILE), '{"v":9}');
    assert.throws(() => suggestions.readState(dir), /unknown version/);
});

// the timers of the fake adapter do not keep the process alive, the pauses between two requests are such timers
const alive = setInterval(() => {}, 1000);
test.after(() => clearInterval(alive));

/**
 * An agent with a recorder in which somebody switches the light off about 22:30.
 *
 * @param {object} config settings
 * @param {string} instance messenger
 * @returns {Promise<object>} running instance with its data directory
 */
async function agentWith(config, instance = 'telegram.0') {
    const dataDir = tmp();
    const midnight = Date.parse(new Date().toISOString().slice(0, 10));
    const events = [];
    for (let i = 1; i <= 29; i++) {
        const base = { id: 'hm.0.light', name: 'Secret lamp', role: 'switch', room: 'Hall', src: 'user', ack: false };
        const from = 'system.adapter.admin.0';
        events.push({ ...base, from, ts: midnight - i * DAY + 15 * HOUR + ((i * 37) % 180) * 60_000, val: true });
        events.push({ ...base, from, ts: midnight - i * DAY + 21.5 * HOUR + ((i * 7) % 11) * 60_000, val: false });
    }
    events.sort((a, b) => a.ts - b.ts);
    const agent = await startAgent({
        dataDir,
        config: {
            messengers: [{ enabled: true, instance, users: '1', prefix: '' }],
            timeZone: 'Europe/Berlin',
            habitsEnabled: true,
            ...config,
        },
        seed: {
            objects: {
                'system.adapter.recorder.0': { type: 'instance', common: { name: 'recorder', enabled: true } },
                'system.config': { type: 'config', common: { language: 'en', latitude: 52, longitude: 13 } },
            },
        },
        responses: [],
        hooks: {
            sendToAsync: (to, command, m) =>
                to === 'recorder.0' && command === 'getEvents'
                    ? { events: events.filter(e => e.ts >= m.start && e.ts <= m.end), more: false }
                    : undefined,
        },
    });
    return { ...agent, dataDir };
}

const press = async (agent, db, instance, chat, data) => {
    const base = `${instance}.communicate`;
    const ts = Date.now();
    for (const [id, val] of [
        ['requestChatId', chat],
        ['requestUserId', 1],
        ['requestMessageId', 5],
    ]) {
        db.setState(`${base}.${id}`, { val, ack: true, ts });
    }
    await agent.onStateChange(`${base}.request`, { val: `[Alex]${data}`, ack: true, ts });
};

for (const instance of ['telegram.0', 'max.0']) {
    test(`a suggestion in ${instance}: sent once, answered by a button, nothing written`, async () => {
        const { agent, db, dataDir } = await agentWith({ habitsSuggest: true, habitsPerWeek: 7 }, instance);
        assert.ok(agent.suggestTimer, 'planned');
        await agent.suggestHabit();
        assert.deepEqual(agent.sent, [], 'no chat has asked for the habits yet');

        const state = suggestions.readState(dataDir);
        suggestions.writeState(dataDir, { ...state, chat: `${instance}/100`, language: 'de' });
        await agent.suggestHabit();
        assert.equal(agent.sent.length, 1);
        const [to, command, message] = agent.sent[0];
        assert.deepEqual([to, command, String(message.chatId)], [instance, 'send', '100']);
        assert.match(message.text, /Vorschlag[\s\S]*Secret lamp[\s\S]*Geprüft an den letzten/);
        const row = (message.reply_markup?.inline_keyboard || message.keyboard)[0];
        const [yes, no] = row.map(b => b.callback_data || b.callback);
        await agent.suggestHabit();
        assert.equal(agent.sent.length, 1, 'not twice on one day');

        await press(agent, db, instance, 999, no);
        assert.equal(Object.values(suggestions.readState(dataDir).sent)[0].answer, undefined, 'another chat');
        await press(agent, db, instance, 100, yes);
        assert.equal(Object.values(suggestions.readState(dataDir).sent)[0].answer, 'yes');
        assert.match(JSON.stringify(agent.sent.at(-1)), /Lege ein Skript an.*hm\.0\.light/);
        await press(agent, db, instance, 100, no);
        assert.equal(Object.values(suggestions.readState(dataDir).sent)[0].answer, 'no');
        assert.match(JSON.stringify(agent.sent.at(-1)), /nicht mehr vorgeschlagen/);

        assert.deepEqual(db.writes || [], []);
        assert.doesNotMatch(JSON.stringify(agent.logs), /Secret|hm\.0\./);
        await stopAgent(agent);
    });
}

test('suggestions are off by default, and off without the report', async () => {
    for (const config of [{}, { habitsSuggest: true, habitsEnabled: false }]) {
        const { agent } = await agentWith(config);
        assert.equal(agent.suggestTimer, undefined);
        await stopAgent(agent);
    }
});
