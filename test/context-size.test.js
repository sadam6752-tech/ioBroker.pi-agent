'use strict';

// Limit of the context of a request (lib/context-size.js): the compaction policy for pi-durable and the debug line.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
    MIN_CONTEXT_TOKENS,
    DEFAULT_RESERVE_TOKENS,
    contextLimitOf,
    compactionPolicyFor,
    contextTokensOf,
    usageLine,
} = require('../lib/context-size');
const { startAgent, stopAgent, waitFor } = require('./helpers/agent-harness');

test('the setting: 0 or nothing means no limit, small values are raised to the minimum', () => {
    assert.equal(contextLimitOf(0), 0);
    assert.equal(contextLimitOf(''), 0);
    assert.equal(contextLimitOf(undefined), 0);
    assert.equal(contextLimitOf(-5), 0);
    assert.equal(contextLimitOf(1000), MIN_CONTEXT_TOKENS);
    assert.equal(contextLimitOf('40000'), 40000);
    assert.equal(contextLimitOf(40000.7), 40000);
});

test('the policy: summarised after the answer from three quarters on, before it only near the window', () => {
    const policy = compactionPolicyFor(40000, 128000);
    assert.deepEqual(policy, {
        reserveTokens: DEFAULT_RESERVE_TOKENS,
        keepRecentTokens: 12000,
        backgroundTokens: 0,
        afterAnswer: 30000,
    });
    // the harness compacts blocking above contextWindow - reserveTokens: the window of the model, not the limit
    assert.equal(128000 - policy.reserveTokens, 128000 - 16384);
    assert.equal(contextTokensOf({ input: 10, output: 5, cacheRead: 100, cacheWrite: 20 }), 135);
    assert.equal(contextTokensOf(undefined), 0);
});

test('no policy without a limit, without a window, or when the window allows no smaller context', () => {
    assert.equal(compactionPolicyFor(0, 128000), null);
    assert.equal(compactionPolicyFor(40000, 0), null);
    assert.equal(compactionPolicyFor(40000, 50000), null);
    assert.equal(compactionPolicyFor(200000, 128000), null);
});

test('the debug line shows the context, the share from the cache, the answer and the cost', () => {
    const line = usageLine('deepseek/deepseek-flash', {
        input: 2000,
        output: 120,
        cacheRead: 48000,
        cacheWrite: 0,
        cost: { total: 0.00089 },
    });
    assert.equal(
        line,
        'Model call deepseek/deepseek-flash: context 50000 tokens (48000 from the cache = 96 %, 2000 new), answer 120, cost $0.00089',
    );
    assert.match(
        usageLine('x/y', undefined),
        /context 0 tokens \(0 from the cache = 0 %, 0 new\), answer 0, cost \$0\.00000/,
    );
    assert.match(usageLine('x/y', { input: 10, cacheWrite: 90 }), /90 written to the cache/);
});

test('through main.js: the limit reaches the harness, and every model call is in the debug log', async () => {
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const { startAgent, stopAgent } = require('./helpers/agent-harness');
    const f = await import('@earendil-works/pi-ai/providers/faux');
    const { agent } = await startAgent({
        dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'pi-agent-context-')),
        config: { contextTokens: 30000 },
        responses: [f.fauxAssistantMessage('done')],
    });
    const answer = await new Promise(resolve => {
        const sendTo = agent.sendTo.bind(agent);
        agent.sendTo = (to, cmd, reply) => {
            agent.sendTo = sendTo;
            resolve(reply);
        };
        agent.onMessage({
            command: 'ask',
            message: { text: 'hello', conversation: 'chat' },
            from: 'system.adapter.assistant.0',
            callback: { id: 1 },
        });
    });
    assert.deepEqual(answer, { answer: 'done' });
    const lines = agent.logs.map(([level, msg]) => `${level} ${msg}`);
    assert.ok(
        lines.some(line => /^info .*(stays below 30000 tokens|Context limit 30000 tokens)/.test(line)),
        lines.join('\n'),
    );
    assert.ok(
        lines.some(line => /^debug Model call .*: context \d+ tokens .*answer \d+, cost \$/.test(line)),
        lines.join('\n'),
    );
    await stopAgent(agent);
});

/** The faux model: an answer "ok", or a summary when the harness asks for one (optionally slow). */
function model(f, calls, summaryMs = 0) {
    return context => {
        const summary = JSON.stringify(context).includes('context summarization assistant');
        calls.push(summary ? 'summary' : 'answer');
        const message = f.fauxAssistantMessage(summary ? '## Goal\nSmall talk.' : 'ok');
        return summary && summaryMs ? new Promise(resolve => setTimeout(() => resolve(message), summaryMs)) : message;
    };
}

/** "ask" of a voice assistant, resolved with the answer. */
function ask(agent, text) {
    return new Promise(resolve => {
        const sendTo = agent.sendTo.bind(agent);
        agent.sendTo = (to, cmd, reply) => {
            agent.sendTo = sendTo;
            resolve(reply);
        };
        agent.onMessage({
            command: 'ask',
            message: { text, conversation: 'chat' },
            from: 'system.adapter.assistant.0',
            callback: { id: 1 },
        });
    });
}

/** Context tokens of the model calls for answers, from the debug log. */
const contexts = agent =>
    agent.logs.map(([, m]) => /Model call .*: context (\d+) tokens/.exec(m)).flatMap(m => (m ? [Number(m[1])] : []));
const summaries = agent => agent.logs.filter(([, m]) => m.startsWith('Summarising the older part')).length;

// with contextTokens 24000 a conversation is summarised after an answer from 18000 tokens on; ~4 characters a token
// the first request stays below, the second crosses it; the summary takes the first and keeps the second (30 % of the
// limit is kept verbatim)
const BIG = 'word '.repeat(8000); // about 10000 tokens
const MID = 'more '.repeat(6400); // about 8000 tokens

test('crossing the threshold: the answer comes first, the summary after it; the next request is shorter', async () => {
    const f = await import('@earendil-works/pi-ai/providers/faux');
    const calls = [];
    const { agent } = await startAgent({
        dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'pi-agent-context-')),
        config: { contextTokens: 24000 },
        responses: Array.from({ length: 10 }, () => model(f, calls)),
    });
    assert.deepEqual(await ask(agent, BIG), { answer: 'ok' });
    assert.deepEqual(await ask(agent, MID), { answer: 'ok' });
    // the answer did not wait for a summary
    assert.deepEqual(calls.slice(0, 2), ['answer', 'answer']);
    await waitFor(
        async () => agent.logs.some(([, m]) => /^Summarised in background in \d+\.\d s/.test(m)),
        'the summary',
    );
    assert.deepEqual(calls, ['answer', 'answer', 'summary']);
    assert.ok(
        agent.logs.some(([l, m]) => l === 'debug' && /^Summarising the older part .*\(after the answer\)/.test(m)),
    );
    assert.ok(!agent.logs.some(([l, m]) => l === 'info' && /summarising before the answer/.test(m)));
    const before = contexts(agent).at(-1);
    assert.ok(before > 18000, String(before));
    await ask(agent, 'and now?');
    assert.ok(contexts(agent).at(-1) < 18000, `the next request starts shorter: ${contexts(agent).join(', ')}`);
    assert.equal(calls.at(-1), 'answer');
    await stopAgent(agent);
});

test('a request during the summary is answered at once with the old history; one summary at a time', async () => {
    const f = await import('@earendil-works/pi-ai/providers/faux');
    const calls = [];
    const { agent } = await startAgent({
        dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'pi-agent-context-')),
        config: { contextTokens: 24000 },
        responses: Array.from({ length: 10 }, () => model(f, calls, 1500)),
    });
    await ask(agent, BIG);
    await ask(agent, MID);
    await waitFor(async () => calls.includes('summary'), 'the summary to start');
    const started = Date.now();
    assert.deepEqual(await ask(agent, 'still there?'), { answer: 'ok' });
    assert.ok(Date.now() - started < 1200, `not waiting for the summary: ${Date.now() - started} ms`);
    assert.equal(agent.compacting.size, 1, 'the summary still runs');
    assert.ok(contexts(agent).at(-1) > 18000, 'answered with the old history');
    assert.equal(summaries(agent), 1, 'no second summary while one runs');
    await waitFor(async () => agent.compacting.size === 0, 'the summary to end', 10000);
    assert.ok(agent.logs.some(([, m]) => /^Summarised in background/.test(m)));
    await ask(agent, 'and now?');
    assert.ok(contexts(agent).at(-1) < 18000, `summary placed after the request: ${contexts(agent).join(', ')}`);
    assert.deepEqual(calls, ['answer', 'answer', 'summary', 'answer', 'answer']);
    await stopAgent(agent);
});

test('above the window of the model the summary still comes before the answer', async () => {
    const f = await import('@earendil-works/pi-ai/providers/faux');
    const calls = [];
    const { agent } = await startAgent({
        dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'pi-agent-context-')),
        config: { contextTokens: 24000 },
        responses: Array.from({ length: 10 }, () => model(f, calls)),
    });
    await ask(agent, 'hello');
    // the faux model has a window of 128000 tokens: this request alone would leave no room for the answer
    assert.deepEqual(await ask(agent, 'word '.repeat(92000)), { answer: 'ok' });
    assert.deepEqual(calls.slice(0, 3), ['answer', 'summary', 'answer']);
    assert.ok(
        agent.logs.some(
            ([l, m]) => l === 'info' && /reached the window of the model: summarising before the answer/.test(m),
        ),
    );
    await stopAgent(agent);
});
