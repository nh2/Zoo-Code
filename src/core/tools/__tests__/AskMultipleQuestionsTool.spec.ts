import type { Task } from "../../task/Task"
import type { ToolUse } from "../../../shared/tools"
import type { ToolCallbacks } from "../BaseTool"
import { AskMultipleQuestionsTool, toFollowUpQuestions } from "../AskMultipleQuestionsTool"
import { NativeToolCallParser } from "../../assistant-message/NativeToolCallParser"
import { MAX_MULTIPLE_QUESTIONS } from "../../prompts/tools/native-tools/ask_multiple_questions"

describe("AskMultipleQuestionsTool", () => {
	const ask = vi.fn<Task["ask"]>()
	const say = vi.fn<Task["say"]>()
	const userInputContent = vi.fn<Task["userInputContent"]>()
	let task: Task
	const pushToolResult = vi.fn<ToolCallbacks["pushToolResult"]>()
	let callbacks: ToolCallbacks

	beforeEach(() => {
		vi.clearAllMocks()
		ask.mockResolvedValue({ response: "messageResponse", text: "1. Q\nAnswer: A", images: [] })
		say.mockResolvedValue(undefined)
		userInputContent.mockResolvedValue([{ type: "text", text: "expanded" }])
		// The double provides only the members that the tool uses.
		task = {
			userMessageContent: [],
			consecutiveMistakeCount: 3,
			didToolFailInCurrentTurn: false,
			recordToolError: vi.fn(),
			sayAndCreateMissingParamError: vi.fn().mockResolvedValue("Missing parameter error"),
			ask,
			say,
			userInputContent,
		} as unknown as Task
		callbacks = { askApproval: vi.fn(), handleError: vi.fn(), pushToolResult, toolCallId: "call_1" }
	})

	it("shows all questions in one ask and returns the answers", async () => {
		await new AskMultipleQuestionsTool().execute(
			{
				questions: [
					{ header: "Database", question: "Which database?", suggestions: ["PostgreSQL", " ", "SQLite"] },
					{ header: null, question: "Sign-in?", suggestions: [] },
				],
			},
			task,
			callbacks,
		)

		expect(ask).toHaveBeenCalledWith(
			"followup",
			JSON.stringify({
				questions: [
					{
						header: "Database",
						question: "Which database?",
						suggest: [{ answer: "PostgreSQL" }, { answer: "SQLite" }],
					},
					{ question: "Sign-in?", suggest: [] },
				],
			}),
			false,
		)
		expect(task.consecutiveMistakeCount).toBe(0)
		expect(say).toHaveBeenCalledWith("user_feedback", "1. Q\nAnswer: A", [])
		expect(task.userMessageContent).toEqual([{ type: "text", text: "expanded" }])
		expect(pushToolResult).toHaveBeenCalledWith(
			expect.stringContaining("<user_message>\n1. Q\nAnswer: A\n</user_message>"),
		)
	})

	it("reports a missing questions parameter", async () => {
		await new AskMultipleQuestionsTool().execute({ questions: undefined }, task, callbacks)

		expect(task.sayAndCreateMissingParamError).toHaveBeenCalledWith("ask_multiple_questions", "questions")
		expect(pushToolResult).toHaveBeenCalledWith("Missing parameter error")
		expect(ask).not.toHaveBeenCalled()
	})

	it("reports questions with the wrong shape without asking", async () => {
		await new AskMultipleQuestionsTool().execute({ questions: [{ question: "" }] }, task, callbacks)

		expect(task.consecutiveMistakeCount).toBe(4)
		expect(task.didToolFailInCurrentTurn).toBe(true)
		expect(say).toHaveBeenCalledWith("error", "Question 1 has no 'question' text.")
		expect(pushToolResult).toHaveBeenCalledWith(expect.stringContaining("Question 1 has no"))
		expect(ask).not.toHaveBeenCalled()
	})

	it("shows the question texts while the call streams", async () => {
		const block: ToolUse<"ask_multiple_questions"> = {
			type: "tool_use",
			name: "ask_multiple_questions",
			params: {},
			partial: true,
			nativeArgs: {
				questions: [
					{ header: "A", question: "First?", suggestions: [] },
					{ header: null, question: "Sec", suggestions: [] },
				],
			},
		}
		ask.mockResolvedValue({ response: "messageResponse" })

		await new AskMultipleQuestionsTool().handlePartial(task, block)

		expect(ask).toHaveBeenCalledWith("followup", "1. First?\n2. Sec", true)
	})
})

describe("toFollowUpQuestions", () => {
	it.each<[string, unknown, string]>([
		["a non-array", { 0: { question: "Q" } }, "must be a non-empty array"],
		["an empty array", [], "must be a non-empty array"],
		[
			"too many questions",
			Array.from({ length: MAX_MULTIPLE_QUESTIONS + 1 }, () => ({ question: "Q", suggestions: [] })),
			`at most ${MAX_MULTIPLE_QUESTIONS} questions`,
		],
		["a question without text", [{ question: "Q" }, { header: "H", suggestions: [] }], "Question 2 has no"],
	])("rejects %s", (_name, questions, message) => {
		expect(toFollowUpQuestions(questions)).toEqual(expect.stringContaining(message))
	})

	it("accepts { text } suggestions, a missing suggestion list, and keeps at most 4 suggestions", () => {
		expect(
			toFollowUpQuestions([
				{ header: "  ", question: " Q1 ", suggestions: [{ text: "a" }, "b", "c", "d", "e"] },
				{ question: "Q2" },
			]),
		).toEqual([
			{ header: undefined, question: "Q1", suggest: ["a", "b", "c", "d"].map((answer) => ({ answer })) },
			{ header: undefined, question: "Q2", suggest: [] },
		])
	})
})

describe("NativeToolCallParser for ask_multiple_questions", () => {
	const streamed = (json: string) => {
		const scope = NativeToolCallParser.createScope()
		NativeToolCallParser.startStreamingToolCall("call_1", "ask_multiple_questions", scope)
		const key = NativeToolCallParser.makeStreamingKey("call_1", "ask_multiple_questions")
		const partial = NativeToolCallParser.processStreamingChunk(key, json, scope)
		return { partial, final: () => NativeToolCallParser.finalizeStreamingToolCall(key, scope) }
	}

	it("passes the partial questions on while streaming", () => {
		const { partial } = streamed('{"questions":[{"header":"A","question":"First?"')
		expect(partial?.nativeArgs).toEqual({ questions: [{ header: "A", question: "First?" }] })
	})

	it("forwards the final questions, also with the wrong shape, so that the tool can report it", () => {
		const { final } = streamed('{"questions":{"0":{"question":"Q"}}}')
		const result = final()
		expect(result?.type === "tool_use" && result.nativeArgs).toEqual({ questions: { 0: { question: "Q" } } })
	})
})
