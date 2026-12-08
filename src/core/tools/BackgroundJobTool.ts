import type { BackgroundJobInfo } from "@roo-code/types"

import { Task } from "../task/Task"
import { backgroundCompletionBlocks, formatDuration, jobLabel } from "../task/requestActivity"
import { BACKGROUND_JOB_ACTIONS, type BackgroundJobAction, type ToolResponse } from "../../shared/tools"

import { BaseTool, ToolCallbacks } from "./BaseTool"

const DEFAULT_WAIT_SECONDS = 60
/** How long a stop waits for the job to end, so the tool result can carry the final output. */
const STOP_GRACE_MS = 5_000

interface BackgroundJobParams {
	job_id: string
	action: BackgroundJobAction
	timeout?: number | null
}

function isAction(value: unknown): value is BackgroundJobAction {
	return (BACKGROUND_JOB_ACTIONS as readonly unknown[]).includes(value)
}

export class BackgroundJobTool extends BaseTool<"background_job"> {
	readonly name = "background_job" as const

	async execute(params: BackgroundJobParams, task: Task, callbacks: ToolCallbacks): Promise<void> {
		const { pushToolResult, handleError } = callbacks
		try {
			if (!params.job_id) {
				pushToolResult(await this.missingParam(task, "job_id"))
				return
			}
			if (!isAction(params.action)) {
				pushToolResult(await this.missingParam(task, "action"))
				return
			}
			task.consecutiveMistakeCount = 0
			const id = params.job_id.trim()
			const job = task.backgroundJobs.get(id)
			await task.say(
				"tool",
				JSON.stringify({ tool: "backgroundJob", jobId: id, action: params.action, jobTitle: job?.title }),
			)

			if (!job) {
				pushToolResult(await this.finishedResult(task, id))
				return
			}
			switch (params.action) {
				case "output":
					pushToolResult(this.runningResult(task, job))
					return
				case "wait":
					pushToolResult(await this.wait(task, job, params.timeout))
					return
				case "stop":
					pushToolResult(await this.stop(task, job))
					return
			}
		} catch (error) {
			await handleError("using a background job", error as Error)
		}
	}

	private async missingParam(task: Task, param: "job_id" | "action"): Promise<string> {
		task.consecutiveMistakeCount++
		task.recordToolError("background_job")
		task.didToolFailInCurrentTurn = true
		return task.sayAndCreateMissingParamError("background_job", param)
	}

	/** The result of a job that is no longer running: its undelivered result, if any. */
	private async finishedResult(task: Task, id: string): Promise<ToolResponse> {
		const completion = task.backgroundJobs.take(id)
		if (completion) {
			await task.sayBackgroundJobResults([completion])
			return backgroundCompletionBlocks([completion])
		}
		const running = task.backgroundJobs.list().map((job) => job.id)
		return [
			`No background job with ID ${id} is running. If it finished, its result was sent to you already.`,
			running.length > 0 ? `Running jobs: ${running.join(", ")}.` : "No background jobs are running.",
		].join("\n")
	}

	private runningResult(task: Task, job: BackgroundJobInfo, prefix?: string): string {
		const status = `The background ${jobLabel(job)} (${job.id}) is still running, for ${formatDuration(Date.now() - job.startedAt)}.`
		if (job.kind === "mcp") {
			return [prefix, status, "MCP tool calls have no output until they finish."].filter(Boolean).join("\n")
		}
		const output = task.backgroundJobs.readOutput(job.id)
		return [
			prefix,
			status,
			output ? `New output since the last read:\n${output}` : "No new output since the last read.",
		]
			.filter(Boolean)
			.join("\n")
	}

	private async wait(
		task: Task,
		job: BackgroundJobInfo,
		timeoutSeconds: number | null | undefined,
	): Promise<ToolResponse> {
		const seconds = typeof timeoutSeconds === "number" && timeoutSeconds > 0 ? timeoutSeconds : DEFAULT_WAIT_SECONDS
		const result = await task.waitForBackgroundJob(job.id, seconds * 1000)
		switch (result) {
			case "finished":
				return this.finishedResult(task, job.id)
			case "timeout":
				return this.runningResult(task, job, `The job did not finish within ${seconds} seconds.`)
			case "message":
				return this.runningResult(task, job, "The wait ended because the user sent a message.")
			case "aborted":
				return this.runningResult(task, job, "The wait ended because the user stopped your response.")
		}
	}

	private async stop(task: Task, job: BackgroundJobInfo): Promise<ToolResponse> {
		task.backgroundJobs.cancel(job.id, undefined, "model")
		if ((await task.backgroundJobs.waitFor(job.id, STOP_GRACE_MS)) === "finished") {
			return this.finishedResult(task, job.id)
		}
		return `Asked the background ${jobLabel(job)} (${job.id}) to stop. It did not end yet; its result will be sent to you when it does.`
	}
}

export const backgroundJobTool = new BackgroundJobTool()
