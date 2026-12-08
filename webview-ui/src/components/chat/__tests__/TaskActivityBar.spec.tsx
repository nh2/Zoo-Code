// cd webview-ui && npx vitest run src/components/chat/__tests__/TaskActivityBar.spec.tsx

import type { McpServer, TaskActivity } from "@roo-code/types"

import { render, screen, fireEvent, act } from "@src/utils/test-utils"

import { TaskActivityBar, findChatRowIndexForExecution, formatElapsed, formatTokenCount } from "../TaskActivityBar"
import { BackgroundJobResultRow } from "../BackgroundJobResultRow"
import { BackgroundButton } from "../BackgroundButton"
import { resetTaskActivityForTests } from "../hooks/useTaskActivity"
import { vscode } from "../../../utils/vscode"

vi.mock("../../../utils/vscode", () => ({
	vscode: { postMessage: vi.fn() },
}))

vi.mock("../../common/CodeBlock", () => ({
	default: ({ source, language, languages }: { source: string; language: string; languages?: string[] }) => (
		<pre data-testid="code-block" data-language={language} data-languages={languages?.join(",")}>
			{source}
		</pre>
	),
}))

const mcpServers: McpServer[] = []
vi.mock("@src/context/ExtensionStateContext", () => ({
	useExtensionState: () => ({ mcpServers }),
}))

const postActivity = (activity: TaskActivity) =>
	act(() => {
		window.dispatchEvent(new MessageEvent("message", { data: { type: "taskActivity", taskActivity: activity } }))
	})

const idle: TaskActivity = { taskId: "task-1", backgroundJobs: [], waitingForBackground: false }

describe("TaskActivityBar", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		resetTaskActivityForTests()
	})

	it("shows nothing while the task is idle", () => {
		render(<TaskActivityBar taskId="task-1" />)
		postActivity(idle)
		expect(screen.queryByTestId("task-activity-bar")).toBeNull()
	})

	it("shows the request phase and the output token count, and stops the response", () => {
		render(<TaskActivityBar taskId="task-1" />)
		postActivity({
			...idle,
			request: {
				startedAt: Date.now(),
				phase: "tool_call",
				toolName: "write_to_file",
				outputTokens: 1234,
				outputTokensEstimated: true,
			},
		})

		expect(screen.getByTestId("task-activity-request")).toHaveTextContent("chat:taskActivity.phase.toolCallNamed")
		expect(screen.getByTestId("task-activity-tokens")).toHaveTextContent("chat:taskActivity.tokens")

		fireEvent.click(screen.getByTestId("task-activity-stop"))
		expect(vscode.postMessage).toHaveBeenCalledWith({ type: "interruptResponse" })
	})

	it("shows slowly stepping dots instead of a spinner", () => {
		vi.useFakeTimers()
		try {
			render(<TaskActivityBar taskId="task-1" />)
			postActivity({
				...idle,
				request: { startedAt: Date.now(), phase: "waiting", outputTokens: 0, outputTokensEstimated: true },
			})
			expect(screen.getByTestId("task-activity-dots")).toHaveTextContent(/^\.$/)
			expect(screen.getByTestId("task-activity-request").querySelector(".animate-spin")).toBeNull()

			act(() => vi.advanceTimersByTime(1000))
			expect(screen.getByTestId("task-activity-dots")).toHaveTextContent(/^\.\.$/)
			act(() => vi.advanceTimersByTime(1000))
			expect(screen.getByTestId("task-activity-dots")).toHaveTextContent(/^\.\.\.$/)
			act(() => vi.advanceTimersByTime(1000))
			expect(screen.getByTestId("task-activity-dots")).toHaveTextContent(/^\.$/)
		} finally {
			vi.useRealTimers()
		}
	})

	it.each([
		["after the bar was idle for a while", 0, 5000],
		["when the extension host clock runs ahead", 5000, 0],
	])("shows a request that starts %s", (_case, startOffsetMs, idleMs) => {
		vi.useFakeTimers()
		try {
			render(<TaskActivityBar taskId="task-1" />)
			postActivity(idle)
			act(() => vi.advanceTimersByTime(idleMs))
			postActivity({
				...idle,
				request: {
					startedAt: Date.now() + startOffsetMs,
					phase: "waiting",
					outputTokens: 0,
					outputTokensEstimated: true,
				},
			})
			expect(screen.getByTestId("task-activity-dots")).toHaveTextContent(/^\.$/)
			expect(screen.getByTestId("task-activity-request")).toHaveTextContent("0s")
		} finally {
			vi.useRealTimers()
		}
	})

	it("hides the token count before the first token", () => {
		render(<TaskActivityBar taskId="task-1" />)
		postActivity({
			...idle,
			request: { startedAt: Date.now(), phase: "waiting", outputTokens: 0, outputTokensEstimated: true },
		})

		expect(screen.getByTestId("task-activity-request")).toHaveTextContent("chat:taskActivity.phase.waiting")
		expect(screen.queryByTestId("task-activity-tokens")).toBeNull()
	})

	it("ignores the activity of another task", () => {
		render(<TaskActivityBar taskId="task-1" />)
		postActivity({ ...idle, taskId: "task-2", waitingForBackground: true })
		expect(screen.queryByTestId("task-activity-bar")).toBeNull()
	})

	it("lists background jobs, cancels one, and says what it waits for", () => {
		render(<TaskActivityBar taskId="task-1" />)
		postActivity({
			...idle,
			waitingForBackground: true,
			backgroundJobs: [
				{ id: "bg-1", kind: "command", title: "npm test", executionId: "e1", startedAt: Date.now() },
			],
		})

		expect(screen.getByTestId("task-activity-waiting")).toHaveTextContent(
			"chat:taskActivity.waitingForJobOrMessage",
		)
		expect(screen.getByTestId("task-activity-job")).toHaveTextContent("npm test")

		fireEvent.click(screen.getByLabelText("chat:commandExecution.abort"))
		expect(vscode.postMessage).toHaveBeenCalledWith({ type: "cancelBackgroundJob", backgroundJobId: "bg-1" })
	})

	it("cancels a background job with a reason for the model", () => {
		render(<TaskActivityBar taskId="task-1" />)
		postActivity({
			...idle,
			backgroundJobs: [
				{ id: "bg-1", kind: "mcp", title: "srv/tool", executionId: "1700", startedAt: Date.now() },
			],
		})

		fireEvent.click(screen.getByTestId("cancel-with-reason-menu"))
		fireEvent.click(screen.getByText("chat:cancelWithReason.menuItem"))
		fireEvent.change(screen.getByTestId("cancel-with-reason-input"), { target: { value: "wrong server" } })
		fireEvent.click(screen.getByTestId("cancel-with-reason-submit"))

		expect(vscode.postMessage).toHaveBeenCalledWith({
			type: "cancelExecutionWithReason",
			executionId: "1700",
			text: "wrong server",
		})
	})

	it.each([
		[
			"command",
			{ kind: "command" as const, title: "npm test", cwd: "/repo" },
			["npm test", "shell"],
			"chat:taskActivity.workingDirectory",
		],
		[
			"MCP call",
			{ kind: "mcp" as const, title: "srv/tool", arguments: '{\n  "q": 1\n}' },
			["q: 1", "yaml"],
			"srv/tool",
		],
	])("shows the details of a %s on demand", (_name, fields, [source, language], extraText) => {
		render(<TaskActivityBar taskId="task-1" />)
		postActivity({
			...idle,
			backgroundJobs: [{ id: "bg-1", executionId: "e1", startedAt: Date.now(), ...fields }],
		})
		expect(screen.queryByTestId("task-activity-job-details")).toBeNull()

		fireEvent.click(screen.getByTestId("task-activity-job-toggle"))

		const details = screen.getByTestId("task-activity-job-details")
		const code = screen.getByTestId("code-block")
		expect(code.textContent).toBe(source)
		expect(code).toHaveAttribute("data-language", language)
		expect(details).toHaveTextContent(extraText)
		expect(screen.getByTestId("task-activity-job-toggle")).toHaveAttribute("aria-expanded", "true")

		fireEvent.click(screen.getByTestId("task-activity-job-toggle"))
		expect(screen.queryByTestId("task-activity-job-details")).toBeNull()
	})

	it("highlights MCP arguments in the language from the tool's schema", () => {
		mcpServers.push({
			name: "srv",
			config: "{}",
			status: "connected",
			tools: [
				{
					name: "run",
					inputSchema: { properties: { script: { type: "string", contentMediaType: "text/x-python" } } },
				},
			],
		})
		render(<TaskActivityBar taskId="task-1" />)
		postActivity({
			...idle,
			backgroundJobs: [
				{
					id: "bg-1",
					kind: "mcp",
					title: "srv/run",
					serverName: "srv",
					toolName: "run",
					executionId: "e1",
					startedAt: Date.now(),
					arguments: JSON.stringify({ script: "import os\nprint(os.getcwd())\n" }),
				},
			],
		})

		fireEvent.click(screen.getByTestId("task-activity-job-toggle"))

		expect(screen.getByTestId("code-block")).toHaveAttribute("data-languages", "python")
		mcpServers.length = 0
	})

	it("scrolls the chat to the row that started the job", () => {
		const onShowInChat = vi.fn()
		render(<TaskActivityBar taskId="task-1" onShowInChat={onShowInChat} />)
		postActivity({
			...idle,
			backgroundJobs: [
				{ id: "bg-1", kind: "command", title: "make", executionId: "1700", startedAt: Date.now() },
			],
		})

		fireEvent.click(screen.getByTestId("task-activity-show-in-chat"))

		expect(onShowInChat).toHaveBeenCalledWith("1700")
	})

	it("offers no scroll button without a scroll handler", () => {
		render(<TaskActivityBar taskId="task-1" />)
		postActivity({
			...idle,
			backgroundJobs: [
				{ id: "bg-1", kind: "command", title: "make", executionId: "1700", startedAt: Date.now() },
			],
		})
		expect(screen.queryByTestId("task-activity-show-in-chat")).toBeNull()
	})

	it("waits for a message when no job runs", () => {
		render(<TaskActivityBar taskId="task-1" />)
		postActivity({ ...idle, waitingForBackground: true })
		expect(screen.getByTestId("task-activity-waiting")).toHaveTextContent("chat:taskActivity.waitingForMessage")
	})
})

describe("formatting", () => {
	it.each([
		[0, "0"],
		[999, "999"],
		[1234, "1.2k"],
		[12_345, "12k"],
	])("formats %i tokens as %s", (count, text) => {
		expect(formatTokenCount(count)).toBe(text)
	})

	it.each([
		[0, "0s"],
		[61_000, "1m 1s"],
		[3_720_000, "1h 2m"],
	])("formats %i ms as %s", (ms, text) => {
		expect(formatElapsed(ms)).toBe(text)
	})
})

describe("findChatRowIndexForExecution", () => {
	const rows = [{ ts: 100 }, { ts: 200 }, { ts: 300 }]

	it.each([
		["200", 1],
		["250", 1],
		["999", 2],
		["50", -1],
		["not-a-ts", -1],
	])("finds the row for execution %s at index %i", (executionId, index) => {
		expect(findChatRowIndexForExecution(rows, executionId)).toBe(index)
	})
})

describe("BackgroundButton", () => {
	it("asks to move the execution to the background once", () => {
		render(<BackgroundButton executionId="exec-7" />)
		const button = screen.getByTestId("background-execution-button")

		fireEvent.click(button)
		fireEvent.click(button)

		expect(vscode.postMessage).toHaveBeenCalledTimes(1)
		expect(vscode.postMessage).toHaveBeenCalledWith({ type: "backgroundExecution", executionId: "exec-7" })
	})
})

describe("BackgroundJobResultRow", () => {
	it("shows the job and its output on demand", () => {
		render(
			<BackgroundJobResultRow
				text={JSON.stringify({
					id: "bg-1",
					kind: "command",
					title: "make",
					executionId: "e1",
					output: "built",
				})}
			/>,
		)

		expect(screen.getByText("chat:taskActivity.result.command")).toBeInTheDocument()
		expect(screen.getByText("make")).toBeInTheDocument()
		expect(screen.queryByText("built")).toBeNull()
		fireEvent.click(screen.getByRole("button"))
		expect(screen.getByTestId("background-job-result")).toHaveTextContent("built")
	})

	it("shows the reason the user cancelled the job with", () => {
		render(
			<BackgroundJobResultRow
				text={JSON.stringify({
					id: "bg-1",
					kind: "mcp",
					title: "srv/tool",
					executionId: "e1",
					output: "aborted",
					cancelled: true,
					cancelReason: "wrong server",
				})}
			/>,
		)

		expect(screen.getByText("chat:taskActivity.result.cancelled")).toBeInTheDocument()
		expect(screen.getByTestId("background-job-reason")).toHaveTextContent("chat:taskActivity.result.reason")
	})

	it.each([
		["the model stopped it", { stoppedByModel: true }, "chat:taskActivity.result.stopped"],
		[
			"the user gave a reason, also after the model stopped it",
			{ stoppedByModel: true, cancelReason: "x" },
			"chat:taskActivity.result.cancelled",
		],
	])("names who ended the job when %s", (_name, fields, titleKey) => {
		render(
			<BackgroundJobResultRow
				text={JSON.stringify({
					id: "bg-1",
					kind: "command",
					title: "make",
					executionId: "e1",
					output: "",
					cancelled: true,
					...fields,
				})}
			/>,
		)

		expect(screen.getByText(titleKey)).toBeInTheDocument()
	})

	it("renders nothing for malformed text", () => {
		const { container } = render(<BackgroundJobResultRow text="not json" />)
		expect(container).toBeEmptyDOMElement()
	})
})
