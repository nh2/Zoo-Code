// cd webview-ui && npx vitest run src/components/chat/__tests__/ChatRow.multiple-questions.spec.tsx

import type { ClineMessage, FollowUpData } from "@roo-code/types"
import { formatQuestionAnswers } from "@roo-code/types"

import { fireEvent, renderWithExtensionState, screen } from "@/utils/test-utils"

import { ChatRowContent } from "../ChatRow"

vi.mock("@src/i18n/TranslationContext", () => ({
	useAppTranslation: () => ({ t: (key: string) => key }),
}))

const data: FollowUpData = {
	questions: [
		{ header: "Database", question: "Which database?", suggest: [{ answer: "SQLite" }] },
		{ header: "Port", question: "Which port?", suggest: [{ answer: "8080" }] },
	],
}

const followup = (text: string, partial = false): ClineMessage => ({
	type: "ask",
	ask: "followup",
	ts: 42,
	text,
	partial,
})

const renderRow = (message: ClineMessage) => {
	const onSuggestionClick = vi.fn()
	renderWithExtensionState(
		<ChatRowContent
			message={message}
			isExpanded={false}
			isLast={true}
			isStreaming={false}
			onToggleExpand={vi.fn()}
			onSuggestionClick={onSuggestionClick}
			onBatchFileResponse={vi.fn()}
			onFollowUpUnmount={vi.fn()}
			isFollowUpAnswered={false}
		/>,
	)
	return { onSuggestionClick }
}

describe("ChatRow - several questions", () => {
	it("shows the questions in tabs and sends all answers as one reply", () => {
		const { onSuggestionClick } = renderRow(followup(JSON.stringify(data)))

		expect(screen.getByText("chat:questions.hasQuestions")).toBeInTheDocument()
		expect(screen.getAllByRole("tab")).toHaveLength(2)

		fireEvent.click(screen.getByRole("button", { name: "SQLite" }))
		fireEvent.click(screen.getByRole("button", { name: "8080" }))
		fireEvent.click(screen.getByRole("button", { name: "chat:multipleQuestions.submit" }))

		expect(onSuggestionClick).toHaveBeenCalledWith(
			{ answer: formatQuestionAnswers(data.questions!, ["SQLite", "8080"]) },
			expect.anything(),
		)
	})

	it("shows a single question as before", () => {
		renderRow(followup(JSON.stringify({ question: "Proceed?", suggest: [{ answer: "Yes" }] })))

		expect(screen.getByText("chat:questions.hasQuestion")).toBeInTheDocument()
		expect(screen.queryByTestId("multiple-questions")).not.toBeInTheDocument()
		expect(screen.getByText("Proceed?")).toBeInTheDocument()
	})
})
