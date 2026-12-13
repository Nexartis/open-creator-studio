// SPDX-License-Identifier: MIT
(() => {
	const SHOTS = {
		'blank-canvas': {
			src: './assets/screenshots/blank-canvas.png',
			title: 'Blank Canvas Workflow Shell',
			desc: 'Launches directly into guided creator workflows with zero clutter — reveal individual tools on demand or drive every step with natural language and MCP agents.'
		},
		'model-lab-assets': {
			src: './assets/screenshots/model-lab-assets.png',
			title: 'Open Model Lab & Local Assets Tray',
			desc: 'Generate $0 keyframes and beat-locked audio loops or auto-detect 15 open-weight engines locally; curate takes inside the collapsible Assets Tray before sending to Timeline.'
		},
		'timeline-mastering': {
			src: './assets/screenshots/timeline-mastering.png',
			title: 'Multitrack NLE & EBU R128 Mastering',
			desc: 'Edit beat-locked V1/A1/A2/A3 lanes with GLSL shaders, OpenTimelineIO interchange, 2-pass EBU R128 loudness mastering, and C2PA 2.4 provenance claims.'
		},
		'ocme-publish': {
			src: './assets/screenshots/ocme-publish.png',
			title: 'OCME Cloud & Multi-Showrunner Publishing',
			desc: 'Connect Creator Cubi v2 with 1-click AEAD pairing or Sentinel login, clear remix splits in 10,000-bps precision, and dispatch to multiple Showrunners with zero re-uploads.'
		}
	};

	// Workspace screenshot tabs
	const shotTabs = document.querySelectorAll('[data-shot]');
	const explorerImg = document.getElementById('explorer-img');
	const explorerDesc = document.getElementById('explorer-desc');
	const explorerZoomBtn = document.getElementById('explorer-zoom-btn');

	for (const btn of shotTabs) {
		btn.addEventListener('click', () => {
			const key = btn.getAttribute('data-shot');
			const info = key ? SHOTS[key] : undefined;
			if (!info || !explorerImg || !explorerDesc || !explorerZoomBtn) return;

			for (const b of shotTabs) {
				const active = b === btn;
				b.classList.toggle('is-active', active);
				b.setAttribute('aria-selected', String(active));
			}
			explorerImg.setAttribute('src', info.src);
			explorerImg.setAttribute('alt', info.title);
			explorerDesc.textContent = info.desc;
			explorerZoomBtn.setAttribute('data-lightbox-shot', key);
		});
	}

	// Generic tab switcher helper for OS install & workbench panels
	function bindPanelTabs(tabAttr, panelAttr) {
		const tabs = document.querySelectorAll(`[${tabAttr}]`);
		const panels = document.querySelectorAll(`[${panelAttr}]`);
		for (const tab of tabs) {
			tab.addEventListener('click', () => {
				const id = tab.getAttribute(tabAttr);
				for (const t of tabs) {
					const active = t === tab;
					t.classList.toggle('is-active', active);
					t.setAttribute('aria-selected', String(active));
				}
				for (const p of panels) {
					p.hidden = p.getAttribute(panelAttr) !== id;
				}
			});
		}
	}

	bindPanelTabs('data-os', 'data-os-panel');
	bindPanelTabs('data-wb', 'data-wb-panel');

	// Copy buttons
	for (const btn of document.querySelectorAll('[data-copy]')) {
		btn.addEventListener('click', async () => {
			const targetId = btn.getAttribute('data-copy');
			const el = targetId ? document.getElementById(targetId) : null;
			if (!el) return;
			try {
				await navigator.clipboard.writeText(el.textContent ?? '');
				const prev = btn.textContent;
				btn.textContent = 'Copied';
				setTimeout(() => {
					btn.textContent = prev || 'Copy';
				}, 1600);
			} catch {
				btn.textContent = 'Select';
			}
		});
	}

	// Lightbox
	const lightbox = document.getElementById('lightbox');
	const lightboxImg = document.getElementById('lightbox-img');
	const lightboxCap = document.getElementById('lightbox-caption');
	let lastFocus = null;

	function closeLightbox() {
		if (!lightbox) return;
		lightbox.hidden = true;
		if (lightboxImg) lightboxImg.removeAttribute('src');
		if (lastFocus instanceof HTMLElement) lastFocus.focus();
	}

	for (const trigger of document.querySelectorAll('[data-lightbox-shot]')) {
		trigger.addEventListener('click', () => {
			if (!lightbox || !lightboxImg || !lightboxCap) return;
			const shotKey = trigger.getAttribute('data-lightbox-shot') || '';
			const shot = Object.hasOwn(SHOTS, shotKey) ? SHOTS[shotKey] : undefined;
			if (!shot) return;
			lastFocus = document.activeElement;
			lightboxImg.src = shot.src;
			lightboxImg.alt = shot.title;
			lightboxCap.textContent = shot.title;
			lightbox.hidden = false;
			const closeBtn = lightbox.querySelector('.lightbox-close');
			if (closeBtn instanceof HTMLElement) closeBtn.focus();
		});
	}

	for (const el of document.querySelectorAll('[data-close-lightbox]')) {
		el.addEventListener('click', closeLightbox);
	}

	document.addEventListener('keydown', (e) => {
		if (e.key === 'Escape' && lightbox && !lightbox.hidden) {
			closeLightbox();
		}
	});
})();
