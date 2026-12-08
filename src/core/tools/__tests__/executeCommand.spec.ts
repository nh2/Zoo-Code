//
// Tests the ExecuteCommand tool itself vs calling the tool where the tool is mocked.
//
import * as path from "path"
import * as fs from "fs/promises"
import type { Stats } from "fs"

import { ExecuteCommandOptions } from "../ExecuteCommandTool"
import { TerminalRegistry } from "../../../integrations/terminal/TerminalRegistry"
import { Terminal } from "../../../integrations/terminal/Terminal"
import { ExecaTerminal } from "../../../integrations/terminal/ExecaTerminal"
import type { ExitCodeDetails, RooTerminalCallbacks, RooTerminalProcess } from "../../../integrations/terminal/types"
const filesystemMocks = vitest.hoisted(() => ({
	access: vitest.fn(),
	stat: vitest.fn(),
}))

// ExecuteCommandTool uses the default import; this suite configures named imports.
vitest.mock("fs/promises", () => ({ ...filesystemMocks, default: filesystemMocks }))

// Mock TerminalRegistry to control terminal creation
vitest.mock("../../../integrations/terminal/TerminalRegistry")

// Mock Terminal and ExecaTerminal classes
vitest.mock("../../../integrations/terminal/Terminal")
vitest.mock("../../../integrations/terminal/ExecaTerminal")

// Import the actual executeCommand function (not mocked)
import { executeCommandInTerminal } from "../ExecuteCommandTool"
import { BackgroundJobs } from "../../task/BackgroundJobs"

// Tests for the executeCommand function
describe("executeCommand", () => {
	let mockTask: any
	let mockTerminal: any
	let mockProcess: any
	let mockProvider: any

	beforeEach(() => {
		vitest.clearAllMocks()

		// Mock filesystem checks to simulate an accessible directory.
		vitest.mocked(fs.access).mockResolvedValue(undefined)
		vitest.mocked(fs.stat).mockResolvedValue({ isDirectory: () => true } as Stats)

		// Create mock provider
		mockProvider = {
			postMessageToWebview: vitest.fn().mockResolvedValue(undefined),
			getState: vitest.fn().mockResolvedValue({
				terminalShellIntegrationDisabled: false,
			}),
		}

		// Create mock task
		mockTask = {
			cwd: "/test/project",
			taskId: "test-task-123",
			providerRef: {
				deref: vitest.fn().mockResolvedValue(mockProvider),
			},
			say: vitest.fn().mockResolvedValue(undefined),
			terminalProcesses: new Map(),
			reasonCancellableExecutions: new Map(),
			backgroundableExecutions: new Map(),
			backgroundJobs: new BackgroundJobs(),
		}

		// Create mock process that resolves immediately
		mockProcess = Promise.resolve()
		mockProcess.continue = vitest.fn()

		// Create mock terminal with getCurrentWorkingDirectory method
		mockTerminal = {
			provider: "vscode",
			id: 1,
			initialCwd: "/test/project",
			getCurrentWorkingDirectory: vitest.fn().mockReturnValue("/test/project"),
			runCommand: vitest.fn().mockReturnValue(mockProcess),
			terminal: {
				show: vitest.fn(),
			},
		}

		// Mock TerminalRegistry.getOrCreateTerminal
		;(TerminalRegistry.getOrCreateTerminal as any).mockResolvedValue(mockTerminal)
		vitest.mocked(Terminal.isActiveShellCmdExe).mockReturnValue(false)
	})

	afterEach(() => {
		vitest.useRealTimers()
		vitest.restoreAllMocks()
	})

	describe("Working Directory Behavior", () => {
		it("should use terminal.getCurrentWorkingDirectory() in the output message for completed commands", async () => {
			// Setup: Mock terminal to return a different current working directory
			const initialCwd = "/test/project"
			const currentCwd = "/test/project/subdirectory"

			mockTask.cwd = initialCwd
			mockTerminal.initialCwd = initialCwd
			mockTerminal.getCurrentWorkingDirectory.mockReturnValue(currentCwd)

			// Mock the terminal process to complete successfully
			mockTerminal.runCommand.mockImplementation((_command: string, callbacks: RooTerminalCallbacks) => {
				// Simulate command completion
				setTimeout(() => {
					void callbacks.onCompleted("Command output", mockProcess)
					callbacks.onShellExecutionComplete({ exitCode: 0 }, mockProcess)
				}, 0)
				return mockProcess
			})

			const options: ExecuteCommandOptions = {
				executionId: "test-123",
				toolCallId: "test-tool-call-id",
				command: "echo test",
				terminalShellIntegrationDisabled: false,
			}

			// Execute
			const [rejected, result] = await executeCommandInTerminal(mockTask, options)

			// Verify
			expect(rejected).toBe(false)
			expect(mockTerminal.getCurrentWorkingDirectory).toHaveBeenCalled()
			expect(result).toContain(`within working directory '${currentCwd}'`)
			expect(result).not.toContain(`within working directory '${initialCwd}'`)
		})

		it("should use terminal.getCurrentWorkingDirectory() for VSCode Terminal with shell integration", async () => {
			// Setup: Mock VSCode Terminal instance
			const vscodeTerminal = new Terminal(1, undefined, "/test/project")
			const mockVSCodeTerminal = vscodeTerminal as any

			// Mock shell integration providing different cwd
			mockVSCodeTerminal.terminal = {
				show: vitest.fn(),
				shellIntegration: {
					cwd: { fsPath: "/test/project/changed-dir" },
				},
			}
			mockVSCodeTerminal.getCurrentWorkingDirectory = vitest.fn().mockReturnValue("/test/project/changed-dir")
			mockVSCodeTerminal.runCommand = vitest
				.fn()
				.mockImplementation((_command: string, callbacks: RooTerminalCallbacks) => {
					setTimeout(() => {
						void callbacks.onCompleted("Command output", mockProcess)
						callbacks.onShellExecutionComplete({ exitCode: 0 }, mockProcess)
					}, 0)
					return mockProcess
				})
			;(TerminalRegistry.getOrCreateTerminal as any).mockResolvedValue(mockVSCodeTerminal)

			const options: ExecuteCommandOptions = {
				executionId: "test-123",
				toolCallId: "test-tool-call-id",
				command: "echo test",
				terminalShellIntegrationDisabled: false,
			}

			// Execute
			const [rejected, result] = await executeCommandInTerminal(mockTask, options)

			// Verify
			expect(rejected).toBe(false)
			expect(result).toContain("within working directory '/test/project/changed-dir'")
		})

		it("should use terminal.getCurrentWorkingDirectory() for ExecaTerminal (always returns initialCwd)", async () => {
			// Setup: Mock ExecaTerminal instance
			const execaTerminal = new ExecaTerminal(1, "/test/project")
			const mockExecaTerminal = execaTerminal as any

			// ExecaTerminal always returns initialCwd
			mockExecaTerminal.getCurrentWorkingDirectory = vitest.fn().mockReturnValue("/test/project")
			mockExecaTerminal.runCommand = vitest
				.fn()
				.mockImplementation((_command: string, callbacks: RooTerminalCallbacks) => {
					setTimeout(() => {
						void callbacks.onCompleted("Command output", mockProcess)
						callbacks.onShellExecutionComplete({ exitCode: 0 }, mockProcess)
					}, 0)
					return mockProcess
				})
			;(TerminalRegistry.getOrCreateTerminal as any).mockResolvedValue(mockExecaTerminal)

			const options: ExecuteCommandOptions = {
				executionId: "test-123",
				toolCallId: "test-tool-call-id",
				command: "echo test",
				terminalShellIntegrationDisabled: true, // Forces ExecaTerminal
			}

			// Execute
			const [rejected, result] = await executeCommandInTerminal(mockTask, options)

			// Verify
			expect(rejected).toBe(false)
			expect(mockExecaTerminal.getCurrentWorkingDirectory).toHaveBeenCalled()
			expect(result).toContain("within working directory '/test/project'")
		})
	})

	describe("Custom Working Directory", () => {
		it("should handle absolute custom cwd and use terminal.getCurrentWorkingDirectory() in output", async () => {
			const customCwd = "/custom/absolute/path"

			mockTerminal.getCurrentWorkingDirectory.mockReturnValue(customCwd)
			mockTerminal.runCommand.mockImplementation((_command: string, callbacks: RooTerminalCallbacks) => {
				setTimeout(() => {
					void callbacks.onCompleted("Command output", mockProcess)
					callbacks.onShellExecutionComplete({ exitCode: 0 }, mockProcess)
				}, 0)
				return mockProcess
			})

			const options: ExecuteCommandOptions = {
				executionId: "test-123",
				toolCallId: "test-tool-call-id",
				command: "echo test",
				customCwd,
				terminalShellIntegrationDisabled: false,
			}

			// Execute
			const [rejected, result] = await executeCommandInTerminal(mockTask, options)

			// Verify
			expect(rejected).toBe(false)
			expect(TerminalRegistry.getOrCreateTerminal).toHaveBeenCalledWith(customCwd, mockTask.taskId, "vscode")
			expect(result).toContain(`within working directory '${customCwd}'`)
		})

		it("should handle relative custom cwd and use terminal.getCurrentWorkingDirectory() in output", async () => {
			const relativeCwd = "subdirectory"
			const resolvedCwd = path.resolve(mockTask.cwd, relativeCwd)

			mockTerminal.getCurrentWorkingDirectory.mockReturnValue(resolvedCwd)
			mockTerminal.runCommand.mockImplementation((_command: string, callbacks: RooTerminalCallbacks) => {
				setTimeout(() => {
					void callbacks.onCompleted("Command output", mockProcess)
					callbacks.onShellExecutionComplete({ exitCode: 0 }, mockProcess)
				}, 0)
				return mockProcess
			})

			const options: ExecuteCommandOptions = {
				executionId: "test-123",
				toolCallId: "test-tool-call-id",
				command: "echo test",
				customCwd: relativeCwd,
				terminalShellIntegrationDisabled: false,
			}

			// Execute
			const [rejected, result] = await executeCommandInTerminal(mockTask, options)

			// Verify
			expect(rejected).toBe(false)
			expect(TerminalRegistry.getOrCreateTerminal).toHaveBeenCalledWith(resolvedCwd, mockTask.taskId, "vscode")
			expect(result).toContain(`within working directory '${resolvedCwd.toPosix()}'`)
		})

		it("should return error when custom working directory does not exist", async () => {
			const nonExistentCwd = "/non/existent/path"

			// Mock fs.access to throw error for non-existent directory
			vitest
				.mocked(fs.access)
				.mockRejectedValue(Object.assign(new Error("Directory does not exist"), { code: "ENOENT" }))

			const options: ExecuteCommandOptions = {
				executionId: "test-123",
				toolCallId: "test-tool-call-id",
				command: "echo test",
				customCwd: nonExistentCwd,
				terminalShellIntegrationDisabled: false,
			}

			// Execute
			const [rejected, result] = await executeCommandInTerminal(mockTask, options)

			// Verify
			expect(rejected).toBe(false)
			expect(result).toBe(`Working directory '${nonExistentCwd}' does not exist.`)
			expect(TerminalRegistry.getOrCreateTerminal).not.toHaveBeenCalled()
		})

		it("should return error when custom working directory is an existing file", async () => {
			const filePath = "/existing/file.txt"
			vitest.mocked(fs.stat).mockResolvedValueOnce({ isDirectory: () => false } as Stats)

			const [rejected, result] = await executeCommandInTerminal(mockTask, {
				executionId: "test-123",
				toolCallId: "test-tool-call-id",
				command: "echo test",
				customCwd: filePath,
				terminalShellIntegrationDisabled: false,
			})

			expect(rejected).toBe(false)
			expect(result).toBe(`Working directory '${filePath}' is not a directory.`)
			expect(TerminalRegistry.getOrCreateTerminal).not.toHaveBeenCalled()
		})

		it("reports a non-directory ancestor instead of a missing working directory", async () => {
			vitest
				.mocked(fs.stat)
				.mockRejectedValueOnce(Object.assign(new Error("Not a directory"), { code: "ENOTDIR" }))

			const result = await executeCommandInTerminal(mockTask, {
				executionId: "test-123",
				toolCallId: "test-tool-call-id",
				command: "echo test",
				customCwd: "/existing/file.txt/child",
			})

			expect(result).toEqual([false, "Working directory '/existing/file.txt/child' is not a directory."])
			expect(TerminalRegistry.getOrCreateTerminal).not.toHaveBeenCalled()
		})
	})

	describe("Terminal Provider Selection", () => {
		it("posts fallback status when cmd.exe requires the Execa provider", async () => {
			vitest.spyOn(Terminal, "isActiveShellCmdExe").mockReturnValue(true)
			mockTerminal.runCommand.mockImplementation((_command: string, callbacks: RooTerminalCallbacks) => {
				setTimeout(() => {
					void callbacks.onCompleted("Command output", mockProcess)
					callbacks.onShellExecutionComplete({ exitCode: 0 }, mockProcess)
				}, 0)
				return mockProcess
			})

			await executeCommandInTerminal(mockTask, {
				executionId: "test-123",
				toolCallId: "test-tool-call-id",
				command: "echo test",
				terminalShellIntegrationDisabled: false,
			})

			expect(mockProvider.postMessageToWebview).toHaveBeenCalledWith(
				expect.objectContaining({
					type: "commandExecutionStatus",
					text: expect.stringContaining('"status":"fallback"'),
				}),
			)
		})

		it("should use vscode provider when shell integration is enabled", async () => {
			mockTerminal.runCommand.mockImplementation((_command: string, callbacks: RooTerminalCallbacks) => {
				setTimeout(() => {
					void callbacks.onCompleted("Command output", mockProcess)
					callbacks.onShellExecutionComplete({ exitCode: 0 }, mockProcess)
				}, 0)
				return mockProcess
			})

			const options: ExecuteCommandOptions = {
				executionId: "test-123",
				toolCallId: "test-tool-call-id",
				command: "echo test",
				terminalShellIntegrationDisabled: false,
			}

			// Execute
			await executeCommandInTerminal(mockTask, options)

			// Verify
			expect(TerminalRegistry.getOrCreateTerminal).toHaveBeenCalledWith(mockTask.cwd, mockTask.taskId, "vscode")
		})

		it("should use execa provider when shell integration is disabled", async () => {
			mockTerminal.runCommand.mockImplementation((_command: string, callbacks: RooTerminalCallbacks) => {
				setTimeout(() => {
					void callbacks.onCompleted("Command output", mockProcess)
					callbacks.onShellExecutionComplete({ exitCode: 0 }, mockProcess)
				}, 0)
				return mockProcess
			})

			const options: ExecuteCommandOptions = {
				executionId: "test-123",
				toolCallId: "test-tool-call-id",
				command: "echo test",
				terminalShellIntegrationDisabled: true,
			}

			// Execute
			await executeCommandInTerminal(mockTask, options)

			// Verify
			expect(TerminalRegistry.getOrCreateTerminal).toHaveBeenCalledWith(mockTask.cwd, mockTask.taskId, "execa")
		})
	})

	describe("Command Execution States", () => {
		it("keeps a separate terminal process per tool call id and aborts only the timed-out one", async () => {
			vitest.useFakeTimers()
			const makePendingProcess = () =>
				Object.assign(new Promise<void>(() => {}), { continue: vitest.fn(), abort: vitest.fn() })
			const processA = makePendingProcess()
			const processB = makePendingProcess()
			mockTerminal.runCommand.mockReturnValueOnce(processA).mockReturnValueOnce(processB)

			const executionA = executeCommandInTerminal(mockTask, {
				executionId: "exec-a",
				toolCallId: "call-a",
				command: "sleep 10",
				terminalShellIntegrationDisabled: false,
				commandExecutionTimeout: 1_000,
			})
			await vitest.advanceTimersByTimeAsync(0)
			const executionB = executeCommandInTerminal(mockTask, {
				executionId: "exec-b",
				toolCallId: "call-b",
				command: "sleep 20",
				terminalShellIntegrationDisabled: false,
				commandExecutionTimeout: 5_000,
			})
			await vitest.advanceTimersByTimeAsync(0)

			expect(mockTask.terminalProcesses.get("call-a")).toBe(processA)
			expect(mockTask.terminalProcesses.get("call-b")).toBe(processB)

			await vitest.advanceTimersByTimeAsync(1_000)
			await executionA

			expect(processA.abort).toHaveBeenCalled()
			expect(processB.abort).not.toHaveBeenCalled()
			expect(mockTask.terminalProcesses.has("call-a")).toBe(false)
			expect(mockTask.terminalProcesses.get("call-b")).toBe(processB)

			await vitest.advanceTimersByTimeAsync(4_000)
			await executionB

			expect(mockTask.terminalProcesses.size).toBe(0)
		})

		function runControllableCommand(extra: Partial<ExecuteCommandOptions> = {}) {
			let callbacks!: RooTerminalCallbacks
			let finish!: () => void
			const control = { continue: vitest.fn(), abort: vitest.fn() }
			const pending = new Promise<void>((resolve) => {
				finish = resolve
			})
			// The tool only awaits the process and calls continue()/abort() on it.
			const process = Object.assign(pending, control) as unknown as RooTerminalProcess
			mockTerminal.runCommand.mockImplementation((_command: string, cbs: RooTerminalCallbacks) => {
				callbacks = cbs
				return process
			})
			const complete = (output: string, details: ExitCodeDetails) => {
				callbacks.onShellExecutionComplete(details, process)
				void callbacks.onCompleted(output, process)
				finish()
			}
			const execution = executeCommandInTerminal(mockTask, {
				executionId: "exec-1",
				toolCallId: "call-1",
				command: "sleep 100",
				terminalShellIntegrationDisabled: false,
				...extra,
			})
			const emitLines = (lines: string) => callbacks.onLine(lines, process)
			return { process: control, complete, emitLines, execution }
		}

		it("cancel with reason kills the command and hands the reason to the model", async () => {
			const { process, complete, execution } = runControllableCommand()
			await vitest.waitFor(() => expect(mockTask.reasonCancellableExecutions.has("exec-1")).toBe(true))
			process.abort.mockImplementation(() =>
				complete("partial output", { exitCode: undefined, signalName: "SIGINT" }),
			)

			expect(mockTask.reasonCancellableExecutions.get("exec-1")("use the other script")).toBe(true)
			const [rejected, result] = await execution

			expect(process.abort).toHaveBeenCalledTimes(1)
			expect(rejected).toBe(true)
			expect(result).toContain('"status":"cancelled_by_user","reason":"use the other script"')
			expect(result).toContain("Process terminated by signal SIGINT")
			expect(mockTask.say).toHaveBeenCalledWith("user_feedback", "use the other script")
			expect(mockTask.reasonCancellableExecutions.size).toBe(0)
		})

		it("cancel with reason does nothing once the command has exited", async () => {
			const { process, complete, execution } = runControllableCommand()
			await vitest.waitFor(() => expect(mockTask.reasonCancellableExecutions.has("exec-1")).toBe(true))
			const cancel = mockTask.reasonCancellableExecutions.get("exec-1")

			complete("all done", { exitCode: 0 })
			expect(cancel("too late")).toBe(false)
			const [rejected, result] = await execution

			expect(process.abort).not.toHaveBeenCalled()
			expect(rejected).toBe(false)
			expect(result).not.toContain("cancelled_by_user")
			expect(mockTask.say).not.toHaveBeenCalledWith("user_feedback", "too late")
			expect(mockTask.reasonCancellableExecutions.size).toBe(0)
		})

		describe("moving to the background", () => {
			it("returns at once and reports the result when the command finishes", async () => {
				const { process, complete, execution } = runControllableCommand()
				await vitest.waitFor(() => expect(mockTask.backgroundableExecutions.has("exec-1")).toBe(true))

				expect(mockTask.backgroundableExecutions.get("exec-1")()).toBe(true)
				const [rejected, result] = await execution

				expect(rejected).toBe(false)
				expect(result).toContain("moved this command `sleep 100` to the background (job ID: bg-1)")
				expect(process.continue).not.toHaveBeenCalled()
				expect(mockTask.backgroundJobs.list()).toMatchObject([
					{ id: "bg-1", executionId: "exec-1", cwd: "/test/project" },
				])
				expect(mockTask.backgroundableExecutions.size).toBe(0)

				const sayCalls = mockTask.say.mock.calls.length
				complete("all done", { exitCode: 0 })
				await vitest.waitFor(() => expect(mockTask.backgroundJobs.list()).toEqual([]))

				const [completion] = mockTask.backgroundJobs.takeUndelivered()
				expect(completion.text).toContain("Command executed in terminal")
				expect(completion.text).toContain("Exit code: 0")
				expect(completion.cancelled).toBe(false)
				// The chat has moved on; the row gets the output through status messages instead.
				expect(mockTask.say.mock.calls.length).toBe(sayCalls)
			})

			it("starts there at once when the model asks, and reads each new output once", async () => {
				vitest.mocked(Terminal.compressTerminalOutput).mockImplementation((output) => output)
				const { complete, emitLines, execution } = runControllableCommand({ startInBackground: true })

				const [rejected, result] = await execution

				expect(rejected).toBe(false)
				expect(result).toContain("This command `sleep 100` runs in the background, as you asked (job ID: bg-1)")
				expect(mockTask.backgroundJobs.list()).toMatchObject([{ id: "bg-1", startedBy: "model" }])

				await emitLines("line 1\n")
				await emitLines("line 2\n")
				expect(mockTask.backgroundJobs.readOutput("bg-1")).toBe("line 1\nline 2\n")
				expect(mockTask.backgroundJobs.readOutput("bg-1")).toBe("")
				await emitLines("line 3\n")
				expect(mockTask.backgroundJobs.readOutput("bg-1")).toBe("line 3\n")

				complete("all done", { exitCode: 0 })
				await vitest.waitFor(() => expect(mockTask.backgroundJobs.list()).toEqual([]))
				expect(mockTask.backgroundJobs.takeUndelivered()[0].text).toContain("Exit code: 0")
			})

			it("does not repeat the output that the tool result carried, and says when output was dropped", async () => {
				vitest.mocked(Terminal.compressTerminalOutput).mockImplementation((output) => output)
				const { emitLines, execution } = runControllableCommand()
				await vitest.waitFor(() => expect(mockTask.backgroundableExecutions.has("exec-1")).toBe(true))
				await emitLines("before\n")

				mockTask.backgroundableExecutions.get("exec-1")()
				const [, result] = await execution

				expect(result).toContain("Output so far:\nbefore\n")
				expect(mockTask.backgroundJobs.readOutput("bg-1")).toBe("")
				await emitLines("x".repeat(100_010))
				expect(mockTask.backgroundJobs.readOutput("bg-1")).toBe(
					`[10 earlier characters are no longer available]\n${"x".repeat(100_000)}`,
				)
			})

			it("refuses once the command has exited", async () => {
				const { complete, execution } = runControllableCommand()
				await vitest.waitFor(() => expect(mockTask.backgroundableExecutions.has("exec-1")).toBe(true))
				const background = mockTask.backgroundableExecutions.get("exec-1")

				complete("all done", { exitCode: 0 })
				expect(background()).toBe(false)
				const [, result] = await execution

				expect(result).toContain("Exit code: 0")
				expect(mockTask.backgroundJobs.list()).toEqual([])
				expect(mockTask.backgroundJobs.completionCount).toBe(0)
			})

			it("kills the command when the user cancels the job", async () => {
				const { process, complete, execution } = runControllableCommand()
				await vitest.waitFor(() => expect(mockTask.backgroundableExecutions.has("exec-1")).toBe(true))
				mockTask.backgroundableExecutions.get("exec-1")()
				await execution
				process.abort.mockImplementation(() => complete("", { exitCode: undefined, signalName: "SIGINT" }))

				expect(mockTask.backgroundJobs.cancel("bg-1")).toBe(true)
				await vitest.waitFor(() => expect(mockTask.backgroundJobs.list()).toEqual([]))

				const [completion] = mockTask.backgroundJobs.takeUndelivered()
				expect(process.abort).toHaveBeenCalledTimes(1)
				expect(completion.cancelled).toBe(true)
				expect(completion.text).toContain("SIGINT")
			})
		})

		it("posts timeout status when command execution exceeds the user limit", async () => {
			vitest.useFakeTimers()
			const pendingProcess = Object.assign(new Promise<void>(() => {}), {
				continue: vitest.fn(),
				abort: vitest.fn(),
			})
			mockTerminal.runCommand.mockReturnValue(pendingProcess)

			const executionPromise = executeCommandInTerminal(mockTask, {
				executionId: "test-123",
				toolCallId: "test-tool-call-id",
				command: "sleep 10",
				terminalShellIntegrationDisabled: false,
				commandExecutionTimeout: 1_000,
			})
			await vitest.advanceTimersByTimeAsync(1_000)
			const [rejected, result] = await executionPromise

			expect(rejected).toBe(false)
			expect(result).toContain("terminated after exceeding")
			expect(mockProvider.postMessageToWebview).toHaveBeenCalledWith(
				expect.objectContaining({
					type: "commandExecutionStatus",
					text: expect.stringContaining('"status":"timeout"'),
				}),
			)
			expect(pendingProcess.abort).toHaveBeenCalled()
		})

		it("should handle completed command with exit code 0", async () => {
			mockTerminal.getCurrentWorkingDirectory.mockReturnValue("/test/project")
			mockTerminal.runCommand.mockImplementation((_command: string, callbacks: RooTerminalCallbacks) => {
				setTimeout(() => {
					void callbacks.onCompleted("Command completed successfully", mockProcess)
					callbacks.onShellExecutionComplete({ exitCode: 0 }, mockProcess)
				}, 0)
				return mockProcess
			})

			const options: ExecuteCommandOptions = {
				executionId: "test-123",
				toolCallId: "test-tool-call-id",
				command: "echo success",
				terminalShellIntegrationDisabled: false,
			}

			// Execute
			const [rejected, result] = await executeCommandInTerminal(mockTask, options)

			// Verify
			expect(rejected).toBe(false)
			expect(result).toContain("Exit code: 0")
			expect(result).toContain("within working directory '/test/project'")
		})

		it("should handle completed command with non-zero exit code", async () => {
			mockTerminal.getCurrentWorkingDirectory.mockReturnValue("/test/project")
			mockTerminal.runCommand.mockImplementation((_command: string, callbacks: RooTerminalCallbacks) => {
				setTimeout(() => {
					void callbacks.onCompleted("Command failed", mockProcess)
					callbacks.onShellExecutionComplete({ exitCode: 1 }, mockProcess)
				}, 0)
				return mockProcess
			})

			const options: ExecuteCommandOptions = {
				executionId: "test-123",
				toolCallId: "test-tool-call-id",
				command: "exit 1",
				terminalShellIntegrationDisabled: false,
			}

			// Execute
			const [rejected, result] = await executeCommandInTerminal(mockTask, options)

			// Verify
			expect(rejected).toBe(false)
			expect(result).toContain("Command execution was not successful")
			expect(result).toContain("Exit code: 1")
			expect(result).toContain("within working directory '/test/project'")
		})

		it("should handle command terminated by signal", async () => {
			mockTerminal.getCurrentWorkingDirectory.mockReturnValue("/test/project")
			mockTerminal.runCommand.mockImplementation((_command: string, callbacks: RooTerminalCallbacks) => {
				setTimeout(() => {
					void callbacks.onCompleted("Command interrupted", mockProcess)
					callbacks.onShellExecutionComplete(
						{
							exitCode: undefined,
							signalName: "SIGINT",
							coreDumpPossible: false,
						},
						mockProcess,
					)
				}, 0)
				return mockProcess
			})

			const options: ExecuteCommandOptions = {
				executionId: "test-123",
				toolCallId: "test-tool-call-id",
				command: "long-running-command",
				terminalShellIntegrationDisabled: false,
			}

			// Execute
			const [rejected, result] = await executeCommandInTerminal(mockTask, options)

			// Verify
			expect(rejected).toBe(false)
			expect(result).toContain("Process terminated by signal SIGINT")
			expect(result).toContain("within working directory '/test/project'")
		})
	})

	describe("Terminal Working Directory Updates", () => {
		it("should update working directory when terminal returns different cwd", async () => {
			// Setup: Terminal initially at project root, but getCurrentWorkingDirectory returns different path
			const initialCwd = "/test/project"
			const updatedCwd = "/test/project/src"

			mockTask.cwd = initialCwd
			mockTerminal.initialCwd = initialCwd

			// Mock Terminal instance behavior
			const mockTerminalInstance = {
				...mockTerminal,
				terminal: { show: vitest.fn() },
				getCurrentWorkingDirectory: vitest.fn().mockReturnValue(updatedCwd),
				runCommand: vitest.fn().mockImplementation((_command: string, callbacks: RooTerminalCallbacks) => {
					setTimeout(() => {
						void callbacks.onCompleted("Directory changed", mockProcess)
						callbacks.onShellExecutionComplete({ exitCode: 0 }, mockProcess)
					}, 0)
					return mockProcess
				}),
			}

			;(TerminalRegistry.getOrCreateTerminal as any).mockResolvedValue(mockTerminalInstance)

			const options: ExecuteCommandOptions = {
				executionId: "test-123",
				toolCallId: "test-tool-call-id",
				command: "cd src && pwd",
				terminalShellIntegrationDisabled: false,
			}

			// Execute
			const [rejected, result] = await executeCommandInTerminal(mockTask, options)

			// Verify the result uses the updated working directory
			expect(rejected).toBe(false)
			expect(result).toContain(`within working directory '${updatedCwd}'`)
			expect(result).not.toContain(`within working directory '${initialCwd}'`)

			// Verify the terminal's getCurrentWorkingDirectory was called
			expect(mockTerminalInstance.getCurrentWorkingDirectory).toHaveBeenCalled()
		})
	})
})
