import { useMemo, useState } from "react"

import type { McpTool } from "@roo-code/types"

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
import { embeddedLanguagesTransformer, resolveArgumentLanguages } from "@src/utils/mcpArgumentLanguages"

/**
 * The arguments of an MCP tool call, as YAML by default, with a switch to the exact JSON.
 * In YAML, a multi-line argument is highlighted in the language that the tool's schema
 * (`contentMediaType`) or the user's override in the MCP settings gives it.
 */
export const McpArgumentsView = ({ argumentsText, tool }: { argumentsText: string; tool?: McpTool }) => {
	const { t } = useAppTranslation()
	const [format, setFormat] = useState<McpArgumentsFormat>("yaml")
	const value = useMemo(() => parseMcpArguments(argumentsText), [argumentsText])
	const isStructured = value !== undefined

	const languagesKey = JSON.stringify(resolveArgumentLanguages(tool))
	const { transformers, languages, blockArguments } = useMemo(() => {
		const byArgument = JSON.parse(languagesKey) as ReturnType<typeof resolveArgumentLanguages>
		const embed = isStructured && format === "yaml" && Object.keys(byArgument).length > 0
		return {
			// Embedded languages first, so invisible characters inside them are marked too.
			transformers: [
				...(embed ? [embeddedLanguagesTransformer(byArgument)] : []),
				invisibleCharactersTransformer(),
			],
			languages: embed ? [...new Set(Object.values(byArgument))] : undefined,
			// Only literal blocks are highlighted, so one-line code arguments are written as blocks too.
			blockArguments: embed ? Object.keys(byArgument) : [],
		}
	}, [languagesKey, isStructured, format])

	const source = useMemo(
		() => (isStructured ? formatMcpArguments(value, format, blockArguments) : argumentsText),
		[isStructured, value, format, blockArguments, argumentsText],
	)
	const invisibleCount = useMemo(() => countInvisibleCharacters(source), [source])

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
				languages={languages}
				toolbarActions={formatSelect || undefined}
			/>
		</div>
	)
}
