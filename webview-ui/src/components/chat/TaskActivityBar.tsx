import { useEffect, useState } from "react"
import { ChevronRight, CircleStop, Hourglass, LocateFixed, Server, SquareTerminal } from "lucide-react"

import type { ApiRequestActivity, BackgroundJobInfo } from "@roo-code/types"

import { useAppTranslation } from "@src/i18n/TranslationContext"
import { vscode } from "@src/utils/vscode"
import { cn } from "@src/lib/utils"
import { Button, StandardTooltip } from "@src/components/ui"
import CodeBlock from "@src/components/common/CodeBlock"
import { McpArgumentsView } from "@src/components/mcp/McpArgumentsView"
import { useExtensionState } from "@src/context/ExtensionStateContext"

import { AbortButtonWithReason } from "./CancelWithReason"
import { useTaskActivity } from "./hooks/useTaskActivity"

export function formatTokenCount(count: number): string {
	if (count < 1000) {
		return String(count)
	}
	return `${(count / 1000).toFixed(count < 10_000 ? 1 : 0)}k`
}

export function formatElapsed(ms: number): string {
	const seconds = Math.max(0, Math.floor(ms / 1000))
	if (seconds < 60) {
		return `${seconds}s`
	}
	const minutes = Math.floor(seconds / 60)
	if (minutes < 60) {
		return `${minutes}m ${seconds % 60}s`
	}
	return `${Math.floor(minutes / 60)}h ${minutes % 60}m`
}

/**
 * The index of the chat row that started the execution with `executionId`, which is that row's `ts`.
 * Falls back to the last row before it, for a row that was merged into an earlier one.
 */
export function findChatRowIndexForExecution(rows: readonly { ts: number }[], executionId: string): number {
	const ts = Number(executionId)
	if (!Number.isFinite(ts)) {
		return -1
	}
	const exact = rows.findIndex((row) => row.ts === ts)
	if (exact !== -1) {
		return exact
	}
	return rows.findLastIndex((row) => row.ts <= ts)
}

/** Re-renders every second while `active`, so elapsed times count up. */
function useNow(active: boolean): number {
	const [now, setNow] = useState(() => Date.now())
	useEffect(() => {
		if (!active) {
			return
		}
		setNow(Date.now())
		const timer = setInterval(() => setNow(Date.now()), 1000)
		return () => clearInterval(timer)
	}, [active])
	return now
}

const RequestLine = ({ request, now }: { request: ApiRequestActivity; now: number }) => {
	const { t } = useAppTranslation()
	const phase =
		request.phase === "tool_call"
			? request.toolName
				? t("chat:taskActivity.phase.toolCallNamed", { tool: request.toolName })
				: t("chat:taskActivity.phase.toolCall")
			: t(`chat:taskActivity.phase.${request.phase}`)
	const tokens = `${request.outputTokensEstimated ? "~" : ""}${formatTokenCount(request.outputTokens)}`
	// `now` is stale on the first render after the bar was idle, and the extension host clock can run ahead.
	const elapsedMs = Math.max(0, now - request.startedAt)
	// Steps once per second with the elapsed time, so the bar needs no animation of its own.
	const dots = ".".repeat((Math.floor(elapsedMs / 1000) % 3) + 1)

	return (
		<div className="flex items-center gap-2 min-w-0" data-testid="task-activity-request">
			<span className="truncate">
				{phase}
				<span className="inline-block w-[1.5ch]" data-testid="task-activity-dots">
					{dots}
				</span>
			</span>
			<span className="shrink-0 tabular-nums text-vscode-descriptionForeground">
				{formatElapsed(elapsedMs)}
				{request.outputTokens > 0 && (
					<>
						{" · ↓ "}
						<span data-testid="task-activity-tokens">{t("chat:taskActivity.tokens", { tokens })}</span>
					</>
				)}
			</span>
			<div className="flex-1" />
			<StandardTooltip content={t("chat:taskActivity.stopTooltip")}>
				<Button
					variant="ghost"
					size="sm"
					className="h-6 px-1.5 gap-1 shrink-0"
					data-testid="task-activity-stop"
					onClick={() => vscode.postMessage({ type: "interruptResponse" })}>
					<CircleStop className="size-3.5" />
					{t("chat:taskActivity.stop")}
				</Button>
			</StandardTooltip>
		</div>
	)
}

const JobDetails = ({ job }: { job: BackgroundJobInfo }) => {
	const { t } = useAppTranslation()
	const { mcpServers } = useExtensionState()
	const tool = mcpServers
		?.find((server) => server.name === job.serverName)
		?.tools?.find((candidate) => candidate.name === job.toolName)

	return (
		<div className="ml-5 mb-1 flex flex-col gap-1" data-testid="task-activity-job-details">
			{job.kind === "command" ? (
				<>
					<CodeBlock source={job.title} language="shell" />
					{job.cwd && (
						<div className="text-xs text-vscode-descriptionForeground break-all">
							{t("chat:taskActivity.workingDirectory", { cwd: job.cwd })}
						</div>
					)}
				</>
			) : (
				<>
					<code className="text-xs break-all">{job.title}</code>
					{job.arguments && <McpArgumentsView argumentsText={job.arguments} tool={tool} />}
				</>
			)}
		</div>
	)
}

const JobLine = ({
	job,
	now,
	onShowInChat,
}: {
	job: BackgroundJobInfo
	now: number
	onShowInChat?: (executionId: string) => void
}) => {
	const { t } = useAppTranslation()
	const [expanded, setExpanded] = useState(false)
	const Icon = job.kind === "command" ? SquareTerminal : Server
	const toggleLabel = expanded ? t("chat:taskActivity.hideDetails") : t("chat:taskActivity.showDetails")

	return (
		<div data-testid="task-activity-job">
			<div className="flex items-center gap-1 min-w-0">
				<button
					type="button"
					className="flex items-center gap-2 min-w-0 flex-1 bg-transparent border-0 p-0 cursor-pointer text-left text-vscode-foreground"
					aria-expanded={expanded}
					aria-label={toggleLabel}
					data-testid="task-activity-job-toggle"
					onClick={() => setExpanded(!expanded)}>
					<ChevronRight className={cn("size-3.5 shrink-0 transition-transform", expanded && "rotate-90")} />
					<Icon className="size-3.5 shrink-0" />
					<code className="truncate min-w-0">{job.title}</code>
					<span className="shrink-0 tabular-nums text-vscode-descriptionForeground">
						{formatElapsed(now - job.startedAt)}
					</span>
				</button>
				{onShowInChat && (
					<StandardTooltip content={t("chat:taskActivity.showInChat")}>
						<Button
							variant="ghost"
							size="icon"
							className="size-6 shrink-0"
							aria-label={t("chat:taskActivity.showInChat")}
							data-testid="task-activity-show-in-chat"
							onClick={() => onShowInChat(job.executionId)}>
							<LocateFixed className="size-3.5" />
						</Button>
					</StandardTooltip>
				)}
				<AbortButtonWithReason
					executionId={job.executionId}
					onAbort={() => vscode.postMessage({ type: "cancelBackgroundJob", backgroundJobId: job.id })}
				/>
			</div>
			{expanded && <JobDetails job={job} />}
		</div>
	)
}

/** Shows what the task waits on: the LLM response, background jobs, or the user. */
export const TaskActivityBar = ({
	taskId,
	onShowInChat,
}: {
	taskId: string | undefined
	/** Scrolls the chat to the row that started the job with this `executionId`. */
	onShowInChat?: (executionId: string) => void
}) => {
	const { t } = useAppTranslation()
	const activity = useTaskActivity(taskId)
	const jobs = activity?.backgroundJobs ?? []
	const request = activity?.request
	const waiting = activity?.waitingForBackground === true
	const now = useNow(!!request || jobs.length > 0)

	if (!request && jobs.length === 0 && !waiting) {
		return null
	}

	return (
		<div
			className="mx-[15px] my-1 px-2 py-1 flex flex-col gap-1 text-sm rounded-xs border border-vscode-panel-border bg-vscode-editor-background"
			data-testid="task-activity-bar">
			{request && <RequestLine request={request} now={now} />}
			{waiting && (
				<div className="flex items-center gap-2" data-testid="task-activity-waiting">
					<Hourglass className="size-3.5 shrink-0" />
					<span>
						{jobs.length > 0
							? t("chat:taskActivity.waitingForJobOrMessage", { count: jobs.length })
							: t("chat:taskActivity.waitingForMessage")}
					</span>
				</div>
			)}
			{jobs.length > 0 && (
				<>
					<div className="text-xs text-vscode-descriptionForeground">
						{t("chat:taskActivity.backgroundJobs", { count: jobs.length })}
					</div>
					{jobs.map((job) => (
						<JobLine key={job.id} job={job} now={now} onShowInChat={onShowInChat} />
					))}
				</>
			)}
		</div>
	)
}
