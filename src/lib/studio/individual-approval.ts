// SPDX-License-Identifier: MIT
// Both the approval dialog and the execution gate must require a fresh decision for each action.
export const INDIVIDUAL_APPROVAL_ACTIONS = Object.freeze([
	'cubi_code_preflight',
	'cubicube_request_handoff',
	'cubicube_receive_handoff',
	'cubicube_report_handoff',
	'studio_apply_timeline_edits',
	'studio_pair_owned_site',
	'studio_pair_owned_creator_site',
	'studio_pair_owned_creator_fork',
	'cubicube_verify_reserved_subdomain',
	'studio_generate_cloud_clip',
	'cubicube_prepare_platform_subdomain',
	'cubicube_fork_evolvable',
	'cubicube_retry_evolvable_fork',
	'cubicube_store_request',
	'cubicube_store_reply',
	'cubicube_submit_evolvable',
	'cubicube_publish_owned_evolvable',
	'cubicube_purchase_domain',
	'cubicube_open_billing_portal',
	'studio_install_connector',
	'studio_dev_apply_patch',
	'studio_dev_commit',
	'studio_gc_media'
]);
