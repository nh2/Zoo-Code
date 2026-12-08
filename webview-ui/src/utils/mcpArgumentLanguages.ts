import YAML from "yaml"
import {
	bundledLanguages,
	bundledLanguagesInfo,
	type BundledLanguage,
	type ShikiTransformer,
	type ThemedToken,
} from "shiki"

import { MCP_ARGUMENT_LANGUAGE_NONE, type McpTool } from "@roo-code/types"

/** Media types that name a language other than by `text/x-<language>` or `application/x-<language>`. */
const MEDIA_TYPE_LANGUAGES: Record<string, BundledLanguage> = {
	"text/x-shellscript": "shellscript",
	"application/x-shellscript": "shellscript",
	"application/x-sh": "shellscript",
	"text/x-sh": "shellscript",
	"text/x-python": "python",
	"application/x-python-code": "python",
	"text/javascript": "javascript",
	"application/javascript": "javascript",
	"application/ecmascript": "javascript",
	"text/typescript": "typescript",
	"application/typescript": "typescript",
	"application/json": "json",
	"application/sql": "sql",
	"text/html": "html",
	"text/css": "css",
	"text/markdown": "markdown",
	"text/xml": "xml",
	"application/xml": "xml",
	"text/yaml": "yaml",
	"application/yaml": "yaml",
	"application/toml": "toml",
	"application/graphql": "graphql",
}

export function isArgumentLanguage(name: string): name is BundledLanguage {
	return Object.hasOwn(bundledLanguages, name)
}

/** The Shiki language that a JSON Schema `contentMediaType` names, if any. Parameters such as `; charset=utf-8` are ignored. */
export function languageForMediaType(mediaType: unknown): BundledLanguage | undefined {
	if (typeof mediaType !== "string") {
		return undefined
	}
	const essence = mediaType.split(";")[0].trim().toLowerCase()
	if (Object.hasOwn(MEDIA_TYPE_LANGUAGES, essence)) {
		return MEDIA_TYPE_LANGUAGES[essence]
	}
	const subtype = /^(?:text|application)\/x-([a-z0-9#+-]+)$/.exec(essence)?.[1]
	return subtype && isArgumentLanguage(subtype) ? subtype : undefined
}

function schemaProperties(tool: McpTool | undefined): Record<string, unknown> {
	const schema = tool?.inputSchema as { properties?: unknown } | undefined
	const properties = schema?.properties
	return properties && typeof properties === "object" ? (properties as Record<string, unknown>) : {}
}

/** The languages that the tool's input schema gives its top-level arguments through `contentMediaType`. */
export function schemaArgumentLanguages(tool: McpTool | undefined): Record<string, BundledLanguage> {
	const languages: Record<string, BundledLanguage> = {}
	for (const [name, property] of Object.entries(schemaProperties(tool))) {
		const language = languageForMediaType((property as { contentMediaType?: unknown } | null)?.contentMediaType)
		if (language) {
			languages[name] = language
		}
	}
	return languages
}

/** The language of each top-level argument: the user's override if set, else the schema hint. */
export function resolveArgumentLanguages(tool: McpTool | undefined): Record<string, BundledLanguage> {
	const languages = schemaArgumentLanguages(tool)
	for (const [name, language] of Object.entries(tool?.argumentLanguages ?? {})) {
		if (language === MCP_ARGUMENT_LANGUAGE_NONE) {
			delete languages[name]
		} else if (isArgumentLanguage(language)) {
			languages[name] = language
		}
	}
	return languages
}

/** Whether the schema lets a top-level argument be a string, which is all a language can apply to. */
export function isStringArgument(property: unknown): boolean {
	const type = (property as { type?: unknown } | null)?.type
	return type === undefined || type === "string" || (Array.isArray(type) && type.includes("string"))
}

/** The languages a user can choose for an argument, by display name. */
export const ARGUMENT_LANGUAGE_CHOICES: ReadonlyArray<{ id: BundledLanguage; name: string }> = bundledLanguagesInfo
	.map(({ id, name }) => ({ id: id as BundledLanguage, name }))
	.sort((a, b) => a.name.localeCompare(b.name))

export function argumentLanguageName(language: string): string {
	return bundledLanguagesInfo.find((info) => info.id === language)?.name ?? language
}

/**
 * Highlights each top-level YAML literal block (`|`) whose key has a language in that language.
 * The block is highlighted as one piece, so constructs spanning lines (heredocs, strings) stay right.
 * A block whose lines do not match its value (which would be a bug) keeps its YAML colours.
 */
export function embeddedLanguagesTransformer(languages: Record<string, BundledLanguage>): ShikiTransformer {
	return {
		name: "zoo:embedded-languages",
		tokens(lines) {
			// Only single-theme highlighting (as CodeBlock does) has one theme to use for the embedded code.
			const theme = "theme" in this.options ? this.options.theme : undefined
			if (typeof theme !== "string" || Object.keys(languages).length === 0) {
				return
			}
			const source = this.source
			const doc = YAML.parseDocument(source, { version: "1.1" })
			if (!YAML.isMap(doc.contents)) {
				return
			}
			const sourceLines = source.split("\n")
			const lineStarts: number[] = []
			let offset = 0
			for (const line of sourceLines) {
				lineStarts.push(offset)
				offset += line.length + 1
			}
			const lineOf = (position: number) => {
				let line = 0
				while (line + 1 < lineStarts.length && lineStarts[line + 1] <= position) {
					line++
				}
				return line
			}

			for (const pair of doc.contents.items) {
				if (!YAML.isScalar(pair.key) || !YAML.isScalar(pair.value)) {
					continue
				}
				const language = languages[String(pair.key.value)]
				const { value, range, type } = pair.value
				if (!language || type !== "BLOCK_LITERAL" || typeof value !== "string" || !range) {
					continue
				}
				const code = value.endsWith("\n") ? value.slice(0, -1) : value
				const codeLines = code.split("\n")
				const first = lineOf(range[0]) + 1
				const fitsSource = codeLines.every((codeLine, i) => {
					const sourceLine = sourceLines[first + i]
					return (
						sourceLine !== undefined &&
						sourceLine.endsWith(codeLine) &&
						/^ *$/.test(sourceLine.slice(0, sourceLine.length - codeLine.length))
					)
				})
				if (!fitsSource || first + codeLines.length > lines.length) {
					continue
				}

				const highlighted = this.codeToTokens(code, { lang: language, theme })
				let codeLineStart = 0
				codeLines.forEach((codeLine, i) => {
					const lineStart = lineStarts[first + i]
					const indent = sourceLines[first + i].length - codeLine.length
					const shift = lineStart + indent - codeLineStart
					const shifted: ThemedToken[] = (highlighted.tokens[i] ?? []).map((token) => ({
						...token,
						offset: token.offset + shift,
					}))
					codeLineStart += codeLine.length + 1
					lines[first + i] = [
						...(indent > 0
							? [{ content: " ".repeat(indent), offset: lineStart, color: highlighted.fg }]
							: []),
						...shifted,
					]
				})
			}
			return lines
		},
	}
}
