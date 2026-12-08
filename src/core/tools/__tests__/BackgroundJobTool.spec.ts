// cd src && npx vitest run core/tools/__tests__/BackgroundJobTool.spec.ts

import type { Task } from "../../task/Task"
import { BackgroundJobs } from "../../task/BackgroundJobs"
import type { ToolResponse } from "../../../shared/tools"
import type { ToolCallbacks } from "../BaseTool"
import { backgroundJobTool } from "../BackgroundJobTool"

function setup() {
	const backgroundJobs = new BackgroundJobs()
	const fake = {
		backgroundJobs,
		consecutiveMistakeCount: 0,
		didToolFailInCurrentTurn: false,
		say: vi.fn().mockResolvedValue(undefined),
		sayBackgroundJobResults: vi.fn().mockResolvedValue(undefined),
		recordToolError: vi.fn(),
		sayAndCreateMissingParamError: vi.fn(async (_tool: string, param: string) => `missing ${param}`),
		waitForBackgroundJob: vi.fn<Task["waitForBackgroundJob"]>((id, timeoutMs) =>
			backgroundJobs.waitFor(id, timeoutMs),
		),
	}
	// The double provides only the Task members the tool uses.
	const task = fake as unknown as Task
	const results: ToolResponse[] = []
	const callbacks: ToolCallbacks = {
		askApproval: vi.fn(),
		handleError: vi.fn(),
		pushToolResult: (content) => results.push(content),
		toolCallId: "call-1",
	}
	const run = async (params: { job_id: string; action: string; timeout?: number | null }) => {
		// The model can send any string; the tool validates it.
		await backgroundJobTool.execute(params as Parameters<typeof backgroundJobTool.execute>[0], task, callbacks)
		return results.at(-1)
	}
	const startCommand = (readOutput = vi.fn(() => "")) =>
		backgroundJobs.start({
			kind: "command",
			title: "npm run dev",
			executionId: "e1",
			cancel: vi.fn(),
			readOutput,
			startedBy: "model",
		})
	return { fake, backgroundJobs, run, startCommand, callbacks }
}

const textOf = (result: ToolResponse | undefined) =>
	typeof result === "string" ? result : (result ?? []).map((block) => ("text" in block ? block.text : "")).join("")

describe("BackgroundJobTool", () => {
	it("returns the new output of a running command and shows the call in the chat", async () => {
		const { fake, run, startCommand } = setup()
		const job = startCommand(vi.fn().mockReturnValueOnce("ready on :3000").mockReturnValueOnce(""))

		expect(await run({ job_id: job.id, action: "output" })).toContain(
			"New output since the last read:\nready on :3000",
		)
		expect(await run({ job_id: job.id, action: "output" })).toContain("No new output since the last read.")
		expect(fake.say).toHaveBeenCalledWith(
			"tool",
			JSON.stringify({ tool: "backgroundJob", jobId: job.id, action: "output", jobTitle: "npm run dev" }),
		)
	})

	it("says that an MCP call has no output until it finishes", async () => {
		const { backgroundJobs, run } = setup()
		const job = backgroundJobs.start({ kind: "mcp", title: "srv/tool", executionId: "e1", cancel: vi.fn() })

		expect(await run({ job_id: job.id, action: "output" })).toContain("no output until they finish")
	})

	it.each(["output", "wait", "stop"])(
		"returns and shows the undelivered result of a finished job for %s",
		async (action) => {
			const { fake, backgroundJobs, run, startCommand } = setup()
			const job = startCommand()
			backgroundJobs.complete(job.id, { text: "Exit code: 0" })

			const result = await run({ job_id: job.id, action })

			expect(textOf(result)).toContain(`<background_job_result id="${job.id}">`)
			expect(textOf(result)).toContain("Exit code: 0")
			expect(fake.sayBackgroundJobResults).toHaveBeenCalledWith([
				expect.objectContaining({ text: "Exit code: 0" }),
			])
			expect(backgroundJobs.takeUndelivered()).toEqual([])
		},
	)

	it("explains an unknown or already delivered job, and lists the running ones", async () => {
		const { run, startCommand } = setup()
		const running = startCommand()

		const result = await run({ job_id: "bg-99", action: "wait" })

		expect(result).toContain("No background job with ID bg-99 is running")
		expect(result).toContain(`Running jobs: ${running.id}.`)
	})

	it("waits until the job finishes, with the given timeout", async () => {
		const { fake, backgroundJobs, run, startCommand } = setup()
		const job = startCommand()

		const pending = run({ job_id: job.id, action: "wait", timeout: 600 })
		backgroundJobs.complete(job.id, { text: "tests passed" })

		expect(textOf(await pending)).toContain("tests passed")
		expect(fake.waitForBackgroundJob).toHaveBeenCalledWith(job.id, 600_000)
	})

	it.each([
		["timeout", "did not finish within 60 seconds"],
		["message", "because the user sent a message"],
		["aborted", "because the user stopped your response"],
	] as const)("reports a wait that ended by %s, with the new output", async (outcome, wording) => {
		const { fake, run, startCommand } = setup()
		const job = startCommand(vi.fn(() => "compiling"))
		fake.waitForBackgroundJob.mockResolvedValueOnce(outcome)

		const result = await run({ job_id: job.id, action: "wait", timeout: null })

		expect(result).toContain(wording)
		expect(result).toContain("New output since the last read:\ncompiling")
		expect(fake.waitForBackgroundJob).toHaveBeenCalledWith(job.id, 60_000)
	})

	it("stops a job and returns its final result as stopped by the model", async () => {
		const { backgroundJobs, run } = setup()
		const job = backgroundJobs.start({
			kind: "command",
			title: "npm run dev",
			executionId: "e1",
			cancel: () => backgroundJobs.complete(job.id, { text: "Exit code: 143", cancelled: true }),
		})

		const result = await run({ job_id: job.id, action: "stop" })

		expect(textOf(result)).toContain("was stopped by you")
		expect(textOf(result)).toContain("Exit code: 143")
	})

	it("says when a stopped job did not end in time", async () => {
		vi.useFakeTimers()
		try {
			const { run, startCommand } = setup()
			const job = startCommand()

			const pending = run({ job_id: job.id, action: "stop" })
			await vi.advanceTimersByTimeAsync(5_000)

			expect(await pending).toContain("It did not end yet")
		} finally {
			vi.useRealTimers()
		}
	})

	it.each([
		["job_id", { job_id: "", action: "output" }],
		["action", { job_id: "bg-1", action: "list" }],
	])("rejects a call without a valid %s", async (param, params) => {
		const { fake, run } = setup()

		expect(await run(params)).toBe(`missing ${param}`)
		expect(fake.recordToolError).toHaveBeenCalledWith("background_job")
		expect(fake.say).not.toHaveBeenCalled()
	})
})
