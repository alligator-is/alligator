import { useEffect, useRef } from "react"

/** Options of {@link useDockResize}. */
export type DockResizeOptions = {
	/** CSS variable on the wrapper that holds the size. */
	variableName: string
	/** Which way dragging enlarges: away from the dock's outer edge. */
	growDirection: "end" | "start" | "down" | "up"
	/** Smallest size in px. */
	minValue: number
	/** Called while dragging with the new size. */
	onChange?: (event: unknown, data: { value: number }) => void
	onDragStart?: () => void
	onDragEnd?: () => void
}

/**
 * Resizing a dock by dragging its handle (pointer events). Small replacement for
 * `@fluentui-contrib/react-resize-handle`, so the app needs no further package (SPEC A.3).
 */
export function useDockResize(options: DockResizeOptions) {
	const wrapperRef = useRef<HTMLDivElement>(null)
	const elementRef = useRef<HTMLDivElement>(null)
	const handleRef = useRef<HTMLDivElement>(null)
	const current = useRef(options)
	current.current = options
	// every render: the handle only exists while the dock is expanded
	useEffect(() => {
		const handle = handleRef.current
		if (!handle) return
		const down = (event: PointerEvent) => {
			const element = elementRef.current
			const wrapper = wrapperRef.current
			if (!element || !wrapper || event.button !== 0) return
			event.preventDefault()
			handle.setPointerCapture(event.pointerId)
			const { growDirection, variableName, minValue } = current.current
			const horizontal = growDirection === "end" || growDirection === "start"
			const start = horizontal ? event.clientX : event.clientY
			const rect = element.getBoundingClientRect()
			const initial = horizontal ? rect.width : rect.height
			const sign = growDirection === "end" || growDirection === "down" ? 1 : -1
			current.current.onDragStart?.()
			const move = (m: PointerEvent) => {
				const value = Math.round(Math.max(minValue, initial + ((horizontal ? m.clientX : m.clientY) - start) * sign))
				wrapper.style.setProperty(variableName, `${value}px`)
				current.current.onChange?.(m, { value })
			}
			const up = () => {
				handle.removeEventListener("pointermove", move)
				handle.removeEventListener("pointerup", up)
				handle.removeEventListener("pointercancel", up)
				current.current.onDragEnd?.()
			}
			handle.addEventListener("pointermove", move)
			handle.addEventListener("pointerup", up)
			handle.addEventListener("pointercancel", up)
		}
		handle.addEventListener("pointerdown", down)
		return () => handle.removeEventListener("pointerdown", down)
	})
	return { wrapperRef, elementRef, handleRef }
}
