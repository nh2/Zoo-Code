// cd webview-ui && npx vitest run src/utils/__tests__/mcpArguments.spec.ts

import { createHighlighter, type Highlighter } from "shiki"
import YAML from "yaml"

import {
	countInvisibleCharacters,
	formatMcpArguments,
	invisibleCharacterMarker,
	invisibleCharactersTransformer,
	parseMcpArguments,
} from "../mcpArguments"

describe("parseMcpArguments", () => {
	it.each([
		['{"a":1}', { a: 1 }],
		["[1, 2]", [1, 2]],
		['  {"a": "b"}  ', { a: "b" }],
	])("parses complete JSON %s", (text, value) => {
		expect(parseMcpArguments(text)).toEqual(value)
	})

	it.each([undefined, "", '{"a": 1', "not json", '"just a string"', "42", "{broken}"])(
		"leaves %s as text",
		(text) => {
			expect(parseMcpArguments(text)).toBeUndefined()
		},
	)
})

describe("formatMcpArguments", () => {
	const args = {
		command: 'cd /repo &&\n  for f in *.ts; do\n\tgrep -n "TODO" "$f" | sed \'s/\\t/ /\'\n  done',
		timeout_seconds: 60,
	}

	it("writes multi-line strings as literal YAML blocks, exactly as the tool gets them", () => {
		expect(formatMcpArguments(args, "yaml")).toBe(
			[
				"command: |-",
				"  cd /repo &&",
				"    for f in *.ts; do",
				'  \tgrep -n "TODO" "$f" | sed \'s/\\t/ /\'',
				"    done",
				"timeout_seconds: 60",
			].join("\n"),
		)
	})

	it("writes the exact JSON on request", () => {
		expect(formatMcpArguments(args, "json")).toBe(JSON.stringify(args, null, 2))
	})

	it("quotes strings a YAML 1.1 reader would take for other types", () => {
		expect(formatMcpArguments({ a: "no", b: "on", c: "0123", d: "null" }, "yaml")).toBe(
			['a: "no"', 'b: "on"', 'c: "0123"', 'd: "null"'].join("\n"),
		)
	})

	it("keeps a carriage return visible as an escape", () => {
		expect(formatMcpArguments({ command: "echo a\r\necho b" }, "yaml")).toBe('command: "echo a\\r\\necho b"')
	})

	it("does not fold long lines", () => {
		const long = "x".repeat(300)
		expect(formatMcpArguments({ a: `${long}\n${long}` }, "yaml")).toBe(`a: |-\n  ${long}\n  ${long}`)
	})

	describe("with block arguments", () => {
		it.each([
			["a plain one-liner", "ls -la", "command: |-\n  ls -la"],
			["a one-liner YAML would quote", 'echo "a: b" # x', 'command: |-\n  echo "a: b" # x'],
			["a value YAML 1.1 reads as a boolean", "no", "command: |-\n  no"],
			["leading spaces", "  ls", "command: |2-\n    ls"],
		])("writes %s as a literal block", (_name, command, expected) => {
			expect(formatMcpArguments({ command }, "yaml", ["command"])).toBe(expected)
		})

		it.each([
			["only spaces", "   "],
			["empty", ""],
			["a carriage return", "echo a\r\necho b"],
			["a control character", "\u0007bell"],
		])("keeps the normal style for a string with %s", (_name, command) => {
			expect(formatMcpArguments({ command }, "yaml", ["command"])).toBe(formatMcpArguments({ command }, "yaml"))
		})

		it("leaves other arguments, nested values, non-strings and JSON alone", () => {
			const args = { command: "ls", other: "ls", options: { command: "ls" }, timeout: 5 }
			expect(formatMcpArguments(args, "yaml", ["command", "options", "timeout", "missing"])).toBe(
				"command: |-\n  ls\nother: ls\noptions:\n  command: ls\ntimeout: 5",
			)
			expect(formatMcpArguments(args, "json", ["command"])).toBe(JSON.stringify(args, null, 2))
		})

		it("always reads back as the same value", () => {
			const args = { a: "ls", b: "   ", c: "x\n", d: "x\n\n", e: "\n", f: "\tx", g: "#x", h: "- y", i: "a\r\nb" }
			const text = formatMcpArguments(args, "yaml", Object.keys(args))
			expect(YAML.parse(text, { version: "1.1" })).toEqual(args)
		})
	})
})

describe("countInvisibleCharacters", () => {
	it.each([
		["plain text\twith a tab\nand a newline", 0],
		["echo safe \u202E;rm -rf ~", 1],
		["ls\u200B-la\u200D", 2],
		["\u0007bell", 1],
		["tag \u{E0041}\u{E0042}", 2],
		// One variation selector after an emoji is how emoji are written; more of them can hide data.
		["\u2764\uFE0F", 0],
		["\u2764\uFE0F\uFE01\uFE02", 2],
		["a\uFE0F", 1],
	])("counts the invisible characters in %j", (text, count) => {
		expect(countInvisibleCharacters(text)).toBe(count)
	})
})

describe("invisibleCharacterMarker", () => {
	it.each([
		["\u202E", "<U+202E>"],
		["\u0007", "<U+0007>"],
		["\u{E0041}", "<U+E0041>"],
	])("names %j as %s", (character, marker) => {
		expect(invisibleCharacterMarker(character)).toBe(marker)
	})
})

describe("invisibleCharactersTransformer", () => {
	let highlighter: Highlighter

	beforeAll(async () => {
		highlighter = await createHighlighter({ themes: ["dark-plus"], langs: ["yaml"] })
	})

	const render = (code: string) =>
		highlighter.codeToHtml(code, {
			lang: "yaml",
			theme: "dark-plus",
			transformers: [invisibleCharactersTransformer()],
		})

	it("replaces an invisible character with a highlighted marker", () => {
		const html = render("command: |-\n  echo safe \u202E;rm -rf ~")

		expect(html).not.toContain("\u202E")
		expect(html).toContain('data-invisible-character="<U+202E>">&#x3C;U+202E></span>')
		expect(html).toContain("var(--vscode-inputValidation-warningBackground)")
		expect(html).toContain(";rm -rf ~")
	})

	it("does not highlight a marker that is part of the text itself", () => {
		const html = render("note: <U+202E> is a marker")

		expect(html).not.toContain("data-invisible-character")
	})

	it("leaves text without invisible characters as Shiki renders it", () => {
		const code = "a: 1\nb: |-\n  two\n  lines"
		const plain = highlighter.codeToHtml(code, { lang: "yaml", theme: "dark-plus" })

		expect(render(code)).toBe(plain)
	})
})
