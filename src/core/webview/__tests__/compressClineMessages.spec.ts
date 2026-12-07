import { gunzipSync } from "zlib"

import type { ClineMessage, ExtensionMessage } from "@roo-code/types"

import { COMPRESS_CLINE_MESSAGES_MIN_LENGTH, compressClineMessages } from "../compressClineMessages"

const messagesOfLength = (length: number): ClineMessage[] => [
	{ ts: 1, type: "say", say: "text", text: "x".repeat(length) },
]

describe("compressClineMessages", () => {
	it("replaces large messages by their gzipped JSON and keeps the other fields", () => {
		const clineMessages = messagesOfLength(COMPRESS_CLINE_MESSAGES_MIN_LENGTH)
		const message: ExtensionMessage = { type: "state", state: { mode: "code", clineMessagesSeq: 3, clineMessages } }

		const { state } = compressClineMessages(message)

		expect(state).toMatchObject({ mode: "code", clineMessagesSeq: 3 })
		expect(state!.clineMessages).toBeUndefined()
		const gzip = state!.clineMessagesGzip!
		expect(gzip.constructor).toBe(Uint8Array)
		expect(gzip.buffer.byteLength).toBe(gzip.byteLength)
		expect(JSON.parse(gunzipSync(gzip).toString())).toEqual(clineMessages)
	})

	it.each<[string, ExtensionMessage]>([
		["small messages", { type: "state", state: { clineMessages: messagesOfLength(100) } }],
		["a state without messages", { type: "state", state: { mode: "code" } }],
		["other message types", { type: "action", action: "chatButtonClicked" }],
	])("passes %s through unchanged", (_name, message) => {
		expect(compressClineMessages(message)).toBe(message)
	})
})
