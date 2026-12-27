'use strict';

const utils = require('@iobroker/adapter-core');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { contextLimitOf, compactionPolicyFor, contextTokensOf } = require('./lib/context-size');
const { parseAllowlist, parseWriteRules, requestIdFor, isWriteAllowed, toggleColumn } = require('./lib/guard');
const { createIoBrokerExtension } = require('./lib/tools');
const { createModelsWithKey, listModels, testModel } = require('./lib/providers');
const {
    SYSTEM_AI_OBJECT_ID,
    keySourceOf,
    usesSystemAi,
    systemAiForm,
    systemAiFingerprint,
    readSystemAi,
    resolveApiKey,
} = require('./lib/credentials');
const { ensureObjects } = require('./lib/objects');
const { openStore } = require('./lib/store');
const {
    BACKUP_DIR,
    STORE_FILE,
    storeNeedsUpgradeBackup,
    recordStoreVersion,
    backupName,
    isBackupName,
    sortBackupsNewestFirst,
    selectLocalBackupsToPrune,
    selectUpgradeBackupsToPrune,
    backupLabel,
    createSnapshot,
    stageRestore,
    applyPendingRestore,
} = require('./lib/backup');
const { autoBackupDelay } = require('./lib/backup-schedule');
/** Version of Pi Durable, the library that writes the conversation store. */
const PI_DURABLE_VERSION = String(require('@earendil-works/pi-durable/package.json').version);
const { queuedPurges, queuePurge, purgeQueued } = require('./lib/purge');
const { createMemory } = require('./lib/memory');
const { createWatches } = require('./lib/watches');
const { createJobs, localDay, voiceStatesOf, MAX_WAKES_PER_DAY, CONVERSATION_DAYS } = require('./lib/jobs');
const { createLimits } = require('./lib/limits');
const { findLogFile } = require('./lib/diagnostics');
const {
    OUTPUT_LINES,
    VERSION,
    compareVersions,
    adapterNameOf,
    repositoryJson,
    installedAdapters,
    findInstalled,
    updateRefusal,
    npmLatest,
    createHostCommands,
    newAdapters,
} = require('./lib/updates');
const { createSecurityCheck } = require('./lib/security');
const { analyseHabits, habitsText, hasHabitTexts } = require('./lib/habits');
const {
    declinedText,
    isDue: isSuggestionDue,
    nextSuggestion,
    parseButton,
    perWeek,
    readState: readSuggestions,
    suggestionMessage,
    suggestionsOf,
    writeState: writeSuggestions,
} = require('./lib/habit-suggestions');
const {
    notifyText,
    isAlert,
    textLanguage,
    hasTexts,
    acceptFinding,
    acceptedFindings,
    readState,
} = require('./lib/security-watch');
const { saveReport, readReport, healthFindings } = require('./lib/security-health');
const { createBehaviourWatch } = require('./lib/security-behaviour');
const { createSecurityReview } = require('./lib/security-review');
const {
    copyBackupToRemote,
    settingsForConnectionTest,
    testRemoteConnection,
    listRemoteBackups,
    fetchRemoteBackup,
} = require('./lib/remote-backup');
const { connectSsh2 } = require('./lib/sftp-ssh2');

/** Adapters whose instances "Add installed instances" leaves out of the table "Write permissions". */
const SKIPPED_ON_IMPORT = new Set(['admin', 'backitup', 'pi-agent']);

/** The user's own states: no instance, but a scope that "Add installed instances" adds as well. */
const USERDATA = '0_userdata.0';

/** Commands of the tab "Backup" of the admin page. */
const BACKUP_COMMANDS = [
    'createBackup',
    'listBackups',
    'restoreBackup',
    'testRemoteBackup',
    'listRemoteBackups',
    'restoreFromRemote',
];
const { resolveTimeZone, timeZoneOptions, formatLocal, parseLocalTime } = require('./lib/time');
const { channelsFromConfig, legacyRows, chatKey, parseChatKey, migrateChats } = require('./lib/channels');
const { createDrivers, messengerType, MESSENGER_ADAPTERS } = require('./lib/messengers');
const { ADMIN, ADMIN_INSTRUCTIONS, historyOf, userText, withNotices, createAdminChat } = require('./lib/admin-chat');
const { isAllowedUser, stripPrefix, telegramRequestId } = require('./lib/telegram');
const {
    TextConfirmations,
    isYes,
    isBareAnswer,
    spokenAnswer,
    languageOf,
    confirmationQuestion,
} = require('./lib/text-confirmation');
const { createScriptHistory, scriptName } = require('./lib/scripts');
const { createAdapterKnowledge } = require('./lib/adapter-knowledge');
const { languageCommand, languageName, createVoiceLanguages } = require('./lib/voice-language');
const { createHelpRegistry } = require('./lib/help-registry');
const { speechSettings, transcribe, listSpeechModels, silenceWav } = require('./lib/speech');
const { docsSettings, searchDocs, testDocs } = require('./lib/docs');
const { MAX_STORED_PICTURES, trimStoredPictures, withoutPictureNotes } = require('./lib/pictures');
const { withLanguageRule, withLanguageReminder, takeLanguage, scriptLanguage } = require('./lib/answer-language');
const { isPhotoPath, largestPhotos, PhotoCollector } = require('./lib/photos');

/**
 * Text blocks of the model messages of one transcript entry.
 *
 * @param {ReadonlyArray<{ content?: string | ReadonlyArray<{ type: string, text?: string }> }>} messages model messages
 * @returns {string} the text blocks joined by newlines, empty when there are none
 */
function answerText(messages) {
    return messages
        .flatMap(m => (Array.isArray(m.content) ? m.content : []))
        .filter(p => p.type === 'text')
        .map(p => p.text)
        .join('\n');
}

/**
 * Pending requests as stored in chat.pending: a list, or the single object of version 0.0.1.
 *
 * @param {unknown} value state value
 * @returns {Array<{ requestId: string, content: string, target: { kind: string, instance?: string, chatId?: string } }>} entries
 */
function parsePending(value) {
    if (!value) {
        return [];
    }
    const parsed = JSON.parse(String(value));
    const list = Array.isArray(parsed) ? parsed : [parsed];
    return list
        .filter(e => e && e.requestId && e.content)
        .map(e => ({ requestId: e.requestId, content: e.content, target: chatTarget(e.target) }));
}

/**
 * ioBroker user of a message from the admin tab: the socket of admin passes it in the options of sendTo.
 * Without one (authentication off) all admin sessions share one conversation.
 *
 * @param {ioBroker.Message} obj message
 * @returns {string} user id, e.g. "system.user.admin"
 */
function adminUser(obj) {
    const user = String(Object(obj).user || '').trim();
    return /^system\.user\.[^/]+$/.test(user) ? user : 'system.user.admin';
}

/**
 * Target of a stored request; up to 0.0.5 a messenger chat was { kind: "telegram", chatId } without an instance.
 *
 * @param {{ kind: string, instance?: string, chatId?: string } | undefined} target stored target
 * @returns {{ kind: string, instance?: string, chatId?: string }} target
 */
function chatTarget(target) {
    if (!target) {
        return { kind: 'state' };
    }
    return target.kind === 'telegram' ? { ...target, kind: 'chat' } : target;
}

/** The answer of a background job when nothing needs to be told. */
const SILENT = '[[SILENT]]';

/** Longest instructions a sendTo caller may give its conversation, in characters. */
const MAX_CALLER_INSTRUCTIONS = 20000;

/**
 * Target of a sendTo "ask": the root conversation, or a conversation of its own when the caller names one
 * ("conversation"), e.g. one per room of a voice assistant. Such a conversation keeps its own history and
 * takes the instructions the caller sends with it.
 *
 * A caller that sends `language` (ioBroker.assistant) speaks the answers: its conversation also gets the rule to mark
 * the language of each answer, which comes back as `language` of the result.
 *
 * A question on its own (`once: true`, e.g. the summary of the health page of admin) starts its conversation anew,
 * without the earlier questions in the history; without a conversation name it uses the conversation "once" of the
 * caller, never the root conversation.
 *
 * @param {unknown} from sender of the message, e.g. "system.adapter.assistant.0"
 * @param {{ conversation?: unknown, instructions?: unknown, language?: unknown, once?: unknown }} message message of the caller
 * @returns {{ kind: 'sendTo', instance?: string, chatId?: string, instructions?: string, once?: true }} target
 */
function sendToTarget(from, message) {
    const once = message.once === true;
    // "/" separates instance and chat in the key of telegram.chats
    const conversation = (
        String(message.conversation ?? '')
            .trim()
            .replace(/\//g, '_') || (once ? 'once' : '')
    ).slice(0, 100);
    if (!conversation) {
        return { kind: 'sendTo' };
    }
    const caller = String(from || '')
        .replace(/^system\.adapter\./, '')
        .replace(/\//g, '_');
    const own = String(message.instructions ?? '')
        .trim()
        .slice(0, MAX_CALLER_INSTRUCTIONS);
    const instructions = String(message.language ?? '').trim() ? withLanguageRule(own) : own;
    return {
        kind: 'sendTo',
        instance: `sendTo:${caller || '?'}`,
        chatId: conversation,
        ...(instructions ? { instructions } : {}),
        ...(once ? { once } : {}),
    };
}

/**
 * The voice satellite an "ask" came from (ioBroker.assistant 1.4.9+: `satellite` and `tts`), to speak on it later.
 * The tts state must belong to the caller, so an "ask" cannot make pi-agent write any other state.
 *
 * @param {string} from sender of the message, e.g. "system.adapter.assistant.0"
 * @param {{ satellite?: unknown, tts?: unknown }} message the message
 * @returns {{ instance: string, satellite: string, tts: string } | undefined} the satellite
 */
function callerVoice(from, message) {
    const instance = String(from || '').replace(/^system\.adapter\./, '');
    const tts = String(message.tts ?? '').trim();
    if (!instance || !tts.startsWith(`${instance}.`) || /[\s*?]/.test(tts) || tts.length > 200) {
        return undefined;
    }
    const satellite = String(message.satellite ?? '')
        .trim()
        .slice(0, 100);
    return { instance, satellite, tts };
}

/** "Reminder" in the language of a satellite, before the text it speaks. */
const REMINDER_WORD = {
    de: 'Erinnerung',
    en: 'Reminder',
    ru: 'Напоминание',
    uk: 'Нагадування',
    fr: 'Rappel',
    nl: 'Herinnering',
    it: 'Promemoria',
    es: 'Recordatorio',
    pl: 'Przypomnienie',
    pt: 'Lembrete',
    'zh-cn': '提醒',
};

/** At most this many pictures per "ask" (ioBroker.assistant sends up to 4) */
const MAX_ASK_IMAGES = 4;
/** Report about habits: longest wait for a day of the recorder, and the pause between two days. */
const HABITS_TIMEOUT_MS = 60_000;
const HABITS_PAUSE_MS = 200;
/** When pi-agent looks for a suggestion from the habits, in the time zone of the house. */
const SUGGEST_TIME = '18:00';

/**
 * Largest picture, as base64 text (about 3.9 MB of image). Anthropic refuses more than 5 MB; a refused picture stays
 * in the conversation and would make every later question of it fail too.
 */
const MAX_ASK_IMAGE_BASE64 = 5 * 1024 * 1024;

/**
 * The type of a picture by its first bytes, or '' when it is no JPEG, PNG, GIF or WebP.
 *
 * @param {Buffer} head first bytes of the picture
 * @returns {string} media type
 */
function imageTypeOf(head) {
    if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) {
        return 'image/jpeg';
    }
    if (head.subarray(0, 4).toString('latin1') === '\x89PNG') {
        return 'image/png';
    }
    if (head.subarray(0, 4).toString('latin1') === 'GIF8') {
        return 'image/gif';
    }
    if (head.subarray(0, 4).toString('latin1') === 'RIFF' && head.subarray(8, 12).toString('latin1') === 'WEBP') {
        return 'image/webp';
    }
    return '';
}

/**
 * Pictures of an "ask" as image blocks of pi-ai: ioBroker.assistant passes on the photos of a Telegram message as
 * `[{ data: base64, mimeType }]`. The type comes from the content, not from `mimeType`; anything that is not a JPEG,
 * PNG, GIF or WebP, and any picture above the size limit, is dropped. A model without image input gets a note from
 * pi-ai instead.
 *
 * @param {unknown} raw the `images` field of the message
 * @returns {{ images: Array<{ type: 'image', data: string, mimeType: string }>, dropped: string[] }} image blocks and why others were dropped
 */
function askImages(raw) {
    const images = [];
    const dropped = [];
    for (const [n, item] of (Array.isArray(raw) ? raw : []).entries()) {
        // a data URL works too
        const data = typeof item?.data === 'string' ? item.data.replace(/^data:[^,]*;base64,/, '').trim() : '';
        const mimeType = data ? imageTypeOf(Buffer.from(data.slice(0, 24), 'base64')) : '';
        if (!mimeType) {
            dropped.push(`picture ${n + 1}: no JPEG, PNG, GIF or WebP`);
        } else if (data.length > MAX_ASK_IMAGE_BASE64) {
            dropped.push(`picture ${n + 1}: larger than ${Math.round((MAX_ASK_IMAGE_BASE64 * 3) / 4 / 1e5) / 10} MB`);
        } else if (images.length >= MAX_ASK_IMAGES) {
            dropped.push(`picture ${n + 1}: more than ${MAX_ASK_IMAGES} pictures`);
        } else {
            images.push({ data, mimeType });
        }
    }
    return { images: images.map(i => ({ type: 'image', ...i })), dropped };
}

/**
 * What of a request is kept in the pending list (`chat.pending`): the text, a mark for pictures. The pictures
 * themselves are part of the submission in the store; a restart finds it by the request id.
 *
 * @param {string | Array<{ type: string, text?: string }>} content user content
 * @returns {string} text
 */
function contentText(content) {
    return typeof content === 'string' ? content : userText(content);
}

/**
 * Tokens that count for the daily limit: new input, output and cache writes of all models and tools. Cache reads do
 * not count: every request sends the whole conversation again, and the provider reads its start from the cache for
 * about a tenth of the price; counted in full they made up over 90 % of the day.
 *
 * @param {{ models?: Record<string, Record<string, unknown>>, tools?: Record<string, Record<string, unknown>> }} usage usage of the harness
 * @returns {number} tokens
 */
function countedTokens(usage) {
    const all = [...Object.values(usage?.models || {}), ...Object.values(usage?.tools || {})];
    return all.reduce(
        (total, u) =>
            total +
            (Number(u?.input) || 0) +
            (Number(u?.output) || 0) +
            (Number(u?.cacheWrite) || 0) +
            (Number(u?.cacheWrite1h) || 0),
        0,
    );
}
class PiAgent extends utils.Adapter {
    /** @param {Partial<utils.AdapterOptions>} [options] adapter options */
    constructor(options = {}) {
        super({ ...options, name: 'pi-agent' });
        this.on('ready', this.onReady.bind(this));
        // these handlers are async: a rejection nobody catches would end the process
        this.on('stateChange', (id, state) => this.background(this.onStateChange(id, state)));
        this.on('message', obj => {
            this.background(
                this.onMessage(obj).catch(e => {
                    if (obj?.callback) {
                        this.sendTo(obj.from, obj.command, { error: e.message }, obj.callback); // nobody waits in vain
                    }
                    throw e;
                }),
            );
        });
        this.on('unload', this.onUnload.bind(this));
        // one handler for all watched objects (system.ai, fullcalendar instances), registered once
        this.on('objectChange', this.onObjectChange.bind(this));

        this.harness = null;
        /** QuickJS sandbox of code mode (setting "codeMode"), else null. */
        this.codemodeSandbox = null;
        this.root = null;
        this.context = null;
        this.model = null;
        /** Provider settings the agent works with: from this instance or from system.ai (see providerSettings). */
        this.settings = null;
        /** Instructions of the conversations of sendTo callers, as last configured ("<key>" -> text). */
        this.callerInstructions = new Map();
        this.allowlist = [];
        /** IANA time zone of the house (setting, else the server's). */
        this.timeZone = 'UTC';
        /** Requests per minute and conversation, tokens per day (lib/limits.js); null until the start. */
        this.limits = null;
        /** States whose write the user must confirm in the messenger chat first. */
        this.confirmList = [];
        this.jobWriteList = [];
        /** Messenger instances the agent listens on ("telegram.0" -> allowed users and prefix); empty when off. */
        this.channels = new Map();
        /** Sending, reading and confirming per messenger adapter (telegram, max). */
        this.drivers = createDrivers(this);
        /** Confirmations by text in the conversations of sendTo callers (setting "textConfirmation"). */
        this.textConfirmations = new TextConfirmations(this);
        /** Photos sent to the bots, gathered with their caption (lib/photos.js). */
        this.photos = new PhotoCollector(message => this.background(this.onPhotoMessage(message)), {
            setTimeout: (fn, ms) => this.setTimeout(fn, ms),
            /** @param {ioBroker.Timeout | undefined} timer handle of setTimeout */
            clearTimeout: timer => timer && this.clearTimeout(timer),
        });
        /**
         * Per sendTo conversation: the language the caller named in its last "ask" (e.g. "ru"), for the questions to
         * confirm. A voice satellite listens in it; a question in another language gets an answer it cannot hear.
         */
        this.callerLanguages = new Map();
        /**
         * Per sendTo conversation: the voice satellite of its last "ask" (ioBroker.assistant 1.4.9+), so reminders,
         * scheduled writes and watches are told on the satellite they were asked on: instance, satellite, tts.
         */
        this.callerVoices = new Map();
        /** Questions, errors and reminders of the chat in the admin tab, per ioBroker user. */
        this.adminChat = createAdminChat(this);
        /** Long-term memory shared by all conversations (lib/memory.js). */
        this.memory = createMemory(this, () => this.config.longTermMemory !== false);
        /** Previous versions of the scripts the agent changed (lib/scripts.js), set up in onReady. */
        this.scriptHistory = null;
        /** How long the log is watched for errors after the agent started a script. */
        this.scriptCheckMs = 15_000;
        /** Watches of notify_when (lib/watches.js); they tell the chat of their conversation like a reminder. */
        this.watches = createWatches(
            this,
            (conversationId, text) => this.deliverReminder(conversationId, text),
            stateId => this.jobs.handles(stateId),
        );
        /** Jobs that stopped themselves while answering: their last answer still goes to their targets. */
        this.endedJobs = new Map();
        /** Background jobs (lib/jobs.js): their triggers wake their own conversation. */
        this.jobs = createJobs(this, {
            wake: (job, reason) => this.wakeJob(job, reason),
            tell: (job, text) => this.sendToJob(job, text),
            timeZone: () => this.timeZone,
            inUse: stateId => this.watches.handles(stateId),
        });
        /** Instances with "Restart allowed" in the write permissions. */
        this.restartList = [];
        /** The instance of ioBroker.recorder found at the start (findRecorder), "" without one. */
        this.recorderInstance = '';
        /** Timer of checkRecorder after a change of a recorder instance, and its delay (shorter in the tests). */
        this.recorderCheck = undefined;
        this.recorderCheckMs = 5000;
        /** A report about habits is being computed (habitsReport). */
        this.habitsRunning = false;
        /** How long a restarted instance may take to run again. */
        this.restartWaitMs = 45_000;
        /** Enabled instances of the scheduler adapter fullcalendar, e.g. ["fullcalendar.0"]. */
        this.schedulers = [];
        /** Commands on the host (updates of adapters) and their output. */
        this.hostCommands = createHostCommands(this);
        /** fetch for the npm registry, replaceable in tests. */
        this.fetch = globalThis.fetch;
        // the ioBroker root of this host (package-lock.json): two folders above js-controller or this adapter
        this.security = createSecurityCheck(this, {
            rootDir: utils.controllerDir
                ? path.join(utils.controllerDir, '..', '..')
                : path.join(__dirname, '..', '..'),
            dataDir: () => utils.getAbsoluteInstanceDataDir(this),
            osv: () => this.config.securityOsv !== false,
            fetchImpl: (url, init) => this.fetch(url, init),
            timeZone: () => this.timeZone,
            behaviour: () => this.behaviour ?? null,
        });
        // every full check, by the day or by the agent, is kept for the page "Health" of admin (getHealth)
        const runSecurity = this.security.run.bind(this.security);
        this.security.run = async (scope, ...rest) => {
            const report = await runSecurity(scope, ...rest);
            if ((scope ?? 'full') === 'full') {
                try {
                    saveReport(utils.getAbsoluteInstanceDataDir(this), report);
                } catch (e) {
                    this.log.debug(`Security check: report for the health page not kept: ${e.message}`);
                }
            }
            return report;
        };
        /** Stage 4 of the security check: a model call without tools explains one package, file or script. */
        this.securityReview = createSecurityReview({
            rootDir: utils.controllerDir
                ? path.join(utils.controllerDir, '..', '..')
                : path.join(__dirname, '..', '..'),
            dataDir: () => utils.getAbsoluteInstanceDataDir(this),
            fetchImpl: (url, init) => this.fetch(url, init),
            complete: (systemPrompt, text, maxTokens) => this.completeWithoutTools(systemPrompt, text, maxTokens),
            script: async id => {
                const obj = String(id).startsWith('script.js.') ? await this.getForeignObjectAsync(id) : null;
                return obj?.type === 'script' && typeof obj.common?.source === 'string'
                    ? { name: String(obj.common.name || ''), source: obj.common.source }
                    : null;
            },
        });
        /** Stage 3 of the security check: ports, connections and CPU, sampled every few minutes (startBehaviourWatch). */
        this.behaviour = undefined;
        this.behaviourTimer = undefined;
        this.behaviourInterval = undefined;
        this.behaviourSampleMs = 5 * 60_000;
        /** Users of the admin tab whose request runs now (requests resumed after a restart are in this.pending). */
        this.adminRunning = new Set();
        /** "<instance>/<chat id>" -> conversation id, persisted in telegram.chats. */
        this.chats = {};
        /** Requests that were accepted but not answered yet, persisted in chat.pending. */
        this.pending = [];
        this.pendingWrite = Promise.resolve();
        /** Set in onUnload: errors from the closing harness are interruptions, not failures. */
        this.stopping = false;
        /** One queue per conversation ("root" or "<instance>/<chat id>"): runs of one conversation are serialised. */
        this.queues = new Map();
        /** Tokens of the last model call per conversation, and the summaries running after an answer (compactAfterAnswer). */
        this.contextTokens = new Map();
        this.compacting = new Map();
        /** From this many tokens of context a conversation is summarised after its answer; 0: never (harnessSettings). */
        this.compactAt = 0;
        /** Next automatic backup of the conversations (a timer). */
        this.backupTimer = undefined;
        /** Next daily security check (a timer), and the one after an adapter was installed or updated. */
        this.securityTimer = undefined;
        this.securityAfterInstall = undefined;
        /** Next look for a suggestion from the habits (a timer, scheduleSuggestions). */
        this.suggestTimer = undefined;
        /** Wait after an adapter object changed before the check: installing writes it more than once. */
        this.securityAfterInstallMs = 10 * 60_000;
        /** Copies to the SFTP server, one after the other. */
        this.remoteQueue = Promise.resolve();
        this.readyPromise = new Promise(resolve => {
            this.markReady = resolve;
        });
    }

    /**
     * Let a task run without waiting for it; an error goes to the log instead of ending the process.
     *
     * @param {Promise<unknown>} task what runs
     */
    background(task) {
        task.catch(e => {
            if (this.stopping) {
                this.log.debug(`Interrupted by the stop of the instance: ${e.message}`);
            } else {
                this.log.error(`Unexpected error: ${e.stack || e.message}`);
            }
        });
    }

    async onReady() {
        try {
            await this.setStateAsync('info.connection', { val: false, ack: true });
            if (
                (await this.enableMessagebox()) ||
                (await this.migrateMessengerSettings()) ||
                (await this.removeObsoleteSettings())
            ) {
                this.markReady();
                return; // js-controller restarts the instance because its object changed
            }
            // Created here, not in instanceObjects: js-controller would reset their ACL at every start.
            await ensureObjects(this);
            this.scriptHistory = createScriptHistory(utils.getAbsoluteInstanceDataDir(this));
            this.scriptHistory.load();
            // what each conversation knows of the adapters that describe themselves (lib/adapter-knowledge.js)
            this.adapterKnowledge = createAdapterKnowledge(utils.getAbsoluteInstanceDataDir(this));
            this.adapterKnowledge.load();
            // the language of the voice messages per chat, chosen with "ru", "de", ... (lib/voice-language.js)
            this.voiceLanguages = createVoiceLanguages(utils.getAbsoluteInstanceDataDir(this));
            this.voiceLanguages.load();
            // the helps of the instances, read again when one restarts (lib/help-registry.js)
            this.helpRegistry = createHelpRegistry(this);
            await this.watchHelps();
            // a backup chosen for restore replaces the store before anything opens it
            await this.applyRestore();
            await this.memory.load();
            await this.watchSchedulers();
            // the user may edit the facts in the state memory.list
            await this.subscribeStatesAsync('memory.list');
            // the table "Write permissions" and the regular expressions of the expert fields both count
            const rules = parseWriteRules(this.config.writeRules);
            this.restartList = rules.restart;
            this.jobWriteList = rules.jobs;
            this.allowlist = [
                ...rules.allow,
                ...parseAllowlist(this.config.writeAllow, (line, msg) =>
                    this.log.warn(`Ignoring invalid allowlist line "${line}": ${msg}`),
                ),
            ];
            this.timeZone = resolveTimeZone(this.config.timeZone, this.log);
            this.log.info(`Time zone: ${this.timeZone}`);
            await this.startLimits();
            this.confirmList = [
                ...rules.confirm,
                ...parseAllowlist(this.config.confirmRequired, (line, msg) =>
                    this.log.warn(`Ignoring invalid confirmation line "${line}": ${msg}`),
                ),
            ];
            if (this.allowlist.length === 0) {
                this.log.warn('The write allowlist is empty: the agent can read but not write anything.');
            }
            if (this.config.dryRun) {
                this.log.info('Simulation mode is on: write requests are logged but not executed.');
            }

            this.settings = await this.providerSettings();
            const apiKey = this.settings ? await this.apiKey(this.settings) : null;
            if (apiKey === null) {
                this.markReady();
                return;
            }

            await this.startHarness(apiKey);
            await this.subscribeStatesAsync('chat.input');
            await this.startMessengers();
            // after the chats: a watch that fires at once tells its chat
            await this.watches.load();
            await this.startJobs();
            // an update of pi-agent itself restarted the instance: tell the chat that asked for it
            await this.reportSelfUpdate();
            await this.scheduleAutoBackup();
            // only now: the store is open, so the older copies are not needed to repair a failed update
            await this.pruneUpgradeBackups();
            this.scheduleSecurityCheck();
            this.scheduleSuggestions();
            this.startBehaviourWatch();
            // read before new requests are accepted: they write the same state
            const cutOff = await this.loadPending();
            await this.setStateAsync('info.connection', { val: true, ack: true });
            this.markReady();

            // Requests that were cut off by a restart or a crash are picked up again with the same requestId.
            await this.resumePending(cutOff);
        } catch (e) {
            this.log.error(`Start failed: ${e.message}`);
            this.markReady();
        }
    }

    /**
     * Before the first start with another Pi Durable version, save the store: Pi Durable 1.6.0 and later write a
     * format the previous versions cannot open, so this copy is the only way back to an older pi-agent (restore it
     * there). Without the copy the store is not opened: the start fails and is tried again at the next start.
     */
    async backupBeforeUpgrade() {
        const { backup, previous } = storeNeedsUpgradeBackup(
            utils.getAbsoluteInstanceDataDir(this),
            PI_DURABLE_VERSION,
        );
        if (!backup) {
            return;
        }
        try {
            await this.createBackup('preupgrade');
        } catch (e) {
            throw new Error(
                `The conversation store is not opened with Pi Durable ${PI_DURABLE_VERSION}: the backup before the update failed (${e.message})`,
            );
        }
        this.log.info(
            `Pi Durable ${previous || 'of pi-agent 0.12.x or older'} -> ${PI_DURABLE_VERSION}: the conversations were saved before the store is converted. Older pi-agent versions cannot open the converted store; to go back, install the older version and restore this backup.`,
        );
    }

    /**
     * Versions 0.0.1-0.0.4 declared "supportedMessages": {"custom": false}. When that object exists, js-controller
     * ignores common.messagebox and subscribes to messages only if one of its values is true - so sendTo never
     * arrived. An update does not remove the key from an existing instance object, so it is set to null here, once
     * (a partial update: js-controller takes a supportedMessages that is no object as absent).
     *
     * @returns {Promise<boolean>} true when the instance object was changed (js-controller then restarts the instance)
     */
    async enableMessagebox() {
        const id = `system.adapter.${this.namespace}`;
        try {
            const obj = await this.getForeignObjectAsync(id);
            const supported = obj?.common && Object(obj.common).supportedMessages;
            if (!supported || typeof supported !== 'object' || Object.values(supported).some(v => v !== false)) {
                return false;
            }
            await this.extendForeignObjectAsync(id, { common: { supportedMessages: null } });
            this.log.info(
                'Message box enabled: removed an outdated "supportedMessages" from the instance; it restarts once',
            );
            return true;
        } catch (e) {
            this.log.warn(`Could not check the message box setting of the instance: ${e.message}`);
            return false;
        }
    }

    /**
     * Versions up to 0.0.5 had one Telegram instance in three single fields; since 0.1.0 it is a row of the table
     * "messengers". The settings are moved once, so the admin page shows the instance in the table.
     *
     * @returns {Promise<boolean>} true when the instance object was changed (js-controller then restarts the instance)
     */
    async migrateMessengerSettings() {
        const native = this.config;
        const hasTable = Array.isArray(native.messengers) && native.messengers.length > 0;
        if (hasTable || !String(native.telegramInstance || '').trim()) {
            return false;
        }
        try {
            await this.extendForeignObjectAsync(`system.adapter.${this.namespace}`, {
                native: {
                    messengers: legacyRows(native),
                    telegramInstance: '',
                    telegramUsers: '',
                    telegramPrefix: '',
                },
            });
            this.log.info('Telegram settings moved into the table of messengers; the instance restarts once');
            return true;
        } catch (e) {
            // the single fields keep working: channelsFromConfig reads them while the table is empty
            this.log.warn(`Could not move the Telegram settings into the table: ${e.message}`);
            return false;
        }
    }

    /**
     * A development build before 0.1.0 stored the messenger table as "telegramChannels"; no release reads it.
     *
     * @returns {Promise<boolean>} true when the instance object was changed (js-controller then restarts the instance)
     */
    async removeObsoleteSettings() {
        // a partial update cannot remove a key: null marks it as removed
        if (Object(this.config).telegramChannels === undefined || Object(this.config).telegramChannels === null) {
            return false;
        }
        const id = `system.adapter.${this.namespace}`;
        try {
            await this.extendForeignObjectAsync(id, { native: { telegramChannels: null } });
            this.log.info('Removed the unused setting "telegramChannels"; the instance restarts once');
            return true;
        } catch (e) {
            this.log.warn(`Could not remove the unused setting "telegramChannels": ${e.message}`);
            return false;
        }
    }

    /**
     * Installed messenger instances (telegram, max) for the instance column of the messenger table.
     *
     * @returns {Promise<Array<{ value: string, label: string }>>} options
     */
    async messengerInstanceOptions() {
        const options = [];
        for (const name of MESSENGER_ADAPTERS) {
            const view = await this.getObjectViewAsync('system', 'instance', {
                startkey: `system.adapter.${name}.`,
                endkey: `system.adapter.${name}.香`,
            });
            for (const row of view.rows) {
                const instance = row.id.slice('system.adapter.'.length);
                const title = Object(row.value?.common?.titleLang).en || row.value?.common?.title;
                options.push({ value: instance, label: title ? `${instance} (${title})` : instance });
            }
        }
        return options;
    }

    /**
     * The table "Write permissions" with a row (nothing allowed yet) for every installed instance that has none.
     * Instances of admin, backitup and pi-agent (this one and any other) are left out; the user's own states in
     * 0_userdata.0 come first.
     *
     * @param {unknown} rows rows of the admin page, not saved yet
     * @returns {Promise<{ rows: Array<{ scope: string, write: boolean, confirm: boolean, restart?: boolean }>, added: number }>} table
     */
    async writeRulesWithInstances(rows) {
        const table = (Array.isArray(rows) ? rows : []).filter(r => r && typeof r === 'object');
        const present = new Set(table.map(r => String(r.scope || '').trim()));
        const view = await this.getObjectViewAsync('system', 'instance', {
            startkey: 'system.adapter.',
            endkey: 'system.adapter.香',
        });
        const instances = view.rows
            .map(row => row.id.slice('system.adapter.'.length))
            .filter(instance => !SKIPPED_ON_IMPORT.has(instance.replace(/\.\d+$/, '')));
        const added = [USERDATA, ...instances.sort()]
            .filter(scope => !present.has(scope))
            .map(instance => ({ scope: instance, write: false, confirm: false, restart: false }));
        return { rows: [...table, ...added], added: added.length };
    }

    /**
     * The provider settings the agent works with: those of this instance, or the system-wide AI settings of admin
     * (system.ai, see usesSystemAi). With the system-wide settings, system.ai is watched: a change restarts the instance.
     *
     * @returns {Promise<{ provider: string, modelId: string, baseUrl: string, keySource: string, apiKey: string, credentialId: string } | null>} settings, null when the agent stays idle
     */
    async providerSettings() {
        const own = {
            provider: String(this.config.provider || ''),
            modelId: String(this.config.modelId || '').trim(),
            baseUrl: String(this.config.baseUrl || '').trim(),
            keySource: keySourceOf(this.config),
            apiKey: String(this.config.apiKey || '').trim(),
            credentialId: String(this.config.credentialId || '').trim(),
        };
        if (!usesSystemAi(this.config)) {
            return own;
        }
        const obj = await readSystemAi(this);
        await this.watchSystemAi(obj);
        const form = systemAiForm(obj?.native);
        if (form) {
            this.log.info(`Using the system-wide AI settings of admin (${SYSTEM_AI_OBJECT_ID})`);
            return form;
        }
        if (keySourceOf(this.config) === 'adapter') {
            return own; // nothing configured anywhere: apiKey() says that the key is missing
        }
        this.log.warn(
            'The system-wide AI settings have no provider. Set them up in admin (System settings, tab "AI") or choose another key source; the agent stays idle until then.',
        );
        return null;
    }

    /**
     * Restart the instance when the provider, model, base URL or credential of system.ai changes.
     *
     * @param {ioBroker.Object | null} obj system.ai as it is now
     */
    async watchSystemAi(obj) {
        // onObjectChange compares the next version of system.ai with this one
        this.systemAiFingerprint = systemAiFingerprint(obj);
        try {
            await this.subscribeForeignObjectsAsync(SYSTEM_AI_OBJECT_ID);
        } catch (e) {
            this.log.warn(`Cannot watch ${SYSTEM_AI_OBJECT_ID}: ${e.message}`);
        }
    }

    /**
     * The API key of the provider settings, from this instance or from the central credential store of admin.
     * A key of the central store is watched: when it changes, the instance restarts with the new one.
     *
     * @param {{ provider: string, keySource: string, apiKey: string, credentialId: string }} settings provider settings
     * @returns {Promise<string | null>} the key (empty for a custom server without one), null when the agent stays idle
     */
    async apiKey(settings) {
        const central = settings.keySource === 'central';
        const system = usesSystemAi(this.config);
        const credentialId = settings.credentialId;
        let key = '';
        try {
            key = await resolveApiKey(this, settings);
        } catch (e) {
            this.log.warn(`Cannot read the credential "${credentialId}": ${e.message}; the agent stays idle`);
            return null;
        }
        if (central && credentialId) {
            await this.watchCredential(credentialId);
        }
        if (!key && settings.provider !== 'custom') {
            // A setting the user still has to make, not a fault: stay idle and say what is missing.
            let hint = 'No API key configured. Enter it in the instance settings';
            if (system && central) {
                hint =
                    'The system-wide AI settings name no credential with an API key. Choose it in admin (System settings, tab "AI")';
            } else if (central) {
                hint = 'No credential with an API key chosen. Choose it in the instance settings';
            }
            this.log.warn(`${hint}; the agent stays idle until then.`);
            return null;
        }
        return key;
    }

    /**
     * Restart the instance when the chosen credential of the central store is changed or deleted.
     *
     * @param {string} credentialId id of the credential, e.g. "system.credentials.openai"
     */
    async watchCredential(credentialId) {
        try {
            const { subscribeCredentials } = require('@iobroker/adapter-core/credentials');
            await subscribeCredentials(this, credentialId, () => {
                if (this.stopping) {
                    return;
                }
                this.log.info(`The credential ${credentialId} was changed; the instance restarts`);
                this.restart();
            });
        } catch (e) {
            this.log.warn(`Cannot watch the credential ${credentialId}: ${e.message}`);
        }
    }

    /**
     * Run settings of the harness: the limit of the context of a request (setting "contextTokens", lib/context-size.js).
     *
     * @param {{ getModel: (provider: string, id: string) => { contextWindow?: number } | undefined }} models models of the provider
     * @param {string} provider provider of the model
     * @param {string} modelId id of the model
     * @returns {object | undefined} settings, undefined for the defaults of the harness
     */
    harnessSettings(models, provider, modelId) {
        const limit = contextLimitOf(this.config.contextTokens);
        this.compactAt = 0;
        if (!limit) {
            return undefined;
        }
        let contextWindow = 0;
        try {
            contextWindow = Number(models.getModel(provider, modelId)?.contextWindow) || 0;
        } catch {
            // unknown model: the defaults apply
        }
        const policy = compactionPolicyFor(limit, contextWindow);
        if (!policy) {
            this.log.info(
                `Context limit ${limit} tokens: the model ${provider}/${modelId} has a window of ${contextWindow || 'unknown'} tokens, the default applies`,
            );
            return undefined;
        }
        this.compactAt = policy.afterAnswer;
        this.log.info(
            `The context of a request stays below ${limit} tokens (window of ${provider}/${modelId}: ${contextWindow}); older history is summarised after an answer from ${policy.afterAnswer} tokens on`,
        );
        const { afterAnswer, ...harnessPolicy } = policy;
        return { compaction: { modelOverrides: { [`${provider}/${modelId}`]: harnessPolicy } } };
    }

    /**
     * Load the ESM packages and open the durable harness on the instance data directory.
     *
     * @param {string} apiKey API key of the provider (may be empty for a custom server)
     */
    async startHarness(apiKey) {
        const { provider, modelId: configuredModel, baseUrl } = this.settings;
        if (provider === 'custom' && !configuredModel) {
            throw new Error('No model configured for the OpenAI-compatible server');
        }
        // The key goes into an in-memory credential store of this instance, never into the process environment.
        const { spec, models } = await createModelsWithKey(provider, apiKey, {
            baseUrl,
            modelId: configuredModel,
            log: this.log,
        });
        const modelId = configuredModel || spec.defaultModel;

        const [{ BACKGROUND_CONTEXT }, durable, schema] = await Promise.all([
            import('@earendil-works/chord/context'),
            import('@earendil-works/pi-durable'),
            import('@earendil-works/pi-schema'),
        ]);
        this.context = BACKGROUND_CONTEXT;

        const registry = durable.createRegistry();
        if (this.config.codeMode === true) {
            // Code mode: the model may write a script that calls the tools in a QuickJS sandbox. Every call of the
            // script is a tool call of its own, so the write guard and the confirmations hold for it as well.
            const [{ CodemodeSandbox }, { createCodemodeExtension }] = await Promise.all([
                import('@earendil-works/pi-codemode'),
                import('@earendil-works/pi-durable/codemode'),
            ]);
            this.codemodeSandbox = new CodemodeSandbox({ memoryLimitBytes: 64 * 1024 * 1024 });
            // models: false - no classifiers or image generation from scripts, only the ioBroker tools
            registry.install(createCodemodeExtension({ sandbox: this.codemodeSandbox, models: false }));
            this.log.info('Code mode is on: the agent may answer with scripts that call its tools');
        }
        // ioBroker.recorder: its tools are part of the agent when an instance is there; the tools are fixed at the
        // start, so the instance restarts when a recorder is installed, switched on, off or removed (onObjectChange)
        this.recorderInstance = await this.findRecorder();
        if (this.recorderInstance) {
            this.log.info(
                `${this.recorderInstance} found: the agent can read the recorded house (events, snapshots, anomalies, usual values)`,
            );
        }
        try {
            await this.subscribeForeignObjectsAsync('system.adapter.recorder.*');
        } catch (e) {
            this.log.debug(`Cannot watch the recorder instances: ${e.message}`);
        }
        registry.install(
            createIoBrokerExtension(this, { ...durable, schema }, () => ({
                allowlist: this.allowlist,
                confirmList: this.confirmList,
                jobWriteList: this.jobWriteList,
                timeZone: this.timeZone,
                dryRun: Boolean(this.config.dryRun),
                codeMode: this.config.codeMode === true,
                instructions: String(this.config.instructions || ''),
                requestConfirmation: request => this.requestConfirmation(request),
                deliverReminder: (conversationId, text, voice, targets) =>
                    this.deliverReminder(conversationId, text, voice, targets),
                reminderTargets: (conversationId, notify) => this.reminderTargets(conversationId, notify),
                voiceOf: conversationId => this.voiceOf(conversationId),
                // checkbox "Round values for spoken answers" (on by default)
                roundSpoken: conversationId =>
                    this.config.roundSpokenValues !== false && this.speaksAnswers(conversationId),
                satelliteTimer: (voice, seconds, text) => this.satelliteTimer(voice, seconds, text),
                contextUsed: (conversationId, usage) =>
                    this.contextTokens.set(String(conversationId), contextTokensOf(usage)),
                compactsAfterAnswer: () => this.compactAt > 0,
                historyInstance: () => this.historyInstance(),
                recorder: () => this.recorderInstance || '',
                habitsReport:
                    this.config.habitsEnabled === true && this.recorderInstance
                        ? (conversationId, language) => this.habitsReport(conversationId, language)
                        : undefined,
                restartList: this.restartList,
                restartInstance: instance => this.restartInstance(instance),
                memory: this.memory,
                adapterKnowledge: this.adapterKnowledge,
                helpRegistry: this.helpRegistry,
                docs: {
                    enabled: () => Boolean(docsSettings(this.config).url),
                    search: (question, topK) => searchDocs(docsSettings(this.config), question, { topK }, this.fetch),
                },
                scripts: {
                    allowed: () => this.config.allowScripts === true,
                    foreign: () => this.config.allowScripts === true && this.config.allowForeignScripts === true,
                    instance: () =>
                        String(this.config.scriptInstance || 'javascript.0').replace(/^system\.adapter\./, ''),
                    checkMs: () => this.scriptCheckMs,
                    history: this.scriptHistory,
                },
                watches: this.watches,
                jobs: {
                    create: (owner, request) => this.createJob(owner, request),
                    list: () => this.jobs.list().map(job => this.jobs.row(job)),
                    stop: (caller, id) => this.stopJob(caller, id),
                    resume: (caller, id) => this.resumeJob(caller, id),
                    isJob: conversationId => Boolean(this.jobs.byConversation(conversationId)),
                    voiceStates: conversationId => voiceStatesOf(this.jobs.byConversation(conversationId)),
                },
                scheduled: {
                    tasks: conversationId => this.plannedTasks(conversationId),
                    cancel: (conversationId, id) => this.cancelPlanned(conversationId, id),
                },
                logFile: () => findLogFile(utils.getAbsoluteDefaultDataDir()),
                schedulers: () => this.schedulers,
                security: this.securityOn() ? this.security : undefined,
                securityReview: this.securityOn() ? this.securityReview : undefined,
                securityAccept: this.securityOn()
                    ? {
                          accept: (key, undo, note) =>
                              acceptFinding(utils.getAbsoluteInstanceDataDir(this), key, {
                                  undo,
                                  note,
                                  now: Date.now(),
                              }),
                          list: () =>
                              acceptedFindings(utils.getAbsoluteInstanceDataDir(this), ts =>
                                  formatLocal(ts, this.timeZone),
                              ),
                      }
                    : undefined,
                updates: {
                    list: withNpm => this.listUpdates(withNpm),
                    npm: name => this.npmVersions(name),
                    plan: (name, version, source) => this.planUpdate(name, version, source),
                    run: (plan, conversationId) => this.runUpdate(plan, conversationId),
                },
            })),
        );

        const stored = await this.getStateAsync('chat.pending');
        let pendingCount = 0;
        try {
            pendingCount = parsePending(stored?.val).length;
        } catch {
            // an unreadable list is dropped later by resumePending
        }
        await this.backupBeforeUpgrade();
        await this.purgeConversations();
        this.trimPictures();
        const { storage, migrated } = await openStore(utils.getAbsoluteInstanceDataDir(this), this.context, {
            pendingCount,
            log: this.log,
        });
        if (migrated) {
            // the chats' conversations lived in the old store
            await this.setStateAsync('telegram.chats', { val: '', ack: true });
        }
        const settings = this.harnessSettings(models, provider, modelId);
        this.harness = await durable.Harness.open(storage, { models, registry, settings }, this.context);
        recordStoreVersion(utils.getAbsoluteInstanceDataDir(this), PI_DURABLE_VERSION);

        this.model = { provider, modelId };
        this.models = models;
        this.root = await this.harness.root(this.context, { agent: { model: this.model } });
        await this.root.configure({ model: this.model }, this.context); // the model may have changed since the last start
        this.harness.resume();
        await this.updateUsage();
        this.log.info(`Agent ready (${this.model.provider}/${this.model.modelId})`);
    }

    /**
     * One model call WITHOUT tools, outside every conversation (security_review): whatever the text says, this call
     * can change nothing. Refused when the daily token limit is reached; the usage is logged.
     *
     * @param {string} systemPrompt instructions
     * @param {string} text the request
     * @param {number} maxTokens answer limit
     * @returns {Promise<{ text: string, model: string, cost?: number }>} answer
     */
    async completeWithoutTools(systemPrompt, text, maxTokens) {
        if (!this.models || !this.model) {
            throw new Error('The model is not ready yet');
        }
        if (this.limits?.reached()) {
            throw new Error('The daily token limit of pi-agent is reached: no review today');
        }
        const model = this.models.getModel(this.model.provider, this.model.modelId);
        if (!model) {
            throw new Error(`Unknown model ${this.model.provider}/${this.model.modelId}`);
        }
        const answer = await this.models.completeSimple(
            model,
            { systemPrompt, messages: [{ role: 'user', content: text, timestamp: Date.now() }] },
            { maxTokens, signal: AbortSignal.timeout(120_000) },
        );
        if (answer.stopReason === 'error' || answer.stopReason === 'aborted') {
            throw new Error(answer.errorMessage || 'The model returned an error');
        }
        const usage = answer.usage;
        const cost = Number(usage?.cost?.total);
        this.log.info(
            `Security review by ${this.model.provider}/${this.model.modelId}: ${usage?.input ?? '?'} tokens in, ${usage?.output ?? '?'} out${Number.isFinite(cost) ? `, cost $${cost.toFixed(5)}` : ''}`,
        );
        return {
            text: (Array.isArray(answer.content) ? answer.content : [])
                .filter(p => p.type === 'text')
                .map(p => p.text)
                .join('\n')
                .trim(),
            model: `${this.model.provider}/${this.model.modelId}`,
            ...(Number.isFinite(cost) ? { cost: Math.round(cost * 1e5) / 1e5 } : {}),
        };
    }

    /**
     * The conversations of the chats; an unreadable state must not keep the instance from starting.
     *
     * @param {unknown} value state telegram.chats
     * @returns {Record<string, string>} chat key -> conversation id
     */
    parseChats(value) {
        try {
            return Object(value ? JSON.parse(String(value)) : {});
        } catch (e) {
            this.log.warn(
                `The state telegram.chats is not readable (${e.message}): every chat starts a new conversation`,
            );
            return {};
        }
    }

    /** Listen to the configured messenger instances, if any. */
    async startMessengers() {
        this.channels = new Map();
        const speech = speechSettings(this.config);
        for (const channel of channelsFromConfig(this.config)) {
            const driver = this.drivers[messengerType(channel.instance)];
            if (driver) {
                this.channels.set(channel.instance, {
                    ...channel,
                    driver,
                    voiceOn: Boolean(channel.voice && speech.service && driver.voiceMessages),
                    photosOn: Boolean(channel.photos && driver.photoMessages),
                });
            } else {
                this.log.warn(
                    `Messenger ${channel.instance} ignored: only ${MESSENGER_ADAPTERS.join(' and ')} are supported`,
                );
            }
        }
        // the chats of the admin tab live in the same map, so it is read even without a messenger
        const stored = await this.getStateAsync('telegram.chats');
        const { chats, changed } = migrateChats(this.parseChats(stored?.val), this.firstChannel());
        this.chats = chats;
        if (changed) {
            await this.setStateAsync('telegram.chats', { val: JSON.stringify(this.chats), ack: true });
        }
        // Chats keep their own conversation; a model change in the settings reaches them too, also the conversations
        // of sendTo callers (their instructions come with the next request), before cut-off requests are sent again.
        for (const [key, id] of Object.entries(this.chats)) {
            const instructions = this.instructionsOf(parseChatKey(key, this.firstChannel()).instance);
            const conversation = await this.harness.conversation(id, this.context);
            await conversation?.configure(
                instructions ? { model: this.model, instructions } : { model: this.model },
                this.context,
            );
        }
        for (const { instance, allowed, prefix, voiceOn, photosOn, driver } of this.channels.values()) {
            if (allowed.size === 0) {
                this.log.warn(`${driver.label} ${instance}: no user is allowed, every message is ignored.`);
            }
            await this.subscribeForeignStatesAsync(`${instance}.communicate.request`);
            this.log.info(
                `${driver.label}: listening on ${instance} for ${allowed.size} allowed user(s)${prefix ? `, prefix "${prefix}"` : ''}`,
            );
            await this.warnOfSecondAnswer(instance, driver.label);
            // the messenger adapter saves voice messages and photos and writes their path to communicate.pathFile
            if (voiceOn || photosOn) {
                await this.subscribeForeignStatesAsync(`${instance}.communicate.pathFile`);
            }
            if (voiceOn) {
                this.log.info(
                    `${driver.label}: voice messages on ${instance} are recognized by ${speech.service === 'openrouter' ? 'OpenRouter' : speech.baseUrl} (${speech.model || 'no model'})`,
                );
            }
            if (photosOn) {
                this.log.info(`${driver.label}: photos on ${instance} go to the model`);
                await this.checkPhotoSettings(instance, driver);
            }
        }
    }

    /**
     * Hints for photos: the telegram adapter saves photos only with "Save files", tells a caption of a photo (sent
     * before the photo) only with "Remember raw request data", and keeps photos until "Delete received files after (days)"
     * (6.3.0) is set. The max adapter always saves them and removes old ones itself.
     *
     * @param {string} instance messenger instance
     * @param {{ label: string, photoSettings?: boolean }} driver messenger driver
     */
    async checkPhotoSettings(instance, driver) {
        if (!driver.photoSettings) {
            return;
        }
        let native;
        try {
            native = (await this.getForeignObjectAsync(`system.adapter.${instance}`))?.native;
        } catch {
            return; // only a hint
        }
        if (!native) {
            return;
        }
        if (!native.saveFiles) {
            this.log.warn(
                `${driver.label} ${instance} does not save received files ("Save files" in its settings is off): photos do not reach the agent`,
            );
        } else if (!native.storeRawRequest) {
            this.log.warn(
                `${driver.label} ${instance} does not store raw requests ("Remember raw request data" on the tab Messages of its settings is off): a photo and its caption get two separate answers`,
            );
        } else if (!(Number(native.deleteFilesAfterDays) > 0)) {
            this.log.info(
                `${driver.label} ${instance} keeps received photos for ever; "Delete received files after (days)" (telegram 6.3.0+) removes old ones`,
            );
        }
    }

    /**
     * The telegram adapter can hand messages to text2command or, since 6.1.0, to an assistant instance, voice
     * messages included. That instance then answers in the chat too: every message gets two answers.
     *
     * @param {string} instance messenger instance
     * @param {string} label name of the messenger
     */
    async warnOfSecondAnswer(instance, label) {
        let native;
        try {
            native = (await this.getForeignObjectAsync(`system.adapter.${instance}`))?.native;
        } catch {
            return; // only a hint, the chat works without it
        }
        const fields = { assistantInstance: 'assistant instance', text2command: 'text2command' };
        for (const [key, name] of Object.entries(fields)) {
            const target = native?.[key];
            if (typeof target === 'string' && target.trim()) {
                this.log.warn(
                    `${label} ${instance} also hands messages to ${target.trim()} ("${name}" in its settings): both answer, every message gets two answers. Clear that field if the agent alone should answer.`,
                );
            }
        }
    }

    /**
     * The speech settings with the key resolved. OpenRouter without a key of its own takes the key of the agent when
     * the agent talks to OpenRouter, else the OpenRouter credential of the system-wide AI settings of admin.
     *
     * @param {{ speechService?: unknown, speechBaseUrl?: unknown, speechModel?: unknown, speechApiKey?: unknown, speechLanguage?: unknown }} config native configuration or unsaved form values
     * @returns {Promise<ReturnType<typeof speechSettings>>} settings
     */
    async speechSettingsOf(config) {
        const settings = speechSettings(config);
        if (settings.service !== 'openrouter' || settings.apiKey) {
            return settings;
        }
        if (this.config.provider === 'openrouter' && !usesSystemAi(this.config)) {
            settings.apiKey = await resolveApiKey(this, this.config);
        } else {
            const system = systemAiForm((await readSystemAi(this))?.native);
            if (system?.provider === 'openrouter') {
                settings.apiKey = await resolveApiKey(this, system);
            }
        }
        if (!settings.apiKey) {
            throw new Error(
                'no OpenRouter key: enter one under "Speech recognition", or set up OpenRouter in the system settings of admin (tab "AI")',
            );
        }
        return settings;
    }

    /**
     * A voice message the telegram adapter saved: check the sender, recognize the speech, show the text in the chat
     * and answer it like a written message (the prefix does not apply, it cannot be spoken).
     *
     * @param {string} instance messenger instance
     * @param {ioBroker.State | null | undefined} state value of <instance>.communicate.pathFile
     */
    async onVoiceMessage(instance, state) {
        const filePath = String(state?.val || '');
        // pathFile also names documents, videos and audio files when the telegram adapter saves those
        if (!this.channels.get(instance)?.voiceOn || !/[\\/]voice[\\/][^\\/]+$/.test(filePath)) {
            return;
        }
        const { allowed, driver } = this.channels.get(instance);
        const request = await driver.readRequest(instance, '');
        const { chatId, messageId } = request;
        if (!chatId || !this.senderAllowed(instance, driver, allowed, request)) {
            return;
        }
        let text;
        try {
            const audio = await this.readReceivedFile(instance, filePath, 'voice');
            const started = Date.now();
            const settings = await this.speechSettingsOf(this.config);
            // the language the chat chose with "ru", "de", ..., else the one of the settings, else the one of the
            // system: a model like Canary turns speech in an unexpected language into a translation or into nothing
            settings.language =
                this.voiceLanguages?.get(instance, chatId) ||
                settings.language ||
                (await this.systemLanguage()).toLowerCase().split(/[-_]/)[0];
            text = await transcribe(settings, audio, path.basename(filePath), this.fetch);
            this.log.info(
                `${driver.label} ${instance}: voice message (${Math.round(audio.length / 1024)} KB) recognized in ${((Date.now() - started) / 1000).toFixed(1)} s${settings.language ? ` (${settings.language})` : ''}`,
            );
        } catch (e) {
            this.log.warn(`${driver.label} ${instance}: speech recognition failed: ${e.message}`);
            driver.send(instance, chatId, `🎤 Speech recognition failed: ${e.message}`);
            return;
        }
        if (!text) {
            driver.send(instance, chatId, '🎤 (nothing recognized)');
            return;
        }
        driver.send(instance, chatId, `🎤 «${text}»`);
        const requestId =
            messageId !== null && messageId !== undefined
                ? telegramRequestId(instance, chatId, messageId)
                : requestIdFor(crypto, state.ts, filePath);
        await this.process({ requestId, content: `🎤 ${text}`, target: { kind: 'chat', instance, chatId } });
    }

    /**
     * A photo was saved: check the sender and gather it with the other photos and the caption of the message.
     *
     * @param {string} instance messenger instance
     * @param {ioBroker.State | null | undefined} state value of <instance>.communicate.pathFile
     */
    async onPhoto(instance, state) {
        const channel = this.channels.get(instance);
        if (!channel?.photosOn) {
            return;
        }
        const { allowed, driver } = channel;
        const request = await driver.readRequest(instance, '');
        if (!request.chatId || !this.senderAllowed(instance, driver, allowed, request)) {
            return;
        }
        this.photos.addPhoto(instance, request.chatId, request.messageId, String(state?.val || ''));
    }

    /**
     * The photos of a message (or album) are complete: one question with the largest size of each photo and the
     * caption. A picture goes to the model only with this question (lib/pictures.js).
     *
     * @param {{ instance: string, chatId: string, messageId: unknown, files: string[], text: string, waited: boolean }} message gathered photos
     */
    async onPhotoMessage(message) {
        const { instance, chatId, messageId, files, text, waited } = message;
        const driver = this.channels.get(instance)?.driver;
        if (!driver) {
            return;
        }
        if (waited) {
            this.log.warn(
                `${driver.label} ${instance}: the photos of a message did not arrive, only its caption is answered (is "Save files" on?)`,
            );
        }
        const raw = [];
        for (const file of largestPhotos(files)) {
            try {
                raw.push({ data: (await this.readReceivedFile(instance, file, 'photo')).toString('base64') });
            } catch (e) {
                this.log.warn(`${driver.label} ${instance}: photo ${file} cannot be read: ${e.message}`);
            }
        }
        const { images, dropped } = askImages(raw);
        if (dropped.length) {
            this.log.warn(`${driver.label} ${instance}: ${dropped.join('; ')}, not sent to the model`);
        }
        if (!images.length && !text) {
            if (files.length) {
                driver.send(instance, chatId, '📷 The photo could not be read.');
            }
            return;
        }
        if (images.length) {
            this.log.info(
                `${driver.label} ${instance}: ${images.length} photo(s)${text ? ' with a question' : ''} go to the model`,
            );
        }
        const content = images.length ? [...(text ? [{ type: 'text', text }] : []), ...images] : text;
        const requestId =
            messageId !== null && messageId !== undefined
                ? telegramRequestId(instance, chatId, messageId)
                : requestIdFor(crypto, Date.now(), files[0] || text);
        await this.process({ requestId, content, target: { kind: 'chat', instance, chatId } });
    }

    /**
     * A file the messenger adapter received. It names a path in its data folder; with "save files to ioBroker" the
     * telegram adapter keeps the file in its file storage instead, under the same name below the folder.
     *
     * @param {string} instance messenger instance
     * @param {string} filePath value of communicate.pathFile
     * @param {string} folder "voice" or "photo"
     * @returns {Promise<Buffer>} the file
     */
    async readReceivedFile(instance, filePath, folder) {
        try {
            return await fs.promises.readFile(filePath);
        } catch (e) {
            if (e.code !== 'ENOENT') {
                throw e;
            }
        }
        const name = filePath.split(/[\\/]/).pop();
        const { file } = await this.readFileAsync(instance, `${folder}/${name}`);
        return Buffer.isBuffer(file) ? file : Buffer.from(file);
    }

    /**
     * Whether the sender of a messenger message may talk to the agent; a refused one is logged.
     *
     * @param {string} instance messenger instance
     * @param {{ label: string }} driver messenger driver
     * @param {Set<string>} allowed allowed users of the instance
     * @param {{ name?: string, sender: { userId?: unknown, userName?: unknown, firstName?: unknown, known?: boolean } }} request the message
     * @returns {boolean} true when allowed
     */
    senderAllowed(instance, driver, allowed, request) {
        const { sender, name } = request;
        if (isAllowedUser(sender, allowed)) {
            return true;
        }
        const who = [sender.firstName, sender.userName].filter(Boolean).join(' / ') || name || '?';
        this.log.warn(
            `${driver.label} message on ${instance} from ${who} (${sender.userId ?? '?'}) ignored: user not allowed`,
        );
        return false;
    }

    /**
     * @param {string} instance messenger instance, or "admin" for the chat of the admin tab
     * @returns {string | undefined} instructions of its conversations; undefined for an instance that is off
     */
    instructionsOf(instance) {
        return instance === ADMIN ? ADMIN_INSTRUCTIONS : this.channels.get(instance)?.driver.instructions;
    }

    /** @returns {string} first configured messenger instance, or "" (the one of chats stored by 0.0.5) */
    firstChannel() {
        return this.channels.keys().next().value || '';
    }

    /**
     * Conversation of a request: one per messenger chat (per instance), per user of the admin tab and per
     * conversation a sendTo caller names, the root conversation for everything else.
     *
     * @param {{ kind: string, instance?: string, chatId?: string, instructions?: string }} target where the answer goes
     * @returns {Promise<object>} conversation handle
     */
    async conversationFor(target) {
        if (target.kind === 'job') {
            const job = this.jobs.get(target.chatId);
            const conversation = job ? await this.harness.conversation(job.conversationId, this.context) : undefined;
            if (!conversation) {
                throw new Error(`Job ${target.chatId} no longer exists`);
            }
            return conversation;
        }
        const key = this.chatKeyOf(target);
        if (!key) {
            return this.root;
        }
        const instance = target.kind === 'admin' ? ADMIN : target.instance;
        // a sendTo caller brings the instructions of its conversation along (e.g. "short, spoken answers", a list of the devices)
        const instructions =
            target.kind === 'sendTo' ? target.instructions || undefined : this.instructionsOf(instance);
        const known = this.chats[key];
        if (known) {
            const conversation = await this.harness.conversation(known, this.context);
            if (conversation) {
                if (target.kind === 'sendTo' && instructions && this.callerInstructions.get(key) !== instructions) {
                    await conversation.configure({ model: this.model, instructions }, this.context);
                    this.callerInstructions.set(key, instructions);
                }
                return conversation;
            }
        }
        const created = await this.harness.createConversation(
            { ownership: { kind: 'ownerless' }, agent: { model: this.model, instructions } },
            this.context,
        );
        if (target.kind === 'sendTo' && instructions) {
            this.callerInstructions.set(key, instructions);
        }
        this.chats[key] = created.id;
        // chats run in parallel; chained writes always store the newest map
        this.chatsWrite = (this.chatsWrite || Promise.resolve())
            .then(async () => {
                await this.setStateAsync('telegram.chats', { val: JSON.stringify(this.chats), ack: true });
            })
            .catch(e => {
                this.log.warn(`Messenger chats could not be saved: ${e.message}`);
            });
        await this.chatsWrite;
        this.log.info(`New conversation for chat ${target.chatId} on ${instance}`);
        return created;
    }

    /**
     * Key of a target in telegram.chats (also the key of its queue).
     *
     * @param {{ kind: string, instance?: string, chatId?: string }} target where the answer goes
     * @returns {string} "<instance>/<chat id>", "admin/<user>", "sendTo:<caller>/<conversation>", or "" for the root conversation
     */
    chatKeyOf(target) {
        if (target.kind === 'admin') {
            return chatKey(ADMIN, target.chatId);
        }
        if (target.kind === 'sendTo') {
            // a sendTo request without a conversation of its own goes to the root conversation, as up to 0.3.0
            return target.instance && target.chatId ? chatKey(target.instance, target.chatId) : '';
        }
        if (target.kind === 'job') {
            return chatKey('job', target.chatId);
        }
        return target.kind === 'chat' ? chatKey(target.instance, target.chatId) : '';
    }

    /**
     * The chat starts anew: its next request gets a new conversation. The old one is deleted from the store at the
     * next start (lib/purge.js). Used by "New conversation" of the admin chat and by a question on its own (`once`).
     *
     * @param {string} key key in telegram.chats, e.g. "sendTo:assistant.0/admin-mio-summary"
     */
    async forgetConversation(key) {
        const old = this.chats[key];
        if (old === undefined) {
            return;
        }
        queuePurge(utils.getAbsoluteInstanceDataDir(this), old);
        delete this.chats[key];
        this.callerInstructions.delete(key);
        this.contextTokens.delete(String(old));
        // chats run in parallel; chained writes always store the newest map
        this.chatsWrite = (this.chatsWrite || Promise.resolve())
            .then(async () => {
                await this.setStateAsync('telegram.chats', { val: JSON.stringify(this.chats), ack: true });
            })
            .catch(e => {
                this.log.warn(`Messenger chats could not be saved: ${e.message}`);
            });
        await this.chatsWrite;
    }

    /**
     * @param {unknown} conversationId conversation id
     * @returns {string | undefined} its key in telegram.chats, e.g. "sendTo:assistant.0/kitchen"
     */
    keyOfConversation(conversationId) {
        return Object.keys(this.chats).find(k => String(this.chats[k]) === String(conversationId));
    }

    /** @returns {Promise<string>} language of the ioBroker system, e.g. "de" */
    async systemLanguage() {
        const system = await this.getForeignObjectAsync('system.config').catch(() => null);
        return String(system?.common?.language || 'en');
    }

    /**
     * Ask the caller of a sendTo conversation by text (setting "textConfirmation"): the question is the answer of
     * its waiting "ask", its next "ask" decides.
     *
     * @param {string} key conversation key
     * @param {{ id: string, val: unknown, action?: string }} request what to confirm
     * @returns {Promise<string>} "yes", "no", "timeout", or "unavailable" when the caller does not wait for an answer
     */
    async requestTextConfirmation(key, { id, val, action }) {
        // the language of the caller first: ioBroker.assistant names the one its satellites listen in
        const language = this.callerLanguages.get(key) || (await this.systemLanguage());
        let what = id;
        if (String(action).startsWith('script')) {
            what = scriptName(id);
        } else if (!action) {
            // a state is spoken by its name, if it has one
            const name = (await this.getForeignObjectAsync(id).catch(() => null))?.common?.name;
            what = String(
                (name && typeof name === 'object' ? name[language] || name[languageOf(language)] || name.en : name) ||
                    id,
            );
        }
        const answer = await this.textConfirmations.request(key, confirmationQuestion(language, { what, val, action }));
        if (answer !== 'unavailable') {
            this.log.info(`Confirmation by text for ${id} in ${key}: ${answer}`);
        }
        return answer;
    }

    /**
     * ioBroker user of the admin tab whose conversation this is.
     *
     * @param {unknown} conversationId conversation id
     * @returns {string | undefined} user
     */
    adminUserOf(conversationId) {
        const key = Object.keys(this.chats).find(k => String(this.chats[k]) === String(conversationId));
        const chat = key ? parseChatKey(key, '') : undefined;
        return chat?.instance === ADMIN ? chat.chatId : undefined;
    }

    /**
     * Messenger chat of a conversation, if the conversation belongs to one on a configured instance.
     *
     * @param {unknown} conversationId conversation id
     * @returns {{ instance: string, chatId: string } | undefined} instance and chat
     */
    chatOf(conversationId) {
        const key = Object.keys(this.chats).find(k => String(this.chats[k]) === String(conversationId));
        if (!key) {
            return undefined;
        }
        const chat = parseChatKey(key, this.firstChannel());
        return this.channels.has(chat.instance) ? chat : undefined;
    }

    /**
     * Ask the user in the chat of the conversation whether a write (or the restart of an instance) may happen.
     *
     * @param {{ conversationId: unknown, id: string, val: unknown, action?: string }} request the write to confirm;
     *     with action "restart", id is the instance to restart
     * @returns {Promise<string>} "yes", "no", "timeout" or "unavailable" (no messenger chat for this conversation)
     */
    async requestConfirmation({ conversationId, id, val, action }) {
        const job = this.jobs.byConversation(conversationId);
        if (job) {
            return this.confirmForJob(job, { id, val, action });
        }
        const user = this.adminUserOf(conversationId);
        if (user) {
            return this.adminChat.confirm(user, id, val, action);
        }
        const key = this.keyOfConversation(conversationId);
        // scripts are confirmed by voice only with their own setting: the code cannot be read out
        const byText =
            this.config.textConfirmation === true &&
            (!String(action).startsWith('script') || this.config.scriptVoice === true);
        if (key?.startsWith('sendTo:') && byText) {
            const answer = await this.requestTextConfirmation(key, { id, val, action });
            if (answer !== 'unavailable') {
                return answer;
            }
        }
        const chat = this.chatOf(conversationId);
        if (!chat) {
            this.log.warn(`Confirmation for ${id} needed, but the request did not come from a messenger chat`);
            return 'unavailable';
        }
        try {
            return await this.channels.get(chat.instance).driver.confirm(chat.instance, chat.chatId, id, val, action);
        } catch (e) {
            this.log.warn(`No answer to the confirmation for ${id}: ${e.message}`);
            return 'timeout';
        }
    }

    /**
     * Whether the answers of a conversation are spoken: its sendTo caller sends `language` (ioBroker.assistant).
     *
     * @param {unknown} conversationId conversation id
     * @returns {boolean} true for a conversation of a caller that speaks the answers
     */
    speaksAnswers(conversationId) {
        const key = this.keyOfConversation(conversationId);
        return Boolean(key && this.callerLanguages.get(key));
    }

    /**
     * The voice satellite a conversation was last asked on, with its language.
     *
     * @param {unknown} conversationId conversation id
     * @returns {{ instance: string, satellite: string, tts: string, language?: string } | undefined} satellite
     */
    voiceOf(conversationId) {
        const key = this.keyOfConversation(conversationId);
        const voice = key ? this.callerVoices.get(key) : undefined;
        if (!voice) {
            return undefined;
        }
        const language = this.callerLanguages.get(key);
        return language ? { ...voice, language } : { ...voice };
    }

    /**
     * Set a timer with a text on a voice satellite (ioBroker.assistant 1.4.9+, sendTo "setTimer"): it counts down on
     * the device, rings, and the text is spoken.
     *
     * @param {{ instance: string, satellite: string, language?: string }} voice the satellite
     * @param {number} seconds from now
     * @param {string} text what to remind of
     * @returns {Promise<{ id?: unknown, fireAt?: unknown } | undefined>} the timer, undefined when the assistant
     *     cannot set one (older version, unknown satellite, no answer)
     */
    async satelliteTimer(voice, seconds, text) {
        if (!voice.satellite) {
            return undefined;
        }
        const word = REMINDER_WORD[languageOf(voice.language || (await this.systemLanguage()))] || REMINDER_WORD.en;
        try {
            const result = await this.sendToAsync(
                voice.instance,
                'setTimer',
                { satellite: voice.satellite, seconds: Math.round(seconds), name: text, announce: `${word}: ${text}` },
                { timeout: 5000 },
            );
            const answer = Object(result);
            if (answer.ok) {
                return { id: answer.id, fireAt: answer.fireAt };
            }
            this.log.info(
                `${voice.instance} set no timer on ${voice.satellite} (${JSON.stringify(result)?.slice(0, 200)}): the reminder is spoken when due`,
            );
        } catch (e) {
            this.log.info(
                `${voice.instance} set no timer on ${voice.satellite} (${e.message}): the reminder is spoken when due`,
            );
        }
        return undefined;
    }

    /**
     * A reminder is due: send it to the messenger chat of its conversation, speak it on the voice satellite it was
     * asked on, or write it to chat.answer.
     *
     * @param {unknown} conversationId conversation that set the reminder
     * @param {string} text reminder text
     * @param {{ tts: string, language?: string }} [voice] the satellite it was asked on (kept with the reminder)
     * @param {string[]} [targets] where it goes instead of its conversation (remind_me with notify, see jobTargets)
     */
    async deliverReminder(conversationId, text, voice, targets) {
        if (Array.isArray(targets) && targets.length) {
            const word =
                REMINDER_WORD[languageOf(voice?.language || (await this.systemLanguage()))] || REMINDER_WORD.en;
            const plain = String(text).replace(/^⏰\s*/, '');
            this.log.info(`Reminder due, sent to ${targets.join(', ')}`);
            for (const key of targets) {
                try {
                    await this.sendToTarget(key, `⏰ ${plain}`, `${word}: ${plain}`, 'Reminder');
                } catch (e) {
                    this.log.warn(`Reminder: message to ${key} failed: ${e.message}`);
                }
            }
            return;
        }
        const job = this.jobs.byConversation(conversationId);
        if (job) {
            this.log.info(`Reminder due for job ${job.id}`);
            await this.sendToJob(job, `⏰ ${text}`);
            return;
        }
        const user = this.adminUserOf(conversationId);
        if (user) {
            this.log.info(`Reminder due for the admin chat of ${user}`);
            this.adminChat.addNotice(user, `⏰ ${text}`);
            return;
        }
        const satellite = voice?.tts ? voice : this.voiceOf(conversationId);
        if (satellite?.tts) {
            const word =
                REMINDER_WORD[languageOf(satellite.language || (await this.systemLanguage()))] || REMINDER_WORD.en;
            const spoken = `${word}: ${String(text).replace(/^⏰\s*/, '')}`;
            if (this.config.dryRun) {
                this.log.info(`Reminder due: simulation mode, not spoken on ${satellite.tts}: ${spoken}`);
            } else {
                this.log.info(`Reminder due, spoken on ${satellite.tts}`);
                await this.setForeignStateAsync(satellite.tts, { val: spoken, ack: false });
            }
            return;
        }
        const chat = this.chatOf(conversationId);
        const target = chat ? { kind: 'chat', ...chat } : { kind: 'state' };
        this.log.info(`Reminder due${chat ? ` for chat ${chat.chatId} on ${chat.instance}` : ''}`);
        await this.deliver(target, `⏰ ${text}`);
    }

    /**
     * The instructions of a job's conversation: its task and how it answers.
     *
     * @param {{ id: string, name: string, task: string, notify?: string[] }} job the job
     * @returns {string} instructions
     */
    jobInstructions(job) {
        const voice = voiceStatesOf(job);
        return [
            `You are the background job "${job.name}" (id ${job.id}) of the ioBroker agent. The user gave you this task:`,
            job.task,
            'You are woken up when one of your triggers fires; the message tells which one and when. Read the states you need with the tools, then decide.',
            `Your answer is sent to the user as a message (messenger, admin chat or spoken by a voice assistant): short and plain, in the language of the task. When nothing needs to be told (e.g. a false alarm, or the task says to stay quiet in this case), answer exactly ${SILENT} and nothing else.`,
            // A task often names the state it should be spoken on ("say it on assistant.0.….tts"): the model then wrote
            // it there itself, a write of a job needs a confirmation nobody can give, and the report began with "could
            // not say it by voice" - while the answer itself was spoken there.
            voice.length
                ? `The adapter speaks your answer on ${voice.join(', ')} itself: never write the text there with set_state, just answer with it.`
                : '',
            'Every action (set_state, schedule_set_state, send_to, restart_instance, update_adapter, scripts) is asked to the user with yes/no first, except writing states the user released for jobs in the settings, so do only what the task asks for. A refused or unanswered question is not repeated at the next wake-up unless the situation changed.',
            `When the task is complete (e.g. something that should be told once has happened), call stop_job with id ${job.id}. You cannot create jobs.`,
            this.recorderInstance
                ? 'For a report about the night, the last day or the last week, house_events and house_anomalies tell what happened in the house (who switched what, unusual things), house_snapshot how it was at a moment, and usual_value whether a value is usual for this hour of the week. Use them instead of reading many states one by one.'
                : '',
            `Your conversation starts anew every ${CONVERSATION_DAYS} days: do not rely on what you wrote at earlier wake-ups beyond that.`,
        ]
            .filter(Boolean)
            .join('\n');
    }

    /** Load the jobs, bring their conversations to the current model, start their triggers. */
    async startJobs() {
        await this.jobs.load();
        for (const job of this.jobs.list()) {
            const conversation = await this.harness.conversation(job.conversationId, this.context);
            await conversation?.configure({ model: this.model, instructions: this.jobInstructions(job) }, this.context);
        }
        if (this.jobs.list().length) {
            this.log.info(`${this.jobs.list().length} background job(s) running`);
        }
    }

    /**
     * The state a voice assistant speaks a text from: the satellite of a sendTo conversation of ioBroker.assistant,
     * else all satellites of the first assistant instance.
     *
     * @param {string | undefined} ownerKey key of the conversation that creates the job
     * @returns {Promise<string>} state id, e.g. "assistant.0.satellites.kitchen.tts"
     */
    async voiceState(ownerKey) {
        const exists = async id => Boolean(await this.getForeignObjectAsync(id).catch(() => null));
        // the satellite the job was asked on (ioBroker.assistant 1.4.9+ names it in "ask")
        const asked = ownerKey ? this.callerVoices.get(ownerKey)?.tts : undefined;
        if (asked && (await exists(asked))) {
            return asked;
        }
        if (ownerKey?.startsWith('sendTo:')) {
            const { instance, chatId } = parseChatKey(ownerKey.slice('sendTo:'.length), '');
            for (const id of [`${instance}.satellites.${chatId}.tts`, `${instance}.tts.text`]) {
                if (await exists(id)) {
                    return id;
                }
            }
        }
        const view = await this.getObjectViewAsync('system', 'instance', {
            startkey: 'system.adapter.assistant.',
            endkey: 'system.adapter.assistant.香',
        });
        for (const { id } of view?.rows || []) {
            const tts = `${id.replace('system.adapter.', '')}.tts.text`;
            if (await exists(tts)) {
                return tts;
            }
        }
        throw new Error(
            'No voice assistant (adapter assistant with tts.text) was found: offer a messenger or the admin chat',
        );
    }

    /**
     * Where a reminder goes when remind_me names a channel ("voice", "messenger", "admin"): the same targets a job
     * gets for that word.
     *
     * @param {unknown} conversationId conversation that sets the reminder
     * @param {string} notify "here", "voice", "admin" or "messenger"
     * @returns {Promise<string[]>} keys as jobTargets gives them
     */
    async reminderTargets(conversationId, notify) {
        return this.jobTargets(this.keyOfConversation(conversationId), [String(notify).trim().toLowerCase()]);
    }

    /**
     * Where the messages of a new job go, from what the user chose.
     *
     * @param {string | undefined} ownerKey key of the conversation that creates the job, undefined for the root one
     * @param {string[]} wanted "here", "voice", "admin", "messenger"
     * @returns {Promise<string[]>} keys: chats of telegram.chats, "voice:<state>", or "state" for chat.answer
     */
    async jobTargets(ownerKey, wanted) {
        const isMessenger = key => !key.startsWith('sendTo:') && this.channels.has(parseChatKey(key, '').instance);
        const targets = [];
        for (const kind of wanted.length ? wanted : ['here']) {
            if (kind === 'voice' || (kind === 'here' && ownerKey?.startsWith('sendTo:'))) {
                const id = await this.voiceState(ownerKey);
                if (!isWriteAllowed(id, this.allowlist)) {
                    throw new Error(
                        `Speaking needs "Write allowed" for ${id} in the write permissions of pi-agent: tell the user, or offer a messenger or the admin chat`,
                    );
                }
                targets.push(`voice:${id}`);
            } else if (kind === 'here') {
                targets.push(ownerKey || 'state');
            } else if (kind === 'admin') {
                const admin = ownerKey?.startsWith(`${ADMIN}/`)
                    ? ownerKey
                    : Object.keys(this.chats).find(k => k.startsWith(`${ADMIN}/`)) ||
                      chatKey(ADMIN, 'system.user.admin');
                targets.push(admin);
            } else if (kind === 'messenger') {
                if (!this.channels.size) {
                    throw new Error(
                        'No messenger (Telegram, MAX, ...) is configured in pi-agent (table "Messengers" of its settings): tell the user, or offer the admin chat or this conversation',
                    );
                }
                if (ownerKey && isMessenger(ownerKey)) {
                    targets.push(ownerKey);
                    continue;
                }
                const chats = Object.keys(this.chats).filter(isMessenger);
                if (chats.length !== 1) {
                    throw new Error(
                        chats.length
                            ? `There are several messenger chats (${chats.join(', ')}): the user should ask for it in the messenger chat that should get the messages, or choose the admin chat`
                            : 'No messenger chat is known yet: the user writes to the bot once, or chooses the admin chat',
                    );
                }
                targets.push(chats[0]);
            } else {
                throw new Error(`Unknown target "${kind}": use here, voice, admin or messenger`);
            }
        }
        return [...new Set(targets)];
    }

    /**
     * Create a background job with a conversation of its own (tool create_job).
     *
     * @param {unknown} owner conversation that creates the job
     * @param {{ name: string, task: string, triggers: unknown[], days?: number, notify?: string[] }} request job
     * @returns {Promise<string>} what happened, for the model
     */
    async createJob(owner, request) {
        if (this.jobs.byConversation(owner)) {
            throw new Error('A background job cannot create jobs');
        }
        const checked = this.jobs.validate(request);
        for (const trigger of checked.triggers.filter(t => t.kind === 'state')) {
            const obj = await this.getForeignObjectAsync(trigger.stateId).catch(() => null);
            if (!obj || obj.type !== 'state') {
                throw new Error(`State ${trigger.stateId} does not exist`);
            }
        }
        const ownerKey = this.keyOfConversation(owner);
        const notify = await this.jobTargets(
            ownerKey,
            (Array.isArray(request.notify) ? request.notify : []).map(n => String(n).trim().toLowerCase()),
        );
        const task = String(request.task ?? '').trim();
        if (!task) {
            throw new Error('The job needs the task in the words of the user');
        }
        const created = await this.harness.createConversation(
            { ownership: { kind: 'ownerless' }, agent: { model: this.model } },
            this.context,
        );
        const job = await this.jobs.add({ ...checked, task, owner: String(owner), conversationId: created.id, notify });
        await created.configure({ model: this.model, instructions: this.jobInstructions(job) }, this.context);
        const confirmable = notify.some(k => k !== 'state' && !k.startsWith('voice:'));
        return JSON.stringify({
            created: this.jobs.row(job),
            note: [
                job.until
                    ? `Tell the user: the job "${job.name}" runs until ${formatLocal(job.until, this.timeZone)}, where its messages go, and that it can be stopped any time.`
                    : `Tell the user: the job "${job.name}" runs without an end until it is stopped (list_jobs, stop_job or the admin chat), and where its messages go.`,
                confirmable
                    ? 'Actions of the job are asked with yes/no in the messenger or admin chat it reports to.'
                    : 'The job reports only by voice (or chat.answer): it cannot ask to confirm actions, so it only tells and writes only states with "In jobs without confirmation" in the write permissions of the pi-agent settings. Mention that a messenger or the admin chat would allow actions with yes/no.',
            ].join(' '),
        });
    }

    /**
     * @param {unknown} caller conversation of the tool call
     * @param {unknown} id job id
     * @returns {object | undefined} the job, if the caller may act on it: any job, but a job only on itself
     */
    jobFor(caller, id) {
        const own = this.jobs.byConversation(caller);
        const job = this.jobs.get(id);
        return own && own !== job ? undefined : job;
    }

    /**
     * Stop a job (tool stop_job); its conversation is deleted at the next start.
     *
     * @param {unknown} caller conversation of the tool call
     * @param {unknown} id job id
     * @returns {Promise<string>} what happened, for the model
     */
    async stopJob(caller, id) {
        const job = this.jobFor(caller, id);
        if (!job) {
            return `There is no job ${id}${this.jobs.byConversation(caller) ? ' (a job can only stop itself)' : ''}.`;
        }
        await this.jobs.remove(job.id);
        queuePurge(utils.getAbsoluteInstanceDataDir(this), job.conversationId);
        if (String(caller) === job.conversationId) {
            this.endedJobs.set(job.id, job); // the job stopped itself: its last answer still goes out
        }
        return `Job ${job.id} "${job.name}" stopped.`;
    }

    /**
     * Resume a paused job (tool resume_job).
     *
     * @param {unknown} caller conversation of the tool call
     * @param {unknown} id job id
     * @returns {Promise<string>} what happened, for the model
     */
    async resumeJob(caller, id) {
        const job = this.jobFor(caller, id);
        if (!job) {
            return `There is no job ${id}.`;
        }
        if (!job.paused) {
            return `Job ${job.id} "${job.name}" is running, not paused.`;
        }
        await this.jobs.resume(job.id);
        return `Job ${job.id} "${job.name}" runs again; today it may wake up ${MAX_WAKES_PER_DAY} times.`;
    }

    /**
     * A trigger of a job fired: ask its conversation, the answer goes to the job's targets (see deliver).
     *
     * @param {{ id: string, name: string, task: string, conversationId: string, seq: number, wakes: number, until: number | null }} job the job
     * @param {string} reason what fired
     */
    async wakeJob(job, reason) {
        if (this.jobs.conversationExpired(job)) {
            await this.renewJobConversation(job);
        }
        const content = [
            `[Wake-up] Trigger: ${reason}.`,
            `Local time: ${formatLocal(Date.now(), this.timeZone)}.`,
            `Wake-up ${job.wakes} of at most ${MAX_WAKES_PER_DAY} today; ${job.until ? `the job runs until ${formatLocal(job.until, this.timeZone)}` : 'the job runs without an end'}.`,
        ].join(' ');
        // not awaited: the trigger must not wait for the model, and a question to confirm may take minutes
        this.background(
            this.process({
                requestId: `job:${job.id}:${job.seq}`,
                content,
                target: { kind: 'job', chatId: job.id },
            }),
        );
    }

    /**
     * Replace the conversation of a job that is older than CONVERSATION_DAYS (a report every morning for a year must
     * not send a year of history with every wake-up); the old one is deleted at the next start. When this fails, the
     * old conversation goes on.
     *
     * @param {{ id: string, name: string, task: string, conversationId: string }} job the job
     */
    async renewJobConversation(job) {
        const old = job.conversationId;
        try {
            const created = await this.harness.createConversation(
                { ownership: { kind: 'ownerless' }, agent: { model: this.model } },
                this.context,
            );
            await created.configure({ model: this.model, instructions: this.jobInstructions(job) }, this.context);
            await this.jobs.renewConversation(job, created.id);
            queuePurge(utils.getAbsoluteInstanceDataDir(this), old);
        } catch (e) {
            this.log.warn(`Job ${job.id}: no new conversation, the old one goes on: ${e.message}`);
        }
    }

    /**
     * Send a message of a job to all its targets.
     *
     * @param {{ id: string, name: string, notify: string[] }} job the job
     * @param {string} text message
     */
    async sendToJob(job, text) {
        const message = `🕵️ ${job.name}: ${text}`;
        for (const key of job.notify) {
            try {
                await this.sendToTarget(key, message, `${job.name}: ${text}`, `Job ${job.id}`);
            } catch (e) {
                this.log.warn(`Job ${job.id}: message to ${key} failed: ${e.message}`);
            }
        }
    }

    /**
     * Send a message to one target of jobTargets: chat.answer, a voice assistant, the admin chat or a messenger chat.
     *
     * @param {string} key "state", "voice:<state>" or a chat key of telegram.chats
     * @param {string} message text for chat.answer and the chats
     * @param {string} spoken text for the voice assistant
     * @param {string} who for the log, e.g. "Job j1" or "Reminder"
     */
    async sendToTarget(key, message, spoken, who) {
        if (key === 'state') {
            await this.setStateAsync('chat.answer', { val: message, ack: true });
        } else if (key.startsWith('voice:')) {
            const id = key.slice('voice:'.length);
            if (!isWriteAllowed(id, this.allowlist)) {
                this.log.warn(`${who}: not spoken, writing ${id} is no longer allowed`);
            } else if (this.config.dryRun) {
                this.log.info(`${who}: simulation mode, not spoken on ${id}: ${spoken}`);
            } else {
                await this.setForeignStateAsync(id, { val: spoken, ack: false });
            }
        } else {
            const chat = parseChatKey(key, '');
            if (chat.instance === ADMIN) {
                this.adminChat.addNotice(chat.chatId, message);
            } else if (this.channels.has(chat.instance)) {
                this.channels.get(chat.instance).driver.send(chat.instance, chat.chatId, message);
            } else {
                this.log.warn(`${who}: ${chat.instance} is not configured any more, message not sent`);
            }
        }
    }

    /**
     * Ask the user of a job to confirm an action: in the first messenger or admin chat the job reports to.
     *
     * @param {{ id: string, notify: string[] }} job the job
     * @param {{ id: string, val: unknown, action?: string }} request what to confirm
     * @returns {Promise<string>} "yes", "no", "timeout" or "unavailable"
     */
    async confirmForJob(job, { id, val, action }) {
        for (const key of job.notify.filter(k => k !== 'state' && !k.startsWith('voice:'))) {
            const chat = parseChatKey(key, '');
            if (chat.instance === ADMIN) {
                return this.adminChat.confirm(chat.chatId, id, val, action);
            }
            if (this.channels.has(chat.instance)) {
                try {
                    return await this.channels
                        .get(chat.instance)
                        .driver.confirm(chat.instance, chat.chatId, id, val, action);
                } catch (e) {
                    this.log.warn(`No answer to the confirmation for ${id}: ${e.message}`);
                    return 'timeout';
                }
            }
        }
        this.log.warn(
            `Job ${job.id}: confirmation for ${id} needed, but the job reports to no messenger or admin chat`,
        );
        return 'unavailable';
    }

    /**
     * The enabled instance of ioBroker.recorder with the lowest number ("recorder.0"), "" without one.
     *
     * @returns {Promise<string>} instance
     */
    async findRecorder() {
        try {
            const view = await this.getObjectViewAsync('system', 'instance', {
                startkey: 'system.adapter.recorder.',
                endkey: 'system.adapter.recorder.香',
            });
            const found = (view?.rows || [])
                .filter(row => row.value?.common?.enabled !== false)
                .map(row => row.id.slice('system.adapter.'.length))
                .filter(id => /^recorder\.\d+$/.test(id))
                .sort((a, b) => Number(a.split('.')[1]) - Number(b.split('.')[1]));
            return found[0] || '';
        } catch (e) {
            this.log.debug(`No recorder instance: ${e.message}`);
            return '';
        }
    }

    /**
     * The report about the habits of the people in the house (tool habits_report), sent straight to the chat of the
     * conversation: it describes their daily routine, so neither the model nor the log gets any of it.
     *
     * @param {unknown} conversationId conversation that asked
     * @param {string} language language of the question, e.g. "de"; without texts for it the one of the system
     */
    async habitsReport(conversationId, language) {
        const job = this.jobs.byConversation(conversationId);
        const targets = (job ? job.notify : [this.keyOfConversation(conversationId) || '']).filter(key => {
            const instance = /^(state|voice:|sendTo:|$)/.test(key) ? '' : parseChatKey(key, '').instance;
            return instance === ADMIN || this.channels.has(instance);
        });
        if (!targets.length) {
            throw new Error(
                'The report about habits is only sent to a messenger chat or the admin chat: the user should ask for it there',
            );
        }
        const result = await this.computeHabits();
        const systemLanguage = await this.systemLanguage();
        const used = hasHabitTexts(language) ? language : systemLanguage;
        const text = habitsText(result, used, this.timeZone);
        for (const key of targets) {
            await this.sendToTarget(key, text, text, 'Habits');
        }
        const chat = targets.find(key => this.channels.has(parseChatKey(key, '').instance));
        if (chat && !job) {
            // the suggestions go to the chat that asked last: a habit is told only where somebody wants to know it
            try {
                const dir = utils.getAbsoluteInstanceDataDir(this);
                writeSuggestions(dir, { ...readSuggestions(dir), chat, language: used });
            } catch (e) {
                this.log.warn(`Habits: the chat for suggestions was not saved: ${e.message}`);
            }
        }
    }

    /**
     * Read the last 30 days of the recorder and compute the habits; only the numbers go to the log.
     *
     * @returns {Promise<import('./lib/types').HabitsResult>} result of analyseHabits
     */
    async computeHabits() {
        if (this.habitsRunning) {
            throw new Error('A report about habits is being computed already');
        }
        this.habitsRunning = true;
        try {
            const system = (await this.getForeignObjectAsync('system.config').catch(() => null))?.common;
            const latitude = Number(system?.latitude || NaN);
            const longitude = Number(system?.longitude || NaN);
            const result = await analyseHabits({
                getEvents: message =>
                    this.sendToAsync(this.recorderInstance, 'getEvents', message, { timeout: HABITS_TIMEOUT_MS }),
                scriptSource: async id => String((await this.getForeignObjectAsync(id))?.common?.source || ''),
                adapterType: async name =>
                    String((await this.getForeignObjectAsync(`system.adapter.${name}`))?.common?.type || ''),
                zone: this.timeZone,
                place: Number.isFinite(latitude) && Number.isFinite(longitude) ? { latitude, longitude } : undefined,
                exclude: this.config.habitsExclude,
                // the recorder reads its database synchronously: leave it time for its own work
                pause: () => new Promise(resolve => this.setTimeout(() => resolve(undefined), HABITS_PAUSE_MS)),
            });
            const habits = result.habits.filter(h => !h.timer).length;
            this.log.info(
                `Habits: ${result.events} changes read, ${habits} habits and ${result.corrections.length} corrections found`,
            );
            return result;
        } finally {
            this.habitsRunning = false;
        }
    }

    /** Plan the next look for a suggestion (setting `habitsSuggest`), once a day in the early evening. */
    scheduleSuggestions() {
        this.clearTimeout(this.suggestTimer);
        this.suggestTimer = undefined;
        if (this.config.habitsEnabled !== true || this.config.habitsSuggest !== true || this.stopping) {
            return;
        }
        this.suggestTimer = this.setTimeout(
            () => {
                this.suggestTimer = undefined;
                this.background(this.suggestHabit().finally(() => this.scheduleSuggestions()));
            },
            parseLocalTime(SUGGEST_TIME, this.timeZone) - Date.now(),
        );
    }

    /** Send at most one suggestion from the habits, when one is due; the language model takes no part in it. */
    async suggestHabit() {
        if (this.stopping) {
            return;
        }
        const dir = utils.getAbsoluteInstanceDataDir(this);
        try {
            const state = readSuggestions(dir);
            const { instance, chatId } = parseChatKey(state.chat, '');
            const driver = this.channels.get(instance)?.driver;
            if (!this.recorderInstance || !driver) {
                this.log.info(
                    `Habits: no suggestion, ${this.recorderInstance ? 'ask "what are my habits?" in a messenger chat first: suggestions go to that chat' : 'no ioBroker.recorder is running'}`,
                );
                return;
            }
            if (!isSuggestionDue(state, perWeek(this.config.habitsPerWeek), Date.now())) {
                return;
            }
            const next = nextSuggestion(suggestionsOf(await this.computeHabits()), state, Date.now());
            if (this.stopping) {
                return;
            }
            // read again: somebody may have pressed a button of an older suggestion meanwhile
            const current = readSuggestions(dir);
            current.lastRun = Date.now();
            if (next) {
                const { text, buttons, yes } = suggestionMessage(next, state.language);
                const times = (current.sent[next.id]?.times || 0) + 1;
                current.sent[next.id] = { at: Date.now(), times, keys: next.keys, yes };
                driver.sendButtons(instance, chatId, text, buttons);
            }
            writeSuggestions(dir, current);
            this.log.info(`Habits: ${next ? 'one suggestion sent' : 'nothing new to suggest'}`);
        } catch (e) {
            this.log.warn(`Habits: no suggestion: ${e.message}`);
        }
    }

    /**
     * A button of a suggestion was pressed. The answer can be changed by pressing the other one.
     *
     * @param {string} instance messenger instance
     * @param {{ chatId: string, sender: { userId?: unknown } }} request request of the button
     * @param {{ id: string, answer: 'yes' | 'no' }} press the pressed button
     */
    async answerSuggestion(instance, request, { id, answer }) {
        const { driver } = this.channels.get(instance);
        driver.answerButton(instance, request, answer === 'yes' ? '👍' : '🚫');
        const dir = utils.getAbsoluteInstanceDataDir(this);
        const state = readSuggestions(dir);
        const entry = state.sent[id];
        if (!entry || state.chat !== chatKey(instance, request.chatId)) {
            return; // an outdated button
        }
        entry.answer = answer;
        writeSuggestions(dir, state);
        this.log.info(`Habits: a suggestion was ${answer === 'yes' ? 'welcome' : 'declined'}`);
        driver.send(instance, request.chatId, answer === 'yes' ? entry.yes : declinedText(state.language));
    }

    /** @returns {Promise<string>} configured history instance, else the system default, else "" */
    async historyInstance() {
        const configured = String(this.config.historyInstance || '').trim();
        if (configured) {
            return configured;
        }
        const system = await this.getForeignObjectAsync('system.config');
        return String(system?.common?.defaultHistory || '');
    }

    // ── Backups of the conversations (lib/backup.js, lib/remote-backup.js) ──────────────────────────────

    /**
     * A command of the tab "Backup".
     *
     * @param {string} command one of BACKUP_COMMANDS
     * @param {Record<string, unknown>} message jsonData of the admin page
     * @returns {Promise<object>} answer for the admin page: { result } / { error } or the options of a selection
     */
    async onBackupCommand(command, message) {
        switch (command) {
            case 'createBackup':
                return { result: await this.createBackup('manual') };
            case 'listBackups': {
                const backups = await this.listStoredBackups();
                return backups.length > 0
                    ? backups.map(b => ({ value: b.name, label: backupLabel(b.name, b.size, this.timeZone) }))
                    : [{ value: '', label: 'No backup in the storage folder' }];
            }
            case 'restoreBackup':
                return { result: await this.restoreBackup(String(message.file || '')) };
            case 'testRemoteBackup': {
                // an empty password field means the saved password, but only for the saved server
                const settings = settingsForConnectionTest(message, this.remoteSettings());
                const result = await testRemoteConnection(connectSsh2, settings, this.remoteTimers());
                const hint =
                    result.ok && !String(settings.hostKey || '').trim() && result.fingerprint
                        ? ` Fingerprint of the server (enter it to trust only this server): ${result.fingerprint}`
                        : '';
                return result.ok ? { result: `OK: ${result.message}.${hint}` } : { error: result.message };
            }
            case 'listRemoteBackups': {
                const settings = this.remoteSettings();
                if (!settings.enabled) {
                    return [{ value: '', label: 'Switch the copy to the external server on and save first' }];
                }
                const result = await listRemoteBackups(connectSsh2, settings, this.remoteTimers());
                if (!result.ok) {
                    return [{ value: '', label: `Error: ${result.message}` }];
                }
                return result.names.length > 0
                    ? result.names.map(name => ({ value: name, label: backupLabel(name, undefined, this.timeZone) }))
                    : [{ value: '', label: 'No backup on the server' }];
            }
            case 'restoreFromRemote':
                return { result: await this.restoreFromRemote(String(message.file || '')) };
            default:
                return { error: `Unknown command ${command}` };
        }
    }

    /** @returns {string} id of the mount point of the storage folder, `<namespace>.storage` */
    storageId() {
        return `${this.namespace}.storage`;
    }

    /** @returns {string} path of the conversation store */
    storeFile() {
        return path.join(utils.getAbsoluteInstanceDataDir(this), STORE_FILE);
    }

    /**
     * The backup files in the storage folder, newest first.
     *
     * @returns {Promise<Array<{ name: string, size: number }>>} backups (empty when the folder is missing)
     */
    async listStoredBackups() {
        let entries;
        try {
            entries = await this.readDirAsync(this.storageId(), BACKUP_DIR);
        } catch {
            return [];
        }
        const sizes = new Map(
            (entries || []).filter(e => !e.isDir).map(e => [e.file, Number(e.stats && e.stats.size) || 0]),
        );
        return sortBackupsNewestFirst([...sizes.keys()]).map(name => ({ name, size: Number(sizes.get(name)) }));
    }

    /**
     * Save a backup of the conversations in the storage folder and, when switched on, copy it to the SFTP server.
     *
     * @param {'manual' | 'auto' | 'prerestore' | 'prepurge' | 'preupgrade'} kind made by hand, automatic, or safety copy
     *     before a restore, a deletion or the first start with another Pi Durable version
     * @returns {Promise<string>} what was done, for the log and the admin page
     */
    async createBackup(kind) {
        const chatsState = await this.getStateAsync('telegram.chats');
        let chats = Object.create(null);
        try {
            chats = chatsState?.val ? JSON.parse(String(chatsState.val)) : {};
        } catch {
            // an unreadable map is not part of the backup
        }
        const { data, rawSize } = createSnapshot(this.storeFile(), {
            chats,
            memory: this.memory.list(),
            scripts: this.scriptHistory.all(),
        });
        // meta.user: ioBroker and BackItUp backups take the files of the mount point along
        await this.setForeignObjectNotExistsAsync(this.storageId(), {
            type: 'meta',
            common: { name: 'Pi Agent backups', type: 'meta.user' },
            native: {},
        });
        const now = Date.now();
        const name = backupName(kind, new Date(now));
        await this.writeFileAsync(this.storageId(), `${BACKUP_DIR}/${name}`, data);
        await this.setStateAsync('backup.last', { val: now, ack: true });
        await this.setStateAsync('backup.size', { val: data.length, ack: true });
        const kb = n => `${Math.max(1, Math.round(n / 1024))} kB`;
        let message = `Backup saved: ${this.storageId()}/${BACKUP_DIR}/${name} (${kb(data.length)}, ${kb(rawSize)} uncompressed)`;
        this.log.info(message);
        if (kind === 'auto') {
            await this.pruneStoredBackups();
        }
        if (kind === 'manual' || kind === 'auto') {
            const remote = await this.copyToRemote({ name, data });
            if (remote) {
                message += remote.ok
                    ? `; copied to the external server (${remote.remoteFile})`
                    : `; the copy to the external server FAILED: ${remote.message}`;
            }
        }
        return message;
    }

    /** Delete the oldest automatic backups in the storage folder beyond `backupKeep`. */
    async pruneStoredBackups() {
        const names = (await this.listStoredBackups()).map(b => b.name);
        await this.deleteStoredBackups(selectLocalBackupsToPrune(names, this.config.backupKeep), 'automatic backup');
    }

    /**
     * Delete all but the newest copies made before a library update. Runs at every start after the store was opened,
     * so the copies collected by earlier versions go too, without waiting for the next library update.
     */
    async pruneUpgradeBackups() {
        const names = (await this.listStoredBackups()).map(b => b.name);
        await this.deleteStoredBackups(selectUpgradeBackupsToPrune(names), 'backup from before a library update');
    }

    /**
     * Delete backups in the storage folder; a failure is logged and tried again the next time.
     *
     * @param {string[]} names file names
     * @param {string} what kind of the backups, for the log
     */
    async deleteStoredBackups(names, what) {
        for (const old of names) {
            try {
                await this.delFileAsync(this.storageId(), `${BACKUP_DIR}/${old}`);
                this.log.info(`Old ${what} deleted: ${old}`);
            } catch (e) {
                this.log.warn(`Cannot delete the old backup ${old}: ${e.message}`);
            }
        }
    }

    /**
     * Check a backup and restart the instance, which puts it in place before the store is opened (see onReady).
     * The current conversations are saved first as a safety copy.
     *
     * @param {Buffer} data content of the backup file
     * @param {string} name file name, for the messages
     * @returns {Promise<string>} what was done
     */
    async restoreFrom(data, name) {
        const { conversations, chats } = stageRestore(data, utils.getAbsoluteInstanceDataDir(this));
        let safety = '';
        try {
            safety = await this.createBackup('prerestore');
        } catch (e) {
            // no store yet (a new installation): nothing to keep
            this.log.debug(`No safety copy before the restore: ${e.message}`);
        }
        const message = `Backup ${name} (${conversations} conversation(s), ${chats} chat(s)) is restored at the restart of the instance${safety ? '; the current conversations were saved before' : ''}`;
        this.log.info(message);
        this.setTimeout(() => this.restart(), 1000);
        return message;
    }

    /**
     * Restore a backup of the storage folder.
     *
     * @param {string} name backup file name
     * @returns {Promise<string>} what was done
     */
    async restoreBackup(name) {
        if (!isBackupName(name)) {
            throw new Error('Choose a backup from the list');
        }
        const result = await this.readFileAsync(this.storageId(), `${BACKUP_DIR}/${name}`);
        const file = result && typeof result === 'object' && 'file' in result ? result.file : result;
        return this.restoreFrom(Buffer.isBuffer(file) ? file : Buffer.from(String(file ?? ''), 'binary'), name);
    }

    /**
     * Fetch a backup from the SFTP server into the storage folder and restore it.
     *
     * @param {string} name file name on the server
     * @returns {Promise<string>} what was done
     */
    async restoreFromRemote(name) {
        const settings = this.remoteSettings();
        if (!settings.enabled) {
            throw new Error('Switch the copy to the external server on and save first');
        }
        const fetched = await fetchRemoteBackup(connectSsh2, settings, name, this.remoteTimers());
        if (!fetched.ok || !fetched.data) {
            throw new Error(`Download from the external server failed: ${fetched.message}`);
        }
        await this.setForeignObjectNotExistsAsync(this.storageId(), {
            type: 'meta',
            common: { name: 'Pi Agent backups', type: 'meta.user' },
            native: {},
        });
        await this.writeFileAsync(this.storageId(), `${BACKUP_DIR}/${name}`, fetched.data);
        return this.restoreFrom(fetched.data, name);
    }

    /**
     * Timers for the SFTP copy, so a pending timeout ends with the instance.
     *
     * @returns {{ start: (callback: () => void, ms: number) => ioBroker.Timeout | undefined, stop: (handle: ioBroker.Timeout | undefined) => void }} timers
     */
    remoteTimers() {
        return {
            start: (callback, ms) => this.setTimeout(callback, ms),
            stop: handle => handle && this.clearTimeout(handle),
        };
    }

    /** @returns {object} the instance settings of the copy to the external server, for lib/remote-backup.js */
    remoteSettings() {
        return {
            enabled: this.config.remoteEnabled === true,
            host: this.config.remoteHost,
            port: Number(this.config.remotePort) || undefined,
            username: this.config.remoteUser,
            password: this.config.remotePassword,
            directory: this.config.remoteDirectory,
            hostKey: this.config.remoteHostKey,
            keep: Number(this.config.remoteKeep || 0),
        };
    }

    /**
     * Copy a backup to the external server, when that is switched on. The local backup is already safe at this
     * point: a failed copy is logged and shown in backup.remoteError. Copies run one after the other.
     *
     * @param {{ name: string, data: Buffer }} backup file name on the server and the bytes
     * @returns {Promise<{ ok: boolean, message: string, remoteFile?: string } | null>} the result, or null when the copy is switched off
     */
    copyToRemote(backup) {
        const settings = this.remoteSettings();
        if (!settings.enabled) {
            return Promise.resolve(null);
        }
        const run = async () => {
            const result = await copyBackupToRemote(connectSsh2, settings, backup, this.log, this.remoteTimers());
            if (result.ok) {
                this.log.info(`Backup copied to the external server: ${result.remoteFile}`);
                for (const old of result.deleted) {
                    this.log.info(`Old copy deleted on the external server: ${old}`);
                }
                for (const stale of result.partialsRemoved) {
                    this.log.info(`Interrupted upload removed on the external server: ${stale}`);
                }
                await this.setStateAsync('backup.lastRemote', { val: result.remoteFile || backup.name, ack: true });
                await this.setStateAsync('backup.remoteError', { val: '', ack: true });
            } else {
                this.log.error(`Copy to the external server failed: ${result.message}`);
                await this.setStateAsync('backup.remoteError', { val: result.message, ack: true });
            }
            return result;
        };
        const next = this.remoteQueue.then(run, run);
        this.remoteQueue = next.catch(() => undefined);
        return next;
    }

    /**
     * Plan the next automatic backup from `autoBackupInterval` and the time of the last backup (backup.last, so a
     * restart does not reset the clock). Off when the interval is 0.
     */
    async scheduleAutoBackup() {
        this.clearTimeout(this.backupTimer);
        this.backupTimer = undefined;
        const last = await this.getStateAsync('backup.last');
        const delay = autoBackupDelay(this.config.autoBackupInterval, last ? Number(last.val) : 0);
        if (delay === null || this.stopping) {
            return;
        }
        this.log.debug(`Next automatic backup in ${Math.round(delay / 60_000)} min`);
        this.backupTimer = this.setTimeout(() => this.background(this.runAutoBackup()), delay);
    }

    /**
     * Whether the security check is on at all (`securityEnabled`, on by default). Off: no tools, no daily check, no
     * watch of ports, connections and CPU.
     */
    securityOn() {
        return this.config.securityEnabled !== false;
    }

    /**
     * The findings of the last full security check for the page "Health" of admin; none when the check is off.
     *
     * @returns {Array<object>} findings in the form of admin (AdapterHealthFinding)
     */
    healthAnswer() {
        if (!this.securityOn()) {
            return [];
        }
        try {
            const dir = utils.getAbsoluteInstanceDataDir(this);
            const accepted = new Set(Object.keys(Object(readState(dir)?.accepted)));
            return healthFindings(readReport(dir), accepted);
        } catch (e) {
            this.log.debug(`Security check: no findings for the health page: ${e.message}`);
            return [];
        }
    }

    /** Plan the next daily security check at `securityTime` in the time zone of the house; off without `securityDaily`. */
    scheduleSecurityCheck() {
        this.clearTimeout(this.securityTimer);
        this.securityTimer = undefined;
        if (!this.securityOn() || this.config.securityDaily === false || this.stopping) {
            return;
        }
        const time = /^\d{1,2}:\d{2}$/.test(String(this.config.securityTime || '').trim())
            ? String(this.config.securityTime).trim()
            : '06:30';
        let at = parseLocalTime(time, this.timeZone);
        if (!Number.isFinite(at) || at <= Date.now()) {
            at = Date.now() + 24 * 60 * 60_000;
        }
        this.log.debug(`Next security check ${formatLocal(at, this.timeZone)}`);
        this.securityTimer = this.setTimeout(() => {
            this.securityTimer = undefined;
            this.background(this.runSecurityCheck('daily').finally(() => this.scheduleSecurityCheck()));
        }, at - Date.now());
    }

    /**
     * The automatic security check: the full check, then a message about the new findings (not the notes) to the
     * notification of ioBroker and to the messenger chats, as chosen in the settings. The first check tells the
     * counts once.
     *
     * @param {string} reason "daily" or "after install", for the log
     */
    async runSecurityCheck(reason) {
        if (this.stopping) {
            return;
        }
        let report;
        try {
            report = await this.security.run('full');
        } catch (e) {
            this.log.warn(`Security check (${reason}) failed: ${e.message}`);
            return;
        }
        const counts = Object.entries(report.counts)
            .map(([severity, n]) => `${n} ${severity}`)
            .join(', ');
        this.log.info(
            `Security check (${reason}): ${counts || 'no findings'}, ${report.newFindings} new, ${report.notChecked.length} not checked`,
        );
        const systemLanguage = String(await this.systemLanguage())
            .toLowerCase()
            .split(/[-_]/)[0];
        const text = notifyText(report, systemLanguage);
        if (!text || this.stopping) {
            return;
        }
        if (this.config.securityNotifyAdmin !== false) {
            try {
                await this.registerNotification('pi-agent', isAlert(report) ? 'securityIssues' : 'securityNotes', text);
            } catch (e) {
                this.log.warn(`Security check: the notification of ioBroker failed: ${e.message}`);
            }
        }
        if (this.config.securityNotifyMessenger !== false) {
            const chats = Object.keys(this.chats).filter(
                key => !key.startsWith('sendTo:') && this.channels.has(parseChatKey(key, '').instance),
            );
            for (const key of chats) {
                try {
                    const language =
                        this.config.securityChatLanguage === true ? await this.chatLanguage(key) : systemLanguage;
                    const chatText = hasTexts(language) ? notifyText(report, language) : text;
                    await this.sendToTarget(key, `🛡️ ${chatText}`, chatText, 'Security check');
                } catch (e) {
                    this.log.warn(`Security check: message to ${key} failed: ${e.message}`);
                }
            }
        }
    }

    /**
     * The language of a messenger chat for the messages of the security check: the one chosen with "ru", "de", … for
     * voice messages, else the one of its last messages; "" when neither tells.
     *
     * @param {string} key key in telegram.chats, e.g. "telegram.0/12345"
     * @returns {Promise<string>} language code or ""
     */
    async chatLanguage(key) {
        const { instance, chatId } = parseChatKey(key, '');
        const chosen = this.voiceLanguages?.get(instance, chatId);
        if (chosen) {
            return chosen;
        }
        try {
            const recent = (await this.historyOfKey(key))
                .filter(m => m.role === 'user' && typeof m.text === 'string')
                .slice(-5)
                .map(m => m.text)
                .join('\n');
            return textLanguage(recent);
        } catch {
            return '';
        }
    }

    /**
     * The CPU load of the instances of this host as js-controller writes it (system.adapter.<instance>.cpu), for the
     * security check where there is no /proc. A value older than 15 minutes (a stopped instance) is left out.
     *
     * @returns {Promise<Record<string, number>>} "io.<instance>" -> percent of one core
     */
    async instanceLoads() {
        const view = await this.getObjectViewAsync('system', 'instance', {
            startkey: 'system.adapter.',
            endkey: 'system.adapter.香',
        });
        const here = (view?.rows || [])
            .filter(r => (r.value?.common?.host || this.host) === this.host)
            .map(r => r.id.slice('system.adapter.'.length));
        const loads = new Map();
        const states = await this.getForeignStatesAsync('system.adapter.*.cpu');
        for (const instance of here) {
            const state = states[`system.adapter.${instance}.cpu`];
            if (state && Date.now() - state.ts < 15 * 60_000 && Number.isFinite(Number(state.val))) {
                loads.set(`io.${instance}`, Number(state.val));
            }
        }
        return Object.fromEntries(loads);
    }

    /**
     * Sample the ports, connections and processes of the host every few minutes for the security check (setting
     * `securityBehaviour`; without /proc only the CPU load of the instances). The first sample a minute after the
     * start, the state is saved every hour.
     */
    startBehaviourWatch() {
        if (!this.securityOn() || this.config.securityBehaviour === false) {
            return;
        }
        this.behaviour = createBehaviourWatch({
            dataDir: () => utils.getAbsoluteInstanceDataDir(this),
            log: this.log,
        });
        if (!this.behaviour.available) {
            this.log.debug('Security check: no /proc, only the CPU load of the instances is watched');
        }
        let samples = 0;
        const sample = async () => {
            try {
                if (this.behaviour.available) {
                    this.behaviour.sample();
                } else {
                    this.behaviour.sampleInstances(await this.instanceLoads());
                }
                if (++samples % Math.max(1, Math.round(3_600_000 / this.behaviourSampleMs)) === 0) {
                    this.behaviour.save();
                }
            } catch (e) {
                this.log.debug(`Security check: sample failed: ${e.message}`);
            }
        };
        this.behaviourTimer = this.setTimeout(() => {
            void sample();
            this.behaviourTimer = undefined;
            this.behaviourInterval = this.setInterval(() => void sample(), this.behaviourSampleMs);
        }, 60_000);
    }

    /** Run one automatic backup; a failure is retried after one hour. */
    async runAutoBackup() {
        this.backupTimer = undefined;
        try {
            await this.createBackup('auto');
        } catch (e) {
            this.log.warn(`Automatic backup failed: ${e.message} — next attempt in one hour`);
            if (!this.stopping) {
                this.backupTimer = this.setTimeout(() => this.background(this.runAutoBackup()), 3_600_000);
            }
            return;
        }
        await this.scheduleAutoBackup();
    }

    /**
     * At the start, before the store is opened: delete the conversations queued by "New conversation" (lib/purge.js),
     * after a safety copy. A failure leaves the store as it was; the agent starts in any case.
     */
    async purgeConversations() {
        const dir = utils.getAbsoluteInstanceDataDir(this);
        if (queuedPurges(dir).length === 0) {
            return;
        }
        try {
            const stored = await this.getStateAsync('telegram.chats');
            const chats = stored?.val ? JSON.parse(String(stored.val)) : {};
            const inUse = new Set(Object.values(Object(chats)).map(String));
            // the safety copy only when something is really deleted, not at every start while a reminder waits
            if (purgeQueued(dir, inUse, { check: true }).deleted.length > 0) {
                await this.createBackup('prepurge');
            }
            const { deleted, waiting, skipped } = purgeQueued(dir, inUse);
            if (skipped) {
                this.log.warn(`Old conversations are not deleted: ${skipped}`);
            } else if (deleted.length > 0) {
                this.log.info(`${deleted.length} old conversation(s) deleted from the store`);
            }
            if (waiting.length > 0) {
                this.log.info(
                    `${waiting.length} old conversation(s) are deleted later: a reminder of theirs is not due yet`,
                );
            }
        } catch (e) {
            this.log.warn(`Old conversations could not be deleted: ${e.message}`);
        }
    }

    /**
     * At the start, before the store is opened: keep only the newest pictures in the store (lib/pictures.js).
     * A failure leaves the store as it was; the agent starts in any case.
     */
    trimPictures() {
        try {
            const { removed, skipped } = trimStoredPictures(utils.getAbsoluteInstanceDataDir(this));
            if (skipped) {
                this.log.warn(`Old pictures are not removed from the store: ${skipped}`);
            } else if (removed > 0) {
                this.log.info(
                    `${removed} old picture(s) removed from the store, the newest ${MAX_STORED_PICTURES} are kept`,
                );
            }
        } catch (e) {
            this.log.warn(`Old pictures could not be removed from the store: ${e.message}`);
        }
    }

    /**
     * At the start, before the store is opened: put a backup chosen for restore in place, with its chat map.
     * Requests that were waiting belong to the replaced conversations and are dropped.
     */
    async applyRestore() {
        const restored = applyPendingRestore(utils.getAbsoluteInstanceDataDir(this));
        if (!restored) {
            return;
        }
        await this.setStateAsync('telegram.chats', { val: JSON.stringify(restored.chats), ack: true });
        await this.setStateAsync('chat.pending', { val: '', ack: true });
        if (restored.memory) {
            await this.memory.replace(restored.memory);
        }
        if (restored.scripts) {
            this.scriptHistory.replace(restored.scripts);
        }
        this.log.info(
            `Conversations restored from a backup (${Object.keys(restored.chats).length} chat(s)); waiting requests were dropped`,
        );
    }

    // ── Updates of adapters (lib/updates.js) ──────────────────────────────────────────────────────────

    /**
     * The installed adapters that have a newer version in the active repositories, or with withNpm also on npm.
     *
     * @param {boolean} [withNpm] also ask npm for every installed adapter
     * @returns {Promise<{ repositories: string[], checkedOnNpm?: number, notOnNpm?: string[], updates: Array<Record<string, unknown>>, newAdapters?: Array<Record<string, unknown>> }>} updates for the model
     */
    async listUpdates(withNpm = false) {
        const { names, json } = await repositoryJson(this);
        const installedList = await installedAdapters(this);
        const fresh = await this.newSinceLastLook(installedList);
        // npm is asked for every installed adapter at once; one that is not on npm (or not reachable) is listed apart
        const onNpm = withNpm
            ? await Promise.all(installedList.map(a => npmLatest(a.name, this.fetch).catch(() => '')))
            : [];
        const updates = [];
        const notOnNpm = [];
        installedList.forEach((installed, i) => {
            const available = String(Object(json[installed.name]).version || '');
            const npm = onNpm[i] || '';
            if (withNpm && !npm) {
                notOnNpm.push(installed.name);
            }
            const newer = version =>
                Boolean(version && installed.version && compareVersions(version, installed.version) > 0);
            if (!newer(available) && !newer(npm)) {
                return;
            }
            const refusal = this.updateRefusalOf(installed);
            updates.push({
                adapter: installed.name,
                title: installed.title,
                installed: installed.version,
                available: newer(available) ? available : null,
                ...(withNpm ? { npm: npm || null } : {}),
                allowed: !refusal,
                ...(refusal ? { reason: refusal } : {}),
            });
        });
        return {
            repositories: names,
            ...(withNpm ? { checkedOnNpm: installedList.length - notOnNpm.length, notOnNpm } : {}),
            updates,
            ...(fresh.length ? { newAdapters: fresh } : {}),
        };
    }

    /**
     * The adapters installed since the last list_updates (remembered in update.knownAdapters), for the model: with
     * help: true it describes its commands (adapter_help), the recorder brings tools of its own.
     *
     * @param {Array<{ name: string, title: string, version: string, instances: string[], help?: boolean }>} installedList installed adapters
     * @returns {Promise<Array<Record<string, unknown>>>} the new ones, [] at the first look
     */
    async newSinceLastLook(installedList) {
        let known = null;
        try {
            const stored = (await this.getStateAsync('update.knownAdapters'))?.val;
            known = stored ? JSON.parse(String(stored)) : null;
        } catch {
            // an unreadable list counts as the first look
        }
        const names = installedList.map(a => a.name).sort();
        if (!Array.isArray(known) || known.join() !== names.join()) {
            await this.setStateAsync('update.knownAdapters', { val: JSON.stringify(names), ack: true });
        }
        return newAdapters(installedList, known).map(a => ({
            adapter: a.name,
            title: a.title,
            version: a.version,
            instances: a.instances,
            ...(a.help ? { help: true } : {}),
            ...(a.name === 'recorder' && this.recorderInstance
                ? { tools: 'house_events, house_snapshot, house_anomalies, usual_value (part of the agent now)' }
                : {}),
        }));
    }

    /**
     * Why the agent may not update an installed adapter, or "".
     *
     * @param {{ name: string, instances: string[], hosts: string[] }} installed the installed adapter
     * @returns {string} reason, "" when allowed
     */
    updateRefusalOf(installed) {
        const refusal = updateRefusal(installed.name, installed, {
            enabled: this.config.allowUpdates === true,
            own: this.name,
            isAllowed: instance => isWriteAllowed(instance, this.allowlist),
        });
        if (refusal) {
            return refusal;
        }
        if (installed.hosts.length && !installed.hosts.includes(this.host)) {
            return `${installed.name} runs on another host (${installed.hosts.join(', ')}); update it there in admin`;
        }
        return '';
    }

    /**
     * Installed, repository and npm version of an adapter.
     *
     * @param {unknown} value adapter name as the model wrote it
     * @returns {Promise<{ adapter: string, installed: string, repository: string | null, npm: string, newer: boolean }>} versions
     */
    async npmVersions(value) {
        const installed = findInstalled(await installedAdapters(this), value);
        const name = installed?.name || adapterNameOf(value);
        const { json } = await repositoryJson(this);
        const npm = await npmLatest(name, this.fetch);
        return {
            adapter: name,
            installed: installed?.version || 'not installed',
            repository: String(Object(json[name]).version || '') || null,
            npm,
            newer: Boolean(installed && compareVersions(npm, installed.version) > 0),
        };
    }

    /**
     * What an update would do, or why it may not be done.
     *
     * @param {unknown} value adapter name as the model wrote it
     * @param {unknown} version wanted version, or empty for the one of the source
     * @param {unknown} sourceArg "repository" (default) or "npm"
     * @returns {Promise<{ name: string, from: string, to: string, source: string, refusal: string }>} plan
     */
    async planUpdate(value, version, sourceArg) {
        const installed = findInstalled(await installedAdapters(this), value);
        const name = installed?.name || adapterNameOf(value);
        const source = String(sourceArg || 'repository').toLowerCase() === 'npm' ? 'npm' : 'repository';
        const plan = { name, from: '', to: '', source, refusal: '' };
        if (!installed) {
            return { ...plan, refusal: `${name} is not installed` };
        }
        plan.from = installed.version;
        const refusal = this.updateRefusalOf(installed);
        if (refusal) {
            return { ...plan, refusal };
        }
        let to = String(version || '').trim();
        if (to && !VERSION.test(to)) {
            return { ...plan, refusal: `"${to}" is no version` };
        }
        if (!to && source === 'repository') {
            to = String(Object((await repositoryJson(this)).json[name]).version || '');
            if (!to) {
                return { ...plan, refusal: `${name} is not in the repository; check_npm shows the version on npm` };
            }
        }
        if (!to) {
            try {
                to = await npmLatest(name, this.fetch);
            } catch (e) {
                return { ...plan, refusal: e.message };
            }
        }
        if (compareVersions(to, installed.version) <= 0) {
            return {
                ...plan,
                to,
                refusal: `${name} ${installed.version} is installed; ${source === 'npm' ? 'npm' : 'the repository'} has no newer version (${to})${source === 'repository' ? '; check_npm shows the version on npm' : ''}`,
            };
        }
        return { ...plan, to };
    }

    /**
     * Run an update on the host and wait for it. An update of pi-agent itself stops this instance: what was asked is
     * kept in update.pending, and the next start tells the chat.
     *
     * @param {{ name: string, from: string, to: string, source: string }} plan checked plan
     * @param {unknown} conversationId conversation that asked
     * @returns {Promise<string>} what happened, for the model
     */
    async runUpdate(plan, conversationId) {
        const self = plan.name === this.name;
        if (self) {
            await this.setStateAsync('update.pending', {
                val: JSON.stringify({ ...plan, conversationId: String(conversationId), ts: Date.now() }),
                ack: true,
            });
        }
        const command =
            plan.source === 'npm' ? `url iobroker.${plan.name}@${plan.to}` : `upgrade ${plan.name}@${plan.to}`;
        const result = await this.hostCommands.run(this.host, command);
        const tail = result.output.filter(Boolean).slice(-OUTPUT_LINES).join('\n');
        if (!result.finished) {
            return `The update of ${plan.name} to ${plan.to} is still running after 10 minutes; it goes on on the host. Tell the user to look at the log. Last output:\n${tail}`;
        }
        if (result.exitCode !== 0) {
            if (self) {
                await this.setStateAsync('update.pending', { val: '', ack: true });
            }
            return `The update of ${plan.name} to ${plan.to} failed (exit code ${result.exitCode}). Last output:\n${tail}`;
        }
        if (plan.source === 'npm' && !self) {
            await this.restartInstancesOf(plan.name);
        }
        const now = (await installedAdapters(this)).find(a => a.name === plan.name)?.version || '?';
        return `${plan.name} was updated from ${plan.from} to ${now} (${plan.source}); its instances restart. Last output:\n${tail}`;
    }

    /**
     * Restart the enabled instances of an adapter after an installation from npm, like admin does.
     *
     * @param {string} name adapter name
     */
    async restartInstancesOf(name) {
        const view = await this.getObjectViewAsync('system', 'instance', {
            startkey: `system.adapter.${name}.`,
            endkey: `system.adapter.${name}.香`,
        });
        for (const row of view.rows) {
            if (row.value?.common?.enabled) {
                await this.extendForeignObjectAsync(row.id, { common: { enabled: true } });
            }
        }
    }

    /** After an update of pi-agent itself: tell the chat that asked for it whether it worked. */
    async reportSelfUpdate() {
        const stored = (await this.getStateAsync('update.pending'))?.val;
        if (!stored) {
            return;
        }
        await this.setStateAsync('update.pending', { val: '', ack: true });
        let plan;
        try {
            plan = JSON.parse(String(stored));
        } catch {
            return;
        }
        const now = String(this.version || '');
        const done = compareVersions(now, String(plan.to)) >= 0;
        const text = done
            ? `✅ pi-agent was updated from ${plan.from} to ${now} and runs again.`
            : `⚠️ The update of pi-agent to ${plan.to} did not work: version ${now || plan.from} runs. Look at the log of the host.`;
        this.log.info(text);
        await this.deliverReminder(plan.conversationId, text);
    }

    /** Read the enabled instances of the scheduler adapter fullcalendar (the prompt tells the model what it can plan). */
    async refreshSchedulers() {
        try {
            const view = await this.getObjectViewAsync('system', 'instance', {
                startkey: 'system.adapter.fullcalendar.',
                endkey: 'system.adapter.fullcalendar.香',
            });
            this.schedulers = view.rows
                .filter(row => row.value?.common?.enabled !== false)
                .map(row => row.id.slice('system.adapter.'.length))
                .sort();
        } catch (e) {
            this.log.debug(`No list of fullcalendar instances: ${e.message}`);
        }
    }

    /**
     * A watched object changed: system.ai (restart when the provider settings change) or a fullcalendar instance.
     *
     * @param {string} id object id
     * @param {ioBroker.Object | null | undefined} changed the object as it is now, null when deleted
     */
    onObjectChange(id, changed) {
        if (this.stopping) {
            return;
        }
        if (id === SYSTEM_AI_OBJECT_ID) {
            if (this.systemAiFingerprint !== undefined && systemAiFingerprint(changed) !== this.systemAiFingerprint) {
                this.log.info('The system-wide AI settings were changed; the instance restarts');
                this.restart();
            }
            return;
        }
        // every instance: its help may have changed (lib/help-registry.js)
        if (this.helpRegistry?.handlesObject(id)) {
            this.helpRegistry.onObject(id, changed);
        }
        if (String(id).startsWith('system.adapter.fullcalendar.')) {
            this.background(this.refreshSchedulers());
            return;
        }
        if (/^system\.adapter\.[^.]+$/.test(String(id)) && changed?.type === 'adapter' && this.securityTimer) {
            // an adapter was installed or updated: check once things have settled
            this.clearTimeout(this.securityAfterInstall);
            this.securityAfterInstall = this.setTimeout(() => {
                this.securityAfterInstall = undefined;
                this.background(this.runSecurityCheck('after install'));
            }, this.securityAfterInstallMs);
        }
        if (/^system\.adapter\.recorder\.\d+$/.test(String(id))) {
            // installing writes the object more than once: look once things have settled
            this.clearTimeout(this.recorderCheck);
            this.recorderCheck = this.setTimeout(() => this.background(this.checkRecorder()), this.recorderCheckMs);
        }
    }

    /** Restart when the recorder instance the tools were built for is no longer the one found now. */
    async checkRecorder() {
        const found = await this.findRecorder();
        if (this.stopping || found === (this.recorderInstance || '')) {
            return;
        }
        this.log.info(
            found
                ? `${found} is there now: the instance restarts so that the agent gets the tools of the recorder`
                : `${this.recorderInstance} is switched off or removed: the instance restarts without the tools of the recorder`,
        );
        this.restart();
    }

    /**
     * Read the helps of the instances that describe themselves, and again after a restart of one or a change of
     * its object: an update may change its help, and one without a help leaves the list.
     */
    async watchHelps() {
        try {
            await this.subscribeForeignStatesAsync('system.adapter.*.alive');
            await this.subscribeForeignObjectsAsync('system.adapter.*');
        } catch (e) {
            this.log.debug(`Cannot watch the restarts of the instances: ${e.message}`);
        }
        // in the background: an instance may take up to 10 s to answer
        this.background(
            this.helpRegistry.start().then(count => {
                this.log.debug(`${count} instance(s) describe themselves`);
            }),
        );
    }

    /** Keep the list of fullcalendar instances current when one is installed, removed, switched on or off. */
    async watchSchedulers() {
        await this.refreshSchedulers();
        try {
            await this.subscribeForeignObjectsAsync('system.adapter.fullcalendar.*');
        } catch (e) {
            this.log.debug(`Cannot watch the fullcalendar instances: ${e.message}`);
        }
    }

    /**
     * Restart an instance the way the restart button of admin does (the instance object is written, js-controller
     * restarts it) and wait until it runs again. The guard in lib/tools.js has checked the permission and the
     * confirmation of the user.
     *
     * @param {string} instance e.g. "telegram.0"
     * @returns {Promise<string>} what happened, for the model
     */
    async restartInstance(instance) {
        const id = `system.adapter.${instance}`;
        const obj = await this.getForeignObjectAsync(id);
        if (!obj || obj.type !== 'instance') {
            throw new Error(`There is no instance ${instance}`);
        }
        if (!obj.common?.enabled) {
            return `${instance} is switched off; the agent does not switch instances on. Tell the user.`;
        }
        const started = Date.now();
        await this.extendForeignObjectAsync(id, { common: { enabled: true } });
        if (obj.common.mode !== 'daemon') {
            return `${instance} was restarted (mode "${obj.common.mode}": it runs on its schedule and is not alive between runs).`;
        }
        // running again: alive, with an uptime that began after the restart
        while (Date.now() - started < this.restartWaitMs && !this.stopping) {
            await new Promise(resolve => this.setTimeout(resolve, 1000));
            const [alive, uptime] = await Promise.all([
                this.getForeignStateAsync(`${id}.alive`),
                this.getForeignStateAsync(`${id}.uptime`),
            ]);
            const seconds = (Date.now() - started) / 1000;
            if (alive?.val === true && uptime && Number(uptime.val) <= seconds + 1) {
                return `${instance} was restarted and runs again (after ${Math.round(seconds)} s).`;
            }
        }
        return `The restart of ${instance} was sent, but it did not report running again within ${Math.round(this.restartWaitMs / 1000)} s. Tell the user to look at the log of ${instance}.`;
    }

    /**
     * The reminders and scheduled writes of a conversation that are not done yet: the live tasks of the harness.
     *
     * @param {unknown} conversationId conversation
     * @returns {Promise<Array<{ id: string, taskId: import("@earendil-works/pi-durable").TaskId, kind: string, at: number, text?: string, notify?: string, state?: string, value?: unknown }>>} planned tasks
     */
    async plannedTasks(conversationId) {
        const inspection = await this.harness.inspect(this.context);
        return inspection.tasks
            .map(t => t.record)
            .filter(
                r =>
                    ['iobroker.reminder', 'iobroker.write'].includes(String(r.kind)) &&
                    String(Object(r.input).conversationId) === String(conversationId),
            )
            .map(r => {
                const input = Object(r.input);
                return r.kind === 'iobroker.reminder'
                    ? {
                          id: `t${r.id}`,
                          taskId: r.id,
                          kind: 'reminder',
                          at: Number(input.at),
                          text: String(input.text ?? ''),
                          ...(input.notify ? { notify: String(input.notify) } : {}),
                      }
                    : {
                          id: `t${r.id}`,
                          taskId: r.id,
                          kind: 'scheduled write',
                          at: Number(input.at),
                          state: String(input.id),
                          value: input.val,
                      };
            })
            .sort((a, b) => a.at - b.at);
    }

    /**
     * Cancel a reminder or a scheduled write of a conversation.
     *
     * @param {unknown} conversationId conversation
     * @param {string} id id from list_scheduled, e.g. "t123"
     * @returns {Promise<boolean>} true when it was planned in this conversation
     */
    async cancelPlanned(conversationId, id) {
        const planned = (await this.plannedTasks(conversationId)).find(p => p.id === id);
        if (!planned) {
            return false;
        }
        await this.harness.abortTask(planned.taskId, this.context);
        return true;
    }

    /** Read the limits of the settings and continue the count of tokens of the day where the last run stopped. */
    async startLimits() {
        const number = (value, fallback) => {
            const n = Number(value ?? fallback);
            return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
        };
        this.limits = createLimits({
            perMinute: number(this.config.requestsPerMinute, 10),
            dailyTokens: number(this.config.dailyTokens, 0),
            timeZone: this.timeZone,
            log: this.log,
        });
        const [today, stored] = await Promise.all([
            this.getStateAsync('usage.tokensToday'),
            this.getStateAsync('usage.json'),
        ]);
        let usage = null;
        try {
            usage = stored?.val ? JSON.parse(String(stored.val)) : null;
        } catch {
            // no usage yet
        }
        if (usage && Number.isFinite(usage.limitBase)) {
            this.limits.restore(Number(today?.val) || 0, today?.ts || 0, usage.limitBase);
        } else {
            // up to 0.9.7 the day counted the cache reads too; that count is not comparable, so the day starts anew
            this.limits.restore(0, today?.ts || 0, usage ? countedTokens(usage) : null);
        }
        await this.setStateAsync('usage.limitReached', { val: this.limits.reached(), ack: true });
    }

    /** Publish the token use and cost of all conversations in usage.*. */
    async updateUsage() {
        try {
            const state = await this.harness.usage(this.context);
            const all = [...Object.values(state.models || {}), ...Object.values(state.tools || {})];
            const sum = pick => all.reduce((total, usage) => total + (Number(pick(usage)) || 0), 0);
            await this.setStateAsync('usage.tokensInput', { val: sum(u => u.input), ack: true });
            await this.setStateAsync('usage.tokensOutput', { val: sum(u => u.output), ack: true });
            await this.setStateAsync('usage.tokensTotal', { val: sum(u => u.totalTokens), ack: true });
            const limitBase = countedTokens(state);
            if (this.limits) {
                const today = this.limits.count(limitBase);
                await this.setStateAsync('usage.tokensToday', { val: today.tokens, ack: true });
                await this.setStateAsync('usage.limitReached', { val: today.reached, ack: true });
            }
            await this.setStateAsync('usage.cost', { val: Math.round(sum(u => u.cost?.total) * 1e6) / 1e6, ack: true });
            await this.setStateAsync('usage.json', { val: JSON.stringify({ ...state, limitBase }), ack: true });
        } catch (e) {
            this.log.warn(`Usage could not be published: ${e.message}`);
        }
    }

    /** Write the pending list; writes are chained so the newest list always wins. */
    savePending() {
        this.pendingWrite = this.pendingWrite
            .then(async () => {
                await this.setStateAsync('chat.pending', {
                    val: this.pending.length ? JSON.stringify(this.pending) : '',
                    ack: true,
                });
            })
            .catch(e => {
                this.log.warn(`Pending requests could not be saved: ${e.message}`);
            });
        return this.pendingWrite;
    }

    /**
     * Submit a request exactly once and return the answer text.
     *
     * @param {string | Array<object>} content user text, or text and image blocks
     * @param {string} requestId stable id, so a retry finds the original submission
     * @param {{ kind: string, instance?: string, chatId?: string, once?: boolean }} [target] where the answer goes (kept for a restart)
     * @param {{ resumed?: boolean }} [options] resumed: a request accepted before a restart, which no limit refuses
     * @returns {Promise<string>} answer text
     */
    ask(content, requestId, target = { kind: 'state' }, options = {}) {
        // One queue per conversation: a chat waits for its own earlier request, not for other chats.
        const key = this.chatKeyOf(target) || 'root';
        if (!options.resumed) {
            try {
                this.limits?.admit(key);
            } catch (e) {
                return Promise.reject(e);
            }
        }
        // Recorded before the request waits in the queue, so a queued request also survives a restart.
        const admitted = (async () => {
            await this.readyPromise;
            if (!this.root) {
                throw new Error('Agent is not running');
            }
            // only the text: base64 pictures do not belong in a state
            this.pending = this.pending
                .filter(p => p.requestId !== requestId)
                .concat({ requestId, content: contentText(content), target });
            await this.savePending();
        })();
        const previous = this.queues.get(key) || Promise.resolve();
        const run = Promise.all([admitted, previous]).then(async () => {
            try {
                if (target.once && !options.resumed) {
                    // a question on its own: the earlier questions do not go along. In the queue, so that a request
                    // before it still has its conversation; not after a restart, the request is in it already
                    await this.forgetConversation(key);
                }
                const conversation = await this.conversationFor(target);
                const submission = await conversation.submit({ type: 'input', content, requestId }, this.context);
                const settled = await submission.wait(this.context);
                if (settled.status !== 'done') {
                    // the detail names the cause, e.g. the error text of the model API ("402 Insufficient Balance")
                    const raw = settled.status === 'unanswered' ? settled.detail : undefined;
                    const detail = (typeof raw === 'string' ? raw : raw == null ? '' : JSON.stringify(raw))
                        .replace(/\s+/g, ' ')
                        .trim()
                        .slice(0, 300);
                    throw new Error(
                        `Request not answered (${settled.status === 'unanswered' ? settled.reason : settled.status}${detail ? `: ${detail}` : ''})`,
                    );
                }
                const answer = await this.lastAnswer(conversation);
                await this.removePending(requestId);
                // counted before the answer goes out, so a warning about the daily limit can go with it
                await this.updateUsage();
                this.compactAfterAnswer(conversation);
                return answer;
            } catch (e) {
                if (!this.stopping) {
                    await this.removePending(requestId);
                }
                throw e;
            }
        });
        const tail = run.catch(() => undefined);
        this.queues.set(key, tail);
        // forget a finished queue so idle chats do not accumulate
        void tail.then(() => this.queues.get(key) === tail && this.queues.delete(key));
        admitted.catch(() => undefined);
        return run;
    }

    /**
     * Summarise the older part of a conversation in the background once its context passed compactAt (lib/context-size.js):
     * started after the answer has gone out, so no answer waits for it. The next request starts with the shorter
     * history.
     *
     * A request that comes while the summary runs does not wait for it: it is answered with the history as it is (still
     * far below the window of the model). The harness places the summary only at a boundary of the conversation, at
     * once when it is idle, else after the running request, with the entries after its cut kept as they are, so nothing
     * of that request is lost. Waiting would bring back the delay this avoids, for every request in those seconds. At
     * most one such summary runs per conversation.
     *
     * @param {{ id: unknown, compact: (instructions: string | undefined, context: object) => Promise<import("@earendil-works/pi-durable").TaskId<import("@earendil-works/pi-durable").CompactionResult>> }} conversation conversation handle
     */
    compactAfterAnswer(conversation) {
        const id = String(conversation.id);
        const tokens = this.contextTokens.get(id) || 0;
        if (!this.compactAt || tokens <= this.compactAt || this.compacting.has(id) || this.stopping) {
            return;
        }
        const run = (async () => {
            await new Promise(resolve => setImmediate(resolve)); // after the caller got the answer
            const started = Date.now();
            const taskId = await conversation.compact(undefined, this.context);
            const settled = await this.harness.waitForTask(taskId, this.context);
            const outcome = settled?.state?.outcome;
            const seconds = ((Date.now() - started) / 1000).toFixed(1);
            if (outcome?.status === 'completed' && (outcome.result?.entryId || outcome.result?.submissionId)) {
                this.contextTokens.delete(id);
                this.log.debug(`Summarised in background in ${seconds} s (the context had ${tokens} tokens)`);
            } else {
                this.log.debug(
                    `Background summary ended without a summary after ${seconds} s (${outcome?.status || 'unknown'})`,
                );
            }
        })()
            .catch(e => {
                if (!this.stopping) {
                    this.log.warn(`Background summary failed: ${e.message}`);
                }
            })
            .finally(() => this.compacting.delete(id));
        this.compacting.set(id, run);
    }

    /** @param {string} requestId request to drop from the pending list */
    async removePending(requestId) {
        this.pending = this.pending.filter(p => p.requestId !== requestId);
        await this.savePending();
    }

    /**
     * Text of the newest assistant message of a conversation.
     *
     * @param {object} conversation conversation handle
     * @returns {Promise<string>} answer text
     */
    async lastAnswer(conversation) {
        const { entries } = await conversation.context(this.context);
        for (let i = entries.length - 1; i >= 0; i--) {
            if (entries[i].kind !== 'pi.assistant') {
                continue;
            }
            const answer = withoutPictureNotes(answerText(entries[i].model || []));
            if (answer) {
                return answer;
            }
        }
        return '';
    }

    /**
     * Run a request and deliver the answer (or the error) to its target.
     *
     * @param {{ requestId: string, content: string | Array<object>, target: { kind: string, instance?: string, chatId?: string } }} entry request
     * @param {{ resumed?: boolean }} [options] resumed: continued after a restart
     */
    async process(entry, options = {}) {
        try {
            const answer = await this.ask(entry.content, entry.requestId, entry.target, options);
            const warning = this.limitWarning();
            if (warning && entry.target.kind === 'admin') {
                this.adminChat.addNotice(String(entry.target.chatId), warning);
            }
            await this.deliver(
                entry.target,
                warning && entry.target.kind !== 'admin' ? `${answer}\n\n${warning}` : answer,
            );
        } catch (e) {
            if (this.stopping) {
                // The request stays pending, so the next start continues it.
                this.log.info('Request interrupted by shutdown; it continues after the next start');
                return;
            }
            this.log.error(`Request failed: ${e.message}`);
            if (entry.target.kind === 'admin') {
                this.adminChat.setError(String(entry.target.chatId), e.message);
                return;
            }
            await this.deliver(entry.target, `Error: ${e.message}`);
        }
    }

    /**
     * The warning about the share of the daily token limit used, once a day at 80, 90 and 99 %; also in the log.
     *
     * @returns {string} text for the user, "" when there is nothing new
     */
    limitWarning() {
        const warning = this.limits?.takeWarning() || '';
        if (warning) {
            this.log.warn(warning.replace(/^⚠️ /, 'Daily token limit: '));
        }
        return warning;
    }

    /**
     * @param {{ kind: string, instance?: string, chatId?: string }} target where the answer goes
     * @param {string} text answer or error text
     */
    async deliver(target, text) {
        if (target.kind === 'job') {
            const running = this.jobs.get(target.chatId);
            const job = running || this.endedJobs.get(target.chatId);
            this.endedJobs.delete(target.chatId);
            const silent = !text.trim() || text.includes(SILENT);
            if (!job) {
                this.log.info(`Answer of job ${target.chatId} dropped: the job was stopped meanwhile`);
            } else if (running && silent) {
                this.log.info(`Job ${job.id} "${job.name}": nothing to tell`);
            } else if (running) {
                await this.sendToJob(job, text);
            } else {
                await this.sendToJob(
                    job,
                    silent
                        ? 'The job has ended.'
                        : `${text}
(The job has ended.)`,
                );
            }
            return;
        }
        if (target.kind === 'admin') {
            return; // the admin tab reads the answer from the conversation
        }
        if (target.kind === 'chat') {
            this.channels.get(target.instance).driver.send(target.instance, target.chatId, text);
            return;
        }
        // "state", and "sendTo" after a restart: the caller is no longer waiting.
        await this.setStateAsync('chat.answer', { val: text, ack: true });
    }

    /**
     * The requests a restart or a crash cut off (state chat.pending); they are the pending list from now on.
     *
     * @returns {Promise<ReturnType<typeof parsePending>>} requests to continue
     */
    async loadPending() {
        const stored = await this.getStateAsync('chat.pending');
        let entries;
        try {
            entries = parsePending(stored?.val);
        } catch (e) {
            this.log.warn(`Pending requests could not be read and are dropped: ${e.message}`);
            await this.setStateAsync('chat.pending', { val: '', ack: true });
            return [];
        }
        this.pending = entries;
        return entries;
    }

    /** @param {ReturnType<typeof parsePending>} entries requests of loadPending */
    async resumePending(entries) {
        for (const entry of entries) {
            if (entry.target.kind === 'chat') {
                // entries of 0.0.5 and earlier have no instance: they came from the only one
                entry.target = { ...entry.target, instance: entry.target.instance || this.firstChannel() };
                if (!this.channels.has(entry.target.instance)) {
                    entry.target = { kind: 'state' }; // this messenger instance was switched off meanwhile
                }
            }
            this.log.info(`Continuing request ${entry.requestId} after restart`);
        }
        await Promise.all(entries.map(entry => this.process(entry, { resumed: true })));
    }

    /**
     * @param {string} id state id
     * @param {ioBroker.State | null | undefined} state new state
     */
    async onStateChange(id, state) {
        const instance = id.endsWith('.communicate.request') ? id.slice(0, -'.communicate.request'.length) : '';
        if (this.channels.has(instance)) {
            return this.onChatMessage(instance, state);
        }
        const fileOf = id.endsWith('.communicate.pathFile') ? id.slice(0, -'.communicate.pathFile'.length) : '';
        if (this.channels.has(fileOf)) {
            return isPhotoPath(String(state?.val || ''))
                ? this.onPhoto(fileOf, state)
                : this.onVoiceMessage(fileOf, state);
        }
        if (this.helpRegistry?.handlesState(id)) {
            // no return: a watch of the user may follow the same alive state
            this.helpRegistry.onAlive(id, state);
        }
        if (this.watches.handles(id)) {
            await this.watches.onState(id, state);
        }
        if (this.jobs.handles(id)) {
            await this.jobs.onState(id, state);
        }
        if (id === `${this.namespace}.memory.list` && state && !state.ack) {
            // the user edited the facts: take them over (invalid entries are dropped) and confirm with ack
            await this.memory.replace(state.val);
            this.log.info(`Long-term memory edited: ${this.memory.list().length} fact(s)`);
            return;
        }
        if (!state || state.ack || id !== `${this.namespace}.chat.input` || !state.val) {
            return;
        }
        const requestId = requestIdFor(crypto, state.ts, state.val);
        await this.process({ requestId, content: String(state.val), target: { kind: 'state' } });
        if (!this.stopping) {
            await this.setStateAsync('chat.input', { val: String(state.val), ack: true });
        }
    }

    /**
     * A message arrived at a messenger instance: check sender and prefix, then ask in the chat's conversation.
     *
     * @param {string} instance messenger instance the message came from
     * @param {ioBroker.State | null | undefined} state value of <instance>.communicate.request ("[name]text")
     */
    async onChatMessage(instance, state) {
        if (!state || !state.val) {
            return;
        }
        const { allowed, prefix, driver, photosOn, voiceOn } = this.channels.get(instance);
        const request = await driver.readRequest(instance, state.val);
        const { chatId, messageId, text } = request;
        if (!chatId) {
            this.log.warn(`${driver.label} message on ${instance} without chat id ignored`);
            return;
        }
        if (!this.senderAllowed(instance, driver, allowed, request)) {
            return;
        }
        const press = parseButton(text);
        if (press) {
            await this.answerSuggestion(instance, request, press);
            return;
        }
        if (driver.takeButton(instance, request)) {
            return; // a button of a confirmation, not a message for the model
        }
        const language = voiceOn && !request.withPhotos ? languageCommand(stripPrefix(text, prefix) ?? text) : '';
        if (language) {
            // "ru", "/de": the language of the next voice messages of this chat, not a message for the model
            this.voiceLanguages.set(instance, chatId, language);
            this.log.info(`${driver.label} ${instance}: voice messages of chat ${chatId} in ${language} from now on`);
            driver.send(instance, chatId, `🎤 ${languageName(language)} (${language})`);
            return;
        }
        if (photosOn) {
            // the prefix does not apply to photos and their caption
            const caption = stripPrefix(text, prefix) ?? text;
            if (request.withPhotos) {
                this.photos.holdCaption(instance, chatId, messageId, caption);
                return; // telegram: the photos follow
            }
            if (this.photos.takeText(instance, chatId, caption)) {
                return; // max: the caption after the photos, or a question right after photos without caption
            }
        }
        const content = stripPrefix(text, prefix);
        if (content === null) {
            return; // not for the agent; the bot may serve other scripts too
        }
        const requestId =
            messageId !== null && messageId !== undefined
                ? telegramRequestId(instance, chatId, messageId)
                : requestIdFor(crypto, state.ts, state.val);
        await this.process({ requestId, content, target: { kind: 'chat', instance, chatId } });
    }

    /**
     * Commands of the chat in the admin tab (admin/tab.html). The page polls chatHistory while a request runs.
     *
     * @param {string} command chatHistory, chatSend, chatConfirm, chatNew, chatConversations, chatJobStop or chatJobResume
     * @param {string} user ioBroker user of the admin session
     * @param {{ text?: unknown, nonce?: unknown, answer?: unknown, conversation?: unknown, id?: unknown }} message message of the page
     * @returns {Promise<object>} answer for the page
     */
    async onAdminChat(command, user, message) {
        const key = chatKey(ADMIN, user);
        const busy = () =>
            this.adminRunning.has(user) ||
            this.pending.some(p => p.target.kind === 'admin' && p.target.chatId === user);
        if (command === 'chatSend') {
            const text = String(message.text || '').trim();
            if (!this.root) {
                return { error: 'notRunning' };
            }
            if (!text || busy()) {
                return { error: text ? 'busy' : 'empty' };
            }
            this.adminChat.setError(user, null);
            this.adminRunning.add(user);
            const requestId = `admin-${crypto.randomBytes(8).toString('hex')}`;
            this.background(
                this.process({ requestId, content: text, target: { kind: 'admin', chatId: user } }).finally(() =>
                    this.adminRunning.delete(user),
                ),
            );
            return { accepted: true };
        }
        if (command === 'chatConfirm') {
            return { ok: this.adminChat.answer(user, message.nonce, message.answer) };
        }
        if (command === 'chatJobStop' || command === 'chatJobResume') {
            const id = String(message.id || '');
            const result =
                command === 'chatJobStop'
                    ? await this.stopJob(this.chats[key], id)
                    : await this.resumeJob(this.chats[key], id);
            this.log.info(`Admin chat of ${user}: ${result}`);
            return { ok: true, jobs: this.jobRows() };
        }
        if (command === 'chatNew') {
            if (busy()) {
                return { error: 'busy' };
            }
            await this.forgetConversation(key);
            this.adminChat.clear(user);
            this.log.info(`Admin chat of ${user}: new conversation`);
            return { ok: true };
        }
        const isAdmin = await this.isAdministrator(user);
        if (command === 'chatConversations') {
            return { conversations: this.conversationList(user, isAdmin) };
        }
        // chatHistory: the user's own conversation, or (administrators only, read only) any other one
        const status = {
            running: Boolean(this.root),
            model: this.model ? `${this.model.provider}/${this.model.modelId}` : '',
            simulation: Boolean(this.config.dryRun),
            user,
            administrator: isAdmin,
            jobs: this.jobRows(),
        };
        const other = String(message.conversation || '');
        if (other && other !== key) {
            if (!isAdmin || !this.chats[other]) {
                return { error: isAdmin ? 'unknownConversation' : 'forbidden' };
            }
            return {
                ...status,
                conversation: other,
                readOnly: true,
                busy: this.queues.has(other),
                question: null,
                error: null,
                entries: await this.historyOfKey(other),
            };
        }
        return {
            ...status,
            conversation: key,
            readOnly: false,
            busy: busy(),
            question: this.adminChat.question(user),
            error: this.adminChat.error(user),
            entries: withNotices(await this.historyOfKey(key), this.adminChat.notices(user)),
        };
    }

    /**
     * The background jobs as the admin page shows them: the page writes the triggers and targets in its language.
     *
     * @returns {Array<object>} jobs
     */
    jobRows() {
        const today = localDay(Date.now(), this.timeZone || 'UTC');
        return this.jobs.list().map(job => ({
            id: job.id,
            name: job.name,
            task: job.task,
            paused: Boolean(job.paused),
            until: job.until || 0,
            wakesToday: job.day === today ? job.wakes : 0,
            maxWakes: MAX_WAKES_PER_DAY,
            last: job.last || 0,
            lastReason: job.lastReason || '',
            triggers: job.triggers.map(({ kind, stateId, condition, value, forMs, time, minutes }) => ({
                kind,
                stateId,
                condition,
                value,
                forMs,
                time,
                minutes,
            })),
            notify: job.notify,
        }));
    }

    /**
     * The messages of a conversation of telegram.chats as the admin page shows them.
     *
     * @param {string} key key in telegram.chats
     * @returns {Promise<Array<object>>} messages, oldest first; empty when the conversation does not exist
     */
    async historyOfKey(key) {
        const conversation = this.chats[key] ? await this.harness?.conversation(this.chats[key], this.context) : null;
        if (!conversation) {
            return [];
        }
        // the active transcript, as the conversation view showed it before pi-durable 1.5.0
        const { entries } = await conversation.context(this.context);
        return historyOf(entries);
    }

    /**
     * Whether an ioBroker user is in the group "administrator" (only they may read the conversations of others).
     *
     * @param {string} user e.g. "system.user.admin"
     * @returns {Promise<boolean>} true for an administrator
     */
    async isAdministrator(user) {
        if (user === 'system.user.admin') {
            return true;
        }
        try {
            const group = await this.getForeignObjectAsync('system.group.administrator');
            const members = Object(group?.common).members;
            return Array.isArray(members) && members.includes(user);
        } catch {
            return false;
        }
    }

    /**
     * The conversations the admin page offers: the user's own chat first, for an administrator also the chats of the
     * messengers, of the other admin users and of sendTo callers such as ioBroker.assistant.
     *
     * @param {string} user ioBroker user of the page
     * @param {boolean} isAdmin whether the user may read the others
     * @returns {Array<{ key: string, kind: string, source: string, name: string, own: boolean }>} conversations
     */
    conversationList(user, isAdmin) {
        const own = chatKey(ADMIN, user);
        const list = [{ key: own, kind: 'admin', source: ADMIN, name: user.replace(/^system\.user\./, ''), own: true }];
        if (!isAdmin) {
            return list;
        }
        const others = Object.keys(this.chats)
            .filter(key => key !== own)
            .map(key => {
                const { instance, chatId } = parseChatKey(key, this.firstChannel());
                const sendTo = instance.startsWith('sendTo:');
                return {
                    key,
                    kind: instance === ADMIN ? 'admin' : sendTo ? 'sendTo' : 'chat',
                    source: sendTo ? instance.slice('sendTo:'.length) : instance,
                    name: instance === ADMIN ? chatId.replace(/^system\.user\./, '') : chatId,
                    own: false,
                };
            })
            .sort(
                (a, b) =>
                    a.kind.localeCompare(b.kind) || a.source.localeCompare(b.source) || a.name.localeCompare(b.name),
            );
        return [...list, ...others];
    }

    /**
     * Provider settings sent by the admin page (unsaved form values); missing fields come from the saved configuration.
     * With the system-wide AI settings (see usesSystemAi) they come from system.ai, as the agent would use them.
     *
     * @param {unknown} message jsonData of the admin page
     * @returns {Promise<{ provider: string, modelId: string, baseUrl: string, keySource: string, apiKey: string, credentialId: string }>} settings
     */
    async providerForm(message) {
        const form = Object(message);
        const pick = name => String(form[name] ?? this.config[name] ?? '').trim();
        const own = {
            provider: pick('provider'),
            modelId: pick('modelId'),
            baseUrl: pick('baseUrl'),
            keySource: pick('keySource'),
            apiKey: pick('apiKey'),
            credentialId: pick('credentialId'),
        };
        if (!usesSystemAi(own)) {
            return own;
        }
        const system = systemAiForm((await readSystemAi(this))?.native);
        if (system) {
            return system;
        }
        if (keySourceOf(own) === 'system') {
            throw new Error('The system-wide AI settings have no provider (admin: System settings, tab "AI")');
        }
        return own;
    }

    /**
     * Ask the configured model one short question.
     *
     * @param {Awaited<ReturnType<PiAgent['providerForm']>>} form provider settings
     * @returns {Promise<string>} text for the admin page
     */
    async testConnection(form) {
        const key = await resolveApiKey(this, form);
        if (!key && form.provider !== 'custom') {
            throw new Error(form.keySource === 'central' ? 'No credential chosen' : 'No API key entered');
        }
        if (form.provider === 'custom' && !form.modelId) {
            throw new Error('No model entered');
        }
        const { spec, models } = await createModelsWithKey(form.provider, key, {
            baseUrl: form.baseUrl,
            modelId: form.modelId,
        });
        const modelId = form.modelId || spec.defaultModel;
        const reply = await testModel(models, form.provider, modelId);
        return `${form.provider}/${modelId}: ${reply.slice(0, 200)}`;
    }

    /** @param {ioBroker.Message} obj message from a script or another adapter */
    async onMessage(obj) {
        // a reply whose callback is gone (the caller asked a process of ours that has stopped since) is no request:
        // answering it would send the reply back, and a caller that does the same keeps both in a loop (assistant 1.9.0
        // after its own update, 2026-11-13: about 25 empty "ask" a second)
        if (obj?.callback?.ack) {
            this.log.debug(`Ignoring a late reply from ${obj.from} to "${obj.command}"`);
            return;
        }
        // output and end of a command on the host (an update of an adapter)
        if (this.hostCommands.onMessage(obj)) {
            return;
        }
        if (obj?.command === 'getHealth') {
            // page "Health" of admin: the findings of the last full security check, at once (admin waits 10 s)
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, this.healthAnswer(), obj.callback);
            }
            return;
        }
        if (obj?.command === 'listModels') {
            // model field of the admin page; needs no running agent, and an API key only for a custom server
            let options = [];
            try {
                const form = await this.providerForm(obj.message);
                options = await listModels(form.provider, {
                    baseUrl: form.baseUrl,
                    apiKey: form.provider === 'custom' ? await resolveApiKey(this, form) : '',
                });
            } catch (e) {
                this.log.debug(`No model list: ${e.message}`);
            }
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, options, obj.callback);
            }
            return;
        }
        if (obj?.command === 'testConnection') {
            // button of the admin page: one short question with the unsaved values of the form
            let answer;
            try {
                answer = { result: await this.testConnection(await this.providerForm(obj.message)) };
            } catch (e) {
                answer = { error: e.message };
            }
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, answer, obj.callback);
            }
            return;
        }
        if (obj?.command === 'importInstances') {
            // button of the admin page: jsonData sends the unsaved table, "native" in the answer (useNative) replaces it
            let answer;
            try {
                const { rows, added } = await this.writeRulesWithInstances(Object(obj.message).writeRules);
                answer = { native: { writeRules: rows } };
                this.log.info(`Write permissions: ${added} installed instance(s) added to the table (not saved yet)`);
            } catch (e) {
                answer = { error: e.message };
            }
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, answer, obj.callback);
            }
            return;
        }
        if (obj?.command === 'toggleColumn') {
            // buttons above the table "Write permissions": one checkbox column for all rows, like importInstances
            let answer;
            try {
                const message = Object(obj.message);
                answer = { native: { writeRules: toggleColumn(message.writeRules, String(message.column)) } };
            } catch (e) {
                answer = { error: e.message };
            }
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, answer, obj.callback);
            }
            return;
        }
        if (
            [
                'chatHistory',
                'chatSend',
                'chatConfirm',
                'chatNew',
                'chatConversations',
                'chatJobStop',
                'chatJobResume',
            ].includes(String(obj?.command))
        ) {
            let answer;
            try {
                answer = await this.onAdminChat(obj.command, adminUser(obj), Object(obj.message));
            } catch (e) {
                answer = { error: e.message };
            }
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, answer, obj.callback);
            }
            return;
        }
        if (BACKUP_COMMANDS.includes(String(obj?.command))) {
            // tab "Backup" of the admin page
            let answer;
            try {
                answer = await this.onBackupCommand(String(obj.command), Object(obj.message));
            } catch (e) {
                answer = { error: e.message };
            }
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, answer, obj.callback);
            }
            return;
        }
        if (obj?.command === 'testDocs') {
            // block "Documentation search" of the tab "General", with the unsaved values of the form
            let answer;
            try {
                answer = {
                    result: await testDocs(docsSettings({ ...this.config, ...Object(obj.message) }), this.fetch),
                };
            } catch (e) {
                this.log.debug(`testDocs: ${e.message}`);
                answer = { error: e.message };
            }
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, answer, obj.callback);
            }
            return;
        }
        if (obj?.command === 'listSpeechModels' || obj?.command === 'testSpeech') {
            // block "Speech recognition" of the tab "Messengers", with the unsaved values of the form
            let answer;
            try {
                const form = { ...this.config, ...Object(obj.message) };
                if (obj.command === 'listSpeechModels') {
                    answer = await listSpeechModels(speechSettings(form), this.fetch);
                } else {
                    const started = Date.now();
                    const settings = await this.speechSettingsOf(form);
                    await transcribe(settings, silenceWav(), 'test.wav', this.fetch);
                    answer = {
                        result: `OK: ${settings.model} answered in ${((Date.now() - started) / 1000).toFixed(1)} s`,
                    };
                }
            } catch (e) {
                this.log.debug(`${obj.command}: ${e.message}`);
                answer = obj.command === 'listSpeechModels' ? [] : { error: e.message };
            }
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, answer, obj.callback);
            }
            return;
        }
        if (obj?.command === 'listTimeZones') {
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, timeZoneOptions(), obj.callback);
            }
            return;
        }
        if (obj?.command === 'listMessengerInstances') {
            let options = [];
            try {
                options = await this.messengerInstanceOptions();
            } catch (e) {
                this.log.debug(`No list of messenger instances: ${e.message}`);
            }
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, options, obj.callback);
            }
            return;
        }
        if (!obj || obj.command !== 'ask') {
            return;
        }
        let result;
        try {
            const message = typeof obj.message === 'string' ? { text: obj.message } : obj.message || {};
            const { images, dropped } = askImages(message.images);
            if (dropped.length) {
                this.log.warn(`ask from ${obj.from}: ${dropped.join('; ')}, not sent to the model`);
            }
            const text = String(message.text || '');
            if (!text && !images.length) {
                throw new Error('Missing "text"');
            }
            const requestId =
                message.requestId || requestIdFor(crypto, Date.now(), text || `${images.length} image(s)`);
            const target = sendToTarget(obj.from, message);
            const key = this.chatKeyOf(target);
            const named = String(message.language ?? '')
                .trim()
                .toLowerCase()
                .slice(0, 10);
            // ioBroker.assistant names the language its satellites listen in, also for a Russian question: the
            // letters of the question (without the context the caller puts in front) tell better
            const heard = named ? scriptLanguage(spokenAnswer(text)) : '';
            // a bare yes or no tells no language ("Да" came back as "Yeah."): the conversation keeps the one it has
            const earlier = key && !heard && isBareAnswer(text) ? this.callerLanguages.get(key) : '';
            const language = earlier || (heard && heard !== named.split('-')[0] ? heard : named);
            if (key && language) {
                this.callerLanguages.set(key, language);
            }
            const voice = key ? callerVoice(obj.from, message) : undefined;
            if (voice) {
                this.callerVoices.set(key, voice);
            }
            let run;
            if (key && this.textConfirmations.has(key)) {
                // the answer to a question of the agent: decided here, not by the model
                const yes = isYes(text);
                // what was heard, so a "no" the user did not say can be traced (speech recognition: "Ja" → "Я")
                this.log.info(
                    `Answer by text in ${key}: "${spokenAnswer(text).slice(0, 100)}" → ${yes ? 'yes' : 'no'}`,
                );
                run = this.textConfirmations.decide(key, yes);
            } else {
                const question = images.length ? [...(text ? [{ type: 'text', text }] : []), ...images] : text;
                // a caller that speaks the answer needs its language (lib/answer-language.js)
                const content = message.language ? withLanguageReminder(question) : question;
                run = this.ask(content, String(requestId), target);
            }
            // a conversation of its own may get a question to confirm before the answer
            const answer = key ? await this.textConfirmations.answerOf(key, run) : await run;
            // not into the answer: a satellite would speak it; the caller may show it
            const warning = this.limitWarning();
            // the mark of the language rule (lib/answer-language.js) becomes a field; without one the field is missing
            const spoken = takeLanguage(answer);
            // without a mark the letters still tell Russian, Ukrainian and Chinese
            const byLetters = message.language && !spoken.language ? scriptLanguage(spoken.text) : '';
            if (byLetters) {
                spoken.language = byLetters;
            }
            if (message.language) {
                // a different language than the caller listens in is worth a line: its voice must change
                const asked = String(message.language).toLowerCase();
                const how = byLetters ? ' (by its letters, no mark)' : '';
                const line = `Answer to ${String(obj.from).replace(/^system\.adapter\./, '')} in ${spoken.language ? `${spoken.language}${how}` : 'an unknown language (no mark)'}${spoken.language && !asked.startsWith(spoken.language) ? `, it listens in ${asked}` : ''}`;
                if (spoken.language && spoken.language !== asked.split('-')[0]) {
                    this.log.info(line);
                } else {
                    this.log.debug(line);
                }
            }
            result = {
                answer: spoken.text,
                ...(spoken.language ? { language: spoken.language } : {}),
                ...(warning ? { warning } : {}),
            };
        } catch (e) {
            result = {
                error: this.stopping
                    ? 'Interrupted by shutdown; the request continues after the next start'
                    : e.message,
            };
        }
        if (obj.callback) {
            this.sendTo(obj.from, obj.command, result, obj.callback);
        }
    }

    /** @param {() => void} callback called when everything is stopped */
    onUnload(callback) {
        this.stopping = true;
        this.clearTimeout(this.backupTimer);
        this.clearTimeout(this.securityTimer);
        this.clearTimeout(this.securityAfterInstall);
        this.clearTimeout(this.suggestTimer);
        this.clearTimeout(this.behaviourTimer);
        this.clearTimeout(this.recorderCheck);
        if (this.behaviourInterval) {
            this.clearInterval(this.behaviourInterval);
        }
        this.behaviour?.save();
        this.watches.stop();
        this.jobs.stop();
        this.textConfirmations.stop();
        this.photos.stop();
        this.helpRegistry?.stop();
        const done = async () => {
            try {
                await this.harness?.close(this.context);
            } catch (e) {
                this.log.error(`Closing the harness failed: ${e.message}`);
            }
            // a script still running resumes with the sandbox of the next start
            await this.codemodeSandbox?.close().catch(() => undefined);
            try {
                await this.pendingWrite;
                await this.setStateAsync('info.connection', { val: false, ack: true });
            } finally {
                callback();
            }
        };
        void done();
    }
}

if (require.main !== module) {
    module.exports = options => new PiAgent(options);
} else {
    new PiAgent();
}
