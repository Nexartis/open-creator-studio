<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import { onMount, tick } from 'svelte';
	import { verifiedDevAccessUrl, type DevMutation, type DevState } from '@open-creator-studio/addon-cubicube-manager/types';

	let { domainId, liveOrigin }: { domainId: string | null; liveOrigin: string } = $props();
	const endpoint = '/api/plugins/cubicube-manager/dev';
	type Action = DevMutation['action'];
	type Confirmation = 'replace' | 'approve' | 'publish';

	let language = $state<'en' | 'es'>('en');
	let dev = $state<DevState | null>(null);
	let pending = $state<Confirmation | null>(null);
	let approved = $state<string | null>(null);
	let busy = $state(false);
	let queuedBuild = $state<string | null>(null);
	let buildRequest: { revision: string; id: string } | null = null;
	let error = $state<string | null>(null);
	let notice = $state<Action | null>(null);
	let note = $state('');
	let noteRelease = $state<string | null>(null);
	let cancel = $state<HTMLButtonElement>();
	let opener: HTMLElement | null = null;
	let active = false;

	const t = (english: string, spanish: string) => language === 'es' ? spanish : english;
	const revision = (value: DevState) => JSON.stringify([
		value.appId, value.generation, value.activity, value.releaseId, value.candidateId
	]);

	let reviewUrl = $derived.by(() => {
		if (!dev?.host || !dev.releaseId) return null;
		try {
			const url = new URL(dev.host.includes('://') ? dev.host : `https://${dev.host}`);
			const live = new URL(liveOrigin);
			if (
				url.protocol !== 'https:' || url.username || url.password || url.port ||
				url.pathname !== '/' || url.search || url.hash || url.hostname === live.hostname
			) return null;
			return url.href;
		} catch {
			return null;
		}
	});
	let canApprove = $derived(Boolean(
		dev?.canPublish && dev.releaseId && dev.blockers.length === 0
	));

	onMount(() => {
		language = navigator.language.toLowerCase().startsWith('es') ? 'es' : 'en';
		active = true;
		void request();
		return () => { active = false; };
	});

	function describeIssue(code: string | null): string | undefined {
		switch (code) {
			case 'conflict': return t('Dev changed. Review the latest build and reviewer before trying again.', 'Dev cambió. Revisa la versión y la persona que la está revisando antes de volver a intentarlo.');
			case '401': return t('Sign in to CubiCube to review this app.', 'Inicia sesión en CubiCube para revisar esta aplicación.');
			case '403': return t('Your CubiCube role does not allow this action.', 'Tu rol en CubiCube no permite esta acción.');
			case '404': return t('Private Dev is unavailable for this app. Refresh the fleet and check enrollment.', 'Dev privado no está disponible para esta aplicación. Actualiza la lista y verifica que esté habilitado.');
			case 'REVIEW_IN_PROGRESS': return t('A teammate started a review. Refresh before replacing the build.', 'Alguien del equipo inició una revisión. Actualiza antes de reemplazar la versión.');
			case 'PUBLISH_UNAVAILABLE': return t('Publishing is unavailable for this app.', 'La publicación no está disponible para esta aplicación.');
			case 'BUILD_UNAVAILABLE': return t('Private builds are unavailable for this app.', 'La compilación privada no está disponible para esta aplicación.');
			case 'BUILD_IN_PROGRESS': return t('A private build is already running. Refresh to check for a candidate.', 'Ya hay una compilación privada en curso. Actualiza para buscar una versión candidata.');
			case 'APPROVAL_REQUIRED': return t('Approve the current build before publishing.', 'Aprueba la versión actual antes de publicar.');
			case 'SERVICE_UNAVAILABLE': return t('A required test service is unavailable.', 'Un servicio de prueba requerido no está disponible.');
			case 'STALE_BASE': return t('The build is based on an older revision. Reconcile the source and build again.', 'La versión se basa en una revisión anterior. Reconcilia el código y vuelve a compilar.');
			case 'HOST_UNVERIFIED': return t('CubiCube could not verify the private Dev hostname.', 'CubiCube no pudo verificar el dominio privado de Dev.');
			case 'NO_CANDIDATE': return t('A candidate build is required for Preview.', 'Se requiere una versión candidata para probar.');
		}
	}

	let blockers = $derived([...new Set((dev?.blockers ?? []).map((code) => describeIssue(code) ??
		t('A Dev readiness check needs attention. Check the app in CubiCube.', 'Hay una comprobación pendiente. Revisa la aplicación en CubiCube.')
	))]);

	async function refresh() {
		const response = await fetch(`${endpoint}?domainId=${encodeURIComponent(domainId ?? '')}`, { cache: 'no-store' });
		if (!response.ok) return String(response.status);
		const result = await response.json() as { ok?: boolean; dev?: DevState };
		if (!result.ok || !result.dev) return 'unavailable';
		if (active) dev = result.dev;
		return null;
	}

	async function request(action?: Action, confirmed = false) {
		if (!domainId || busy || (action && !dev)) return;
		if (action === 'build' && (!dev || dev.canBuild !== true || pending || queuedBuild === revision(dev))) return;
		busy = true;
		error = null;
		notice = null;
		try {
			const current = dev;
			if (!action || !current) {
				if (active) {
					approved = null;
					dev = null;
				}
				error = await refresh();
				if (!error) queuedBuild = null;
				return;
			}
			const { generation, activity, releaseId, candidateId } = current;
			if (action === 'feedback' && (!note.trim() || releaseId !== noteRelease)) return;
			let requestId: string | undefined;
			if (action === 'build') {
				const key = revision(current);
				if (buildRequest?.revision !== key) buildRequest = { revision: key, id: crypto.randomUUID() };
				requestId = buildRequest.id;
			}
			const response = await fetch(endpoint, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					domainId, action, generation, activity, releaseId, candidateId,
					...(requestId ? { requestId } : {}),
					...(confirmed ? { confirmed } : {}),
					...(action === 'feedback' ? { text: note.trim() } : {})
				})
			});
			if (!active) return;
			if (!response.ok) {
				const result = await response.json().catch(() => null) as { error?: string } | null;
				const code = result?.error;
				if (code === 'DEV_STALE' || code === 'REVIEW_IN_PROGRESS' ||
					(response.status === 409 && (!code || code === 'dev_conflict'))) {
					dev = null;
					approved = null;
					await refresh();
					error = code === 'REVIEW_IN_PROGRESS' ? code : 'conflict';
					return;
				}
				error = response.status === 401 || response.status === 403 ? String(response.status) :
					code ?? String(response.status);
				if (error === 'APPROVAL_REQUIRED') approved = null;
				if (response.status === 401 || response.status === 403 || response.status >= 500) {
					dev = null;
					approved = null;
				}
				return;
			}
			const result = await response.json() as { ok?: boolean; dev?: DevState; accessUrl?: string };
			if (!result.ok || !result.dev || result.dev.appId !== current.appId) throw new Error('Invalid review state');
			dev = result.dev;
			if (action === 'build') {
				queuedBuild = revision(result.dev);
				buildRequest = null;
			}
			if (action === 'access') {
				const url = verifiedDevAccessUrl(result.accessUrl, current.host);
				if (!url || new URL(url).hostname === new URL(liveOrigin).hostname) {
					error = 'HOST_UNVERIFIED';
					return;
				}
				const link = document.createElement('a');
				link.href = url;
				link.target = '_blank';
				link.rel = 'noopener noreferrer';
				link.click();
				return;
			}
			if (action === 'approve') approved = revision(result.dev);
			else if (approved !== revision(result.dev) || action === 'publish') approved = null;
			if (action === 'feedback') {
				note = '';
				noteRelease = null;
			}
			notice = action;
		} catch {
			dev = null;
			approved = null;
			error = 'unavailable';
		} finally {
			busy = false;
		}
	}

	async function confirm(action: Confirmation, event: MouseEvent) {
		opener = event.currentTarget as HTMLElement;
		pending = action;
		await tick();
		cancel?.focus();
	}

	async function close(next?: Confirmation) {
		pending = null;
		if (next) await request(next, true);
		await tick();
		if (opener?.isConnected && !opener.hasAttribute('disabled')) opener.focus();
		else if (active) document.getElementById('cubi-dev-refresh')?.focus();
	}

	function preview(event: MouseEvent) {
		if (dev?.reviewer) void confirm('replace', event);
		else void request('preview');
	}

	function cancelOnEscape(event: KeyboardEvent) {
		if (event.key === 'Escape') {
			event.preventDefault();
			void close();
		}
	}

	function actionLabel(action: Confirmation): string {
		switch (action) {
			case 'replace': return t('Replace Dev build', 'Reemplazar versión de Dev');
			case 'approve': return t('Approve this build', 'Aprobar esta versión');
			case 'publish': return t('Publish to Live', 'Publicar en producción');
		}
	}
</script>

<section class="space-y-4" aria-label={t('Private Dev', 'Dev privado')} lang={language}>
	<header class="flex flex-wrap items-center justify-between gap-2">
		<h3 class="text-sm font-semibold">{t('Private Dev', 'Dev privado')}</h3>
		<div class="flex flex-wrap gap-2">
			<label class="sr-only" for="cubi-dev-language">{t('Language', 'Idioma')}</label>
			<select id="cubi-dev-language" class="studio-select" bind:value={language}>
				<option value="en" lang="en">English</option>
				<option value="es" lang="es">Español</option>
			</select>
			<button id="cubi-dev-refresh" class="studio-btn studio-btn-sm" type="button"
				disabled={busy || !domainId || Boolean(pending)} onclick={() => request()}>
				{t('Refresh', 'Actualizar')}
			</button>
		</div>
	</header>

	{#if !domainId}
		<p class="text-xs">{t('Select an installed app from the CubiCube fleet.', 'Selecciona una aplicación instalada en CubiCube.')}</p>
	{/if}
	{#if busy}<p role="status" class="text-xs">{t('Checking Dev…', 'Consultando Dev…')}</p>{/if}
	{#if error}
		<p role="alert" class="studio-alert studio-alert-warn">
			{describeIssue(error) ?? t('Could not load or update Dev. Refresh to check its current state.', 'No se pudo cargar o actualizar Dev. Actualiza para ver su estado actual.')}
		</p>
	{/if}
	{#if notice && !error}
		<p role="status" class="text-xs">{notice === 'publish'
			? t('Publish request accepted. Verify the serving release in deployment status.', 'Se aceptó la solicitud. Verifica la versión publicada en el estado del despliegue.')
			: notice === 'build'
				? t('Private build queued. Refresh to see when the candidate is ready for Preview.', 'Compilación privada en cola. Actualiza para ver cuándo estará lista la versión candidata.')
			: t('Dev review updated.', 'Se actualizó la revisión de Dev.')}</p>
	{/if}

	{#if dev}
		<dl class="grid gap-x-4 gap-y-1 text-xs sm:grid-cols-[max-content_1fr]">
			<dt>{t('Current build', 'Versión actual')}</dt>
			<dd class="break-all font-mono">{dev.releaseId ?? t('None deployed', 'Sin despliegue')}</dd>
			<dt>{t('Candidate', 'Versión candidata')}</dt>
			<dd class="break-all font-mono">{dev.candidateId ?? t('None ready', 'Ninguna disponible')}</dd>
			<dt>{t('Reviewer', 'Revisor')}</dt>
			<dd>{dev.reviewer ?? t('No active review', 'Sin revisión activa')}</dd>
		</dl>

		{#if blockers.length}
			<div class="studio-alert studio-alert-warn">
				<p>{t('Resolve these checks before Preview or Publish.', 'Resuelve estas comprobaciones antes de probar o publicar.')}</p>
				<ul class="list-disc ps-5">
					{#each blockers as blocker}<li>{blocker}</li>{/each}
				</ul>
			</div>
		{/if}

		{#if dev.services.length}
			<div class="text-xs">
				<h4 class="font-medium">{t('Test services', 'Servicios de prueba')}</h4>
				<dl class="mt-1 space-y-1">
					{#each dev.services as service}
						<div class="flex flex-wrap gap-x-2">
							<dt>{service.name}</dt>
							<dd>{service.status === 'unavailable' ? t('Unavailable', 'No disponible') :
								service.status === 'simulated' ? t('Simulated', 'Simulado') :
								service.status === 'captured' ? t('Captured', 'Capturado') :
								service.status === 'test' ? t('Test service', 'Servicio de prueba') : t('Status unavailable', 'Estado no disponible')}</dd>
						</div>
					{/each}
				</dl>
			</div>
		{/if}

		<div class="flex flex-wrap gap-2">
			{#if reviewUrl}
				<button class="studio-btn studio-btn-sm" type="button" disabled={busy || Boolean(pending)}
					onclick={() => request('access')}>{t('Open Dev', 'Abrir Dev')}</button>
			{/if}
			{#if dev.canBuild === true}
				<button class="studio-btn studio-btn-sm" type="button"
					disabled={busy || Boolean(pending) || queuedBuild === revision(dev)}
					onclick={() => request('build')}>{t('Build for Dev', 'Compilar para Dev')}</button>
			{/if}
			<button class="studio-btn studio-btn-sm studio-btn-primary" type="button"
				disabled={busy || Boolean(pending) || !dev.canReplace || !dev.candidateId || Boolean(dev.blockers.length)}
				onclick={preview}>{t('Preview', 'Probar versión')}</button>
			<button class="studio-btn studio-btn-sm" type="button"
				disabled={busy || Boolean(pending) || !dev.releaseId || Boolean(dev.reviewer)}
				onclick={() => request('review')}>{t('Start review', 'Iniciar revisión')}</button>
			<button class="studio-btn studio-btn-sm" type="button"
				disabled={busy || Boolean(pending) || !dev.reviewer}
				onclick={() => request('finish')}>{t('Finish review', 'Terminar revisión')}</button>
			<button class="studio-btn studio-btn-sm" type="button"
				disabled={busy || Boolean(pending) || !canApprove || approved === revision(dev)}
				onclick={(event) => confirm('approve', event)}>{actionLabel('approve')}</button>
			<button class="studio-btn studio-btn-sm" type="button"
				disabled={busy || Boolean(pending) || !canApprove || approved !== revision(dev)}
				onclick={(event) => confirm('publish', event)}>{actionLabel('publish')}</button>
		</div>

		{#if pending}
			<div class="studio-alert studio-alert-warn space-y-2" role="group" aria-labelledby="cubi-dev-confirm">
				<p id="cubi-dev-confirm" class="font-medium">
					{#if pending === 'replace'}
						{t(
							`${dev.reviewer} is reviewing ${dev.releaseId}. Replacing it ends that review. Feedback stays with the previous build.`,
							`${dev.reviewer} está revisando ${dev.releaseId}. Si reemplazas la versión, su revisión terminará. Los comentarios se conservarán con la versión anterior.`
						)}
						{t(`Next build ${dev.candidateId}.`, `Siguiente versión ${dev.candidateId}.`)}
					{:else}
						{t(`Build ${dev.releaseId} for ${liveOrigin}`, `Versión ${dev.releaseId} para ${liveOrigin}`)}
					{/if}
				</p>
				<button class="studio-btn studio-btn-sm" type="button" bind:this={cancel} onclick={() => close()} onkeydown={cancelOnEscape}>
					{pending === 'replace' ? t('Keep current review', 'Mantener revisión') : t('Cancel', 'Cancelar')}
				</button>
				<button class="studio-btn studio-btn-sm studio-btn-primary" type="button" onclick={() => pending && close(pending)} onkeydown={cancelOnEscape}>
					{actionLabel(pending)}
				</button>
			</div>
		{/if}

		{#if dev.releaseId}
			<form class="space-y-2" onsubmit={(event) => { event.preventDefault(); void request('feedback'); }}>
				<label class="block text-xs" for="cubi-dev-note">{t('Feedback for this build', 'Comentarios para esta versión')}</label>
				<textarea class="studio-input w-full" id="cubi-dev-note" rows="2" maxlength="2000" bind:value={note}
					readonly={Boolean(noteRelease && noteRelease !== dev.releaseId)}
					oninput={() => { noteRelease = dev?.releaseId ?? null; }}></textarea>
				{#if note && noteRelease !== dev.releaseId}
					<p class="text-xs" role="status">{t('This draft belongs to the previous build.', 'Este borrador corresponde a la versión anterior.')}</p>
					<button class="studio-btn studio-btn-sm" type="button" onclick={() => { note = ''; noteRelease = null; }}>
						{t('Clear old draft', 'Borrar borrador anterior')}
					</button>
				{/if}
				<button class="studio-btn studio-btn-sm" type="submit"
					disabled={busy || Boolean(pending) || !note.trim() || noteRelease !== dev.releaseId}>
					{t('Save feedback', 'Guardar comentario')}
				</button>
			</form>
		{/if}

		{#if dev.feedback.length}
			<ul class="space-y-2 text-xs" aria-label={t('Saved feedback', 'Comentarios guardados')}>
				{#each dev.feedback as entry}
					<li class="break-words"><span class="font-mono">{entry.releaseId}</span> · {entry.text}</li>
				{/each}
			</ul>
		{/if}
	{/if}
</section>
