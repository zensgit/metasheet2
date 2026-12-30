import { createIdentifier } from '@wendellhu/redi';
import type { Server as HttpServer } from 'http';
import type { Socket } from 'socket.io';
import type { AthenaDocument, DocumentVersion } from '../data-adapters/AthenaAdapter';
import type { QueryResult } from '../data-adapters/BaseAdapter';
import type { ApprovalHistoryEntry, ApprovalRequest, BOMItem, PLMItemMetadata, PLMProduct } from '../data-adapters/PLMAdapter';
import type { ConfigValue } from '../services/ConfigService';
import type { CollectionDefinition } from '../types/collection';
import type { Repository } from '../core/database/Repository';
import type { PluginLoader } from '../core/plugin-loader';
import type { CoreAPI } from '../types/plugin';

/**
 * Service Identifiers
 * 用于 IoC 容器中的依赖注入
 */

// 核心服务
export const IConfigService = createIdentifier<IConfigService>('config-service');
export const ILogger = createIdentifier<ILogger>('logger');
export const IPluginLoader = createIdentifier<PluginLoader>('plugin-loader');
export const IMessageBus = createIdentifier<IMessageBus>('message-bus');
export const ICollabService = createIdentifier<ICollabService>('collab-service');
export const ICollectionManager = createIdentifier<ICollectionManager>('collection-manager');
export const ICoreAPI = createIdentifier<CoreAPI>('core-api');

// 接口定义 (为了解耦，理想情况下应该在独立的文件中，这里为了方便先放在一起或在实现文件中)

export interface IConfigService {
  get<T extends ConfigValue = ConfigValue>(key: string, defaultValue?: T): Promise<T | undefined>;
  set(key: string, value: ConfigValue, sourceName?: string): Promise<void>;
  getAll(): Promise<Record<string, ConfigValue>>;
  reload(): Promise<void>;
  validate(): Promise<{ valid: boolean; errors: string[] }>;
}

export interface IMessageBus {
  publish<T = unknown>(topic: string, payload: T, options?: Record<string, unknown>): Promise<void>;
  subscribe<T = unknown, R = unknown>(
    topic: string,
    handler: (message: T) => Promise<R> | R,
    plugin?: string,
  ): string;
  unsubscribe(subscriptionId: string): boolean;
}

export interface ILogger {
  info(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
  error(message: string, ...args: unknown[]): void;
  debug(message: string, ...args: unknown[]): void;
}

/**
 * The organization a message comes from. A room of one person requires it, because their connections
 * can be for several. Outside strict organization mode a message names none (`fromOrganization`).
 */
export type MessageOrganization<Room extends string = string> =
  Room extends `auth-user:${string}` | `comments-inbox:${string}` ? [organizationId: string] : [organizationId?: string];

export interface ICollabService {
  initialize(httpServer: HttpServer): void;
  setTokenVerifier(verifier: (token: string) => Promise<string | null>): void;
  setSheetRoomAuthChecker(checker: (input: { authenticatedTenantId?: string; sheetId: string; userId: string; socketId: string }) => Promise<boolean>): void;
  setCommentRoomAuthChecker(checker: (input: { authenticatedTenantId?: string; spreadsheetId: string; rowId?: string; userId: string; socketId: string }) => Promise<boolean>): void;
  /** Attaches realtime protection; in baseline mode the service behaves as it does without one. */
  setRealtimeProtection(
    protection: import('../realtime-authz/protection').RealtimeProtection,
    connections: import('../realtime-authz/protected-connections').ProtectedConnections,
  ): void;
  broadcast(event: string, data: unknown): void;
  /** In strict mode an event about a comment (`comment:…`) goes to nobody unless it names its organization, in any room. */
  broadcastTo<Room extends string>(room: Room, event: string, data: unknown, ...organization: MessageOrganization<Room>): void;
  sendTo(userId: string, event: string, data: unknown, organizationId: string): void;
  join(room: string, options?: { userId?: string; socketId?: string }): Promise<void>;
  leave(room: string, options?: { userId?: string; socketId?: string }): Promise<void>;
  onConnection(handler: (socket: Socket) => void): void;
  /** Return user IDs currently present in the given Socket.IO room. */
  getRoomMembers(room: string): Promise<string[]>;
  /** Return user IDs that currently joined the comment inbox stream. */
  getCommentInboxSubscriberIds(): string[];
  /** Stop of the server only: closes every transport with its standard close; returns how many. */
  closeTransportsForShutdown(): number;
}

export interface ICollectionManager {
  register(definition: CollectionDefinition): void;
  getDefinition(sheetId: string): Promise<CollectionDefinition | null>;
  getRepository(name: string): Repository;
  sync(): Promise<void>;
}

export interface IAdapterLifecycle {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  isConnected(): boolean;
}

export interface IPLMAdapterService extends IAdapterLifecycle {
  getProducts(options?: Record<string, unknown>): Promise<QueryResult<PLMProduct>>;
  getProductBOM(productId: string, options?: { depth?: number; effectiveAt?: string }): Promise<QueryResult<BOMItem>>;
  getProductById(productId: string, options?: Record<string, unknown>): Promise<PLMProduct | null>;
  getItemMetadata(itemType: string): Promise<QueryResult<PLMItemMetadata>>;
  getApprovals(options?: Record<string, unknown>): Promise<QueryResult<ApprovalRequest>>;
  getApprovalById(approvalId: string): Promise<QueryResult<ApprovalRequest>>;
  getApprovalHistory(approvalId: string): Promise<QueryResult<ApprovalHistoryEntry>>;
  approveApproval(approvalId: string, version: number, comment?: string): Promise<QueryResult<Record<string, unknown>>>;
  rejectApproval(approvalId: string, version: number, comment: string): Promise<QueryResult<Record<string, unknown>>>;
}

export interface IAthenaAdapterService extends IAdapterLifecycle {
  listFolders(parentId?: string): Promise<unknown>;
  searchDocuments(params: Record<string, unknown>): Promise<QueryResult<AthenaDocument>>;
  getDocument(id: string): Promise<AthenaDocument | null>;
  uploadDocument(params: Record<string, unknown>): Promise<unknown>;
  getVersionHistory(documentId: string): Promise<QueryResult<DocumentVersion>>;
}

export interface IDedupCADAdapterService {
  search(fileId: string, threshold?: number): Promise<unknown>;
  compare(sourceId: string, targetId: string): Promise<unknown>;
}

export interface ICADMLAdapterService {
  analyze(fileId: string): Promise<unknown>;
  extractText(fileId: string): Promise<unknown>;
  predictCost(fileId: string, params?: Record<string, unknown>): Promise<unknown>;
}

export interface IVisionAdapterService {
  generateDiff(sourceId: string, targetId: string): Promise<unknown>;
}

export const IPLMAdapter = createIdentifier<IPLMAdapterService>('plm-adapter');
export const IAthenaAdapter = createIdentifier<IAthenaAdapterService>('athena-adapter');
export const IDedupCADAdapter = createIdentifier<IDedupCADAdapterService>('dedup-cad-adapter');
export const ICADMLAdapter = createIdentifier<ICADMLAdapterService>('cad-ml-adapter');
export const IVisionAdapter = createIdentifier<IVisionAdapterService>('vision-adapter');
export const IFormulaService = createIdentifier<IFormulaService>('formula-service');
export const IAccessControlService = createIdentifier<IAccessControlService>('access-control-service');
export const IHistoryService = createIdentifier<IHistoryService>('history-service');
export const ISpreadsheetService = createIdentifier<ISpreadsheetService>('spreadsheet-service');
export const IViewService = createIdentifier<IViewService>('view-service');
export const IAutomationService = createIdentifier<IAutomationService>('automation-service');
export const IConditionalFormattingService = createIdentifier<IConditionalFormattingService>('conditional-formatting-service');
export const IDashboardService = createIdentifier<IDashboardService>('dashboard-service');
export const IPresenceService = createIdentifier<IPresenceService>('presence-service');
export const ICommentService = createIdentifier<ICommentService>('comment-service');

/**
 * ============================================================================
 * Comment API Types
 * ============================================================================
 *
 * Naming convention (API contract layer):
 *
 * | API field        | DB column        | Frontend alias   | Description                        |
 * |------------------|------------------|------------------|------------------------------------|
 * | spreadsheetId    | spreadsheet_id   | containerId      | The sheet/table that owns the row   |
 * | rowId            | row_id           | targetId         | The record the comment is attached  |
 * | fieldId          | field_id         | targetFieldId    | Optional cell-level scope           |
 *
 * DB column names are intentionally kept as snake_case; the service layer maps
 * them to camelCase for API responses. Frontend composables may alias
 * `spreadsheetId` as `containerId` and `rowId` as `targetId` -- both refer to
 * the same underlying identifiers.
 *
 * Canonical container/target columns (migration zzzz20260318123000_formalize_meta_comments):
 *   - container_id  → API `containerId` (mirrors spreadsheet_id)
 *   - target_id     → API `targetId`    (mirrors row_id)
 *   - target_field_id → API `targetFieldId` (mirrors field_id; null when record-level)
 *   `createComment` writes these alongside the legacy spreadsheet_id/row_id/field_id
 *   columns, and the read paths (`mapRowToComment`, presence/mention summaries) plus
 *   the realtime payloads carry them back so the canonical aliases stay in sync.
 *   The `container_type`/`target_type` discriminator columns are not surfaced on the
 *   API and should not be relied on in new code.
 *
 * Mention parsing precedence:
 *   When creating or updating a comment, mentions can be supplied two ways:
 *   1. Explicit `mentions: string[]` array in the request body.
 *   2. Auto-parsed from `content` using the `@[Display Name](user-id)` format.
 *   If an explicit `mentions` array is provided, it takes precedence and
 *   content-based parsing is skipped entirely.
 * ============================================================================
 */

interface CommentDisplayOptions {
    /** Set by the route only for an authenticated interactive session. */
    includeAuthorNames?: boolean;
}

/** Options for querying comments within a spreadsheet. */
export interface CommentQueryOptions extends CommentDisplayOptions {
    /** Filter to a specific record (row). Alias: targetId on frontend. */
    rowId?: string;
    /** Canonical alias for `rowId`. */
    targetId?: string;
    /** Filter to a specific cell field. */
    fieldId?: string;
    /** Canonical alias for `fieldId`. */
    targetFieldId?: string;
    /** Filter by resolved status. */
    resolved?: boolean;
    /** Page size (clamped to 1..200, default 50). */
    limit?: number;
    /** Pagination offset (default 0). */
    offset?: number;
    /**
     * The viewing user, used only to compute `reactedByMe` on each comment's
     * reaction summary. Omitted → `reactedByMe` is false for all reactions.
     */
    viewerId?: string;
    /**
     * Internal row-level read-deny filter. Route/service callers pass row IDs the
     * actor cannot read; comment queries must exclude them before counting or
     * paging. This is not a public API query parameter.
     */
    excludeRowIds?: string[];
    /**
     * #5808 — internal, route-set only (never a query parameter). When present, comments on the page
     * AUTHORED BY this user get `mentionLabels` for their own `mentions` (the only comments the UI lets
     * that user edit). One batched lookup per page, active users only, at most MENTION_LABELS_MAX_IDS
     * distinct ids. The route sets it only for an authenticated session user (never for API tokens).
     */
    mentionLabelsAuthorId?: string;
}

/** Aggregated emoji-reaction summary attached to a comment (B6). */
export interface CommentReactionSummary {
    /** The reaction emoji (NFC-normalized). */
    emoji: string;
    /** How many distinct users reacted with this emoji. */
    count: number;
    /** Whether the requesting viewer is one of them. */
    reactedByMe: boolean;
}

/**
 * Input for creating a new comment.
 *
 * Mention precedence: if `mentions` is provided, those user IDs are used
 * directly. Otherwise, mentions are auto-parsed from `content` using the
 * `@[Display Name](user-id)` format.
 */
export interface CommentCreateInput extends CommentDisplayOptions {
    /**
     * The spreadsheet/table ID that owns the target record.
     * @deprecated Prefer using `containerId` in frontend code; `spreadsheetId` is the canonical API name.
     */
    spreadsheetId: string;
    /**
     * The record (row) ID the comment is attached to.
     * @deprecated Prefer using `targetId` in frontend code; `rowId` is the canonical API name.
     */
    rowId: string;
    /** Optional cell-level field scope. */
    fieldId?: string;
    /** Comment body. May contain `@[Display Name](user-id)` mention tokens. */
    content: string;
    /** User ID of the comment author. */
    authorId: string;
    /** Parent comment ID for threading (replies). */
    parentId?: string;
    /**
     * Explicit mention list. When provided, takes precedence over auto-parsed
     * mentions from `content`.
     */
    mentions?: string[];
}

/**
 * Input for updating an existing comment.
 *
 * Mention precedence: if `mentions` is provided, those user IDs are used
 * directly. Otherwise, mentions are auto-parsed from `content`.
 */
export interface CommentUpdateInput extends CommentDisplayOptions {
    /** Updated comment body. */
    content: string;
    /**
     * Explicit mention list. When provided, takes precedence over auto-parsed
     * mentions from `content`.
     */
    mentions?: string[];
}

/** A single comment record as returned by the API. */
export interface CommentRecord {
    id: string;
    /**
     * The spreadsheet/table ID. Frontend may alias as `containerId`.
     * @deprecated Prefer `containerId` in frontend composables; `spreadsheetId` is the canonical API name.
     */
    spreadsheetId: string;
    /**
     * The record (row) ID. Frontend may alias as `targetId`.
     * @deprecated Prefer `targetId` in frontend composables; `rowId` is the canonical API name.
     */
    rowId: string;
    /** Optional cell-level field scope. */
    fieldId?: string;
    /** Canonical container alias for `spreadsheetId` (DB column `container_id`). */
    containerId: string;
    /** Canonical target alias for `rowId` (DB column `target_id`). */
    targetId: string;
    /** Canonical field-scope alias for `fieldId` (DB column `target_field_id`); null when record-level. */
    targetFieldId: string | null;
    /** Comment body text. */
    content: string;
    /** Author user ID. */
    authorId: string;
    /** Active author's display name, only on eligible HTTP responses. */
    authorName?: string;
    /** Parent comment ID if this is a reply. */
    parentId?: string;
    /** Whether this comment thread has been resolved. */
    resolved: boolean;
    /** ISO 8601 creation timestamp. */
    createdAt: string;
    /** ISO 8601 last-update timestamp. */
    updatedAt: string;
    /** User IDs mentioned in this comment. */
    mentions: string[];
    /**
     * Aggregated emoji reactions on this comment (B6). Present on list responses
     * (`getComments`); each entry is one emoji with its total count and whether
     * the viewer reacted. Undefined when reactions were not hydrated.
     */
    reactions?: CommentReactionSummary[];
    /**
     * #5808 — display labels for this comment's OWN `mentions`, keyed by user id. Only on list
     * responses (`getComments` with `mentionLabelsAuthorId`) and only on the caller's own comments;
     * an id with no active user (deactivated / deleted) or past the per-response ceiling is simply
     * absent. Undefined when labels were not requested.
     */
    mentionLabels?: Record<string, string>;
}

/** An inbox entry extends CommentRecord with read/mention state and navigation context. */
export interface CommentInboxItem extends CommentRecord {
    /** True if the current user has NOT read this comment. */
    unread: boolean;
    /** True if the current user is mentioned in this comment. */
    mentioned: boolean;
    /** The base (workspace) ID for deep-link navigation. */
    baseId?: string | null;
    /** The sheet ID for deep-link navigation. */
    sheetId?: string | null;
    /** The default view ID for deep-link navigation. */
    viewId?: string | null;
    /** The record ID for deep-link navigation. */
    recordId?: string | null;
    /**
     * G-10 (docket #68): display name of `baseId` (`meta_bases.name`), when the base row still
     * resolves. Additive projection alongside the existing id — never a substitute for it. Null
     * when the base was deleted/unresolvable, NOT when absent (record-level comments with no base
     * still carry `baseId: null` and therefore `baseName: null` too).
     */
    baseName?: string | null;
    /** G-10: display name of `sheetId` (`meta_sheets.name`), same null semantics as `baseName`. */
    sheetName?: string | null;
    /** G-10: display name of `viewId` (`meta_views.name`), same null semantics as `baseName`. */
    viewName?: string | null;
    /**
     * G-10: display name of the commented field (`meta_fields.name`), when this is a field-level
     * comment (`targetFieldId` set) AND the field still exists. Null for record-level comments and
     * for a deleted field. `recordId` intentionally has NO analogous `recordName` — see
     * `CommentService.getInbox` for why a record title is not synthesized here.
     */
    fieldName?: string | null;
}

/** Per-row comment presence summary used by the sheet grid indicator. */
export interface CommentPresenceSummaryRecord {
    /** Canonical container alias for `spreadsheetId`. */
    containerId: string;
    spreadsheetId: string;
    rowId: string;
    /** Canonical target alias for `rowId`. */
    targetId: string;
    unresolvedCount: number;
    fieldCounts: Record<string, number>;
    mentionedCount: number;
    mentionedFieldCounts: Record<string, number>;
}

/** Per-row mention summary item. */
export interface CommentMentionSummaryItem {
    /** Canonical container alias for `spreadsheetId`. */
    containerId: string;
    rowId: string;
    /** Canonical target alias for `rowId`. */
    targetId: string;
    mentionedCount: number;
    unreadCount: number;
    mentionedFieldIds: string[];
}

/** Aggregated mention summary for a spreadsheet scoped to a single user. */
export interface CommentMentionSummary {
    /** Canonical container alias for `spreadsheetId`. */
    containerId: string;
    spreadsheetId: string;
    unresolvedMentionCount: number;
    unreadMentionCount: number;
    mentionedRecordCount: number;
    unreadRecordCount: number;
    items: CommentMentionSummaryItem[];
}

/** A candidate user for @-mention autocomplete. */
export interface CommentMentionCandidate {
    id: string;
    label: string;
    subtitle?: string;
}

/** A viewer identity entry enriched onto presence summary responses. */
export interface CommentPresenceViewer {
    userId: string;
}

/**
 * Combined unread summary returned by `getUnreadSummary()`.
 *
 * - `unreadCount`: total comments the user has not read (regardless of mention).
 * - `mentionUnreadCount`: subset of unread comments where the user is explicitly mentioned.
 *
 * The general `unreadCount` drives the notification badge; `mentionUnreadCount`
 * drives the "mentions" tab indicator. These can differ because `getInbox()`
 * includes both no-read-record items AND mentioned items, while `getUnreadCount()`
 * historically only counted no-read-record items.
 */
export interface CommentUnreadSummary {
    /** Total unread comments (no read record, excluding own comments). */
    unreadCount: number;
    /** Unread comments where the user is explicitly @-mentioned. */
    mentionUnreadCount: number;
}

/**
 * #5831 — where a comment lives: the only columns a comment-id-addressed route needs to decide WHICH
 * sheet gate applies. Immutable after create; no content.
 */
export interface CommentAddressRecord {
    spreadsheetId: string;
    rowId: string;
}

/**
 * #5831 part B — a sheet with row-level read deny ON for the caller, with the rows a cross-sheet comment
 * aggregate may include on it: the candidate rows the route CHECKED against the deny and found allowed.
 * An ALLOW list, not a deny list, so a row nobody checked when the scope was built (a comment that
 * arrived between the candidate lookup and the count/page queries) is left out, never let in.
 */
export interface CommentInboxRowDenySheet {
    spreadsheetId: string;
    /** Trimmed row ids; a comment on any other row of this sheet is excluded. */
    allowedRowIds: readonly string[];
}

/**
 * #5831 part B — which comments a user-scoped cross-sheet aggregate (inbox, unread counts) may include,
 * computed by the route from the caller's authority (routes/comments.ts resolveCommentInboxScope).
 * The service applies it in SQL before counting and before LIMIT/OFFSET. REQUIRED: an empty or missing
 * `sheetIds` means "nothing" — the service returns an empty result without querying.
 */
export interface CommentInboxScope {
    /** Verified organization of the session reading the inbox. */
    authenticatedTenantId?: string;
    /** Sheets the caller may read AND that are live. */
    sheetIds: readonly string[];
    /** Those of `sheetIds` with row-level read deny on, each with its allowed rows (fail-closed). */
    rowDenySheets: readonly CommentInboxRowDenySheet[];
}

export interface ICommentService {
    setCommentTargetReadChecker(checker: (input: { spreadsheetId: string; rowId: string; userId: string; actingOrgId?: string }) => Promise<boolean>): void;
    /**
     * Create a comment.
     *
     * Mention precedence: if `data.mentions` is provided, those user IDs are
     * stored directly. Otherwise, mentions are auto-parsed from `data.content`
     * using the `@[Display Name](user-id)` format.
     */
    createComment(data: CommentCreateInput): Promise<CommentRecord>;
    /**
     * Update a comment's content and optionally its mentions.
     *
     * Mention precedence: if `data.mentions` is provided, those user IDs are
     * stored directly. Otherwise, mentions are auto-parsed from `data.content`.
     */
    updateComment(commentId: string, userId: string, data: CommentUpdateInput): Promise<CommentRecord>;
    deleteComment(commentId: string, userId: string): Promise<void>;
    getComments(spreadsheetId: string, options?: CommentQueryOptions): Promise<{ items: CommentRecord[]; total: number }>;
    /**
     * #5795: bounded — a term is required (term-less ⇒ empty, no query), the term is a literal
     * substring, at most MENTION_CANDIDATES_MAX_ITEMS + 1 rows come back, and there is deliberately
     * NO `total` (it used to be a deployment-wide active-user count).
     * #5809: `match: 'exact-email'` narrows the substring search to trimmed, case-insensitive EMAIL
     * EQUALITY (same term requirement, ceiling and ordering).
     */
    listMentionCandidates(
      spreadsheetId: string,
      options?: { q?: string; limit?: number; match?: 'exact-email'; authenticatedTenantId?: string },
    ): Promise<{ items: CommentMentionCandidate[] }>;
    /**
     * #5831 part B — the distinct sheets holding a comment the caller's inbox would list (by someone
     * else; unread by the caller or mentioning them), BEFORE any authority filter. Ids only; the route
     * turns them into a CommentInboxScope and never returns them.
     */
    listInboxCandidateSheetIds(userId: string): Promise<string[]>;
    /**
     * #5831 part B — the same candidates' distinct rows on `sheetIds` (sheet id → row ids), for the
     * row-bounded row-level read deny. Ids only.
     */
    listInboxCandidateRowIds(userId: string, sheetIds: readonly string[]): Promise<Map<string, string[]>>;
    /** #5831 part B: `scope` is required and applied before COUNT and LIMIT/OFFSET. */
    getInbox(
      userId: string,
      options: Pick<CommentQueryOptions, 'limit' | 'offset' | 'includeAuthorNames'> | undefined,
      scope: CommentInboxScope,
    ): Promise<{ items: CommentInboxItem[]; total: number }>;
    /** @deprecated Use `getUnreadSummary()` for richer unread data. #5831 part B: `scope` is required. */
    getUnreadCount(userId: string, scope: CommentInboxScope): Promise<number>;
    /**
     * Return combined unread summary with both general unread count
     * and mention-specific unread count in a single call.
     * #5831 part B: counts only comments inside `scope` (required).
     */
    getUnreadSummary(userId: string, scope: CommentInboxScope): Promise<CommentUnreadSummary>;
    /**
     * #5831 — the sheet and row of one comment, or null when no comment has this id. Reads nothing
     * else (no content, no sheet data); the comment-id routes call it BEFORE their sheet gate to learn
     * which sheet to gate on.
     */
    getCommentAddress(commentId: string): Promise<CommentAddressRecord | null>;
    markCommentRead(commentId: string, userId: string): Promise<void>;
    /**
     * Add an emoji reaction by `userId` to a comment (B6). Idempotent: re-adding
     * the same (comment, user, emoji) is a no-op. Rejects emojis outside the
     * server allowlist (CommentValidationError) and missing comments
     * (CommentNotFoundError).
     */
    addReaction(commentId: string, userId: string, emoji: string): Promise<void>;
    /**
     * Remove `userId`'s emoji reaction from a comment (B6). Idempotent: removing
     * a reaction that does not exist is a no-op. A user can only remove their
     * own reaction (the row is keyed by user_id).
     */
    removeReaction(commentId: string, userId: string, emoji: string): Promise<void>;
    getCommentPresenceSummary(
      spreadsheetId: string,
      rowIds?: string[],
      mentionUserId?: string,
      excludeRowIds?: string[],
    ): Promise<{ items: CommentPresenceSummaryRecord[]; total: number }>;
    getMentionSummary(spreadsheetId: string, mentionUserId: string, excludeRowIds?: string[]): Promise<CommentMentionSummary>;
    markMentionsRead(spreadsheetId: string, userId: string, excludeRowIds?: string[]): Promise<void>;
    resolveComment(commentId: string): Promise<void>;
    /**
     * Mark every unread comment in a spreadsheet as read for the given user.
     * Skips comments authored by the user themselves.
     *
     * @returns The number of comments that were newly marked as read.
     */
    markAllCommentsRead(spreadsheetId: string, userId: string, excludeRowIds?: string[]): Promise<number>;
    /**
     * Return comment presence summary, optionally enriched with current room
     * viewers when `includeViewers` is true.
     */
    getCommentPresenceSummaryWithViewers(
      spreadsheetId: string,
      rowIds?: string[],
      mentionUserId?: string,
      includeViewers?: boolean,
      excludeRowIds?: string[],
    ): Promise<{ items: CommentPresenceSummaryRecord[]; total: number; viewers?: CommentPresenceViewer[] }>;
}

export interface IPresenceService {
    // Methods if needed public
}

export interface IDashboardService {
    createDashboard(name: string, ownerId: string, description?: string): Promise<unknown>;
    getDashboard(id: string): Promise<unknown | null>;
    addWidget(dashboardId: string, widgetConfig: Record<string, unknown>): Promise<unknown>;
}

export interface IConditionalFormattingService {
    addRule(spreadsheetId: string, rule: Record<string, unknown>): void;
    getCellStyle(spreadsheetId: string, row: number, col: number, value: unknown): unknown;
}

export interface IAutomationService {
    registerTrigger(trigger: Record<string, unknown>): void;
}

export interface IViewService {
    getViewData(
      spreadsheetId: string,
      options: { filter?: Record<string, unknown>; sort?: Record<string, unknown> },
    ): Promise<{ rows: Record<string, unknown>[]; total: number }>;
}

export interface ISpreadsheetService {
    updateCell(
      userId: string,
      role: string,
      spreadsheetId: string,
      recordId: string | number,
      fieldId: string,
      rawValue: unknown,
    ): Promise<{ success: boolean; value?: unknown; error?: string; computed?: unknown }>;
}

export interface IHistoryService {
  pushUndoRedo(item: unknown): void;
  undo(unitId: string): unknown;
  redo(unitId: string): unknown;
  getStatus(unitId: string): { undos: number; redos: number };
}


export interface IAccessControlService {
  can(role: string | string[], resource: string, action: string): boolean;
  defineRole(options: Record<string, unknown>): void;
}


export interface IFormulaService {
  calculate(functionName: string, ...args: unknown[]): unknown;
  calculateFormula(expression: string, contextResolver?: (key: string) => unknown): unknown;
  getAvailableFunctions(): string[];
}
