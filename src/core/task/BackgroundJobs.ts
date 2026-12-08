import { EventEmitter } from "events"

import type { BackgroundJobInfo, BackgroundJobKind } from "@roo-code/types"

export interface BackgroundJobCompletion {
	job: BackgroundJobInfo
	/** The tool result, as the model would have received it without backgrounding. */
	text: string
	images?: string[]
	cancelled?: boolean
	cancelReason?: string
	stoppedByModel?: boolean
}

export interface StartBackgroundJob {
	kind: BackgroundJobKind
	/** The command, or `server/tool` for MCP calls. */
	title: string
	executionId: string
	cancel: () => void
	/** The object doing the work (e.g. a terminal process), so other code can recognise it. */
	resource?: unknown
	cwd?: string
	arguments?: string
	serverName?: string
	toolName?: string
	startedBy?: "model"
	/** Returns the output that is new since the last call, for jobs that have output while they run. */
	readOutput?: () => string
}

interface RunningJob {
	info: BackgroundJobInfo
	cancel: () => void
	resource?: unknown
	readOutput?: () => string
	cancelReason?: string
	stoppedByModel?: boolean
}

export type BackgroundJobWaitResult = "finished" | "timeout" | "aborted"

type BackgroundJobEvents = {
	changed: []
	completed: [BackgroundJobCompletion]
}

/**
 * The commands and MCP tool calls of one task that run in the background,
 * because the user moved them there or the model asked for it.
 *
 * A job reports its result once with {@link complete};
 * the task delivers undelivered results to the model with its next request.
 */
export class BackgroundJobs extends EventEmitter<BackgroundJobEvents> {
	private nextNumber = 1
	private readonly running = new Map<string, RunningJob>()
	private undelivered: BackgroundJobCompletion[] = []
	private completed = 0
	private disposed = false

	start({ cancel, resource, readOutput, ...details }: StartBackgroundJob): BackgroundJobInfo {
		const info: BackgroundJobInfo = { id: `bg-${this.nextNumber++}`, ...details, startedAt: Date.now() }
		this.running.set(info.id, { info, cancel, resource, readOutput })
		this.emit("changed")
		return info
	}

	/** Records the result of a running job. Returns false for an unknown or already finished job. */
	complete(id: string, result: { text: string; images?: string[]; cancelled?: boolean }): boolean {
		const job = this.running.get(id)
		if (!job || this.disposed) {
			return false
		}
		this.running.delete(id)
		const completion: BackgroundJobCompletion = {
			job: job.info,
			...result,
			...(job.cancelReason ? { cancelReason: job.cancelReason } : {}),
			...(job.stoppedByModel ? { stoppedByModel: true } : {}),
		}
		this.undelivered.push(completion)
		this.completed++
		this.emit("completed", completion)
		this.emit("changed")
		return true
	}

	/** Ends a job whose result reached the model another way; counts as finished for waiters. */
	finishWithoutResult(id: string): boolean {
		if (!this.running.delete(id)) {
			return false
		}
		this.completed++
		this.emit("changed")
		return true
	}

	/** Asks a running job to stop. The job still reports its (cancelled) result with {@link complete}. */
	cancel(id: string, reason?: string, by: "user" | "model" = "user"): boolean {
		const job = this.running.get(id)
		if (!job) {
			return false
		}
		if (by === "model") {
			job.stoppedByModel = true
		} else {
			job.cancelReason ??= reason || undefined
		}
		job.cancel()
		return true
	}

	get(id: string): BackgroundJobInfo | undefined {
		return this.running.get(id)?.info
	}

	/** The output of a running job that is new since the last read; undefined when the job has no output to read. */
	readOutput(id: string): string | undefined {
		return this.running.get(id)?.readOutput?.()
	}

	/** Resolves when the job is no longer running, when `timeoutMs` passes, or when `signal` aborts. */
	waitFor(id: string, timeoutMs: number, signal?: AbortSignal): Promise<BackgroundJobWaitResult> {
		if (!this.running.has(id)) {
			return Promise.resolve("finished")
		}
		if (signal?.aborted) {
			return Promise.resolve("aborted")
		}
		return new Promise((resolve) => {
			const finish = (result: BackgroundJobWaitResult) => {
				clearTimeout(timer)
				this.off("changed", onChanged)
				signal?.removeEventListener("abort", onAbort)
				resolve(result)
			}
			const onChanged = () => {
				if (!this.running.has(id)) {
					finish("finished")
				}
			}
			const onAbort = () => finish("aborted")
			const timer = setTimeout(() => finish("timeout"), timeoutMs)
			this.on("changed", onChanged)
			signal?.addEventListener("abort", onAbort, { once: true })
		})
	}

	/** Removes and returns the undelivered result of one job. */
	take(id: string): BackgroundJobCompletion | undefined {
		const index = this.undelivered.findIndex((completion) => completion.job.id === id)
		return index === -1 ? undefined : this.undelivered.splice(index, 1)[0]
	}

	/** {@link cancel} for the job that the chat row with `executionId` started. */
	cancelByExecutionId(executionId: string, reason?: string): boolean {
		const job = [...this.running.values()].find((j) => j.info.executionId === executionId)
		return job ? this.cancel(job.info.id, reason) : false
	}

	/** Stops all jobs without delivering their results, for a task that is going away. */
	dispose(): void {
		if (this.disposed) {
			return
		}
		this.disposed = true
		for (const job of this.running.values()) {
			try {
				job.cancel()
			} catch (error) {
				console.error(`[BackgroundJobs] Failed to cancel ${job.info.id}:`, error)
			}
		}
		this.running.clear()
		this.undelivered = []
		this.emit("changed")
		this.removeAllListeners()
	}

	list(): BackgroundJobInfo[] {
		return [...this.running.values()].map((job) => job.info)
	}

	get runningCount(): number {
		return this.running.size
	}

	/** How many jobs finished so far; lets a waiter tell whether a job finished since some earlier point. */
	get completionCount(): number {
		return this.completed
	}

	hasResource(resource: unknown): boolean {
		for (const job of this.running.values()) {
			if (job.resource !== undefined && job.resource === resource) {
				return true
			}
		}
		return false
	}

	/** Removes and returns the results the model has not received yet. */
	takeUndelivered(): BackgroundJobCompletion[] {
		const taken = this.undelivered
		this.undelivered = []
		return taken
	}
}
