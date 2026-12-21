// Shell pattern of the app (PLANUNG 9.3b).
import { defineService } from "../core/service-container.ts"
import { createEmitter } from "../core/store.ts"
import { NotificationServiceIdentity, type INotificationService, type Notification } from "../core/identities.ts"

/** Services report errors/infos here; the UI shows them as toasts, headless they are logged. */
export function createNotificationService(): INotificationService {
	const notifications = createEmitter<Notification>()
	return {
		notifications,
		notify(notification) {
			const log = notification.intent === "error" ? console.error : notification.intent === "warning" ? console.warn : console.info
			log(`[alligator] ${notification.title}${notification.body ? ": " + notification.body : ""}`)
			notifications.emit(notification)
		},
	}
}

export const notificationServiceDefinition = defineService({
	friendlyName: "Notifications",
	produces: [NotificationServiceIdentity],
	factory: createNotificationService,
})
