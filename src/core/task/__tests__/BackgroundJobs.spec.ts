import { BackgroundJobs } from "../BackgroundJobs"

describe("BackgroundJobs", () => {
	it("lists a started job until it completes, then hands its result over once", () => {
		const jobs = new BackgroundJobs()
		const completed = vi.fn()
		jobs.on("completed", completed)

		const job = jobs.start({ kind: "command", title: "npm test", executionId: "exec-1", cancel: vi.fn() })

		expect(jobs.list()).toEqual([job])
		expect(jobs.complete(job.id, { text: "done" })).toBe(true)
		expect(jobs.list()).toEqual([])
		expect(jobs.completionCount).toBe(1)
		expect(completed).toHaveBeenCalledWith({ job, text: "done" })
		expect(jobs.takeUndelivered()).toEqual([{ job, text: "done" }])
		expect(jobs.takeUndelivered()).toEqual([])
	})

	it("ignores a second completion and an unknown job", () => {
		const jobs = new BackgroundJobs()
		const job = jobs.start({ kind: "mcp", title: "server/tool", executionId: "exec-1", cancel: vi.fn() })

		expect(jobs.complete(job.id, { text: "first" })).toBe(true)
		expect(jobs.complete(job.id, { text: "second" })).toBe(false)
		expect(jobs.complete("bg-99", { text: "other" })).toBe(false)
		expect(jobs.takeUndelivered().map((c) => c.text)).toEqual(["first"])
	})

	it("gives each job its own ID", () => {
		const jobs = new BackgroundJobs()
		const a = jobs.start({ kind: "command", title: "a", executionId: "exec-a", cancel: vi.fn() })
		const b = jobs.start({ kind: "command", title: "b", executionId: "exec-b", cancel: vi.fn() })
		expect(a.id).not.toBe(b.id)
	})

	it("cancels only a running job", () => {
		const jobs = new BackgroundJobs()
		const cancel = vi.fn()
		const job = jobs.start({ kind: "command", title: "sleep 100", executionId: "exec-1", cancel: cancel })

		expect(jobs.cancel(job.id)).toBe(true)
		expect(cancel).toHaveBeenCalledOnce()
		jobs.complete(job.id, { text: "killed", cancelled: true })
		expect(jobs.cancel(job.id)).toBe(false)
		expect(cancel).toHaveBeenCalledOnce()
	})

	it("carries the details of a job and the reason it was cancelled with", () => {
		const jobs = new BackgroundJobs()
		const cancel = vi.fn()
		const job = jobs.start({
			kind: "mcp",
			title: "srv/tool",
			executionId: "exec-1",
			cancel,
			arguments: '{\n  "q": 1\n}',
			serverName: "srv",
			toolName: "tool",
		})
		expect(job).toMatchObject({ arguments: '{\n  "q": 1\n}', serverName: "srv", toolName: "tool" })
		expect(job).not.toHaveProperty("cwd")

		expect(jobs.cancelByExecutionId("exec-other", "nope")).toBe(false)
		expect(jobs.cancelByExecutionId("exec-1", "wrong query")).toBe(true)
		// A later reason does not replace the first one.
		jobs.cancel(job.id, "second reason")
		jobs.complete(job.id, { text: "aborted", cancelled: true })

		expect(cancel).toHaveBeenCalledTimes(2)
		expect(jobs.takeUndelivered()).toEqual([{ job, text: "aborted", cancelled: true, cancelReason: "wrong query" }])
	})

	it("finishes a job without a result for waiters, but delivers nothing", () => {
		const jobs = new BackgroundJobs()
		const job = jobs.start({ kind: "command", title: "true", executionId: "exec-1", cancel: vi.fn() })

		expect(jobs.finishWithoutResult(job.id)).toBe(true)
		expect(jobs.completionCount).toBe(1)
		expect(jobs.list()).toEqual([])
		expect(jobs.takeUndelivered()).toEqual([])
	})

	it("recognises the resource of a running job only", () => {
		const jobs = new BackgroundJobs()
		const process = {}
		const job = jobs.start({
			kind: "command",
			title: "make",
			executionId: "exec-1",
			cancel: vi.fn(),
			resource: process,
		})

		expect(jobs.hasResource(process)).toBe(true)
		expect(jobs.hasResource({})).toBe(false)
		expect(jobs.hasResource(undefined)).toBe(false)
		jobs.complete(job.id, { text: "" })
		expect(jobs.hasResource(process)).toBe(false)
	})

	it("cancels all jobs on dispose and drops their results", () => {
		const jobs = new BackgroundJobs()
		const cancelA = vi.fn()
		const cancelB = vi.fn(() => {
			throw new Error("already gone")
		})
		const a = jobs.start({ kind: "command", title: "a", executionId: "exec-a", cancel: cancelA })
		jobs.start({ kind: "mcp", title: "b", executionId: "exec-b", cancel: cancelB })
		vi.spyOn(console, "error").mockImplementation(() => {})

		jobs.dispose()

		expect(cancelA).toHaveBeenCalledOnce()
		expect(cancelB).toHaveBeenCalledOnce()
		expect(jobs.list()).toEqual([])
		expect(jobs.complete(a.id, { text: "late" })).toBe(false)
		expect(jobs.takeUndelivered()).toEqual([])
	})

	describe("for the background_job tool", () => {
		const start = (jobs: BackgroundJobs, extra: Partial<Parameters<BackgroundJobs["start"]>[0]> = {}) =>
			jobs.start({ kind: "command", title: "npm run dev", executionId: "exec-1", cancel: vi.fn(), ...extra })

		it("keeps who started the job, and reads its new output", () => {
			const jobs = new BackgroundJobs()
			const readOutput = vi.fn().mockReturnValueOnce("ready on :3000\n").mockReturnValueOnce("")
			const job = start(jobs, { startedBy: "model", readOutput })

			expect(jobs.get(job.id)).toMatchObject({ startedBy: "model" })
			expect(jobs.readOutput(job.id)).toBe("ready on :3000\n")
			expect(jobs.readOutput(job.id)).toBe("")
			expect(jobs.readOutput("bg-99")).toBeUndefined()
			expect(start(jobs).startedBy).toBeUndefined()
		})

		it("takes the result of one job and leaves the others for the next request", () => {
			const jobs = new BackgroundJobs()
			const a = start(jobs)
			const b = start(jobs)
			jobs.complete(a.id, { text: "a" })
			jobs.complete(b.id, { text: "b" })

			expect(jobs.take(b.id)?.text).toBe("b")
			expect(jobs.take(b.id)).toBeUndefined()
			expect(jobs.takeUndelivered().map((c) => c.text)).toEqual(["a"])
		})

		it("marks a job the model stopped, and keeps a reason the user gave", () => {
			const jobs = new BackgroundJobs()
			const byModel = start(jobs)
			const byUser = start(jobs)

			expect(jobs.cancel(byModel.id, undefined, "model")).toBe(true)
			jobs.cancel(byUser.id, "wrong port")
			jobs.cancel(byUser.id, undefined, "model")
			jobs.complete(byModel.id, { text: "", cancelled: true })
			jobs.complete(byUser.id, { text: "", cancelled: true })

			const [model, user] = jobs.takeUndelivered()
			expect(model).toMatchObject({ stoppedByModel: true })
			expect(model).not.toHaveProperty("cancelReason")
			expect(user).toMatchObject({ cancelReason: "wrong port" })
		})

		describe("waitFor", () => {
			beforeEach(() => vi.useFakeTimers())
			afterEach(() => vi.useRealTimers())

			it.each([
				["completes", (jobs: BackgroundJobs, id: string) => jobs.complete(id, { text: "" })],
				["finishes without a result", (jobs: BackgroundJobs, id: string) => jobs.finishWithoutResult(id)],
				["is disposed", (jobs: BackgroundJobs) => jobs.dispose()],
			])("resolves as finished when the job %s", async (_name, end) => {
				const jobs = new BackgroundJobs()
				const job = start(jobs)
				const other = start(jobs)
				const wait = jobs.waitFor(job.id, 60_000)

				jobs.complete(other.id, { text: "" })
				end(jobs, job.id)

				await expect(wait).resolves.toBe("finished")
			})

			it("resolves at once for a job that is not running", async () => {
				await expect(new BackgroundJobs().waitFor("bg-1", 60_000)).resolves.toBe("finished")
			})

			it("resolves after the timeout, and when the signal aborts", async () => {
				const jobs = new BackgroundJobs()
				const job = start(jobs)
				const timedOut = jobs.waitFor(job.id, 1_000)
				const stop = new AbortController()
				const aborted = jobs.waitFor(job.id, 60_000, stop.signal)

				await vi.advanceTimersByTimeAsync(1_000)
				await expect(timedOut).resolves.toBe("timeout")
				stop.abort()
				await expect(aborted).resolves.toBe("aborted")
				await expect(jobs.waitFor(job.id, 60_000, stop.signal)).resolves.toBe("aborted")
				expect(jobs.listenerCount("changed")).toBe(0)
			})
		})
	})
})
