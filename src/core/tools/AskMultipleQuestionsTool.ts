import type { FollowUpData, FollowUpQuestion } from "@roo-code/types"

import { Task } from "../task/Task"
import { formatResponse } from "../prompts/responses"
import { MAX_FOLLOW_UP_SUGGESTIONS } from "../prompts/tools/native-tools/ask_followup_question"
import { MAX_MULTIPLE_QUESTIONS } from "../prompts/tools/native-tools/ask_multiple_questions"
import type { ToolUse } from "../../shared/tools"

import { BaseTool, ToolCallbacks } from "./BaseTool"

interface AskMultipleQuestionsParams {
	// Typed as an array, but the model can send any JSON value; `toFollowUpQuestions` checks it.
	questions: unknown
}

const nonBlankString = (value: unknown): string | undefined =>
	typeof value === "string" && value.trim() !== "" ? value.trim() : undefined

// Also accepts `{ text }` suggestions, the shape that ask_followup_question uses.
const suggestionText = (suggestion: unknown): string | undefined =>
	nonBlankString(suggestion && typeof suggestion === "object" ? (suggestion as { text?: unknown }).text : suggestion)

/** The questions in the shape that the webview shows, or an error text for the model. */
export function toFollowUpQuestions(questions: unknown): FollowUpQuestion[] | string {
	if (!Array.isArray(questions) || questions.length === 0) {
		return "The 'questions' parameter must be a non-empty array of objects, each shaped like { header: string | null, question: string, suggestions: string[] }."
	}
	if (questions.length > MAX_MULTIPLE_QUESTIONS) {
		return `You can ask at most ${MAX_MULTIPLE_QUESTIONS} questions at once, but you asked ${questions.length}. Ask the most important ones first.`
	}

	const result: FollowUpQuestion[] = []
	for (const [index, item] of questions.entries()) {
		const entry = (item && typeof item === "object" ? item : {}) as Record<string, unknown>
		const question = nonBlankString(entry.question)
		if (!question) {
			return `Question ${index + 1} has no 'question' text.`
		}
		const suggestions = Array.isArray(entry.suggestions) ? entry.suggestions : []
		result.push({
			header: nonBlankString(entry.header),
			question,
			suggest: suggestions
				.map(suggestionText)
				.filter((answer): answer is string => answer !== undefined)
				.slice(0, MAX_FOLLOW_UP_SUGGESTIONS)
				.map((answer) => ({ answer })),
		})
	}
	return result
}

export class AskMultipleQuestionsTool extends BaseTool<"ask_multiple_questions"> {
	readonly name = "ask_multiple_questions" as const

	async execute(params: AskMultipleQuestionsParams, task: Task, callbacks: ToolCallbacks): Promise<void> {
		const { handleError, pushToolResult } = callbacks

		try {
			if (params.questions === undefined || params.questions === null) {
				task.consecutiveMistakeCount++
				task.recordToolError("ask_multiple_questions")
				task.didToolFailInCurrentTurn = true
				pushToolResult(await task.sayAndCreateMissingParamError("ask_multiple_questions", "questions"))
				return
			}

			const questions = toFollowUpQuestions(params.questions)
			if (typeof questions === "string") {
				task.consecutiveMistakeCount++
				task.recordToolError("ask_multiple_questions")
				task.didToolFailInCurrentTurn = true
				await task.say("error", questions)
				pushToolResult(formatResponse.toolError(questions))
				return
			}

			task.consecutiveMistakeCount = 0
			const data: FollowUpData = { questions }
			const { text, images, segments } = await task.ask("followup", JSON.stringify(data), false)
			const safeText = text ?? ""
			await task.say("user_feedback", safeText, images)
			// Only user segments expand. The tool result repeats the text by design.
			task.userMessageContent.push(...(await task.userInputContent(safeText, segments)))
			pushToolResult(formatResponse.toolResult(`<user_message>\n${safeText}\n</user_message>`, images))
		} catch (error) {
			await handleError("asking questions", error as Error)
		}
	}

	override async handlePartial(task: Task, block: ToolUse<"ask_multiple_questions">): Promise<void> {
		// Shows the questions as plain text until the call is complete, then `execute` shows the tabs.
		const questions = Array.isArray(block.nativeArgs?.questions) ? block.nativeArgs.questions : []
		const text = questions
			.map((question) => nonBlankString((question as { question?: unknown } | null)?.question))
			.filter((question): question is string => question !== undefined)
			.map((question, index) => `${index + 1}. ${question}`)
			.join("\n")
		await task.ask("followup", text, block.partial).catch(() => {})
	}
}

export const askMultipleQuestionsTool = new AskMultipleQuestionsTool()
