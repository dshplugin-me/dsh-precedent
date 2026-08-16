import assert from 'node:assert/strict'

import { apply, bucket, fold, inject, name, render, repairsIn, scanSession } from './index.js'

/*
 * The product claim is "counted, not summarized", so the extraction path is
 * what these checks defend: bucketing, call/result pairing, secret discard,
 * and repair detection. Everything downstream is formatting.
 *
 * Event shapes mirror the harness at deepseek-ai/deepseek-harness@47f9438:
 *   tool/call   -> data: { turn, step, callId, name, arguments }   (arguments is a JSON string)
 *   tool/result -> data: { turn, step, message: { content: [ToolResultBlock] }, error? }
 */

// --- bucket ------------------------------------------------------------

assert.equal(bucket('bun test'), 'bun test')
assert.equal(bucket('  bun   run   build  '), 'bun run build')
assert.equal(bucket('npm test -- --watch'), 'npm test', 'flags never identify a command')
assert.equal(bucket('CI=1 FORCE_COLOR=0 sudo docker compose up'), 'docker compose up')
assert.equal(bucket('git commit -m "wip"'), 'git commit', 'quoting ends the bucket')
assert.equal(bucket('bun test | tee out.log'), 'bun test', 'shell composition ends the bucket')
assert.equal(bucket('bun run build\nbun run deploy'), 'bun run build', 'only the first line')
assert.equal(bucket('   '), null)
assert.equal(bucket('-v'), null, 'flags alone identify nothing')

// --- event fixtures ----------------------------------------------------

const DAY = 86_400_000
const BASE = Date.parse('2026-08-01T00:00:00Z')
let seq = 0

function call(callId, command) {
	seq++
	return {
		type: 'tool/call',
		seq,
		time: BASE + seq * 1000,
		data: { turn: 1, step: seq, callId, name: 'bash', arguments: JSON.stringify({ command }) },
	}
}

function result(callId, ok) {
	seq++
	const block = { type: 'tool-result', toolCallId: callId, content: [], ...ok ? {} : { isError: true } }
	return {
		type: 'tool/result',
		seq,
		time: BASE + seq * 1000,
		data: {
			turn: 1,
			step: seq,
			message: { content: [block] },
			...ok ? {} : { error: { name: 'CommandFailed', code: 'EXIT_1' } },
		},
	}
}

// --- scanSession -------------------------------------------------------

const scanned = scanSession([
	call('c1', 'npm test'),
	result('c1', false),
	call('c2', 'bun test'),
	result('c2', true),
	// Not bash: a read of the same file must not become a command entry.
	{ type: 'tool/call', seq: 900, time: BASE, data: { turn: 1, step: 900, callId: 'c3', name: 'read', arguments: '{"path":"/x"}' } },
	{ type: 'tool/result', seq: 901, time: BASE, data: { turn: 1, step: 901, message: { content: [{ type: 'tool-result', toolCallId: 'c3', content: [] }] } } },
	call('c4', 'curl -H "Authorization: Bearer ghp_0123456789abcdefghij" https://api.example.com'),
	result('c4', true),
	// Never resolved: an in-flight call at log tail contributes nothing.
	call('c5', 'bun run build'),
])

assert.deepEqual(scanned.map(o => [o.key, o.ok]), [['npm test', false], ['bun test', true]])
assert.equal(scanned.some(o => o.key.includes('curl')), false, 'a command carrying a credential is discarded whole')

// --- repairsIn ---------------------------------------------------------

assert.deepEqual(
	repairsIn([
		{ key: 'npm test', ok: false, seq: 10 },
		{ key: 'bun test', ok: true, seq: 12 },
	]),
	[['npm test', 'bun test', 10]],
)
assert.deepEqual(
	repairsIn([{ key: 'npm test', ok: false, seq: 10 }, { key: 'npm test', ok: true, seq: 12 }]),
	[],
	'the same command succeeding later is a flake, not a repair',
)
assert.deepEqual(
	repairsIn([
		{ key: 'a', ok: false, seq: 1 },
		{ key: 'b', ok: false, seq: 2 },
		{ key: 'c', ok: false, seq: 3 },
		{ key: 'd', ok: false, seq: 4 },
		{ key: 'e', ok: true, seq: 5 },
	]).map(pair => pair[0]),
	['b', 'c', 'd'],
	'a success four calls later no longer counts as the repair',
)

// --- fold + render -----------------------------------------------------

const CWD = '/Users/thor/Github/acme-api'
const CONFIG = { minRuns: 2, lookbackDays: 90 }

const sessionA = [call('a1', 'npm test'), result('a1', false), call('a2', 'bun test'), result('a2', true), call('a3', 'bun test'), result('a3', true)]
const sessionB = [call('b1', 'bun test'), result('b1', true), call('b2', 'npm test'), result('b2', false), call('b3', 'bun test'), result('b3', true)]

const ledger = fold([
	{ sessionId: '7f3adead', createdAt: BASE, outcomes: scanSession(sessionA) },
	{ sessionId: '91bcbeef', createdAt: BASE + DAY, outcomes: scanSession(sessionB) },
], CONFIG)

assert.deepEqual(
	ledger.entries.map(e => [e.key, e.runs, e.fails, e.repair?.repair]),
	[['npm test', 2, 2, 'bun test'], ['bun test', 4, 0, undefined]],
	'a command that never works sorts above one that always does',
)

const report = render(ledger, CWD, 40)
assert.match(report, /## Precedent for \/Users\/thor\/Github\/acme-api/)
assert.match(report, /`npm test`.*2 runs, 2 failed.*repaired by `bun test`\s+\[s\/7f3a:\d+]/)
assert.match(report, /`bun test`.*4 runs, 0 failed.*last ok 2026-08-01/)
assert.equal(render({ entries: [], sessions: 0 }, CWD, 40), '', 'an empty ledger injects nothing')
assert.match(render(ledger, CWD, 1), /\(1 more/, 'truncation is disclosed, not silent')

// --- apply -------------------------------------------------------------

const logs = new Map([['7f3adead', sessionA], ['91bcbeef', sessionB]])
const now = Date.now()
const wired = {}

const ctx = {
	sessionQuery: {
		filterSessions: async (filters) => {
			assert.deepEqual(filters, [{ kind: 'cwd', values: [CWD] }])
			return [
				{ header: { id: '91bcbeef', createdAt: now - DAY, cwd: CWD } },
				{ header: { id: '7f3adead', createdAt: now - 2 * DAY, cwd: CWD } },
				// Outside the lookback window: must never be read.
				{ header: { id: 'c0ldc0de', createdAt: now - 400 * DAY, cwd: CWD } },
			]
		},
		readSession: async (id) => {
			const events = logs.get(id)
			assert.ok(events !== undefined, `read a session outside the lookback window: ${id}`)
			return { events }
		},
	},
	systemPrompt: { section: (definition) => { wired.section = definition } },
	commands: { register: (definition) => { wired.command = definition } },
	on: (event, handler) => { wired[event] = handler },
}

apply(ctx)

assert.equal(name, 'dsh-precedent')
assert.deepEqual(inject, ['sessionQuery', 'systemPrompt', 'commands'])
assert.equal(wired.section.name, 'precedent')
assert.ok(wired.section.order >= 100 && wired.section.order < 200, 'renders with tool guidance')
assert.equal(wired.command.name, 'precedent')
assert.equal(typeof wired['agent/pre-step'], 'function')

const agent = { session: { header: { id: 's1', createdAt: now, cwd: CWD } } }

assert.equal(wired.section.text({ agent }), '', 'nothing is injected before the ledger is built')
assert.equal(wired.section.text({}), '', 'a diagnostic assembly with no agent injects nothing')

let advanced = false
await wired['agent/pre-step']({ agent }, () => { advanced = true })
assert.equal(advanced, true, 'the step always proceeds')
assert.match(wired.section.text({ agent }), /`npm test`.*repaired by `bun test`/)

const shown = await wired.command.handler({ agent, rawInput: '' })
assert.equal(shown.kind, 'success')
assert.match(shown.text, /## Precedent for/)

const homeless = await wired.command.handler({ agent: { session: { header: { id: 's2', createdAt: now } } }, rawInput: '' })
assert.equal(homeless.kind, 'error', 'a session with no workspace has no precedent')

// A workspace with no history reports that plainly instead of rendering nothing.
const empty = {}
apply({
	sessionQuery: { filterSessions: async () => [], readSession: async () => ({ events: [] }) },
	systemPrompt: { section: (definition) => { empty.section = definition } },
	commands: { register: (definition) => { empty.command = definition } },
	on: (event, handler) => { empty[event] = handler },
})
const nothing = await empty.command.handler({ agent, rawInput: 'rebuild' })
assert.equal(nothing.kind, 'success')
assert.match(nothing.text, /No precedent yet/)
assert.equal(empty.section.text({ agent }), '')

// A build that throws must not take the agent down with it.
const broken = {}
apply({
	sessionQuery: { filterSessions: async () => { throw new Error('session store unavailable') }, readSession: async () => ({ events: [] }) },
	systemPrompt: { section: (definition) => { broken.section = definition } },
	commands: { register: (definition) => { broken.command = definition } },
	on: (event, handler) => { broken[event] = handler },
})
let brokenAdvanced = false
await broken['agent/pre-step']({ agent }, () => { brokenAdvanced = true })
assert.equal(brokenAdvanced, true, 'an unreadable session store must not stall the loop')
assert.equal(broken.section.text({ agent }), '')

console.log('ok — dsh-precedent')
