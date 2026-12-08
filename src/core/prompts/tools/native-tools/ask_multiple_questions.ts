import type OpenAI from "openai"

import { MAX_FOLLOW_UP_SUGGESTIONS } from "./ask_followup_question"

export const MAX_MULTIPLE_QUESTIONS = 6

const ASK_MULTIPLE_QUESTIONS_DESCRIPTION = `Ask the user several independent questions at once. The user sees each question in its own tab, picks a suggested answer or writes their own for each, and then sends all answers together. Use this instead of asking one question after the other with ask_followup_question when the questions do not depend on each other's answers.

Parameters:
- questions: (required) A list of 1-${MAX_MULTIPLE_QUESTIONS} questions. Each has:
  - header: A short tab label of 1-3 words, e.g. "Database" (or null to number the tab)
  - question: A clear, specific question
  - suggestions: 0-${MAX_FOLLOW_UP_SUGGESTIONS} suggested answers. Suggestions must be complete answers without placeholders. The user can always write a different answer.

The result gives each question with the user's answer.

Example: Asking about two independent choices
{ "questions": [{ "header": "Database", "question": "Which database should the service use?", "suggestions": ["PostgreSQL", "SQLite"] }, { "header": "Auth", "question": "How should users sign in?", "suggestions": ["Username and password", "OAuth with GitHub", "No sign-in"] }] }`

export default {
	type: "function",
	function: {
		name: "ask_multiple_questions",
		description: ASK_MULTIPLE_QUESTIONS_DESCRIPTION,
		strict: true,
		parameters: {
			type: "object",
			properties: {
				questions: {
					type: "array",
					description: `List of 1-${MAX_MULTIPLE_QUESTIONS} independent questions`,
					items: {
						type: "object",
						properties: {
							header: {
								type: ["string", "null"],
								description: "Short tab label of 1-3 words, or null",
							},
							question: {
								type: "string",
								description: "Clear, specific question",
							},
							suggestions: {
								type: "array",
								description: `0-${MAX_FOLLOW_UP_SUGGESTIONS} complete suggested answers`,
								items: { type: "string" },
							},
						},
						required: ["header", "question", "suggestions"],
						additionalProperties: false,
					},
					minItems: 1,
				},
			},
			required: ["questions"],
			additionalProperties: false,
		},
	},
} satisfies OpenAI.Chat.ChatCompletionTool
