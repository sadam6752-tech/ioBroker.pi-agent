'use strict';

// lib/habits.js: habits of the people in the house from the history of ioBroker.recorder, and the tool habits_report,
// whose report goes to the chat and not to the model.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startAgent, stopAgent, waitFor } = require('./helpers/agent-harness');
const habits = require('../lib/habits');
const { parseLocalTime } = require('../lib/time');

const ZONE = 'Europe/Berlin';
const PLACE = { latitude: 50.2, longitude: 7.6 };
const DAY = 86_400_000;
const MIN = 60_000;
const at = text => parseLocalTime(text, ZONE);
/** 30 days, Mon 2026-11-23 to Tue 2026-12-22 */
const DAYS = Array.from({ length: 30 }, (_, i) => new Date(Date.UTC(2026, 10, 23 + i)).toISOString().slice(0, 10));
const START = at('2026-11-23 04:00');
const END = at('2026-12-23 03:00');
const workday = date => ![0, 6].includes(new Date(date).getUTCDay());
const jitter = i => ((i * 7) % 13) - 6; // -6 to 6 minutes

const event = (ts, id, val, extra = {}) => ({
    ts,
    id,
    name: id,
    room: '',
    role: 'switch.light',
    category: 'light',
    val,
    ack: false,
    src: 'user',
    from: 'system.adapter.vis-2.0',
    ...extra,
});
const device = { ack: true, src: 'adapter', from: 'system.adapter.hm-rpc.0' };
const script = name => ({ src: 'script', from: 'system.adapter.javascript.0', c: name });
const sorted = events => [...events].sort((a, b) => a.ts - b.ts);
const find = (events, options) =>
    habits.findHabits(habits.collectActions(sorted(events), options), {
        start: START,
        end: END,
        zone: ZONE,
        place: PLACE,
    });

test('time of the house: the day starts at 04:00, also across the change of the clocks', () => {
    const late = habits.houseTime(at('2026-12-23 00:20'), ZONE);
    const evening = habits.houseTime(at('2026-12-22 22:00'), ZONE);
    assert.equal(late.day, evening.day);
    assert.equal(late.minute, 20 * 60 + 20);
    for (const text of ['2026-03-29 12:00', '2026-10-25 23:00', '2026-12-23 00:20']) {
        const { day, minute } = habits.houseTime(at(text), ZONE);
        assert.equal(habits.instantOf(day, minute, ZONE), at(text), text);
    }
});

test('sunset and sunrise are right to a few minutes', () => {
    const { day } = habits.houseTime(at('2026-12-22 12:00'), ZONE);
    assert.ok(Math.abs(habits.sunTime(day, PLACE, false) - at('2026-12-22 16:30')) < 5 * MIN);
    assert.ok(Math.abs(habits.sunTime(day, PLACE, true) - at('2026-12-22 08:27')) < 5 * MIN);
});

test('a light switched off by hand on working days is a habit, with the days a rule would have been wrong', () => {
    const events = [];
    DAYS.forEach((d, i) => {
        events.push(event(at(`${d} 17:00`) + ((i * 97) % 180) * MIN, 'hm.0.light', true));
        if (workday(d) && i % 9 !== 0) {
            events.push(event(at(`${d} 22:30`) + jitter(i) * MIN, 'hm.0.light', false));
        }
    });
    const found = find(events);
    assert.equal(found.length, 1, JSON.stringify(found));
    const [h] = found;
    assert.equal(h.kind, 'workdays');
    assert.equal(h.base, 'clock');
    assert.deepEqual(
        h.items.map(i => i.val),
        ['off'],
    );
    assert.ok(Math.abs(h.minute - (18 * 60 + 30)) <= 5, String(h.minute));
    assert.equal(h.days, 22);
    assert.equal(h.hits + h.already + h.wrong, 22);
    assert.equal(h.wrong, 3, 'the light stayed on');
});

test('things done together are one habit; a script doing the same is none', () => {
    const events = [];
    DAYS.forEach((d, i) => {
        const ts = at(`${d} 23:50`) + jitter(i) * 2 * MIN; // on both sides of midnight
        events.push(event(at(`${d} 18:00`) + ((i * 53) % 200) * MIN, 'a.0.light', true));
        events.push(event(at(`${d} 09:00`) + ((i * 71) % 200) * MIN, 'b.0.blind', 100, { role: 'level.blind' }));
        events.push(event(ts, 'a.0.light', false));
        events.push(event(ts + MIN, 'b.0.blind', 0, { role: 'level.blind' }));
        events.push(event(at(`${d} 20:00`), 'c.0.light', i % 2 === 0, script('script.js.Timer')));
    });
    const found = find(events);
    assert.equal(found.length, 1, JSON.stringify(found));
    assert.equal(found[0].kind, 'all');
    assert.deepEqual(found[0].items.map(i => `${i.id} ${i.val}`).sort(), ['a.0.light off', 'b.0.blind 0']);
});

test('what happens at any time, or often, is no habit', () => {
    const events = [];
    DAYS.forEach((d, i) => {
        events.push(event(at(`${d} 07:00`) + ((i * 317) % 900) * MIN, 'a.0.light', i % 2 === 0));
        for (let n = 0; n < 40; n++) {
            events.push(event(at(`${d} 07:00`) + ((n * 22 + i * 5) % 900) * MIN, 'kitchen.0.light', n % 2 === 0));
        }
    });
    assert.deepEqual(find(events), []);
});

test('a habit that follows the sunset is told from one by the clock when the sun moves enough', () => {
    const events = [];
    const days = Array.from({ length: 30 }, (_, i) => new Date(Date.UTC(2026, 8, 1 + i)).toISOString().slice(0, 10));
    days.forEach((d, i) => {
        const { day } = habits.houseTime(at(`${d} 12:00`), ZONE);
        events.push(event(at(`${d} 08:00`) + ((i * 71) % 300) * MIN, 'b.0.blind', 100, { role: 'level.blind' }));
        events.push(
            event(habits.sunTime(day, PLACE, false) + (15 + jitter(i) / 3) * MIN, 'b.0.blind', 0, {
                role: 'level.blind',
            }),
        );
    });
    const found = habits.findHabits(habits.collectActions(sorted(events)), {
        start: at('2026-09-01 04:00'),
        end: at('2026-10-01 03:00'),
        zone: ZONE,
        place: PLACE,
    });
    assert.equal(found.length, 1, JSON.stringify(found));
    assert.equal(found[0].base, 'sunset');
    assert.ok(Math.abs(found[0].at - 15) <= 2);
    // in December the sunset hardly moves: both fit, and the report says so
    const december = [];
    DAYS.forEach((d, i) => {
        december.push(event(at(`${d} 09:00`) + ((i * 71) % 200) * MIN, 'b.0.blind', 100, { role: 'level.blind' }));
        december.push(event(at(`${d} 16:35`) + jitter(i) * MIN, 'b.0.blind', 0, { role: 'level.blind' }));
    });
    assert.equal(find(december)[0].nearSun, 'sunset');
});

test('who did it: app, voice, wall switch, button through a script, automation, echo of a group', () => {
    const t = at('2026-12-22 20:00');
    const events = [
        event(t - DAY, 'hm-rpc.0.a', true, device),
        event(t - DAY, 'hue.0.lamp', true, { ...device, from: 'system.adapter.hue.0' }),
        event(t - DAY, 'hue.0.group', true, { ...device, from: 'system.adapter.hue.0' }),
        // wall switch
        event(t, 'hm-rpc.0.a', false, device),
        // command by HomeKit with its confirmation: one action
        event(t + 5 * MIN, 'hm-rpc.0.a', true, { src: 'adapter', from: 'system.adapter.yahka.0' }),
        event(t + 5 * MIN + 900, 'hm-rpc.0.a', true, device),
        event(t + 10 * MIN, 'hm-rpc.0.a', false, { src: 'adapter', from: 'system.adapter.assistant.0' }),
        // a button passed on by a script; the group follows 4 s later
        event(t + 20 * MIN, 'hue.0.lamp', false, script('script.js.Button')),
        event(t + 20 * MIN + 500, 'hue.0.lamp', false, { ...device, from: 'system.adapter.hue.0' }),
        event(t + 20 * MIN + 4000, 'hue.0.group', false, { ...device, from: 'system.adapter.hue.0' }),
        event(t + 40 * MIN, 'hm-rpc.0.a', true, script('script.js.Timer')),
        event(t + 50 * MIN, 'hm-rpc.0.a', false, { src: 'adapter', from: 'system.adapter.pi-agent.0' }),
    ];
    const { actions, counts, buttons } = habits.collectActions(events, { isButton: s => s === 'script.js.Button' });
    assert.deepEqual(
        actions.map(a => a.how),
        ['switch', 'app', 'voice', 'button', 'auto', 'other'],
    );
    assert.equal(counts.echo, 1);
    assert.deepEqual(buttons, ['script.js.Button']);
});

test('locks, gates, heating and excluded things are never looked at; names that only sound like it are', () => {
    const t = at('2026-12-22 20:00');
    const names = (list, exclude) =>
        habits
            .collectActions(
                list.map((name, i) => event(t + i * MIN, `x.0.s${i}`, true, { name })),
                { exclude: habits.excludeTerms(exclude) },
            )
            .actions.map(a => a.name);
    assert.deepEqual(
        names(['Haustür', 'Garage light', 'Gartentor', 'Heizung Bad', 'Türschloss', 'Wallbox', 'Tor']),
        [],
    );
    const fine = ['Outdoor light', 'Clock light', 'Theater', 'Motor hood', 'Turmlicht'];
    assert.deepEqual(names(fine), fine);
    assert.deepEqual(names(['Kids lamp', 'Hall'], 'kids, office\ncellar'), ['Hall']);
});

test('isButtonScript: only a script whose every trigger is a button', () => {
    const yes = [
        "on({ id: 'zigbee.0.60a4.action' /* e.g. a button click */, change: 'any' }, async (obj) => { setState('hm-rpc.0.L.1.STATE', true); });",
        'on({id: "mihome.0.devices.cube.shake_air", change: "gt"}, async function (obj) { setState("hue.0.Sofa.on", true); });',
        "on('hm-rpc.0.P.1.PRESS_SHORT', () => {});\non('hm-rpc.0.P.2.PRESS_LONG', () => {});",
        // the ids in a list, the trigger is a variable
        "const B = [{ id: 'hm-rpc.0.O.1.PRESS_SHORT', target: 'hue.0.L.on' }, { id: 'hm-rpc.0.O.2.STATE' }];\nB.forEach(function (btn) {\n  on({ id: btn.id, change: 'any' }, function (obj) {});\n});",
    ];
    const no = [
        "schedule({astro: 'sunset'}, async function () { setState('x.0.blind.LEVEL', 0); });\non('hm-rpc.0.P.1.PRESS_SHORT', () => {});",
        "const S = ['hue.0.Sensor.presence', 'hm-rpc.0.H.1.MOTION'];\non({ id: S, change: 'any' }, obj => {});",
        "on({ id: ['hm-rpc.0.P.1.PRESS_SHORT', 'hm-rpc.0.M.1.MOTION'] }, () => {});",
        "// on('hm-rpc.0.P.1.PRESS_SHORT', () => {});\nsetState('a.0.b', true);",
        '',
    ];
    yes.forEach((s, i) => assert.equal(habits.isButtonScript(s), true, `yes ${i}`));
    no.forEach((s, i) => assert.equal(habits.isButtonScript(s), false, `no ${i}`));
});

test('findCorrections: the user regularly changes what an automation set', () => {
    const events = [];
    DAYS.forEach((d, i) => {
        events.push(event(at(`${d} 16:30`), 'b.0.blind', 0, { role: 'level.blind', ...script('script.js.Blinds') }));
        if (i % 3 !== 0) {
            events.push(event(at(`${d} 17:40`), 'b.0.blind', 35, { role: 'level.blind' }));
        }
    });
    const rows = habits.findCorrections(habits.collectActions(events).actions, ZONE);
    assert.equal(rows.length, 1);
    assert.deepEqual(
        { ...rows[0], name: undefined, room: undefined },
        {
            id: 'b.0.blind',
            name: undefined,
            room: undefined,
            script: 'script.js.Blinds',
            auto: '0',
            val: '35',
            how: ['app'],
            after: 70,
            hits: 20,
            near: 20,
            days: 30,
        },
    );
});

test('findCorrections: a blind raised a little after the script is a correction, at whatever value', () => {
    const blind = { role: 'level.blind', name: 'Guest room' };
    const day = (d, i, by) => [
        event(at(`${d} 08:20`), 'shelly.0.b.Position', 25, { ...script('script.js.Up'), ...blind }),
        event(at(`${d} 08:20`) + 30_000, 'shelly.0.b.Position', 25, { ...device, ...blind }),
        ...by(d, i),
    ];
    const rows = by =>
        habits.findCorrections(habits.collectActions(DAYS.slice(0, 6).flatMap((d, i) => day(d, i, by))).actions, ZONE);
    const app = (d, i) => [event(at(`${d} 08:40`), 'shelly.0.b.Position', [28, 33, 38][i % 3], blind)];
    assert.deepEqual(
        rows(app).map(r => [r.script, r.auto, r.val, r.hits, r.days]),
        [['script.js.Up', '25', '33', 6, 6]],
    );
    const wall = (d, i) => [event(at(`${d} 08:40`), 'shelly.0.b.Position', 33 + i, { ...device, ...blind })];
    assert.equal(rows(wall)[0].hits, 6, 'also at the switch');
    const play = d => [event(at(`${d} 08:40`), 'shelly.0.b.Position', 27, { ...device, ...blind })];
    assert.deepEqual(rows(play), [], 'the play of the blind is none');

    // the recorder names the script only since a later version: still one script, one row
    const events = DAYS.slice(0, 6).flatMap((d, i) => day(d, i, app));
    const unnamed = events.map((e, i) => (e.src === 'script' && i < events.length / 2 ? { ...e, c: undefined } : e));
    const merged = habits.findCorrections(habits.collectActions(unnamed).actions, ZONE);
    assert.deepEqual(
        merged.map(r => [r.script, r.hits, r.days, r.how, r.after]),
        [['script.js.Up', 6, 6, ['app'], 20]],
    );
});

test('an adapter that switches its own states by schedule is no person at a switch', async () => {
    const own = (ts, id, val, adapter) => event(ts, id, val, { ...device, from: `system.adapter.${adapter}.0` });
    const events = DAYS.flatMap((d, i) => [
        // seen on a test system: the daily backup and the working hours of time-tracker
        own(at(`${d} 02:40`) + i * 1000, 'backitup.0.oneClick.iobroker', true, 'backitup'),
        own(at(`${d} 02:49`) + jitter(i) * MIN, 'backitup.0.oneClick.iobroker', false, 'backitup'),
        ...(workday(d)
            ? [
                  own(at(`${d} 08:01`) + jitter(i) * MIN, 'time-tracker.0.employees.a.present', true, 'time-tracker'),
                  own(at(`${d} 16:01`) + jitter(i) * MIN, 'time-tracker.0.employees.a.present', false, 'time-tracker'),
              ]
            : []),
        // a person at the switch, and a timer in the device
        own(at(`${d} 07:00`) + i * 1000, 'hue.0.hall', true, 'hue'),
        own(at(`${d} 22:30`) + jitter(i) * MIN, 'hue.0.hall', false, 'hue'),
    ]);
    const types = { backitup: 'general', 'time-tracker': 'storage', hue: 'lighting' };
    const result = await habits.analyseHabits({
        getEvents: async m => ({
            events: sorted(events).filter(e => e.ts >= Number(m.start) && e.ts <= Number(m.end)),
            more: false,
        }),
        scriptSource: async () => '',
        adapterType: async name => types[name] || '',
        zone: ZONE,
        place: PLACE,
        now: END,
    });
    const found = timer =>
        result.habits.filter(h => h.timer === timer).flatMap(h => h.items.map(i => `${i.id} ${i.val}`));
    assert.deepEqual(found(false), ['hue.0.hall off']);
    assert.deepEqual(found(true), ['hue.0.hall on']);
});

test('sensors, refused commands and the play of a blind are no actions', () => {
    const t = at('2026-12-22 16:00');
    const blind = { role: 'level.blind', name: 'Blind' };
    const { actions } = habits.collectActions(
        [
            // hue gives the presence of a motion sensor the role "switch"
            event(t, 'hue.0.Hue_motion_sensor_Stairs.presence', false, device),
            event(t + 5 * MIN, 'hue.0.Hue_motion_sensor_Stairs.presence', true, device),
            // the script closes the blind, the device never confirms and reports the old position later
            event(t, 'shelly.0.a.Position', 100, { ...device, ...blind }),
            event(t + 30 * MIN, 'shelly.0.a.Position', 0, { ...script('script.js.Down'), ...blind }),
            event(t + 60 * MIN, 'shelly.0.a.Position', 100, { ...device, ...blind }),
            // the blind stops at 24 and reports 26 later
            event(t, 'shelly.0.b.Position', 24, { ...device, ...blind }),
            event(t + 60 * MIN, 'shelly.0.b.Position', 26, { ...device, ...blind }),
            // confirmed, then moved by hand
            event(t, 'shelly.0.c.Position', 100, { ...device, ...blind }),
            event(t + 30 * MIN, 'shelly.0.c.Position', 0, { ...script('script.js.Down'), ...blind }),
            event(t + 30.5 * MIN, 'shelly.0.c.Position', 0, { ...device, ...blind }),
            event(t + 60 * MIN, 'shelly.0.c.Position', 100, { ...device, ...blind }),
        ].sort((a, b) => a.ts - b.ts),
    );
    assert.deepEqual(
        actions.map(a => `${a.id} ${a.how} ${a.val}`),
        ['shelly.0.a.Position auto 0', 'shelly.0.c.Position auto 0', 'shelly.0.c.Position switch 100'],
    );
});

test('a time far from sunset and sunrise is told by the clock; four of eight weekend days are no habit', () => {
    const night = DAYS.map((d, i) => event(at(`${d} 23:40`) + jitter(i) * 2 * MIN, 'hm.0.desk', false));
    const [habit] = find(night);
    assert.equal(habit.base, 'clock');
    const weekend = DAYS.filter(d => !workday(d));
    const half = weekend
        .filter((_, i) => i % 2)
        .map((d, i) => event(at(`${d} 09:20`) + jitter(i) * MIN, 'hm.0.x', true));
    assert.deepEqual(find(half), []);
});

test('readEvents: one request per day, a full day in halves, an error is not an empty result', async () => {
    const asked = [];
    const events = await habits.readEvents(
        async m => {
            asked.push(m);
            const more = m.end - m.start > DAY / 2;
            return {
                events: more && asked.length === 1 ? [] : [event(m.start, 'x', true)],
                more: more && asked.length === 1,
            };
        },
        { start: 0, end: 2 * DAY - 1 },
    );
    assert.equal(asked.length, 4);
    assert.deepEqual(
        events.map(e => e.ts),
        [0, DAY / 2, DAY],
    );
    await assert.rejects(
        habits.readEvents(async () => ({ error: 'busy' }), { start: 0, end: 1 }),
        /busy/,
    );
    await assert.rejects(
        habits.readEvents(async () => undefined, { start: 0, end: 1 }),
        /no answer/,
    );
});

test('habitsText: every language has every text', () => {
    const base = { start: START, end: END, events: 5, buttons: ['script.js.Licht.Bett'] };
    const row = { id: 'b.0.x', name: 'Blind', room: 'Guest', script: 'script.js.Blinds.Up', auto: '25', val: '43' };
    const corrections = [
        { ...row, how: ['switch', 'app'], after: 40, hits: 16, days: 30 },
        { ...row, name: 'Broken', script: '', auto: 'off', val: 'on', how: ['switch'], after: 25, hits: 11, days: 30 },
        { ...row, name: 'Third', how: ['app'], after: 5, hits: 3, days: 6 },
    ];
    const habit = {
        kind: 'workdays',
        base: 'clock',
        at: 1230,
        minute: 1230,
        nearSun: 'sunset',
        timer: false,
        hits: 17,
        already: 3,
        wrong: 1,
        days: 21,
        how: ['app', 'button', 'switch', 'voice'],
        items: Array.from({ length: 8 }, (_, i) => ({
            id: `x.${i}`,
            name: `Lamp ${i}`,
            room: 'Hall',
            val: i ? 'on' : '30',
        })),
    };
    for (const language of ['en', 'de', 'ru', 'fr']) {
        const list = [habit, { ...habit, base: 'sunset', at: 0 }, { ...habit, base: 'sunrise', at: -12, kind: 'all' }];
        list.push({ ...habit, timer: true, items: [{ id: 'x.t', name: 'Pond pump timer', room: '', val: 'on' }] });
        const text = habits.habitsText({ ...base, corrections, habits: list }, language, ZONE, 2);
        assert.equal(text.split('Pond pump timer').length, 2, 'a timer is named once, in the line of the timers');
        assert.doesNotMatch(text.split('\n').find(l => l.includes('Pond pump timer')) || '', /•/);
        assert.ok(!/undefined|NaN|=>/.test(text), text);
        assert.match(text, /00:30/);
        assert.match(text, /Licht\.Bett/);
        assert.match(text, /Blind \(Guest\): Blinds\.Up .*25.*43/);
        assert.match(text, /16.*30.*40/);
        assert.doesNotMatch(text, /Third/, 'more than the limit are only counted');
        const doubt = { en: /does not carry out/, de: /führt den Befehl nicht aus/, ru: /не выполняет команду/ };
        assert.equal(
            text.split(doubt[language] || doubt.en).length,
            2,
            'only where nothing but the device reported it',
        );
        assert.ok(!/undefined/.test(habits.habitsText({ ...base, corrections: [], habits: [] }, language, ZONE)));
        assert.ok(
            !/undefined/.test(habits.habitsText({ ...base, corrections: [], events: 0, habits: [] }, language, ZONE)),
        );
    }
});

/**
 * An agent with a recorder that has a habit in it: the light goes off about 22:30.
 *
 * @param {object} config settings
 * @param {Function} responses answers of the model
 * @returns {Promise<object>} running instance
 */
async function agentWithHabit(config, responses) {
    const f = await import('@earendil-works/pi-ai/providers/faux');
    const today = new Date().toISOString().slice(0, 10);
    const history = [];
    for (let i = 1; i <= 29; i++) {
        const d = new Date(Date.parse(today) - i * DAY).toISOString().slice(0, 10);
        history.push(event(at(`${d} 17:00`) + ((i * 37) % 180) * MIN, 'hm.0.light', true, { name: 'Secret lamp' }));
        history.push(event(at(`${d} 22:30`) + jitter(i) * MIN, 'hm.0.light', false, { name: 'Secret lamp' }));
        // a script raises the blind, somebody raises it a little more
        const blind = { role: 'level.blind', name: 'Secret blind' };
        history.push(event(at(`${d} 09:00`), 'hm.0.blind', 25, { ...blind, ...script('script.js.Secret.Up') }));
        history.push(event(at(`${d} 09:40`), 'hm.0.blind', 43, blind));
    }
    return startAgent({
        dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'pi-agent-habits-')),
        config: {
            messengers: [{ enabled: true, instance: 'telegram.0', users: '1', prefix: '' }],
            timeZone: ZONE,
            ...config,
        },
        seed: {
            objects: {
                'system.adapter.recorder.0': { type: 'instance', common: { name: 'recorder', enabled: true } },
                'system.config': { type: 'config', common: { language: 'en', ...PLACE } },
            },
        },
        responses: responses(f),
        hooks: {
            sendToAsync: (to, command, m) =>
                to === 'recorder.0' && command === 'getEvents'
                    ? { events: sorted(history).filter(e => e.ts >= m.start && e.ts <= m.end), more: false }
                    : undefined,
        },
    });
}

async function ask(agent, db, text) {
    const ts = Date.now();
    const users = JSON.stringify({ 1: { firstName: 'Alex', userName: 'alex' } });
    db.setState('telegram.0.communicate.requestChatId', { val: 100, ack: true, ts });
    db.setState('telegram.0.communicate.requestUserId', { val: 1, ack: true, ts });
    db.setState('telegram.0.communicate.requestMessageId', { val: 1, ack: true, ts });
    db.setState('telegram.0.communicate.users', { val: users, ack: true, ts });
    await agent.onStateChange('telegram.0.communicate.request', { val: `[Alex]${text}`, ack: true, ts });
}

// the timers of the fake adapter do not keep the process alive, the pauses between two requests are such timers
const alive = setInterval(() => {}, 1000);
test.after(() => clearInterval(alive));

test('habits_report: the report goes to the chat, neither the model nor the log gets any of it', async () => {
    let seen = '';
    const { agent, db } = await agentWithHabit({ habitsEnabled: true }, f => [
        f.fauxAssistantMessage(f.fauxToolCall('habits_report', { language: 'de' }), { stopReason: 'toolUse' }),
        context => {
            // without the system part: the descriptions of the tools have times in them
            seen = JSON.stringify(context.messages.filter(m => m.role !== 'system'));
            return f.fauxAssistantMessage('Der Bericht ist im Chat.');
        },
    ]);
    await ask(agent, db, 'Was sind meine Gewohnheiten?');
    await waitFor(() => seen, 'the answer of the model', 20_000);
    const sent = JSON.stringify(agent.sent);
    assert.match(sent, /Deine Gewohnheiten/);
    assert.match(sent, /Secret lamp/);
    assert.match(sent, /gegen 22:/);
    assert.match(sent, /Secret blind.*Secret\.Up setzt 25, danach meist auf 43 geändert/);
    assert.match(seen, /sent/);
    assert.doesNotMatch(seen, /Secret|22:/);
    assert.doesNotMatch(JSON.stringify(agent.logs), /Secret|hm\.0\./);
    assert.deepEqual(db.writes || [], []);
    const state = JSON.parse(fs.readFileSync(path.join(agent.dataDir, 'habits-state.json'), 'utf8'));
    assert.deepEqual([state.chat, state.language], ['telegram.0/100', 'de'], 'suggestions go to this chat');
    await stopAgent(agent);
});

test('habits_report: off by default, and refused where there is no chat', async () => {
    let seen = '';
    const off = await agentWithHabit({}, f => [
        f.fauxAssistantMessage(f.fauxToolCall('habits_report', {}), { stopReason: 'toolUse' }),
        context => {
            seen = JSON.stringify(context.messages);
            return f.fauxAssistantMessage('ok');
        },
    ]);
    await ask(off.agent, off.db, 'my habits?');
    await waitFor(() => seen, 'the answer');
    assert.ok(!(off.agent.asked || []).some(([to]) => to === 'recorder.0'), 'the recorder is not asked');
    await assert.rejects(off.agent.habitsReport('no such conversation', 'en'), /only sent to a messenger chat/);
    await stopAgent(off.agent);
});
