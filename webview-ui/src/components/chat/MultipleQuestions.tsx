import { useCallback, useEffect, useState } from "react"
import { Check } from "lucide-react"

import { formatQuestionAnswers, type FollowUpQuestion } from "@roo-code/types"

import { Button, Textarea } from "@/components/ui"
import { cn } from "@/lib/utils"
import { useAppTranslation } from "@src/i18n/TranslationContext"

import { Markdown } from "./Markdown"

interface Draft {
	/** Index of the picked suggestion */
	choice?: number
	/** Free-form answer; wins over `choice` when not blank */
	custom: string
}

interface MultipleQuestionsState {
	active: number
	drafts: Draft[]
}

// Keeps the answers while the chat list unmounts the row, e.g. when the user scrolls away.
const statesByTs = new Map<number, MultipleQuestionsState>()

const answerOf = (question: FollowUpQuestion, draft: Draft | undefined): string | undefined => {
	const custom = draft?.custom.trim()
	if (custom) return custom
	return draft?.choice !== undefined ? question.suggest[draft.choice]?.answer : undefined
}

interface MultipleQuestionsProps {
	questions: FollowUpQuestion[]
	ts: number
	isAnswered?: boolean
	onSubmit: (text: string, event: React.MouseEvent) => void
}

export const MultipleQuestions = ({ questions, ts, isAnswered = false, onSubmit }: MultipleQuestionsProps) => {
	const { t } = useAppTranslation()
	const [state, setState] = useState<MultipleQuestionsState>(
		() => statesByTs.get(ts) ?? { active: 0, drafts: questions.map(() => ({ custom: "" })) },
	)

	useEffect(() => {
		statesByTs.set(ts, state)
	}, [ts, state])

	const active = Math.min(state.active, questions.length - 1)
	const question = questions[active]
	const draft = state.drafts[active]
	const answers = questions.map((q, index) => answerOf(q, state.drafts[index]))
	const answeredCount = answers.filter((answer) => answer !== undefined).length

	const setDraft = useCallback(
		(index: number, next: Draft, moveOn: boolean) =>
			setState((previous) => {
				const drafts = previous.drafts.map((d, i) => (i === index ? next : d))
				if (!moveOn) return { ...previous, drafts }
				const nextOpen = questions.findIndex((q, i) => i > index && answerOf(q, drafts[i]) === undefined)
				return { active: nextOpen === -1 ? index : nextOpen, drafts }
			}),
		[questions],
	)

	if (!question) {
		return null
	}

	return (
		<div className="flex flex-col gap-2 mb-2" data-testid="multiple-questions">
			<div role="tablist" className="flex flex-wrap gap-1 border-b border-vscode-panel-border">
				{questions.map((q, index) => (
					<button
						key={index}
						type="button"
						role="tab"
						aria-selected={index === active}
						onClick={() => setState((previous) => ({ ...previous, active: index }))}
						className={cn(
							"flex items-center gap-1 px-2 py-1 -mb-px border-0 border-b-2 border-solid bg-transparent cursor-pointer text-sm",
							index === active
								? "border-vscode-focusBorder text-vscode-foreground"
								: "border-transparent text-vscode-descriptionForeground hover:text-vscode-foreground",
						)}>
						{answers[index] !== undefined && <Check className="size-3 shrink-0" aria-hidden />}
						{q.header ?? t("chat:multipleQuestions.tab", { number: index + 1 })}
					</button>
				))}
			</div>

			<div role="tabpanel" className="flex flex-col gap-2">
				<Markdown markdown={question.question} />
				{question.suggest.map((suggestion, index) => (
					<Button
						key={`${ts}-${active}-${index}`}
						variant="outline"
						disabled={isAnswered}
						aria-pressed={draft?.choice === index && !draft.custom.trim()}
						className={cn(
							"text-left whitespace-normal break-words w-full h-auto px-3 py-2 justify-start rounded-xl",
							draft?.choice === index &&
								!draft.custom.trim() &&
								"border-vscode-focusBorder bg-vscode-list-activeSelectionBackground text-vscode-list-activeSelectionForeground",
						)}
						onClick={() => setDraft(active, { choice: index, custom: "" }, true)}>
						{suggestion.answer}
					</Button>
				))}
				<Textarea
					value={draft?.custom ?? ""}
					disabled={isAnswered}
					placeholder={t("chat:multipleQuestions.otherAnswer")}
					aria-label={t("chat:multipleQuestions.otherAnswer")}
					className="min-h-[2.5rem] text-sm resize-y"
					onChange={(event) => setDraft(active, { choice: draft?.choice, custom: event.target.value }, false)}
				/>
			</div>

			{!isAnswered && (
				<div className="flex items-center justify-between gap-2">
					<span className="text-xs text-vscode-descriptionForeground">
						{t("chat:multipleQuestions.answered", { count: answeredCount, total: questions.length })}
					</span>
					<Button
						variant="primary"
						disabled={answeredCount === 0}
						onClick={(event) => onSubmit(formatQuestionAnswers(questions, answers), event)}>
						{t("chat:multipleQuestions.submit")}
					</Button>
				</div>
			)}
		</div>
	)
}
