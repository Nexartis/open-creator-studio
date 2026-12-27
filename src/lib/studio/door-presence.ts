// SPDX-License-Identifier: MIT
// A local window belongs to its live EventSource and expires independently of Co-Drive.
export function watchStudioDoor(source: EventSource, doorId: string, onVoyager: (ready: boolean) => void) {
	let sequence = 0;
	let hidden = false;
	let stopped = false;
	const send = async (action: 'heartbeat' | 'unregister') => {
		const n = ++sequence;
		try {
			const response = await fetch('/api/local/agent-os/door', {
				method: 'POST',
				keepalive: action === 'unregister',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					action,
					doorId,
					sequence: n,
					focused: document.hasFocus() && !document.hidden
				})
			});
			const ready = response.ok && (await response.json()).voyagerAvailable === true;
			if (n === sequence && !stopped) onVoyager(ready);
		} catch {
			if (n === sequence && !stopped) onVoyager(false);
		}
	};
	const ping = () => {
		if (!hidden && source.readyState === EventSource.OPEN) void send('heartbeat');
	};
	const hide = () => {
		if (!hidden) void send('unregister');
		hidden = true;
	};
	const show = () => {
		hidden = false;
		ping();
	};
	const timer = setInterval(ping, 20_000);
	source.addEventListener('open', ping);
	window.addEventListener('focus', ping);
	window.addEventListener('blur', ping);
	window.addEventListener('pagehide', hide);
	window.addEventListener('pageshow', show);
	document.addEventListener('visibilitychange', ping);
	return () => {
		stopped = true;
		hide();
		clearInterval(timer);
		source.removeEventListener('open', ping);
		window.removeEventListener('focus', ping);
		window.removeEventListener('blur', ping);
		window.removeEventListener('pagehide', hide);
		window.removeEventListener('pageshow', show);
		document.removeEventListener('visibilitychange', ping);
	};
}
