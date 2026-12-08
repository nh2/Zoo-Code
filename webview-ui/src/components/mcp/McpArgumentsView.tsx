import { useMemo, useState } from "react"

import { useAppTranslation } from "@src/i18n/TranslationContext"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@src/components/ui"
import CodeBlock from "@src/components/common/CodeBlock"
import {
	countInvisibleCharacters,
	formatMcpArguments,
	invisibleCharactersTransformer,
	parseMcpArguments,
	type McpArgumentsFormat,
} from "@src/utils/mcpArguments"

/** The arguments of an MCP tool call, as YAML by default, with a switch to the exact JSON. */
export const McpArgumentsView = ({ argumentsText }: { argumentsText: string }) => {
	const { t } = useAppTranslation()
	const [format, setFormat] = useState<McpArgumentsFormat>("yaml")
	const value = useMemo(() => parseMcpArguments(argumentsText), [argumentsText])
	const isStructured = value !== undefined
	const source = isStructured ? formatMcpArguments(value, format) : argumentsText
	const invisibleCount = useMemo(() => countInvisibleCharacters(source), [source])
	const transformers = useMemo(() => [invisibleCharactersTransformer()], [])

	const formatSelect = isStructured && (
		<Select value={format} onValueChange={(next) => setFormat(next as McpArgumentsFormat)}>
			<SelectTrigger
				className="h-6 px-2 text-xs"
				aria-label={t("mcp:arguments.format")}
				data-testid="mcp-arguments-format">
				<SelectValue />
			</SelectTrigger>
			<SelectContent>
				<SelectItem value="yaml">{t("mcp:arguments.yaml")}</SelectItem>
				<SelectItem value="json">{t("mcp:arguments.json")}</SelectItem>
			</SelectContent>
		</Select>
	)

	return (
		<div data-testid="mcp-arguments">
			{invisibleCount > 0 && (
				<div
					className="mb-1 text-xs text-vscode-editorWarning-foreground"
					data-testid="mcp-arguments-invisible-notice">
					{t("mcp:arguments.invisibleCharacters", { count: invisibleCount })}
				</div>
			)}
			<CodeBlock
				source={source}
				language={isStructured ? format : "json"}
				transformers={transformers}
				toolbarActions={formatSelect || undefined}
			/>
		</div>
	)
}
