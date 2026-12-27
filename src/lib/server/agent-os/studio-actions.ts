// SPDX-License-Identifier: MIT
import { INDIVIDUAL_APPROVAL_ACTIONS } from '$lib/studio/individual-approval';
// Unified Zod-validated Studio Action Registry for Agent OS Co-Drive, Streamable HTTP MCP (`/api/mcp`),
// and Stdio MCP (`mcp/server.ts`).
// Enforces Observe Mode, Human Priority Law (`wheelHeldByOperator`), consent gates,
// single-use argument-bound approvals (`operator_confirm`), and SQLite + hub L1/L2/L3 SHA-256 receipts.

import {
	inspectSchema,
	inspectTimeline,
	editSchema,
	applyTimelineEdits,
	sketchSchema,
	sketchStoryboard
} from './editor';
import { mediaCapabilities } from './editor-commands';
import { draftSchema, quoteCloudClip } from '../cloud-clip-service';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
	normalizeSafeCubiOrigin,
	prepareDomainPurchaseApproval
} from '@open-creator-studio/addon-cubicube-manager';
import {
	canonicalPlaylistJson,
	inspectBezzSelection,
	MAX_HANDOFF_BYTES
} from '@open-creator-studio/agent-os/playlist-handoff';
import {
	DELEGATED_APPROVAL_REQUEST_SCHEMA_V1,
	redactScopeAgentId,
	deploymentWindowSchema,
	MAX_DEPLOYMENT_MINUTES,
	hasAnyScopeTargetField,
	hasConcreteScopeTarget,
	SCOPE_TARGET_KEYS,
	sanitizeScopeTarget,
	type AgentOsConsentStore,
	type AgentOsEvent,
	type AgentOsSessionHub,
	type ApprovalPrompt,
	type ApprovalRiskLevel,
	type ApprovalScopeGrant,
	type ApprovalScopeTarget,
	type DelegatedApprovalRequestV1,
	type OaeiReceipt
} from '@open-creator-studio/agent-os';
import { getAgentOsDoorRouter } from '$lib/server/agent-os/hub';
import { z } from 'zod';
import { ARCHIVE_STUDIO_ACTIONS } from '$lib/server/actions/archive-actions';
import { CREATIVE_STUDIO_ACTIONS } from '$lib/server/actions/creative-actions';
import { SERIES_STUDIO_ACTIONS } from '$lib/server/actions/series-actions';
import {
	defineAction,
	type StudioActionDefinition,
	type StudioActionSpec
} from '$lib/server/actions/define-action';
import {
	type ExternalConnectorId,
	installExternalConnector,
	listExternalConnectors
} from '$lib/server/agent-os/agent-connectors';
import { collectStudioLiveContext } from '$lib/server/agent-os/context-builder';
import { notifyMcpApprovalRequested } from '$lib/server/agent-os/desktop-notify';
import { getAgentOsConsentStore, getAgentOsHub } from '$lib/server/agent-os/hub';
import {
	studioDevApplyPatch,
	studioDevCheckoutWorkspace,
	studioDevCommit,
	studioDevDiff,
	studioDevReadFile,
	studioDevSearchCode,
	studioDevStatus,
	studioDevVerifyAsync
} from '$lib/server/agent-os/self-evolution';
import { listActiveCopilotSkills } from '$lib/server/plugins/manager';
import { getStudioStore } from '$lib/server/studio-store';

export type { StudioActionDefinition, StudioActionSpec };

export interface StudioActionResult {
	ok: boolean;
	actionName: string;
	data?: unknown;
	error?: string;
	blockedBy?:
		| 'human_wheel'
		| 'observe_mode'
		| 'approval_required'
		| 'approval_invalid'
		| 'consent_required'
		| 'validation_error';
	approvalPrompt?: ApprovalPrompt;
	approvalScope?: ApprovalScopeGrant;
	approvalScopeId?: string;
	reviewUrl?: string;
	checkoutUrl?: string;
	retryWith?: Record<string, unknown>;
	receipt?: OaeiReceipt;
}

const DOMAIN_CHECKOUT_CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const CANONICAL_DOMAIN_CONTROL_PLANE_ORIGINS = new Set(['https://cubicube.com', 'https://dev.cubicube.com']);

function isLoopbackHost(hostname: string): boolean {
	const h = hostname.toLowerCase();
	return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';
}

export function sanitizeSafeDomainCheckoutUrl(raw: unknown, controlPlaneUrl?: unknown): string | undefined {
	if (typeof raw !== 'string') return undefined;
	const trimmed = raw.trim();
	if (!trimmed || DOMAIN_CHECKOUT_CONTROL_CHARS_RE.test(trimmed)) return undefined;
	const beforeQueryOrHash = trimmed.split(/[?#]/, 1)[0] ?? '';
	if (beforeQueryOrHash.includes('\\')) return undefined;
	try {
		const parsed = new URL(trimmed);
		if (parsed.username || parsed.password) return undefined;
		if (parsed.origin === 'https://checkout.stripe.com') {
			return parsed.toString();
		}
		if (typeof controlPlaneUrl === 'string' && controlPlaneUrl.trim()) {
			const cpRaw = controlPlaneUrl.trim();
			const cpParsed = new URL(/^https?:\/\//i.test(cpRaw) ? cpRaw : `https://${cpRaw}`);
			const isCanonicalOrLoopback =
				CANONICAL_DOMAIN_CONTROL_PLANE_ORIGINS.has(cpParsed.origin) || isLoopbackHost(cpParsed.hostname);
			if (
				!cpParsed.username &&
				!cpParsed.password &&
				isCanonicalOrLoopback &&
				parsed.origin === cpParsed.origin &&
				(parsed.protocol === 'https:' || (parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname)))
			) {
				return parsed.toString();
			}
			return undefined;
		}
		if (parsed.protocol === 'https:' && CANONICAL_DOMAIN_CONTROL_PLANE_ORIGINS.has(parsed.origin)) {
			return parsed.toString();
		}
		return undefined;
	} catch {
		return undefined;
	}
}

export function sanitizeSafeBillingPortalUrl(raw: unknown): string | undefined {
	if (typeof raw !== 'string') return undefined;
	if (DOMAIN_CHECKOUT_CONTROL_CHARS_RE.test(raw)) return undefined;
	const trimmed = raw.trim();
	if (!trimmed) return undefined;
	const beforeQueryOrHash = trimmed.split(/[?#]/, 1)[0] ?? '';
	if (beforeQueryOrHash.includes('\\')) return undefined;
	if (!beforeQueryOrHash.toLowerCase().startsWith('https://')) return undefined;
	const afterScheme = beforeQueryOrHash.slice('https://'.length);
	const firstSlashIdx = afterScheme.indexOf('/');
	const rawAuthority = firstSlashIdx === -1 ? afterScheme : afterScheme.slice(0, firstSlashIdx);
	if (!rawAuthority || rawAuthority.includes('@')) return undefined;
	try {
		const parsed = new URL(trimmed);
		if (parsed.username || parsed.password) return undefined;
		if (
			parsed.protocol === 'https:' &&
			parsed.hostname === 'billing.stripe.com' &&
			parsed.port === '' &&
			parsed.origin === 'https://billing.stripe.com'
		) {
			return parsed.toString();
		}
		return undefined;
	} catch {
		return undefined;
	}
}

const VALID_LOOPBACK_REVIEW_BASE_RE = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::(\d{1,5}))?$/;

export function resolveStudioReviewBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
	const explicit = env.OPEN_CREATOR_STUDIO_URL?.trim().replace(/\/+$/, '');
	if (explicit && !/["'\\\r\n\0-\x1f\x7f]/.test(explicit)) {
		const m = VALID_LOOPBACK_REVIEW_BASE_RE.exec(explicit);
		if (m) {
			if (m[2] === undefined) return explicit;
			const port = Number(m[2]);
			if (Number.isInteger(port) && port >= 1 && port <= 65535) return explicit;
		}
	}
	const rawHost = env.HOST?.trim().toLowerCase() ?? '';
	const host =
		rawHost === 'localhost' || rawHost === '127.0.0.1' || rawHost === '[::1]'
			? rawHost
			: rawHost === '::1'
				? '[::1]'
				: '127.0.0.1';
	const parsedPort = Number(env.PORT);
	const port = Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535 ? parsedPort : 5185;
	return `http://${host}:${port}`;
}

export function buildApprovalReviewUrl(approvalId: string, env: NodeJS.ProcessEnv = process.env): string {
	return `${resolveStudioReviewBaseUrl(env)}/?codrive=1&approval=${encodeURIComponent(approvalId)}`;
}

export const NON_BUNDLEABLE_ACTIONS = new Set(INDIVIDUAL_APPROVAL_ACTIONS);

const DOMAIN_RESULT_ENVELOPE_ACTIONS = new Set([
	'cubicube_purchase_domain',
	'cubicube_preview_domain_purchase',
	'cubicube_search_domains',
	'cubicube_get_domain_order_status',
	'cubicube_open_billing_portal'
]);

const CONTROL_PLANE_SCOPED_ACTIONS = new Set([
	'cubicube_request_handoff',
	'cubicube_receive_handoff',
	'cubicube_report_handoff',
	'cubi_code_pull',
	'cubi_code_push_preview',
	'cubi_code_promote_preview',
	'cubi_code_rollback',
	'cubicube_hydrate_fleet',
	'cubicube_deploy_stack',
	'cubicube_start_flow_session',
	'cubicube_manage_url_forward',
	'cubicube_create_dns_record',
	'cubicube_delete_dns_record',
	'cubicube_prepare_subdomain',
	'cubicube_enable_www'
]);

const RISK_ORDER: Record<ApprovalRiskLevel, number> = {
	low: 1,
	medium: 2,
	high: 3,
	critical: 4
};

export function isIndividualConfirmationForced(actionName: string, args: Record<string, unknown>): boolean {
	if (NON_BUNDLEABLE_ACTIONS.has(actionName)) return true;
	if (actionName === 'cubicube_deploy_stack' && args.replaceConfirmed === true) {
		return true;
	}
	return false;
}

export function buildRelatedScopeSuggestion(
	actionName: string,
	args: Record<string, unknown>
): {
	label: string;
	summary: string;
	allowedActions: string[];
	target?: ApprovalScopeTarget;
	maxRiskLevel: ApprovalRiskLevel;
	includesHighRisk: boolean;
} | null {
	if (isIndividualConfirmationForced(actionName, args)) return null;
	const actionDef = getStudioAction(actionName);
	if (!actionDef?.mutates) return null;

	const domainId =
		typeof args.domainId === 'string' && args.domainId.trim() ? args.domainId.trim() : undefined;
	const domainName =
		typeof args.domainName === 'string' && args.domainName.trim() ? args.domainName.trim() : undefined;
	const siteUrl = typeof args.siteUrl === 'string' && args.siteUrl.trim() ? args.siteUrl.trim() : undefined;
	const controlPlaneUrl =
		typeof args.controlPlaneUrl === 'string' && args.controlPlaneUrl.trim()
			? args.controlPlaneUrl.trim()
			: undefined;
	const projectId =
		typeof args.projectId === 'string' && args.projectId.trim() ? args.projectId.trim() : undefined;
	const workspaceDir =
		typeof args.workspaceDir === 'string' && args.workspaceDir.trim() ? args.workspaceDir.trim() : undefined;

	let label = `Allow ${actionName.replace(/^(studio_|cubi_code_|cubicube_)/, '').replace(/_/g, ' ')}`;
	let summary = `Allow repeated runs of ${actionName} within this bounded scope.`;
	let allowedActions: string[] = [actionName];
	let rawTarget: ApprovalScopeTarget | undefined = {
		...(domainId ? { domainId } : {}),
		...(domainName ? { domainName } : {}),
		...(siteUrl ? { siteUrl } : {}),
		...(controlPlaneUrl ? { controlPlaneUrl } : {}),
		...(projectId ? { projectId } : {}),
		...(workspaceDir ? { workspaceDir } : {})
	};

	if (actionName === 'cubi_code_pull') {
		label = 'CubiCube Workspace Edit & Preview';
		summary =
			'Allow pulling workspace files and building isolated preview builds (live promote still confirms separately).';
		allowedActions = ['cubi_code_pull', 'cubi_code_push_preview'];
		rawTarget = {
			...(domainId ? { domainId } : {}),
			...(workspaceDir ? { workspaceDir } : {}),
			...(controlPlaneUrl ? { controlPlaneUrl } : {})
		};
	} else if (actionName === 'cubi_code_push_preview') {
		if (domainId) {
			label = 'CubiCube Workspace Edit & Preview';
			summary =
				'Allow pulling workspace files and building isolated preview builds (live promote still confirms separately).';
			allowedActions = ['cubi_code_pull', 'cubi_code_push_preview'];
			rawTarget = {
				domainId,
				...(workspaceDir ? { workspaceDir } : {}),
				...(controlPlaneUrl ? { controlPlaneUrl } : {})
			};
		} else {
			label = 'CubiCube Preview Builds';
			summary = 'Allow building isolated preview builds for this local workspace directory.';
			allowedActions = ['cubi_code_push_preview'];
			rawTarget = {
				...(workspaceDir ? { workspaceDir } : {}),
				...(controlPlaneUrl ? { controlPlaneUrl } : {})
			};
		}
	} else if (actionName === 'cubicube_start_flow_session') {
		label = domainId ? 'CubiCube Flow & Deploy' : 'CubiCube Build Flow Start';
		summary = domainId
			? 'Allow starting the Build Flow session and queueing deployment (destructive replace still confirms separately).'
			: 'Allow starting or resuming Build Flow sessions.';
		allowedActions = domainId
			? ['cubicube_start_flow_session', 'cubicube_deploy_stack']
			: ['cubicube_start_flow_session'];
		rawTarget = {
			...(domainId ? { domainId } : {}),
			...(controlPlaneUrl ? { controlPlaneUrl } : {})
		};
	} else if (actionName === 'cubicube_deploy_stack') {
		const hasSubdomainFields = Boolean(
			(typeof args.subdomainName === 'string' && args.subdomainName.trim()) ||
				(typeof args.parentDomainId === 'string' && args.parentDomainId.trim()) ||
				(typeof args.parentDomainName === 'string' && args.parentDomainName.trim())
		);
		if (hasSubdomainFields) return null;
		label = 'CubiCube Stack Deploy';
		summary = 'Allow queueing deployments for this domain (destructive replace still confirms separately).';
		allowedActions =
			domainId && !domainName
				? ['cubicube_start_flow_session', 'cubicube_deploy_stack']
				: ['cubicube_deploy_stack'];
		rawTarget = {
			...(domainId ? { domainId } : {}),
			...(domainName ? { domainName } : {}),
			...(controlPlaneUrl ? { controlPlaneUrl } : {})
		};
	} else if (actionName === 'studio_ocme_upload_publish') {
		label = 'OCME Upload & Publish';
		summary = 'Allow uploading and registering media from this project onto OCME.';
		allowedActions = ['studio_ocme_upload_publish'];
		rawTarget = {
			...(projectId ? { projectId } : {}),
			...(siteUrl ? { siteUrl } : {})
		};
	} else if (actionName === 'studio_upload_owned_media') {
		label = 'Private Owned-Media Upload Batch';
		summary = 'Allow uploading private unregistered MP4 masters to this paired Creator Cubi library.';
		allowedActions = ['studio_upload_owned_media'];
		rawTarget = {
			...(projectId ? { projectId } : {}),
			...(siteUrl ? { siteUrl } : {})
		};
	} else if (
		actionName === 'studio_publish_showrunner' ||
		actionName === 'studio_batch_publish_showrunners'
	) {
		label = 'Showrunner Distribution';
		summary = 'Allow publishing releases to this Showrunner target.';
		allowedActions = ['studio_publish_showrunner', 'studio_batch_publish_showrunners'];
		rawTarget = {
			...(siteUrl ? { siteUrl } : {})
		};
	} else if (
		actionName === 'studio_update_scene' ||
		actionName === 'studio_render_timeline' ||
		actionName === 'studio_render_director_cut'
	) {
		label = 'Studio Scene Edit & Render';
		summary = 'Allow updating scenes and rendering local masters within the active project.';
		allowedActions = ['studio_update_scene', 'studio_render_timeline', 'studio_render_director_cut'];
		rawTarget = {
			...(projectId ? { projectId } : {})
		};
	}

	const sanitizedTarget = sanitizeScopeTarget(rawTarget);

	let maxRisk: ApprovalRiskLevel = 'low';
	let includesHighRisk = false;
	for (const name of allowedActions) {
		const def = getStudioAction(name);
		if (!def) continue;
		if (RISK_ORDER[def.riskLevel] > RISK_ORDER[maxRisk]) {
			maxRisk = def.riskLevel;
		}
		if (def.riskLevel === 'high' || def.riskLevel === 'critical' || def.alwaysConfirm) {
			includesHighRisk = true;
		}
	}

	// Fail closed: high-risk scopes MUST retain at least one concrete domain/site/project/workspace target
	if (includesHighRisk && !hasConcreteScopeTarget(sanitizedTarget)) {
		return null;
	}

	return {
		label,
		summary,
		allowedActions,
		...(sanitizedTarget && hasAnyScopeTargetField(sanitizedTarget) ? { target: sanitizedTarget } : {}),
		maxRiskLevel: maxRisk,
		includesHighRisk
	};
}

const CORE_STUDIO_ACTIONS: StudioActionDefinition[] = [
	defineAction({
		name: 'studio_get_timeline',
		description:
			'Inspect the current timeline revision, timing, clips and mix. Optionally filter a range or paginate. Omits source paths and private notes.',
		category: 'timeline',
		mutates: false,
		authorityTier: 'observe',
		riskLevel: 'low',
		schema: inspectSchema,
		run: inspectTimeline
	}),
	defineAction({
		name: 'studio_sketch_storyboard',
		description:
			'Sketch a beat-aligned storyboard from a short idea and project BPM, optionally within a selected range. Returns a draft only. No generated assets, uploads or writes.',
		category: 'timeline',
		mutates: false,
		authorityTier: 'observe',
		riskLevel: 'low',
		schema: sketchSchema,
		run: sketchStoryboard
	}),
	defineAction({
		name: 'studio_inspect_playlist_handoff',
		description:
			'Validate a pathless Bezz playlist JSON document for Open Creator. Returns counts and a digest only. No peer authentication, file access, staging, approval or timeline changes.',
		category: 'media',
		mutates: false,
		authorityTier: 'observe',
		riskLevel: 'low',
		schema: z.strictObject({ document: z.string().min(1).max(MAX_HANDOFF_BYTES) }),
		run: ({ document }) => {
			const result = inspectBezzSelection(document);
			if (!result.ok) throw new Error(result.error);
			const { playlist } = result.value;
			return {
				status: 'inspected',
				untrusted: true,
				executed: false,
				itemCount: playlist.item_count,
				totalBytes: playlist.total_bytes,
				payloadSha256: createHash('sha256').update(canonicalPlaylistJson(result.value)).digest('hex')
			};
		}
	}),
	defineAction({
		name: 'studio_media_capabilities',
		description:
			'Find built-in, local model and cloud options for images, video, songs, music, effects, dialogue and voice. Reports file detection and next checks without testing credentials or sending media.',
		category: 'media',
		mutates: false,
		authorityTier: 'observe',
		riskLevel: 'low',
		schema: z.strictObject({}),
		run: mediaCapabilities
	}),
	defineAction({
		name: 'studio_apply_timeline_edits',
		description:
			'Apply up to 12 clip adjustments as one undoable change after individual review. Inspect the timeline first and supply its expectedRevision. Use gain, mute and fades for audio, or captions, transitions and FX for video.',
		category: 'timeline',
		mutates: true,
		authorityTier: 'operator_confirm',
		alwaysConfirm: true,
		riskLevel: 'medium',
		requiredConsent: 'safe_local_writes',
		schema: editSchema,
		run: applyTimelineEdits
	}),
	defineAction({
		name: 'studio_list_projects',
		description: 'List local Human Creativity Studio projects, scenes, and revisions.',
		category: 'project',
		mutates: false,
		authorityTier: 'observe',
		riskLevel: 'low',
		schema: z.object({}),
		run: () => {
			const projects = getStudioStore().listProjects();
			return projects.map((p) => ({
				id: p.id,
				slug: p.slug,
				title: p.title,
				revision: p.revision,
				sceneCount: p.scenes.length,
				targetLufs: p.targetLufs
			}));
		}
	}),
	defineAction({
		name: 'studio_get_project',
		description: 'Get full project details including scenes, splits, and timeline summary.',
		category: 'project',
		mutates: false,
		authorityTier: 'observe',
		riskLevel: 'low',
		schema: z.object({ projectId: z.string().min(1) }),
		run: (args) => {
			const store = getStudioStore();
			const project = store.getProject(args.projectId);
			if (!project) throw new Error(`project_not_found:${args.projectId}`);
			const timeline = store.getTimeline(project.id);
			return { project, timeline };
		}
	}),
	defineAction({
		name: 'studio_navigate_station',
		description:
			'Navigate the active studio workspace to a station (lab, editor, audio, splits, publish, or plugin station ID).',
		category: 'navigation',
		mutates: false,
		authorityTier: 'observe',
		riskLevel: 'low',
		spotlightTarget: 'station-nav',
		schema: z.object({
			station: z.string().min(1).max(64)
		}),
		run: (args, { hub }) => {
			hub.emitUiCommand('studio.navigateStation', { station: args.station });
			return { station: args.station };
		}
	}),
	defineAction({
		name: 'studio_switch_skin',
		description:
			'Switch the hot-reloadable studio skin (midnight-console, analog-tape, cobalt-broadcast, or custom skin ID).',
		category: 'navigation',
		mutates: false,
		authorityTier: 'observe',
		riskLevel: 'low',
		spotlightTarget: 'skin-picker',
		schema: z.object({
			skinId: z.string().min(1).max(64)
		}),
		run: (args, { hub }) => {
			hub.emitUiCommand('studio.setSkin', { skinId: args.skinId });
			return { skinId: args.skinId };
		}
	}),
	defineAction({
		name: 'studio_codrive_get_state',
		description:
			'Inspect live OAEI 2.0 Co-Drive state: autonomy mode, operator wheel lock, station, active project, pending approvals, pending choices, and active add-on skills.',
		category: 'navigation',
		mutates: false,
		authorityTier: 'observe',
		riskLevel: 'low',
		schema: z.object({}),
		run: (_args, { hub }) => ({
			...collectStudioLiveContext(hub),
			activeSkills: listActiveCopilotSkills().map((s) => ({
				id: s.id,
				name: s.name,
				description: s.description
			}))
		})
	}),
	defineAction({
		name: 'studio_codrive_wait_signal',
		description:
			'Wait for the next Co-Drive operator event, approval decision, choice answer, or UI signal (long-poll up to 120s).',
		category: 'navigation',
		mutates: false,
		authorityTier: 'observe',
		riskLevel: 'low',
		defaultTimeoutMs: 130_000,
		maxTimeoutMs: 135_000,
		schema: z.object({
			timeoutMs: z.number().int().min(250).max(120_000).optional(),
			sinceSeq: z.number().int().min(0).optional(),
			types: z
				.array(
					z.enum([
						'APPROVAL_DECIDED',
						'APPROVAL_SCOPE_UPDATED',
						'CHOICE_ANSWERED',
						'TEXT_MESSAGE',
						'WHEEL_STATE',
						'MODE_CHANGED',
						'TELEMETRY_UPDATE',
						'DOOR_PRESENCE_UPDATE',
						'DELEGATED_APPROVAL_UPDATED',
						'PLAYLIST_REVIEW_UPDATED',
						'SIGNAL'
					])
				)
				.optional()
		}),
		run: async (args, { hub, signal }) => {
			const res = await hub.waitForSignal({
				timeoutMs: args.timeoutMs ?? 10_000,
				sinceSeq: args.sinceSeq,
				types: args.types,
				signal
			});
			return {
				timedOut: res.timedOut,
				latestSeq: res.latestSeq,
				events: res.events.map((evt: AgentOsEvent) => {
					const p = evt.payload ?? {};
					const promptObj = p.prompt as { id?: string; actionName?: string; status?: string } | undefined;
					const scopeObj = p.scope as { id?: string; label?: string; status?: string } | undefined;
					const choiceObj = p.choice as
						| { id?: string; status?: string; selectedOptionId?: string }
						| undefined;
					return {
						type: evt.type,
						seq: evt.seq,
						timestamp: evt.timestamp,
						...(promptObj
							? {
									promptId: promptObj.id,
									actionName: promptObj.actionName,
									status: promptObj.status
								}
							: {}),
						...(scopeObj
							? {
									scopeId: scopeObj.id,
									label: scopeObj.label,
									status: scopeObj.status
								}
							: {}),
						...(choiceObj
							? {
									choiceId: choiceObj.id,
									status: choiceObj.status,
									selectedOptionId: choiceObj.selectedOptionId
								}
							: {}),
						...(typeof p.mode === 'string' ? { mode: p.mode } : {}),
						...(typeof p.wheelHeldByOperator === 'boolean'
							? { wheelHeldByOperator: p.wheelHeldByOperator }
							: {}),
						...(typeof p.signal === 'string' ? { signal: p.signal } : {})
					};
				})
			};
		}
	}),
	defineAction({
		name: 'studio_codrive_point',
		description:
			'Point the Co-Drive presence spotlight at a UI target anchor (e.g., station-nav, scene-inspector, timeline-workbench, station-cubicubes) with an optional label.',
		category: 'navigation',
		mutates: false,
		authorityTier: 'observe',
		riskLevel: 'low',
		requiredConsent: 'live_telemetry_spotlight',
		schema: z.object({
			target: z.string().min(1).max(80),
			label: z.string().max(120).optional(),
			itemId: z.string().max(80).optional(),
			active: z.boolean().optional()
		}),
		run: (args, { hub }) => {
			const spotlight = hub.setSpotlight({
				target: args.target,
				label: args.label ?? args.target,
				itemId: args.itemId ?? null,
				active: args.active ?? true
			});
			return { spotlight };
		}
	}),
	defineAction({
		name: 'studio_codrive_player',
		description:
			'Control the studio timeline preview transport (play, pause, toggle, stop, or seek to timeSec).',
		category: 'timeline',
		mutates: false,
		authorityTier: 'observe',
		riskLevel: 'low',
		spotlightTarget: 'timeline-workbench',
		schema: z.object({
			action: z.enum(['play', 'pause', 'toggle', 'stop', 'seek']),
			timeSec: z.number().min(0).max(86_400).optional()
		}),
		run: (args, { hub }) => {
			if (hub.isWheelHeldByOperator()) {
				throw new Error('operator_holds_wheel');
			}
			hub.emitUiCommand('studio.player', {
				action: args.action,
				...(typeof args.timeSec === 'number' ? { timeSec: args.timeSec } : {})
			});
			return { action: args.action, timeSec: args.timeSec ?? null };
		}
	}),
	defineAction({
		name: 'studio_codrive_say',
		description: 'Post a concise message directly into the Co-Drive thread for the operator.',
		category: 'navigation',
		mutates: false,
		authorityTier: 'observe',
		riskLevel: 'low',
		schema: z.object({
			text: z.string().min(1).max(2000)
		}),
		run: (args, { hub }) => {
			const message = hub.addMessage({ role: 'agent', text: args.text.trim() });
			return { messageId: message.id, timestamp: message.timestamp };
		}
	}),
	defineAction({
		name: 'studio_codrive_ask',
		description:
			'Ask the operator a structured multiple-choice question with clickable option buttons in Co-Drive.',
		category: 'navigation',
		mutates: false,
		authorityTier: 'observe',
		riskLevel: 'low',
		schema: z.object({
			question: z.string().min(1).max(400),
			options: z
				.array(
					z.object({
						id: z.string().min(1).max(64),
						label: z.string().min(1).max(120),
						description: z.string().max(240).optional(),
						value: z.string().max(240).optional()
					})
				)
				.min(2)
				.max(6)
		}),
		run: (args, { hub }) => {
			const choice = hub.requestChoice({
				question: args.question,
				options: args.options
			});
			return { choice };
		}
	}),
	defineAction({
		name: 'studio_codrive_request_scope',
		description:
			'Request a clear, bounded operator approval scope (`scp_*`) authorizing multiple related actions (up to maxCalls and durationMinutes) for a specific domain/project target instead of prompting on every step. For Pegasus deployments only, use deploymentWindow with explicit controlPlaneUrl and existing domainIds instead of target for up to 480 minutes. Supply the origin on each deploy.',
		category: 'navigation',
		mutates: false,
		authorityTier: 'observe',
		riskLevel: 'low',
		schema: z.object({
			label: z.string().min(3).max(120),
			summary: z.string().min(5).max(400),
			actions: z.array(z.string().min(1).max(80)).min(1).max(16),
			target: z
				.object({
					domainId: z.string().min(1).max(120).optional(),
					domainName: z.string().min(3).max(253).optional(),
					siteUrl: z.string().url().max(300).optional(),
					controlPlaneUrl: z.string().url().max(300).optional(),
					projectId: z.string().min(1).max(120).optional(),
					workspaceDir: z.string().min(1).max(400).optional()
				})
				.optional(),
			deploymentWindow: deploymentWindowSchema.optional(),
			durationMinutes: z.number().int().min(5).max(MAX_DEPLOYMENT_MINUTES).optional(),
			maxCalls: z.number().int().min(1).max(100).optional()
		}),
		run: (args, { hub, agentId, approvalSource }) => {
			const normalizedActions = Array.from(new Set(args.actions.map((a) => a.trim()).filter(Boolean)));
			if (normalizedActions.length === 0) {
				throw new Error('scope_actions_required');
			}
			let maxRisk: ApprovalRiskLevel = 'low';
			let includesHighRisk = false;
			for (const name of normalizedActions) {
				if (NON_BUNDLEABLE_ACTIONS.has(name)) {
					throw new Error(`action_not_bundleable:${name}`);
				}
				const actionDef = getStudioAction(name);
				if (!actionDef) {
					throw new Error(`unknown_action_in_scope:${name}`);
				}
				if (!actionDef.mutates) {
					throw new Error(`readonly_action_does_not_need_scope:${name}`);
				}
				if (RISK_ORDER[actionDef.riskLevel] > RISK_ORDER[maxRisk]) {
					maxRisk = actionDef.riskLevel;
				}
				if (actionDef.riskLevel === 'high' || actionDef.riskLevel === 'critical' || actionDef.alwaysConfirm) {
					includesHighRisk = true;
				}
			}
			const sanitizedTarget = sanitizeScopeTarget(args.target);
			if (args.target) {
				for (const key of SCOPE_TARGET_KEYS) {
					if (Object.hasOwn(args.target, key) && args.target[key] !== undefined) {
						if (!sanitizedTarget || sanitizedTarget[key] === undefined) {
							throw new Error('invalid_scope_target');
						}
					}
				}
			}
			if (args.deploymentWindow && args.target !== undefined) throw new Error('invalid_deployment_window');
			if (!args.deploymentWindow && (args.durationMinutes ?? 45) > 120)
				throw new Error('deployment_window_required');
			if (includesHighRisk && !args.deploymentWindow && !hasConcreteScopeTarget(sanitizedTarget)) {
				throw new Error('high_risk_scope_requires_target');
			}
			const ttlMs = (args.durationMinutes ?? 45) * 60_000;
			const scope = hub.requestApprovalScope({
				label: args.label,
				summary: args.summary,
				allowedActions: normalizedActions,
				target: sanitizedTarget,
				deploymentWindow: args.deploymentWindow,
				maxRiskLevel: maxRisk,
				includesHighRisk,
				maxCalls: args.maxCalls ?? 25,
				ttlMs,
				source: approvalSource ?? 'ui',
				agentId
			});
			if (approvalSource === 'mcp') {
				notifyMcpApprovalRequested({
					kind: 'scope',
					target: { sessionId: hub.sessionId, id: scope.id, createdAt: scope.createdAt },
					deployment: Boolean(scope.deploymentWindow),
					actionCount: normalizedActions.length
				});
			}
			return {
				scope: redactScopeAgentId(scope),
				reviewUrl: buildApprovalReviewUrl(scope.id),
				waitHint:
					'Operator can now approve this scope in Studio Co-Drive. Wait via `studio_codrive_wait_signal` (types: ["APPROVAL_SCOPE_UPDATED"], timeoutMs: 120000), then call the allowed tools directly (matching target + same Mcp-Session-Id) or pass `_approvalScopeId`.'
			};
		}
	}),
	defineAction({
		name: 'studio_door_status',
		description:
			'Inspect the active HITL Door presence, Privacy Shield state, Ed25519 Door public key, and pending cross-app delegated approval count.',
		category: 'navigation',
		mutates: false,
		authorityTier: 'observe',
		riskLevel: 'low',
		schema: z.object({}),
		run: () => getAgentOsDoorRouter().getStatus()
	}),
	defineAction({
		name: 'studio_door_request_approval',
		description:
			'Submit a delegated approval request for operator review in Vela. The wait signal provides a notification only. Only the operator receives a signed grant.',
		category: 'navigation',
		mutates: false,
		authorityTier: 'codrive_safe',
		riskLevel: 'low',
		annotations: {
			readOnlyHint: false,
			destructiveHint: false,
			idempotentHint: false,
			openWorldHint: false
		},
		schema: z.object({
			request_id: z.string().min(6).max(80).optional(),
			peer_app: z.string().min(1).max(64),
			peer_agent: z.string().min(1).max(64),
			delegate_principal: z.string().min(1).max(160),
			audience: z.string().min(1).max(160),
			gate_tier: z.enum(['SessionBatchGrant', 'ExceptionGate']),
			action_name: z.string().min(1).max(96),
			summary: z.string().min(1).max(400),
			requested_scopes: z.array(z.string().min(1).max(120)).min(1).max(32),
			max_ops: z.number().int().min(1).max(100).optional(),
			ttl_ms: z.number().int().min(60_000).max(7_200_000).optional(),
			privacy_tier: z.enum(['standard', 'confidential', 'local_only', 'existence_hidden']).optional(),
			txn_context_hash: z
				.string()
				.regex(/^[a-f0-9]{64}$/)
				.optional(),
			coar_assurance_rung: z.number().int().min(0).max(4).optional(),
			delegation_chain: z.array(z.record(z.string(), z.unknown())).max(10).optional()
		}),
		run: (args, { hub, approvalSource }) => {
			const router = getAgentOsDoorRouter();
			const payload: DelegatedApprovalRequestV1 = {
				schema: DELEGATED_APPROVAL_REQUEST_SCHEMA_V1,
				request_id: args.request_id,
				peer_app: args.peer_app,
				peer_agent: args.peer_agent,
				delegate_principal: args.delegate_principal,
				audience: args.audience,
				gate_tier: args.gate_tier,
				action_name: args.action_name,
				summary: args.summary,
				requested_scopes: args.requested_scopes,
				max_ops: args.max_ops,
				ttl_ms: args.ttl_ms,
				privacy_tier: args.privacy_tier,
				txn_context_hash: args.txn_context_hash,
				coar_assurance_rung: args.coar_assurance_rung,
				delegation_chain: args.delegation_chain as DelegatedApprovalRequestV1['delegation_chain']
			};
			const res = router.submitDelegatedApproval(payload);
			if (!res.ok) {
				throw new Error(`${res.errorCode}:${res.reason}`);
			}
			hub.emitDoorEvent('DELEGATED_APPROVAL_UPDATED', {
				requestId: res.record.id,
				status: res.record.status,
				peerApp: res.record.peerApp,
				peerAgent: res.record.peerAgent
			});
			if (approvalSource === 'mcp' && res.record.status === 'pending') {
				notifyMcpApprovalRequested({
					kind: 'delegated',
					target: { sessionId: hub.sessionId, id: res.record.id, createdAt: res.record.createdAt }
				});
			}
			return {
				ok: true,
				record: res.record,
				waitHint:
					'Use `studio_codrive_wait_signal` with DELEGATED_APPROVAL_UPDATED to detect updates. Each event includes the type, sequence number and timestamp only. It cannot identify a request, confirm approval or grant execution authority.'
			};
		}
	}),
	defineAction({
		name: 'studio_search_tools',
		description:
			'Search all registered core and add-on studio tools and Copilot skills by keyword or category.',
		category: 'navigation',
		mutates: false,
		authorityTier: 'observe',
		riskLevel: 'low',
		schema: z.object({
			query: z.string().max(120).optional(),
			category: z.string().max(40).optional()
		}),
		run: (args) => {
			const q = (args.query ?? '').trim().toLowerCase();
			const cat = (args.category ?? '').trim().toLowerCase();
			const tools = listAllStudioActions()
				.filter((t) => {
					if (cat && t.category.toLowerCase() !== cat) return false;
					if (!q) return true;
					return (
						t.name.toLowerCase().includes(q) ||
						t.description.toLowerCase().includes(q) ||
						t.category.toLowerCase().includes(q)
					);
				})
				.map((t) => ({
					name: t.name,
					category: t.category,
					mutates: t.mutates,
					authorityTier: t.authorityTier,
					riskLevel: t.riskLevel,
					description: t.description
				}));
			const skills = listActiveCopilotSkills()
				.filter((s) => {
					if (!q) return true;
					return (
						s.id.toLowerCase().includes(q) ||
						s.name.toLowerCase().includes(q) ||
						s.description.toLowerCase().includes(q)
					);
				})
				.map((s) => ({
					id: s.id,
					name: s.name,
					description: s.description
				}));
			return { toolCount: tools.length, tools, skills };
		}
	}),
	defineAction({
		name: 'studio_update_scene',
		description:
			'Update a scene title, BPM, musical key, caption cue, or production notes with revision fencing.',
		category: 'project',
		mutates: true,
		authorityTier: 'codrive_safe',
		riskLevel: 'medium',
		requiredConsent: 'safe_local_writes',
		spotlightTarget: 'scene-inspector',
		schema: z.object({
			projectId: z.string().min(1),
			sceneId: z.string().min(1),
			expectedRevision: z.number().int().positive(),
			patch: z.object({
				title: z.string().min(1).max(160).optional(),
				bpm: z.number().min(40).max(240).optional(),
				musicalKey: z.string().max(24).optional(),
				captionCue: z.string().max(320).optional(),
				productionNotes: z.string().max(1200).optional(),
				paletteId: z.string().max(64).optional()
			})
		}),
		run: (args) => {
			const res = getStudioStore().updateScene(
				args.projectId,
				args.sceneId,
				args.expectedRevision,
				args.patch
			);
			if (!res.ok) throw new Error(`scene_update_failed:${res.status}`);
			return { revision: res.project.revision, sceneId: args.sceneId };
		}
	}),
	defineAction({
		name: 'studio_list_connectors',
		description:
			'Inspect detected external MCP desktop/CLI clients (Claude, Codex, Gemini, Cursor, Antigravity, Windsurf, VS Code, OpenCode, Pi).',
		category: 'connectors',
		mutates: false,
		authorityTier: 'observe',
		riskLevel: 'low',
		schema: z.object({}),
		run: () => listExternalConnectors()
	}),
	defineAction({
		name: 'studio_install_connector',
		description:
			'Register Human Creativity Studio MCP into an external agent client config with atomic .bak backup.',
		category: 'connectors',
		mutates: true,
		authorityTier: 'operator_confirm',
		riskLevel: 'high',
		alwaysConfirm: true,
		requiredConsent: 'external_mcp_register',
		schema: z.object({
			connectorId: z.enum([
				'claude-desktop',
				'claude-code',
				'gemini-cli',
				'codex-cli',
				'cursor',
				'antigravity',
				'windsurf',
				'vscode',
				'opencode',
				'pi'
			])
		}),
		run: (args) => installExternalConnector(args.connectorId as ExternalConnectorId)
	}),
	defineAction({
		name: 'studio_dev_status',
		description:
			'Inspect self-extensibility git branch, isolated worktrees, dirty files, and last verification receipt.',
		category: 'self-dev',
		mutates: false,
		authorityTier: 'observe',
		riskLevel: 'low',
		schema: z.object({ repoRoot: z.string().optional() }),
		run: (args) => studioDevStatus(args.repoRoot)
	}),
	defineAction({
		name: 'studio_dev_search_code',
		description: 'Search source code inside the repository or an isolated self-dev worktree.',
		category: 'self-dev',
		mutates: false,
		authorityTier: 'observe',
		riskLevel: 'low',
		schema: z.object({
			query: z.string().min(1).max(200),
			pathPrefix: z.string().optional(),
			maxResults: z.number().int().min(1).max(200).optional(),
			worktreePath: z.string().optional()
		}),
		run: (args) => studioDevSearchCode(args)
	}),
	defineAction({
		name: 'studio_dev_read_file',
		description: 'Read a path-contained file slice from the repo or isolated self-dev worktree.',
		category: 'self-dev',
		mutates: false,
		authorityTier: 'observe',
		riskLevel: 'low',
		schema: z.object({
			filePath: z.string().min(1),
			startLine: z.number().int().min(1).optional(),
			endLine: z.number().int().min(1).optional(),
			worktreePath: z.string().optional()
		}),
		run: (args) => studioDevReadFile(args)
	}),
	defineAction({
		name: 'studio_dev_diff',
		description: 'Show git status and unified diff for a repo or isolated self-dev worktree.',
		category: 'self-dev',
		mutates: false,
		authorityTier: 'observe',
		riskLevel: 'low',
		schema: z.object({ worktreePath: z.string().optional() }),
		run: (args) => studioDevDiff(args)
	}),
	defineAction({
		name: 'studio_dev_checkout_workspace',
		description: 'Create or attach an isolated git worktree on a non-protected feature branch.',
		category: 'self-dev',
		mutates: true,
		authorityTier: 'codrive_safe',
		riskLevel: 'medium',
		requiredConsent: 'safe_local_writes',
		schema: z.object({
			branchName: z.string().min(2).max(64),
			baseRef: z.string().optional()
		}),
		run: (args) => studioDevCheckoutWorkspace(args)
	}),
	defineAction({
		name: 'studio_dev_apply_patch',
		description:
			'Apply 2-stage atomically pre-validated edits with MIT SPDX and path containment gates in an isolated worktree.',
		category: 'self-dev',
		mutates: true,
		authorityTier: 'operator_confirm',
		riskLevel: 'high',
		alwaysConfirm: true,
		requiredConsent: 'safe_local_writes',
		schema: z.object({
			worktreePath: z.string().min(1),
			operations: z
				.array(
					z.discriminatedUnion('kind', [
						z.object({ kind: z.literal('write'), filePath: z.string().min(1), content: z.string() }),
						z.object({
							kind: z.literal('replace'),
							filePath: z.string().min(1),
							target: z.string().min(1),
							replacement: z.string()
						}),
						z.object({ kind: z.literal('delete'), filePath: z.string().min(1) })
					])
				)
				.min(1)
		}),
		run: (args) => studioDevApplyPatch(args)
	}),
	defineAction({
		name: 'studio_dev_verify',
		description:
			'Run audit:oss + check + test:unit in a self-dev worktree and produce a deterministic tree SHA-256 receipt.',
		category: 'self-dev',
		authorityTier: 'codrive_safe',
		mutates: true,
		riskLevel: 'medium',
		requiredConsent: 'safe_local_writes',
		defaultTimeoutMs: 300_000,
		maxTimeoutMs: 600_000,
		schema: z.object({ worktreePath: z.string().min(1) }),
		run: (args) => studioDevVerifyAsync(args)
	}),
	defineAction({
		name: 'studio_dev_commit',
		description: 'Commit verified edits inside an isolated non-protected self-dev worktree.',
		category: 'self-dev',
		mutates: true,
		authorityTier: 'operator_confirm',
		riskLevel: 'high',
		alwaysConfirm: true,
		requiredConsent: 'safe_local_writes',
		schema: z.object({
			worktreePath: z.string().min(1),
			message: z.string().min(4).max(200),
			expectedTreeSha256: z.string().length(64).optional()
		}),
		run: (args) => studioDevCommit(args)
	})
];

const dynamicPluginActions: StudioActionDefinition[] = [];

export const STUDIO_ACTIONS: readonly StudioActionDefinition[] = [
	...CORE_STUDIO_ACTIONS,
	...CREATIVE_STUDIO_ACTIONS,
	...ARCHIVE_STUDIO_ACTIONS,
	...SERIES_STUDIO_ACTIONS
];

export function listAllStudioActions(): readonly StudioActionDefinition[] {
	return [...STUDIO_ACTIONS, ...dynamicPluginActions];
}

export function registerStudioAction<T extends z.ZodTypeAny>(spec: StudioActionSpec<T>): void {
	const idx = dynamicPluginActions.findIndex((a) => a.name === spec.name);
	const built = defineAction(spec);
	if (idx >= 0) dynamicPluginActions[idx] = built;
	else dynamicPluginActions.push(built);
}

export function unregisterStudioAction(name: string): void {
	const idx = dynamicPluginActions.findIndex((a) => a.name === name);
	if (idx >= 0) dynamicPluginActions.splice(idx, 1);
}

export function getStudioAction(name: string): StudioActionDefinition | undefined {
	return listAllStudioActions().find((a) => a.name === name);
}

export interface StudioMcpToolAnnotations {
	readOnlyHint: boolean;
	destructiveHint: boolean;
	idempotentHint: boolean;
	openWorldHint: boolean;
}

export interface StudioMcpToolDefinition {
	name: string;
	description: string;
	inputSchema: Record<string, unknown>;
	annotations: StudioMcpToolAnnotations;
}

export interface StudioToolSurfaceFingerprint {
	spec: 'ozzydev-tool-fingerprint/v1';
	toolCount: number;
	surfaceSha256: string;
	tools: Record<string, string>;
}

function canonicalJson(value: unknown): string {
	if (value === null || typeof value !== 'object') {
		return JSON.stringify(value);
	}
	if (Array.isArray(value)) {
		return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
	}
	const obj = value as Record<string, unknown>;
	const keys = Object.keys(obj)
		.filter((k) => obj[k] !== undefined)
		.sort();
	return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

function sha256Hex(input: string): string {
	return createHash('sha256').update(input, 'utf8').digest('hex');
}

const FORBIDDEN_MCP_TOOL_PATTERNS: readonly RegExp[] = [
	/^.*_(commit|approve)_proposal$/i,
	/decide_approval/i,
	/decide_scope/i,
	/approve_scope/i,
	/revoke_scope/i,
	/grant_scope/i,
	/decide_delegated/i,
	/door_decide/i,
	/revoke_grant/i,
	/revoke_delegation/i,
	/decide_playlist_review/i,
	/playlist_review_decide/i,
	/set_privacy_tier/i,
	/mint_grant/i
];

export function assertNoForbiddenMcpTools(actions: ReadonlyArray<{ name: string }>): void {
	for (const action of actions) {
		if (FORBIDDEN_MCP_TOOL_PATTERNS.some((re) => re.test(action.name))) {
			throw new Error(`forbidden_mcp_tool_exposed:${action.name}`);
		}
	}
}

const UI_SIDE_EFFECT_TOOLS = new Set([
	'studio_codrive_say',
	'studio_codrive_ask',
	'studio_codrive_request_scope',
	'studio_door_request_approval',
	'studio_codrive_player',
	'studio_navigate_station',
	'studio_switch_skin',
	'studio_codrive_point'
]);

const OPEN_WORLD_TOOLS = new Set([
	'studio_aethr_status',
	'studio_aethr_quote',
	'studio_search_creators',
	'studio_resend_collab_invites',
	'studio_search_ocme_catalog',
	'studio_import_ocme_asset',
	'cubi_code_pull',
	'cubi_code_push_preview',
	'cubi_code_preview_status',
	'cubi_code_preview_ticket',
	'cubi_code_promote_preview',
	'cubi_code_status',
	'cubi_code_rollback'
]);

const LOCAL_ONLY_TOOLS = new Set([
	'cubi_code_preflight',
	'studio_list_connectors',
	'studio_usb_volumes',
	'studio_usb_plan',
	'studio_usb_apply',
	'cubi_code_validate'
]);

const DESTRUCTIVE_TOOLS = new Set(['studio_gc_media']);

export function deriveMcpToolAnnotations(action: StudioActionDefinition): StudioMcpToolAnnotations {
	const isUiSideEffect = UI_SIDE_EFFECT_TOOLS.has(action.name);
	const isLocalOnly = LOCAL_ONLY_TOOLS.has(action.name) || action.name.startsWith('studio_usb_');
	const defaultReadOnly = isUiSideEffect ? false : !action.mutates;
	const defaultDestructive =
		DESTRUCTIVE_TOOLS.has(action.name) || action.riskLevel === 'high' || action.riskLevel === 'critical';
	const defaultIdempotent = !action.mutates && !isUiSideEffect;
	const defaultOpenWorld = isLocalOnly
		? false
		: action.name.startsWith('cubicube_') ||
			action.name.startsWith('studio_aethr_') ||
			OPEN_WORLD_TOOLS.has(action.name) ||
			action.category === 'publish' ||
			action.category === 'connectors';

	return {
		readOnlyHint: action.annotations?.readOnlyHint ?? defaultReadOnly,
		destructiveHint: action.annotations?.destructiveHint ?? defaultDestructive,
		idempotentHint: action.annotations?.idempotentHint ?? defaultIdempotent,
		openWorldHint: action.annotations?.openWorldHint ?? defaultOpenWorld
	};
}

// Discovery is refreshed on tools/list. Neither transport sends change notifications.
export const STUDIO_MCP_TOOL_CAPABILITIES = { listChanged: false } as const;

export function parseMcpToolArguments(
	action: StudioActionDefinition | undefined,
	args: Record<string, unknown>
) {
	const { _approvalPromptId: approvalPromptId, _approvalScopeId: approvalScopeId, ...cleanedArgs } = args;
	const validId = (value: unknown): value is string | undefined =>
		value === undefined || (action?.mutates === true && typeof value === 'string' && value.trim() !== '');
	if (!validId(approvalPromptId) || !validId(approvalScopeId)) {
		const text = `Invalid approval metadata for tool ${action?.name ?? 'unknown'}`;
		return {
			ok: false as const,
			result: { isError: true, content: [{ type: 'text' as const, text }] }
		};
	}
	return { ok: true as const, cleanedArgs, approvalPromptId, approvalScopeId };
}

export function listMcpToolDefinitions(): StudioMcpToolDefinition[] {
	const actions = [...listAllStudioActions()].sort((a, b) => a.name.localeCompare(b.name));
	assertNoForbiddenMcpTools(actions);
	return actions.map((a) => {
		let inputSchema = a.jsonSchema;
		if (a.mutates && inputSchema && typeof inputSchema === 'object') {
			const existingProps =
				inputSchema.properties && typeof inputSchema.properties === 'object'
					? (inputSchema.properties as Record<string, unknown>)
					: {};
			inputSchema = {
				...inputSchema,
				properties: {
					...existingProps,
					_approvalPromptId: {
						type: 'string',
						description:
							'Optional single-use approval prompt ID returned after operator confirmation in Studio Co-Drive.'
					},
					_approvalScopeId: {
						type: 'string',
						description:
							'Optional active approval scope grant ID (`scp_*`) authorizing bounded calls in Studio Co-Drive.'
					}
				}
			};
		}
		return {
			name: a.name,
			description: a.description,
			inputSchema,
			annotations: deriveMcpToolAnnotations(a)
		};
	});
}

export function computeStudioToolSurfaceFingerprint(
	definitions: readonly StudioMcpToolDefinition[] = listMcpToolDefinitions()
): StudioToolSurfaceFingerprint {
	assertNoForbiddenMcpTools(definitions);
	const sorted = [...definitions].sort((a, b) => a.name.localeCompare(b.name));
	const tools: Record<string, string> = {};
	for (const d of sorted) {
		tools[d.name] = sha256Hex(
			canonicalJson({
				name: d.name,
				description: d.description,
				inputSchema: d.inputSchema
			})
		);
	}
	return {
		spec: 'ozzydev-tool-fingerprint/v1',
		toolCount: sorted.length,
		surfaceSha256: sha256Hex(canonicalJson(tools)),
		tools
	};
}

function persistReceiptBestEffort(receipt: OaeiReceipt): void {
	try {
		getStudioStore().saveAgentReceipt({
			id: receipt.id,
			actionName: receipt.actionName,
			status: receipt.ok ? 'ok' : 'failed',
			payload: receipt,
			createdAt: receipt.timestamp
		});
	} catch {
		// Never break action execution if SQLite receipt mirror is unavailable in mocked unit tests
	}
}

const singleTimelineWrites = new Set([
	'studio_add_timeline_clip',
	'studio_update_timeline_clip',
	'studio_remove_timeline_clip',
	'studio_set_timeline_settings'
]);

// Only this process can associate an operator's prompt with its original
// private checkout session. The prompt, event stream and receipts stay public-safe.
const domainApprovals = new WeakMap<ApprovalPrompt, ReturnType<typeof prepareDomainPurchaseApproval>>();
const uiDomainContacts = new WeakMap<
	ApprovalPrompt,
	{ contact: unknown; preview: Record<string, unknown> }
>();

// Upstream messages and error details can echo submitted contact fields.
// Return the checkout link and order tracking fields without that free text.
const privateCheckoutError = 'Check the domain order in CubiCube before trying again.';
function publicUiCheckoutResult(result: unknown) {
	const data = result && typeof result === 'object' ? (result as Record<string, unknown>) : {};
	const orderId = typeof data.orderId === 'string' ? data.orderId : undefined;
	if (data.ok !== true) {
		return data.code === 'DOMAIN_APPROVAL_INVALID'
			? { ok: false, code: data.code, error: 'Check your CubiCube sign-in and request fresh approval.' }
			: { ok: false, orderId, error: privateCheckoutError };
	}
	return {
		ok: true,
		orderId,
		status: typeof data.status === 'string' ? data.status : undefined,
		domain: typeof data.domain === 'string' ? data.domain : undefined,
		domainId: typeof data.domainId === 'string' ? data.domainId : undefined,
		amount: typeof data.amount === 'number' ? data.amount : undefined,
		savedCardCharged: data.savedCardCharged === true,
		checkoutUrl: data.status === 'checkout_required' ? data.checkoutUrl : undefined
	};
}

function deploymentReceiptSummary(
	actionName: string,
	args: Record<string, unknown>,
	result: Record<string, unknown> | null
): string | undefined {
	if (actionName === 'cubi_code_rollback') {
		// The workspace client already checked the approved target and queue receipt.
		if (result?.ok !== true || result.queued !== true || result.status !== 'rolling_back') {
			throw new Error('Invalid rollback acknowledgment');
		}
		return 'Rollback queued. Verify the active release and artifact digest with cubi_code_status.';
	}
	if (actionName !== 'cubicube_get_deployment_status') return;
	if (result?.ok === false) return;
	const job = z
		.object({ deploymentId: z.string().min(1), status: z.string(), domainReady: z.boolean().optional() })
		.safeParse(result?.deployment);
	if (result?.ok !== true || !job.success || job.data.deploymentId !== String(args.deploymentId).trim()) {
		throw new Error('Could not confirm the requested deployment status.');
	}
	switch (job.data.status) {
		case 'queued':
			return 'Pegasus deployment queued.';
		case 'in_progress':
			return 'Deployment in progress. Wait for build and domain setup to finish.';
		case 'completed':
			return job.data.domainReady
				? 'Build completed. CubiCube reports the domain ready. Verify the live revision.'
				: 'Build completed. Verify domain readiness and the live revision.';
		default:
			throw new Error('Could not confirm the requested deployment status.');
	}
}

export async function executeStudioAction(
	actionName: string,
	rawArgs: Record<string, unknown>,
	options?: {
		hub?: AgentOsSessionHub;
		consent?: AgentOsConsentStore;
		approvalPromptId?: string;
		approvalScopeId?: string;
		approvalSource?: 'ui' | 'mcp';
		agentId?: string;
		timeoutMs?: number;
		signal?: AbortSignal;
	}
): Promise<StudioActionResult> {
	const hub = options?.hub ?? getAgentOsHub();
	const consent = options?.consent ?? getAgentOsConsentStore();
	const def = getStudioAction(actionName);
	if (!def) {
		return { ok: false, actionName, error: `unknown_action:${actionName}` };
	}

	const t0 = performance.now();

	// Local approval cards post only their redacted preview. Rehydrate an exact
	// match before normal schema, full argument digest and account verification.
	let input = rawArgs;
	if (
		actionName === 'cubicube_purchase_domain' &&
		options?.approvalPromptId &&
		options.approvalSource !== 'mcp'
	) {
		const prompt = hub.getApproval(options.approvalPromptId);
		if (prompt?.argsPreview.contact !== undefined) {
			const saved = uiDomainContacts.get(prompt);
			if (
				!saved ||
				prompt.source !== 'ui' ||
				prompt.actionName !== actionName ||
				prompt.status !== 'approved' ||
				!(Date.parse(prompt.executionExpiresAt ?? prompt.expiresAt) > Date.now()) ||
				!isDeepStrictEqual(rawArgs, saved.preview)
			) {
				return {
					ok: false,
					actionName,
					blockedBy: 'approval_invalid',
					error: 'Use the original approved Studio card or request fresh approval.'
				};
			}
			input = { ...rawArgs, contact: saved.contact };
		}
	}

	// 1. Validate arguments with Zod
	const parsed = def.schema.safeParse(input ?? {});
	if (!parsed.success) {
		return {
			ok: false,
			actionName,
			blockedBy: 'validation_error',
			error: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')
		};
	}
	const validatedArgs = parsed.data as Record<string, unknown>;
	if (actionName === 'cubicube_purchase_domain' && validatedArgs.renewalTerms) {
		const terms = validatedArgs.renewalTerms as { domain: string };
		if (
			terms.domain !== String(validatedArgs.domain).trim().toLowerCase() ||
			validatedArgs.mode === 'preview'
		) {
			return {
				ok: false,
				actionName,
				blockedBy: 'validation_error',
				error: 'Use renewal terms from the checkout preview for this domain.'
			};
		}
	}

	// 2. Human Priority Law: operator wheel preemption blocks mutating & UI-driving actions
	const isUiDrivingAction =
		actionName === 'studio_navigate_station' ||
		actionName === 'studio_switch_skin' ||
		actionName === 'studio_codrive_point' ||
		actionName === 'studio_codrive_player';
	if (hub.isWheelHeldByOperator() && (def.mutates || isUiDrivingAction)) {
		const receipt = hub.recordReceipt({
			actionName,
			ok: false,
			summary: `Blocked by Human Priority Law (operator holds the wheel).`,
			input: validatedArgs,
			output: { blockedBy: 'human_wheel' },
			durationMs: performance.now() - t0
		});
		persistReceiptBestEffort(receipt);
		return {
			ok: false,
			actionName,
			blockedBy: 'human_wheel',
			error: 'Operator currently holds the wheel. Resume agent driving first.',
			receipt
		};
	}

	// 3. Observe Mode blocks all mutations and state-changing door intake
	const mode = hub.getMode();
	if (mode === 'observe' && (def.mutates || actionName === 'studio_door_request_approval')) {
		const receipt = hub.recordReceipt({
			actionName,
			ok: false,
			summary: `Blocked in Observe mode (read-only).`,
			input: validatedArgs,
			output: { blockedBy: 'observe_mode' },
			durationMs: performance.now() - t0
		});
		persistReceiptBestEffort(receipt);
		return {
			ok: false,
			actionName,
			blockedBy: 'observe_mode',
			error:
				'Agent OS is in Observe mode (read-only). Switch to Co-Drive or Autopilot to run mutating actions.',
			receipt
		};
	}

	// 4. Consent gate
	if (def.requiredConsent && !consent.isGranted(def.requiredConsent)) {
		const receipt = hub.recordReceipt({
			actionName,
			ok: false,
			summary: `Consent required: ${def.requiredConsent}.`,
			input: validatedArgs,
			output: { blockedBy: 'consent_required', capability: def.requiredConsent },
			durationMs: performance.now() - t0
		});
		persistReceiptBestEffort(receipt);
		return {
			ok: false,
			actionName,
			blockedBy: 'consent_required',
			error: `Explicit consent required for capability: ${def.requiredConsent}`,
			receipt
		};
	}

	// Legacy MCP callers can omit expectedRevision. Freeze the revision at
	// proposal time and restore it on retries before validating the argument hash.
	if (singleTimelineWrites.has(actionName) && validatedArgs.expectedRevision === undefined) {
		const approved = options?.approvalPromptId ? hub.getApproval(options.approvalPromptId) : null;
		if (
			approved &&
			approved.actionName === actionName &&
			approved.argsPreview.projectId === validatedArgs.projectId
		) {
			validatedArgs.expectedRevision = approved.argsPreview.expectedRevision;
		} else if (!options?.approvalPromptId) {
			const projectId = String(validatedArgs.projectId);
			validatedArgs.expectedRevision = getStudioStore().getTimeline(projectId, {
				initialize: false
			}).revision;
		}
	}

	// 5. Scoped approval grant OR single-use argument-bound approval gate (`operator_confirm`)
	const needsApproval =
		def.mutates && (mode === 'codrive' || def.alwaysConfirm || def.authorityTier === 'operator_confirm');
	let authorizedScopeId: string | undefined;
	let authorizedScope: ApprovalScopeGrant | undefined;
	if (needsApproval) {
		const forceIndividual = isIndividualConfirmationForced(actionName, validatedArgs);
		let authorizedByScope = false;

		if (!forceIndividual && !options?.approvalPromptId) {
			if (options?.approvalScopeId) {
				const scoped = hub.consumeApprovalScope(actionName, validatedArgs, {
					scopeId: options.approvalScopeId,
					agentId: options?.agentId
				});
				if (!scoped.ok) {
					return {
						ok: false,
						actionName,
						blockedBy: 'approval_invalid',
						error:
							scoped.reason === 'agent_mismatch'
								? 'Approval scope rejected: agent_mismatch — pass the exact Mcp-Session-Id from initialize.'
								: `Approval scope rejected: ${scoped.reason}`
					};
				}
				authorizedByScope = true;
				authorizedScope = scoped.scope;
				authorizedScopeId = scoped.scope?.id;
			} else {
				const autoScoped = hub.consumeApprovalScope(actionName, validatedArgs, {
					agentId: options?.agentId
				});
				if (autoScoped.ok) {
					authorizedByScope = true;
					authorizedScope = autoScoped.scope;
					authorizedScopeId = autoScoped.scope?.id;
				}
			}
		}

		if (!authorizedByScope) {
			if (options?.approvalScopeId && forceIndividual) {
				return {
					ok: false,
					actionName,
					blockedBy: 'approval_invalid',
					error: `Approval scope rejected: ${actionName} requires explicit individual operator confirmation.`
				};
			}
			if (!options?.approvalPromptId) {
				let summary = `${def.name}: ${def.description}`;
				let purchase: ReturnType<typeof prepareDomainPurchaseApproval> | undefined;
				if (singleTimelineWrites.has(actionName)) {
					summary += ` Project ${validatedArgs.projectId} · revision ${validatedArgs.expectedRevision}.`;
				}
				if (actionName === 'studio_apply_timeline_edits') {
					const batch = editSchema.parse(validatedArgs);
					summary =
						'Review ' +
						batch.edits.length +
						' clip adjustments in ' +
						batch.projectId +
						' at revision ' +
						batch.expectedRevision +
						'. One undo step. Render again after editing.';
				}
				if (actionName === 'studio_pair_owned_site') {
					const siteUrl = typeof validatedArgs.siteUrl === 'string' ? validatedArgs.siteUrl.trim() : '';
					const domainId = typeof validatedArgs.domainId === 'string' ? validatedArgs.domainId.trim() : '';
					const cpUrl =
						typeof validatedArgs.controlPlaneUrl === 'string' && validatedArgs.controlPlaneUrl.trim()
							? validatedArgs.controlPlaneUrl.trim()
							: 'https://cubicube.com';
					summary = `${def.name}: Pair owned site ${siteUrl || '(unspecified)'} · domainId=${domainId || '(unspecified)'} · controlPlaneUrl=${cpUrl}`;
				}
				if (actionName === 'cubicube_purchase_domain') {
					try {
						purchase = prepareDomainPurchaseApproval(
							def.schema,
							typeof validatedArgs.controlPlaneUrl === 'string' ? validatedArgs.controlPlaneUrl : undefined
						);
					} catch {
						return {
							ok: false,
							actionName,
							blockedBy: 'validation_error',
							error: 'Check the CubiCube control plane and sign in before requesting approval.'
						};
					}
					validatedArgs.controlPlaneUrl = purchase.origin;
					const domain = typeof validatedArgs.domain === 'string' ? validatedArgs.domain.trim() : '';
					const purchaseMode = validatedArgs.mode === 'preview' ? 'preview' : 'checkout';
					const useCredits =
						typeof validatedArgs.useCredits === 'boolean' ? String(validatedArgs.useCredits) : 'default';
					const savedCardSummary =
						validatedArgs.useSavedCard === true
							? ` · useSavedCard=true${typeof validatedArgs.expectedAmountCents === 'number' ? ` · expectedAmountCents=${validatedArgs.expectedAmountCents}` : ''}`
							: '';
					summary = `${def.name}: Purchase domain ${domain || '(unspecified)'} · mode=${purchaseMode} · useCredits=${useCredits}${savedCardSummary} · controlPlaneUrl=${purchase.origin}`;
					summary += purchase.signedIn
						? ' · This approval is valid only for the current sign-in.'
						: ' · Signed out. This prompt cannot run a purchase. Sign in and request fresh approval.';
				}
				if (actionName === 'cubicube_open_billing_portal') {
					const flow =
						typeof validatedArgs.flow === 'string' && validatedArgs.flow.trim()
							? validatedArgs.flow.trim()
							: 'default';
					const cpUrl =
						typeof validatedArgs.controlPlaneUrl === 'string' && validatedArgs.controlPlaneUrl.trim()
							? validatedArgs.controlPlaneUrl.trim()
							: 'default';
					summary = `${def.name}: Open Stripe Billing Portal · flow=${flow} · controlPlaneUrl=${cpUrl}`;
				}
				if (actionName === 'studio_generate_cloud_clip') {
					const { reviewId: _old, ...args } = validatedArgs;
					const draft = draftSchema.parse(args);
					let quote: ReturnType<typeof quoteCloudClip>;
					try {
						quote = quoteCloudClip(draft);
					} catch {
						return {
							ok: false,
							actionName,
							blockedBy: 'validation_error',
							error: 'Cloud storage unavailable. Check settings.'
						};
					}
					if (!quote.ok) return { ok: false, actionName, blockedBy: 'validation_error', error: quote.error };
					validatedArgs.reviewId = quote.reviewId;
					const target =
						quote.source === 'simulation'
							? 'Offline demo · no transfer or charge'
							: `Send to ${quote.provider} (${quote.source})`;
					const credits =
						quote.estimatedW === undefined ? '' : ` · ~${quote.estimatedW.toFixed(3)} demo W credits`;
					summary = `${target} · ${quote.file ? quote.file + ' and ' : ''}prompt · ${quote.model} · ${draft.durationSeconds}s · ${draft.aspect} · ${draft.resolution} · est. $${quote.estimatedUsd}${credits} · $${quote.remainingUsd} left · ${quote.project} · ${draft.prompt}`;
				}
				const prompt = hub.requestApproval({
					actionName,
					summary,
					...(actionName === 'studio_generate_cloud_clip' ? { ttlMs: 300000 } : {}),
					args: validatedArgs,
					riskLevel: def.riskLevel,
					source: options?.approvalSource ?? 'ui',
					agentId: options?.agentId
				});
				if (purchase) domainApprovals.set(prompt, purchase);
				if (purchase?.signedIn && prompt.source === 'ui' && validatedArgs.contact !== undefined) {
					uiDomainContacts.set(prompt, {
						contact: validatedArgs.contact,
						preview: structuredClone(prompt.argsPreview)
					});
					hub.trackApprovalLifetime(prompt, () => uiDomainContacts.delete(prompt));
				}
				if (options?.approvalSource === 'mcp') {
					notifyMcpApprovalRequested({
						kind: 'approval',
						target: { sessionId: hub.sessionId, id: prompt.id, createdAt: prompt.createdAt },
						actionName
					});
				}
				const reviewUrl = buildApprovalReviewUrl(prompt.id);
				return {
					ok: false,
					actionName,
					blockedBy: 'approval_required',
					error:
						actionName === 'studio_generate_cloud_clip'
							? 'Review the quote in Studio, then pass retryWith including reviewId and _approvalPromptId within five minutes.'
							: isIndividualConfirmationForced(actionName, validatedArgs)
								? 'Individual approval required. Review this action in Studio Co-Drive, block on studio_codrive_wait_signal({ types: ["APPROVAL_DECIDED", "APPROVAL_SCOPE_UPDATED"], timeoutMs: 120000 }), and retry the same arguments with _approvalPromptId.'
								: 'Operator confirmation required before executing this action. Block on studio_codrive_wait_signal({ types: ["APPROVAL_DECIDED", "APPROVAL_SCOPE_UPDATED"], timeoutMs: 120000 }) until the operator approves in Studio Co-Drive, then retry with `_approvalPromptId` or request a bundle via `studio_codrive_request_scope`.',
					approvalPrompt: prompt,
					reviewUrl,
					retryWith: {
						...(purchase && prompt.source === 'ui'
							? prompt.argsPreview
							: Object.fromEntries(Object.entries(validatedArgs).filter(([key]) => key !== 'agentToken'))),
						_approvalPromptId: prompt.id
					}
				};
			}
			if (actionName === 'cubicube_purchase_domain') {
				const prompt = hub.getApproval(options.approvalPromptId);
				const binding = prompt && domainApprovals.get(prompt);
				if (
					!prompt ||
					!binding ||
					prompt.source !== (options.approvalSource ?? 'ui') ||
					(prompt.source === 'mcp' && (!prompt.agentId || prompt.agentId !== options.agentId))
				) {
					return {
						ok: false,
						actionName,
						blockedBy: 'approval_invalid',
						error: 'Use the original Studio session or request fresh approval.'
					};
				}
				try {
					validatedArgs.controlPlaneUrl = validatedArgs.controlPlaneUrl
						? normalizeSafeCubiOrigin(String(validatedArgs.controlPlaneUrl))
						: binding.origin;
				} catch {
					return {
						ok: false,
						actionName,
						blockedBy: 'approval_invalid',
						error: 'Invalid CubiCube control plane.'
					};
				}
			}
			const consumed = hub.consumeApprovedPrompt(
				options.approvalPromptId,
				actionName,
				validatedArgs,
				options?.agentId
			);
			if (!consumed.ok) {
				const extraHint =
					consumed.reason === 'agent_mismatch'
						? ' (reuse the same Mcp-Session-Id header returned by initialize)'
						: consumed.reason === 'expired'
							? ' (request a fresh approval or bundle related steps with studio_codrive_request_scope)'
							: '';
				return {
					ok: false,
					actionName,
					blockedBy: 'approval_invalid',
					error: `Approval rejected: ${consumed.reason}${extraHint}`
				};
			}
			if (actionName === 'cubicube_purchase_domain') {
				const prompt = consumed.prompt;
				const binding = prompt && domainApprovals.get(prompt);
				if (prompt) domainApprovals.delete(prompt);
				let authorized = false;
				try {
					authorized = binding?.authorize(validatedArgs) === true;
				} catch {
					// A changed or unreadable local configuration invalidates the consumed decision.
				}
				if (!authorized) {
					return {
						ok: false,
						actionName,
						blockedBy: 'approval_invalid',
						error:
							'Check the CubiCube account and control plane, sign in again if needed and request fresh approval.'
					};
				}
				// The MCP schema has no consent field. Only a consumed, argument-bound
				// local approval may add it to the private client call.
				if (prompt?.domainRenewalAccepted === true && validatedArgs.renewalTerms) {
					validatedArgs.renewalConsent = {
						...(validatedArgs.renewalTerms as object),
						accepted: true,
						locale: 'en'
					};
				}
			}
		}
	}

	// Pin omitted controlPlaneUrl on scoped control-plane actions to the scope's bound origin (or prod default)
	// so downstream handlers cannot silently fall back to a dev state.controlPlaneUrl / meta.controlPlaneUrl / env var.
	const executionArgs =
		authorizedScope &&
		CONTROL_PLANE_SCOPED_ACTIONS.has(actionName) &&
		(!Object.hasOwn(validatedArgs, 'controlPlaneUrl') || validatedArgs.controlPlaneUrl === undefined)
			? {
					...validatedArgs,
					controlPlaneUrl: authorizedScope.target?.controlPlaneUrl ?? 'https://cubicube.com'
				}
			: validatedArgs;

	// 6. Execute action with live presence, spotlight, and per-tool timeout/abort guard
	hub.updatePresence({ status: 'acting', activeTool: actionName, message: `Running ${actionName}` });
	if (def.spotlightTarget && consent.isGranted('live_telemetry_spotlight')) {
		hub.setSpotlight({ target: def.spotlightTarget, label: def.name, active: true });
	}
	const eventArgs =
		actionName === 'studio_generate_cloud_clip' ||
		actionName === 'cubi_code_preflight' ||
		actionName === 'studio_inspect_playlist_handoff'
			? { redacted: true }
			: Object.fromEntries(
					Object.entries(executionArgs)
						.filter(
							([key]) => key !== 'agentToken' && !(actionName === 'cubicube_store_reply' && key === 'body')
						)
						.map(([key, value]) => {
							if (actionName === 'cubicube_purchase_domain' && key === 'contact' && value !== undefined) {
								const contactObj =
									value && typeof value === 'object' && !Array.isArray(value)
										? (value as Record<string, unknown>)
										: null;
								return [
									key,
									{
										provided: true,
										...(typeof contactObj?.country === 'string' && contactObj.country.trim()
											? { country: contactObj.country.trim().toUpperCase() }
											: {})
									}
								];
							}
							return [key, value];
						})
				);
	hub.emitToolEvent('TOOL_CALL_START', { actionName, args: eventArgs });

	const finitePositiveTimeout = (value: unknown): number | undefined =>
		typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
	const safeDefaultTimeoutMs = finitePositiveTimeout(def.defaultTimeoutMs);
	const safeMaxTimeoutMs = finitePositiveTimeout(def.maxTimeoutMs);
	const safeOptionTimeoutMs = finitePositiveTimeout(options?.timeoutMs);
	const maxTimeoutCeiling = Math.max(
		30_000,
		Math.min(600_000, safeMaxTimeoutMs ?? Math.max(180_000, safeDefaultTimeoutMs ?? 180_000))
	);
	const requestedTimeoutMs = safeOptionTimeoutMs ?? safeDefaultTimeoutMs ?? 30_000;
	const timeoutMs = Math.max(250, Math.min(maxTimeoutCeiling, Math.round(requestedTimeoutMs)));
	const runWithGuards = async (): Promise<unknown> => {
		if (options?.signal?.aborted) {
			throw new Error('action_aborted');
		}
		const controller = new AbortController();
		let timer: ReturnType<typeof setTimeout> | null = null;
		let abortHandler: (() => void) | null = null;
		const guardPromise = new Promise<never>((_resolve, reject) => {
			timer = setTimeout(() => {
				const timeoutError = new Error(`tool_timeout:${actionName}:${timeoutMs}ms`);
				controller.abort(timeoutError);
				reject(timeoutError);
			}, timeoutMs);
			if (options?.signal) {
				abortHandler = () => {
					const abortError = new Error('action_aborted');
					controller.abort(abortError);
					reject(abortError);
				};
				options.signal.addEventListener('abort', abortHandler, { once: true });
			}
		});
		try {
			return await Promise.race([
				Promise.resolve(
					def.run(executionArgs, {
						hub,
						consent,
						agentId: options?.agentId,
						approvalSource: options?.approvalSource,
						signal: controller.signal
					})
				),
				guardPromise
			]);
		} finally {
			if (timer) clearTimeout(timer);
			if (abortHandler && options?.signal) {
				options.signal.removeEventListener('abort', abortHandler);
			}
		}
	};

	const privateCheckout =
		actionName === 'cubicube_purchase_domain' &&
		options?.approvalSource !== 'mcp' &&
		executionArgs.contact !== undefined &&
		executionArgs.mode !== 'preview';
	try {
		const result = await runWithGuards();
		const data = privateCheckout ? publicUiCheckoutResult(result) : result;
		const rawDataObj =
			data && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>) : null;
		const deploymentSummary = deploymentReceiptSummary(actionName, executionArgs, rawDataObj);
		const deployed = actionName === 'cubicube_deploy_stack';
		let ok =
			deployed || actionName === 'cubicube_get_deployment_status'
				? rawDataObj?.ok === true
				: !(DOMAIN_RESULT_ENVELOPE_ACTIONS.has(actionName) && rawDataObj?.ok === false);
		let dataErrorMessage =
			!ok &&
			data &&
			typeof data === 'object' &&
			'error' in data &&
			typeof (data as Record<string, unknown>).error === 'string' &&
			String((data as Record<string, unknown>).error).trim()
				? String((data as Record<string, unknown>).error).trim()
				: undefined;
		const isDomainPurchaseCheckout =
			actionName === 'cubicube_purchase_domain' && ok && rawDataObj?.status === 'checkout_required';
		const isBillingPortalResult = actionName === 'cubicube_open_billing_portal' && ok;
		let validatedCheckoutUrl: string | undefined;
		let validatedPortalUrl: string | undefined;
		let outputData: unknown = data;
		if (isDomainPurchaseCheckout && rawDataObj) {
			validatedCheckoutUrl = sanitizeSafeDomainCheckoutUrl(
				rawDataObj.checkoutUrl,
				executionArgs.controlPlaneUrl
			);
			if (!validatedCheckoutUrl) {
				ok = false;
				dataErrorMessage = 'domain_checkout_unsafe_url';
				const { checkoutUrl: _droppedCheckoutUrl, ...safeRest } = rawDataObj;
				outputData = {
					...safeRest,
					ok: false,
					error: 'domain_checkout_unsafe_url'
				};
			}
		}
		if (isBillingPortalResult) {
			validatedPortalUrl = rawDataObj ? sanitizeSafeBillingPortalUrl(rawDataObj.url) : undefined;
			if (!validatedPortalUrl) {
				ok = false;
				dataErrorMessage = 'Invalid Stripe Billing Portal URL returned by control plane';
				const safeRest = rawDataObj
					? (({ url: _droppedUrl, portalUrl: _droppedPortalUrl, ...rest }) => rest)(rawDataObj)
					: {};
				outputData = {
					...safeRest,
					ok: false,
					code: 'UNSAFE_PORTAL_URL',
					error: 'Invalid Stripe Billing Portal URL returned by control plane'
				};
			} else if (rawDataObj) {
				outputData = {
					...rawDataObj,
					url: validatedPortalUrl
				};
			}
		}
		const elevatedReviewUrl = validatedCheckoutUrl ?? validatedPortalUrl;
		const summary = deployed
			? ok
				? 'Pegasus accepted the deployment request.'
				: 'Pegasus did not confirm deployment acceptance.'
			: validatedCheckoutUrl
				? 'Stripe Checkout session created. Open checkoutUrl to complete domain purchase.'
				: validatedPortalUrl
					? 'Stripe Billing Portal session created. Open reviewUrl to manage saved cards, invoices, or subscription.'
					: ok
						? (deploymentSummary ?? `${actionName} completed cleanly.`)
						: `${actionName} failed: ${dataErrorMessage ?? 'upstream_error'}`;
		if (actionName.startsWith('studio_generate_') || actionName.startsWith('studio_render_')) {
			hub.emitUiCommand('studio.mediaCreated', { projectId: executionArgs.projectId });
		}
		if (
			singleTimelineWrites.has(actionName) ||
			actionName === 'studio_apply_timeline_edits' ||
			actionName === 'studio_render_timeline'
		) {
			hub.emitUiCommand('studio.timelineChanged', { projectId: executionArgs.projectId });
		}
		const durationMs = performance.now() - t0;
		const receipt = hub.recordReceipt({
			actionName,
			ok,
			summary,
			input: executionArgs,
			output: outputData,
			durationMs,
			details: {
				actionName,
				riskLevel: def.riskLevel,
				authorityTier: def.authorityTier,
				...(authorizedScopeId ? { approvalScopeId: authorizedScopeId } : {}),
				...(validatedCheckoutUrl ? { checkoutUrl: validatedCheckoutUrl } : {}),
				...(elevatedReviewUrl ? { reviewUrl: elevatedReviewUrl } : {})
			}
		});
		persistReceiptBestEffort(receipt);
		hub.emitToolEvent('TOOL_CALL_RESULT', {
			actionName,
			ok,
			receiptId: receipt.id,
			...(validatedCheckoutUrl ? { checkoutUrl: validatedCheckoutUrl } : {}),
			...(elevatedReviewUrl ? { reviewUrl: elevatedReviewUrl } : {})
		});
		hub.updatePresence({ status: 'idle', activeTool: null, message: 'Co-Drive ready' });
		hub.setSpotlight({ active: false });
		return {
			ok,
			...(!ok ? { error: deployed ? summary : (dataErrorMessage ?? summary) } : {}),
			...(!ok && actionName === 'cubicube_purchase_domain' && rawDataObj?.code === 'DOMAIN_APPROVAL_INVALID'
				? { blockedBy: 'approval_invalid' as const }
				: {}),
			actionName,
			...(authorizedScopeId ? { approvalScopeId: authorizedScopeId } : {}),
			...(validatedCheckoutUrl ? { checkoutUrl: validatedCheckoutUrl } : {}),
			...(elevatedReviewUrl ? { reviewUrl: elevatedReviewUrl } : {}),
			data: outputData,
			receipt
		};
	} catch (err) {
		let message = privateCheckout ? privateCheckoutError : err instanceof Error ? err.message : String(err);
		if (actionName === 'cubi_code_rollback') {
			message = 'Rollback was not confirmed. Check cubi_code_status before retrying.';
		} else if (actionName === 'cubicube_get_deployment_status') {
			message = 'Could not confirm the requested deployment status.';
		}
		const durationMs = performance.now() - t0;
		const receipt = hub.recordReceipt({
			actionName,
			ok: false,
			summary: `${actionName} failed: ${message}`,
			input: executionArgs,
			output: { error: message },
			...(authorizedScopeId ? { details: { actionName, approvalScopeId: authorizedScopeId } } : {}),
			durationMs
		});
		persistReceiptBestEffort(receipt);
		hub.emitToolEvent('TOOL_CALL_RESULT', { actionName, ok: false, error: message, receiptId: receipt.id });
		hub.updatePresence({ status: 'idle', activeTool: null, message: 'Co-Drive ready' });
		hub.setSpotlight({ active: false });
		return {
			ok: false,
			actionName,
			error: message,
			receipt,
			...(authorizedScopeId ? { approvalScopeId: authorizedScopeId } : {})
		};
	}
}
