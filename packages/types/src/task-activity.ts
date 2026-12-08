/**
 * What a task is busy with right now, pushed to the webview so the user
 * always sees what they are waiting on.
 */

export type BackgroundJobKind = "command" | "mcp"

/** A command or MCP tool call that the user moved to the background. */
export interface BackgroundJobInfo {
	id: string
	kind: BackgroundJobKind
	/** The command, or `server/tool` for MCP calls. */
	title: string
	/** The `executionId` of the chat row that started the job, which is also that row's `ts`. */
	executionId: string
	startedAt: number
	/** "model" when the model asked to run the call in the background; absent when the user moved it there. */
	startedBy?: "model"
	/** For commands: the working directory. */
	cwd?: string
	/** For MCP calls: the arguments, as JSON text. */
	arguments?: string
	/** For MCP calls: the server and the tool, to find the tool's argument schema. */
	serverName?: string
	toolName?: string
}

export type ApiRequestPhase = "preparing" | "waiting" | "thinking" | "writing" | "tool_call"

export interface ApiRequestActivity {
	startedAt: number
	phase: ApiRequestPhase
	/** Name of the tool call being streamed, for phase `tool_call`. */
	toolName?: string
	/** Output tokens received so far. */
	outputTokens: number
	/** True when `outputTokens` is estimated from the streamed characters, not reported by the provider. */
	outputTokensEstimated: boolean
}

export interface TaskActivity {
	taskId: string
	/** The LLM request in progress, if any. */
	request?: ApiRequestActivity
	backgroundJobs: BackgroundJobInfo[]
	/** True while the task waits for a background job to finish or for a user message. */
	waitingForBackground: boolean
}

/** The `text` of a `background_job_result` say message. */
export interface BackgroundJobResultMessage {
	id: string
	kind: BackgroundJobKind
	title: string
	executionId: string
	output: string
	cancelled?: boolean
	/** The reason the user gave when cancelling the job. */
	cancelReason?: string
	/** True when the model, not the user, stopped the job. */
	stoppedByModel?: boolean
}
