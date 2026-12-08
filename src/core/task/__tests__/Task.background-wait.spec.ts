// cd src && npx vitest run core/task/__tests__/Task.background-wait.spec.ts
//
// The wait the user starts by stopping a response or moving a call to the background:
// the loop holds its next request until a background job finishes or the user writes.
// Drives the real request loop; the provider stream is stubbed at attemptApiRequest.

import * as fsp from "fs/promises"
import * as os from "os"
import * as path from "path"

import * as vscode from "vscode"
import type { Anthropic } from "@anthropic-ai/sdk"

import { providerIdentifiers, type GlobalState, type ModelInfo, type ProviderSettings } from "@roo-code/types"
import { TelemetryService } from "@roo-code/telemetry"

import { Task } from "../Task"
import { ClineProvider } from "../../webview/ClineProvider"
import { WebviewFocusTracker } from "../../webview/WebviewFocusTracker"
import { ContextProxy } from "../../config/ContextProxy"
import { asyncStreamFrom } from "../../../test-utils/stream"
import { getEnvironmentDetails } from "../../environment/getEnvironmentDetails"
import type { ApiStreamChunk } from "../../../api/transform/stream"

vi.mock("delay", () => ({
	__esModule: true,
	default: vi.fn().mockResolvedValue(undefined),
}))

vi.mock("execa", () => ({
	execa: vi.fn(),
}))

// Task tests do not exercise indexing; keep workspace resolution and its cache out of this suite.
vi.mock("../../../services/code-index/code-index-manager-registry", () => ({
	CodeIndexManagerRegistry: {
		getOrCreate: vi.fn().mockReturnValue(undefined),
		getAllInstances: vi.fn().mockReturnValue([]),
		disposeAll: vi.fn(),
	},
}))

vi.mock("vscode", () => {
	const mockDisposable = { dispose: vi.fn() }
	const mockEventEmitter = { event: vi.fn(), fire: vi.fn() }
	const mockTextDocument = { uri: { fsPath: "/mock/workspace/path/file.ts" } }
	const mockTextEditor = { document: mockTextDocument }
	const mockTab = { input: { uri: { fsPath: "/mock/workspace/path/file.ts" } } }
	const mockTabGroup = { tabs: [mockTab] }

	return {
		TabInputTextDiff: vi.fn(),
		CodeActionKind: {
			QuickFix: { value: "quickfix" },
			RefactorRewrite: { value: "refactor.rewrite" },
		},
		window: {
			createTextEditorDecorationType: vi.fn().mockReturnValue({ dispose: vi.fn() }),
			visibleTextEditors: [mockTextEditor],
			tabGroups: {
				all: [mockTabGroup],
				close: vi.fn(),
				onDidChangeTabs: vi.fn(() => ({ dispose: vi.fn() })),
			},
			showErrorMessage: vi.fn(),
		},
		workspace: {
			workspaceFolders: [
				{
					uri: { fsPath: "/mock/workspace/path" },
					name: "mock-workspace",
					index: 0,
				},
			],
			createFileSystemWatcher: vi.fn(() => ({
				onDidCreate: vi.fn(() => mockDisposable),
				onDidDelete: vi.fn(() => mockDisposable),
				onDidChange: vi.fn(() => mockDisposable),
				dispose: vi.fn(),
			})),
			fs: {
				stat: vi.fn().mockResolvedValue({ type: 1 }),
			},
			onDidSaveTextDocument: vi.fn(() => mockDisposable),
			getConfiguration: vi.fn(() => ({ get: (_key: string, defaultValue: unknown) => defaultValue })),
		},
		env: {
			uriScheme: "vscode",
			language: "en",
		},
		EventEmitter: vi.fn().mockImplementation(function () {
			return mockEventEmitter
		}),
		Disposable: {
			from: vi.fn(),
		},
		TabInputText: vi.fn(),
	}
})

vi.mock("../../mentions", () => ({
	parseMentions: vi.fn().mockImplementation((text: string) => {
		return Promise.resolve({ text: `processed: ${text}`, mode: undefined, contentBlocks: [] })
	}),
	openMention: vi.fn(),
	getLatestTerminalOutput: vi.fn(),
}))

vi.mock("../../../integrations/misc/extract-text", () => ({
	extractTextFromFile: vi.fn().mockResolvedValue("Mock file content"),
}))

vi.mock("../../environment/getEnvironmentDetails", () => ({
	getEnvironmentDetails: vi.fn().mockResolvedValue(""),
}))

vi.mock("../../ignore/RooIgnoreController")

type TaskLoopProbe = {
	addToApiConversationHistory: (message: Anthropic.MessageParam, reasoning?: string) => Promise<void>
	safeEnsureModelFetched: () => Promise<ModelInfo>
	presentAssistantMessageSafe: () => void
}

// Private members the loop drives; the double provides only these.
const probe = (task: Task): TaskLoopProbe => task as unknown as TaskLoopProbe

type ProviderState = Awaited<ReturnType<ClineProvider["getState"]>>

const stubModelInfo: ModelInfo = {
	contextWindow: 200_000,
	maxTokens: 8_192,
	supportsPromptCache: true,
}

function textOf(message: Anthropic.MessageParam | undefined): string {
	if (!message) {
		return ""
	}
	if (typeof message.content === "string") {
		return message.content
	}
	return message.content.map((block) => (block.type === "text" ? block.text : "")).join("\n")
}

describe("waiting for background jobs or the user", () => {
	let tempRoot: string
	let mockProvider: ClineProvider
	let mockApiConfig: ProviderSettings
	let mockOutputChannel: vscode.OutputChannel
	let mockExtensionContext: vscode.ExtensionContext
	let baseProviderState: ProviderState

	const providerStateWith = (overrides: Partial<ProviderState> = {}): ProviderState => ({
		...baseProviderState,
		mcpEnabled: false,
		...overrides,
	})

	beforeEach(async () => {
		vi.mocked(getEnvironmentDetails).mockResolvedValue("")
		if (!TelemetryService.hasInstance()) {
			TelemetryService.createInstance([])
		}

		tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "background-wait-"))

		mockExtensionContext = {
			globalState: {
				get: vi.fn().mockImplementation((_key: keyof GlobalState) => undefined),
				update: vi.fn().mockImplementation((_key, _value) => Promise.resolve()),
				keys: vi.fn().mockReturnValue([]),
			},
			globalStorageUri: { fsPath: tempRoot },
			workspaceState: {
				get: vi.fn().mockImplementation((_key) => undefined),
				update: vi.fn().mockImplementation((_key, _value) => Promise.resolve()),
				keys: vi.fn().mockReturnValue([]),
			},
			secrets: {
				get: vi.fn().mockImplementation((_key) => Promise.resolve(undefined)),
				store: vi.fn().mockImplementation((_key, _value) => Promise.resolve()),
				delete: vi.fn().mockImplementation((_key) => Promise.resolve()),
			},
			extensionUri: { fsPath: path.join(tempRoot, "extension") },
			extension: {
				packageJSON: {
					version: "1.0.0",
				},
			},
		} as unknown as vscode.ExtensionContext

		mockOutputChannel = {
			name: "test-output",
			appendLine: vi.fn(),
			append: vi.fn(),
			replace: vi.fn(),
			clear: vi.fn(),
			show: vi.fn(),
			hide: vi.fn(),
			dispose: vi.fn(),
		} as unknown as vscode.OutputChannel

		// The provider double overrides every webview and history method the loop
		// touches; no real webview exists in vitest.
		mockProvider = new ClineProvider(
			mockExtensionContext,
			mockOutputChannel,
			"sidebar",
			new ContextProxy(mockExtensionContext),
			new WebviewFocusTracker(),
		) as unknown as ClineProvider
		const providerDouble = mockProvider as unknown as Record<string, unknown>
		providerDouble.postMessageToWebview = vi.fn().mockResolvedValue(undefined)
		providerDouble.postStateToWebview = vi.fn().mockResolvedValue(undefined)
		providerDouble.postStateToWebviewWithoutTaskHistory = vi.fn().mockResolvedValue(undefined)
		providerDouble.postStateToWebviewThrottled = vi.fn().mockResolvedValue(undefined)
		providerDouble.flushPostStateToWebviewThrottled = vi.fn().mockResolvedValue(undefined)
		providerDouble.updateTaskHistory = vi.fn().mockResolvedValue(undefined)
		providerDouble.log = vi.fn()
		providerDouble.getTaskWithId = vi.fn()

		baseProviderState = providerStateWith(await mockProvider.getState())

		mockApiConfig = {
			apiProvider: providerIdentifiers.anthropic,
			apiModelId: "claude-3-5-sonnet-20241022",
			apiKey: "test-api-key",
		}
	})

	afterEach(async () => {
		await fsp.rm(tempRoot, { recursive: true, force: true })
	})

	async function createTask(): Promise<Task> {
		vi.spyOn(mockProvider, "getState").mockResolvedValue(
			providerStateWith({ autoApprovalEnabled: false, requestDelaySeconds: 0 }),
		)
		const task = new Task({
			provider: mockProvider,
			apiConfiguration: mockApiConfig,
			task: "background wait",
			startTask: false,
		})
		vi.spyOn(task.diffViewProvider, "reset").mockResolvedValue(undefined)
		vi.spyOn(probe(task), "presentAssistantMessageSafe").mockImplementation(() => {
			task.userMessageContentReady = true
		})
		vi.spyOn(probe(task), "safeEnsureModelFetched").mockResolvedValue(stubModelInfo)
		await probe(task).addToApiConversationHistory({ role: "user", content: [{ type: "text", text: "start" }] })
		return task
	}

	/** The next request records what it would send, then ends the loop. */
	function stopAtNextRequest(task: Task, spy: ReturnType<typeof vi.spyOn>) {
		const sent: string[] = []
		spy.mockImplementation(() => {
			sent.push(textOf(task.apiConversationHistory.at(-1)))
			throw new Error("stop at the next request")
		})
		return sent
	}

	const isWaiting = (task: Task) =>
		task.clineMessages.at(-1)?.ask === "resume_task" && task.getTaskActivity().waitingForBackground

	it("stops a streaming response, waits for the user, and sends their message", async () => {
		const task = await createTask()
		const spy = vi.spyOn(task, "attemptApiRequest")
		spy.mockImplementationOnce(() =>
			(async function* () {
				yield { type: "text", text: "Let me think about" } as ApiStreamChunk
				await new Promise(() => {})
			})(),
		)
		const sent = stopAtNextRequest(task, spy)

		const run = task.recursivelyMakeClineRequests([{ type: "text", text: "go" }])
		await vi.waitFor(() => expect(task.getTaskActivity().request?.phase).toBe("writing"))
		expect(task.getTaskActivity().request?.outputTokens).toBeGreaterThan(0)

		expect(task.interruptResponse()).toBe(true)
		expect(task.interruptResponse()).toBe(false)
		await vi.waitFor(() => expect(isWaiting(task)).toBe(true))
		expect(task.getTaskActivity().request).toBeUndefined()
		expect(textOf(task.apiConversationHistory.at(-1))).toBe(
			"Let me think about\n\n[Response interrupted by the user]",
		)
		const apiReq = [...task.clineMessages].reverse().find((m) => m.say === "api_req_started")
		expect(JSON.parse(apiReq?.text ?? "{}").cancelReason).toBe("user_cancelled")

		task.handleWebviewAskResponse("messageResponse", "try the other file")
		await run

		expect(sent).toHaveLength(1)
		expect(sent[0]).toContain("<user_message>\ntry the other file\n</user_message>")
		expect(sent[0]).not.toContain("You did not use a tool")
		expect(task.clineMessages.some((m) => m.say === "user_feedback" && m.text === "try the other file")).toBe(true)
	})

	/** A request that never sends a chunk, like a model that is still working on its first token. */
	const silentStream = () =>
		(async function* (): AsyncGenerator<ApiStreamChunk> {
			await new Promise(() => {})
			yield* []
		})()

	it("stops a response before its first chunk and then sends the user's next message", async () => {
		const task = await createTask()
		const spy = vi.spyOn(task, "attemptApiRequest")
		spy.mockImplementationOnce(silentStream)
		const sent = stopAtNextRequest(task, spy)

		const run = task.recursivelyMakeClineRequests([{ type: "text", text: "go" }])
		await vi.waitFor(() => expect(task.getTaskActivity().request?.phase).toBe("waiting"))

		expect(task.interruptResponse()).toBe(true)
		await vi.waitFor(() => expect(isWaiting(task)).toBe(true), { timeout: 2_000 })

		task.handleWebviewAskResponse("messageResponse", "do it differently")
		await run

		expect(sent).toHaveLength(1)
		expect(sent[0]).toContain("do it differently")
	})

	it("sends an edited message the user submits while the task waits after a stop", async () => {
		const task = await createTask()
		const spy = vi.spyOn(task, "attemptApiRequest")
		spy.mockImplementationOnce(silentStream)
		const sent = stopAtNextRequest(task, spy)

		const run = task.recursivelyMakeClineRequests([{ type: "text", text: "go" }])
		await vi.waitFor(() => expect(task.getTaskActivity().request?.phase).toBe("waiting"))
		task.interruptResponse()
		await vi.waitFor(() => expect(isWaiting(task)).toBe(true), { timeout: 2_000 })

		// The edit path rewinds the chat and then submits the new text this way.
		await task.submitUserMessage("edited request")
		await run

		expect(sent[0]).toContain("edited request")
		expect(task.clineMessages.some((m) => m.say === "user_feedback" && m.text === "edited request")).toBe(true)
	})

	it("keeps the request row marked as cancelled after the usage report", async () => {
		const task = await createTask()
		const spy = vi.spyOn(task, "attemptApiRequest")
		spy.mockImplementationOnce(() =>
			(async function* (): AsyncGenerator<ApiStreamChunk> {
				yield { type: "usage", inputTokens: 100, outputTokens: 5 }
				yield { type: "text", text: "partial" }
				await new Promise(() => {})
			})(),
		)
		stopAtNextRequest(task, spy)

		const run = task.recursivelyMakeClineRequests([{ type: "text", text: "go" }])
		await vi.waitFor(() => expect(task.getTaskActivity().request?.phase).toBe("writing"))
		task.interruptResponse()
		await vi.waitFor(() => expect(isWaiting(task)).toBe(true), { timeout: 2_000 })
		// Let the detached usage report run.
		await new Promise((resolve) => setTimeout(resolve, 50))

		const apiReq = [...task.clineMessages].reverse().find((m) => m.say === "api_req_started")
		expect(JSON.parse(apiReq?.text ?? "{}")).toMatchObject({ cancelReason: "user_cancelled", tokensIn: 100 })

		task.handleWebviewAskResponse("yesButtonClicked")
		await run
	})

	it("does not stop when no response is in progress", async () => {
		const task = await createTask()
		expect(task.interruptResponse()).toBe(false)
	})

	it("wakes up when a background job finishes and sends its result", async () => {
		const task = await createTask()
		const spy = vi.spyOn(task, "attemptApiRequest")
		spy.mockImplementationOnce(() => {
			task.backgroundableExecutions.set("exec-1", () => {
				task.backgroundJobs.start({
					kind: "command",
					title: "npm run build",
					executionId: "exec-1",
					cancel: vi.fn(),
				})
				return true
			})
			expect(task.backgroundExecution("exec-1")).toBe(true)
			return asyncStreamFrom<ApiStreamChunk>([{ type: "text", text: "waiting for the build" }])
		})
		const sent = stopAtNextRequest(task, spy)

		const run = task.recursivelyMakeClineRequests([{ type: "text", text: "go" }])
		await vi.waitFor(() => expect(isWaiting(task)).toBe(true))
		expect(task.getTaskActivity().backgroundJobs).toMatchObject([{ id: "bg-1", title: "npm run build" }])

		task.backgroundJobs.complete("bg-1", { text: "build ok" })
		await run

		expect(sent[0]).toContain('<background_job_result id="bg-1">')
		expect(sent[0]).toContain("build ok")
		const row = task.clineMessages.find((m) => m.say === "background_job_result")
		expect(JSON.parse(row?.text ?? "{}")).toMatchObject({ id: "bg-1", output: "build ok", executionId: "exec-1" })
	})

	it("does not wait when the job finished before the turn ended", async () => {
		const task = await createTask()
		const spy = vi.spyOn(task, "attemptApiRequest")
		spy.mockImplementationOnce(() => {
			task.backgroundableExecutions.set("exec-1", () => {
				task.backgroundJobs.start({ kind: "mcp", title: "srv/tool", executionId: "exec-1", cancel: vi.fn() })
				return true
			})
			task.backgroundExecution("exec-1")
			task.backgroundJobs.complete("bg-1", { text: "fast result" })
			return asyncStreamFrom<ApiStreamChunk>([{ type: "text", text: "ok" }])
		})
		const sent = stopAtNextRequest(task, spy)

		await task.recursivelyMakeClineRequests([{ type: "text", text: "go" }])

		expect(task.clineMessages.some((m) => m.ask === "resume_task")).toBe(false)
		expect(sent[0]).toContain("fast result")
	})

	it("delivers a result that finished during a turn with the next request, without a wait", async () => {
		const task = await createTask()
		const job = task.backgroundJobs.start({
			kind: "command",
			title: "sleep 1",
			executionId: "exec-1",
			cancel: vi.fn(),
		})
		task.backgroundJobs.complete(job.id, { text: "slept" })
		const spy = vi.spyOn(task, "attemptApiRequest")
		const sent = stopAtNextRequest(task, spy)

		await task.recursivelyMakeClineRequests([{ type: "text", text: "go" }])

		expect(sent[0]).toContain('<background_job_result id="bg-1">')
		expect(task.backgroundJobs.takeUndelivered()).toEqual([])
	})

	it("cancels a background job with a reason given for its chat row", async () => {
		const task = await createTask()
		const cancel = vi.fn()
		task.backgroundJobs.start({ kind: "command", title: "sleep 100", executionId: "exec-1", cancel: cancel })

		expect(task.cancelExecutionWithReason("exec-1", "wrong directory")).toBe(true)
		expect(cancel).toHaveBeenCalledOnce()
		expect(task.cancelExecutionWithReason("exec-unknown", "nothing")).toBe(false)

		task.backgroundJobs.complete("bg-1", { text: "killed", cancelled: true })
		await task.sayBackgroundJobResults(task.backgroundJobs.takeUndelivered())
		const row = task.clineMessages.find((m) => m.say === "background_job_result")
		expect(JSON.parse(row?.text ?? "{}")).toMatchObject({ cancelled: true, cancelReason: "wrong directory" })
	})

	it("prefers the foreground canceller while the call still runs in the foreground", async () => {
		const task = await createTask()
		const foreground = vi.fn(() => true)
		task.reasonCancellableExecutions.set("exec-1", foreground)
		const background = vi.fn()
		task.backgroundJobs.start({ kind: "command", title: "x", executionId: "exec-1", cancel: background })

		expect(task.cancelExecutionWithReason("exec-1", "why")).toBe(true)
		expect(foreground).toHaveBeenCalledWith("why")
		expect(background).not.toHaveBeenCalled()
	})

	describe("the wait of the background_job tool", () => {
		it("shows the wait and ends it when the user queues a message", async () => {
			const task = await createTask()
			task.backgroundJobs.start({ kind: "command", title: "make", executionId: "exec-1", cancel: vi.fn() })

			const wait = task.waitForBackgroundJob("bg-1", 60_000)
			expect(task.getTaskActivity().waitingForBackground).toBe(true)
			task.messageQueueService.addMessage("check the logs instead")

			await expect(wait).resolves.toBe("message")
			expect(task.getTaskActivity().waitingForBackground).toBe(false)
			expect(task.backgroundJobs.list()).toHaveLength(1)
		})

		it("does not wait when a message is queued already", async () => {
			const task = await createTask()
			task.backgroundJobs.start({ kind: "command", title: "make", executionId: "exec-1", cancel: vi.fn() })
			task.messageQueueService.addMessage("hi")

			await expect(task.waitForBackgroundJob("bg-1", 60_000)).resolves.toBe("message")
		})

		it("ends when the job finishes", async () => {
			const task = await createTask()
			task.backgroundJobs.start({ kind: "command", title: "make", executionId: "exec-1", cancel: vi.fn() })

			const wait = task.waitForBackgroundJob("bg-1", 60_000)
			task.backgroundJobs.complete("bg-1", { text: "built" })

			await expect(wait).resolves.toBe("finished")
			expect(task.backgroundJobs.takeUndelivered()).toMatchObject([{ text: "built" }])
		})
	})

	it("cancels running jobs when the task is disposed", async () => {
		const task = await createTask()
		const cancel = vi.fn()
		task.backgroundJobs.start({ kind: "command", title: "sleep 100", executionId: "exec-1", cancel: cancel })

		await task.dispose()

		expect(cancel).toHaveBeenCalledOnce()
	})
})
