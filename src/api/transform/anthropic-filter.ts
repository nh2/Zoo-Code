import { Anthropic } from "@anthropic-ai/sdk"

import type { IssuedThinkingBlock } from "./stream"

/**
 * Set of content block types that are valid for Anthropic API.
 * Only these types will be passed through to the API.
 * See: https://docs.anthropic.com/en/api/messages
 */
export const VALID_ANTHROPIC_BLOCK_TYPES = new Set([
	"text",
	"image",
	"tool_use",
	"tool_result",
	"thinking",
	"redacted_thinking",
	"document",
])

/** Removes Zoo's issuer marker, which the Anthropic API would reject as an unknown field. */
function withoutIssuer(block: Anthropic.Messages.ContentBlockParam): Anthropic.Messages.ContentBlockParam {
	if ((block.type !== "thinking" && block.type !== "redacted_thinking") || !("issuer" in block)) {
		return block
	}
	const { issuer: _issuer, ...rest } = block as IssuedThinkingBlock
	return rest
}

/**
 * Filters out non-Anthropic content blocks from messages before sending to Anthropic/Vertex API.
 * Uses an allowlist approach - only blocks with types in VALID_ANTHROPIC_BLOCK_TYPES are kept.
 * This automatically filters out:
 * - Internal "reasoning" blocks (Roo Code's internal representation)
 * - Gemini's "thoughtSignature" blocks (encrypted reasoning continuity tokens)
 * - Any other unknown block types
 */
export function filterNonAnthropicBlocks(
	messages: Anthropic.Messages.MessageParam[],
): Anthropic.Messages.MessageParam[] {
	return messages
		.map((message) => {
			if (typeof message.content === "string") {
				return message
			}

			const filteredContent = message.content
				.filter((block) => {
					const blockType = (block as { type: string }).type
					// Only keep block types that Anthropic recognizes
					return VALID_ANTHROPIC_BLOCK_TYPES.has(blockType)
				})
				.map(withoutIssuer)

			// If all content was filtered out, return undefined to filter the message later
			if (filteredContent.length === 0) {
				return undefined
			}

			return {
				...message,
				content: filteredContent,
			}
		})
		.filter((message): message is Anthropic.Messages.MessageParam => message !== undefined)
}
