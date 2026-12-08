import { useSyncExternalStore } from "react"

import type { BackgroundJobInfo, ExtensionMessage, TaskActivity } from "@roo-code/types"

let latest: TaskActivity | undefined
const listeners = new Set<() => void>()
let listening = false

const onMessage = (event: MessageEvent) => {
	const message: ExtensionMessage | undefined = event.data
	if (message?.type !== "taskActivity" || !message.taskActivity) {
		return
	}
	latest = message.taskActivity
	listeners.forEach((listener) => listener())
}

const subscribe = (listener: () => void) => {
	if (!listening && typeof window !== "undefined") {
		window.addEventListener("message", onMessage)
		listening = true
	}
	listeners.add(listener)
	return () => {
		listeners.delete(listener)
	}
}

/** The latest activity the extension reported for `taskId`, or undefined. */
export function useTaskActivity(taskId: string | undefined): TaskActivity | undefined {
	const activity = useSyncExternalStore(subscribe, () => latest)
	return taskId !== undefined && activity?.taskId === taskId ? activity : undefined
}

/** For tests: forget the stored activity. */
export function resetTaskActivityForTests(): void {
	latest = undefined
}

/** The background job that the chat row with `executionId` started, while it runs. */
export function useBackgroundJob(executionId: string): BackgroundJobInfo | undefined {
	const activity = useSyncExternalStore(subscribe, () => latest)
	return activity?.backgroundJobs.find((job) => job.executionId === executionId)
}
