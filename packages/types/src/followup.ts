import { z } from "zod"

/**
 * Interface for follow-up data structure used in follow-up questions
 * This represents the data structure for follow-up questions that the LLM can ask
 * to gather more information needed to complete a task.
 */
export interface FollowUpData {
	/** The question being asked by the LLM */
	question?: string
	/** Array of suggested answers that the user can select */
	suggest?: Array<SuggestionItem>
	/** Set instead of `question` and `suggest` when the model asks several independent questions at once */
	questions?: Array<FollowUpQuestion>
}

/**
 * One of several questions that `ask_multiple_questions` shows together, each in its own tab.
 */
export interface FollowUpQuestion {
	/** Short tab label */
	header?: string
	question: string
	suggest: Array<SuggestionItem>
}

export const MULTIPLE_QUESTIONS_NO_ANSWER = "(no answer)"

/**
 * The reply that the model gets for `ask_multiple_questions`:
 * Each answer follows its question, so that the model can match them.
 */
export const formatQuestionAnswers = (
	questions: readonly Pick<FollowUpQuestion, "question">[],
	answers: readonly (string | undefined)[],
): string =>
	questions
		.map(({ question }, index) => {
			const answer = answers[index]?.trim() || MULTIPLE_QUESTIONS_NO_ANSWER
			return `${index + 1}. ${question}\nAnswer: ${answer}`
		})
		.join("\n\n")

/**
 * Interface for a suggestion item with optional mode switching
 */
export interface SuggestionItem {
	/**
	 * The text of the suggestion.
	 *
	 * Optional because the model can emit malformed follow-up payloads with a
	 * missing or blank answer (issue #1226) and the extension-host transport
	 * does not validate `FollowUpData`. Guard with `hasUsableAnswer()` before
	 * treating the value as usable text.
	 */
	answer?: string
	/** Optional mode to switch to when selecting this suggestion */
	mode?: string
}

export const getSuggestionMode = (mode: unknown): string | undefined => {
	if (typeof mode === "string" && mode.trim().length > 0) {
		return mode.trim()
	}

	if (mode && typeof mode === "object" && "mode_slug" in mode) {
		const modeSlug = (mode as { mode_slug?: unknown }).mode_slug
		return typeof modeSlug === "string" && modeSlug.trim().length > 0 ? modeSlug.trim() : undefined
	}

	return undefined
}

/**
 * Whether a follow-up suggestion carries a usable answer: a non-blank string.
 *
 * `SuggestionItem.answer` is optional because a malformed model payload may
 * omit it (issue #1226), and the unvalidated transport may deliver a
 * non-string value at runtime. The extension-host auto-approval
 * (`checkAutoApproval`), the `FollowUpSuggest` visible-suggestions filter, and
 * `ChatView`'s suggestion click handler all guard through this helper so the
 * definition of "usable answer" stays in one place.
 */
export const hasUsableAnswer = (
	suggestion: { answer?: unknown } | null | undefined,
): suggestion is SuggestionItem & { answer: string } =>
	typeof suggestion?.answer === "string" && suggestion.answer.trim().length > 0

/**
 * The first suggestion with a usable answer, if any.
 *
 * Shared by the extension-host auto-approval (`checkAutoApproval`) and the
 * webview so the "first usable suggestion" rule stays in one place.
 */
export const firstUsableSuggestion = (suggestions?: SuggestionItem[] | null): SuggestionItem | undefined =>
	(suggestions ?? []).find((s) => hasUsableAnswer(s))

/**
 * Zod schema for SuggestionItem
 */
export const suggestionItemSchema = z.object({
	answer: z.string().optional(),
	mode: z.string().optional(),
})

/**
 * Zod schema for FollowUpData
 */
export const followUpDataSchema = z.object({
	question: z.string().optional(),
	suggest: z.array(suggestionItemSchema).optional(),
	questions: z
		.array(
			z.object({
				header: z.string().optional(),
				question: z.string(),
				suggest: z.array(suggestionItemSchema),
			}),
		)
		.optional(),
})

export type FollowUpDataType = z.infer<typeof followUpDataSchema>
