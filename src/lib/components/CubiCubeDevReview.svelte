<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import { onMount, tick } from 'svelte';
	import { verifiedDevAccessUrl, verifiedDevOrigin, verifiedDevSetupUrl, type DevMutation, type DevState } from '@open-creator-studio/addon-cubicube-manager/types';

	let { domainId, liveOrigin, controlOrigin, language = $bindable('en') }: {
		domainId: string | null;
		liveOrigin: string;
		controlOrigin: string;
		language?: 'en' | 'es';
	} = $props();
	const endpoint = '/api/plugins/cubicube-manager/dev';
	const buildReadiness = new Set(['DEV_PLAN_UNAVAILABLE', 'DEV_PLAN_INVALID', 'PRIVATE_BUILD_UNAVAILABLE']);
	type Action = DevMutation['action'];
	type Confirmation = 'replace' | 'approve' | 'publish';

	let dev = $state<DevState | null>(null);
	let setupUrl = $state<string | null>(null);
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
	let openingTab: Window | null = null;

	const t = (english: string, spanish: string) => language === 'es' ? spanish : english;
	const revision = (value: DevState) => JSON.stringify([
		value.appId, value.generation, value.activity, value.releaseId, value.candidateId
	]);

	let reviewHost = $derived.by(() => {
		if (!dev?.releaseId) return null;
		const origin = verifiedDevOrigin(dev.host);
		if (!origin) return null;
		try {
			return origin.hostname === new URL(liveOrigin).hostname ? null : origin;
		} catch {
			return null;
		}
	});
	let reviewBlockers = $derived((dev?.blockers ?? []).filter((code) => !buildReadiness.has(code)));
	let buildBlockers = $derived((dev?.blockers ?? []).filter((code) => buildReadiness.has(code)));
	let canApprove = $derived(Boolean(dev?.canPublish && dev.releaseId && reviewBlockers.length === 0));

	onMount(() => {
		active = true;
		void request();
		return () => {
			active = false;
			openingTab?.close();
		};
	});

	function describeIssue(code: string | null): string | undefined {
		switch (code) {
			case 'conflict': return t('Dev changed. Review the latest build and reviewer before trying again.', 'Dev cambió. Revisa la versión y la persona que la está revisando antes de volver a intentarlo.');
			case '401': return t('Sign in to CubiCube to review this app.', 'Inicia sesión en CubiCube para revisar esta aplicación.');
			case '403':
			case 'DEV_FORBIDDEN': return t('Ask the app owner to check your private Dev access and enrollment.', 'Pídele a la persona propietaria que verifique tu acceso y la habilitación de Dev privado.');
			case 'dev_app_not_in_fleet': return t('Refresh the CubiCube fleet and select the app from your signed-in account.', 'Actualiza la lista de CubiCube y selecciona la aplicación desde tu cuenta.');
			case '404':
			case '503':
			case 'DEV_UNAVAILABLE': return t('Private Dev is unavailable for this app. Ask the app owner to check setup in CubiCube.', 'Dev privado no está disponible para esta aplicación. Pídele a la persona propietaria que revise la configuración en CubiCube.');
			case 'popup': return t('Allow Studio to open a new tab, then try Open Dev again.', 'Permite que Studio abra una pestaña y vuelve a intentar Abrir Dev.');
			case 'REVIEW_IN_PROGRESS': return t('A teammate started a review. Refresh before replacing the build.', 'Alguien del equipo inició una revisión. Actualiza antes de reemplazar la versión.');
			case 'PUBLISH_UNAVAILABLE': return t('Publishing is unavailable for this app.', 'La publicación no está disponible para esta aplicación.');
			case 'DEV_PLAN_UNAVAILABLE': return t('Approve a private Dev build plan in CubiCube to enable builds.', 'Aprueba un plan de compilación de Dev privado en CubiCube para habilitar las compilaciones.');
			case 'DEV_PLAN_INVALID': return t('The private Dev build plan no longer matches this app. Review the plan in CubiCube.', 'El plan de compilación de Dev privado ya no coincide con esta aplicación. Revisa el plan en CubiCube.');
			case 'BUILD_UNAVAILABLE':
			case 'PRIVATE_BUILD_UNAVAILABLE':
			case 'PRIVATE_BUILD_QUEUE_UNAVAILABLE': return t('The private build service is unavailable. Refresh to check again.', 'El servicio de compilación privada no está disponible. Actualiza para volver a consultar.');
			case 'PRIVATE_BUILD_REFUSED':
			case 'PRIVATE_BUILD_PLAN_INVALID':
			case 'PRIVATE_BUILD_GRANTS_CHANGED': return t('CubiCube could not prepare this private build. Check the app’s build setup.', 'CubiCube no pudo preparar esta compilación privada. Revisa la configuración de compilación de la aplicación.');
			case 'BUILD_IN_PROGRESS': return t('A private build is already running. Refresh to check for a candidate.', 'Ya hay una compilación privada en curso. Actualiza para buscar una versión candidata.');
			case 'APPROVAL_REQUIRED': return t('Approve the current build before publishing.', 'Aprueba la versión actual antes de publicar.');
			case 'SERVICE_UNAVAILABLE': return t('A required test service is unavailable.', 'Un servicio de prueba requerido no está disponible.');
			case 'STALE_BASE': return t('The build is based on an older revision. Reconcile the source and build again.', 'La versión se basa en una revisión anterior. Reconcilia el código y vuelve a compilar.');
			case 'HOST_UNVERIFIED': return t('CubiCube could not verify the private Dev hostname.', 'CubiCube no pudo verificar el dominio privado de Dev.');
			case 'NO_CANDIDATE': return t('A candidate build is required for Preview.', 'Se requiere una versión candidata para probar.');
		}
	}

	let blockers = $derived([...new Set(reviewBlockers.map((code) => describeIssue(code) ??
		t('A Dev readiness check needs attention. Check the app in CubiCube.', 'Hay una comprobación pendiente. Revisa la aplicación en CubiCube.')
	))]);

	function responseIssue(response: Response, result: { error?: string } | null) {
		if (response.status === 401) return '401';
		const code = result?.error;
		return code && code !== 'dev_unavailable' ? code : String(response.status);
	}

	async function refresh() {
		const response = await fetch(`${endpoint}?domainId=${encodeURIComponent(domainId ?? '')}`, { cache: 'no-store' });
		const result = await response.json().catch(() => null) as {
			ok?: boolean; dev?: DevState; error?: string; setupUrl?: unknown;
		} | null;
		if (active) {
			const expected = domainId && verifiedDevSetupUrl(controlOrigin, domainId, liveOrigin);
			setupUrl = expected && result?.setupUrl === expected ? expected : null;
		}
		if (!response.ok) return responseIssue(response, result);
		if (!result?.ok || !result.dev) return 'unavailable';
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
				const code = responseIssue(response, await response.json().catch(() => null) as { error?: string } | null);
				if (code === 'DEV_STALE' || code === 'REVIEW_IN_PROGRESS' || code === '409' || code === 'dev_conflict') {
					dev = null;
					approved = null;
					await refresh();
					error = code === 'REVIEW_IN_PROGRESS' ? code : 'conflict';
					return;
				}
				error = code;
				if (error === 'APPROVAL_REQUIRED') approved = null;
				if (response.status === 401 || response.status === 403 || response.status >= 500) {
					dev = null;
					approved = null;
				}
				return;
			}
			const result = await response.json() as { ok?: boolean; dev?: DevState; accessUrl?: string };
			if (!result.ok || !result.dev || result.dev.appId !== current.appId) throw new Error('Invalid review state');
			if (action === 'access') {
				const url = verifiedDevAccessUrl(result.accessUrl, current.host);
				if (!url || result.dev.host !== current.host || revision(result.dev) !== revision(current)) {
					error = 'HOST_UNVERIFIED';
					return;
				}
				if (!openingTab || openingTab.closed) {
					error = 'popup';
					return;
				}
				openingTab.location.replace(url);
				openingTab = null;
				return;
			}
			dev = result.dev;
			if (action === 'build') {
				queuedBuild = revision(result.dev);
				buildRequest = null;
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
			openingTab?.close();
			openingTab = null;
			busy = false;
		}
	}

	function openReview() {
		if (!reviewHost || busy || pending) return;
		const tab = window.open('about:blank', '_blank');
		if (!tab) {
			error = 'popup';
			return;
		}
		tab.opener = null;
		const referrerPolicy = tab.document.createElement('meta');
		referrerPolicy.name = 'referrer';
		referrerPolicy.content = 'no-referrer';
		tab.document.head.append(referrerPolicy);
		openingTab = tab;
		void request('access');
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

<section class="space-y-4" aria-label={t('Private Dev', 'Dev privado')} lang={language === 'es' ? 'es-MX' : 'en'}>
	<header class="flex flex-wrap items-center justify-between gap-2">
		<h3 id="cubi-dev-heading" class="text-sm font-semibold" tabindex="-1">{t('Private Dev', 'Dev privado')}</h3>
		<div class="flex flex-wrap gap-2">
			<label class="sr-only" for="cubi-dev-language">{t('Language', 'Idioma')}</label>
			<select id="cubi-dev-language" class="studio-select" bind:value={language}>
				<option value="en" lang="en">English</option>
				<option value="es" lang="es-MX">Español</option>
			</select>
			<button id="cubi-dev-refresh" class="studio-btn studio-btn-sm" type="button"
				disabled={busy || !domainId || Boolean(pending)} onclick={() => request()}>
				{t('Refresh', 'Actualizar')}
			</button>
		</div>
	</header>

	<p class="text-xs">{t('Your team shares one private Dev site for this app.', 'Tu equipo comparte un sitio privado de Dev para esta aplicación.')}</p>

	{#if setupUrl}
		<a href={setupUrl} target="_blank" rel="noopener noreferrer" class="studio-btn studio-btn-sm">
			{t('Review Dev setup in CubiCube', 'Revisar la configuración de Dev en CubiCube')}
		</a>
	{/if}

	{#if !domainId}
		<p class="studio-alert studio-alert-warn" role="status">
			{t('Refresh the CubiCube fleet and select the app from your signed-in account.', 'Actualiza la lista de CubiCube y selecciona la aplicación desde tu cuenta.')}
		</p>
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

		{#if buildBlockers.length}
			<ul class="studio-alert studio-alert-warn list-disc ps-7" aria-label={t('Build readiness', 'Preparación de la compilación')}>
				{#each new Set(buildBlockers) as blocker}<li>{describeIssue(blocker)}</li>{/each}
			</ul>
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
			{#if reviewHost}
				<button class="studio-btn studio-btn-sm" type="button" disabled={busy || Boolean(pending)}
					onclick={openReview}>{t('Open Dev', 'Abrir Dev')}</button>
			{/if}
			{#if dev.canBuild === true}
				<button class="studio-btn studio-btn-sm" type="button"
					disabled={busy || Boolean(pending) || queuedBuild === revision(dev)}
					onclick={() => request('build')}>{t('Build for Dev', 'Compilar para Dev')}</button>
			{/if}
			<button class="studio-btn studio-btn-sm studio-btn-primary" type="button"
				disabled={busy || Boolean(pending) || !dev.canReplace || !dev.candidateId || Boolean(reviewBlockers.length)}
				onclick={preview}>{t('Preview', 'Probar versión')}</button>
			<button class="studio-btn studio-btn-sm" type="button"
				disabled={busy || Boolean(pending) || !dev.releaseId || Boolean(dev.reviewer)}
				onclick={() => request('review')}>{t('Start review', 'Iniciar revisión')}</button>
			<button class="studio-btn studio-btn-sm" type="button"
				disabled={busy || Boolean(pending) || !dev.reviewer}
				onclick={() => request('finish')}>{t('Finish review', 'Terminar revisión')}</button>
			{#if dev.canPublish}
				<button class="studio-btn studio-btn-sm" type="button"
					disabled={busy || Boolean(pending) || !canApprove || approved === revision(dev)}
					onclick={(event) => confirm('approve', event)}>{actionLabel('approve')}</button>
				<button class="studio-btn studio-btn-sm" type="button"
					disabled={busy || Boolean(pending) || !canApprove || approved !== revision(dev)}
					onclick={(event) => confirm('publish', event)}>{actionLabel('publish')}</button>
			{/if}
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
