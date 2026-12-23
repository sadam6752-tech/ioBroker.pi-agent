'use strict';

// "What are my habits?": finds actions a person repeats at the same time of day in the history of ioBroker.recorder.
// Plain statistics, no model: the result describes the daily routine of the people in the house, so it goes straight
// to the chat and never to the provider of the model. The module needs nothing else of pi-agent.

const MINUTE = 60_000;
const DAY = 86_400_000;
/** The day of the house starts at 04:00: switching the light off at 00:20 belongs to the evening before. */
const DAY_START = 4 * 60;
/** A habit happens within this many minutes around its time. */
const TOLERANCE = 20;
/** Share of the days on which an action must happen. */
const MIN_RATE = 0.5;
/** An action many times a day hits any window by chance: a habit is this much more frequent than chance. */
const ABOVE_CHANCE = 0.25;
/** Fewest days with the action. */
const MIN_HITS = { all: 7, workdays: 5, weekend: 5 };
/** Farther from sunset or sunrise a time has nothing to do with the sun (minutes). */
const SUN_RANGE = 180;
/** A blind stops a little beside its position: a smaller change of a level by the device is nobody's action. */
const LEVEL_NOISE = 5;
/** So far from the usual corrected level a day still counts as "about this value". */
const NEAR = 10;
/** A confirmation of the device within this time belongs to the command before it (as in the recorder). */
const COMMAND_ECHO = 2 * MINUTE;
/** Changes nobody commanded right after a command in the same room or adapter: groups, second channels. */
const GROUP_ECHO = 10_000;
/** Repeated changes of one state in this time are one action (dimming, on and off again). */
const MERGE = MINUTE;
/** The user corrects an automation within this time. */
const CORRECTION = 2 * 60 * MINUTE;
const MAX_EVENTS = 10_000;

/** Categories of the recorder that are read. Windows, doors and security are not: they are nobody's to automate. */
const CATEGORIES = ['light', 'shading', 'sockets', 'media', 'climate'];
/** Interfaces the recorder does not count as a person, although one stands behind each command. */
const PERSON_ADAPTERS = new Set(['yahka', 'homekit', 'assistant', 'satellite-display', 'telegram-menu', 'sip-phone']);
/**
 * Types of adapters (common.type) that stand for devices. Only there a change nobody commanded can be a switch at the
 * device; backitup, time-tracker or a calendar change their own states by schedule.
 */
const DEVICE_TYPES = new Set([
    'hardware',
    'lighting',
    'iot-systems',
    'climate-control',
    'multimedia',
    'protocols',
    'household',
    'infrastructure',
    'energy',
    'garden',
]);
/** People are not exact to a minute on every day: a timer in the device, a program of the central unit, a routine. */
const TIMER_SECONDS = 60;
const VOICE_ADAPTERS = new Set(['assistant', 'alexa2', 'sip-phone']);
/** Never evaluated, whatever their category: locks, gates, alarm, heating, water, pumps, car, sauna. */
const FORBIDDEN =
    /(?<![bc])lock|schloss|(?<!out)door(?!bird)|t(ü|ue)r(?!m)|gate(?!way)|(?<![a-zäöü])tor(?![a-zäöü])|(garten|hof|roll|einfahrts?|schiebe)tor|garage|alarm|siren|heiz|(?<!t)heat|thermostat|temperat|valve|ventil|pump|water|wasser|sauna|wallbox|evcc|замок|ворота|дверь|сигнализац|отоплен|котёл|насос|сауна/i;
/** Only what somebody switches or sets; measured values are no actions. */
const SETTABLE = /^(switch|level|media\.(state|power|input)|state$)/;
/** Last part of the id of a state that stands for pressing a button. */
const BUTTON =
    /^(press_\w+|action|clicks?|button\w*|event|single|double|triple|long|hold|\w*(click|press|tap)\w*|shake\w*|free_fall|rotate\w*|flip\w*)$/i;
const SENSOR = /motion|presence|occupancy|illumina|lux|temperature|humidity|contact|bewegung/i;
/** The device that measures, whatever the role of its states: hue calls the presence of a motion sensor a switch. */
const SENSOR_DEVICE = /(motion|presence|bewegungs?|praesenz|präsenz)[ _-]*(sensor|melder|detector)/i;

const formats = new Map();

/**
 * Local date and minute of the day of an instant.
 *
 * @param {number} ts instant (ms)
 * @param {string} zone IANA time zone
 * @returns {{ y: number, m: number, d: number, minute: number, asUtc: number }} fields; asUtc: the local time read as UTC
 */
function local(ts, zone) {
    let format = formats.get(zone);
    if (!format) {
        format = new Intl.DateTimeFormat('en-US', {
            timeZone: zone,
            hourCycle: 'h23',
            year: 'numeric',
            month: 'numeric',
            day: 'numeric',
            hour: 'numeric',
            minute: 'numeric',
            second: 'numeric',
        });
        formats.set(zone, format);
    }
    const f = Object.create(null);
    for (const part of format.formatToParts(new Date(ts))) {
        f[part.type] = Number(part.value);
    }
    return {
        y: f.year,
        m: f.month,
        d: f.day,
        minute: f.hour * 60 + f.minute + f.second / 60,
        asUtc: Date.UTC(f.year, f.month - 1, f.day, f.hour, f.minute, f.second),
    };
}

/**
 * The day of the house an instant belongs to and the minutes since its start at 04:00.
 *
 * @param {number} ts instant (ms)
 * @param {string} zone IANA time zone
 * @returns {{ day: number, minute: number }} day: number of days since 1970, minute: 0 to 1439
 */
function houseTime(ts, zone) {
    const { asUtc } = local(ts, zone);
    const shifted = asUtc - DAY_START * MINUTE;
    const day = Math.floor(shifted / DAY);
    return { day, minute: (shifted - day * DAY) / MINUTE };
}

/**
 * The instant of a minute of a day of the house.
 *
 * @param {number} day as from houseTime
 * @param {number} minute as from houseTime
 * @param {string} zone IANA time zone
 * @returns {number} instant (ms)
 */
function instantOf(day, minute, zone) {
    const wanted = day * DAY + (DAY_START + minute) * MINUTE;
    let ts = wanted;
    for (let i = 0; i < 2; i++) {
        ts = wanted - (local(ts, zone).asUtc - Math.floor(ts / 1000) * 1000);
    }
    return ts;
}

/**
 * Whether a day of the house is a Saturday or Sunday.
 *
 * @param {number} day as from houseTime
 * @returns {boolean} true on the weekend
 */
function isWeekend(day) {
    const weekday = (day + 4) % 7; // 1970-01-01 was a Thursday, 0 = Sunday
    return weekday === 0 || weekday === 6;
}

/**
 * Sunrise or sunset (NOAA approximation, a minute or two exact).
 *
 * @param {number} day as from houseTime
 * @param {{ latitude: number, longitude: number }} place position of the house
 * @param {boolean} rise sunrise instead of sunset
 * @returns {number} instant (ms), NaN when the sun does not rise or set
 */
function sunTime(day, { latitude, longitude }, rise) {
    const midnight = day * DAY;
    const dayOfYear = Math.floor((midnight - Date.UTC(new Date(midnight).getUTCFullYear(), 0, 1)) / DAY);
    const g = ((2 * Math.PI) / 365) * (dayOfYear + ((rise ? 6 : 18) - 12) / 24);
    const equation =
        229.18 *
        (0.000075 +
            0.001868 * Math.cos(g) -
            0.032077 * Math.sin(g) -
            0.014615 * Math.cos(2 * g) -
            0.040849 * Math.sin(2 * g));
    const declination =
        0.006918 -
        0.399912 * Math.cos(g) +
        0.070257 * Math.sin(g) -
        0.006758 * Math.cos(2 * g) +
        0.000907 * Math.sin(2 * g);
    const lat = (latitude * Math.PI) / 180;
    const cos =
        Math.cos((90.833 * Math.PI) / 180) / (Math.cos(lat) * Math.cos(declination)) -
        Math.tan(lat) * Math.tan(declination);
    const angle = (Math.acos(cos) * 180) / Math.PI;
    return midnight + (720 - 4 * (longitude + (rise ? angle : -angle)) - equation) * MINUTE;
}

/**
 * Whether a script only passes on the press of a button: then its command is the action of a person. Every trigger
 * must be a button; with a schedule, a sensor or an unknown trigger it counts as automation.
 *
 * @param {unknown} source source of the script (JavaScript, also the one Blockly writes)
 * @returns {boolean} true for a button script
 */
function isButtonScript(source) {
    const code = String(source || '')
        .replace(/\/\*[\s\S]*?\*\//g, ' ')
        .replace(/^\s*\/\/.*$/gm, ' ');
    if (/\b(schedule|setInterval|onMessage)\s*\(/.test(code)) {
        return false;
    }
    const idsIn = text => [...text.matchAll(/(['"`])([\w-]+\.\d+\.[^'"`\n]+)\1/g)].map(m => m[2]);
    const isButton = id => BUTTON.test(id.split('.').pop() || '');
    let triggers = 0;
    let unknown = false;
    for (const m of code.matchAll(/\b(?:on|subscribe)\s*\(\s*/g)) {
        triggers++;
        // the condition of the trigger: up to the function that handles it
        const rest = code.slice(m.index + m[0].length, m.index + m[0].length + 3000);
        const ids = idsIn(rest.split(/=>|\bfunction\b/)[0]);
        if (!ids.length) {
            unknown = true;
        } else if (!ids.every(isButton)) {
            return false;
        }
    }
    if (!triggers) {
        return false;
    }
    if (!unknown) {
        return true;
    }
    // The trigger is a variable ("on({ id: btn.id })"): the ids of the script tell.
    const all = idsIn(code);
    return all.some(isButton) && !all.some(id => SENSOR.test(id));
}

/**
 * The value as an action: on, off, a level in steps of ten, or a text.
 *
 * @param {{ val: unknown, role?: string | null, category?: string | null }} event event of the recorder
 * @returns {string} "on", "off", "30", or the text
 */
function actionValue({ val, role }) {
    if (typeof val === 'boolean') {
        return val ? 'on' : 'off';
    }
    const n = typeof val === 'number' ? val : NaN;
    if (Number.isFinite(n)) {
        return String(role || '').startsWith('level') ? String(Math.round(n / 10) * 10) : String(n);
    }
    return String(val).slice(0, 40);
}

/**
 * Terms the user excludes, one per line or separated by commas: parts of a room, a name, an id or a script.
 *
 * @param {unknown} text setting
 * @returns {string[]} terms in lower case
 */
function excludeTerms(text) {
    return String(text || '')
        .split(/[\n,;]/)
        .map(t => t.trim().toLowerCase())
        .filter(Boolean);
}

/**
 * @param {string} from `state.from`, e.g. "system.adapter.vis-2.0"
 * @returns {string} name of the adapter, "" without one
 */
function adapterOf(from) {
    return /^system\.adapter\.([^.]+)\.\d+$/.exec(from)?.[1] || '';
}

/**
 * Whether a state is looked at at all: something to switch or set, not forbidden and not excluded.
 *
 * @param {import('./types').RecorderEvent} event event of the recorder
 * @param {string[]} exclude terms of excludeTerms
 * @returns {boolean} true when it is
 */
function isRelevant(event, exclude) {
    if (!SETTABLE.test(String(event.role || '')) || typeof event.val === 'object') {
        return false;
    }
    const text = `${event.id} ${event.name || ''} ${event.room || ''}`;
    if (SENSOR.test(event.id.split('.').pop() || '') || SENSOR_DEVICE.test(text)) {
        return false;
    }
    // The name of a function ("Garage" as a room) counts too: better one habit less than a proposal for a gate.
    return !FORBIDDEN.test(`${text} ${event.role}`) && !exclude.some(term => text.toLowerCase().includes(term));
}

/**
 * Sort the recorded changes into actions of people and of automations.
 *
 * @param {import('./types').RecorderEvent[]} events events of the recorder, oldest first
 * @param {{ isButton?: (script: string) => boolean, isDevice?: (adapter: string) => boolean, exclude?: string[] }} [options]
 *     whether a script passes on buttons, whether an adapter stands for devices, and the excluded terms
 * @returns {import('./types').CollectedActions}
 *     actions {ts, id, name, room, val, how, script}: how is app, voice, switch, button (people), auto (scripts) or
 *     other (other adapters); the values over time per state; the numbers per kind; the button scripts met
 */
function collectActions(events, { isButton = () => false, isDevice = () => true, exclude = [] } = {}) {
    const history = new Map();
    const lastCommand = new Map();
    // the last value a device reported, and the command it has not confirmed yet
    const reported = new Map();
    const unconfirmed = new Map();
    // the last value set or reported, without the play of a blind: small steps add up until they are a move
    const settled = new Map();
    const lastAction = new Map();
    // last command per room and per adapter instance, for changes that only follow it
    const lastNear = new Map();
    const buttons = new Set();
    const actions = [];
    const counts = { app: 0, voice: 0, switch: 0, button: 0, auto: 0, other: 0, echo: 0 };
    for (const event of events) {
        if (event.val === null || event.val === undefined || !isRelevant(event, exclude)) {
            continue;
        }
        const val = actionValue(event);
        const values = history.get(event.id) || [];
        const previous = values.at(-1)?.val;
        history.set(event.id, values);
        if (previous !== val) {
            values.push({ ts: event.ts, val });
        }
        const adapter = adapterOf(String(event.from || ''));
        const near = [`i:${event.id.split('.').slice(0, 2).join('.')}`, ...(event.room ? [`r:${event.room}`] : [])];
        const before = reported.get(event.id);
        const last = settled.get(event.id);
        // the device never took the command over and reports its old value again: nobody switched it back
        const refused = event.ack && unconfirmed.has(event.id) && before !== undefined && before === event.val;
        const noise =
            typeof last === 'number' &&
            typeof event.val === 'number' &&
            String(event.role).startsWith('level') &&
            Math.abs(event.val - last) < LEVEL_NOISE;
        const changed = typeof event.val === 'number' ? last !== event.val : previous !== val;
        if (!event.ack || !noise) {
            settled.set(event.id, event.val);
        }
        if (event.ack) {
            reported.set(event.id, event.val);
            unconfirmed.delete(event.id);
        } else {
            unconfirmed.set(event.id, event.val);
        }
        let how = '';
        if (event.src === 'user' || (PERSON_ADAPTERS.has(adapter) && !event.ack)) {
            how = event.ack && previous === val ? '' : VOICE_ADAPTERS.has(adapter) ? 'voice' : 'app';
        } else if (event.src === 'script') {
            const script = String(event.c || '');
            how = event.ack && previous === val ? '' : script && isButton(script) ? 'button' : 'auto';
            if (how === 'button') {
                buttons.add(script);
            }
        } else if (!event.ack) {
            how = 'other';
        } else if (event.src === 'adapter' && previous !== undefined && changed && !refused && !noise) {
            const command = lastCommand.get(event.id);
            if (command === undefined || event.ts - command > COMMAND_ECHO) {
                const follows = near.some(key => {
                    const last = lastNear.get(key);
                    return last && last.id !== event.id && event.ts - last.ts < GROUP_ECHO;
                });
                how = follows ? 'echo' : isDevice(adapter) ? 'switch' : 'other';
            }
        }
        if (!event.ack) {
            lastCommand.set(event.id, event.ts);
        }
        if (!how) {
            continue;
        }
        if (how === 'echo') {
            counts.echo++;
            continue;
        }
        if (how !== 'switch') {
            near.forEach(key => lastNear.set(key, { id: event.id, ts: event.ts }));
        }
        const merged = lastAction.get(event.id);
        if (merged && merged.how === how && event.ts - merged.ts < MERGE) {
            merged.ts = event.ts;
            merged.val = val;
            merged.raw = typeof event.val === 'number' ? event.val : undefined;
            continue;
        }
        counts[how]++;
        const action = {
            ts: event.ts,
            id: event.id,
            name: String(event.name || event.id),
            room: String(event.room || ''),
            val,
            raw: typeof event.val === 'number' ? event.val : undefined,
            how,
            script: String(event.c || ''),
        };
        actions.push(action);
        lastAction.set(event.id, action);
    }
    return { actions, history, counts, buttons: [...buttons].sort() };
}

/**
 * @param {string} how kind of an action
 * @returns {boolean} whether a person did it
 */
const isPerson = how => how === 'app' || how === 'voice' || how === 'switch' || how === 'button';

/**
 * The value of a state at an instant.
 *
 * @param {Array<{ ts: number, val: string }> | undefined} values values over time
 * @param {number} ts instant (ms)
 * @returns {string | undefined} value, undefined when nothing was recorded before
 */
function valueAt(values, ts) {
    let found;
    for (const v of values || []) {
        if (v.ts > ts) {
            break;
        }
        found = v.val;
    }
    return found;
}

const median = list => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)];

/**
 * The time at which an action happens on the most days.
 *
 * @param {Array<{ day: number, at: number }>} points day and minute (of the day, or from sunrise or sunset)
 * @returns {{ at: number, days: Set<number>, spread: number, seconds: number }} the time, its days, the mean
 *     deviation in minutes and the greatest one in seconds
 */
function bestTime(points) {
    const sorted = [...points].sort((a, b) => a.at - b.at);
    let best = [];
    let bestDays = 0;
    let to = 0;
    for (let from = 0; from < sorted.length; from++) {
        while (to < sorted.length && sorted[to].at - sorted[from].at <= 2 * TOLERANCE) {
            to++;
        }
        const slice = sorted.slice(from, to);
        const days = new Set(slice.map(p => p.day)).size;
        if (days > bestDays) {
            bestDays = days;
            best = slice;
        }
    }
    const at = median(best.map(p => p.at));
    const near = sorted.filter(p => Math.abs(p.at - at) <= TOLERANCE);
    const deviations = near.map(p => Math.abs(p.at - at));
    return {
        at,
        days: new Set(near.map(p => p.day)),
        spread: deviations.reduce((a, b) => a + b, 0) / deviations.length,
        seconds: Math.max(...deviations) * 60,
    };
}

/**
 * Find what people repeat.
 *
 * @param {Pick<import('./types').CollectedActions, 'actions' | 'history'>} collected result of collectActions
 * @param {{ start: number, end: number, zone: string, place?: { latitude: number, longitude: number } }} options the
 *     period with data, the time zone, and the position of the house for sunrise and sunset
 * @returns {import('./types').Habit[]} habits, the most reliable first: { kind: all | workdays | weekend, base: clock | sunset | sunrise,
 *     at, minute, nearSun, timer, hits, already, wrong, days, how, items: [{ id, name, room, val }] }
 */
function findHabits({ actions, history }, { start, end, zone, place }) {
    const first = houseTime(start, zone).day;
    const last = houseTime(end, zone).day;
    const days = Array.from({ length: last - first + 1 }, (_, i) => first + i);
    const sun = { sunset: new Map(), sunrise: new Map() };
    if (place) {
        for (const day of days) {
            sun.sunset.set(day, houseTime(sunTime(day, place, false), zone).minute);
            sun.sunrise.set(day, houseTime(sunTime(day, place, true), zone).minute);
        }
    }
    const groups = new Map();
    for (const action of actions.filter(a => isPerson(a.how))) {
        const key = `${action.id}\n${action.val}`;
        groups.set(key, [...(groups.get(key) || []), action]);
    }

    const found = [];
    for (const group of groups.values()) {
        const points = group.map(a => ({ ...houseTime(a.ts, zone), action: a }));
        const candidates = [];
        for (const kind of ['all', 'workdays', 'weekend']) {
            const ofKind = day => kind === 'all' || isWeekend(day) === (kind === 'weekend');
            const mine = points.filter(p => ofKind(p.day));
            if (new Set(mine.map(p => p.day)).size < MIN_HITS[kind]) {
                continue;
            }
            for (const base of ['clock', 'sunset', 'sunrise']) {
                if (base !== 'clock' && !place) {
                    continue;
                }
                const offset = day => (base === 'clock' ? 0 : (sun[base].get(day) ?? NaN));
                const relative = mine
                    .map(p => ({ day: p.day, at: p.minute - offset(p.day) }))
                    .filter(p => Number.isFinite(p.at));
                if (!relative.length) {
                    continue;
                }
                const best = bestTime(relative);
                if (base !== 'clock' && Math.abs(best.at) > SUN_RANGE) {
                    continue;
                }
                let already = 0;
                let wrong = 0;
                for (const day of days.filter(d => ofKind(d) && !best.days.has(d))) {
                    const ts = instantOf(day, best.at + offset(day), zone);
                    if (!(ts >= start && ts <= end)) {
                        continue; // no data for this time of this day
                    }
                    if (valueAt(history.get(group[0].id), ts) === group[0].val) {
                        already++;
                    } else {
                        wrong++;
                    }
                }
                const hits = best.days.size;
                const total = hits + already + wrong;
                const rate = hits / total;
                // share of the days a window would be hit by actions spread evenly over the 16 waking hours
                const chance = ((mine.length / total) * 2 * TOLERANCE) / (16 * 60);
                if (hits < MIN_HITS[kind] || rate < MIN_RATE || rate < chance + ABOVE_CHANCE) {
                    continue;
                }
                candidates.push({ kind, base, ...best, daySet: best.days, hits, already, wrong, days: total, rate });
            }
        }
        const pick = pickCandidate(candidates);
        if (!pick) {
            continue;
        }
        const near = points.filter(p => pick.daySet.has(p.day));
        const hows = near.map(p => p.action.how);
        const minute =
            pick.base === 'clock' ? pick.at : pick.at + median([...pick.daySet].map(d => sun[pick.base].get(d) ?? 0));
        found.push({
            kind: pick.kind,
            base: pick.base,
            at: Math.round(pick.at),
            minute: Math.round(minute),
            nearSun: pick.base === 'clock' && place ? nearSun(pick, sun) : '',
            timer: pick.seconds <= TIMER_SECONDS,
            hits: pick.hits,
            already: pick.already,
            wrong: pick.wrong,
            days: pick.days,
            how: [...new Set(hows)].sort((a, b) => count(hows, b) - count(hows, a)),
            daySet: pick.daySet,
            items: [{ id: group[0].id, name: group[0].name, room: group[0].room, val: group[0].val }],
        });
    }
    return joinHabits(found)
        .sort((a, b) => b.hits / b.days - a.hits / a.days || b.hits - a.hits)
        .map(({ daySet: _daySet, ...habit }) => habit);
}

const count = (list, value) => list.filter(v => v === value).length;

/**
 * The best description of one action: every day when it fits both kinds of days, the clock unless the sun fits
 * clearly better.
 *
 * @param {import('./types').HabitTime[]} candidates descriptions that passed
 * @returns {import('./types').HabitTime | undefined} the chosen one, undefined without one
 */
function pickCandidate(candidates) {
    const byKind = kind => {
        const list = candidates.filter(c => c.kind === kind);
        const clock = list.find(c => c.base === 'clock');
        const other = list.filter(c => c.base !== 'clock').sort((a, b) => b.hits - a.hits || a.spread - b.spread)[0];
        if (!clock || !other) {
            return clock || other;
        }
        const better = other.hits >= clock.hits + 2 || (other.hits >= clock.hits && other.spread < clock.spread * 0.6);
        return better ? other : clock;
    };
    const [all, workdays, weekend] = ['all', 'workdays', 'weekend'].map(byKind);
    const narrow = [workdays, weekend].filter(Boolean).sort((a, b) => b.rate - a.rate)[0];
    // 5 of 7 days is "every day" only by count: one kind of day that fits much better is the true rule
    const pick = all && (!narrow || narrow.rate < all.rate + 0.15) ? all : narrow || all;
    return pick;
}

/**
 * Whether a clock time lies at sunset or sunrise while the sun hardly moved in the period: then both descriptions fit.
 *
 * @param {import('./types').HabitTime} pick chosen description
 * @param {Record<string, Map<number, number>>} sun minutes of sunset and sunrise per day
 * @returns {string} "sunset", "sunrise" or ""
 */
function nearSun(pick, sun) {
    for (const base of ['sunset', 'sunrise']) {
        const minutes = [...pick.daySet].map(d => sun[base].get(d) ?? NaN);
        if (Math.max(...minutes) - Math.min(...minutes) < TOLERANCE && Math.abs(median(minutes) - pick.at) <= 45) {
            return base;
        }
    }
    return '';
}

/**
 * Join what is done together ("light off and blinds down"): same days, same time.
 *
 * @param {import('./types').Habit[]} habits habits of one state each
 * @returns {import('./types').Habit[]} joined habits
 */
function joinHabits(habits) {
    const result = [];
    for (const habit of [...habits].sort((a, b) => b.hits - a.hits)) {
        const together = result.find(other => {
            const shared = [...habit.daySet].filter(d => other.daySet.has(d)).length;
            return (
                other.kind === habit.kind &&
                other.timer === habit.timer &&
                Math.abs(other.minute - habit.minute) <= 10 &&
                shared >= 0.7 * Math.max(other.daySet.size, habit.daySet.size)
            );
        });
        if (together) {
            together.items.push(...habit.items);
            together.how = [...new Set([...together.how, ...habit.how])];
        } else {
            result.push(habit);
        }
    }
    return result;
}

/**
 * Where people correct an automation: they set the same state differently within two hours.
 *
 * @param {import('./types').HabitAction[]} actions actions of collectActions
 * @param {string} zone IANA time zone
 * @returns {import('./types').HabitCorrection[]} rows: on "hits" of the "days" on which the automation
 *     set "auto", a person set "val" afterwards; the most frequent first
 */
function findCorrections(actions, zone) {
    const last = new Map();
    const rows = new Map();
    const runs = new Map();
    // older changes of the recorder do not name the script: with a single one that sets this value it was that one
    const named = new Map();
    for (const { id, val, script } of actions.filter(a => a.how === 'auto' && a.script)) {
        named.set(`${id}\n${val}`, (named.get(`${id}\n${val}`) || new Set()).add(script));
    }
    const scriptOf = action => {
        const known = [...(named.get(`${action.id}\n${action.val}`) || [])];
        return action.script || (known.length === 1 ? known[0] : '');
    };
    for (const action of actions) {
        const day = houseTime(action.ts, zone).day;
        if (action.how === 'auto') {
            const script = scriptOf(action);
            const key = `${action.id}\n${script}\n${action.val}`;
            runs.set(key, (runs.get(key) || new Set()).add(day));
            last.set(action.id, { ...action, script, key, day });
            continue;
        }
        const auto = last.get(action.id);
        last.delete(action.id);
        // a level a little higher than the script sets it is a correction too, whatever the exact value of the day
        const moved = action.raw !== undefined && auto?.raw !== undefined ? action.raw - auto.raw : undefined;
        if (
            !auto ||
            !isPerson(action.how) ||
            action.ts - auto.ts > CORRECTION ||
            (moved === undefined ? action.val === auto.val : moved === 0)
        ) {
            continue;
        }
        const key = `${auto.key}\n${moved === undefined ? action.val : moved > 0 ? 'up' : 'down'}`;
        const row = rows.get(key) || {
            auto,
            action,
            days: new Set(),
            values: [],
            byDay: new Map(),
            hows: [],
            after: [],
        };
        row.days.add(auto.day);
        row.hows.push(action.how);
        row.after.push((action.ts - auto.ts) / MINUTE);
        if (moved !== undefined) {
            row.values.push(action.raw);
            row.byDay.set(auto.day, action.raw);
        }
        rows.set(key, row);
    }
    return [...rows.values()]
        .map(({ auto, action, days, values, byDay, hows, after }) => ({
            id: action.id,
            name: action.name,
            room: action.room,
            script: auto.script,
            auto: auto.raw === undefined ? auto.val : String(auto.raw),
            val: values.length ? String(median(values)) : action.val,
            how: [...new Set(hows)].sort((a, b) => count(hows, b) - count(hows, a)),
            after: Math.round(median(after)),
            hits: days.size,
            near: byDay.size ? [...byDay.values()].filter(v => Math.abs(v - median(values)) <= NEAR).length : days.size,
            days: runs.get(auto.key).size,
        }))
        .filter(r => r.hits >= 3 && r.hits / r.days >= 0.3)
        .sort((a, b) => b.hits - a.hits);
}

/**
 * Read the changes of the recorder day by day, so that no single request keeps it busy.
 *
 * @param {(message: Record<string, unknown>) => Promise<unknown>} getEvents sends "getEvents" to the recorder
 * @param {{ start: number, end: number, pause?: () => Promise<void> }} options period and what to wait between two requests
 * @returns {Promise<import('./types').RecorderEvent[]>} events, oldest first
 */
async function readEvents(getEvents, { start, end, pause }) {
    const events = [];
    const parts = [];
    for (let from = start; from <= end; from += DAY) {
        parts.push([from, Math.min(from + DAY - 1, end)]);
    }
    while (parts.length) {
        const [from, to] = parts.shift() || [0, 0];
        const answer = Object(
            await getEvents({ start: from, end: to, category: CATEGORIES, limit: MAX_EVENTS, newest: false }),
        );
        if (answer.error) {
            throw new Error(String(answer.error));
        }
        if (!Array.isArray(answer.events)) {
            throw new Error('no answer from the recorder');
        }
        if (answer.more && to - from > MINUTE) {
            const middle = Math.floor((from + to) / 2);
            parts.unshift([from, middle], [middle + 1, to]);
        } else {
            // the many measured values (temperatures) are not kept
            events.push(...answer.events.filter(event => isRelevant(event, [])));
        }
        await pause?.();
    }
    return events;
}

/**
 * Everything together: read, sort, find.
 *
 * @param {{ getEvents: (message: Record<string, unknown>) => Promise<unknown>, scriptSource: (id: string) => Promise<string>,
 *     adapterType: (name: string) => Promise<string>,
 *     zone: string, place?: { latitude: number, longitude: number }, exclude?: string, days?: number, now?: number,
 *     pause?: () => Promise<void> }} deps access to the recorder and the scripts, and the settings
 * @returns {Promise<import('./types').HabitsResult>} result
 */
async function analyseHabits({
    getEvents,
    scriptSource,
    adapterType,
    zone,
    place,
    exclude,
    days = 30,
    now = Date.now(),
    pause,
}) {
    const events = await readEvents(getEvents, { start: now - days * DAY, end: now, pause });
    const buttonScripts = new Set();
    for (const id of new Set(events.map(e => String(e.c || '')).filter(c => c.startsWith('script.js.')))) {
        if (isButtonScript(await scriptSource(id).catch(() => ''))) {
            buttonScripts.add(id);
        }
    }
    const devices = new Set();
    for (const name of new Set(events.filter(e => e.ack).map(e => adapterOf(String(e.from || ''))))) {
        if (name && DEVICE_TYPES.has(await adapterType(name).catch(() => ''))) {
            devices.add(name);
        }
    }
    const collected = collectActions(events, {
        isDevice: name => devices.has(name),
        isButton: script => buttonScripts.has(script),
        exclude: excludeTerms(exclude),
    });
    const start = events.length ? events[0].ts : now;
    return {
        start,
        end: now,
        events: events.length,
        habits: events.length ? findHabits(collected, { start, end: now, zone, place }) : [],
        corrections: findCorrections(collected.actions, zone),
        counts: collected.counts,
        buttons: collected.buttons,
    };
}

const TEXTS = {
    en: {
        title: (from, to) => `📊 Your habits, ${from} to ${to}`,
        none: 'No habit found: nothing was done by hand at about the same time on at least half of the days.',
        noData: 'The recorder has no changes of lights, blinds, sockets, media or climate in this period.',
        corrections: '🔧 Corrected after a script',
        sets: (script, auto, val) => `${script} sets ${auto}, afterwards usually changed to ${val}`,
        script: 'a script',
        corrected: (hits, days, after) => `on ${hits} of ${days} days, usually after ${after} min`,
        onlyDevice:
            'only the device reported it: somebody at the switch, or the device does not carry out the command (then check it)',
        all: 'Every day',
        workdays: 'Monday to Friday',
        weekend: 'On the weekend',
        about: time => `about ${time}`,
        sunset: 'sunset',
        sunrise: 'sunrise',
        at: sun => `at ${sun}`,
        after: (n, sun) => `${n} min after ${sun}`,
        before: (n, sun) => `${n} min before ${sun}`,
        nearSun: sun => `this is also about ${sun}, the period is too short to tell which one it is`,
        on: 'on',
        off: 'off',
        hits: (hits, days) => `done by hand on ${hits} of ${days} days`,
        already: n => `it was already so on ${n}`,
        wrong: n => `a rule would have been wrong on ${n}`,
        how: { app: 'app or visualization', voice: 'voice', switch: 'switch at the device', button: 'button' },
        by: 'by',
        timers: 'Not counted, because it happens to the minute every time: a timer or an adapter, not you',
        more: n => `and ${n} more`,
        buttons: 'Counted as buttons, because the script only passes on a press',
        note: 'Computed in your house without a language model. Not looked at: locks, doors, gates, alarm, heating, water.',
    },
    de: {
        title: (from, to) => `📊 Deine Gewohnheiten, ${from} bis ${to}`,
        none: 'Keine Gewohnheit gefunden: Nichts wurde an mindestens der Hälfte der Tage etwa zur gleichen Zeit von Hand geschaltet.',
        noData: 'Der Recorder hat in diesem Zeitraum keine Änderungen von Licht, Beschattung, Steckdosen, Medien oder Klima.',
        corrections: '🔧 Nach einem Skript korrigiert',
        sets: (script, auto, val) => `${script} setzt ${auto}, danach meist auf ${val} geändert`,
        script: 'ein Skript',
        corrected: (hits, days, after) => `an ${hits} von ${days} Tagen, meist nach ${after} Min.`,
        onlyDevice:
            'nur das Gerät hat es gemeldet: jemand am Schalter, oder das Gerät führt den Befehl nicht aus (dann bitte prüfen)',
        all: 'Täglich',
        workdays: 'Montag bis Freitag',
        weekend: 'Am Wochenende',
        about: time => `gegen ${time}`,
        sunset: 'Sonnenuntergang',
        sunrise: 'Sonnenaufgang',
        at: sun => `zum ${sun}`,
        after: (n, sun) => `${n} Min. nach ${sun}`,
        before: (n, sun) => `${n} Min. vor ${sun}`,
        nearSun: sun => `das ist auch etwa ${sun}, der Zeitraum ist zu kurz, um beides zu unterscheiden`,
        on: 'an',
        off: 'aus',
        hits: (hits, days) => `an ${hits} von ${days} Tagen von Hand`,
        already: n => `an ${n} war es schon so`,
        wrong: n => `an ${n} hätte eine Regel falsch gelegen`,
        how: { app: 'App oder Visualisierung', voice: 'Sprache', switch: 'Schalter am Gerät', button: 'Taster' },
        by: 'per',
        timers: 'Nicht gezählt, weil es jedes Mal auf die Minute genau passiert: ein Timer oder ein Adapter, nicht du',
        more: n => `und ${n} weitere`,
        buttons: 'Als Taster gezählt, weil das Skript nur einen Tastendruck weitergibt',
        note: 'Bei dir zu Hause berechnet, ohne Sprachmodell. Nicht betrachtet: Schlösser, Türen, Tore, Alarm, Heizung, Wasser.',
    },
    ru: {
        title: (from, to) => `📊 Ваши привычки, ${from} – ${to}`,
        none: 'Привычек не найдено: ничего не переключали вручную примерно в одно и то же время хотя бы в половине дней.',
        noData: 'В recorder за это время нет изменений света, жалюзи, розеток, медиа и климата.',
        corrections: '🔧 Поправки после скриптов',
        sets: (script, auto, val) => `${script} ставит ${auto}, потом обычно меняют на ${val}`,
        script: 'скрипт',
        corrected: (hits, days, after) => `${hits} из ${days} дней, обычно через ${after} мин`,
        onlyDevice:
            'об этом сообщило только само устройство: кто-то нажал выключатель, или устройство не выполняет команду (тогда проверьте его)',
        all: 'Каждый день',
        workdays: 'С понедельника по пятницу',
        weekend: 'По выходным',
        about: time => `около ${time}`,
        sunset: 'заката',
        sunrise: 'восхода',
        at: sun => `во время ${sun}`,
        after: (n, sun) => `через ${n} мин после ${sun}`,
        before: (n, sun) => `за ${n} мин до ${sun}`,
        nearSun: sun => `это также примерно время ${sun}, период слишком короткий, чтобы их различить`,
        on: 'вкл',
        off: 'выкл',
        hits: (hits, days) => `дней вручную: ${hits} из ${days}`,
        already: n => `уже было так: ${n}`,
        wrong: n => `правило ошиблось бы: ${n}`,
        how: {
            app: 'приложение или визуализация',
            voice: 'голос',
            switch: 'выключатель на устройстве',
            button: 'кнопка',
        },
        by: 'чем:',
        timers: 'Не учтено, потому что происходит каждый раз минута в минуту: это таймер или адаптер, а не вы',
        more: n => `и ещё ${n}`,
        buttons: 'Считаются кнопками, потому что скрипт только передаёт нажатие',
        note: 'Посчитано у вас дома, без языковой модели. Не учитываются: замки, двери, ворота, сигнализация, отопление, вода.',
    },
};

/**
 * The words of the report for one habit or correction, also used by the suggestions (lib/habit-suggestions.js).
 *
 * @param {string} language language code; without texts of its own English
 * @returns {import('./types').HabitWords} functions
 */
function habitTexts(language) {
    const t = TEXTS[language] || TEXTS.en;
    const value = val => (val === 'on' || val === 'off' ? t[val] : val);
    // without a room the name alone ("Switch") may say nothing
    const label = ({ id, name, room }) => `${name}${!room ? ` (${id})` : name.includes(room) ? '' : ` (${room})`}`;
    const script = id => id.replace(/^script\.js\./, '') || t.script;
    return {
        value,
        label,
        script,
        when(habit) {
            const minute = (habit.minute + DAY_START + 1440) % 1440;
            const clock = `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;
            const sun = t[habit.base];
            const amount = Math.abs(habit.at);
            const time =
                habit.base === 'clock'
                    ? t.about(clock)
                    : `${amount < 5 ? t.at(sun) : habit.at > 0 ? t.after(amount, sun) : t.before(amount, sun)} (${t.about(clock)})`;
            return `${t[habit.kind]}, ${time}`;
        },
        item: item => `${label(item)} → ${value(item.val)}`,
        correction: row => [
            `${label(row)}: ${t.sets(script(row.script), value(row.auto), value(row.val))}`,
            t.corrected(row.hits, row.days, row.after),
            // a broken device that falls back to its old value looks like a person at the switch
            row.how.every(h => h === 'switch') ? t.onlyDevice : `${t.by} ${row.how.map(h => t.how[h]).join(', ')}`,
        ],
    };
}

/**
 * The report for the chat.
 *
 * @param {import('./types').HabitsResult} result result of analyseHabits
 * @param {string} language language code; without texts of its own English
 * @param {string} zone IANA time zone
 * @param {number} [max] most habits shown
 * @returns {string} plain text
 */
function habitsText(result, language, zone, max = 10) {
    const t = TEXTS[language] || TEXTS.en;
    const words = habitTexts(language);
    const date = ts => {
        const { d, m } = local(ts, zone);
        return `${String(d).padStart(2, '0')}.${String(m).padStart(2, '0')}.`;
    };
    const lines = [t.title(date(result.start), date(result.end)), ''];
    if (!result.events) {
        return [lines[0], '', t.noData].join('\n');
    }
    const habits = result.habits.filter(h => !h.timer);
    const timers = [...new Set(result.habits.filter(h => h.timer).flatMap(h => h.items.map(i => i.name)))];
    if (!habits.length) {
        lines.push(t.none, '');
    }
    habits.slice(0, max).forEach((habit, i) => {
        lines.push(`${i + 1}. ${words.when(habit)}`);
        for (const item of habit.items.slice(0, 6)) {
            lines.push(`   • ${words.item(item)}`);
        }
        if (habit.items.length > 6) {
            lines.push(`   • ${t.more(habit.items.length - 6)}`);
        }
        const facts = [t.hits(habit.hits, habit.days)];
        if (habit.already) {
            facts.push(t.already(habit.already));
        }
        if (habit.wrong) {
            facts.push(t.wrong(habit.wrong));
        }
        lines.push(`   ${facts.join('; ')}`, `   ${t.by} ${habit.how.map(h => t.how[h]).join(', ')}`);
        if (habit.nearSun) {
            lines.push(`   ${t.nearSun(t[habit.nearSun])}`);
        }
        lines.push('');
    });
    if (habits.length > max) {
        lines.push(t.more(habits.length - max), '');
    }
    if (result.corrections.length) {
        lines.push(t.corrections);
        for (const row of result.corrections.slice(0, max)) {
            const [first, ...more] = words.correction(row);
            lines.push(`• ${first}`, ...more.map(line => `   ${line}`));
        }
        if (result.corrections.length > max) {
            lines.push(t.more(result.corrections.length - max));
        }
        lines.push('');
    }
    if (timers.length) {
        const more = timers.length > 6 ? ` ${t.more(timers.length - 6)}` : '';
        lines.push(`${t.timers}: ${timers.slice(0, 6).join(', ')}${more}`, '');
    }
    if (result.buttons.length) {
        lines.push(`${t.buttons}: ${result.buttons.map(b => b.replace(/^script\.js\./, '')).join(', ')}`, '');
    }
    lines.push(t.note);
    return lines.join('\n');
}

module.exports = {
    analyseHabits,
    collectActions,
    excludeTerms,
    findCorrections,
    findHabits,
    habitTexts,
    habitsText,
    houseTime,
    instantOf,
    isButtonScript,
    readEvents,
    sunTime,
    hasHabitTexts: language => Boolean(TEXTS[language]),
};
