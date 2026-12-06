import type { ClineMessage, ExtensionState } from "@roo-code/types"

import { ClineMessagesSync } from "../clineMessagesSync"

const message = (ts: number, text = `m${ts}`): ClineMessage => ({ ts, type: "say", say: "text", text })

const state = (clineMessages: ClineMessage[], clineMessagesSeq?: number, currentTaskId = "t") =>
	({ clineMessages, clineMessagesSeq, currentTaskId }) satisfies Partial<ExtensionState>

describe("ClineMessagesSync", () => {
	let sync: ClineMessagesSync
	let messages: ClineMessage[]

	beforeEach(() => {
		sync = new ClineMessagesSync()
		sync.reset(true)
		messages = Array.from({ length: 10 }, (_, i) => message(i))
		sync.encode(state(messages, 1))
	})

	it("sends the first push in full", () => {
		const fresh = new ClineMessagesSync()
		fresh.reset(true)
		const first = fresh.encode(state(messages, 1))
		expect(first.clineMessages).toBe(messages)
		expect(first.clineMessagesPatch).toBeUndefined()
	})

	it("always sends full arrays to a receiver that did not accept patches", () => {
		const plain = new ClineMessagesSync()
		plain.encode(state(messages, 1))
		messages.push(message(10))
		expect(plain.encode(state(messages, 2)).clineMessages).toBe(messages)

		sync.reset(false)
		sync.encode(state(messages, 3))
		expect(sync.encode(state(messages, 4)).clineMessages).toBe(messages)
	})

	it("keeps accepting patches across a resync reset()", () => {
		sync.reset()
		sync.encode(state(messages, 2))
		expect(sync.encode(state(messages, 3)).clineMessagesPatch?.baseSeq).toBe(2)
	})

	it("sends only appended and in-place mutated messages", () => {
		messages[3].text = "changed"
		messages.push(message(10))

		const encoded = sync.encode(state(messages, 2))

		expect(encoded.clineMessages).toBeUndefined()
		expect(encoded.clineMessagesSeq).toBe(2)
		expect(encoded.clineMessagesPatch).toEqual({
			baseSeq: 1,
			length: 11,
			changes: [
				[3, messages[3]],
				[10, messages[10]],
			],
		})
	})

	it("sends an empty patch when nothing changed and a shorter length after truncation", () => {
		expect(sync.encode(state(messages, 2)).clineMessagesPatch).toEqual({ baseSeq: 1, length: 10, changes: [] })
		expect(sync.encode(state(messages.slice(0, 7), 3)).clineMessagesPatch).toEqual({
			baseSeq: 2,
			length: 7,
			changes: [],
		})
	})

	it("diffs against the last posted push, not the first", () => {
		messages.push(message(10))
		sync.encode(state(messages, 2))
		messages.push(message(11))

		expect(sync.encode(state(messages, 3)).clineMessagesPatch).toEqual({
			baseSeq: 2,
			length: 12,
			changes: [[11, messages[11]]],
		})
	})

	it("strips messages of a push older than the last posted one", () => {
		sync.encode(state(messages, 3))

		const stale = sync.encode(state(messages, 2))

		expect(stale).toEqual({ currentTaskId: "t" })
		expect(sync.encode(state(messages, 4)).clineMessagesPatch?.baseSeq).toBe(3)
	})

	it.each([
		["the task changes", () => state(messages, 2, "other")],
		[
			"most messages changed",
			() =>
				state(
					messages.map((m) => ({ ...m, text: "new" })),
					2,
				),
		],
	])("sends the full array when %s", (_name, next) => {
		const pushed = next()
		const encoded = sync.encode(pushed)
		expect(encoded.clineMessages).toBe(pushed.clineMessages)
		expect(encoded.clineMessagesPatch).toBeUndefined()
	})

	it("sends the full array after reset() and after an unsequenced push", () => {
		sync.reset()
		expect(sync.encode(state(messages, 2)).clineMessages).toBe(messages)

		expect(sync.encode(state(messages)).clineMessages).toBe(messages)
		expect(sync.encode(state(messages, 3)).clineMessages).toBe(messages)
		expect(sync.encode(state(messages, 4)).clineMessagesPatch).toBeDefined()
	})

	it("passes pushes without messages through unchanged", () => {
		const pushed = { currentTaskId: "t", mode: "code" }
		expect(sync.encode(pushed)).toBe(pushed)
		expect(sync.encode(state(messages, 2)).clineMessagesPatch?.baseSeq).toBe(1)
	})
})
