// cd webview-ui && npx vitest run src/utils/__tests__/mcpArgumentLanguages.spec.ts

import { createHighlighter, type Highlighter, type ThemedToken } from "shiki"

import type { McpTool } from "@roo-code/types"

import {
	ARGUMENT_LANGUAGE_CHOICES,
	argumentLanguageName,
	embeddedLanguagesTransformer,
	isStringArgument,
	languageForMediaType,
	resolveArgumentLanguages,
	schemaArgumentLanguages,
} from "../mcpArgumentLanguages"
import { formatMcpArguments } from "../mcpArguments"

describe("languageForMediaType", () => {
	it.each([
		["text/x-shellscript", "shellscript"],
		["application/x-sh", "shellscript"],
		["text/x-python", "python"],
		["text/x-python; charset=utf-8", "python"],
		["Application/JavaScript", "javascript"],
		["application/sql", "sql"],
		["text/markdown", "markdown"],
		["text/x-ruby", "ruby"],
		["application/x-powershell", "powershell"],
	])("maps %s to %s", (mediaType, language) => {
		expect(languageForMediaType(mediaType)).toBe(language)
	})

	it.each([undefined, 42, "", "text/plain", "image/png", "text/x-not-a-language", "application/octet-stream"])(
		"maps %s to no language",
		(mediaType) => {
			expect(languageForMediaType(mediaType)).toBeUndefined()
		},
	)
})

const tool = (properties: Record<string, object>, argumentLanguages?: Record<string, string>): McpTool => ({
	name: "run",
	inputSchema: { type: "object", properties },
	...(argumentLanguages ? { argumentLanguages } : {}),
})

describe("resolveArgumentLanguages", () => {
	it("takes languages only from contentMediaType, never from names or values", () => {
		const t = tool({
			command: { type: "string", contentMediaType: "text/x-shellscript" },
			script: { type: "string" },
			python: { type: "string", description: "Python code" },
		})
		expect(schemaArgumentLanguages(t)).toEqual({ command: "shellscript" })
		expect(resolveArgumentLanguages(t)).toEqual({ command: "shellscript" })
	})

	it("lets the user's overrides win over the schema, add languages, and turn highlighting off", () => {
		const t = tool(
			{
				command: { type: "string", contentMediaType: "text/x-shellscript" },
				query: { type: "string", contentMediaType: "application/sql" },
				code: { type: "string" },
			},
			{ command: "none", query: "python", code: "javascript", unknownLanguage: "klingon" },
		)
		expect(resolveArgumentLanguages(t)).toEqual({ query: "python", code: "javascript" })
	})

	it.each([undefined, { name: "x" }, { name: "x", inputSchema: { type: "object" } }])(
		"has no languages for a tool without properties (%j)",
		(t) => {
			expect(resolveArgumentLanguages(t as McpTool | undefined)).toEqual({})
		},
	)
})

describe("isStringArgument", () => {
	it.each([
		[{ type: "string" }, true],
		[{ type: ["string", "null"] }, true],
		[{}, true],
		[{ type: "integer" }, false],
		[{ type: "array", items: { type: "string" } }, false],
	])("treats %j as a string argument: %s", (property, isString) => {
		expect(isStringArgument(property)).toBe(isString)
	})
})

describe("ARGUMENT_LANGUAGE_CHOICES", () => {
	it("lists the bundled languages by name", () => {
		const names = ARGUMENT_LANGUAGE_CHOICES.map((choice) => choice.name)
		expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b)))
		expect(ARGUMENT_LANGUAGE_CHOICES).toContainEqual({ id: "shellscript", name: "Shell" })
		expect(argumentLanguageName("python")).toBe("Python")
		expect(argumentLanguageName("not-a-language")).toBe("not-a-language")
	})
})

describe("embeddedLanguagesTransformer", () => {
	let highlighter: Highlighter

	beforeAll(async () => {
		highlighter = await createHighlighter({ themes: ["dark-plus"], langs: ["yaml", "shellscript", "python"] })
	})

	const tokensOf = (source: string, languages: Parameters<typeof embeddedLanguagesTransformer>[0]) => {
		let result: ThemedToken[][] = []
		highlighter.codeToHast(source, {
			lang: "yaml",
			theme: "dark-plus",
			transformers: [
				embeddedLanguagesTransformer(languages),
				{
					tokens(lines) {
						result = lines
					},
				},
			],
		})
		return result
	}
	const colorOf = (lines: ThemedToken[][], content: string) =>
		lines.flat().find((token) => token.content === content)?.color

	const source = formatMcpArguments(
		{
			command: 'for f in *.ts; do\n  grep -n "TODO" "$f"\ndone',
			script: "import sys\nprint(sys.argv)",
			note: "for a while\ndone",
			timeout_seconds: 60,
		},
		"yaml",
	)

	it("keeps the text exactly as the YAML, so only colours change", () => {
		const lines = tokensOf(source, { command: "shellscript", script: "python" })
		expect(lines.map((line) => line.map((token) => token.content).join("")).join("\n")).toBe(source)
	})

	it("colours each block as its own language, and leaves the others as YAML", () => {
		const plain = tokensOf(source, {})
		const embedded = tokensOf(source, { command: "shellscript", script: "python" })

		// In YAML, a block is one string; as Bash, `for` is a keyword with its own colour.
		const yamlStringColor = plain.flat().find((token) => token.content.includes("for f in"))?.color
		expect(colorOf(embedded, "for")).toBeDefined()
		expect(colorOf(embedded, "for")).not.toBe(yamlStringColor)
		expect(colorOf(embedded, "import")).not.toBe(yamlStringColor)
		// `note` has no language, so it keeps its YAML colours.
		expect(embedded[source.split("\n").indexOf("  for a while")]).toEqual(
			plain[source.split("\n").indexOf("  for a while")],
		)
		expect(colorOf(embedded, "timeout_seconds")).toBe(colorOf(plain, "timeout_seconds"))
	})

	it("keeps the offsets of the YAML text", () => {
		const lines = tokensOf(source, { command: "shellscript" })
		for (const token of lines.flat()) {
			expect(source.slice(token.offset, token.offset + token.content.length)).toBe(token.content)
		}
	})

	it("leaves quoted strings, nested values and other formats alone", () => {
		const nested = formatMcpArguments({ options: { command: "a\nb" }, command: "single line" }, "yaml")
		expect(tokensOf(nested, { command: "shellscript", options: "shellscript" })).toEqual(tokensOf(nested, {}))

		const json = formatMcpArguments({ command: "a\nb" }, "json")
		expect(tokensOf(json, { command: "shellscript" })).toEqual(tokensOf(json, {}))
	})

	it("colours a one-line argument written as a block", () => {
		const oneLine = formatMcpArguments({ command: 'echo "a: b" | wc -c' }, "yaml", ["command"])
		const lines = tokensOf(oneLine, { command: "shellscript" })
		expect(lines.map((line) => line.map((token) => token.content).join("")).join("\n")).toBe(oneLine)
		expect(colorOf(lines, "echo")).toBeDefined()
		expect(colorOf(lines, "echo")).not.toBe(colorOf(tokensOf(oneLine, {}), "echo"))
	})

	it("keeps a block's trailing newline and leading spaces", () => {
		const tricky = formatMcpArguments({ command: "  echo indented\necho next\n" }, "yaml")
		const lines = tokensOf(tricky, { command: "shellscript" })
		expect(lines.map((line) => line.map((token) => token.content).join("")).join("\n")).toBe(tricky)
		expect(colorOf(lines, "echo")).not.toBe(colorOf(tokensOf(tricky, {}), "echo"))
	})
})
