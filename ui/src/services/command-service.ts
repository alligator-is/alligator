// Shell pattern of the app (PLANUNG 9.3b).
import { defineService } from "../core/service-container.ts"
import { createStore } from "../core/store.ts"
import { CommandServiceIdentity, type CommandArg, type CommandDescriptor, type CommandInfo, type ICommandService } from "../core/identities.ts"

/** Converts a (CLI: always string) argument according to its declared type. */
export function convertArg(arg: CommandArg, value: unknown): unknown {
	if (value === undefined || value === null || typeof value !== "string") return value
	switch (arg.type) {
		case "number": {
			const number = Number(value)
			if (Number.isNaN(number)) throw new Error(`argument "${arg.name}" must be a number, got "${value}"`)
			return number
		}
		case "boolean":
			if (value === "true" || value === "1") return true
			if (value === "false" || value === "0") return false
			throw new Error(`argument "${arg.name}" must be true or false, got "${value}"`)
		case "json":
			try {
				return JSON.parse(value)
			} catch (err) {
				throw new Error(`argument "${arg.name}" must be JSON: ${err instanceof Error ? err.message : err}`, { cause: err })
			}
		default:
			return value
	}
}

const toInfo = ({ id, description, args }: CommandDescriptor): CommandInfo => ({ id, description, args })

/** Registry of commands: the programmatic surface used by the CLI bridge, test scripts and the UI. */
export function createCommandService(): ICommandService {
	const descriptors = new Map<string, CommandDescriptor>()
	const commands = createStore<CommandInfo[]>([])
	const publish = () => commands.set([...descriptors.values()].map(toInfo).sort((a, b) => a.id.localeCompare(b.id)))
	return {
		commands,
		addCommand(descriptor) {
			if (descriptors.has(descriptor.id)) throw new Error(`command "${descriptor.id}" is already registered`)
			descriptors.set(descriptor.id, descriptor)
			publish()
			return {
				dispose() {
					if (descriptors.get(descriptor.id) !== descriptor) return
					descriptors.delete(descriptor.id)
					publish()
				}
			}
		},
		async execute(id, args = {}) {
			const descriptor = descriptors.get(id)
			if (!descriptor) throw new Error(`unknown command "${id}"`)
			const converted: Record<string, unknown> = { ...args }
			for (const arg of descriptor.args ?? []) {
				if (arg.required && (args[arg.name] === undefined || args[arg.name] === "")) throw new Error(`missing required argument "${arg.name}"`)
				converted[arg.name] = convertArg(arg, args[arg.name])
			}
			return await descriptor.execute(converted)
		},
	}
}

export const commandServiceDefinition = defineService({
	friendlyName: "Commands",
	produces: [CommandServiceIdentity],
	factory: createCommandService,
})
