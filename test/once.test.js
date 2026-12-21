'use strict';

// sendTo "ask" with `once: true`: a question on its own (the summary of the health page of admin) starts its
// conversation anew. With the earlier summaries in the history, a model repeated them and then wrote garbled text.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startAgent, stopAgent, NAMESPACE } = require('./helpers/agent-harness');
const { queuedPurges } = require('../lib/purge');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pi-agent-once-'));
const faux = () => import('@earendil-works/pi-ai/providers/faux');

/** "ask" of another adapter, resolved with the answer. */
function ask(agent, message) {
    return new Promise(resolve => {
        const sendTo = agent.sendTo.bind(agent);
        agent.sendTo = (to, cmd, reply) => {
            agent.sendTo = sendTo;
            resolve(reply);
        };
        agent.onMessage({ command: 'ask', message, from: 'system.adapter.admin.0', callback: { id: 1 } });
    });
}

/** The faux model answers "ok" and keeps what it was given. */
async function agentSeeing(dataDir) {
    const f = await faux();
    const seen = [];
    const answer = context => {
        seen.push(JSON.stringify(context.messages));
        return f.fauxAssistantMessage('ok');
    };
    const { agent, db } = await startAgent({ dataDir, responses: [answer, answer, answer, answer] });
    return { agent, db, seen };
}

const chats = db => JSON.parse(db.states[`${NAMESPACE}.telegram.chats`]?.val || '{}');

test('once: the conversation starts anew, the old one is deleted at the next start', async () => {
    const dataDir = tmp();
    const { agent, db, seen } = await agentSeeing(dataDir);
    const key = 'sendTo:admin.0/admin-mio-summary';
    assert.deepEqual(await ask(agent, { text: 'first summary', conversation: 'admin-mio-summary', once: true }), {
        answer: 'ok',
    });
    const first = chats(db)[key];
    assert.ok(first, 'the conversation is kept until the next question');
    await ask(agent, { text: 'second summary', conversation: 'admin-mio-summary', once: true });
    assert.equal(seen.length, 2);
    assert.ok(seen[1].includes('second summary'));
    assert.ok(!seen[1].includes('first summary'), 'the first question does not go along');
    assert.notEqual(chats(db)[key], first, 'a new conversation');
    assert.deepEqual(queuedPurges(dataDir), [String(first)]);
    await stopAgent(agent);
});

test('once: without it the conversation keeps its history; without a name it uses "once", not the root', async () => {
    const { agent, db, seen } = await agentSeeing(tmp());
    await ask(agent, { text: 'first question', conversation: 'kitchen' });
    await ask(agent, { text: 'second question', conversation: 'kitchen' });
    assert.ok(seen[1].includes('first question'), 'a follow-up sees the earlier question');
    await ask(agent, { text: 'alone one', once: true });
    await ask(agent, { text: 'alone two', once: true });
    assert.ok(seen[3].includes('alone two'));
    assert.ok(!seen[3].includes('alone one'), 'the earlier question on its own does not go along');
    assert.ok(chats(db)['sendTo:admin.0/once'], 'the conversation "once" of the caller');
    assert.ok(chats(db)['sendTo:admin.0/kitchen'], 'the conversation of the follow-ups stays');
    await stopAgent(agent);
});
