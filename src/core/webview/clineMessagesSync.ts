import type { ClineMessage, ClineMessagesPatch, ExtensionState } from "@roo-code/types"

type OutgoingState = Partial<ExtensionState>

interface Baseline {
	taskId: string | undefined
	seq: number
	/** Shallow copies: Task mutates its message objects in place. */
	messages: ClineMessage[]
}

function shallowEqual(a: ClineMessage, b: ClineMessage): boolean {
	const keys = Object.keys(a) as (keyof ClineMessage)[]
	return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key])
}

/**
 * Replaces the full `clineMessages` of a state push by a patch against the previous push.
 *
 * Long tasks hold tens of MB of messages, and every chat update used to send all of them;
 * under VS Code Remote that crosses the network each time.
 * Must be called in the order the states are posted to the webview.
 * Only a receiver that announced support gets patches (other clients, e.g. the CLI, read the full array).
 * A webview that cannot apply a patch requests a resync, which calls `reset()`.
 */
export class ClineMessagesSync {
	private baseline: Baseline | undefined
	private patchesAccepted = false

	reset(patchesAccepted = this.patchesAccepted): void {
		this.baseline = undefined
		this.patchesAccepted = patchesAccepted
	}

	encode(state: OutgoingState): OutgoingState {
		const { clineMessages, clineMessagesSeq: seq } = state

		if (!clineMessages || !this.patchesAccepted) {
			return state
		}

		if (seq === undefined) {
			// Unsequenced pushes replace the webview's messages outside the patch chain.
			this.baseline = undefined
			return state
		}

		const base = this.baseline

		if (base && seq <= base.seq) {
			// The webview drops stale messages anyway; strip them so they do not travel.
			const { clineMessages: _messages, clineMessagesSeq: _seq, ...rest } = state
			return rest
		}

		this.baseline = { taskId: state.currentTaskId, seq, messages: clineMessages.map((message) => ({ ...message })) }

		if (!base || base.taskId !== state.currentTaskId) {
			return state
		}

		const changes: ClineMessagesPatch["changes"] = []

		for (let index = 0; index < clineMessages.length; index++) {
			const previous = base.messages[index]

			if (!previous || !shallowEqual(previous, clineMessages[index])) {
				changes.push([index, clineMessages[index]])
			}
		}

		if (changes.length > clineMessages.length / 2) {
			return state
		}

		const { clineMessages: _messages, ...rest } = state
		return { ...rest, clineMessagesPatch: { baseSeq: base.seq, length: clineMessages.length, changes } }
	}
}
