import type { Anthropic } from "@anthropic-ai/sdk"

import type { ApiRequestActivity, ApiRequestPhase, BackgroundJobInfo } from "@roo-code/types"

import type { ApiStreamChunk } from "../../api/transform/stream"
import { formatResponse } from "../prompts/responses"
import type { BackgroundJobCompletion } from "./BackgroundJobs"

/** Rough output token count for streamed characters, for providers that report usage only at the end. */
export function estimateTokensFromChars(chars: number): number {
	return Math.ceil(chars / 4)
}

/** Follows one LLM request for the activity display: its phase and the output tokens received so far. */
export class RequestActivityTracker {
	readonly startedAt: number
	private phase: ApiRequestPhase = "preparing"
	private toolName?: string
	private streamedChars = 0
	private reportedOutputTokens = 0

	constructor(now: number = Date.now()) {
		this.startedAt = now
	}

	setPhase(phase: ApiRequestPhase): void {
		this.phase = phase
		if (phase !== "tool_call") {
			this.toolName = undefined
		}
	}

	/** Returns true when the phase changed, so the caller can show that at once instead of throttled. */
	addChunk(chunk: ApiStreamChunk): boolean {
		const before = this.phase
		const beforeTool = this.toolName
		switch (chunk.type) {
			case "reasoning":
				this.streamedChars += chunk.text.length
				this.phase = "thinking"
				break
			case "text":
			case "progress_update":
				this.streamedChars += chunk.text.length
				this.phase = "writing"
				break
			case "tool_call_partial":
				this.streamedChars += chunk.arguments?.length ?? 0
				this.phase = "tool_call"
				this.toolName = chunk.name ?? this.toolName
				break
			case "tool_call":
				this.streamedChars += chunk.arguments.length
				this.phase = "tool_call"
				this.toolName = chunk.name
				break
			case "usage":
				this.reportedOutputTokens += chunk.outputTokens
				break
		}
		return before !== this.phase || beforeTool !== this.toolName
	}

	snapshot(): ApiRequestActivity {
		const estimated = estimateTokensFromChars(this.streamedChars)
		const useReported = this.reportedOutputTokens > 0 && this.reportedOutputTokens >= estimated
		return {
			startedAt: this.startedAt,
			phase: this.phase,
			...(this.toolName ? { toolName: this.toolName } : {}),
			outputTokens: useReported ? this.reportedOutputTokens : estimated,
			outputTokensEstimated: !useReported,
		}
	}
}

export function formatDuration(ms: number): string {
	const seconds = Math.max(0, Math.round(ms / 1000))
	if (seconds < 60) {
		return `${seconds}s`
	}
	const minutes = Math.floor(seconds / 60)
	if (minutes < 60) {
		return `${minutes}m ${seconds % 60}s`
	}
	return `${Math.floor(minutes / 60)}h ${minutes % 60}m`
}

export function jobLabel(job: BackgroundJobInfo): string {
	return job.kind === "command" ? `command \`${job.title}\`` : `MCP tool call \`${job.title}\``
}

/** The tool result of a call that runs in the background, returned in place of its real result. */
export function backgroundedToolResult(job: BackgroundJobInfo, outputSoFar?: string): string {
	return [
		job.startedBy === "model"
			? `This ${jobLabel(job)} runs in the background, as you asked (job ID: ${job.id}).`
			: `The user moved this ${jobLabel(job)} to the background (job ID: ${job.id}). It is still running.`,
		outputSoFar ? `Output so far:\n${outputSoFar}\n` : "",
		"Its result will be sent to you in a later message when it finishes. Do not run it again.",
		`Use the background_job tool to read its new output, to wait for it, or to stop it.`,
	]
		.filter(Boolean)
		.join("\n")
}

/** User content blocks that tell the model about finished background jobs. */
export function backgroundCompletionBlocks(
	completions: BackgroundJobCompletion[],
): Array<Anthropic.TextBlockParam | Anthropic.ImageBlockParam> {
	return completions.flatMap((completion) => {
		const { job } = completion
		const status = completion.cancelReason
			? `was cancelled by the user, who gave this reason: ${completion.cancelReason}`
			: completion.stoppedByModel
				? "was stopped by you"
				: completion.cancelled
					? "was cancelled by the user"
					: "finished"
		const text: Anthropic.TextBlockParam = {
			type: "text",
			text: `<background_job_result id="${job.id}">\nThe background ${jobLabel(job)} ${status}.\n${completion.text}\n</background_job_result>`,
		}
		return [text, ...formatResponse.imageBlocks(completion.images)]
	})
}

/** The environment details section that lists the running background jobs. */
export function formatBackgroundJobsSection(jobs: BackgroundJobInfo[], now: number = Date.now()): string {
	if (jobs.length === 0) {
		return ""
	}
	const lines = jobs.map(
		(job) =>
			`- ${job.id}: ${jobLabel(job)}, running for ${formatDuration(now - job.startedAt)}` +
			(job.startedBy === "model"
				? ", started in the background by you"
				: ", moved to the background by the user"),
	)
	return `\n\n# Background Jobs (their results will be sent to you when they finish; use the background_job tool to read their new output, wait for them, or stop them)\n${lines.join("\n")}`
}
