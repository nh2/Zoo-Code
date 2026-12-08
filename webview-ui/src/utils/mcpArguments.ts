import YAML from "yaml"
import type { ShikiTransformer, ThemedToken } from "shiki"

export type McpArgumentsFormat = "yaml" | "json"

/**
 * The arguments of an MCP tool call as a value, or undefined when the text is not complete JSON.
 * Arguments stream in while the model writes them, so a partial object stays text.
 */
export function parseMcpArguments(text: string | undefined): unknown {
	const trimmed = text?.trim()
	if (!trimmed || !/^(\{[\s\S]*\}|\[[\s\S]*\])$/.test(trimmed)) {
		return undefined
	}
	try {
		return JSON.parse(trimmed)
	} catch {
		return undefined
	}
}

/**
 * YAML shows a multi-line string as the text the tool receives, not as a JSON string full of `\n` escapes.
 * `version: "1.1"` quotes strings such as `no` that a YAML 1.1 reader would take for booleans,
 * and `lineWidth: 0` keeps long lines unfolded, so the shown text is the value.
 */
export function formatMcpArguments(
	value: unknown,
	format: McpArgumentsFormat,
	/** Top-level string arguments to write as literal blocks (`|-`) even when they are one line. */
	blockArguments: readonly string[] = [],
): string {
	if (format === "json") {
		return JSON.stringify(value, null, 2)
	}
	const options = { lineWidth: 0, blockQuote: "literal", version: "1.1" } as const
	const doc = new YAML.Document(value, options)
	const forced = blockArguments.flatMap((name) => {
		const node = doc.get(name, true)
		if (!YAML.isScalar(node) || typeof node.value !== "string" || node.value === "") {
			return []
		}
		node.type = "BLOCK_LITERAL"
		return [{ name, node, expected: node.value }]
	})
	let text = doc.toString(options)
	// Some strings do not survive as blocks, e.g. `yaml` writes "   " as a block that reads back as "".
	if (forced.length > 0) {
		const parsed: unknown = YAML.parse(text, options)
		const changed = forced.filter(
			({ name, expected }) => (parsed as Record<string, unknown> | null)?.[name] !== expected,
		)
		if (changed.length > 0) {
			changed.forEach(({ node }) => (node.type = undefined))
			text = doc.toString(options)
		}
	}
	return text.replace(/\n$/, "")
}

/**
 * Code points a reader cannot see, or that change how the text around them looks:
 * control characters (except tab and newline), invisible format characters,
 * bidirectional controls ("Trojan Source"), and tag characters, which can hide data.
 */
const INVISIBLE_RANGES: ReadonlyArray<readonly [number, number]> = [
	[0x0000, 0x0008],
	[0x000b, 0x001f],
	[0x007f, 0x009f],
	[0x00ad, 0x00ad],
	[0x034f, 0x034f],
	[0x061c, 0x061c],
	[0x115f, 0x1160],
	[0x17b4, 0x17b5],
	[0x180b, 0x180f],
	[0x200b, 0x200f],
	[0x2028, 0x202e],
	[0x2060, 0x206f],
	[0x3164, 0x3164],
	[0xfeff, 0xfeff],
	[0xffa0, 0xffa0],
	[0xfff9, 0xfffb],
	[0xe0000, 0xe007f],
]

/** Variation selectors, which can also hide data. One right after an emoji is how emoji are written. */
const VARIATION_SELECTOR_RANGES: ReadonlyArray<readonly [number, number]> = [
	[0xfe00, 0xfe0f],
	[0xe0100, 0xe01ef],
]

const EMOJI = /\p{Extended_Pictographic}/u

const inRanges = (codePoint: number, ranges: ReadonlyArray<readonly [number, number]>) =>
	ranges.some(([from, to]) => codePoint >= from && codePoint <= to)

/** The invisible characters of `text` with their UTF-16 offsets. */
export function findInvisibleCharacters(text: string): Array<{ index: number; character: string }> {
	const found: Array<{ index: number; character: string }> = []
	let index = 0
	let previous = ""
	for (const character of text) {
		const codePoint = character.codePointAt(0) ?? 0
		const isVariationSelector = inRanges(codePoint, VARIATION_SELECTOR_RANGES)
		if (inRanges(codePoint, INVISIBLE_RANGES) || (isVariationSelector && !EMOJI.test(previous))) {
			found.push({ index, character })
		}
		previous = character
		index += character.length
	}
	return found
}

export function countInvisibleCharacters(text: string): number {
	return findInvisibleCharacters(text).length
}

export function invisibleCharacterMarker(character: string): string {
	const codePoint = character.codePointAt(0) ?? 0
	return `<U+${codePoint.toString(16).toUpperCase().padStart(4, "0")}>`
}

const MARKER_COLOR = "var(--vscode-editorWarning-foreground)"
const MARKER_BACKGROUND = "var(--vscode-inputValidation-warningBackground)"

/**
 * Replaces each invisible character with a highlighted `<U+XXXX>` marker, so a reviewer sees it.
 * Markers are told apart by token identity: the same text typed by someone is not highlighted.
 */
export function invisibleCharactersTransformer(): ShikiTransformer {
	const markers = new WeakSet<ThemedToken>()
	return {
		name: "zoo:invisible-characters",
		tokens(lines) {
			return lines.map((line) =>
				line.flatMap((token) => {
					const found = findInvisibleCharacters(token.content)
					if (found.length === 0) {
						return [token]
					}
					const parts: ThemedToken[] = []
					let last = 0
					for (const { index, character } of found) {
						if (index > last) {
							parts.push({
								...token,
								content: token.content.slice(last, index),
								offset: token.offset + last,
							})
						}
						const marker: ThemedToken = {
							...token,
							content: invisibleCharacterMarker(character),
							offset: token.offset + index,
							color: MARKER_COLOR,
							bgColor: MARKER_BACKGROUND,
						}
						markers.add(marker)
						parts.push(marker)
						last = index + character.length
					}
					if (last < token.content.length) {
						parts.push({ ...token, content: token.content.slice(last), offset: token.offset + last })
					}
					return parts
				}),
			)
		},
		span(node, _line, _col, _lineElement, token) {
			if (markers.has(token)) {
				node.properties["data-invisible-character"] = token.content
			}
		},
	}
}
