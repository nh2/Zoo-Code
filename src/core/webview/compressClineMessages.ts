import { gzipSync } from "zlib"

import type { ExtensionMessage } from "@roo-code/types"

/** Smaller message lists are posted as they are, so small pushes keep the synchronous path. */
export const COMPRESS_CLINE_MESSAGES_MIN_LENGTH = 64 * 1024

/**
 * Replaces the full `clineMessages` of a state message by their gzipped JSON.
 *
 * Synchronous on purpose: posts must keep their order, see `ClineMessagesSync`.
 */
export function compressClineMessages(message: ExtensionMessage): ExtensionMessage {
	const clineMessages = message.type === "state" ? message.state?.clineMessages : undefined

	if (!clineMessages) {
		return message
	}

	const json = JSON.stringify(clineMessages)

	if (json.length < COMPRESS_CLINE_MESSAGES_MIN_LENGTH) {
		return message
	}

	const { clineMessages: _messages, ...state } = message.state!
	// Copy into a plain Uint8Array: VS Code posts typed arrays as binary only when their
	// `constructor.name` is a typed-array name (a Buffer's is not), and posts the whole
	// underlying ArrayBuffer, which for a Buffer can be a larger shared pool.
	return { ...message, state: { ...state, clineMessagesGzip: new Uint8Array(gzipSync(json)) } }
}
