import {
	RequestActivityTracker,
	backgroundCompletionBlocks,
	backgroundedToolResult,
	estimateTokensFromChars,
	formatBackgroundJobsSection,
	formatDuration,
} from "../requestActivity"

const job = { id: "bg-1", kind: "command" as const, title: "npm test", executionId: "e1", startedAt: 1_000 }

describe("RequestActivityTracker", () => {
	it("starts in the preparing phase with no tokens", () => {
		expect(new RequestActivityTracker(5).snapshot()).toEqual({
			startedAt: 5,
			phase: "preparing",
			outputTokens: 0,
			outputTokensEstimated: true,
		})
	})

	it("estimates output tokens from streamed text, reasoning and tool arguments", () => {
		const tracker = new RequestActivityTracker()
		tracker.addChunk({ type: "reasoning", text: "a".repeat(8) })
		tracker.addChunk({ type: "text", text: "b".repeat(8) })
		tracker.addChunk({ type: "tool_call_partial", index: 0, name: "read_file", arguments: "c".repeat(4) })

		expect(tracker.snapshot()).toMatchObject({ outputTokens: 5, outputTokensEstimated: true })
	})

	it("prefers the reported output tokens once they reach the estimate", () => {
		const tracker = new RequestActivityTracker()
		tracker.addChunk({ type: "text", text: "a".repeat(40) })
		tracker.addChunk({ type: "usage", inputTokens: 100, outputTokens: 3 })
		expect(tracker.snapshot()).toMatchObject({ outputTokens: 10, outputTokensEstimated: true })

		tracker.addChunk({ type: "usage", inputTokens: 0, outputTokens: 20 })
		expect(tracker.snapshot()).toMatchObject({ outputTokens: 23, outputTokensEstimated: false })
	})

	it("reports a phase change only when the phase or tool changes", () => {
		const tracker = new RequestActivityTracker()
		tracker.setPhase("waiting")

		expect(tracker.addChunk({ type: "reasoning", text: "x" })).toBe(true)
		expect(tracker.addChunk({ type: "reasoning", text: "y" })).toBe(false)
		expect(tracker.addChunk({ type: "text", text: "z" })).toBe(true)
		expect(tracker.addChunk({ type: "tool_call_partial", index: 0, name: "write_to_file" })).toBe(true)
		expect(tracker.addChunk({ type: "tool_call_partial", index: 0, arguments: "{" })).toBe(false)
		expect(tracker.snapshot()).toMatchObject({ phase: "tool_call", toolName: "write_to_file" })
		expect(tracker.addChunk({ type: "tool_call_partial", index: 1, name: "read_file" })).toBe(true)
		expect(tracker.addChunk({ type: "usage", inputTokens: 1, outputTokens: 1 })).toBe(false)
	})

	it("drops the tool name when the phase leaves tool_call", () => {
		const tracker = new RequestActivityTracker()
		tracker.addChunk({ type: "tool_call", id: "t1", name: "read_file", arguments: "{}" })
		tracker.setPhase("waiting")
		expect(tracker.snapshot().toolName).toBeUndefined()
	})
})

describe("estimateTokensFromChars", () => {
	it.each([
		[0, 0],
		[1, 1],
		[4, 1],
		[5, 2],
	])("estimates %i characters as %i tokens", (chars, tokens) => {
		expect(estimateTokensFromChars(chars)).toBe(tokens)
	})
})

describe("formatDuration", () => {
	it.each([
		[0, "0s"],
		[59_400, "59s"],
		[61_000, "1m 1s"],
		[3_660_000, "1h 1m"],
	])("formats %i ms as %s", (ms, text) => {
		expect(formatDuration(ms)).toBe(text)
	})
})

describe("background job texts for the model", () => {
	it("tells the model the job ID, the output so far, and not to rerun it", () => {
		const text = backgroundedToolResult(job, "line 1")
		expect(text).toContain("bg-1")
		expect(text).toContain("`npm test`")
		expect(text).toContain("Output so far:\nline 1")
		expect(text).toContain("Do not run it again")
		expect(backgroundedToolResult(job)).not.toContain("Output so far")
	})

	it.each([
		["the user moved it", job, "The user moved this command"],
		["the model asked for it", { ...job, startedBy: "model" as const }, "runs in the background, as you asked"],
	])("says who started the job when %s, and how to follow it", (_name, info, wording) => {
		const text = backgroundedToolResult(info)
		expect(text).toContain(wording)
		expect(text).toContain("background_job tool")
	})

	it("tells the model that it stopped the job itself, unless the user gave a reason", () => {
		const [byModel] = backgroundCompletionBlocks([{ job, text: "", cancelled: true, stoppedByModel: true }])
		const [withReason] = backgroundCompletionBlocks([
			{ job, text: "", cancelled: true, stoppedByModel: true, cancelReason: "wrong port" },
		])
		expect(byModel).toMatchObject({ text: expect.stringContaining("was stopped by you.") })
		expect(withReason).toMatchObject({ text: expect.stringContaining("who gave this reason: wrong port") })
	})

	it("wraps a finished job in a result block, with its images", () => {
		const blocks = backgroundCompletionBlocks([
			{ job: { ...job, kind: "mcp", title: "srv/tool" }, text: "result", images: ["data:image/png;base64,AAAA"] },
		])
		expect(blocks[0]).toEqual({
			type: "text",
			text: '<background_job_result id="bg-1">\nThe background MCP tool call `srv/tool` finished.\nresult\n</background_job_result>',
		})
		expect(blocks[1]).toMatchObject({
			type: "image",
			source: { type: "base64", media_type: "image/png", data: "AAAA" },
		})
	})

	it("says when the user cancelled the job", () => {
		const [block] = backgroundCompletionBlocks([{ job, text: "Exit code: 130", cancelled: true }])
		expect(block).toMatchObject({ text: expect.stringContaining("was cancelled by the user.") })
	})

	it("gives the model the reason the user cancelled the job with", () => {
		const [block] = backgroundCompletionBlocks([
			{ job, text: "Exit code: 130", cancelled: true, cancelReason: "use the other script" },
		])
		expect(block).toMatchObject({
			text: expect.stringContaining("was cancelled by the user, who gave this reason: use the other script"),
		})
	})

	it("lists running jobs for the environment details, and nothing without jobs", () => {
		expect(formatBackgroundJobsSection([])).toBe("")
		const section = formatBackgroundJobsSection([job], 66_000)
		expect(section).toContain("# Background Jobs")
		expect(section).toContain("- bg-1: command `npm test`, running for 1m 5s, moved to the background by the user")
		expect(section).toContain("background_job tool")
		expect(formatBackgroundJobsSection([{ ...job, startedBy: "model" }], 66_000)).toContain(
			"started in the background by you",
		)
	})
})
