import { fireEvent, render, screen } from "@testing-library/react"

import { formatQuestionAnswers, type FollowUpQuestion } from "@roo-code/types"

import { MultipleQuestions } from "../MultipleQuestions"

vi.mock("@src/i18n/TranslationContext", () => ({
	useAppTranslation: () => ({
		t: (key: string, options?: Record<string, unknown>) => (options ? `${key} ${JSON.stringify(options)}` : key),
	}),
}))

vi.mock("../Markdown", () => ({
	Markdown: ({ markdown }: { markdown?: string }) => <div data-testid="question">{markdown}</div>,
}))

const questions: FollowUpQuestion[] = [
	{ header: "Database", question: "Which database?", suggest: [{ answer: "PostgreSQL" }, { answer: "SQLite" }] },
	{ question: "How do users sign in?", suggest: [{ answer: "OAuth" }] },
	{ header: "Port", question: "Which port?", suggest: [] },
]

let nextTs = 1
const renderQuestions = (props: Partial<React.ComponentProps<typeof MultipleQuestions>> = {}) => {
	const onSubmit = vi.fn()
	// Each render gets its own ts, so that the drafts kept per ts do not leak between tests.
	render(<MultipleQuestions questions={questions} ts={nextTs++} onSubmit={onSubmit} {...props} />)
	return { onSubmit }
}

const tab = (name: string) => screen.getByRole("tab", { name })
const submitButton = () => screen.getByRole("button", { name: "chat:multipleQuestions.submit" })
const otherAnswer = () => screen.getByRole("textbox", { name: "chat:multipleQuestions.otherAnswer" })

describe("MultipleQuestions", () => {
	it("shows one tab per question, named by the header or the number", () => {
		renderQuestions()

		expect(screen.getAllByRole("tab").map((t) => t.textContent)).toEqual([
			"Database",
			'chat:multipleQuestions.tab {"number":2}',
			"Port",
		])
		expect(tab("Database")).toHaveAttribute("aria-selected", "true")
		expect(screen.getByTestId("question")).toHaveTextContent("Which database?")
	})

	it("moves to the next open question after a suggestion is picked, and shows the picked one", () => {
		renderQuestions()

		fireEvent.click(screen.getByRole("button", { name: "SQLite" }))

		expect(screen.getByTestId("question")).toHaveTextContent("How do users sign in?")
		fireEvent.click(tab("Database"))
		expect(screen.getByRole("button", { name: "SQLite" })).toHaveAttribute("aria-pressed", "true")
		expect(screen.getByRole("button", { name: "PostgreSQL" })).toHaveAttribute("aria-pressed", "false")
	})

	it("submits all answers together, with free-form answers winning over a picked suggestion", () => {
		const { onSubmit } = renderQuestions()
		expect(submitButton()).toBeDisabled()

		fireEvent.click(screen.getByRole("button", { name: "PostgreSQL" }))
		fireEvent.click(screen.getByRole("button", { name: "OAuth" }))
		fireEvent.click(tab('chat:multipleQuestions.tab {"number":2}'))
		fireEvent.change(otherAnswer(), { target: { value: "  Passkeys  " } })
		expect(screen.getByRole("button", { name: "OAuth" })).toHaveAttribute("aria-pressed", "false")

		expect(screen.getByText('chat:multipleQuestions.answered {"count":2,"total":3}')).toBeInTheDocument()
		fireEvent.click(submitButton())

		expect(onSubmit).toHaveBeenCalledWith(
			formatQuestionAnswers(questions, ["PostgreSQL", "Passkeys", undefined]),
			expect.anything(),
		)
	})

	it("keeps the answers when the row mounts again", () => {
		const ts = nextTs++
		const { unmount } = render(<MultipleQuestions questions={questions} ts={ts} onSubmit={vi.fn()} />)
		fireEvent.change(otherAnswer(), { target: { value: "MySQL" } })
		unmount()

		render(<MultipleQuestions questions={questions} ts={ts} onSubmit={vi.fn()} />)

		expect(otherAnswer()).toHaveValue("MySQL")
	})

	it("cannot be changed or sent again once answered", () => {
		renderQuestions({ isAnswered: true })

		expect(screen.queryByRole("button", { name: "chat:multipleQuestions.submit" })).not.toBeInTheDocument()
		expect(screen.getByRole("button", { name: "PostgreSQL" })).toBeDisabled()
		expect(otherAnswer()).toBeDisabled()
		fireEvent.click(tab("Port"))
		expect(screen.getByTestId("question")).toHaveTextContent("Which port?")
	})
})
