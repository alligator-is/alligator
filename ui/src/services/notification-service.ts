// Shell pattern of the app (PLANUNG 9.3b).
import { defineService } from "../core/service-container.ts"
import { createEmitter, createStore } from "../core/store.ts"
import { NotificationServiceIdentity, type INotificationService, type NotificationEntry } from "../core/identities.ts"

/** At most this many notifications stay in the history. */
export const HISTORY_MAX = 500

/** Services report errors/infos here; the UI shows them as toasts and keeps a history, headless they are logged. */
export function createNotificationService(now: () => number = Date.now): INotificationService {
	const notifications = createEmitter<NotificationEntry>()
	const history = createStore<NotificationEntry[]>([])
	const unread = createStore(0)
	return {
		notifications,
		history,
		unread,
		notify(notification) {
			const log = notification.intent === "error" ? console.error : notification.intent === "warning" ? console.warn : console.info
			log(`[alligator] ${notification.title}${notification.body ? ": " + notification.body : ""}`)
			const entry = { ...notification, time: now() }
			history.set((h) => [entry, ...h].slice(0, HISTORY_MAX))
			unread.set((n) => n + 1)
			notifications.emit(entry)
		},
		record(notification) {
			const entry = { ...notification, time: now() }
			history.set((h) => [entry, ...h].slice(0, HISTORY_MAX))
		},
		markRead: () => unread.set(0),
		clearHistory() {
			history.set([])
			unread.set(0)
		},
	}
}

export const notificationServiceDefinition = defineService({
	friendlyName: "Notifications",
	produces: [NotificationServiceIdentity],
	factory: () => createNotificationService(),
})
