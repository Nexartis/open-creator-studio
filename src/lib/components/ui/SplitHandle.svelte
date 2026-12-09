<!-- SPDX-License-Identifier: MIT -->
<!-- Keyboard- and pointer-accessible resizable splitter handle (WCAG 2.2 AA). -->
<script lang="ts">
	let {
		orientation = 'vertical',
		value,
		min,
		max,
		step = 16,
		inverted = false,
		label,
		onChange,
		onReset
	}: {
		orientation?: 'vertical' | 'horizontal';
		value: number;
		min: number;
		max: number;
		step?: number;
		inverted?: boolean;
		label: string;
		onChange: (next: number) => void;
		onReset?: () => void;
	} = $props();

	let dragging = $state(false);
	const clamp = (n: number) => Math.max(min, Math.min(max, Math.round(n)));

	function onPointerDown(e: PointerEvent) {
		if (e.button !== 0) return;
		e.preventDefault();
		const el = e.currentTarget as HTMLElement;
		el.setPointerCapture(e.pointerId);
		dragging = true;
		const startPos = orientation === 'vertical' ? e.clientX : e.clientY;
		const startVal = value;
		const sign = inverted ? -1 : 1;

		const onMove = (ev: PointerEvent) => {
			const delta = ((orientation === 'vertical' ? ev.clientX : ev.clientY) - startPos) * sign;
			onChange(clamp(startVal + delta));
		};
		const onUp = () => {
			dragging = false;
			el.removeEventListener('pointermove', onMove);
			el.removeEventListener('pointerup', onUp);
			el.removeEventListener('pointercancel', onUp);
		};
		el.addEventListener('pointermove', onMove);
		el.addEventListener('pointerup', onUp);
		el.addEventListener('pointercancel', onUp);
	}

	function onKeydown(e: KeyboardEvent) {
		const mult = e.shiftKey ? 3 : 1;
		const sign = inverted ? -1 : 1;
		if (orientation === 'vertical' && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
			e.preventDefault();
			onChange(clamp(value + (e.key === 'ArrowRight' ? step : -step) * mult * sign));
		} else if (orientation === 'horizontal' && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
			e.preventDefault();
			onChange(clamp(value + (e.key === 'ArrowDown' ? step : -step) * mult * sign));
		} else if (e.key === 'Home') {
			e.preventDefault();
			onChange(min);
		} else if (e.key === 'End') {
			e.preventDefault();
			onChange(max);
		} else if (e.key === 'Enter' && onReset) {
			e.preventDefault();
			onReset();
		}
	}
</script>

<!-- WAI-ARIA Window Splitter pattern: focusable role="separator" with aria-valuenow -->
<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
<div
	role="separator"
	tabindex="0"
	aria-label={label}
	aria-orientation={orientation}
	aria-valuemin={min}
	aria-valuemax={max}
	aria-valuenow={value}
	title={`${label} (drag or arrow keys; double-click to reset)`}
	ondblclick={() => onReset?.()}
	onpointerdown={onPointerDown}
	onkeydown={onKeydown}
	class="group relative shrink-0 select-none touch-none transition-colors {orientation === 'vertical'
		? 'w-1.5 cursor-col-resize hover:bg-[var(--accent-primary)]/35'
		: 'h-2 cursor-row-resize hover:bg-[var(--accent-primary)]/35'} {dragging
		? 'bg-[var(--accent-primary)]/55'
		: 'bg-transparent'}"
>
	<span
		class="pointer-events-none absolute rounded-full bg-[var(--border-track)] transition-colors group-hover:bg-[var(--accent-primary)] {orientation === 'vertical'
			? 'top-1/2 left-1/2 h-8 w-0.5 -translate-x-1/2 -translate-y-1/2'
			: 'top-1/2 left-1/2 h-0.5 w-10 -translate-x-1/2 -translate-y-1/2'}"
	></span>
</div>
