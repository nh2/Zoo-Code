import type { ClineAskUseMcpServer, McpExecutionStatus, McpResourceLink } from "@roo-code/types"

import { Task } from "../task/Task"
import { markToolRejected } from "../task/toolExecutionContext"
import type { McpHub } from "../../services/mcp/McpHub"
import { formatResponse } from "../prompts/responses"
import { t } from "../../i18n"
import { MCP_RUN_IN_BACKGROUND_ARGUMENT, type ToolUse } from "../../shared/tools"
import { toolNamesMatch } from "../../utils/mcp-name"
import { findLast } from "../../shared/array"
import { backgroundedToolResult } from "../task/requestActivity"

import { BaseTool, ToolCallbacks } from "./BaseTool"
import { ensureMcpServerAllowed } from "./mcpServerRestriction"

interface UseMcpToolParams {
	server_name: string
	tool_name: string
	arguments?: Record<string, unknown>
}

/**
 * Extends the shared callbacks with a hook invoked once this tool's own
 * internal validation (params, tool existence, server allow-list) has
 * passed, before side-effecting execution begins. Native MCP tool calls
 * (presentAssistantMessage's mcp_tool_use branch) use this to defer telemetry
 * attribution past validation that lives inside this class rather than the
 * shared validateToolUse path.
 */
export interface UseMcpToolCallbacks extends ToolCallbacks {
	onValidated?: () => void
}

/**
 * Removes Zoo's run-in-background argument from MCP call arguments,
 * unless the tool's own schema declares an argument with that name.
 */
export function takeRunInBackgroundArgument(
	args: Record<string, unknown> | undefined,
	inputSchema: unknown,
): { args: Record<string, unknown> | undefined; runInBackground: boolean } {
	const properties = (inputSchema as { properties?: object } | undefined)?.properties ?? {}
	if (
		!args ||
		!Object.hasOwn(args, MCP_RUN_IN_BACKGROUND_ARGUMENT) ||
		Object.hasOwn(properties, MCP_RUN_IN_BACKGROUND_ARGUMENT)
	) {
		return { args, runInBackground: false }
	}
	const { [MCP_RUN_IN_BACKGROUND_ARGUMENT]: flag, ...rest } = args
	return { args: rest, runInBackground: flag === true || flag === "true" }
}

/** Hides Zoo's run-in-background argument in streamed argument JSON. */
function hideRunInBackgroundArgument(argumentsText: string | undefined): string | undefined {
	if (!argumentsText?.includes(MCP_RUN_IN_BACKGROUND_ARGUMENT)) {
		return argumentsText
	}
	try {
		const value: unknown = JSON.parse(argumentsText)
		if (typeof value === "object" && value !== null && !Array.isArray(value)) {
			const { [MCP_RUN_IN_BACKGROUND_ARGUMENT]: _hidden, ...rest } = value as Record<string, unknown>
			return JSON.stringify(rest)
		}
	} catch {
		// Not complete JSON yet; shown as it is.
	}
	return argumentsText
}

type ValidationResult =
	| { isValid: false }
	| {
			isValid: true
			serverName: string
			toolName: string
			parsedArguments?: Record<string, unknown>
	  }

export class UseMcpToolTool extends BaseTool<"use_mcp_tool"> {
	readonly name = "use_mcp_tool" as const

	async execute(params: UseMcpToolParams, task: Task, callbacks: UseMcpToolCallbacks): Promise<void> {
		const { askApproval, handleError, pushToolResult, onValidated, toolCallId } = callbacks

		try {
			// Validate parameters
			const validation = await this.validateParams(task, params, pushToolResult)
			if (!validation.isValid) {
				return
			}

			const { serverName, toolName } = validation

			// Validate that the tool exists on the server
			const toolValidation = await this.validateToolExists(task, serverName, toolName, pushToolResult)
			if (!toolValidation.isValid) {
				return
			}

			// Execution-time defense: reject invocation of a server not permitted by the mode's
			// allowedMcpServers allowlist, even if the model referenced it from history. This runs
			// before approval/execution so a disallowed server can never be reached.
			const serverAllowed = await ensureMcpServerAllowed(
				task,
				"use_mcp_tool",
				serverName,
				pushToolResult,
				formatResponse.toolError,
			)
			if (!serverAllowed) {
				return
			}

			// Use the resolved tool name (original name from the server) for MCP calls
			// This handles cases where models mangle hyphens to underscores
			const resolvedToolName = toolValidation.resolvedToolName ?? toolName
			const { args: parsedArguments, runInBackground } = takeRunInBackgroundArgument(
				validation.parsedArguments,
				toolValidation.inputSchema,
			)

			// Reset mistake count on successful validation
			task.consecutiveMistakeCount = 0

			// All internal validation (params, tool existence, server allow-list) has
			// passed. Only now is it safe to attribute this as an attempted tool use.
			onValidated?.()

			// Get user approval
			const completeMessage = JSON.stringify({
				type: "use_mcp_tool",
				serverName,
				toolName: resolvedToolName,
				arguments: parsedArguments ? JSON.stringify(parsedArguments) : undefined,
			} satisfies ClineAskUseMcpServer)

			const didApprove = await askApproval("use_mcp_server", completeMessage)

			if (!didApprove) {
				return
			}

			// Read after approval: the ask may have created a new row, and the webview keys status by that row's ts.
			// Queued approval feedback is said after the ask, so `lastMessageTs` can point past the ask row.
			const askTs = findLast(task.clineMessages ?? [], (m) => m.type === "ask" && m.ask === "use_mcp_server")?.ts
			const executionId = (askTs ?? task.lastMessageTs ?? Date.now()).toString()

			// Execute the tool and process results
			await this.executeToolAndProcessResult(
				task,
				serverName,
				resolvedToolName,
				parsedArguments,
				executionId,
				pushToolResult,
				toolCallId,
				runInBackground,
			)
		} catch (error) {
			await handleError("executing MCP tool", error as Error)
		}
	}

	override async handlePartial(task: Task, block: ToolUse<"use_mcp_tool">): Promise<void> {
		const params = block.params
		const partialMessage = JSON.stringify({
			type: "use_mcp_tool",
			serverName: params.server_name ?? "",
			toolName: params.tool_name ?? "",
			arguments: hideRunInBackgroundArgument(params.arguments),
		} satisfies ClineAskUseMcpServer)

		await task.ask("use_mcp_server", partialMessage, true).catch(() => {})
	}

	private async validateParams(
		task: Task,
		params: UseMcpToolParams,
		pushToolResult: (content: string) => void,
	): Promise<ValidationResult> {
		if (!params.server_name) {
			task.consecutiveMistakeCount++
			task.recordToolError("use_mcp_tool")
			pushToolResult(await task.sayAndCreateMissingParamError("use_mcp_tool", "server_name"))
			return { isValid: false }
		}

		if (!params.tool_name) {
			task.consecutiveMistakeCount++
			task.recordToolError("use_mcp_tool")
			pushToolResult(await task.sayAndCreateMissingParamError("use_mcp_tool", "tool_name"))
			return { isValid: false }
		}

		// Some LLMs emit arguments as JSON-encoded strings rather than objects.
		// Parse them early so the type check below sees the unwrapped object.
		if (typeof params.arguments === "string") {
			try {
				params.arguments = JSON.parse(params.arguments)
			} catch {
				// Keep the raw string. The type check below reports the error.
			}
		}

		let parsedArguments: Record<string, unknown> | undefined
		if (params.arguments !== undefined) {
			if (typeof params.arguments !== "object" || params.arguments === null || Array.isArray(params.arguments)) {
				task.consecutiveMistakeCount++
				task.recordToolError("use_mcp_tool")
				await task.say("error", t("mcp:errors.invalidJsonArgument", { toolName: params.tool_name }))
				task.didToolFailInCurrentTurn = true
				pushToolResult(
					formatResponse.toolError(
						formatResponse.invalidMcpToolArgumentError(params.server_name, params.tool_name),
					),
				)
				return { isValid: false }
			}
			parsedArguments = params.arguments
		}

		return {
			isValid: true,
			serverName: params.server_name,
			toolName: params.tool_name,
			parsedArguments,
		}
	}

	private async validateToolExists(
		task: Task,
		serverName: string,
		toolName: string,
		pushToolResult: (content: string) => void,
	): Promise<{ isValid: boolean; availableTools?: string[]; resolvedToolName?: string; inputSchema?: unknown }> {
		try {
			// Get the MCP hub to access server information
			const provider = task.providerRef.deref()
			const mcpHub = provider?.getMcpHub()

			if (!mcpHub) {
				// If we can't get the MCP hub, we can't validate, so proceed with caution
				return { isValid: true }
			}

			// Get all servers to find the specific one
			const servers = mcpHub.getAllServers()
			const server = servers.find((s) => s.name === serverName)

			if (!server) {
				// Fail fast when server is unknown
				const availableServersArray = servers.map((s) => s.name)
				const availableServers =
					availableServersArray.length > 0 ? availableServersArray.join(", ") : "No servers available"

				task.consecutiveMistakeCount++
				task.recordToolError("use_mcp_tool")
				await task.say("error", t("mcp:errors.serverNotFound", { serverName, availableServers }))
				task.didToolFailInCurrentTurn = true

				pushToolResult(formatResponse.unknownMcpServerError(serverName, availableServersArray))
				return { isValid: false, availableTools: [] }
			}

			// Check if the server has tools defined
			if (!server.tools || server.tools.length === 0) {
				// No tools available on this server
				task.consecutiveMistakeCount++
				task.recordToolError("use_mcp_tool")
				await task.say(
					"error",
					t("mcp:errors.toolNotFound", {
						toolName,
						serverName,
						availableTools: "No tools available",
					}),
				)
				task.didToolFailInCurrentTurn = true

				pushToolResult(formatResponse.unknownMcpToolError(serverName, toolName, []))
				return { isValid: false, availableTools: [] }
			}

			// Check if the requested tool exists (using fuzzy matching to handle model mangling of hyphens)
			const tool = server.tools.find((t) => toolNamesMatch(t.name, toolName))

			if (!tool) {
				// Tool not found - provide list of available tools
				const availableToolNames = server.tools.map((tool) => tool.name)

				task.consecutiveMistakeCount++
				task.recordToolError("use_mcp_tool")
				await task.say(
					"error",
					t("mcp:errors.toolNotFound", {
						toolName,
						serverName,
						availableTools: availableToolNames.join(", "),
					}),
				)
				task.didToolFailInCurrentTurn = true

				pushToolResult(formatResponse.unknownMcpToolError(serverName, toolName, availableToolNames))
				return { isValid: false, availableTools: availableToolNames }
			}

			// Check if the tool is disabled (enabledForPrompt is false)
			if (tool.enabledForPrompt === false) {
				// Tool is disabled - only show enabled tools
				const enabledTools = server.tools.filter((t) => t.enabledForPrompt !== false)
				const enabledToolNames = enabledTools.map((t) => t.name)

				task.consecutiveMistakeCount++
				task.recordToolError("use_mcp_tool")
				await task.say(
					"error",
					t("mcp:errors.toolDisabled", {
						toolName,
						serverName,
						availableTools:
							enabledToolNames.length > 0 ? enabledToolNames.join(", ") : "No enabled tools available",
					}),
				)
				task.didToolFailInCurrentTurn = true

				pushToolResult(formatResponse.unknownMcpToolError(serverName, toolName, enabledToolNames))
				return { isValid: false, availableTools: enabledToolNames }
			}

			// Tool exists and is enabled - return the original tool name for use with the MCP server
			return {
				isValid: true,
				availableTools: server.tools.map((t) => t.name),
				resolvedToolName: tool.name,
				inputSchema: tool.inputSchema,
			}
		} catch (error) {
			// If there's an error during validation, log it but don't block the tool execution
			// The actual tool call might still fail with a proper error
			console.error("Error validating MCP tool existence:", error)
			return { isValid: true }
		}
	}

	private async sendExecutionStatus(task: Task, status: McpExecutionStatus): Promise<void> {
		const clineProvider = await task.providerRef.deref()
		// Fire-and-forget: postMessageToWebview swallows its own errors, so void is enough.
		void clineProvider?.postMessageToWebview({
			type: "mcpExecutionStatus",
			text: JSON.stringify(status),
		})
	}

	private processToolContent(toolResult: any): { text: string; images: string[] } {
		if (!toolResult?.content || toolResult.content.length === 0) {
			return { text: "", images: [] }
		}

		const images: string[] = []

		const textContent = toolResult.content
			.map((item: any) => {
				if (item.type === "text") {
					return item.text
				}
				if (item.type === "resource") {
					const { blob: _, ...rest } = item.resource
					return JSON.stringify(rest, null, 2)
				}
				if (item.type === "image") {
					// Handle image content (MCP image content has mimeType and data properties)
					if (item.mimeType && item.data) {
						if (item.data.startsWith("data:")) {
							images.push(item.data)
						} else {
							images.push(`data:${item.mimeType};base64,${item.data}`)
						}
					}
					return ""
				}
				if (item.type === "resource_link") {
					const link = item as McpResourceLink
					return `[${link.name}](${link.uri})${link.description ? ` — ${link.description}` : ""}`
				}
				return ""
			})
			.filter(Boolean)
			.join("\n\n")

		return { text: textContent, images }
	}

	private async executeToolAndProcessResult(
		task: Task,
		serverName: string,
		toolName: string,
		parsedArguments: Record<string, unknown> | undefined,
		executionId: string,
		pushToolResult: (content: string | Array<any>) => void,
		toolCallId: string,
		runInBackground = false,
	): Promise<void> {
		await task.say("mcp_server_request_started")

		// Send started status
		await this.sendExecutionStatus(task, {
			executionId,
			status: "started",
			serverName,
			toolName,
		})

		const abortController = new AbortController()
		task.mcpExecutionAbortControllers.set(executionId, abortController)
		let userCancelReason: string | undefined
		task.reasonCancellableExecutions.set(executionId, (reason) => {
			if (abortController.signal.aborted) {
				return false
			}
			userCancelReason = reason
			abortController.abort()
			return true
		})

		let backgroundJobId: string | undefined
		let settled = false
		let resolveBackgrounded: ((value: { jobId: string }) => void) | undefined
		const backgrounded = new Promise<{ jobId: string }>((resolve) => {
			resolveBackgrounded = resolve
		})
		const moveToBackground = (startedBy?: "model"): boolean => {
			if (settled || abortController.signal.aborted || backgroundJobId) {
				return false
			}
			backgroundJobId = task.backgroundJobs.start({
				kind: "mcp",
				title: `${serverName}/${toolName}`,
				executionId,
				cancel: () => abortController.abort(),
				arguments: JSON.stringify(parsedArguments ?? {}, null, 2),
				serverName,
				toolName,
				...(startedBy ? { startedBy } : {}),
			}).id
			resolveBackgrounded?.({ jobId: backgroundJobId })
			return true
		}
		task.backgroundableExecutions.set(executionId, () => moveToBackground())
		if (runInBackground) {
			moveToBackground("model")
		}

		// Unspecified source: McpHub prefers a project server over a global one with the same name.
		const serverSource: "global" | "project" | undefined = undefined

		const call = Promise.resolve(
			task.providerRef
				.deref()
				?.getMcpHub()
				?.callTool(serverName, toolName, parsedArguments, serverSource, abortController.signal),
		)

		let toolResult: Awaited<ReturnType<McpHub["callTool"]>> | undefined
		try {
			const outcome = await Promise.race([call.then((result) => ({ result })), backgrounded])
			if ("jobId" in outcome) {
				const { jobId } = outcome
				this.finishInBackground(task, executionId, jobId, call, abortController)
				const job = task.backgroundJobs.list().find((j) => j.id === jobId)
				pushToolResult(
					job
						? backgroundedToolResult(job)
						: `The user moved this MCP tool call to the background (job ID: ${jobId}).`,
				)
				return
			}
			toolResult = outcome.result
		} catch (error) {
			if (!abortController.signal.aborted) {
				throw error
			}
		} finally {
			settled = true
			task.backgroundableExecutions.delete(executionId)
			task.reasonCancellableExecutions.delete(executionId)
			// A background call stays abortable from its chat row until it finishes.
			if (backgroundJobId === undefined) {
				task.mcpExecutionAbortControllers.delete(executionId)
			}
		}

		// A result that settled in the same tick as the abort still counts as
		// aborted: the user was told the cancellation took effect.
		if (abortController.signal.aborted) {
			await this.sendExecutionStatus(task, { executionId, status: "error", error: "Aborted by user" })
			await task.say("mcp_server_response", "(Aborted by user)")
			if (userCancelReason === undefined) {
				pushToolResult(formatResponse.toolError("The user aborted this MCP tool call before it completed."))
			} else {
				if (userCancelReason) {
					await task.say("user_feedback", userCancelReason)
				}
				markToolRejected(task, toolCallId)
				pushToolResult(
					formatResponse.toolCancelledByUser(
						userCancelReason,
						"The user aborted this MCP tool call before it completed.",
					),
				)
			}
			return
		}

		const { toolResultPretty, images } = await this.reportToolResult(task, executionId, toolResult)

		await task.say("mcp_server_response", toolResultPretty, images)
		pushToolResult(formatResponse.toolResult(toolResultPretty, images))
	}

	private finishInBackground(
		task: Task,
		executionId: string,
		jobId: string,
		call: Promise<Awaited<ReturnType<McpHub["callTool"]>> | undefined>,
		abortController: AbortController,
	): void {
		void (async () => {
			let text: string
			let images: string[] = []
			try {
				const reported = await this.reportToolResult(task, executionId, await call)
				text = reported.toolResultPretty
				images = reported.images
			} catch (error) {
				const message = abortController.signal.aborted
					? "Aborted by user"
					: error instanceof Error
						? error.message
						: String(error)
				await this.sendExecutionStatus(task, { executionId, status: "error", error: message })
				text = `The MCP tool call failed: ${message}`
			} finally {
				task.mcpExecutionAbortControllers.delete(executionId)
			}
			task.backgroundJobs.complete(jobId, { text, images, cancelled: abortController.signal.aborted })
		})()
	}

	/** Posts the final execution status of a finished call and returns its result for the model. */
	private async reportToolResult(
		task: Task,
		executionId: string,
		toolResult: Awaited<ReturnType<McpHub["callTool"]>> | undefined,
	): Promise<{ toolResultPretty: string; images: string[] }> {
		let toolResultPretty = "(No response)"
		let images: string[] = []

		if (toolResult) {
			const { text: outputText, images: extractedImages } = this.processToolContent(toolResult)
			images = extractedImages

			if (outputText || images.length > 0) {
				await this.sendExecutionStatus(task, {
					executionId,
					status: "output",
					response: outputText || (images.length > 0 ? `[${images.length} image(s)]` : ""),
				})

				toolResultPretty =
					(toolResult.isError ? "Error:\n" : "") +
					(outputText || (images.length > 0 ? `[${images.length} image(s) received]` : ""))
			}

			// Send completion status
			await this.sendExecutionStatus(task, {
				executionId,
				status: toolResult.isError ? "error" : "completed",
				response: toolResultPretty,
				error: toolResult.isError ? "Error executing MCP tool" : undefined,
			})
		} else {
			// Send error status if no result
			await this.sendExecutionStatus(task, {
				executionId,
				status: "error",
				error: "No response from MCP server",
			})
		}

		return { toolResultPretty, images }
	}
}

export const useMcpToolTool = new UseMcpToolTool()
