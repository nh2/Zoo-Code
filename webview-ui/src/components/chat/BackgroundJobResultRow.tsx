import { useState } from "react"
import { ChevronDown, Server, SquareTerminal } from "lucide-react"

import type { BackgroundJobResultMessage } from "@roo-code/types"

import { safeJsonParse } from "@roo/core"

import { useAppTranslation } from "@src/i18n/TranslationContext"
import { cn } from "@src/lib/utils"

import CodeBlock from "../common/CodeBlock"

/** The result of a command or MCP call that ran in the background, shown when it reached the model. */
export const BackgroundJobResultRow = ({ text }: { text?: string }) => {
	const { t } = useAppTranslation()
	const [expanded, setExpanded] = useState(false)
	const result = safeJsonParse<BackgroundJobResultMessage>(text || "{}")

	if (!result?.id) {
		return null
	}

	const Icon = result.kind === "command" ? SquareTerminal : Server
	const titleKey = result.cancelReason
		? "chat:taskActivity.result.cancelled"
		: result.stoppedByModel
			? "chat:taskActivity.result.stopped"
			: result.cancelled
				? "chat:taskActivity.result.cancelled"
				: result.kind === "command"
					? "chat:taskActivity.result.command"
					: "chat:taskActivity.result.mcp"

	return (
		<div data-testid="background-job-result">
			<button
				type="button"
				className="flex items-center gap-2 w-full text-left bg-transparent border-0 p-0 cursor-pointer text-vscode-foreground"
				onClick={() => setExpanded(!expanded)}>
				<Icon className="size-4 shrink-0" />
				<span className="font-bold">{t(titleKey)}</span>
				<code className="truncate min-w-0">{result.title}</code>
				<div className="flex-1" />
				<ChevronDown className={cn("size-4 shrink-0 transition-transform", expanded && "rotate-180")} />
			</button>
			{result.cancelReason && (
				<div
					className="ml-6 mt-1 text-sm text-vscode-descriptionForeground"
					data-testid="background-job-reason">
					{t("chat:taskActivity.result.reason", { reason: result.cancelReason })}
				</div>
			)}
			{expanded && (
				<div className="mt-2 ml-6 bg-vscode-editor-background border border-vscode-border rounded-xs p-2">
					<CodeBlock source={result.output} language="log" />
				</div>
			)}
		</div>
	)
}
