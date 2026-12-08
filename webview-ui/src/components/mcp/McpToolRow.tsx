import { useRef } from "react"
import { VSCodeCheckbox } from "@vscode/webview-ui-toolkit/react"

import { MCP_ARGUMENT_LANGUAGE_NONE, type McpTool } from "@roo-code/types"

import { useAppTranslation } from "@src/i18n/TranslationContext"
import { vscode } from "@src/utils/vscode"
import {
	ARGUMENT_LANGUAGE_CHOICES,
	argumentLanguageName,
	isStringArgument,
	schemaArgumentLanguages,
} from "@src/utils/mcpArgumentLanguages"
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
	StandardTooltip,
	ToggleSwitch,
} from "@/components/ui"

const FROM_SERVER = "fromServer"

/** How the arguments view highlights one argument: as the server's schema says, as plain text, or in a chosen language. */
const ArgumentLanguageSelect = ({
	tool,
	argumentName,
	serverName,
	serverSource,
}: {
	tool: McpTool
	argumentName: string
	serverName: string
	serverSource?: "global" | "project"
}) => {
	const { t } = useAppTranslation()
	const fromSchema = schemaArgumentLanguages(tool)[argumentName]
	const value = tool.argumentLanguages?.[argumentName] ?? FROM_SERVER

	return (
		<Select
			value={value}
			onValueChange={(next) =>
				vscode.postMessage({
					type: "setMcpToolArgumentLanguage",
					serverName,
					source: serverSource || "global",
					toolName: tool.name,
					argumentName,
					argumentLanguage: next === FROM_SERVER ? undefined : next,
				})
			}>
			<SelectTrigger
				className="h-6 px-2 text-xs ml-auto shrink-0"
				aria-label={t("mcp:tool.argumentLanguage", { argument: argumentName })}
				data-testid={`argument-language-${tool.name}-${argumentName}`}>
				<SelectValue />
			</SelectTrigger>
			<SelectContent>
				<SelectItem value={FROM_SERVER}>
					{fromSchema
						? t("mcp:tool.argumentLanguageFromServer", { language: argumentLanguageName(fromSchema) })
						: t("mcp:tool.argumentLanguageFromServerNone")}
				</SelectItem>
				<SelectItem value={MCP_ARGUMENT_LANGUAGE_NONE}>{t("mcp:tool.argumentLanguageNone")}</SelectItem>
				{ARGUMENT_LANGUAGE_CHOICES.map(({ id, name }) => (
					<SelectItem key={id} value={id}>
						{name}
					</SelectItem>
				))}
			</SelectContent>
		</Select>
	)
}

type McpToolRowProps = {
	tool: McpTool
	serverName?: string
	serverSource?: "global" | "project"
	alwaysAllowMcp?: boolean
	isInChatContext?: boolean
}

const McpToolRow = ({ tool, serverName, serverSource, alwaysAllowMcp, isInChatContext = false }: McpToolRowProps) => {
	const { t } = useAppTranslation()
	const isToolEnabled = tool.enabledForPrompt ?? true
	const reportedAlwaysAllow = useRef(tool.alwaysAllow ?? false)
	reportedAlwaysAllow.current = tool.alwaysAllow ?? false

	const handleAlwaysAllowChange = (e: Event | React.FormEvent<HTMLElement>) => {
		if (!serverName) return
		const checked = (e.target as HTMLInputElement).checked
		// `VSCodeCheckbox` also emits `change` when React sets `checked`, e.g. after an external mcp.json edit; echoing that would revert the edit.
		if (checked === reportedAlwaysAllow.current) return
		vscode.postMessage({
			type: "toggleToolAlwaysAllow",
			serverName,
			source: serverSource || "global",
			toolName: tool.name,
			alwaysAllow: checked,
		})
	}

	const handleEnabledForPromptChange = () => {
		if (!serverName) return
		vscode.postMessage({
			type: "toggleToolEnabledForPrompt",
			serverName,
			source: serverSource || "global",
			toolName: tool.name,
			isEnabled: !tool.enabledForPrompt,
		})
	}

	return (
		<div key={tool.name} className="py-2 border-b border-vscode-panel-border last:border-b-0">
			<div
				data-testid="tool-row-container"
				className="flex items-center gap-4"
				onClick={(e) => e.stopPropagation()}>
				{/* Tool name section */}
				<div className="flex items-center min-w-0 flex-1">
					<span
						className={`codicon codicon-symbol-method mr-2 flex-shrink-0 ${
							isToolEnabled
								? "text-vscode-symbolIcon-methodForeground"
								: "text-vscode-descriptionForeground"
						}`}></span>
					<StandardTooltip content={tool.name}>
						<span
							className={`font-medium truncate ${
								isToolEnabled ? "text-vscode-foreground" : "text-vscode-descriptionForeground"
							}`}>
							{tool.name}
						</span>
					</StandardTooltip>
				</div>

				{/* Controls section */}
				{serverName && (
					<div className="flex items-center gap-4 flex-shrink-0">
						{/* Always Allow checkbox - only show when tool is enabled */}
						{alwaysAllowMcp && isToolEnabled && (
							<VSCodeCheckbox
								checked={tool.alwaysAllow}
								onChange={handleAlwaysAllowChange}
								data-tool={tool.name}
								className="text-xs">
								<span className="text-vscode-descriptionForeground whitespace-nowrap">
									{t("mcp:tool.alwaysAllow")}
								</span>
							</VSCodeCheckbox>
						)}

						{/* Enabled toggle switch - only show in settings context */}
						{!isInChatContext && (
							<StandardTooltip content={t("mcp:tool.togglePromptInclusion")}>
								<ToggleSwitch
									checked={isToolEnabled}
									onChange={handleEnabledForPromptChange}
									size="medium"
									aria-label={t("mcp:tool.togglePromptInclusion")}
									data-testid={`tool-prompt-toggle-${tool.name}`}
								/>
							</StandardTooltip>
						)}
					</div>
				)}
			</div>
			{tool.description && (
				<div className="mt-1 text-xs text-vscode-descriptionForeground">{tool.description}</div>
			)}
			{isToolEnabled &&
				tool.inputSchema &&
				"properties" in tool.inputSchema &&
				Object.keys(tool.inputSchema.properties as Record<string, any>).length > 0 && (
					<div className="mt-2 text-xs border border-vscode-panel-border rounded p-2">
						<div className="mb-1 text-[11px] uppercase text-vscode-descriptionForeground">
							{t("mcp:tool.parameters")}
						</div>
						{Object.entries(tool.inputSchema.properties as Record<string, any>).map(
							([paramName, schema]) => {
								const isRequired =
									tool.inputSchema &&
									"required" in tool.inputSchema &&
									Array.isArray(tool.inputSchema.required) &&
									tool.inputSchema.required.includes(paramName)

								return (
									<div key={paramName} className="flex items-baseline gap-2 mt-1">
										<code className="text-vscode-textPreformat-foreground">
											{paramName}
											{isRequired && <span className="text-vscode-errorForeground">*</span>}
										</code>
										<span className="break-words text-vscode-descriptionForeground">
											{schema.description || t("mcp:tool.noDescription")}
										</span>
										{serverName && !isInChatContext && isStringArgument(schema) && (
											<ArgumentLanguageSelect
												tool={tool}
												argumentName={paramName}
												serverName={serverName}
												serverSource={serverSource}
											/>
										)}
									</div>
								)
							},
						)}
					</div>
				)}
		</div>
	)
}

export default McpToolRow
