import { useState } from "react"
import { SquareArrowDown } from "lucide-react"

import { useAppTranslation } from "@src/i18n/TranslationContext"
import { vscode } from "@src/utils/vscode"
import { Button, StandardTooltip } from "@src/components/ui"

/** Moves the running command or MCP call of a chat row to the background. */
export const BackgroundButton = ({ executionId }: { executionId: string }) => {
	const { t } = useAppTranslation()
	const [clicked, setClicked] = useState(false)

	return (
		<StandardTooltip content={t("chat:taskActivity.backgroundTooltip")}>
			<Button
				variant="ghost"
				size="sm"
				className="h-6 px-1.5 gap-1 text-xs"
				disabled={clicked}
				data-testid="background-execution-button"
				onClick={(e) => {
					e.stopPropagation()
					setClicked(true)
					vscode.postMessage({ type: "backgroundExecution", executionId })
				}}>
				<SquareArrowDown className="size-3.5" />
				{t("chat:taskActivity.background")}
			</Button>
		</StandardTooltip>
	)
}

/** Shown on a chat row whose call runs in the background. */
export const BackgroundBadge = () => {
	const { t } = useAppTranslation()
	return (
		<span
			className="text-xs px-1.5 rounded-xs bg-vscode-badge-background text-vscode-badge-foreground whitespace-nowrap"
			data-testid="background-badge">
			{t("chat:taskActivity.inBackground")}
		</span>
	)
}
