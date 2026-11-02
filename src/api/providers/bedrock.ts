import {
	BedrockRuntimeClient,
	ConverseStreamCommand,
	ConverseCommand,
	BedrockRuntimeClientConfig,
	ContentBlock,
	Message,
	SystemContentBlock,
	Tool,
	ToolConfiguration,
	ToolChoice,
} from "@aws-sdk/client-bedrock-runtime"
import { NodeHttpHandler } from "@smithy/node-http-handler"
import OpenAI from "openai"
import { fromIni } from "@aws-sdk/credential-providers"
import { Anthropic } from "@anthropic-ai/sdk"
import {
	calculateBedrockCacheCost,
	type BedrockCacheDetail,
	type BedrockCacheState,
	type BedrockCacheTtl,
} from "./bedrock-cache-cost"
import { HttpProxyAgent } from "http-proxy-agent"
import { HttpsProxyAgent } from "https-proxy-agent"

import {
	type ModelInfo,
	type ProviderSettings,
	type BedrockModelId,
	type BedrockServiceTier,
	bedrockDefaultModelId,
	bedrockModels,
	getBedrockModelInfoWithPrices,
	getBedrockInferenceRegionPrefix,
	resolveBedrockErgoRoute,
	type BedrockErgoRoute,
	bedrockDefaultPromptRouterModelId,
	BEDROCK_DEFAULT_TEMPERATURE,
	BEDROCK_MAX_TOKENS,
	BEDROCK_DEFAULT_CONTEXT,
	AWS_INFERENCE_PROFILE_MAPPING,
	BEDROCK_1M_CONTEXT_MODEL_IDS,
	BEDROCK_THINKING_DISABLE_MODEL_IDS,
	BEDROCK_GLOBAL_INFERENCE_MODEL_IDS,
	BEDROCK_SERVICE_TIER_MODEL_IDS,
	BEDROCK_SERVICE_TIER_PRICING,
	SERVICE_TIER_KEY,
	ApiProviderError,
	resolveBedrockCustomArnBaseModelId,
	BEDROCK_CUSTOM_ARN_OTHER_BASE_MODEL,
} from "@roo-code/types"
import { TelemetryService } from "@roo-code/telemetry"

import type { ApiStream, ApiStreamChunk } from "../transform/stream"
import { CLAUDE_THINKING_ISSUER } from "../transform/stream"
import { BaseProvider } from "./base-provider"
import { logger } from "../../utils/logging"
import { Package } from "../../shared/package"
import { MultiPointStrategy } from "../transform/cache-strategy/multi-point-strategy"
import { ModelInfo as CacheModelInfo } from "../transform/cache-strategy/types"
import { convertToBedrockConverseMessages as sharedConverter } from "../transform/bedrock-converse-format"
import { getModelParams } from "../transform/model-params"
import { shouldUseReasoningBudget } from "../../shared/api"
import { normalizeToolSchema } from "../../utils/json-schema"
import { getSystemProxyUrl } from "../../utils/networkProxy"
import type { SingleCompletionHandler, ApiHandlerCreateMessageMetadata, CompletePromptOptions } from "../index"
import { mergeAbortSignalAndTimeout } from "./utils/abort-signal"
import { OutputTokenLimitError } from "./utils/output-token-limit-error"

/************************************************************************************
 *
 *     TYPES
 *
 *************************************************************************************/

// Define interface for Bedrock inference config
interface BedrockInferenceConfig {
	maxTokens: number
	temperature?: number
}

/**
 * Asks Bedrock to forward Anthropic's `stop_details`, which names the classifier category behind a refusal
 * (for example `reasoning_extraction`). Bedrock reports such refusals only as `content_filtered` otherwise.
 * See #1820.
 *
 * ConverseStream resolves these pointers against the final `message_delta` event of Anthropic's
 * streaming format, where the field sits under `delta`, not against the non-streaming message.
 * AWS doesn't document this; Vercel's AI SDK found the same for `/delta/stop_sequence`.
 * Verified live on 2026-09-27: `/stop_details` came back as nothing,
 * while `/delta/stop_details` returned `{"delta":{"stop_details":null}}` in
 * `messageStop.additionalModelResponseFields` on an ordinary turn.
 * A valid pointer the model doesn't return is ignored.
 *
 * - https://platform.claude.com/docs/en/build-with-claude/refusals-and-fallback#what-a-refusal-looks-like
 * - https://docs.aws.amazon.com/bedrock/latest/userguide/conversation-inference.html#converse-additional-model-response-field-paths
 * - https://github.com/vercel/ai/commit/afe9730ab7e1d187b5b18b829636046ef5b8eb06
 */
const ANTHROPIC_RESPONSE_FIELD_PATHS = ["/delta/stop_details"]

/** Renders forwarded `stop_details` as `category: explanation`; the explanation text is unstable, so it's shown, not parsed. */
export function formatStopDetails(fields: Record<string, unknown> | undefined): string | undefined {
	const delta = fields?.delta
	const details = delta && typeof delta === "object" ? (delta as Record<string, unknown>).stop_details : undefined
	if (!details || typeof details !== "object") {
		return undefined
	}
	const { type, category, explanation } = details as Record<string, unknown>
	const parts = [category ?? type, explanation].filter(
		(part): part is string => typeof part === "string" && part.length > 0,
	)
	return parts.length > 0 ? parts.join(": ") : undefined
}

/**
 * Models that write short user-facing progress updates between tool calls
 * ("what I found, what I'm doing next") as separate `thinking` blocks rather than `text` blocks.
 *
 * At the default `thinking.display` ("omitted" on these models), those blocks come back with an
 * empty `thinking` field, so explanations the user asks for before a tool call never reach the UI.
 * `display: "updates"` (beta) returns the progress-update text while reasoning stays hidden.
 * See #1820.
 *
 * - https://platform.claude.com/docs/en/build-with-claude/thinking#progress-updates
 * - https://platform.claude.com/docs/en/models/opus-5-5/migration-guide#text-between-tool-calls
 * - https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompting-claude-opus-5-5#user-facing-progress-updates
 */
const PROGRESS_UPDATE_MODEL_PATTERNS = [
	"opus-5-5", // Claude Opus 5.5
	"fable-5", // Claude Fable 5 and 5.1
	"mythos-5-1", // Claude Mythos 5.1
] as const
const THINKING_DISPLAY_UPDATES_BETA = "thinking-display-updates-2026-08-18"

/**
 * Thinking blocks are sent back to these models with their signatures, across the whole history,
 * so the model keeps its earlier reasoning instead of starting over at each step.
 * Anthropic's guidance (thinking#preserving-thinking-blocks):
 *
 * > Required: within a tool-use turn, pass thinking blocks back.
 * > Recommended: across turns, pass everything back.
 * > Allowed: outside tool use, omit prior turns' thinking.
 *
 * Bedrock accepted round-tripped `reasoningContent` blocks for Opus 5.5, Fable 5 and Fable 5.1
 * in a live test (2026-09-27). The other models are here because AWS documents preserved thinking
 * for them; Mythos 5.1, Mythos 5.2, Fable 5.2, Sonnet 5.5 and Haiku 5.5 weren't tested.
 */
const THINKING_ROUND_TRIP_MODEL_PATTERNS = [
	"opus-5-5", // Claude Opus 5.5
	"fable-5", // Claude Fable 5, 5.1 and 5.2
	"mythos-5-1", // Claude Mythos 5.1
	"mythos-5-2", // Claude Mythos 5.2
	"sonnet-5-5", // Claude Sonnet 5.5
	"haiku-5-5", // Claude Haiku 5.5
] as const

/**
 * Fable 5.2, Mythos 5.2, Fable 5.1, Opus 5.5, Sonnet 5.5 and Haiku 5.5 bind each thinking block
 * to the conversation prefix before it: an edited system prompt, tool list or earlier message
 * makes the block invalid. Zoo edits the prefix (condensing, mode switches, environment details),
 * so `drop_block` asks the API to drop invalid blocks rather than reject the request.
 * By default the API rejects it on Fable 5.2 and Mythos 5.2, and on the others for AWS accounts
 * that first used Claude on Bedrock on or after 2026-08-31.
 * It's sent to every round-trip model, not only those:
 * AWS says Mythos 5.1 "records the same signature but doesn't run" the check,
 * and doesn't mention Fable 5, so sending it keeps them safe if that changes.
 * The live test accepted it on Opus 5.5, Fable 5 and Fable 5.1, including after a system-prompt edit.
 *
 * On Sonnet 5.5 and Haiku 5.5, `block_binding` works only with adaptive thinking,
 * so blocks are sent back only in requests with adaptive thinking (see `createMessage`).
 *
 * Switching models needs no handling here. Each model reads thinking blocks only from some other
 * models (a table per model pair in the AWS docs), and the API drops the rest without an error;
 * after a switch back, they are read again. The same applies to blocks from another account.
 *
 * Zoo can't tell which blocks were dropped, because it uses ConverseStream.
 * The API lists them in `input_transformations`, which it puts in the `message_start` event
 * of Anthropic's own streaming format (what InvokeModelWithResponseStream returns unchanged).
 * AWS documents that ConverseStream returns any field requested in `additionalModelResponseFieldPaths`,
 * but we observe the opposite for this field (live test, 2026-09-27):
 * ConverseStream only resolved paths into the final `message_delta` event
 * (the same behaviour noted at `ANTHROPIC_RESPONSE_FIELD_PATHS`, which Vercel's AI SDK also found).
 * `/delta/stop_details` and `/usage` came back; `/input_transformations` and
 * `/message/input_transformations` did not.
 * Non-streaming Converse and InvokeModelWithResponseStream did return `input_transformations`.
 *
 * - https://platform.claude.com/docs/en/build-with-claude/thinking#preserving-thinking-blocks
 * - https://platform.claude.com/docs/en/build-with-claude/preserved-thinking
 * - https://docs.aws.amazon.com/bedrock/latest/userguide/claude-messages-thinking-block-binding.html
 * - https://docs.aws.amazon.com/bedrock/latest/userguide/conversation-inference.html#converse-additional-model-response-field-paths
 * - https://repost.aws/questions/QUJqYEmLvUTSOCZ6FkRCiqjA (question we asked)
 */
const THINKING_BINDING_CONTROLS_BETA = "thinking-binding-controls-2026-08-01"

type ThinkingBlockBinding = { prefix_mismatch_behavior: "error" | "drop_block" }

type ThinkingBlockInProgress = { text: string; signature: string; redacted?: Uint8Array }

function toThinkingBlockChunk(block: ThinkingBlockInProgress): ApiStreamChunk {
	return block.redacted
		? {
				type: "thinking_block",
				block: {
					type: "redacted_thinking",
					data: Buffer.from(block.redacted).toString("base64"),
					issuer: CLAUDE_THINKING_ISSUER,
				},
			}
		: {
				type: "thinking_block",
				block: {
					type: "thinking",
					thinking: block.text,
					signature: block.signature,
					issuer: CLAUDE_THINKING_ISSUER,
				},
			}
}

// Define interface for Bedrock additional model request fields
// This includes thinking configuration, 1M context beta, and other model-specific parameters
interface BedrockAdditionalModelFields {
	thinking?:
		| {
				type: "enabled"
				budget_tokens: number
		  }
		| {
				// Claude 4.7+ adaptive thinking — no budget_tokens, uses output_config.effort instead
				type: "adaptive"
				// "updates" returns only progress-update text, "summarized" also reasoning summaries.
				display?: "summarized" | "updates" | "omitted"
				block_binding?: ThinkingBlockBinding
		  }
		| { type: "disabled" }
		| { type: "between_tools" }
	output_config?: {
		// Claude 4.7+ effort levels: "low" | "medium" | "high" | "xhigh" | "max"
		effort: string
	}
	anthropic_beta?: string[]
	[key: string]: any // Add index signature to be compatible with DocumentType
}

// Define interface for Bedrock payload
interface BedrockPayload {
	modelId: BedrockModelId | string
	messages: Message[]
	system?: SystemContentBlock[]
	inferenceConfig: BedrockInferenceConfig
	anthropic_version?: string
	additionalModelRequestFields?: BedrockAdditionalModelFields
	additionalModelResponseFieldPaths?: string[]
	toolConfig?: ToolConfiguration
}

// Extended payload type that includes service_tier as a top-level parameter
// AWS Bedrock service tiers (STANDARD, FLEX, PRIORITY) are specified at the top level
// https://docs.aws.amazon.com/bedrock/latest/userguide/service-tiers-inference.html
type BedrockPayloadWithServiceTier = BedrockPayload & {
	[SERVICE_TIER_KEY]?: BedrockServiceTier
}

// Define specific types for content block events to avoid 'as any' usage
// These handle the multiple possible structures returned by AWS SDK
interface ContentBlockStartEvent {
	start?: {
		text?: string
		thinking?: string
		toolUse?: {
			toolUseId?: string
			name?: string
		}
	}
	contentBlockIndex?: number
	// Alternative structure used by some AWS SDK versions
	content_block?: {
		type?: string
		thinking?: string
	}
	// Official AWS SDK structure for reasoning (as documented)
	contentBlock?: {
		type?: string
		thinking?: string
		reasoningContent?: {
			text?: string
		}
		// Tool use block start
		toolUse?: {
			toolUseId?: string
			name?: string
		}
	}
}

interface ContentBlockDeltaEvent {
	delta?: {
		text?: string
		thinking?: string
		type?: string
		// AWS SDK structure for reasoning content deltas
		reasoningContent?: {
			text?: string
			signature?: string
			redactedContent?: Uint8Array
		}
		// Tool use input delta
		toolUse?: {
			input?: string
		}
	}
	contentBlockIndex?: number
}

// In-band exception events delivered as ordinary members of ConverseStreamOutput.
export interface BedrockStreamException {
	message?: string
	originalStatusCode?: number
}

// Define types for stream events based on AWS SDK
export interface StreamEvent {
	messageStart?: {
		role?: string
	}
	messageStop?: {
		// Widened: the SDK enum also carries guardrail_intervened, content_filtered and more, and the service may add others.
		stopReason?: string
		additionalModelResponseFields?: Record<string, unknown>
	}
	contentBlockStart?: ContentBlockStartEvent
	contentBlockDelta?: ContentBlockDeltaEvent
	contentBlockStop?: { contentBlockIndex?: number }
	// Exception events that arrive in-band rather than being thrown
	internalServerException?: BedrockStreamException
	modelStreamErrorException?: BedrockStreamException
	validationException?: BedrockStreamException
	throttlingException?: BedrockStreamException
	serviceUnavailableException?: BedrockStreamException
	metadata?: {
		usage?: {
			inputTokens: number
			outputTokens: number
			totalTokens?: number // Made optional since we don't use it
			// New cache-related fields
			cacheReadInputTokens?: number
			cacheWriteInputTokens?: number
			cacheReadInputTokenCount?: number
			cacheWriteInputTokenCount?: number
			cacheDetails?: BedrockCacheDetail[]
		}
		metrics?: {
			latencyMs: number
		}
	}
	// New trace field for prompt router
	trace?: {
		promptRouter?: {
			invokedModelId?: string
			usage?: {
				inputTokens: number
				outputTokens: number
				totalTokens?: number // Made optional since we don't use it
				// New cache-related fields
				cacheReadTokens?: number
				cacheWriteTokens?: number
				cacheReadInputTokenCount?: number
				cacheWriteInputTokenCount?: number
			}
		}
	}
}

// Type for usage information in stream events
export const BEDROCK_STREAM_EXCEPTION_KEYS = [
	"validationException",
	"modelStreamErrorException",
	"internalServerException",
	"serviceUnavailableException",
	"throttlingException",
] as const satisfies readonly (keyof StreamEvent)[]

export type UsageType = {
	inputTokens?: number
	outputTokens?: number
	cacheReadInputTokens?: number
	cacheWriteInputTokens?: number
	cacheReadInputTokenCount?: number
	cacheWriteInputTokenCount?: number
	cacheDetails?: BedrockCacheDetail[]
}

/************************************************************************************
 *
 *     PROVIDER
 *
 *************************************************************************************/

export class AwsBedrockHandler extends BaseProvider implements SingleCompletionHandler {
	protected options: ProviderSettings
	private client: BedrockRuntimeClient
	private arnInfo: any
	private readonly providerName = "Bedrock"

	constructor(options: ProviderSettings) {
		super()
		this.options = options
		const region = this.options.awsRegion

		// process the various user input options, be opinionated about the intent of the options
		// and determine the model to use during inference and for cost calculations
		// There are variations on ARN strings that can be entered making the conditional logic
		// more involved than the non-ARN branch of logic
		if (this.options.awsCustomArn) {
			this.arnInfo = this.parseArn(this.options.awsCustomArn, region)

			if (!this.arnInfo.isValid) {
				logger.error("Invalid ARN format", {
					ctx: "bedrock",
					errorMessage: this.arnInfo.errorMessage,
				})

				// Throw a consistent error with a prefix that can be detected by callers
				const errorMessage =
					this.arnInfo.errorMessage ||
					"Invalid ARN format. ARN should follow the pattern: arn:aws:bedrock:region:account-id:resource-type/resource-name"
				throw new Error("INVALID_ARN_FORMAT:" + errorMessage)
			}

			if (this.arnInfo.region && this.arnInfo.region !== this.options.awsRegion) {
				// Log  if there's a region mismatch between the ARN and the region selected by the user
				// We will use the ARNs region, so execution can continue, but log an info statement.
				// Log a warning if there's a region mismatch between the ARN and the region selected by the user
				// We will use the ARNs region, so execution can continue, but log an info statement.
				logger.info(this.arnInfo.errorMessage, {
					ctx: "bedrock",
					selectedRegion: this.options.awsRegion,
					arnRegion: this.arnInfo.region,
				})

				this.options.awsRegion = this.arnInfo.region
			}

			this.options.apiModelId = this.arnInfo.modelId
			if (this.arnInfo.awsUseCrossRegionInference) this.options.awsUseCrossRegionInference = true
		}

		if (!this.options.modelTemperature) {
			this.options.modelTemperature = BEDROCK_DEFAULT_TEMPERATURE
		}

		this.costModelConfig = this.getModel()

		const clientConfig: BedrockRuntimeClientConfig = {
			userAgentAppId: `ZooCode#${Package.version}`,
			region: this.options.awsRegion,
			// Add the endpoint configuration when specified and enabled
			...(this.options.awsBedrockEndpoint &&
				this.options.awsBedrockEndpointEnabled && { endpoint: this.options.awsBedrockEndpoint }),
		}

		if (this.options.awsUseApiKey && this.options.awsApiKey) {
			// Use API key/token-based authentication if enabled and API key is set
			clientConfig.token = { token: this.options.awsApiKey }
			clientConfig.authSchemePreference = ["httpBearerAuth"] // Otherwise there's no end of credential problems.
			clientConfig.requestHandler = {
				// This should be the default anyway, but without setting something
				// this provider fails to work with LiteLLM passthrough.
				requestTimeout: 0,
			}
		} else if (this.options.awsUseProfile && this.options.awsProfile) {
			// Use profile-based credentials if enabled and profile is set
			clientConfig.credentials = fromIni({
				profile: this.options.awsProfile,
				ignoreCache: true,
			})
		} else if (this.options.awsAccessKey && this.options.awsSecretKey) {
			// Use direct credentials if provided
			clientConfig.credentials = {
				accessKeyId: this.options.awsAccessKey,
				secretAccessKey: this.options.awsSecretKey,
				...(this.options.awsSessionToken ? { sessionToken: this.options.awsSessionToken } : {}),
			}
		}

		// When a corporate proxy is configured, Node resolves DNS locally before tunneling,
		// causing ENOTFOUND for endpoints that only the proxy can reach. HttpProxyAgent and
		// HttpsProxyAgent use CONNECT tunneling so the proxy handles DNS resolution instead.
		//
		// A custom endpoint (e.g. a VPC endpoint) is passed so NO_PROXY can bypass the proxy
		// for directly-reachable hosts. For the default managed endpoint we don't reconstruct
		// the hostname (the AWS SDK resolves it internally, and it varies by partition), so the
		// proxy always applies there.
		const proxyUrl = getSystemProxyUrl(
			typeof clientConfig.endpoint === "string" ? clientConfig.endpoint : undefined,
		)
		if (proxyUrl) {
			clientConfig.requestHandler = new NodeHttpHandler({
				httpAgent: new HttpProxyAgent(proxyUrl),
				httpsAgent: new HttpsProxyAgent(proxyUrl),
				requestTimeout: 0,
			})
		}

		this.client = new BedrockRuntimeClient(clientConfig)
	}

	/**
	 * Detect models that require the adaptive-thinking API contract.
	 *
	 * Starting with Claude Opus 4.7 (and the matching Sonnet 4.7), and continuing
	 * in Opus 4.8 / Sonnet 4.8, Claude Fable 5/5.1, Claude Sonnet 5, Claude Opus 5,
	 * and Claude Haiku 5.5, Anthropic removed sampling parameters (temperature/top_p/top_k)
	 * and replaced budget_tokens-based thinking with `thinking.type: "adaptive"` plus
	 * `output_config.effort`. The migration guide from 4.7 → 4.8 confirms there
	 * are no further breaking API changes, and Fable 5+ / Sonnet 5 / Opus 5 /
	 * Haiku 5.5 keep the same adaptive-thinking contract, so a single guard
	 * matches all generations.
	 * Shared by createMessage and completePrompt so both request paths omit
	 * temperature for these models (sending it causes a 400).
	 *
	 * Accepts a model ID (with or without a cross-region/global prefix) and strips
	 * the prefix via parseBaseModelId before matching.
	 */
	private writesProgressUpdates(modelId: string): boolean {
		const baseModelId = this.parseBaseModelId(modelId)
		return PROGRESS_UPDATE_MODEL_PATTERNS.some((pattern) => baseModelId.includes(pattern))
	}

	/** Models whose thinking blocks are round-tripped; see THINKING_ROUND_TRIP_MODEL_PATTERNS. */
	private roundTripsThinking(modelId: string): boolean {
		const baseModelId = this.parseBaseModelId(modelId)
		return THINKING_ROUND_TRIP_MODEL_PATTERNS.some((pattern) => baseModelId.includes(pattern))
	}

	private isAdaptiveThinkingModel(modelId: string): boolean {
		const baseModelId = this.getCapabilityModelId(modelId)
		return (
			baseModelId.includes("opus-4-7") ||
			baseModelId.includes("opus-4-8") ||
			baseModelId.includes("opus-5") ||
			baseModelId.includes("fable-5") ||
			baseModelId.includes("sonnet-4-7") ||
			baseModelId.includes("sonnet-4-8") ||
			baseModelId.includes("sonnet-5") ||
			baseModelId.includes("haiku-5-5")
		)
	}

	// Helper to guess model info from custom modelId string if not in bedrockModels
	private guessModelInfoFromId(modelId: string): Partial<ModelInfo> {
		// Define a mapping for model ID patterns and their configurations
		const modelConfigMap: Record<string, Partial<ModelInfo>> = {
			"claude-4": {
				maxTokens: 8192,
				contextWindow: 200_000,
				supportsImages: true,
				supportsPromptCache: true,
			},
			"claude-3-7": {
				maxTokens: 8192,
				contextWindow: 200_000,
				supportsImages: true,
				supportsPromptCache: true,
			},
			"claude-3-5": {
				maxTokens: 8192,
				contextWindow: 200_000,
				supportsImages: true,
				supportsPromptCache: true,
			},
			"claude-4-opus": {
				maxTokens: 4096,
				contextWindow: 200_000,
				supportsImages: true,
				supportsPromptCache: true,
			},
			"claude-3-opus": {
				maxTokens: 4096,
				contextWindow: 200_000,
				supportsImages: true,
				supportsPromptCache: true,
			},
			"claude-3-haiku": {
				maxTokens: 4096,
				contextWindow: 200_000,
				supportsImages: true,
				supportsPromptCache: true,
			},
		}

		// Match the model ID to a configuration
		const id = modelId.toLowerCase()
		for (const [pattern, config] of Object.entries(modelConfigMap)) {
			if (id.includes(pattern)) {
				return config
			}
		}

		// Default fallback
		return {
			maxTokens: BEDROCK_MAX_TOKENS,
			contextWindow: BEDROCK_DEFAULT_CONTEXT,
			supportsImages: false,
			supportsPromptCache: false,
		}
	}

	override async *createMessage(
		systemPrompt: string,
		messages: Anthropic.Messages.MessageParam[],
		metadata?: ApiHandlerCreateMessageMetadata & {
			thinking?: {
				enabled: boolean
				maxTokens?: number
				maxThinkingTokens?: number
			}
		},
	): ApiStream {
		const modelConfig = this.getModel()
		this.validateInferenceProfile(modelConfig.ergoRoute)
		const usePromptCache = Boolean(
			(this.options.awsUsePromptCache ?? true) && this.supportsAwsPromptCache(modelConfig),
		)

		const conversationId =
			messages.length > 0
				? `conv_${messages[0].role}_${
						typeof messages[0].content === "string"
							? messages[0].content.substring(0, 20)
							: "complex_content"
					}`
				: "default_conversation"

		let additionalModelRequestFields: BedrockAdditionalModelFields | undefined
		let thinkingEnabled = false

		// Detect models that require the adaptive-thinking API contract (Opus/Sonnet
		// 4.7 and 4.8). See isAdaptiveThinkingModel for details. The same guard is
		// reused in completePrompt so both request paths stay consistent.
		const baseModelId = this.getCapabilityModelId(modelConfig.id)
		const isAdaptiveThinkingModel = this.isAdaptiveThinkingModel(modelConfig.id)

		// Determine if thinking should be enabled
		// metadata?.thinking?.enabled: Explicitly enabled through API metadata (direct request)
		// shouldUseReasoningBudget(): Enabled through user settings (enableReasoningEffort = true)
		const isThinkingExplicitlyEnabled = metadata?.thinking?.enabled
		const isThinkingEnabledBySettings =
			shouldUseReasoningBudget({ model: modelConfig.info, settings: this.options }) &&
			modelConfig.reasoning &&
			modelConfig.reasoningBudget

		if ((isThinkingExplicitlyEnabled || isThinkingEnabledBySettings) && modelConfig.info.supportsReasoningBudget) {
			thinkingEnabled = true
			if (isAdaptiveThinkingModel) {
				// Claude 4.7+ (incl. 4.8 and Fable 5) uses adaptive thinking with effort levels —
				// budget_tokens causes a 400 error.
				// display: "summarized" surfaces thinking content in Zoo Code UI.
				// effort "xhigh" remains the recommended level for agentic coding tasks
				// across 4.7, 4.8, and Fable 5 (4.8 changed the API default to "high"
				// but the models continue to honour "xhigh" for deeper reasoning).
				additionalModelRequestFields = {
					thinking: { type: "adaptive", display: "summarized" },
					output_config: { effort: "xhigh" },
				}
			} else {
				additionalModelRequestFields = {
					thinking: {
						type: "enabled",
						budget_tokens: metadata?.thinking?.maxThinkingTokens || modelConfig.reasoningBudget || 4096,
					},
				}
			}
			logger.info("Extended thinking enabled for Bedrock request", {
				ctx: "bedrock",
				modelId: modelConfig.id,
				thinking: additionalModelRequestFields?.thinking,
			})
		} else if (baseModelId === "anthropic.claude-sonnet-5-5") {
			// Sonnet 5.5 requires between_tools at high effort or below for this selection.
			additionalModelRequestFields = {
				thinking: { type: "between_tools" },
				output_config: { effort: "high" },
			}
		} else if ((BEDROCK_THINKING_DISABLE_MODEL_IDS as readonly string[]).includes(baseModelId)) {
			// Omitting thinking enables it by default on these models. Adaptive-only
			// models (Fable 5/5.1, Opus 5.5) reject "disabled", so they keep the omit behavior.
			additionalModelRequestFields = { thinking: { type: "disabled" } }
		} else if (this.writesProgressUpdates(modelConfig.id)) {
			// Omitting `thinking` doesn't turn thinking off on these models (they reject "disabled"),
			// it only leaves the default display, which empties the progress updates.
			// See PROGRESS_UPDATE_MODEL_PATTERNS.
			additionalModelRequestFields = { thinking: { type: "adaptive", display: "updates" } }
			logger.info("Requesting progress-update text for Bedrock request with reasoning off", {
				ctx: "bedrock",
				modelId: modelConfig.id,
				thinking: additionalModelRequestFields.thinking,
				beta: THINKING_DISPLAY_UPDATES_BETA,
			})
		}

		const inferenceConfig: BedrockInferenceConfig = {
			maxTokens: modelConfig.maxTokens || (modelConfig.info.maxTokens as number),
			// Claude 4.7+ (including 4.8) removed sampling parameters entirely —
			// sending temperature causes a 400 error.
			...(isAdaptiveThinkingModel
				? {}
				: { temperature: modelConfig.temperature ?? (this.options.modelTemperature as number) }),
		}

		// Check if 1M context is enabled for supported Claude 4 models
		// Use parseBaseModelId to handle cross-region inference prefixes (computed above)
		const is1MContextEnabled =
			BEDROCK_1M_CONTEXT_MODEL_IDS.includes(baseModelId as any) && this.options.awsBedrock1MContext

		// Determine if service tier should be applied (checked later when building payload)
		const useServiceTier =
			this.options.awsBedrockServiceTier && BEDROCK_SERVICE_TIER_MODEL_IDS.includes(baseModelId as any)
		if (useServiceTier) {
			logger.info("Service tier specified for Bedrock request", {
				ctx: "bedrock",
				modelId: modelConfig.id,
				serviceTier: this.options.awsBedrockServiceTier,
			})
		}

		// Without adaptive thinking the request can't carry `block_binding` (see THINKING_BINDING_CONTROLS_BETA),
		// so no thinking block is sent back. AWS allows removing all of them.
		const keepThinking =
			this.roundTripsThinking(modelConfig.id) && additionalModelRequestFields?.thinking?.type === "adaptive"
		const formatted = this.convertToBedrockConverseMessages(
			messages,
			systemPrompt,
			usePromptCache,
			modelConfig.info,
			conversationId,
			keepThinking,
			this.options.awsPromptCacheTtl,
		)

		// Add anthropic_beta headers for various features
		// Start with an empty array and add betas as needed
		const anthropicBetas: string[] = []

		// Add 1M context beta if enabled
		if (is1MContextEnabled) {
			anthropicBetas.push("context-1m-2025-08-07")
		}

		// Add fine-grained tool streaming beta for Claude models
		// This enables proper tool use streaming for Anthropic models on Bedrock
		if (baseModelId.includes("claude")) {
			anthropicBetas.push("fine-grained-tool-streaming-2025-05-14")
		}

		const thinkingDisplay = additionalModelRequestFields?.thinking
		// Under "updates" only progress-update blocks carry text, so all streamed thinking text
		// is prose for the user, rendered like assistant text ahead of its tool call.
		// See https://platform.claude.com/docs/en/build-with-claude/thinking#progress-updates
		const thinkingTextIsProgressUpdate =
			thinkingDisplay?.type === "adaptive" && thinkingDisplay.display === "updates"
		if (thinkingTextIsProgressUpdate) {
			anthropicBetas.push(THINKING_DISPLAY_UPDATES_BETA)
		}
		const thinkingTextChunk = (text: string): ApiStreamChunk =>
			thinkingTextIsProgressUpdate ? { type: "progress_update", text } : { type: "reasoning", text }

		if (keepThinking && thinkingDisplay?.type === "adaptive") {
			thinkingDisplay.block_binding = { prefix_mismatch_behavior: "drop_block" }
			anthropicBetas.push(THINKING_BINDING_CONTROLS_BETA)
		}
		// Reasoning blocks of this response by content-block index, emitted whole once complete.
		const thinkingBlocks = new Map<number, ThinkingBlockInProgress>()

		// Apply anthropic_beta to additionalModelRequestFields if any betas are needed
		if (anthropicBetas.length > 0) {
			if (!additionalModelRequestFields) {
				additionalModelRequestFields = {} as BedrockAdditionalModelFields
			}
			additionalModelRequestFields.anthropic_beta = anthropicBetas
		}

		const toolConfig: ToolConfiguration = {
			tools: this.convertToolsForBedrock(metadata?.tools ?? []),
			toolChoice: this.convertToolChoiceForBedrock(metadata?.tool_choice),
		}

		// Build payload with optional service_tier at top level
		// Service tier is a top-level parameter per AWS documentation, NOT inside additionalModelRequestFields
		// https://docs.aws.amazon.com/bedrock/latest/userguide/service-tiers-inference.html
		const payload: BedrockPayloadWithServiceTier = {
			modelId: modelConfig.id,
			messages: formatted.messages,
			system: formatted.system,
			inferenceConfig,
			...(additionalModelRequestFields && { additionalModelRequestFields }),
			...(baseModelId.includes("claude") && {
				additionalModelResponseFieldPaths: ANTHROPIC_RESPONSE_FIELD_PATHS,
			}),
			// Add anthropic_version at top level when using thinking features
			...(thinkingEnabled && { anthropic_version: "bedrock-2023-05-31" }),
			toolConfig,
			// Add service_tier as a top-level parameter (not inside additionalModelRequestFields)
			...(useServiceTier && { [SERVICE_TIER_KEY]: this.options.awsBedrockServiceTier }),
		}

		// Create a request-local AbortController with 10 minute timeout. Keeping it
		// request-local (and detaching the bridge listener in the finally block) means
		// a completed request can never leave a stale listener on the caller's signal.
		// A manual setTimeout (rather than AbortSignal.timeout()) is required here
		// because clearTimeout in the finally block needs a cancelable handle —
		// AbortSignal.timeout() self-manages its timer and cannot be cleared.
		const requestController = new AbortController()
		let timeoutId: NodeJS.Timeout | undefined

		// Bridge external abort signal to the request controller using the standard
		// abort bridge pattern:
		// - pre-aborted guard: a listener on an already-aborted signal may never fire,
		//   so abort the local controller directly in that case
		// - { once: true }: the listener auto-removes on first abort event
		let abortListener: (() => void) | undefined
		const externalAbortSignal = metadata?.abortSignal
		if (externalAbortSignal) {
			if (externalAbortSignal.aborted) {
				requestController.abort()
			} else {
				abortListener = () => requestController.abort()
				externalAbortSignal.addEventListener("abort", abortListener, { once: true })
			}
		}

		try {
			timeoutId = setTimeout(
				() => {
					requestController.abort()
				},
				10 * 60 * 1000,
			)

			metadata?.rawApiDump?.request(this.providerName, payload)
			const command = new ConverseStreamCommand(payload)
			const response = await this.client.send(command, {
				abortSignal: requestController.signal,
			})

			if (!response.stream) {
				clearTimeout(timeoutId)
				throw new Error("No stream available in the response")
			}

			let outputLimitReached = false
			for await (const chunk of response.stream) {
				metadata?.rawApiDump?.event(this.providerName, chunk)
				// Parse the chunk as JSON if it's a string (for tests)
				let streamEvent: StreamEvent
				try {
					streamEvent = typeof chunk === "string" ? JSON.parse(chunk) : (chunk as unknown as StreamEvent)
				} catch (e) {
					logger.error("Failed to parse stream event", {
						ctx: "bedrock",
						error: e instanceof Error ? e : String(e),
						chunk: typeof chunk === "string" ? chunk : "binary data",
					})
					continue
				}

				// Handled before anything else: these arrive as ordinary stream events and would
				// otherwise match no branch, producing a silently empty response.
				const inBandException = BEDROCK_STREAM_EXCEPTION_KEYS.find((key) => streamEvent[key])
				if (inBandException) {
					const details = streamEvent[inBandException] as BedrockStreamException
					const message = details?.message?.trim() || "No message provided by the provider."
					const streamError: Error & { status?: number } = new Error(`${inBandException}: ${message}`)
					streamError.name = inBandException
					if (typeof details?.originalStatusCode === "number") {
						streamError.status = details.originalStatusCode
					}
					throw streamError
				}

				// Handle metadata events first
				if (streamEvent.metadata?.usage) {
					const usage = (streamEvent.metadata?.usage || {}) as UsageType

					// Check both field naming conventions for cache tokens
					const cacheReadTokens = usage.cacheReadInputTokens || usage.cacheReadInputTokenCount || 0
					const cacheWriteTokens = usage.cacheWriteInputTokens || usage.cacheWriteInputTokenCount || 0

					// Price cache writes per TTL (1h = 2x, 5m = 1.25x input price) and track
					// invalidation cost and expiry for this conversation.
					const cacheCost =
						cacheReadTokens > 0 || cacheWriteTokens > 0
							? calculateBedrockCacheCost({
									modelInfo: this.costModelConfig.info?.inputPrice
										? this.costModelConfig.info
										: modelConfig.info,
									inputTokens: usage.inputTokens || 0,
									outputTokens: usage.outputTokens || 0,
									cacheReadTokens,
									cacheWriteTokens,
									cacheDetails: usage.cacheDetails,
									configuredTtl: this.options.awsPromptCacheTtl ?? "5m",
									previous: this.cacheStates[conversationId],
									now: Date.now(),
								})
							: undefined
					if (cacheCost?.state) {
						this.cacheStates[conversationId] = cacheCost.state
					}

					// Always include all available token information
					yield {
						type: "usage",
						inputTokens: usage.inputTokens || 0,
						outputTokens: usage.outputTokens || 0,
						cacheReadTokens: cacheReadTokens,
						cacheWriteTokens: cacheWriteTokens,
						...(cacheCost && {
							totalCost: cacheCost.totalCost,
							cacheInvalidationCost: cacheCost.cacheInvalidationCost,
							cacheExpiresAt: cacheCost.cacheExpiresAt,
						}),
					}
					continue
				}

				if (streamEvent?.trace?.promptRouter?.invokedModelId) {
					try {
						//update the in-use model info to be based on the invoked Model Id for the router
						//so that pricing, context window, caching etc have values that can be used
						//However, we want to keep the id of the model to be the ID for the router for
						//subsequent requests so they are sent back through the router
						const invokedArnInfo = this.parseArn(streamEvent.trace.promptRouter.invokedModelId)
						const invokedModel = this.getModelById(
							invokedArnInfo.modelId as string,
							invokedArnInfo.modelType,
						)
						if (invokedModel) {
							invokedModel.id = modelConfig.id
							this.costModelConfig = invokedModel
						}

						// Handle metadata events for the promptRouter.
						if (streamEvent?.trace?.promptRouter?.usage) {
							const routerUsage = streamEvent.trace.promptRouter.usage

							// Check both field naming conventions for cache tokens
							const cacheReadTokens =
								routerUsage.cacheReadTokens || routerUsage.cacheReadInputTokenCount || 0
							const cacheWriteTokens =
								routerUsage.cacheWriteTokens || routerUsage.cacheWriteInputTokenCount || 0

							yield {
								type: "usage",
								inputTokens: routerUsage.inputTokens || 0,
								outputTokens: routerUsage.outputTokens || 0,
								cacheReadTokens: cacheReadTokens,
								cacheWriteTokens: cacheWriteTokens,
							}
						}
					} catch (error) {
						logger.error("Error handling Bedrock invokedModelId", {
							ctx: "bedrock",
							error: error instanceof Error ? error : String(error),
						})
					} finally {
						// eslint-disable-next-line no-unsafe-finally
						continue
					}
				}

				// Handle message start
				if (streamEvent.messageStart) {
					continue
				}

				// Handle content blocks
				if (streamEvent.contentBlockStart) {
					const cbStart = streamEvent.contentBlockStart

					// Check if this is a reasoning block (AWS SDK structure)
					if (cbStart.contentBlock?.reasoningContent) {
						if (thinkingTextIsProgressUpdate) {
							// Each update is followed by its own tool call, which already separates them.
							if (cbStart.contentBlock.reasoningContent.text) {
								yield thinkingTextChunk(cbStart.contentBlock.reasoningContent.text)
							}
							continue
						}
						if (cbStart.contentBlockIndex && cbStart.contentBlockIndex > 0) {
							yield { type: "reasoning", text: "\n" }
						}
						yield {
							type: "reasoning",
							text: cbStart.contentBlock.reasoningContent.text || "",
						}
					}
					// Check for thinking block - handle both possible AWS SDK structures
					// cbStart.contentBlock: newer structure
					// cbStart.content_block: alternative structure seen in some AWS SDK versions
					else if (cbStart.contentBlock?.type === "thinking" || cbStart.content_block?.type === "thinking") {
						const contentBlock = cbStart.contentBlock || cbStart.content_block
						if (cbStart.contentBlockIndex && cbStart.contentBlockIndex > 0) {
							yield { type: "reasoning", text: "\n" }
						}
						if (contentBlock?.thinking) {
							yield {
								type: "reasoning",
								text: contentBlock.thinking,
							}
						}
					}
					// Handle tool use block start
					else if (cbStart.start?.toolUse || cbStart.contentBlock?.toolUse) {
						const toolUse = cbStart.start?.toolUse || cbStart.contentBlock?.toolUse
						if (toolUse) {
							yield {
								type: "tool_call_partial",
								index: cbStart.contentBlockIndex ?? 0,
								id: toolUse.toolUseId,
								name: toolUse.name,
								arguments: undefined,
							}
						}
					} else if (cbStart.start?.text) {
						yield {
							type: "text",
							text: cbStart.start.text,
						}
					}
					continue
				}

				// Handle content deltas
				if (streamEvent.contentBlockDelta) {
					const cbDelta = streamEvent.contentBlockDelta
					const delta = cbDelta.delta

					// Process reasoning and text content deltas
					// Multiple structures are supported for AWS SDK compatibility:
					// - delta.reasoningContent.text: AWS docs structure for reasoning
					// - delta.thinking: alternative structure for thinking content
					// - delta.text: standard text content
					// - delta.toolUse.input: tool input arguments
					if (delta) {
						const reasoning = delta.reasoningContent
						if (keepThinking && reasoning) {
							const index = cbDelta.contentBlockIndex ?? 0
							let block = thinkingBlocks.get(index) ?? { text: "", signature: "" }
							// Under display "updates" Bedrock streams a thinking block and its progress-update
							// (narration) block under one index; each ends with its own signature, and
							// sending them back merged fails the signature check.
							if (block.signature && (reasoning.text !== undefined || reasoning.redactedContent)) {
								yield toThinkingBlockChunk(block)
								block = { text: "", signature: "" }
							}
							block.text += reasoning.text ?? ""
							block.signature += reasoning.signature ?? ""
							if (reasoning.redactedContent) {
								block.redacted = reasoning.redactedContent
							}
							thinkingBlocks.set(index, block)
						}

						// Check for reasoningContent property (AWS SDK structure)
						if (reasoning?.text) {
							yield thinkingTextChunk(reasoning.text)
							continue
						}

						// Handle tool use input delta
						if (delta.toolUse?.input) {
							yield {
								type: "tool_call_partial",
								index: cbDelta.contentBlockIndex ?? 0,
								id: undefined,
								name: undefined,
								arguments: delta.toolUse.input,
							}
							continue
						}

						// Handle alternative thinking structure (fallback for older SDK versions)
						if (delta.type === "thinking_delta" && delta.thinking) {
							yield thinkingTextChunk(delta.thinking)
						} else if (delta.text) {
							yield {
								type: "text",
								text: delta.text,
							}
						}
					}
					continue
				}
				if (streamEvent.contentBlockStop) {
					const index = streamEvent.contentBlockStop.contentBlockIndex ?? 0
					const block = thinkingBlocks.get(index)
					thinkingBlocks.delete(index)
					if (block?.redacted || block?.signature) {
						yield toThinkingBlockChunk(block)
					}
					continue
				}
				// Handle message stop
				if (streamEvent.messageStop) {
					outputLimitReached = streamEvent.messageStop.stopReason === "max_tokens"
					if (streamEvent.messageStop.stopReason) {
						const details = formatStopDetails(streamEvent.messageStop.additionalModelResponseFields)
						yield {
							type: "stop_reason",
							reason: details
								? `${streamEvent.messageStop.stopReason} (${details})`
								: streamEvent.messageStop.stopReason,
						}
					}
					continue
				}
			}
			// Bedrock sends usage metadata after messageStop. Preserve it before reporting truncation.
			if (outputLimitReached) {
				throw new OutputTokenLimitError()
			}
			// Clear timeout after stream completes
			clearTimeout(timeoutId)
		} catch (error: unknown) {
			// Clear timeout on error
			clearTimeout(timeoutId)
			metadata?.rawApiDump?.error(this.providerName, error)

			// Capture error in telemetry before processing
			const errorMessage = error instanceof Error ? error.message : String(error)
			const apiError = new ApiProviderError(errorMessage, this.providerName, modelConfig.id, "createMessage")
			TelemetryService.instance.captureException(apiError)

			// Check if this is a throttling error that should trigger retry logic
			const errorType = this.getErrorType(error)

			// Truncation is deterministic: rethrow as-is so the task loop can tell it apart
			// from transient stream failures and skip the automatic retry.
			if (error instanceof OutputTokenLimitError) {
				throw error
			}

			// For throttling errors, throw immediately without yielding chunks
			// This allows the retry mechanism in attemptApiRequest() to catch and handle it
			// The retry logic in Task.ts (around line 1817) expects errors to be thrown
			// on the first chunk for proper exponential backoff behavior
			if (errorType === "THROTTLING") {
				if (error instanceof Error) {
					throw error
				} else {
					throw new Error("Throttling error occurred")
				}
			}

			// For non-throttling errors, use the standard error handling with chunks
			const errorChunks = this.handleBedrockError(error, true) // true for streaming context
			// Yield each chunk individually to ensure type compatibility
			for (const chunk of errorChunks) {
				yield chunk as any // Cast to any to bypass type checking since we know the structure is correct
			}

			// Re-throw with enhanced error message for retry system
			const enhancedErrorMessage = this.formatErrorMessage(error, this.getErrorType(error), true)
			if (error instanceof Error) {
				const enhancedError = new Error(enhancedErrorMessage)
				// Preserve important properties from the original error
				enhancedError.name = error.name
				// Validate and preserve status property
				if ("status" in error && typeof (error as any).status === "number") {
					;(enhancedError as any).status = (error as any).status
				}
				// Validate and preserve $metadata property
				if (
					"$metadata" in error &&
					typeof (error as any).$metadata === "object" &&
					(error as any).$metadata !== null
				) {
					;(enhancedError as any).$metadata = (error as any).$metadata
				}
				throw enhancedError
			} else {
				throw new Error("An unknown error occurred")
			}
		} finally {
			// Clear the request timeout as soon as the generator ends. This also covers
			// early termination by the caller (break/destroy), which bypasses the normal
			// timeout-clearing path after the stream completes.
			clearTimeout(timeoutId)

			// Detach the bridge listener once the request ends (success or error) so the
			// external signal keeps no reference to this request's controller.
			if (abortListener) {
				externalAbortSignal?.removeEventListener("abort", abortListener)
			}
		}
	}

	private validateInferenceProfile(ergoRoute?: BedrockErgoRoute): void {
		if (ergoRoute && !ergoRoute.valid) {
			throw new Error(
				this.options.awsCustomArn
					? // Labels: en/settings.json providers.awsGlobalInference and providers.awsCrossRegion.
						'Amazon Ergo 1.0 requires "Use Global inference (auto-select optimal AWS Region)", or an ARN in a US region with "Use cross-region inference".'
					: // Labels: en/settings.json providers.awsGlobalInference and providers.awsCrossRegion.
						'Amazon Ergo 1.0 requires "Use Global inference (auto-select optimal AWS Region)", or a US region with "Use cross-region inference".',
			)
		}
	}

	async completePrompt(prompt: string, options?: CompletePromptOptions): Promise<string> {
		const modelConfig = this.getModel()
		this.validateInferenceProfile(modelConfig.ergoRoute)
		try {
			const inferenceConfig: BedrockInferenceConfig = {
				maxTokens: modelConfig.maxTokens || (modelConfig.info.maxTokens as number),
				// Claude 4.7+ (including 4.8) removed sampling parameters entirely —
				// sending temperature causes a 400 error. Guard the non-stream path the
				// same way createMessage does so completePrompt also works for these models.
				...(this.isAdaptiveThinkingModel(modelConfig.id)
					? {}
					: { temperature: modelConfig.temperature ?? (this.options.modelTemperature as number) }),
			}

			// For completePrompt, use a unique conversation ID based on the prompt
			const conversationId = `prompt_${prompt.substring(0, 20)}`

			const payload = {
				modelId: modelConfig.id,
				messages: this.convertToBedrockConverseMessages(
					[
						{
							role: "user",
							content: prompt,
						},
					],
					undefined,
					false,
					modelConfig.info,
					conversationId,
				).messages,
				inferenceConfig,
			}

			const command = new ConverseCommand(payload)

			// Build request options with abortSignal and/or timeoutMs.
			// The shared helper keeps Bedrock aligned with other providers:
			// positive timeout values create request-local cancellation, while
			// zero/negative timeout values mean "no timeout".
			const mergedAbortSignal = mergeAbortSignalAndTimeout(options?.abortSignal, options?.timeoutMs)
			const sendOptions = mergedAbortSignal ? { abortSignal: mergedAbortSignal } : undefined
			const response = await this.client.send(command, sendOptions)

			if (
				response?.output?.message?.content &&
				response.output.message.content.length > 0 &&
				response.output.message.content[0].text &&
				response.output.message.content[0].text.trim().length > 0
			) {
				try {
					return response.output.message.content[0].text
				} catch (parseError) {
					logger.error("Failed to parse Bedrock response", {
						ctx: "bedrock",
						error: parseError instanceof Error ? parseError : String(parseError),
					})
				}
			}
			return ""
		} catch (error) {
			// Capture error in telemetry
			const model = this.getModel()
			const telemetryErrorMessage = error instanceof Error ? error.message : String(error)
			const apiError = new ApiProviderError(telemetryErrorMessage, this.providerName, model.id, "completePrompt")
			TelemetryService.instance.captureException(apiError)

			// Use the extracted error handling method for all errors
			const errorResult = this.handleBedrockError(error, false) // false for non-streaming context
			// Since we're in a non-streaming context, we know the result is a string
			const errorMessage = errorResult as string

			// Create enhanced error for retry system
			const enhancedError = new Error(errorMessage)
			if (error instanceof Error) {
				// Preserve important properties from the original error
				enhancedError.name = error.name
				// Validate and preserve status property
				if ("status" in error && typeof (error as any).status === "number") {
					;(enhancedError as any).status = (error as any).status
				}
				// Validate and preserve $metadata property
				if (
					"$metadata" in error &&
					typeof (error as any).$metadata === "object" &&
					(error as any).$metadata !== null
				) {
					;(enhancedError as any).$metadata = (error as any).$metadata
				}
			}
			throw enhancedError
		}
	}

	/**
	 * Convert Anthropic messages to Bedrock Converse format
	 */
	private convertToBedrockConverseMessages(
		anthropicMessages: Anthropic.Messages.MessageParam[] | { role: string; content: string }[],
		systemMessage?: string,
		usePromptCache: boolean = false,
		modelInfo?: any,
		conversationId?: string, // Optional conversation ID to track cache points across messages
		keepThinking = false,
		cacheTtl?: BedrockCacheTtl,
	): { system: SystemContentBlock[]; messages: Message[] } {
		// First convert messages using shared converter for proper image handling
		const convertedMessages = sharedConverter(anthropicMessages as Anthropic.Messages.MessageParam[], {
			keepThinking,
			preserveReasoning: modelInfo?.preserveReasoning === true,
		})

		// If prompt caching is disabled, return the converted messages directly
		if (!usePromptCache) {
			return {
				system: systemMessage ? [{ text: systemMessage } as SystemContentBlock] : [],
				messages: convertedMessages,
			}
		}

		// Convert model info to expected format for cache strategy
		const cacheModelInfo: CacheModelInfo = {
			maxTokens: modelInfo?.maxTokens || 8192,
			contextWindow: modelInfo?.contextWindow || 200_000,
			supportsPromptCache: modelInfo?.supportsPromptCache || false,
			maxCachePoints: modelInfo?.maxCachePoints || 0,
			minTokensPerCachePoint: modelInfo?.minTokensPerCachePoint || 50,
			cachableFields: modelInfo?.cachableFields || [],
		}

		// Get previous cache point placements for this conversation if available
		const previousPlacements =
			conversationId && this.previousCachePointPlacements[conversationId]
				? this.previousCachePointPlacements[conversationId]
				: undefined

		// Create config for cache strategy
		const config = {
			modelInfo: cacheModelInfo,
			systemPrompt: systemMessage,
			messages: anthropicMessages as Anthropic.Messages.MessageParam[],
			usePromptCache,
			previousCachePointPlacements: previousPlacements,
			cacheTtl,
		}

		// Get cache point placements
		const strategy = new MultiPointStrategy(config)
		const cacheResult = strategy.determineOptimalCachePoints()

		// Store cache point placements for future use if conversation ID is provided
		if (conversationId && cacheResult.messageCachePointPlacements) {
			this.previousCachePointPlacements[conversationId] = cacheResult.messageCachePointPlacements
		}

		// Apply cache points to the properly converted messages
		const messagesWithCache = convertedMessages.map((msg, index) => {
			const placement = cacheResult.messageCachePointPlacements?.find((p) => p.index === index)
			if (placement) {
				return {
					...msg,
					content: [
						...(msg.content || []),
						{
							cachePoint: cacheTtl === "1h" ? { type: "default", ttl: "1h" } : { type: "default" },
						} as unknown as ContentBlock,
					],
				}
			}
			return msg
		})

		return {
			system: cacheResult.system,
			messages: messagesWithCache,
		}
	}

	/************************************************************************************
	 *
	 *     MODEL IDENTIFICATION
	 *
	 *************************************************************************************/

	private costModelConfig: { id: BedrockModelId | string; info: ModelInfo } = {
		id: "",
		info: { maxTokens: 0, contextWindow: 0, supportsPromptCache: false, supportsImages: false },
	}

	private parseArn(arn: string, region?: string) {
		/*
		 * VIA Roo analysis: platform-independent Regex. It's designed to parse Amazon Bedrock ARNs and doesn't rely on any platform-specific features
		 * like file path separators, line endings, or case sensitivity behaviors. The forward slashes in the regex are properly escaped and
		 * represent literal characters in the AWS ARN format, not filesystem paths. This regex will function consistently across Windows,
		 * macOS, Linux, and any other operating system where JavaScript runs.
		 *
		 * Supports any AWS partition (aws, aws-us-gov, aws-cn, or future partitions).
		 * The partition is not captured since we don't need to use it.
		 *
		 *  This matches ARNs like:
		 *  - Foundation Model: arn:aws:bedrock:us-west-2::foundation-model/anthropic.claude-v2
		 *  - GovCloud Inference Profile: arn:aws-us-gov:bedrock:us-gov-west-1:123456789012:inference-profile/us-gov.anthropic.claude-sonnet-4-5-20250929-v1:0
		 *  - Prompt Router: arn:aws:bedrock:us-west-2:123456789012:prompt-router/anthropic-claude
		 *  - Inference Profile: arn:aws:bedrock:us-west-2:123456789012:inference-profile/anthropic.claude-v2
		 *  - Cross Region Inference Profile: arn:aws:bedrock:us-west-2:123456789012:inference-profile/us.anthropic.claude-3-5-sonnet-20241022-v2:0
		 *  - Custom Model (Provisioned Throughput): arn:aws:bedrock:us-west-2:123456789012:provisioned-model/my-custom-model
		 *  - Imported Model: arn:aws:bedrock:us-west-2:123456789012:imported-model/my-imported-model
		 *
		 * match[0] - The entire matched string
		 * match[1] - The region (e.g., "us-east-1", "us-gov-west-1")
		 * match[2] - The account ID (can be empty string for AWS-managed resources)
		 * match[3] - The resource type (e.g., "foundation-model")
		 * match[4] - The resource ID (e.g., "anthropic.claude-3-sonnet-20240229-v1:0")
		 */

		const arnRegex = /^arn:[^:]+:(?:bedrock|sagemaker):([^:]+):([^:]*):(?:([^/]+)\/([\w.\-:]+)|([^/]+))$/
		const match = arn.match(arnRegex)

		if (match && match[1] && match[3] && match[4]) {
			// Create the result object
			const result: {
				isValid: boolean
				region?: string
				modelType?: string
				modelId?: string
				errorMessage?: string
				crossRegionInference: boolean
			} = {
				isValid: true,
				crossRegionInference: false, // Default to false
			}

			result.modelType = match[3]
			const originalModelId = match[4]
			result.modelId = this.parseBaseModelId(originalModelId)

			// Extract the region from the first capture group
			const arnRegion = match[1]
			result.region = arnRegion

			// Check if the original model ID had a region prefix
			if (originalModelId && result.modelId !== originalModelId) {
				// If the model ID changed after parsing, it had a region prefix
				const prefix = originalModelId.replace(result.modelId, "")
				result.crossRegionInference = AwsBedrockHandler.isSystemInferenceProfile(prefix)
			}

			// Check if region in ARN matches provided region (if specified)
			if (region && arnRegion !== region) {
				result.errorMessage = `Region mismatch: The region in your ARN (${arnRegion}) does not match your selected region (${region}). This may cause access issues. The provider will use the region from the ARN.`
				result.region = arnRegion
			}

			return result
		}

		// If we get here, the regex didn't match
		return {
			isValid: false,
			region: undefined,
			modelType: undefined,
			modelId: undefined,
			errorMessage: "Invalid ARN format. ARN should follow the Amazon Bedrock ARN pattern.",
			crossRegionInference: false,
		}
	}

	/**
	 * Model ID used to look up model info for a custom ARN. Foundation-model ARNs use the model they name;
	 * an explicit "Other" choice uses the generic fallback instead of a model named in the ARN.
	 */
	private getCustomArnLookupModelId(): string {
		if (this.arnInfo.modelType === "foundation-model") {
			return this.arnInfo.modelId
		}

		const baseModelId = resolveBedrockCustomArnBaseModelId(
			this.options.awsCustomArn,
			this.options.awsCustomArnBaseModelId,
		)
		if (baseModelId) {
			return baseModelId
		}

		return this.options.awsCustomArnBaseModelId === BEDROCK_CUSTOM_ARN_OTHER_BASE_MODEL
			? BEDROCK_CUSTOM_ARN_OTHER_BASE_MODEL
			: this.arnInfo.modelId
	}

	/**
	 * Model ID used for capability checks (thinking contract, 1M context, service tier, ...).
	 * For a custom ARN this is the model it points to rather than the ARN itself.
	 */
	private getCapabilityModelId(modelId: string): string {
		if (this.options.awsCustomArn && modelId === this.options.awsCustomArn) {
			return this.getCustomArnLookupModelId()
		}

		return this.parseBaseModelId(modelId)
	}

	//This strips any region prefix that used on cross-region model inference ARNs
	private parseBaseModelId(modelId: string): string {
		if (!modelId) {
			return modelId
		}

		// Remove AWS cross-region inference profile prefixes
		// as defined in AWS_INFERENCE_PROFILE_MAPPING
		for (const [_, inferenceProfile] of AWS_INFERENCE_PROFILE_MAPPING) {
			if (modelId.startsWith(inferenceProfile)) {
				// Remove the inference profile prefix from the model ID
				return modelId.substring(inferenceProfile.length)
			}
		}

		// Also strip Global Inference profile prefix if present
		if (modelId.startsWith("global.")) {
			return modelId.substring("global.".length)
		}

		// Return the model ID as-is for all other cases
		return modelId
	}

	//Prompt Router responses come back in a different sequence and the model used is in the response and must be fetched by name
	getModelById(modelId: string, modelType?: string): { id: BedrockModelId | string; info: ModelInfo } {
		// Try to find the model in bedrockModels
		const baseModelId = this.parseBaseModelId(modelId) as BedrockModelId

		let model
		if (baseModelId in bedrockModels) {
			//Do a deep copy of the model info so that later in the code the model id and maxTokens can be set.
			// The bedrockModels array is a constant and updating the model ID from the returned invokedModelID value
			// in a prompt router response isn't possible on the constant.
			model = { id: baseModelId, info: JSON.parse(JSON.stringify(bedrockModels[baseModelId])) }
		} else if (modelType && modelType.includes("router")) {
			model = {
				id: bedrockDefaultPromptRouterModelId,
				info: JSON.parse(JSON.stringify(bedrockModels[bedrockDefaultPromptRouterModelId])),
			}
		} else {
			// Use heuristics for model info, then allow overrides from ProviderSettings
			const guessed = this.guessModelInfoFromId(modelId)
			model = {
				id: bedrockDefaultModelId,
				info: {
					...JSON.parse(JSON.stringify(bedrockModels[bedrockDefaultModelId])),
					...guessed,
				},
			}
		}

		// Always allow user to override detected/guessed maxTokens and contextWindow
		if (this.options.modelMaxTokens && this.options.modelMaxTokens > 0) {
			model.info.maxTokens = this.options.modelMaxTokens
		}
		if (this.options.awsModelContextWindow && this.options.awsModelContextWindow > 0) {
			model.info.contextWindow = this.options.awsModelContextWindow
		}

		return model
	}

	override getModel(): {
		ergoRoute?: BedrockErgoRoute
		id: BedrockModelId | string
		info: ModelInfo
		maxTokens?: number
		temperature?: number
		reasoning?: any
		reasoningBudget?: number
	} {
		const ergoRoute = resolveBedrockErgoRoute(this.options)
		if (this.costModelConfig?.id?.trim().length > 0) {
			// Get model params for cost model config
			const params = getModelParams({
				format: "anthropic",
				modelId: this.costModelConfig.id,
				model: this.costModelConfig.info,
				settings: this.options,
				defaultTemperature: BEDROCK_DEFAULT_TEMPERATURE,
			})
			return { ...this.costModelConfig, ...params, ergoRoute }
		}

		let modelConfig = undefined

		// If custom ARN is provided, use it
		if (this.options.awsCustomArn) {
			modelConfig = this.getModelById(this.getCustomArnLookupModelId(), this.arnInfo.modelType)

			//If the user entered an ARN for a foundation-model they've done the same thing as picking from our list of options.
			//We leave the model data matching the same as if a drop-down input method was used by not overwriting the model ID with the user input ARN
			//Otherwise the ARN is not a foundation-model resource type that ARN should be used as the identifier in Bedrock interactions
			if (this.arnInfo.modelType !== "foundation-model") modelConfig.id = this.options.awsCustomArn
		} else {
			//a model was selected from the drop down
			modelConfig = this.getModelById(this.options.apiModelId as string)
		}

		if (ergoRoute) {
			modelConfig.id = ergoRoute.requestId
		} else if (!this.options.awsCustomArn) {
			// Apply Global Inference prefix if enabled and supported (takes precedence over cross-region)
			const baseIdForGlobal = this.parseBaseModelId(modelConfig.id)
			if (
				this.options.awsUseGlobalInference &&
				BEDROCK_GLOBAL_INFERENCE_MODEL_IDS.includes(baseIdForGlobal as any)
			) {
				modelConfig.id = `global.${baseIdForGlobal}`
			}
			// Otherwise, add cross-region inference prefix if enabled
			else if (this.options.awsUseCrossRegionInference && this.options.awsRegion) {
				const prefix = getBedrockInferenceRegionPrefix(this.options.awsRegion)
				if (prefix) {
					modelConfig.id = `${prefix}${modelConfig.id}`
				}
			}
		}

		modelConfig.info = getBedrockModelInfoWithPrices(modelConfig.info, ergoRoute)

		// Check if 1M context is enabled for supported Claude 4 models
		// getCapabilityModelId handles cross-region prefixes and custom ARNs
		const baseModelId = this.getCapabilityModelId(modelConfig.id)
		if (BEDROCK_1M_CONTEXT_MODEL_IDS.includes(baseModelId as any) && this.options.awsBedrock1MContext) {
			// Update context window and pricing to 1M tier when 1M context beta is enabled
			const tier = modelConfig.info.tiers?.[0]
			modelConfig.info = {
				...modelConfig.info,
				contextWindow: tier?.contextWindow ?? 1_000_000,
				inputPrice: tier?.inputPrice ?? modelConfig.info.inputPrice,
				outputPrice: tier?.outputPrice ?? modelConfig.info.outputPrice,
				cacheWritesPrice: tier?.cacheWritesPrice ?? modelConfig.info.cacheWritesPrice,
				// Carry the tier's own TTL rate; the entry-level one was derived from the
				// 200K input price and would halve a 1M-context 1h write.
				cacheWritesPrice1h: tier?.cacheWritesPrice1h ?? modelConfig.info.cacheWritesPrice1h,
				cacheWritesPrice12h: tier?.cacheWritesPrice12h ?? modelConfig.info.cacheWritesPrice12h,
				cacheReadsPrice: tier?.cacheReadsPrice ?? modelConfig.info.cacheReadsPrice,
			}
		}

		// Get model params including reasoning configuration
		const params = getModelParams({
			format: "anthropic",
			modelId: modelConfig.id,
			model: modelConfig.info,
			settings: this.options,
			defaultTemperature: BEDROCK_DEFAULT_TEMPERATURE,
		})

		// Apply service tier pricing if specified and model supports it
		const baseModelIdForTier = this.getCapabilityModelId(modelConfig.id)
		if (this.options.awsBedrockServiceTier && BEDROCK_SERVICE_TIER_MODEL_IDS.includes(baseModelIdForTier as any)) {
			const pricingMultiplier = BEDROCK_SERVICE_TIER_PRICING[this.options.awsBedrockServiceTier]
			if (pricingMultiplier && pricingMultiplier !== 1.0) {
				// Apply pricing multiplier to all price fields
				modelConfig.info = {
					...modelConfig.info,
					inputPrice: modelConfig.info.inputPrice
						? modelConfig.info.inputPrice * pricingMultiplier
						: undefined,
					outputPrice: modelConfig.info.outputPrice
						? modelConfig.info.outputPrice * pricingMultiplier
						: undefined,
					cacheWritesPrice: modelConfig.info.cacheWritesPrice
						? modelConfig.info.cacheWritesPrice * pricingMultiplier
						: undefined,
					cacheReadsPrice: modelConfig.info.cacheReadsPrice
						? modelConfig.info.cacheReadsPrice * pricingMultiplier
						: undefined,
				}
			}
		}

		if (this.writesProgressUpdates(modelConfig.id)) {
			// Every thinking.display returns these models' text between tool calls only as a summary.
			modelConfig.info = { ...modelConfig.info, summarizesTextBetweenToolCalls: true }
		}

		// Don't override maxTokens/contextWindow here; handled in getModelById (and includes user overrides)
		return { ...modelConfig, ...params, ergoRoute }
	}

	/************************************************************************************
	 *
	 *     CACHE
	 *
	 *************************************************************************************/

	// Store previous cache point placements for maintaining consistency across consecutive messages
	private previousCachePointPlacements: { [conversationId: string]: any[] } = {}
	private cacheStates: { [conversationId: string]: BedrockCacheState } = {}

	private supportsAwsPromptCache(modelConfig: { id: BedrockModelId | string; info: ModelInfo }): boolean | undefined {
		// Check if the model supports prompt cache
		// The cachableFields property is not part of the ModelInfo type in schemas
		// but it's used in the bedrockModels object in shared/api.ts
		return (
			modelConfig?.info?.supportsPromptCache &&
			// Use optional chaining and type assertion to access cachableFields
			(modelConfig?.info as any)?.cachableFields &&
			(modelConfig?.info as any)?.cachableFields?.length > 0
		)
	}

	/************************************************************************************
	 *
	 *     NATIVE TOOLS
	 *
	 *************************************************************************************/

	/**
	 * Convert OpenAI tool definitions to Bedrock Converse format
	 * Transforms JSON Schema to draft 2020-12 compliant format required by Claude models.
	 * @param tools Array of OpenAI ChatCompletionTool definitions
	 * @returns Array of Bedrock Tool definitions
	 */
	private convertToolsForBedrock(tools: OpenAI.Chat.ChatCompletionTool[]): Tool[] {
		return tools
			.filter((tool) => tool.type === "function")
			.map(
				(tool) =>
					({
						toolSpec: {
							name: tool.function.name,
							description: tool.function.description,
							inputSchema: {
								// Normalize schema to JSON Schema draft 2020-12 compliant format
								// This converts type: ["T", "null"] to anyOf: [{type: "T"}, {type: "null"}]
								json: normalizeToolSchema(tool.function.parameters as Record<string, unknown>),
							},
						},
					}) as Tool,
			)
	}

	/**
	 * Convert OpenAI tool_choice to Bedrock ToolChoice format
	 * @param toolChoice OpenAI tool_choice parameter
	 * @returns Bedrock ToolChoice configuration
	 */
	private convertToolChoiceForBedrock(
		toolChoice: OpenAI.Chat.ChatCompletionCreateParams["tool_choice"],
	): ToolChoice | undefined {
		if (!toolChoice) {
			// Default to auto - model decides whether to use tools
			return { auto: {} } as ToolChoice
		}

		if (typeof toolChoice === "string") {
			switch (toolChoice) {
				case "none":
					return undefined // Bedrock doesn't have "none", just omit tools
				case "auto":
					return { auto: {} } as ToolChoice
				case "required":
					return { any: {} } as ToolChoice // Model must use at least one tool
				default:
					return { auto: {} } as ToolChoice
			}
		}

		// Handle object form { type: "function", function: { name: string } }
		if (typeof toolChoice === "object" && "function" in toolChoice) {
			return {
				tool: {
					name: toolChoice.function.name,
				},
			} as ToolChoice
		}

		return { auto: {} } as ToolChoice
	}

	/************************************************************************************
	 *
	 *     AMAZON REGIONS
	 *
	 *************************************************************************************/

	private static isSystemInferenceProfile(prefix: string): boolean {
		// Check if the prefix is defined in AWS_INFERENCE_PROFILE_MAPPING
		for (const [_, inferenceProfile] of AWS_INFERENCE_PROFILE_MAPPING) {
			if (prefix === inferenceProfile) {
				return true
			}
		}
		return false
	}

	/************************************************************************************
	 *
	 *     ERROR HANDLING
	 *
	 *************************************************************************************/

	/**
	 * Error type definitions for Bedrock API errors
	 */
	private static readonly ERROR_TYPES: Record<
		string,
		{
			patterns: string[] // Strings to match in lowercase error message or name
			messageTemplate: string // Template with placeholders like {region}, {modelId}, etc.
			logLevel: "error" | "warn" | "info" // Log level for this error type
		}
	> = {
		ACCESS_DENIED: {
			patterns: ["access", "denied", "permission"],
			messageTemplate: `You don't have access to the model specified.

Please verify:
1. Try cross-region inference if you're using a foundation model
2. If using an ARN, verify the ARN is correct and points to a valid model
3. Your AWS credentials have permission to access this model (check IAM policies)
4. The region in the ARN matches the region where the model is deployed
5. If using a provisioned model, ensure it's active and not in a failed state`,
			logLevel: "error",
		},
		NOT_FOUND: {
			patterns: ["not found", "does not exist"],
			messageTemplate: `The specified ARN does not exist or is invalid. Please check:

1. The ARN format is correct (arn:aws:bedrock:region:account-id:resource-type/resource-name)
2. The model exists in the specified region
3. The account ID in the ARN is correct`,
			logLevel: "error",
		},
		THROTTLING: {
			patterns: [
				"throttl",
				"rate",
				"limit",
				"bedrock is unable to process your request", // Amazon Bedrock specific throttling message
				"please wait",
				"quota exceeded",
				"service unavailable",
				"busy",
				"overloaded",
				"too many requests",
				"request limit",
				"concurrent requests",
			],
			messageTemplate: `Request was throttled or rate limited. Please try:
1. Reducing the frequency of requests
2. If using a provisioned model, check its throughput settings
3. Contact AWS support to request a quota increase if needed

`,
			logLevel: "error",
		},
		TOO_MANY_TOKENS: {
			patterns: ["too many tokens", "token limit exceeded", "context length", "maximum context length"],
			messageTemplate: `"Too many tokens" error detected.
Possible Causes:
1. Input exceeds model's context window limit
2. Rate limiting (too many tokens per minute)
3. Quota exceeded for token usage
4. Other token-related service limitations

Suggestions:
1. Reduce the size of your input
2. Split your request into smaller chunks
3. Use a model with a larger context window
4. If rate limited, reduce request frequency
5. Check your Amazon Bedrock quotas and limits

`,
			logLevel: "error",
		},
		SERVICE_QUOTA_EXCEEDED: {
			patterns: ["service quota exceeded", "service quota", "quota exceeded for model"],
			messageTemplate: `Service quota exceeded. This error indicates you've reached AWS service limits.

Please try:
1. Contact AWS support to request a quota increase
2. Reduce request frequency temporarily
3. Check your Amazon Bedrock quotas in the AWS console
4. Consider using a different model or region with available capacity

`,
			logLevel: "error",
		},
		MODEL_NOT_READY: {
			patterns: ["model not ready", "model is not ready", "provisioned throughput not ready", "model loading"],
			messageTemplate: `Model is not ready or still loading. This can happen with:
1. Provisioned throughput models that are still initializing
2. Custom models that are being loaded
3. Models that are temporarily unavailable

Please try:
1. Wait a few minutes and retry
2. Check the model status in Amazon Bedrock console
3. Verify the model is properly provisioned

`,
			logLevel: "error",
		},
		INTERNAL_SERVER_ERROR: {
			patterns: ["internal server error", "internal error", "server error", "service error"],
			messageTemplate: `Amazon Bedrock internal server error. This is a temporary service issue.

Please try:
1. Retry the request after a brief delay
2. If the error persists, check AWS service health
3. Contact AWS support if the issue continues

`,
			logLevel: "error",
		},
		ON_DEMAND_NOT_SUPPORTED: {
			patterns: ["with on-demand throughput isn’t supported."],
			messageTemplate: `
1. Try enabling cross-region inference in settings.
2. Or, create an inference profile and then leverage the "Use custom ARN..." option of the model selector in settings.`,
			logLevel: "error",
		},
		ABORT: {
			patterns: ["aborterror"], // This will match error.name.toLowerCase() for AbortError
			messageTemplate: `Request was aborted: The operation timed out or was manually cancelled. Please try again or check your network connection.`,
			logLevel: "info",
		},
		INVALID_ARN_FORMAT: {
			patterns: ["invalid_arn_format:", "invalid arn format"],
			messageTemplate: `Invalid ARN format. ARN should follow the pattern: arn:aws:bedrock:region:account-id:resource-type/resource-name`,
			logLevel: "error",
		},
		VALIDATION_ERROR: {
			patterns: [
				"input tag",
				"does not match any of the expected tags",
				"field required",
				"validation",
				"invalid parameter",
			],
			messageTemplate: `Parameter validation error: {errorMessage}

This error indicates that the request parameters don't match Amazon Bedrock's expected format.

Common causes:
1. Extended thinking parameter format is incorrect
2. Model-specific parameters are not supported by this model
3. API parameter structure has changed

Please check:
- Model supports the requested features (extended thinking, etc.)
- Parameter format matches Amazon Bedrock specification
- Model ID is correct for the requested features`,
			logLevel: "error",
		},
		// Default/generic error
		GENERIC: {
			patterns: [], // Empty patterns array means this is the default
			messageTemplate: `Unknown Error: {errorMessage}`,
			logLevel: "error",
		},
	}

	/**
	 * Determines the error type based on the error message or name
	 */
	private getErrorType(error: unknown): string {
		if (!(error instanceof Error)) {
			return "GENERIC"
		}

		// Check for HTTP 429 status code (Too Many Requests)
		if ((error as any).status === 429 || (error as any).$metadata?.httpStatusCode === 429) {
			return "THROTTLING"
		}

		// Check for Amazon Bedrock specific throttling exception names
		if ((error as any).name === "ThrottlingException" || (error as any).__type === "ThrottlingException") {
			return "THROTTLING"
		}

		const errorMessage = error.message.toLowerCase()
		const errorName = error.name.toLowerCase()

		// Check each error type's patterns in order of specificity (most specific first)
		const errorTypeOrder = [
			"ABORT", // Classify cancellations (user abort or request timeout) before any other pattern
			"SERVICE_QUOTA_EXCEEDED", // Most specific - check before THROTTLING
			"MODEL_NOT_READY",
			"TOO_MANY_TOKENS",
			"INTERNAL_SERVER_ERROR",
			"ON_DEMAND_NOT_SUPPORTED",
			"NOT_FOUND",
			"ACCESS_DENIED",
			"THROTTLING", // Less specific - check after more specific patterns
		]

		for (const errorType of errorTypeOrder) {
			const definition = AwsBedrockHandler.ERROR_TYPES[errorType]
			if (!definition) continue

			// If any pattern matches in either message or name, return this error type
			if (definition.patterns.some((pattern) => errorMessage.includes(pattern) || errorName.includes(pattern))) {
				return errorType
			}
		}

		// Default to generic error
		return "GENERIC"
	}

	/**
	 * Formats an error message based on the error type and context
	 */
	private formatErrorMessage(error: unknown, errorType: string, _isStreamContext: boolean): string {
		const definition = AwsBedrockHandler.ERROR_TYPES[errorType] || AwsBedrockHandler.ERROR_TYPES.GENERIC
		let template = definition.messageTemplate

		// Prepare template variables
		const templateVars: Record<string, string> = {}

		if (error instanceof Error) {
			templateVars.errorMessage = error.message
			templateVars.errorName = error.name

			const modelConfig = this.getModel()
			templateVars.modelId = modelConfig.id
			templateVars.contextWindow = String(modelConfig.info.contextWindow || "unknown")
		}

		// Add context-specific template variables
		const region =
			typeof this?.client?.config?.region === "function"
				? this?.client?.config?.region()
				: this?.client?.config?.region
		templateVars.regionInfo = `(${region})`

		// Replace template variables
		for (const [key, value] of Object.entries(templateVars)) {
			template = template.replace(new RegExp(`{${key}}`, "g"), value || "")
		}

		return template
	}

	/**
	 * Handles Bedrock API errors and generates appropriate error messages
	 * @param error The error that occurred
	 * @param isStreamContext Whether the error occurred in a streaming context (true) or not (false)
	 * @returns Error message string for non-streaming context or array of stream chunks for streaming context
	 */
	private handleBedrockError(
		error: unknown,
		isStreamContext: boolean,
	): string | Array<{ type: string; text?: string; inputTokens?: number; outputTokens?: number }> {
		// Determine error type
		const errorType = this.getErrorType(error)

		// Format error message
		const errorMessage = this.formatErrorMessage(error, errorType, isStreamContext)

		// Log the error
		const definition = AwsBedrockHandler.ERROR_TYPES[errorType]
		const logMethod = definition.logLevel
		const contextName = isStreamContext ? "createMessage" : "completePrompt"
		logger[logMethod](`${errorType} error in ${contextName}`, {
			ctx: "bedrock",
			customArn: this.options.awsCustomArn,
			errorType,
			errorMessage: error instanceof Error ? error.message : String(error),
			...(error instanceof Error && error.stack ? { errorStack: error.stack } : {}),
			...(this.client?.config?.region ? { clientRegion: this.client.config.region } : {}),
		})

		// Return appropriate response based on isStreamContext
		if (isStreamContext) {
			return [
				{ type: "text", text: `Error: ${errorMessage}` },
				{ type: "usage", inputTokens: 0, outputTokens: 0 },
			]
		} else {
			// For non-streaming context, add the expected prefix
			return `Bedrock completion error: ${errorMessage}`
		}
	}
}
