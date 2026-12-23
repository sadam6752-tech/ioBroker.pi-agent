'use strict';

const crypto = require('node:crypto');
const {
    parseRequest,
    splitMessage,
    markdownToTelegramHtml,
    isWellFormedHtml,
    escapeHtml,
    TELEGRAM_INSTRUCTIONS,
} = require('./telegram');
const { scriptQuestion } = require('./scripts');

/** How long a confirmation waits for a button press. */
const CONFIRM_TIMEOUT_MS = 10 * 60_000;

const MAX_INSTRUCTIONS =
    'This conversation is a chat in the MAX messenger. Keep answers short. Write plain text only: no Markdown, no tables, no headings. A message that starts with 🎤 is a voice message turned into text by speech recognition: it can contain misheard words, so go by what was most likely meant.';

/**
 * The question of a confirmation in a messenger chat.
 *
 * @param {string} id state to write, or instance to restart or to send a command to
 * @param {unknown} val value to write, or the command
 * @param {string | undefined} action "restart", "sendTo", "update", "scriptSave", "scriptEnable", "scriptRevert",
 *     else a write
 * @param {(part: string) => string} mark how an id or a value is shown, e.g. as code
 * @param {(text: string) => string} [pre] how the diff of a script is shown, e.g. as a block of code
 * @returns {string} question
 */
function confirmQuestion(id, val, action, mark, pre = text => text) {
    if (String(action).startsWith('script')) {
        // a message of Telegram has at most 4096 characters
        return scriptQuestion(String(action), Object(val), { mark, pre, maxDiff: 3000 });
    }
    if (action === 'restart') {
        return `⚠️ Restart instance ${mark(id)}?`;
    }
    if (action === 'update') {
        return `⚠️ Update the adapter ${mark(id)}: ${mark(String(val))}?`;
    }
    if (action === 'sendTo') {
        return `⚠️ Send the command ${mark(String(val))} to ${mark(id)}?`;
    }
    if (action === 'securityAccept') {
        return `🛡️ Accept the security finding ${mark(id)}, without further warnings for it?`;
    }
    return `⚠️ Set ${mark(id)} to ${mark(JSON.stringify(val))}?`;
}

/**
 * Markdown of the model as plain text, for a messenger that shows Markdown literally.
 *
 * @param {string} text Markdown
 * @returns {string} plain text
 */
function markdownToPlain(text) {
    return text
        .replace(/```[^\n]*\n?([\s\S]*?)```/g, '$1')
        .replace(/`([^`\n]+)`/g, '$1')
        .replace(/^#{1,6}\s+/gm, '')
        .replace(/\*\*([^*\n]+)\*\*/g, '$1')
        .replace(/__([^_\n]+)__/g, '$1')
        .replace(/\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g, '$1 ($2)');
}

/**
 * Whether the raw telegram message (communicate.requestRaw) of this request carries photos: its text is then their
 * caption, and the photos are still being downloaded.
 *
 * @param {unknown} raw value of communicate.requestRaw (JSON)
 * @param {unknown} messageId value of communicate.requestMessageId
 * @returns {boolean} true for the caption of a photo
 */
function hasPhotos(raw, messageId) {
    if (typeof raw !== 'string' || !raw.includes('"photo"')) {
        return false;
    }
    try {
        const msg = JSON.parse(raw);
        return Array.isArray(msg?.photo) && msg.photo.length > 0 && String(msg.message_id) === String(messageId);
    } catch {
        return false;
    }
}

/**
 * The data of an inline button as the telegram adapter writes it to communicate.request: a namespace, a colon and
 * more without spaces, such as "movieswipe:lampa:tmdb-tv-299167" or "pi-agent:yes". A link ("https://…") has a slash
 * and does not match.
 */
const CALLBACK_DATA = /^[a-z][\w.-]*:[\w:.-]+$/i;

/**
 * Whether this telegram request is the press of an inline button (a callback query) and not a typed message. The
 * telegram adapter writes the button data to communicate.request like a message, so a button of another adapter or
 * script would reach the model. The raw update (communicate.requestRaw, only with "Store raw request" in its settings)
 * tells it for sure; without it the shape of the text decides.
 *
 * @param {unknown} raw value of communicate.requestRaw (JSON)
 * @param {unknown} messageId value of communicate.requestMessageId
 * @param {string} text text of the request
 * @returns {boolean} true for a button press
 */
function isButtonPress(raw, messageId, text) {
    if (typeof raw === 'string' && raw) {
        try {
            const update = JSON.parse(raw);
            if (typeof update?.data === 'string' && update.chat_instance !== undefined) {
                // a callback query; requestMessageId is the id of the message that carries the button
                if (update.data.trim() === text && String(update.message?.message_id) === String(messageId)) {
                    return true;
                }
            } else if (update && String(update.message_id) === String(messageId)) {
                return false; // the raw message of this very request: typed by the user
            }
        } catch {
            // an unreadable raw value: decide by the text
        }
    }
    return CALLBACK_DATA.test(text);
}

/**
 * Messenger adapters the agent can chat through: they receive messages in <instance>.communicate.request
 * ("[name]text", the ids in requestChatId/requestUserId/requestMessageId, as the telegram adapter writes it).
 *
 * @param {object} adapter the pi-agent adapter (sendTo, sendToAsync, getForeignStatesAsync, log)
 * @returns {Record<string, object>} driver per adapter name
 */
function createDrivers(adapter) {
    const telegram = {
        label: 'Telegram',
        instructions: TELEGRAM_INSTRUCTIONS,
        /** the telegram adapter saves voice messages and names the file in communicate.pathFile */
        voiceMessages: true,
        /** photos too ("Save files" in its settings), the caption first, then one pathFile per photo and size */
        photoMessages: true,
        /** its settings "Save files" and "Delete received files after (days)" matter for photos */
        photoSettings: true,

        /**
         * @param {string} instance telegram instance
         * @param {unknown} value value of communicate.request
         */
        async readRequest(instance, value) {
            const base = `${instance}.communicate`;
            const meta = await adapter.getForeignStatesAsync([
                `${base}.requestChatId`,
                `${base}.requestUserId`,
                `${base}.requestMessageId`,
                `${base}.users`,
                `${base}.requestRaw`,
            ]);
            const chatId = meta[`${base}.requestChatId`]?.val;
            const userId = meta[`${base}.requestUserId`]?.val;
            let users = {};
            try {
                users = JSON.parse(String(meta[`${base}.users`]?.val || '{}'));
            } catch {
                // the user list is only used to resolve user names
            }
            const known = users[String(userId)];
            const messageId = meta[`${base}.requestMessageId`]?.val;
            const request = parseRequest(value);
            return {
                ...request,
                chatId: chatId === null || chatId === undefined || chatId === '' ? '' : String(chatId),
                messageId,
                withPhotos: hasPhotos(meta[`${base}.requestRaw`]?.val, messageId),
                buttonPress: isButtonPress(meta[`${base}.requestRaw`]?.val, messageId, request.text),
                sender: { userId, userName: known?.userName, firstName: known?.firstName, known: Boolean(known) },
            };
        },

        /**
         * @param {string} instance telegram instance
         * @param {string} chatId chat
         * @param {string} text answer (Markdown)
         */
        send(instance, chatId, text) {
            for (const part of splitMessage(text)) {
                // Telegram shows Markdown literally; its HTML mode renders bold, italic, code and links.
                // The telegram adapter does not report a rejected message back, so only well-formed HTML is sent.
                const html = markdownToTelegramHtml(part);
                if (isWellFormedHtml(html)) {
                    adapter.sendTo(instance, 'send', { text: html, chatId, parse_mode: 'HTML' });
                } else {
                    adapter.log.warn('Telegram: the answer could not be converted to valid HTML; sent as plain text');
                    adapter.sendTo(instance, 'send', { text: part, chatId });
                }
            }
        },

        /**
         * @param {string} instance telegram instance
         * @param {string} chatId chat
         * @param {string} id state to write, or instance to restart or to send a command to
         * @param {unknown} val value to write, or the command
         * @param {string} [action] "restart", "sendTo", else a write
         * @returns {Promise<string>} "yes", "no" or "timeout"
         */
        async confirm(instance, chatId, id, val, action) {
            const question = confirmQuestion(
                id,
                val,
                action,
                part => `<code>${escapeHtml(part)}</code>`,
                diff => `<pre>${escapeHtml(diff)}</pre>`,
            );
            const answer = await adapter.sendToAsync(
                instance,
                'ask',
                {
                    text: question,
                    chatId,
                    parse_mode: 'HTML',
                    reply_markup: {
                        inline_keyboard: [
                            [
                                { text: '✅ Yes', callback_data: 'pi-agent:yes' },
                                { text: '❌ No', callback_data: 'pi-agent:no' },
                            ],
                        ],
                    },
                },
                { timeout: CONFIRM_TIMEOUT_MS },
            );
            if (String(answer) === '__timeout__') {
                return 'timeout';
            }
            // the telegram adapter answers with the pressed button (a callback query with "data")
            return Object(answer).data === 'pi-agent:yes' ? 'yes' : 'no';
        },

        /**
         * A message with buttons that stay valid: a press comes back as the text of a request (parseButton of
         * lib/habit-suggestions.js).
         *
         * @param {string} instance telegram instance
         * @param {string} chatId chat
         * @param {string} text plain text
         * @param {Array<{ text: string, data: string }>} buttons one row of buttons
         */
        sendButtons(instance, chatId, text, buttons) {
            adapter.sendTo(instance, 'send', {
                text,
                chatId,
                reply_markup: { inline_keyboard: [buttons.map(b => ({ text: b.text, callback_data: b.data }))] },
            });
        },

        /**
         * Without this answer Telegram shows a progress bar on the button.
         *
         * @param {string} instance telegram instance
         * @param {{ chatId: string }} request request of the button
         * @param {string} text short text
         */
        answerButton(instance, request, text) {
            adapter.sendTo(instance, 'send', {
                chatId: request.chatId,
                answerCallbackQuery: { text, showAlert: false },
            });
        },

        /**
         * A pressed inline button arrives in communicate.request like a message. The agent's own confirmation buttons
         * are answered through "ask"; buttons of other adapters (movieswipe, scripts) are theirs to handle. Neither is
         * a message for the model.
         *
         * @param {string} instance telegram instance
         * @param {{ text: string, buttonPress?: boolean }} request request
         * @returns {boolean} true for a button press
         */
        takeButton(instance, request) {
            if (!request.buttonPress) {
                return false;
            }
            adapter.log.debug(`Telegram ${instance}: button "${request.text}" pressed, not a message for the agent`);
            return true;
        },
    };

    /** Confirmations of the MAX driver that wait for a button press: "<instance>/<chat>" -> waiter. */
    const waiting = new Map();

    const max = {
        label: 'MAX',
        instructions: MAX_INSTRUCTIONS,
        /** max 0.1.13 and newer save voice messages and name the file in communicate.pathFile, like telegram */
        voiceMessages: true,
        /** and photos: all photos of a message first, then its caption in communicate.request */
        photoMessages: true,

        /**
         * @param {string} instance max instance
         * @param {unknown} value value of communicate.request
         */
        async readRequest(instance, value) {
            const base = `${instance}.communicate`;
            const meta = await adapter.getForeignStatesAsync([
                `${base}.requestChatId`,
                `${base}.requestUserId`,
                `${base}.requestMessageId`,
            ]);
            const group = meta[`${base}.requestChatId`]?.val;
            const userId = meta[`${base}.requestUserId`]?.val;
            const hasUser = userId !== null && userId !== undefined && userId !== '';
            // requestChatId is 0 in a private dialog: the answer goes to the user ("u<user id>")
            const chatId = group && Number(group) !== 0 ? String(group) : hasUser ? `u${userId}` : '';
            // users.<id> exists for users who wrote to the bot privately; group members are known by id only
            const name = hasUser ? await adapter.getForeignStatesAsync([`${instance}.users.${userId}.username`]) : {};
            const known = name[`${instance}.users.${userId}.username`];
            return {
                ...parseRequest(value),
                chatId,
                messageId: meta[`${base}.requestMessageId`]?.val || undefined,
                sender: { userId, firstName: known?.val ? String(known.val) : undefined, known: Boolean(known) },
            };
        },

        /**
         * @param {string} instance max instance
         * @param {string} chatId "u<user id>" for a private dialog, else the group chat id
         * @param {string} text answer (Markdown)
         * @param {Array} [keyboard] buttons below the message
         */
        send(instance, chatId, text, keyboard) {
            const to = chatId.startsWith('u') ? { userId: chatId.slice(1) } : { chatId };
            const parts = splitMessage(markdownToPlain(text));
            parts.forEach((part, i) => {
                const last = i === parts.length - 1;
                adapter.sendTo(instance, 'send', { ...to, text: part, ...(keyboard && last ? { keyboard } : {}) });
            });
        },

        /**
         * A message with buttons that stay valid, see the telegram driver.
         *
         * @param {string} instance max instance
         * @param {string} chatId chat
         * @param {string} text plain text
         * @param {Array<{ text: string, data: string }>} buttons one row of buttons
         */
        sendButtons(instance, chatId, text, buttons) {
            max.send(instance, chatId, text, [buttons.map(b => ({ text: b.text, callback: b.data }))]);
        },

        /**
         * @param {string} instance max instance
         * @param {{ sender: { userId: unknown } }} request request of the button
         * @param {string} text short text
         */
        answerButton(instance, request, text) {
            adapter.sendTo(instance, 'answerCallback', { userId: request.sender.userId, text });
        },

        /**
         * MAX has no "ask": the buttons carry a payload that comes back as a message, see takeButton.
         *
         * @param {string} instance max instance
         * @param {string} chatId chat
         * @param {string} id state to write, or instance to restart or to send a command to
         * @param {unknown} val value to write, or the command
         * @param {string} [action] "restart", "sendTo", else a write
         * @returns {Promise<string>} "yes", "no" or "timeout"
         */
        confirm(instance, chatId, id, val, action) {
            const key = `${instance}/${chatId}`;
            waiting.get(key)?.resolve('no'); // an older question of this chat is answered by the newer one
            const nonce = crypto.randomBytes(4).toString('hex');
            return new Promise(resolve => {
                // a timer of the adapter: js-controller clears it when the instance stops
                const timer = adapter.setTimeout(() => finish('timeout'), CONFIRM_TIMEOUT_MS);
                const finish = answer => {
                    adapter.clearTimeout(timer);
                    if (waiting.get(key)?.nonce === nonce) {
                        waiting.delete(key);
                    }
                    resolve(answer);
                };
                waiting.set(key, { nonce, resolve: finish });
                max.send(
                    instance,
                    chatId,
                    confirmQuestion(id, val, action, part => part),
                    [
                        [
                            { text: '✅ Yes', callback: `pi-agent:yes:${nonce}` },
                            { text: '❌ No', callback: `pi-agent:no:${nonce}` },
                        ],
                    ],
                );
            });
        },

        /**
         * A button of a confirmation was pressed: its payload arrives like a message.
         *
         * @param {string} instance max instance
         * @param {{ chatId: string, text: string, sender: { userId: unknown } }} request request
         * @returns {boolean} true when the request was a button of the agent (and must not go to the model)
         */
        takeButton(instance, request) {
            const match = /^pi-agent:(yes|no):([0-9a-f]+)$/.exec(request.text.trim());
            if (!match) {
                return false;
            }
            const waiter = waiting.get(`${instance}/${request.chatId}`);
            if (waiter?.nonce === match[2]) {
                waiter.resolve(match[1]);
                adapter.sendTo(instance, 'answerCallback', {
                    userId: request.sender.userId,
                    text: match[1] === 'yes' ? '✅' : '❌',
                });
            }
            return true; // an outdated button is dropped as well
        },
    };

    return { telegram, max };
}

/**
 * Adapter name of an instance: "telegram.0" -> "telegram".
 *
 * @param {string} instance instance id
 * @returns {string} adapter name
 */
function messengerType(instance) {
    return instance.slice(0, instance.lastIndexOf('.'));
}

/** Adapters with a driver, for the instance list of the admin page. */
const MESSENGER_ADAPTERS = ['telegram', 'max'];

module.exports = {
    createDrivers,
    messengerType,
    markdownToPlain,
    isButtonPress,
    MESSENGER_ADAPTERS,
    MAX_INSTRUCTIONS,
};
