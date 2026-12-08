// npx vitest core/tools/__tests__/useMcpToolTool.spec.ts

import { takeRunInBackgroundArgument, useMcpToolTool } from "../UseMcpToolTool"
import { Task } from "../../task/Task"
import { ToolUse, AskApproval, HandleError, PushToolResult } from "../../../shared/tools"
import { BackgroundJobs } from "../../task/BackgroundJobs"

// Mock dependencies
vi.mock("../../prompts/responses", () => ({
	formatResponse: {
		toolResult: vi.fn((result: string, images?: string[]) => {
			if (images && images.length > 0) {
				return `Tool result: ${result} [with ${images.length} image(s)]`
			}
			return `Tool result: ${result}`
		}),
		toolError: vi.fn((error: string) => `Tool error: ${error}`),
		toolCancelledByUser: vi.fn((reason: string, result: string) => `Cancelled (${reason}): ${result}`),
		invalidMcpToolArgumentError: vi.fn((server: string, tool: string) => `Invalid args for ${server}:${tool}`),
		unknownMcpToolError: vi.fn((server: string, tool: string, availableTools: string[]) => {
			const toolsList = availableTools.length > 0 ? availableTools.join(", ") : "No tools available"
			return `Tool '${tool}' does not exist on server '${server}'. Available tools: ${toolsList}`
		}),
		unknownMcpServerError: vi.fn((server: string, availableServers: string[]) => {
			const list = availableServers.length > 0 ? availableServers.join(", ") : "No servers available"
			return `Server '${server}' is not configured. Available servers: ${list}`
		}),
	},
}))

vi.mock("../../../i18n", () => ({
	t: vi.fn((key: string, params?: any) => {
		if (key === "mcp:errors.invalidJsonArgument" && params?.toolName) {
			return `Roo tried to use ${params.toolName} with an invalid JSON argument. Retrying...`
		}
		if (key === "mcp:errors.toolNotFound" && params) {
			return `Tool '${params.toolName}' does not exist on server '${params.serverName}'. Available tools: ${params.availableTools}`
		}
		if (key === "mcp:errors.serverNotFound" && params) {
			return `MCP server '${params.serverName}' is not configured. Available servers: ${params.availableServers}`
		}
		return key
	}),
}))

describe("useMcpToolTool", () => {
	let mockTask: Partial<Task>
	let mockAskApproval: ReturnType<typeof vi.fn<AskApproval>>
	let mockHandleError: ReturnType<typeof vi.fn<HandleError>>
	let mockPushToolResult: ReturnType<typeof vi.fn<PushToolResult>>
	let mockProviderRef: any

	beforeEach(() => {
		mockAskApproval = vi.fn<AskApproval>()
		mockHandleError = vi.fn<HandleError>()
		mockPushToolResult = vi.fn<PushToolResult>()

		mockProviderRef = {
			deref: vi.fn().mockReturnValue({
				getMcpHub: vi.fn().mockReturnValue({
					callTool: vi.fn(),
					getAllServers: vi.fn().mockReturnValue([]),
				}),
				postMessageToWebview: vi.fn(),
			}),
		}

		mockTask = {
			consecutiveMistakeCount: 0,
			recordToolError: vi.fn(),
			sayAndCreateMissingParamError: vi.fn(),
			say: vi.fn(),
			ask: vi.fn(),
			lastMessageTs: 123456789,
			providerRef: mockProviderRef,
			mcpExecutionAbortControllers: new Map(),
			reasonCancellableExecutions: new Map(),
			backgroundableExecutions: new Map(),
			backgroundJobs: new BackgroundJobs(),
			activeToolContexts: new Map(),
		}
	})

	describe("parameter validation", () => {
		it("should handle missing server_name", async () => {
			const block: ToolUse = {
				type: "tool_use",
				name: "use_mcp_tool",
				params: {
					tool_name: "test_tool",
					arguments: "{}",
				},
				nativeArgs: {
					server_name: "",
					tool_name: "test_tool",
					arguments: {},
				},
				partial: false,
			}

			mockTask.sayAndCreateMissingParamError = vi.fn().mockResolvedValue("Missing server_name error")

			await useMcpToolTool.handle(mockTask as Task, block as any, {
				askApproval: mockAskApproval,
				handleError: mockHandleError,
				pushToolResult: mockPushToolResult,
				toolCallId: "test-tool-call-id",
			})

			expect(mockTask.consecutiveMistakeCount).toBe(1)
			expect(mockTask.recordToolError).toHaveBeenCalledWith("use_mcp_tool")
			expect(mockTask.sayAndCreateMissingParamError).toHaveBeenCalledWith("use_mcp_tool", "server_name")
			expect(mockPushToolResult).toHaveBeenCalledWith("Missing server_name error")
		})

		it("should handle missing tool_name", async () => {
			const block: ToolUse = {
				type: "tool_use",
				name: "use_mcp_tool",
				params: {
					server_name: "test_server",
					arguments: "{}",
				},
				nativeArgs: {
					server_name: "test_server",
					tool_name: "",
					arguments: {},
				},
				partial: false,
			}

			mockTask.sayAndCreateMissingParamError = vi.fn().mockResolvedValue("Missing tool_name error")

			await useMcpToolTool.handle(mockTask as Task, block as any, {
				askApproval: mockAskApproval,
				handleError: mockHandleError,
				pushToolResult: mockPushToolResult,
				toolCallId: "test-tool-call-id",
			})

			expect(mockTask.consecutiveMistakeCount).toBe(1)
			expect(mockTask.recordToolError).toHaveBeenCalledWith("use_mcp_tool")
			expect(mockTask.sayAndCreateMissingParamError).toHaveBeenCalledWith("use_mcp_tool", "tool_name")
			expect(mockPushToolResult).toHaveBeenCalledWith("Missing tool_name error")
		})

		it("should handle invalid arguments type", async () => {
			const block: ToolUse = {
				type: "tool_use",
				name: "use_mcp_tool",
				params: {
					server_name: "test_server",
					tool_name: "test_tool",
					arguments: "invalid json",
				},
				nativeArgs: {
					server_name: "test_server",
					tool_name: "test_tool",
					// Native-only: invalid arguments are rejected unless they are an object.
					arguments: [] as unknown as any,
				},
				partial: false,
			}

			// Mock server exists so we get to the JSON validation step
			const mockServers = [
				{
					name: "test_server",
					tools: [{ name: "test_tool", description: "Test Tool" }],
				},
			]

			mockProviderRef.deref.mockReturnValue({
				getMcpHub: () => ({
					getAllServers: vi.fn().mockReturnValue(mockServers),
					callTool: vi.fn(),
				}),
				postMessageToWebview: vi.fn(),
			})

			await useMcpToolTool.handle(mockTask as Task, block as any, {
				askApproval: mockAskApproval,
				handleError: mockHandleError,
				pushToolResult: mockPushToolResult,
				toolCallId: "test-tool-call-id",
			})

			expect(mockTask.consecutiveMistakeCount).toBe(1)
			expect(mockTask.recordToolError).toHaveBeenCalledWith("use_mcp_tool")
			expect(mockTask.say).toHaveBeenCalledWith("error", expect.stringContaining("invalid JSON argument"))
			expect(mockPushToolResult).toHaveBeenCalledWith("Tool error: Invalid args for test_server:test_tool")
		})
	})

	describe("partial requests", () => {
		it("should handle partial requests", async () => {
			const block: ToolUse = {
				type: "tool_use",
				name: "use_mcp_tool",
				params: {
					server_name: "test_server",
					tool_name: "test_tool",
					arguments: "{}",
				},
				partial: true,
			}

			mockTask.ask = vi.fn().mockResolvedValue(true)

			await useMcpToolTool.handle(mockTask as Task, block as any, {
				askApproval: mockAskApproval,
				handleError: mockHandleError,
				pushToolResult: mockPushToolResult,
				toolCallId: "test-tool-call-id",
			})

			expect(mockTask.ask).toHaveBeenCalledWith("use_mcp_server", expect.stringContaining("use_mcp_tool"), true)
		})
	})

	describe("successful execution", () => {
		it("should execute tool successfully with valid parameters", async () => {
			const block: ToolUse = {
				type: "tool_use",
				name: "use_mcp_tool",
				params: {
					server_name: "test_server",
					tool_name: "test_tool",
					arguments: '{"param": "value"}',
				},
				nativeArgs: {
					server_name: "test_server",
					tool_name: "test_tool",
					arguments: { param: "value" },
				},
				partial: false,
			}

			mockAskApproval.mockResolvedValue(true)

			const mockToolResult = {
				content: [{ type: "text", text: "Tool executed successfully" }],
				isError: false,
			}

			mockProviderRef.deref.mockReturnValue({
				getMcpHub: () => ({
					callTool: vi.fn().mockResolvedValue(mockToolResult),
				}),
				postMessageToWebview: vi.fn(),
			})

			await useMcpToolTool.handle(mockTask as Task, block as any, {
				askApproval: mockAskApproval,
				handleError: mockHandleError,
				pushToolResult: mockPushToolResult,
				toolCallId: "test-tool-call-id",
			})

			expect(mockTask.consecutiveMistakeCount).toBe(0)
			expect(mockAskApproval).toHaveBeenCalled()
			expect(mockTask.say).toHaveBeenCalledWith("mcp_server_request_started")
			expect(mockTask.say).toHaveBeenCalledWith("mcp_server_response", "Tool executed successfully", [])
			expect(mockPushToolResult).toHaveBeenCalledWith("Tool result: Tool executed successfully")
		})

		it("should parse JSON-string arguments and pass parsed object to callTool", async () => {
			const callToolMock = vi.fn().mockResolvedValue({
				content: [{ type: "text", text: "Browser session started" }],
				isError: false,
			})

			mockProviderRef.deref.mockReturnValue({
				getMcpHub: () => ({
					callTool: callToolMock,
					getAllServers: vi
						.fn()
						.mockReturnValue([
							{ name: "test_server", tools: [{ name: "test_tool", description: "Test Tool" }] },
						]),
				}),
				postMessageToWebview: vi.fn(),
			})

			const block: ToolUse = {
				type: "tool_use",
				name: "use_mcp_tool",
				params: {
					server_name: "test_server",
					tool_name: "test_tool",
					arguments: '{"headless": true}',
				},
				nativeArgs: {
					server_name: "test_server",
					tool_name: "test_tool",
					arguments: '{"headless": true}' as unknown as Record<string, unknown>,
				},
				partial: false,
			}

			mockAskApproval.mockResolvedValue(true)

			await useMcpToolTool.handle(mockTask as Task, block as any, {
				askApproval: mockAskApproval,
				handleError: mockHandleError,
				pushToolResult: mockPushToolResult,
				toolCallId: "test-tool-call-id",
			})

			expect(mockTask.consecutiveMistakeCount).toBe(0)
			expect(mockTask.recordToolError).not.toHaveBeenCalled()
			expect(callToolMock).toHaveBeenCalledWith(
				"test_server",
				"test_tool",
				{ headless: true },
				undefined, // server source: unspecified, so McpHub prefers project over global
				expect.any(AbortSignal),
			)
			expect(mockTask.say).toHaveBeenCalledWith("mcp_server_request_started")
			expect(mockTask.say).toHaveBeenCalledWith("mcp_server_response", "Browser session started", [])
		})

		it("should handle user rejection", async () => {
			const block: ToolUse = {
				type: "tool_use",
				name: "use_mcp_tool",
				params: {
					server_name: "test_server",
					tool_name: "test_tool",
					arguments: "{}",
				},
				nativeArgs: {
					server_name: "test_server",
					tool_name: "test_tool",
					arguments: {},
				},
				partial: false,
			}

			// Ensure server/tool validation passes so we actually reach askApproval.
			mockProviderRef.deref.mockReturnValueOnce({
				getMcpHub: () => ({
					getAllServers: vi
						.fn()
						.mockReturnValue([
							{ name: "test_server", tools: [{ name: "test_tool", description: "desc" }] },
						]),
					callTool: vi.fn(),
				}),
				postMessageToWebview: vi.fn(),
			})

			mockAskApproval.mockResolvedValue(false)

			await useMcpToolTool.handle(mockTask as Task, block as any, {
				askApproval: mockAskApproval,
				handleError: mockHandleError,
				pushToolResult: mockPushToolResult,
				toolCallId: "test-tool-call-id",
			})

			expect(mockTask.say).not.toHaveBeenCalledWith("mcp_server_request_started")
			expect(mockAskApproval).toHaveBeenCalled()
			expect(mockPushToolResult).not.toHaveBeenCalledWith(expect.stringContaining("Tool result:"))
		})
	})

	describe("error handling", () => {
		it("should handle unexpected errors", async () => {
			const block: ToolUse = {
				type: "tool_use",
				name: "use_mcp_tool",
				params: {
					server_name: "test_server",
					tool_name: "test_tool",
				},
				nativeArgs: {
					server_name: "test_server",
					tool_name: "test_tool",
				},
				partial: false,
			}

			// Ensure validation passes so askApproval is reached and throws
			mockProviderRef.deref.mockReturnValueOnce({
				getMcpHub: () => ({
					getAllServers: vi
						.fn()
						.mockReturnValue([
							{ name: "test_server", tools: [{ name: "test_tool", description: "desc" }] },
						]),
					callTool: vi.fn(),
				}),
				postMessageToWebview: vi.fn(),
			})

			const error = new Error("Unexpected error")
			mockAskApproval.mockRejectedValue(error)

			await useMcpToolTool.handle(mockTask as Task, block as any, {
				askApproval: mockAskApproval,
				handleError: mockHandleError,
				pushToolResult: mockPushToolResult,
				toolCallId: "test-tool-call-id",
			})

			expect(mockHandleError).toHaveBeenCalledWith("executing MCP tool", error)
		})

		it("should reject unknown tool names", async () => {
			// Reset consecutiveMistakeCount for this test
			mockTask.consecutiveMistakeCount = 0

			const mockServers = [
				{
					name: "test-server",
					tools: [
						{ name: "existing-tool-1", description: "Tool 1" },
						{ name: "existing-tool-2", description: "Tool 2" },
					],
				},
			]

			mockProviderRef.deref.mockReturnValue({
				getMcpHub: () => ({
					getAllServers: vi.fn().mockReturnValue(mockServers),
					callTool: vi.fn(),
				}),
				postMessageToWebview: vi.fn(),
			})

			const block: ToolUse = {
				type: "tool_use",
				name: "use_mcp_tool",
				params: {
					server_name: "test-server",
					tool_name: "non-existing-tool",
					arguments: JSON.stringify({ test: "data" }),
				},
				nativeArgs: {
					server_name: "test-server",
					tool_name: "non-existing-tool",
					arguments: { test: "data" },
				},
				partial: false,
			}

			await useMcpToolTool.handle(mockTask as Task, block as any, {
				askApproval: mockAskApproval,
				handleError: mockHandleError,
				pushToolResult: mockPushToolResult,
				toolCallId: "test-tool-call-id",
			})

			expect(mockTask.consecutiveMistakeCount).toBe(1)
			expect(mockTask.recordToolError).toHaveBeenCalledWith("use_mcp_tool")
			expect(mockTask.say).toHaveBeenCalledWith("error", expect.stringContaining("does not exist"))
			// Check that the error message contains available tools
			expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining("existing-tool-1"))
			expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining("existing-tool-2"))
		})

		it("should handle server with no tools", async () => {
			// Reset consecutiveMistakeCount for this test
			mockTask.consecutiveMistakeCount = 0

			const mockServers = [
				{
					name: "test-server",
					tools: [],
				},
			]

			mockProviderRef.deref.mockReturnValue({
				getMcpHub: () => ({
					getAllServers: vi.fn().mockReturnValue(mockServers),
					callTool: vi.fn(),
				}),
				postMessageToWebview: vi.fn(),
			})

			const block: ToolUse = {
				type: "tool_use",
				name: "use_mcp_tool",
				params: {
					server_name: "test-server",
					tool_name: "any-tool",
					arguments: JSON.stringify({ test: "data" }),
				},
				nativeArgs: {
					server_name: "test-server",
					tool_name: "any-tool",
					arguments: { test: "data" },
				},
				partial: false,
			}

			await useMcpToolTool.handle(mockTask as Task, block as any, {
				askApproval: mockAskApproval,
				handleError: mockHandleError,
				pushToolResult: mockPushToolResult,
				toolCallId: "test-tool-call-id",
			})

			expect(mockTask.consecutiveMistakeCount).toBe(1)
			expect(mockTask.recordToolError).toHaveBeenCalledWith("use_mcp_tool")
			expect(mockTask.say).toHaveBeenCalledWith("error", expect.stringContaining("does not exist"))
			expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining("No tools available"))
		})

		it("should allow valid tool names", async () => {
			// Reset consecutiveMistakeCount for this test
			mockTask.consecutiveMistakeCount = 0

			const mockServers = [
				{
					name: "test-server",
					tools: [{ name: "valid-tool", description: "Valid Tool" }],
				},
			]

			const mockToolResult = {
				content: [{ type: "text", text: "Tool executed successfully" }],
			}

			mockProviderRef.deref.mockReturnValue({
				getMcpHub: () => ({
					getAllServers: vi.fn().mockReturnValue(mockServers),
					callTool: vi.fn().mockResolvedValue(mockToolResult),
				}),
				postMessageToWebview: vi.fn(),
			})

			const block: ToolUse = {
				type: "tool_use",
				name: "use_mcp_tool",
				params: {
					server_name: "test-server",
					tool_name: "valid-tool",
					arguments: JSON.stringify({ test: "data" }),
				},
				nativeArgs: {
					server_name: "test-server",
					tool_name: "valid-tool",
					arguments: { test: "data" },
				},
				partial: false,
			}

			mockAskApproval.mockResolvedValue(true)

			await useMcpToolTool.handle(mockTask as Task, block as any, {
				askApproval: mockAskApproval,
				handleError: mockHandleError,
				pushToolResult: mockPushToolResult,
				toolCallId: "test-tool-call-id",
			})

			expect(mockTask.consecutiveMistakeCount).toBe(0)
			expect(mockTask.recordToolError).not.toHaveBeenCalled()
			expect(mockTask.say).toHaveBeenCalledWith("mcp_server_request_started")
			expect(mockTask.say).toHaveBeenCalledWith("mcp_server_response", "Tool executed successfully", [])
		})

		it("should reject unknown server names with available servers listed", async () => {
			// Arrange
			mockTask.consecutiveMistakeCount = 0

			const mockServers = [{ name: "s1", tools: [] }]
			const callToolMock = vi.fn()

			mockProviderRef.deref.mockReturnValue({
				getMcpHub: () => ({
					getAllServers: vi.fn().mockReturnValue(mockServers),
					callTool: callToolMock,
				}),
				postMessageToWebview: vi.fn(),
			})

			const block: ToolUse = {
				type: "tool_use",
				name: "use_mcp_tool",
				params: {
					server_name: "unknown",
					tool_name: "any-tool",
					arguments: "{}",
				},
				nativeArgs: {
					server_name: "unknown",
					tool_name: "any-tool",
					arguments: {},
				},
				partial: false,
			}

			// Act
			await useMcpToolTool.handle(mockTask as Task, block as any, {
				askApproval: mockAskApproval,
				handleError: mockHandleError,
				pushToolResult: mockPushToolResult,
				toolCallId: "test-tool-call-id",
			})

			// Assert
			expect(mockTask.consecutiveMistakeCount).toBe(1)
			expect(mockTask.recordToolError).toHaveBeenCalledWith("use_mcp_tool")
			expect(mockTask.say).toHaveBeenCalledWith("error", expect.stringContaining("not configured"))
			expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining("s1"))
			expect(callToolMock).not.toHaveBeenCalled()
			expect(mockAskApproval).not.toHaveBeenCalled()
		})

		it("should reject unknown server names when no servers are available", async () => {
			// Arrange
			mockTask.consecutiveMistakeCount = 0

			const callToolMock = vi.fn()
			mockProviderRef.deref.mockReturnValue({
				getMcpHub: () => ({
					getAllServers: vi.fn().mockReturnValue([]),
					callTool: callToolMock,
				}),
				postMessageToWebview: vi.fn(),
			})

			const block: ToolUse = {
				type: "tool_use",
				name: "use_mcp_tool",
				params: {
					server_name: "unknown",
					tool_name: "any-tool",
					arguments: "{}",
				},
				nativeArgs: {
					server_name: "unknown",
					tool_name: "any-tool",
					arguments: {},
				},
				partial: false,
			}

			// Act
			await useMcpToolTool.handle(mockTask as Task, block as any, {
				askApproval: mockAskApproval,
				handleError: mockHandleError,
				pushToolResult: mockPushToolResult,
				toolCallId: "test-tool-call-id",
			})

			// Assert
			expect(mockTask.consecutiveMistakeCount).toBe(1)
			expect(mockTask.recordToolError).toHaveBeenCalledWith("use_mcp_tool")
			expect(mockTask.say).toHaveBeenCalledWith("error", expect.stringContaining("not configured"))
			expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining("No servers available"))
			expect(callToolMock).not.toHaveBeenCalled()
			expect(mockAskApproval).not.toHaveBeenCalled()
		})

		it("should match tool names using fuzzy matching (hyphens vs underscores)", async () => {
			// This tests the scenario where models mangle hyphens to underscores
			// e.g., model sends "get_user_profile" but actual tool name is "get-user-profile"
			mockTask.consecutiveMistakeCount = 0

			const callToolMock = vi.fn().mockResolvedValue({
				content: [{ type: "text", text: "Success" }],
			})

			const mockServers = [
				{
					name: "test-server",
					tools: [{ name: "get-user-profile", description: "Gets a user profile" }],
				},
			]

			mockProviderRef.deref.mockReturnValue({
				getMcpHub: () => ({
					getAllServers: vi.fn().mockReturnValue(mockServers),
					callTool: callToolMock,
				}),
				postMessageToWebview: vi.fn(),
			})

			// Model sends the mangled version with underscores
			const block: ToolUse = {
				type: "tool_use",
				name: "use_mcp_tool",
				params: {
					server_name: "test-server",
					tool_name: "get_user_profile", // Model mangled hyphens to underscores
					arguments: "{}",
				},
				nativeArgs: {
					server_name: "test-server",
					tool_name: "get_user_profile", // Model mangled hyphens to underscores
					arguments: {},
				},
				partial: false,
			}

			mockAskApproval.mockResolvedValue(true)

			await useMcpToolTool.handle(mockTask as Task, block as any, {
				askApproval: mockAskApproval,
				handleError: mockHandleError,
				pushToolResult: mockPushToolResult,
				toolCallId: "test-tool-call-id",
			})

			// Tool should be found and executed
			expect(mockTask.consecutiveMistakeCount).toBe(0)
			expect(mockTask.recordToolError).not.toHaveBeenCalled()
			expect(mockTask.say).toHaveBeenCalledWith("mcp_server_request_started")

			// The original tool name (with hyphens) should be passed to callTool
			expect(callToolMock).toHaveBeenCalledWith(
				"test-server",
				"get-user-profile",
				{},
				undefined, // server source: unspecified, so McpHub prefers project over global
				expect.any(AbortSignal),
			)
		})
	})

	describe("image handling", () => {
		it("should handle tool response with image content", async () => {
			const block: ToolUse = {
				type: "tool_use",
				name: "use_mcp_tool",
				params: {
					server_name: "figma-server",
					tool_name: "get_screenshot",
					arguments: '{"nodeId": "123"}',
				},
				nativeArgs: {
					server_name: "figma-server",
					tool_name: "get_screenshot",
					arguments: { nodeId: "123" },
				},
				partial: false,
			}

			mockAskApproval.mockResolvedValue(true)

			const mockToolResult = {
				content: [
					{
						type: "image",
						mimeType: "image/png",
						data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJ",
					},
				],
				isError: false,
			}

			mockProviderRef.deref.mockReturnValue({
				getMcpHub: () => ({
					callTool: vi.fn().mockResolvedValue(mockToolResult),
					getAllServers: vi.fn().mockReturnValue([
						{
							name: "figma-server",
							tools: [{ name: "get_screenshot", description: "Get screenshot" }],
						},
					]),
				}),
				postMessageToWebview: vi.fn(),
			})

			await useMcpToolTool.handle(mockTask as Task, block as any, {
				askApproval: mockAskApproval,
				handleError: mockHandleError,
				pushToolResult: mockPushToolResult,
				toolCallId: "test-tool-call-id",
			})

			expect(mockTask.say).toHaveBeenCalledWith("mcp_server_request_started")
			expect(mockTask.say).toHaveBeenCalledWith("mcp_server_response", "[1 image(s) received]", [
				"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJ",
			])
			expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining("with 1 image(s)"))
		})

		it("should handle tool response with both text and image content", async () => {
			const block: ToolUse = {
				type: "tool_use",
				name: "use_mcp_tool",
				params: {
					server_name: "figma-server",
					tool_name: "get_node_info",
					arguments: '{"nodeId": "123"}',
				},
				nativeArgs: {
					server_name: "figma-server",
					tool_name: "get_node_info",
					arguments: { nodeId: "123" },
				},
				partial: false,
			}

			mockAskApproval.mockResolvedValue(true)

			const mockToolResult = {
				content: [
					{ type: "text", text: "Node name: Button" },
					{
						type: "image",
						mimeType: "image/png",
						data: "base64imagedata",
					},
				],
				isError: false,
			}

			mockProviderRef.deref.mockReturnValue({
				getMcpHub: () => ({
					callTool: vi.fn().mockResolvedValue(mockToolResult),
					getAllServers: vi
						.fn()
						.mockReturnValue([
							{ name: "figma-server", tools: [{ name: "get_node_info", description: "Get node info" }] },
						]),
				}),
				postMessageToWebview: vi.fn(),
			})

			await useMcpToolTool.handle(mockTask as Task, block as any, {
				askApproval: mockAskApproval,
				handleError: mockHandleError,
				pushToolResult: mockPushToolResult,
				toolCallId: "test-tool-call-id",
			})

			expect(mockTask.say).toHaveBeenCalledWith("mcp_server_request_started")
			expect(mockTask.say).toHaveBeenCalledWith("mcp_server_response", "Node name: Button", [
				"data:image/png;base64,base64imagedata",
			])
			expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining("with 1 image(s)"))
		})

		it("should handle image with data URL already formatted", async () => {
			const block: ToolUse = {
				type: "tool_use",
				name: "use_mcp_tool",
				params: {
					server_name: "figma-server",
					tool_name: "get_screenshot",
					arguments: '{"nodeId": "123"}',
				},
				nativeArgs: {
					server_name: "figma-server",
					tool_name: "get_screenshot",
					arguments: { nodeId: "123" },
				},
				partial: false,
			}

			mockAskApproval.mockResolvedValue(true)

			const mockToolResult = {
				content: [
					{
						type: "image",
						mimeType: "image/jpeg",
						data: "data:image/jpeg;base64,/9j/4AAQSkZJRg==",
					},
				],
				isError: false,
			}

			mockProviderRef.deref.mockReturnValue({
				getMcpHub: () => ({
					callTool: vi.fn().mockResolvedValue(mockToolResult),
					getAllServers: vi.fn().mockReturnValue([
						{
							name: "figma-server",
							tools: [{ name: "get_screenshot", description: "Get screenshot" }],
						},
					]),
				}),
				postMessageToWebview: vi.fn(),
			})

			await useMcpToolTool.handle(mockTask as Task, block as any, {
				askApproval: mockAskApproval,
				handleError: mockHandleError,
				pushToolResult: mockPushToolResult,
				toolCallId: "test-tool-call-id",
			})

			// Should not double-prefix the data URL
			expect(mockTask.say).toHaveBeenCalledWith("mcp_server_response", "[1 image(s) received]", [
				"data:image/jpeg;base64,/9j/4AAQSkZJRg==",
			])
		})

		it("should handle multiple images in response", async () => {
			const block: ToolUse = {
				type: "tool_use",
				name: "use_mcp_tool",
				params: {
					server_name: "figma-server",
					tool_name: "get_screenshots",
					arguments: '{"nodeIds": ["1", "2"]}',
				},
				nativeArgs: {
					server_name: "figma-server",
					tool_name: "get_screenshots",
					arguments: { nodeIds: ["1", "2"] },
				},
				partial: false,
			}

			mockAskApproval.mockResolvedValue(true)

			const mockToolResult = {
				content: [
					{
						type: "image",
						mimeType: "image/png",
						data: "image1data",
					},
					{
						type: "image",
						mimeType: "image/png",
						data: "image2data",
					},
				],
				isError: false,
			}

			mockProviderRef.deref.mockReturnValue({
				getMcpHub: () => ({
					callTool: vi.fn().mockResolvedValue(mockToolResult),
					getAllServers: vi.fn().mockReturnValue([
						{
							name: "figma-server",
							tools: [{ name: "get_screenshots", description: "Get screenshots" }],
						},
					]),
				}),
				postMessageToWebview: vi.fn(),
			})

			await useMcpToolTool.handle(mockTask as Task, block as any, {
				askApproval: mockAskApproval,
				handleError: mockHandleError,
				pushToolResult: mockPushToolResult,
				toolCallId: "test-tool-call-id",
			})

			expect(mockTask.say).toHaveBeenCalledWith("mcp_server_response", "[2 image(s) received]", [
				"data:image/png;base64,image1data",
				"data:image/png;base64,image2data",
			])
			expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining("with 2 image(s)"))
		})
	})

	describe("abort", () => {
		const block: ToolUse<"use_mcp_tool"> = {
			type: "tool_use",
			name: "use_mcp_tool",
			params: { server_name: "test_server", tool_name: "test_tool", arguments: "{}" },
			nativeArgs: { server_name: "test_server", tool_name: "test_tool", arguments: {} },
			partial: false,
		}

		function setupHangingCallTool() {
			const postMessageToWebview = vi.fn()
			const callToolMock = vi.fn(
				(_server: string, _tool: string, _args: unknown, _source: unknown, signal: AbortSignal) =>
					new Promise((_resolve, reject) => {
						signal.addEventListener("abort", () => reject(new Error("AbortError")), { once: true })
					}),
			)
			mockProviderRef.deref.mockReturnValue({
				getMcpHub: () => ({
					callTool: callToolMock,
					getAllServers: vi
						.fn()
						.mockReturnValue([{ name: "test_server", tools: [{ name: "test_tool", description: "d" }] }]),
				}),
				postMessageToWebview,
			})
			mockAskApproval.mockResolvedValue(true)
			return { callToolMock, postMessageToWebview }
		}

		it("aborts the in-flight call registered under its executionId and reports it", async () => {
			const { callToolMock, postMessageToWebview } = setupHangingCallTool()
			const controllers = mockTask.mcpExecutionAbortControllers!

			const run = useMcpToolTool.handle(mockTask as Task, block, {
				askApproval: mockAskApproval,
				handleError: mockHandleError,
				pushToolResult: mockPushToolResult,
				toolCallId: "test-tool-call-id",
			})

			await vi.waitFor(() => expect(callToolMock).toHaveBeenCalled())
			expect(controllers.has("123456789")).toBe(true)

			controllers.get("123456789")!.abort()
			await run

			expect(controllers.size).toBe(0)
			expect(mockHandleError).not.toHaveBeenCalled()
			expect(mockTask.say).toHaveBeenCalledWith("mcp_server_response", "(Aborted by user)")
			expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining("Tool error:"))
			expect(postMessageToWebview).toHaveBeenCalledWith({
				type: "mcpExecutionStatus",
				text: JSON.stringify({ executionId: "123456789", status: "error", error: "Aborted by user" }),
			})
		})

		it("keys the execution by the approval row's ts, not the message before it", async () => {
			const { callToolMock, postMessageToWebview } = setupHangingCallTool()
			mockAskApproval.mockImplementation(async () => {
				mockTask.lastMessageTs = 987654321
				return true
			})

			const run = useMcpToolTool.handle(mockTask as Task, block, {
				askApproval: mockAskApproval,
				handleError: mockHandleError,
				pushToolResult: mockPushToolResult,
				toolCallId: "test-tool-call-id",
			})

			await vi.waitFor(() => expect(callToolMock).toHaveBeenCalled())
			expect(postMessageToWebview).toHaveBeenCalledWith({
				type: "mcpExecutionStatus",
				text: JSON.stringify({
					executionId: "987654321",
					status: "started",
					serverName: "test_server",
					toolName: "test_tool",
				}),
			})
			expect([...mockTask.mcpExecutionAbortControllers!.keys()]).toEqual(["987654321"])

			mockTask.mcpExecutionAbortControllers!.get("987654321")!.abort()
			await run
		})

		it("keys the execution by the approval row's ts when queued feedback was said after it", async () => {
			const { callToolMock } = setupHangingCallTool()
			mockAskApproval.mockImplementation(async () => {
				mockTask.clineMessages = [
					{ type: "ask", ask: "use_mcp_server", ts: 111, text: "{}" },
					{ type: "say", say: "user_feedback", ts: 222, text: "queued" },
				]
				mockTask.lastMessageTs = 222
				return true
			})

			const run = useMcpToolTool.handle(mockTask as Task, block, {
				askApproval: mockAskApproval,
				handleError: mockHandleError,
				pushToolResult: mockPushToolResult,
				toolCallId: "test-tool-call-id",
			})

			await vi.waitFor(() => expect(callToolMock).toHaveBeenCalled())
			expect([...mockTask.mcpExecutionAbortControllers!.keys()]).toEqual(["111"])

			mockTask.mcpExecutionAbortControllers!.get("111")!.abort()
			await run
		})

		const callbacks = () => ({
			askApproval: mockAskApproval,
			handleError: mockHandleError,
			pushToolResult: mockPushToolResult,
			toolCallId: "test-tool-call-id",
		})

		it("cancel with reason aborts the call, tells the model why, and rejects the tool", async () => {
			const { callToolMock } = setupHangingCallTool()

			const run = useMcpToolTool.handle(mockTask as Task, block, callbacks())
			await vi.waitFor(() => expect(callToolMock).toHaveBeenCalled())

			expect(mockTask.reasonCancellableExecutions!.get("123456789")!("wrong server")).toBe(true)
			await run

			expect(mockTask.reasonCancellableExecutions!.size).toBe(0)
			expect(mockTask.say).toHaveBeenCalledWith("user_feedback", "wrong server")
			expect(mockPushToolResult).toHaveBeenCalledWith(
				"Cancelled (wrong server): The user aborted this MCP tool call before it completed.",
			)
			expect(mockTask.didRejectTool).toBe(true)
		})

		it("cancel with reason reports the reason even when the result settled in the same tick", async () => {
			const { callToolMock } = setupHangingCallTool()
			callToolMock.mockImplementationOnce(() => {
				expect(mockTask.reasonCancellableExecutions!.get("123456789")!("too slow")).toBe(true)
				return Promise.resolve({ content: [{ type: "text", text: "late result" }] })
			})

			await useMcpToolTool.handle(mockTask as Task, block, callbacks())

			expect(mockPushToolResult).toHaveBeenCalledTimes(1)
			expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining("Cancelled (too slow)"))
		})

		it("offers no canceller once the call has finished", async () => {
			const { callToolMock } = setupHangingCallTool()
			callToolMock.mockResolvedValueOnce({ content: [{ type: "text", text: "done" }] })

			await useMcpToolTool.handle(mockTask as Task, block, callbacks())

			expect(mockTask.reasonCancellableExecutions!.size).toBe(0)
			expect(mockPushToolResult).toHaveBeenCalledWith("Tool result: done")
			expect(mockTask.didRejectTool).toBeUndefined()
		})

		it("moves a running call to the background and reports its result when it finishes", async () => {
			const { callToolMock } = setupHangingCallTool()
			let resolveCall!: (value: unknown) => void
			callToolMock.mockImplementationOnce(() => new Promise((resolve) => (resolveCall = resolve)))

			const run = useMcpToolTool.handle(mockTask as Task, block, callbacks())
			await vi.waitFor(() => expect(mockTask.backgroundableExecutions!.has("123456789")).toBe(true))

			expect(mockTask.backgroundableExecutions!.get("123456789")!()).toBe(true)
			await run

			expect(mockPushToolResult).toHaveBeenCalledWith(
				expect.stringContaining(
					"moved this MCP tool call `test_server/test_tool` to the background (job ID: bg-1)",
				),
			)
			expect(mockTask.backgroundableExecutions!.size).toBe(0)
			expect(mockTask.backgroundJobs!.list()).toMatchObject([{ title: "test_server/test_tool", arguments: "{}" }])
			// The chat row can still abort it.
			expect(mockTask.mcpExecutionAbortControllers!.has("123456789")).toBe(true)

			resolveCall({ content: [{ type: "text", text: "late result" }] })
			await vi.waitFor(() => expect(mockTask.backgroundJobs!.list()).toEqual([]))

			expect(mockTask.backgroundJobs!.takeUndelivered()).toMatchObject([
				{ text: "late result", images: [], cancelled: false },
			])
			expect(mockTask.mcpExecutionAbortControllers!.size).toBe(0)
			expect(mockTask.say).not.toHaveBeenCalledWith("mcp_server_response", expect.anything(), expect.anything())
		})

		it("reports a cancelled background call", async () => {
			setupHangingCallTool()

			const run = useMcpToolTool.handle(mockTask as Task, block, callbacks())
			await vi.waitFor(() => expect(mockTask.backgroundableExecutions!.has("123456789")).toBe(true))
			mockTask.backgroundableExecutions!.get("123456789")!()
			await run

			expect(mockTask.backgroundJobs!.cancel("bg-1")).toBe(true)
			await vi.waitFor(() => expect(mockTask.backgroundJobs!.list()).toEqual([]))

			expect(mockTask.backgroundJobs!.takeUndelivered()).toMatchObject([
				{ text: "The MCP tool call failed: Aborted by user", cancelled: true },
			])
		})

		it("cannot move a call to the background once it finished", async () => {
			const { callToolMock } = setupHangingCallTool()
			let background: (() => boolean) | undefined
			callToolMock.mockImplementationOnce(async () => {
				background = mockTask.backgroundableExecutions!.get("123456789")
				return { content: [{ type: "text", text: "done" }] }
			})

			await useMcpToolTool.handle(mockTask as Task, block, callbacks())

			expect(background?.()).toBe(false)
			expect(mockPushToolResult).toHaveBeenCalledWith("Tool result: done")
			expect(mockTask.backgroundJobs!.list()).toEqual([])
		})

		describe("when the model asks to run in the background", () => {
			const backgroundBlock = (args: Record<string, unknown>): ToolUse<"use_mcp_tool"> => ({
				...block,
				params: { ...block.params, arguments: JSON.stringify(args) },
				nativeArgs: { server_name: "test_server", tool_name: "test_tool", arguments: args },
			})

			it("starts the call in the background and hides the argument from the server and the user", async () => {
				const { callToolMock } = setupHangingCallTool()

				await useMcpToolTool.handle(
					mockTask as Task,
					backgroundBlock({ q: 1, zoo_run_in_background: true }),
					callbacks(),
				)

				expect(callToolMock).toHaveBeenCalledWith(
					"test_server",
					"test_tool",
					{ q: 1 },
					undefined,
					expect.any(AbortSignal),
				)
				expect(mockAskApproval).toHaveBeenCalledWith("use_mcp_server", expect.stringContaining('"{\\"q\\":1}"'))
				expect(mockPushToolResult).toHaveBeenCalledWith(
					expect.stringContaining("runs in the background, as you asked (job ID: bg-1)"),
				)
				expect(mockTask.backgroundJobs!.list()).toMatchObject([
					{ startedBy: "model", arguments: '{\n  "q": 1\n}' },
				])
			})

			it("passes the argument on when the tool itself declares it", async () => {
				const { callToolMock } = setupHangingCallTool()
				callToolMock.mockResolvedValueOnce({ content: [{ type: "text", text: "done" }] })
				const hub = mockProviderRef.deref().getMcpHub()
				hub.getAllServers.mockReturnValue([
					{
						name: "test_server",
						tools: [
							{
								name: "test_tool",
								inputSchema: {
									type: "object",
									properties: { zoo_run_in_background: { type: "boolean" } },
								},
							},
						],
					},
				])
				mockProviderRef.deref.mockReturnValue({ ...mockProviderRef.deref(), getMcpHub: () => hub })

				await useMcpToolTool.handle(
					mockTask as Task,
					backgroundBlock({ zoo_run_in_background: true }),
					callbacks(),
				)

				expect(callToolMock).toHaveBeenCalledWith(
					"test_server",
					"test_tool",
					{ zoo_run_in_background: true },
					undefined,
					expect.any(AbortSignal),
				)
				expect(mockPushToolResult).toHaveBeenCalledWith("Tool result: done")
				expect(mockTask.backgroundJobs!.list()).toEqual([])
			})
		})

		it("still routes non-abort failures to handleError and unregisters the controller", async () => {
			const { callToolMock } = setupHangingCallTool()
			callToolMock.mockRejectedValueOnce(new Error("boom"))

			await useMcpToolTool.handle(mockTask as Task, block, {
				askApproval: mockAskApproval,
				handleError: mockHandleError,
				pushToolResult: mockPushToolResult,
				toolCallId: "test-tool-call-id",
			})

			expect(mockHandleError).toHaveBeenCalledWith("executing MCP tool", expect.any(Error))
			expect(mockTask.mcpExecutionAbortControllers!.size).toBe(0)
		})
	})
})

describe("takeRunInBackgroundArgument", () => {
	it.each([
		["true", { a: 1, zoo_run_in_background: true }, { a: 1 }, true],
		["the string true", { zoo_run_in_background: "true" }, {}, true],
		["false", { a: 1, zoo_run_in_background: false }, { a: 1 }, false],
		["absent", { a: 1 }, { a: 1 }, false],
	])("handles a flag that is %s", (_name, args, rest, runInBackground) => {
		expect(takeRunInBackgroundArgument(args, { properties: { a: {} } })).toEqual({ args: rest, runInBackground })
	})

	it("leaves no arguments alone", () => {
		expect(takeRunInBackgroundArgument(undefined, undefined)).toEqual({ args: undefined, runInBackground: false })
	})
})
