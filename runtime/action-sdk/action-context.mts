/** Runtime helper API crosses the dynamic browser/IPC boundary. */
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export interface PageInfo { url: string; title: string; readyState?: string }
export interface ActionContext<Config = Record<string, any>> {
  config: Config;
  helpers: { page_info: () => Promise<PageInfo>; js: (...args: any[]) => Promise<any>; wait_for_element: (...args: any[]) => Promise<any>; [name: string]: any };
  log?: (...values: any[]) => void;
}
/** Shared return types for the legacy dynamic browser adapters. */
export interface ThreadReceipt {
  status: string; mode: string; thread_id: string | null; thread_url: string | null;
  submission_verified?: boolean; message?: string; project_id?: string | null;
  source_thread_id?: string | null; user_message_id?: string | null;
  answer?: string; data?: Json; parse_error?: string; verified_by?: string;
  answer_verified_by?: string; next_step?: string; answers_before?: number;
  url?: string | null; screenshot?: Json;
}
export interface HeartbeatReceipt { status: 'alive' | 'login_required' | 'unknown' }
export interface ThreadState { state: string; evidence: string }
declare global { const __WEBHELM_OFFICIAL_BUNDLE__: boolean; }

export interface PublicationReceipt {
 status: string; publication_attempt_id: string; requested_revision_id?: string | null;
 observed_destination_account: string; requested_visibility: string; observed_at: string;
 post_id: string | null; post_url: string | null; requires_manual_reconciliation: boolean; never_auto_retry: boolean;
}
