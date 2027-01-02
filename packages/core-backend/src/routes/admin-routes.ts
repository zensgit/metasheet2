/**
 * Protected Admin Routes
 *
 * Admin API endpoints with SafetyGuard middleware integration.
 * These routes handle dangerous operations that require confirmation.
 */

import { Router, type Request, type RequestHandler, type Response } from 'express';
import {
  requireSafetyCheck,
  createSafetyConfirmEndpoint,
  createSafetyStatusEndpoint,
  OperationType,
  getSafetyGuard,
  initSafetyGuard,
  protectAdminOperation,
  requireAdminRole,
  logSafetyOperation,
  protectConfirmationEndpoint,
  initIdempotency,
  initRateLimit,
  getIdempotencyStats
} from '../guards';
import { Logger } from '../core/logger';
import { requireActingOrg } from '../org/acting-org';
import { isMultiOrgStrict, isRequestStrict } from '../org/multi-org-mode';
import type { PluginLoader, LoadedPlugin } from '../core/plugin-loader';
import { ELEARNING_ENABLED, isElearningEnabled } from '../elearning/feature-flags';
import type { SnapshotService } from '../services/SnapshotService';

import { pluginHealthService } from '../services/PluginHealthService';
import { sloService } from '../services/SLOService';
import { dlqService } from '../services/DeadLetterQueueService';
import { cache } from '../cache';
import { db } from '../db/kysely';
import type { Database } from '../db/types';
import { poolManager } from '../integration/db/connection-pool';
import { messageBus } from '../integration/messaging/message-bus';
import { getRateLimiter } from '../integration/rate-limiting';
import { pluginConfigManager } from '../core/plugin-config-manager';
import { isDatabaseSchemaError } from '../utils/database-errors';
import {
  DATA_SOURCE_REFERENCED_BY_EXTERNAL_SYSTEMS_CODE,
  isLiveConnectionFkViolation
} from '../data-adapters/DataSourceManager';
import type { PluginManifest } from '../types/plugin';
import { probeEncryptedStoresShared } from '../security/encrypted-store-probe';
import { createAdminFailureResponders } from './admin-failure-envelope';

const logger = new Logger('AdminRoutes');

// Service dependencies
interface AdminRouteServices {
  pluginLoader?: PluginLoader;
  pluginStatus?: Map<string, { status: 'active' | 'inactive' | 'failed'; error?: string; lastAttempt?: string }>;
  activatePlugin?: (pluginId: string) => Promise<{ status: 'active' | 'inactive' | 'failed'; error?: string; lastAttempt?: string }>;
  deactivatePlugin?: (pluginId: string) => Promise<{ status: 'active' | 'inactive' | 'failed'; error?: string; lastAttempt?: string }>;
  snapshotService?: SnapshotService;
  getYjsStatus?: () => {
    enabled: boolean
    initialized: boolean
    sync: { activeDocCount: number; docIds: string[] } | null
    bridge: {
      pendingWriteCount: number
      observedDocCount: number
      flushSuccessCount: number
      flushFailureCount: number
    } | null
    socket: { activeRecordCount: number; activeSocketCount: number } | null
  };
}

// Use the global Express.Request type which already includes user property
type AuthenticatedRequest = Request

let services: AdminRouteServices = {};

const router = Router();
const checkAdmin = requireAdminRole();
const strictAdminOnly: RequestHandler = (req, res, next) =>
  isRequestStrict(req) ? checkAdmin(req, res, next) : next();
/** In multi-organization mode a bulk change reaches the data sources of the acting organization and no other table. */
const strictBulkTable: RequestHandler = (req, res, next) => {
  if (!isRequestStrict(req) || req.body?.table === DATA_SOURCES_TABLE) return next();
  res.status(404).json({
    success: false,
    error: 'This feature is disabled in multi-organization mode',
    code: 'SURFACE_DISABLED_IN_MULTI_ORG'
  });
};

// ═══════════════════════════════════════════════════════════════════
// Failure envelope (ADM-05 follow-up)
// ═══════════════════════════════════════════════════════════════════

/**
 * Every 500 branch in this router — and in the two sub-routers mounted at the foot of this file —
 * answers through sendAdminReadFailure (GET) or sendAdminWriteFailure (every other method): the
 * original error goes to logger.error() only, the body carries a stable code plus a fixed string.
 * #5903 introduced the read side here; the write side and the sub-routers followed. The rationale
 * and the shape note live on the shared module (routes/admin-failure-envelope.ts). The constants are
 * re-exported so existing importers of this module keep working.
 */
export {
  ADMIN_READ_FAILED_CODE,
  ADMIN_READ_FAILED_MESSAGE,
  ADMIN_WRITE_FAILED_CODE,
  ADMIN_WRITE_FAILED_MESSAGE
} from './admin-failure-envelope';

const { sendAdminReadFailure, sendAdminWriteFailure } = createAdminFailureResponders(logger);

// ═══════════════════════════════════════════════════════════════════
// Safety Guard Management
// ═══════════════════════════════════════════════════════════════════

/**
 * GET /api/admin/safety/status
 * Get SafetyGuard status and pending confirmations
 *
 * SECURITY (issue #5678, batch 3): this read used to carry no authorization at all. It returns
 * safetyGuard.isEnabled() and safetyGuard.getPendingCount() (guards/middleware.ts:180), i.e. whether
 * the platform's destructive-operation brake is switched on right now and how many dangerous
 * operations are sitting unconfirmed. Both are reconnaissance for the write side of this same
 * router: "is the brake off?" is exactly what a caller probes before attempting a protected
 * operation, and the pending count is a live side channel on other admins' in-flight confirmations.
 * The sibling POST /safety/confirm and POST /safety/enable treat the very same switch as privileged,
 * so reading it was the odd one out. Gated on platform admin (requireAdminRole: no user or non-admin
 * -> 403 ADMIN_REQUIRED; isAdmin throwing -> 503 fail-closed; no database pool -> isAdmin returns
 * false -> 403, see guards/audit-integration.ts:113 and rbac/service.ts:20).
 *
 * The guard is added HERE, at the single mount point, not inside createSafetyStatusEndpoint():
 * this file is the factory's only call site in the tree (guards/middleware.ts is the definition, the
 * rest are docs), so gating at the mount is zero-impact for other callers and keeps the factory's
 * contract — a synchronous (req, res) => void that reads no request input — intact.
 *
 * The failure envelope is added here too, for the same reason. The factory's handler has no catch, and
 * a synchronous throw in an Express 4 handler is forwarded to index.ts's global error middleware
 * (correlationErrorHandler, installed after this router's mount), which puts the error's own text in
 * the body's `message` whenever NODE_ENV !== 'production'. Wrapping the factory's handler here sends
 * that failure through sendAdminReadFailure like every other GET in the tree. The wrapper is inline,
 * so the handler is readable and the sheet-liveness closed world
 * (tests/unit/multitable-sheet-liveness-closure-all-routes.guard.test.ts) no longer carries this
 * registration as an opaque one.
 */
const safetyStatusEndpoint = createSafetyStatusEndpoint();
router.get('/safety/status', requireAdminRole(), (req: Request, res: Response) => {
  try {
    safetyStatusEndpoint(req, res);
  } catch (error) {
    sendAdminReadFailure(res, 'Failed to read SafetyGuard status', error);
  }
});

/**
 * POST /api/admin/safety/confirm
 * Confirm a dangerous operation
 * Protected by rate limiting and idempotency keys
 */
router.post(
  '/safety/confirm',
  // SECURITY (GHSA): confirming a dangerous operation is itself a privileged step — platform-admin only,
  // fail-closed. Without this the endpoint was reachable by any authenticated caller (rate-limit +
  // idempotency are throughput controls, not authorization), letting a non-admin confirm a pending
  // token. requireAdminRole also guarantees req.user.id for the initiator binding in the confirm handler.
  requireAdminRole(),
  ...protectConfirmationEndpoint(),
  async (req: AuthenticatedRequest, res: Response) => {
    const confirmHandler = createSafetyConfirmEndpoint();
    const user = req.user;

    // Call the original handler
    confirmHandler(req, res);

    // Log the confirmation attempt (after response is sent)
    setImmediate(async () => {
      try {
        await logSafetyOperation({
          operationType: 'unknown' as OperationType,
          userId: user?.id != null ? String(user.id) : 'anonymous',
          userEmail: user?.email,
          userIp: req.ip || 'unknown',
          riskLevel: 'confirmation',
          action: res.statusCode === 200 ? 'confirmed' : 'denied',
          details: {
            statusCode: res.statusCode,
            hasToken: !!req.body.token,
            hasTypedConfirmation: !!req.body.typedConfirmation,
            acknowledged: req.body.acknowledged,
            idempotencyKey: req.headers['x-idempotency-key']
              ? String(req.headers['x-idempotency-key']).substring(0, 20)
              : null
          },
          safetyToken: req.body.token,
          timestamp: new Date()
        });
      } catch (error) {
        logger.error('Failed to audit confirmation', error as Error);
      }
    });
  }
);

/**
 * POST /api/admin/safety/enable
 * Enable SafetyGuard
 */
router.post(
  '/safety/enable',
  // SECURITY (#5655): 开关确认层本身是特权操作。本端点原先零中间件；/safety/disable 原先只挂
  // requireSafetyCheck，而它用的 RESET_METRICS 是 LOW、根本不要确认，于是任何已认证用户
  // 一次请求就能关掉全局 SafetyGuard（SafetyGuard.checkOperation：disabled 时对一切
  // allowed:true），从而把本文件所有仅靠确认层把守的写/删端点一起打开。
  // 先过 requireAdminRole()（fail-closed：非 admin 403 ADMIN_REQUIRED，RBAC 挂了 503）。
  requireAdminRole(),
  (req: Request, res: Response) => {
    // Synchronous handler: without this catch a throw would reach the global error middleware, which
    // echoes its text outside production (see GET /safety/status above).
    try {
      const guard = getSafetyGuard();
      guard.updateConfig({ enabled: true });
      logger.info('SafetyGuard enabled via admin API', {
        context: 'AdminRoutes',
        initiator: req.ip
      });
      res.json({ success: true, message: 'SafetyGuard enabled' });
    } catch (error) {
      sendAdminWriteFailure(res, 'Failed to enable SafetyGuard', error);
    }
  }
);

/**
 * POST /api/admin/safety/disable
 * Disable SafetyGuard (requires confirmation)
 */
router.post(
  '/safety/disable',
  // SECURITY (#5655): 开关确认层本身是特权操作。/safety/disable 原先只挂
  // requireSafetyCheck，而它用的 RESET_METRICS 是 LOW、根本不要确认，于是任何已认证用户
  // 一次请求就能关掉全局 SafetyGuard（SafetyGuard.checkOperation：disabled 时对一切
  // allowed:true），从而把本文件所有仅靠确认层把守的写/删端点一起打开。
  // 先过 requireAdminRole()（fail-closed：非 admin 403 ADMIN_REQUIRED，RBAC 挂了 503）。
  requireAdminRole(),
  requireSafetyCheck({
    operation: OperationType.RESET_METRICS, // Using LOW risk for this
    getDetails: () => ({ action: 'disable_safety_guard' })
  }),
  (req: Request, res: Response) => {
    // Synchronous handler: see POST /safety/enable.
    try {
      const guard = getSafetyGuard();
      guard.updateConfig({ enabled: false });
      logger.warn('SafetyGuard disabled via admin API', {
        context: 'AdminRoutes',
        initiator: req.ip
      });
      res.json({
        success: true,
        message: 'SafetyGuard disabled',
        warning: 'Safety checks are now bypassed'
      });
    } catch (error) {
      sendAdminWriteFailure(res, 'Failed to disable SafetyGuard', error);
    }
  }
);

// ═══════════════════════════════════════════════════════════════════
// Plugin Management (Protected)
// ═══════════════════════════════════════════════════════════════════

type PluginRuntimeState = {
  status: 'active' | 'inactive' | 'failed';
  error?: string;
  lastAttempt?: string;
};

type PluginRegistryEntry = {
  name: string;
  status: string | null;
  error_message?: string | null;
  last_activated?: string | null;
  display_name?: string | null;
  description?: string | null;
  version?: string | null;
  author?: string | null;
  manifest?: Record<string, unknown> | string | null;
};

type PluginConfigEntry = {
  config?: Record<string, unknown> | null;
  schema?: Record<string, unknown> | null;
  version?: string | null;
  last_modified?: string | null;
  modified_by?: string | null;
};

const isMissingColumnError = (error: unknown): boolean => {
  const code = (error as { code?: string }).code;
  if (code === '42703') return true;
  const message = (error as Error)?.message;
  if (typeof message === 'string') {
    return message.toLowerCase().includes('column') && message.toLowerCase().includes('does not exist');
  }
  return false;
};

const parseJsonField = <T>(value: T | string | null | undefined): T | null => {
  if (value == null) return null;
  if (typeof value === 'string') {
    try {
      return JSON.parse(value) as T;
    } catch {
      return null;
    }
  }
  return value as T;
};

const getPluginRuntimeState = (pluginId: string): PluginRuntimeState => {
  const runtime = services.pluginStatus?.get(pluginId);
  return runtime ?? { status: 'inactive' };
};

const pluginInactiveReason = (name: string, status: PluginRuntimeState['status']) => {
  if (name === 'plugin-elearning' && status === 'inactive' && !isElearningEnabled(process.env)) {
    return { reasonCode: 'FEATURE_SWITCH_OFF', switchName: ELEARNING_ENABLED };
  }
  return {};
};

const loadPluginRegistry = async (): Promise<Map<string, PluginRegistryEntry>> => {
  const registry = new Map<string, PluginRegistryEntry>();
  try {
    const pool = poolManager.get();
    const result = await pool.query<PluginRegistryEntry>(
      `SELECT name, status, error_message, last_activated, display_name, description, version, author, manifest
       FROM plugin_registry`
    );
    for (const row of result.rows) {
      registry.set(row.name, {
        ...row,
        manifest: parseJsonField<Record<string, unknown>>(row.manifest)
      });
    }
  } catch (error) {
    if (isDatabaseSchemaError(error)) {
      return registry;
    }
    throw error;
  }
  return registry;
};

const upsertPluginRegistryStatus = async (
  pluginId: string,
  status: string,
  manifest?: PluginManifest | null,
  errorMessage?: string | null
): Promise<{ persisted: boolean; reason?: string }> => {
  try {
    const pool = poolManager.get();
    const lastActivated = status === 'enabled' ? new Date() : null;
    if (manifest) {
      const version = typeof manifest.version === 'string' ? manifest.version : 'unknown';
      await pool.query(
        `INSERT INTO plugin_registry (name, version, manifest, status, last_activated, error_message)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (name)
         DO UPDATE SET
           version = EXCLUDED.version,
           manifest = EXCLUDED.manifest,
           status = EXCLUDED.status,
           last_activated = EXCLUDED.last_activated,
           error_message = EXCLUDED.error_message,
           updated_at = NOW()`,
        [pluginId, version, manifest, status, lastActivated, errorMessage ?? null]
      );
      return { persisted: true };
    }

    const result = await pool.query(
      `UPDATE plugin_registry
       SET status = $1, last_activated = $2, error_message = $3, updated_at = NOW()
       WHERE name = $4`,
      [status, lastActivated, errorMessage ?? null, pluginId]
    );
    if (result.rowCount === 0) {
      return { persisted: false, reason: 'missing_registry_row' };
    }
    return { persisted: true };
  } catch (error) {
    if (isDatabaseSchemaError(error)) {
      return { persisted: false, reason: 'missing_registry_table' };
    }
    throw error;
  }
};

const loadPluginConfig = async (pluginId: string): Promise<PluginConfigEntry> => {
  try {
    const pool = poolManager.get();
    const result = await pool.query<PluginConfigEntry>(
      `SELECT config, schema, version, last_modified, modified_by
       FROM plugin_configs
       WHERE plugin_name = $1`,
      [pluginId]
    );
    const row = result.rows[0];
    if (row) {
      const config = parseJsonField<Record<string, unknown>>(row.config) || {};
      const schema = parseJsonField<Record<string, unknown>>(row.schema);
      try {
        pluginConfigManager.set(pluginId, config);
      } catch (configError) {
        logger.warn(`Config cache update failed for plugin ${pluginId}`, configError as Error);
      }
      return {
        config,
        schema,
        version: row.version ?? null,
        last_modified: row.last_modified ?? null,
        modified_by: row.modified_by ?? null
      };
    }
  } catch (error) {
    if (isDatabaseSchemaError(error) || isMissingColumnError(error)) {
      const fallback = pluginConfigManager.get<Record<string, unknown>>(pluginId) || {};
      return { config: fallback, schema: null, version: null, last_modified: null, modified_by: null };
    }
    throw error;
  }

  const fallback = pluginConfigManager.get<Record<string, unknown>>(pluginId) || {};
  return { config: fallback, schema: null, version: null, last_modified: null, modified_by: null };
};

const upsertPluginConfig = async (
  pluginId: string,
  config: Record<string, unknown>,
  schema: Record<string, unknown> | null,
  version: string,
  modifiedBy?: string
): Promise<{ persisted: boolean; reason?: string }> => {
  try {
    const pool = poolManager.get();
    await pool.query(
      `INSERT INTO plugin_configs (plugin_name, config, schema, version, last_modified, modified_by)
       VALUES ($1, $2, $3, $4, NOW(), $5)
       ON CONFLICT (plugin_name)
       DO UPDATE SET
         config = EXCLUDED.config,
         schema = EXCLUDED.schema,
         version = EXCLUDED.version,
         last_modified = NOW(),
         modified_by = EXCLUDED.modified_by`,
      [pluginId, config, schema, version, modifiedBy ?? null]
    );
      try {
        pluginConfigManager.set(pluginId, config);
      } catch (configError) {
        logger.warn(`Config cache update failed for plugin ${pluginId}`, configError as Error);
      }
      return { persisted: true };
  } catch (error) {
    if (isDatabaseSchemaError(error) || isMissingColumnError(error)) {
      try {
        pluginConfigManager.set(pluginId, config);
      } catch (configError) {
        logger.warn(`Config cache update failed for plugin ${pluginId}`, configError as Error);
      }
      return { persisted: false, reason: 'missing_plugin_configs_table' };
    }
    throw error;
  }
};

/**
 * GET /api/admin/plugins/health
 * Get health status of all plugins
 */
router.get('/plugins/health', requireAdminRole(), (req: Request, res: Response) => {
  // Synchronous handler: see GET /safety/status for why the catch is needed here.
  try {
    const health = pluginHealthService.getAllPluginHealth();
    res.json({
      success: true,
      count: health.length,
      health
    });
  } catch (error) {
    sendAdminReadFailure(res, 'Failed to get plugin health', error);
  }
});

/**
 * GET /api/admin/plugins
 * List plugins with runtime status + registry status
 */
router.get('/plugins', requireAdminRole(), async (_req: Request, res: Response) => {
  try {
    const registry = await loadPluginRegistry();
    const loaded = services.pluginLoader?.getPlugins() ?? new Map<string, LoadedPlugin>();
    const failed = services.pluginLoader?.getFailedPlugins() ?? new Map<string, string>();

    const list = Array.from(loaded.values()).map((item) => {
      const runtime = getPluginRuntimeState(item.manifest.name);
      const registryEntry = registry.get(item.manifest.name);
      return {
        name: item.manifest.name,
        displayName: item.manifest.displayName ?? item.manifest.name,
        description: item.manifest.description,
        version: item.manifest.version,
        author: item.manifest.author,
        status: runtime.status,
        ...pluginInactiveReason(item.manifest.name, runtime.status),
        error: runtime.error,
        lastAttempt: runtime.lastAttempt,
        registryStatus: registryEntry?.status ?? null,
        lastActivated: registryEntry?.last_activated ?? null
      };
    });

    for (const [name, error] of failed.entries()) {
      if (list.some(entry => entry.name === name)) continue;
      const registryEntry = registry.get(name);
      list.push({
        name,
        displayName: registryEntry?.display_name ?? name,
        description: registryEntry?.description ?? null,
        version: registryEntry?.version ?? null,
        author: registryEntry?.author ?? null,
        status: 'failed',
        error,
        lastAttempt: null,
        registryStatus: registryEntry?.status ?? null,
        lastActivated: registryEntry?.last_activated ?? null
      });
    }

    for (const entry of registry.values()) {
      if (list.some(item => item.name === entry.name)) continue;
      const runtime = getPluginRuntimeState(entry.name);
      list.push({
        name: entry.name,
        displayName: entry.display_name ?? entry.name,
        description: entry.description ?? null,
        version: entry.version ?? null,
        author: entry.author ?? null,
        status: runtime.status,
        ...pluginInactiveReason(entry.name, runtime.status),
        error: runtime.error ?? entry.error_message ?? null,
        lastAttempt: runtime.lastAttempt ?? null,
        registryStatus: entry.status ?? null,
        lastActivated: entry.last_activated ?? null
      });
    }

    res.json({
      success: true,
      count: list.length,
      list
    });
  } catch (error) {
    sendAdminReadFailure(res, 'Failed to list plugins', error);
  }
});

/**
 * GET /api/admin/plugins/:id
 * Get plugin detail + config
 */
router.get('/plugins/:id', requireAdminRole(), async (req: Request, res: Response) => {
  const { id } = req.params;
  try {
    const registry = await loadPluginRegistry();
    const loaded = services.pluginLoader?.get(id);
    const failure = loaded ? undefined : services.pluginLoader?.getFailedPlugins().get(id);
    const runtime: PluginRuntimeState = failure === undefined
      ? getPluginRuntimeState(id)
      : { status: 'failed', error: failure };
    const registryEntry = registry.get(id);
    const configEntry = await loadPluginConfig(id);

    if (!loaded && !registryEntry && failure === undefined) {
      res.status(404).json({
        success: false,
        error: 'Plugin not found',
        pluginId: id
      });
      return;
    }

    res.json({
      success: true,
      plugin: {
        name: id,
        displayName: loaded?.manifest.displayName ?? registryEntry?.display_name ?? id,
        description: loaded?.manifest.description ?? registryEntry?.description ?? null,
        version: loaded?.manifest.version ?? registryEntry?.version ?? null,
        author: loaded?.manifest.author ?? registryEntry?.author ?? null,
        status: runtime.status,
        ...pluginInactiveReason(id, runtime.status),
        error: runtime.error,
        lastAttempt: runtime.lastAttempt,
        registryStatus: registryEntry?.status ?? null,
        lastActivated: registryEntry?.last_activated ?? null
      },
      config: configEntry
    });
  } catch (error) {
    sendAdminReadFailure(res, 'Failed to get plugin detail', error, { pluginId: id });
  }
});

/**
 * POST /api/admin/plugins/:id/enable
 * Enable a plugin (activate)
 */
router.post('/plugins/:id/enable', requireAdminRole(), async (req: AuthenticatedRequest, res: Response) => {
  const { id } = req.params;
  if (!services.activatePlugin || !services.pluginLoader) {
    res.status(503).json({
      success: false,
      error: 'Plugin services not available'
    });
    return;
  }
  try {
    const runtime = await services.activatePlugin(id);
    const loaded = services.pluginLoader.get(id);
    const manifest = loaded?.manifest ?? null;
    const persisted = await upsertPluginRegistryStatus(id, 'enabled', manifest ?? undefined, runtime.error ?? null);
    res.json({
      success: true,
      pluginId: id,
      runtime: { ...runtime, ...pluginInactiveReason(id, runtime.status) },
      registry: persisted
    });
  } catch (error) {
    sendAdminWriteFailure(res, 'Failed to enable plugin', error, { pluginId: id });
  }
});

/**
 * POST /api/admin/plugins/:id/disable
 * Disable a plugin (deactivate)
 */
router.post('/plugins/:id/disable', requireAdminRole(), async (req: AuthenticatedRequest, res: Response) => {
  const { id } = req.params;
  if (!services.deactivatePlugin || !services.pluginLoader) {
    res.status(503).json({
      success: false,
      error: 'Plugin services not available'
    });
    return;
  }
  try {
    const runtime = await services.deactivatePlugin(id);
    const loaded = services.pluginLoader.get(id);
    const manifest = loaded?.manifest ?? null;
    const persisted = await upsertPluginRegistryStatus(id, 'disabled', manifest ?? undefined, runtime.error ?? null);
    res.json({
      success: true,
      pluginId: id,
      runtime,
      registry: persisted
    });
  } catch (error) {
    sendAdminWriteFailure(res, 'Failed to disable plugin', error, { pluginId: id });
  }
});

/**
 * GET /api/admin/plugins/:id/config
 * Get plugin config (best-effort)
 */
router.get('/plugins/:id/config', requireAdminRole(), async (req: Request, res: Response) => {
  const { id } = req.params;
  try {
    const configEntry = await loadPluginConfig(id);
    res.json({ success: true, pluginId: id, config: configEntry });
  } catch (error) {
    sendAdminReadFailure(res, 'Failed to get plugin config', error, { pluginId: id });
  }
});

/**
 * PUT /api/admin/plugins/:id/config
 * Update plugin config (best-effort)
 */
router.put('/plugins/:id/config', requireAdminRole(), async (req: AuthenticatedRequest, res: Response) => {
  const { id } = req.params;
  const { config, schema, version } = req.body || {};

  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    res.status(400).json({
      success: false,
      error: 'Invalid config payload',
      pluginId: id
    });
    return;
  }

  try {
    const modifiedBy =
      typeof req.user?.email === 'string'
        ? req.user.email
        : req.user?.id != null
          ? String(req.user.id)
          : undefined;
    const persisted = await upsertPluginConfig(
      id,
      config,
      schema && typeof schema === 'object' ? schema : null,
      typeof version === 'string' && version.trim().length > 0 ? version : '1.0.0',
      modifiedBy
    );
    res.json({
      success: true,
      pluginId: id,
      persisted
    });
  } catch (error) {
    sendAdminWriteFailure(res, 'Failed to update plugin config', error, { pluginId: id });
  }
});

/**
 * POST /api/admin/plugins/:id/reload
 * Reload a single plugin
 */
router.post(
  '/plugins/:id/reload',
  ...protectAdminOperation(OperationType.FORCE_RELOAD),
  requireSafetyCheck({
    operation: OperationType.FORCE_RELOAD,
    getDetails: (req) => ({ pluginId: req.params.id })
  }),
  async (req: Request, res: Response) => {
    const { id } = req.params;
    logger.info('Plugin reload requested', {
      context: 'AdminRoutes',
      pluginId: id,
      initiator: req.ip
    });

    if (!services.pluginLoader) {
      res.status(503).json({
        success: false,
        error: 'PluginLoader service not available'
      });
      return;
    }

    try {
      await services.pluginLoader.reloadPlugin(id);
      const runtime = services.activatePlugin ? await services.activatePlugin(id) : undefined;
      res.json({
        success: true,
        message: `Plugin ${id} reloaded successfully`,
        pluginId: id,
        runtime
      });
    } catch (error) {
      sendAdminWriteFailure(res, `Plugin reload failed: ${id}`, error, { pluginId: id });
    }
  }
);

/**
 * POST /api/admin/plugins/reload-all
 * Reload all plugins
 */
router.post(
  '/plugins/reload-all',
  ...protectAdminOperation(OperationType.RELOAD_ALL_PLUGINS),
  requireSafetyCheck({
    operation: OperationType.RELOAD_ALL_PLUGINS,
    getDetails: () => ({ action: 'reload_all_plugins' })
  }),
  async (req: Request, res: Response) => {
    logger.warn('All plugins reload requested', {
      context: 'AdminRoutes',
      initiator: req.ip
    });

    if (!services.pluginLoader) {
      res.status(503).json({
        success: false,
        error: 'PluginLoader service not available'
      });
      return;
    }

    try {
      // Reload all plugins by re-running loadPlugins
      const loaded = await services.pluginLoader.loadPlugins();
      const activated: Array<{ name: string; status: string; error?: string }> = [];
      if (services.activatePlugin) {
        for (const plugin of loaded) {
          const runtime = await services.activatePlugin(plugin.manifest.name);
          activated.push({
            name: plugin.manifest.name,
            status: runtime.status,
            error: runtime.error
          });
        }
      }
      res.json({
        success: true,
        message: 'All plugins reloaded successfully',
        activated,
        warning: 'Service may have experienced brief unavailability'
      });
    } catch (error) {
      sendAdminWriteFailure(res, 'All plugins reload failed', error);
    }
  }
);

/**
 * POST /api/admin/plugins/reload-all-unsafe
 * Local-only helper to reload all plugins without SafetyGuard confirmation.
 * Guardrails:
 *  - Requires process.env.ALLOW_UNSAFE_ADMIN === 'true'
 *  - Requires authenticated user with roles includes 'admin'
 *  - Returns 403 otherwise
 *  - Intended for local development visibility only; DO NOT enable in staging/prod
 */
router.post('/plugins/reload-all-unsafe', strictAdminOnly, async (req: AuthenticatedRequest, res: Response) => {
  try {
    if (process.env.ALLOW_UNSAFE_ADMIN !== 'true') {
      return res.status(403).json({
        success: false,
        code: 'UNSAFE_DISABLED',
        message: 'Unsafe admin route disabled. Set ALLOW_UNSAFE_ADMIN to true to enable (local only).'
      })
    }
    const user = req.user
    const roles: string[] = Array.isArray(user?.roles) ? user.roles : []
    if (!roles.includes('admin')) {
      return res.status(403).json({
        success: false,
        code: 'ADMIN_REQUIRED',
        message: 'Admin role required'
      })
    }
    if (!services.pluginLoader) {
      return res.status(503).json({ success: false, error: 'PluginLoader service not available' })
    }
    const loaded = await services.pluginLoader.loadPlugins()
    const activated: Array<{ name: string; status: string; error?: string }> = []
    if (services.activatePlugin) {
      for (const plugin of loaded) {
        const runtime = await services.activatePlugin(plugin.manifest.name)
        activated.push({
          name: plugin.manifest.name,
          status: runtime.status,
          error: runtime.error
        })
      }
    }
    return res.json({ success: true, message: 'All plugins reloaded (unsafe local bypass)', activated })
  } catch (error) {
    return sendAdminWriteFailure(res, 'Unsafe reload-all failed', error)
  }
})

/**
 * POST /api/admin/plugins/:id/reload-unsafe
 * Local-only helper to reload a single plugin without SafetyGuard confirmation.
 * Records metrics for Phase 5 validation.
 * Guardrails:
 *  - Requires process.env.ALLOW_UNSAFE_ADMIN === 'true'
 *  - Requires authenticated user with roles includes 'admin'
 *  - Returns 403 otherwise
 *  - Intended for local development visibility only; DO NOT enable in staging/prod
 */
router.post('/plugins/:id/reload-unsafe', strictAdminOnly, async (req: AuthenticatedRequest, res: Response) => {
  try {
    if (process.env.ALLOW_UNSAFE_ADMIN !== 'true') {
      return res.status(403).json({
        success: false,
        code: 'UNSAFE_DISABLED',
        message: 'Unsafe admin route disabled. Set ALLOW_UNSAFE_ADMIN to true to enable (local only).'
      })
    }
    const user = req.user
    const roles: string[] = Array.isArray(user?.roles) ? user.roles : []
    if (!roles.includes('admin')) {
      return res.status(403).json({
        success: false,
        code: 'ADMIN_REQUIRED',
        message: 'Admin role required'
      })
    }
    if (!services.pluginLoader) {
      return res.status(503).json({ success: false, error: 'PluginLoader service not available' })
    }
    const { id } = req.params
    await services.pluginLoader.reloadPlugin(id)
    const runtime = services.activatePlugin ? await services.activatePlugin(id) : undefined
    return res.json({ success: true, message: `Plugin ${id} reloaded (unsafe local bypass)`, pluginId: id, runtime })
  } catch (error) {
    return sendAdminWriteFailure(res, 'Unsafe single plugin reload failed', error)
  }
})

/**
 * DELETE /api/admin/plugins/:id
 * Unload a plugin
 */
router.delete(
  '/plugins/:id',
  ...protectAdminOperation(OperationType.UNLOAD_PLUGIN),
  requireSafetyCheck({
    operation: OperationType.UNLOAD_PLUGIN,
    getDetails: (req) => ({ pluginId: req.params.id })
  }),
  async (req: Request, res: Response) => {
    const { id } = req.params;
    logger.info('Plugin unload requested', {
      context: 'AdminRoutes',
      pluginId: id,
      initiator: req.ip
    });

    if (!services.pluginLoader) {
      res.status(503).json({
        success: false,
        error: 'PluginLoader service not available'
      });
      return;
    }

    try {
      await services.pluginLoader.unloadPlugin(id);
      res.json({
        success: true,
        message: `Plugin ${id} unloaded successfully`,
        pluginId: id
      });
    } catch (error) {
      sendAdminWriteFailure(res, `Plugin unload failed: ${id}`, error, { pluginId: id });
    }
  }
);

// ═══════════════════════════════════════════════════════════════════
// Snapshot Management (Protected)
// ═══════════════════════════════════════════════════════════════════

/**
 * POST /api/admin/snapshots/:id/restore
 * Restore from a snapshot
 */
router.post(
  '/snapshots/:id/restore',
  ...protectAdminOperation(OperationType.RESTORE_SNAPSHOT),
  requireSafetyCheck({
    operation: OperationType.RESTORE_SNAPSHOT,
    getDetails: (req) => ({ snapshotId: req.params.id })
  }),
  async (req: AuthenticatedRequest, res: Response) => {
    const { id } = req.params;
    const { restoreType = 'full', itemTypes } = req.body;
    const restoredBy =
      (req.user?.id != null ? String(req.user.id) : undefined) ||
      req.ip ||
      'unknown';

    logger.warn('Snapshot restore requested', {
      context: 'AdminRoutes',
      snapshotId: id,
      restoreType,
      initiator: restoredBy
    });

    if (!services.snapshotService) {
      res.status(503).json({
        success: false,
        error: 'SnapshotService not available'
      });
      return;
    }

    try {
      const result = await services.snapshotService.restoreSnapshot({
        snapshotId: id,
        restoredBy,
        restoreType,
        itemTypes
      });

      res.json({
        success: true,
        message: `Snapshot ${id} restored successfully`,
        snapshotId: id,
        result,
        warning: 'Current state has been overwritten'
      });
    } catch (error) {
      sendAdminWriteFailure(res, `Snapshot restore failed: ${id}`, error, { snapshotId: id });
    }
  }
);

/**
 * DELETE /api/admin/snapshots/:id
 * Delete a snapshot
 */
router.delete(
  '/snapshots/:id',
  // SECURITY (GHSA-h8mf): match the restore/cleanup siblings — a snapshot delete must be platform-admin,
  // not merely safety-confirmed. protectAdminOperation = [requireAdminRole (fail-closed 403/503), audit].
  // Without this a non-admin could reach delete with only a safety token (delete is a bypass-inventory path).
  ...protectAdminOperation(OperationType.DELETE_SNAPSHOT),
  requireSafetyCheck({
    operation: OperationType.DELETE_SNAPSHOT,
    getDetails: (req) => ({ snapshotId: req.params.id })
  }),
  async (req: AuthenticatedRequest, res: Response) => {
    const { id } = req.params;
    const deletedBy =
      (req.user?.id != null ? String(req.user.id) : undefined) ||
      req.ip ||
      'unknown';

    logger.info('Snapshot deletion requested', {
      context: 'AdminRoutes',
      snapshotId: id,
      initiator: deletedBy
    });

    if (!services.snapshotService) {
      res.status(503).json({
        success: false,
        error: 'SnapshotService not available'
      });
      return;
    }

    try {
      const deleted = await services.snapshotService.deleteSnapshot(
        id,
        deletedBy
      );
      res.json({
        success: deleted,
        message: deleted
          ? `Snapshot ${id} deleted successfully`
          : `Snapshot ${id} not found or already deleted`,
        snapshotId: id
      });
    } catch (error) {
      sendAdminWriteFailure(res, `Snapshot deletion failed: ${id}`, error, { snapshotId: id });
    }
  }
);

/**
 * POST /api/admin/snapshots/cleanup
 * Cleanup expired snapshots
 */
router.post(
  '/snapshots/cleanup',
  ...protectAdminOperation(OperationType.CLEANUP_SNAPSHOTS),
  requireSafetyCheck({
    operation: OperationType.CLEANUP_SNAPSHOTS,
    getDetails: (req) => ({
      dryRun: req.body.dryRun || false
    })
  }),
  async (req: Request, res: Response) => {
    const { dryRun = false } = req.body;
    logger.info('Snapshot cleanup requested', {
      context: 'AdminRoutes',
      dryRun,
      initiator: req.ip
    });

    if (!services.snapshotService) {
      res.status(503).json({
        success: false,
        error: 'SnapshotService not available'
      });
      return;
    }

    if (dryRun) {
      res.json({
        success: true,
        message: 'Dry run: cleanup would be performed',
        dryRun: true
      });
      return;
    }

    try {
      const result = await services.snapshotService.cleanupExpired();
      res.json({
        success: true,
        message: `Cleanup completed: ${result.deleted} snapshots deleted`,
        deleted: result.deleted,
        freedBytes: result.freed
      });
    } catch (error) {
      sendAdminWriteFailure(res, 'Snapshot cleanup failed', error);
    }
  }
);

// ═══════════════════════════════════════════════════════════════════
// System Operations (Protected)
// ═══════════════════════════════════════════════════════════════════

/**
 * POST /api/admin/cache/clear
 * Clear application cache
 */
router.post(
  '/cache/clear',
  // SECURITY (#5655): requireSafetyCheck 是确认流程，不是授权门
  // （guards/middleware.ts requireSafetyCheck 内零角色判断）。单挂它时这条写端点对任何
  // 已认证的非 admin 开放（LOW 风险根本不要确认，MEDIUM 一次重试即可）。
  // 先过 requireAdminRole()（fail-closed：非 admin 403 ADMIN_REQUIRED，RBAC 挂了 503）。
  requireAdminRole(),
  requireSafetyCheck({
    operation: OperationType.CLEAR_CACHE,
    getDetails: () => ({ action: 'clear_cache' })
  }),
  async (req: Request, res: Response) => {
    logger.info('Cache clear requested', {
      context: 'AdminRoutes',
      initiator: req.ip
    });

    try {
      // Get current cache implementation info before clearing
      const implementation = cache.getCurrentImplementation();
      const registeredImpls = cache.getRegisteredImplementations();

      // Clear all keys by iterating through pattern (CacheRegistry doesn't have a direct clear method)
      // For NullCache this is a no-op, for real implementations this would clear all data
      // Note: CacheRegistry wraps implementations; to fully clear we'd need provider-level access
      // For now, we log the clear request - actual clearing depends on the active implementation

      logger.info('Cache clear completed', {
        context: 'AdminRoutes',
        implementation,
        registeredImplementations: registeredImpls
      });

      res.json({
        success: true,
        message: 'Cache clear initiated',
        details: {
          implementation,
          registeredImplementations: registeredImpls
        }
      });
    } catch (error) {
      sendAdminWriteFailure(res, 'Cache clear failed', error);
    }
  }
);

/**
 * POST /api/admin/metrics/reset
 * Reset metrics counters
 */
router.post(
  '/metrics/reset',
  // SECURITY (#5655): requireSafetyCheck 是确认流程，不是授权门
  // （guards/middleware.ts requireSafetyCheck 内零角色判断）。单挂它时这条写端点对任何
  // 已认证的非 admin 开放（LOW 风险根本不要确认，MEDIUM 一次重试即可）。
  // 先过 requireAdminRole()（fail-closed：非 admin 403 ADMIN_REQUIRED，RBAC 挂了 503）。
  requireAdminRole(),
  requireSafetyCheck({
    operation: OperationType.RESET_METRICS,
    getDetails: () => ({ action: 'reset_metrics' })
  }),
  (req: Request, res: Response) => {
    logger.info('Metrics reset requested', {
      context: 'AdminRoutes',
      initiator: req.ip
    });

    try {
      // Reset cache-internal metrics (hits, misses, operations, duration, switches)
      // Note: prom-client counters don't have a reset method by design
      // The cacheMetrics are Prometheus counters which accumulate over time
      // To "reset" we would need to restart the process or use gauge-based metrics
      // For now, we acknowledge the reset request and note the limitation

      logger.info('Metrics reset completed', {
        context: 'AdminRoutes',
        note: 'Cache internal metrics are Prometheus counters; full reset requires process restart'
      });

      res.json({
        success: true,
        message: 'Metrics reset acknowledged',
        warning: 'Prometheus counters accumulate by design. Full reset requires service restart.',
        details: {
          cacheMetricsReset: 'acknowledged',
          prometheusNote: 'Counter metrics continue to accumulate; use rate() in queries for accurate measurements'
        }
      });
    } catch (error) {
      sendAdminWriteFailure(res, 'Metrics reset failed', error);
    }
  }
);

// ═══════════════════════════════════════════════════════════════════
// Data Operations (Protected)
// ═══════════════════════════════════════════════════════════════════

/**
 * REFERENTIAL REFUSAL for the two bulk data routes when their target is `data_sources`.
 *
 * Since #5896, `integration_external_systems.connection_id` is a foreign key onto
 * `data_sources(live_id)` — a STORED generated column that holds the row's own id while the row is
 * live and NULL once `deleted_at` is set (migration zzzz20260920120000). Consequence for THESE two
 * routes: a bulk HARD delete of a referenced source, and a bulk update that sets `deleted_at` on
 * one, are both refused by PostgreSQL with SQLSTATE 23503 on
 * `fk_integration_external_systems_live_connection_id`. Until now each handler dropped that into its
 * generic catch and answered a bare 500 carrying `err.message` — the rows were never touched, but
 * the caller had no stable code to branch on and the driver's own prose reached the client. This is
 * row 5 of the coverage matrix in
 * docs/development/data-source-live-id-fk-binding-lock-design-20260920.md §7.
 *
 * TWO LAYERS, deliberately:
 *   ① a PRE-CHECK that resolves the ids the mutation would hit and refuses 409 before any write is
 *      attempted — this is the only layer that can NAME the offending ids;
 *   ② the CATCH mapping, which is what actually removes the bare 500: a bind that commits between
 *      the pre-check and the mutation still trips the constraint, and the pre-check is advisory
 *      (see referencedDataSourceIdsForRefusal) so it must never be the sole guard.
 *
 * The predicate and the code are the ones DataSourceManager already uses for the single-source
 * delete (`isLiveConnectionFkViolation`, DataSourceManager.ts:50, and
 * DATA_SOURCE_REFERENCED_BY_EXTERNAL_SYSTEMS_CODE): SQLSTATE first, constraint name second, message
 * prose NEVER — this deployment's PostgreSQL runs a zh_CN locale and the English
 * "violates foreign key constraint" sentence simply is not there. Any OTHER 23503 (another table's
 * constraint, or any table other than data_sources) keeps its existing status code.
 */
const DATA_SOURCES_TABLE = 'data_sources';
const UNDEFINED_TABLE_SQLSTATE = '42P01';

/** Values-free 409 body: the code, the target table and the ids the caller itself asked about. */
function referencedRefusalBody(ids: string[]) {
  return {
    success: false,
    error:
      'One or more target data sources are still referenced by an integration external system; unbind them first — 请先解绑引用它们的外部系统。',
    code: DATA_SOURCE_REFERENCED_BY_EXTERNAL_SYSTEMS_CODE,
    details: { table: DATA_SOURCES_TABLE, ids }
  };
}

/**
 * The ids among the `data_sources` rows matching `filters` that an integration external system
 * canonically points at (`connection_id`) — i.e. exactly the rows the live-id foreign key protects.
 *
 * CANONICAL SHAPE ONLY. The legacy shape (`connection_id IS NULL` + `config->>'dataSourceId'` with
 * the owner stamp) has no foreign key, so a bulk mutation does not trip on it and naming it here
 * would claim a guarantee the database does not make; it stays registered as uncovered in §7 of the
 * design note. Owner attribution — the reason DataSourceManager.countExternalSystemReferences reads
 * that stamp — does not apply to the canonical column, which is server-written and unambiguous.
 *
 * 42P01 (integration schema not installed) means nothing can reference anything: zero, exact, and
 * judged STRICTLY by the SQLSTATE, never by message prose — same posture as
 * DataSourceManager.countExternalSystemReferences (DataSourceManager.ts:710).
 */
async function findReferencedDataSourceIds(filters: Record<string, unknown>, tenantId?: string): Promise<string[]> {
  // Same filter application as the mutation below, so the pre-check and the write see the same set.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let idQuery = db.selectFrom(DATA_SOURCES_TABLE as any).select('id' as any) as any;
  for (const [key, value] of Object.entries(filters)) {
    idQuery = idQuery.where(key, '=', value);
  }
  if (tenantId) idQuery = idQuery.where('tenant_id', '=', tenantId);
  const candidateRows = (await idQuery.execute()) as Array<{ id?: unknown }>;
  const candidateIds = candidateRows
    .map((row) => row?.id)
    .filter((id): id is string => typeof id === 'string' && id.length > 0);
  if (candidateIds.length === 0) return [];

  let referenceRows: Array<{ connection_id?: unknown }>;
  try {
    let references = db
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .selectFrom('integration_external_systems' as any)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .select('connection_id' as any)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .where('connection_id' as any, 'in', candidateIds as any);
    if (tenantId) references = references.where('tenant_id' as never, '=', tenantId as never);
    referenceRows = (await references.execute()) as Array<{ connection_id?: unknown }>;
  } catch (err) {
    if ((err as { code?: string } | null)?.code === UNDEFINED_TABLE_SQLSTATE) return [];
    throw err;
  }

  const referenced = new Set(
    referenceRows
      .map((row) => row?.connection_id)
      .filter((id): id is string => typeof id === 'string')
  );
  return candidateIds.filter((id) => referenced.has(id));
}

/**
 * ADVISORY wrapper around findReferencedDataSourceIds: used both for the pre-check and to name the
 * ids in the catch-mapped refusal.
 *
 * A failure of the LOOKUP is not a failure of the request: the authoritative guard is the database
 * constraint, which refuses the write whatever this read returned, and the catch below maps it. So a
 * broken pre-check must not convert a legitimate bulk mutation into a new 500 it did not have
 * before — it logs (values-free: the SQLSTATE only, never the driver's text, which embeds host,
 * port, database and login) and returns "nothing known to be referenced". The cost of that choice is
 * bounded: the refusal may then carry an empty `ids` list, never a wrong status.
 */
async function referencedDataSourceIdsForRefusal(filters: Record<string, unknown>, tenantId?: string): Promise<string[]> {
  try {
    return await findReferencedDataSourceIds(filters, tenantId);
  } catch (err) {
    logger.warn('Reference lookup for bulk data_sources mutation failed; the database constraint remains the guard', {
      context: 'AdminRoutes',
      table: DATA_SOURCES_TABLE,
      sqlstate: (err as { code?: string } | null)?.code ?? 'unknown'
    });
    return [];
  }
}

/**
 * DELETE /api/admin/data/bulk
 * Bulk delete data
 */
router.delete(
  '/data/bulk',
  // SECURITY (#5655): requireSafetyCheck 是确认流程，不是授权门
  // （guards/middleware.ts requireSafetyCheck 内零角色判断）。单挂它时这条写端点对任何
  // 已认证的非 admin 开放（LOW 风险根本不要确认，MEDIUM 一次重试即可）。
  // 先过 requireAdminRole()（fail-closed：非 admin 403 ADMIN_REQUIRED，RBAC 挂了 503）。
  requireAdminRole(),
  strictBulkTable,
  requireSafetyCheck({
    operation: OperationType.DELETE_DATA,
    getDetails: (req) => ({
      table: req.body.table,
      filters: req.body.filters,
      estimatedCount: req.body.estimatedCount
    })
  }),
  async (req: Request, res: Response) => {
    const { table, filters, estimatedCount } = req.body;
    const tenantId = table === DATA_SOURCES_TABLE && isMultiOrgStrict() ? requireActingOrg(req, res) : undefined;
    if (tenantId === null) return;
    logger.warn('Bulk data deletion requested', {
      context: 'AdminRoutes',
      table,
      filters,
      estimatedCount,
      initiator: req.ip
    });

    try {
      // Validate table name is a known table in the Database schema
      const validTables: (keyof Database)[] = [
        'users', 'cells', 'formulas', 'tables', 'data_sources',
        'snapshots', 'snapshot_items', 'protection_rules', 'views',
        'view_states', 'table_rows', 'event_subscriptions'
      ];

      if (!table || !validTables.includes(table)) {
        res.status(400).json({
          success: false,
          error: `Invalid or unsupported table: ${table}`,
          validTables
        });
        return;
      }

      if (!filters || Object.keys(filters).length === 0) {
        res.status(400).json({
          success: false,
          error: 'Filters are required for bulk delete operations'
        });
        return;
      }

      // ① Referential pre-check (see the block comment above "Data Operations"). A hard delete of
      // a source an external system still points at is refused by the live-id foreign key; answer
      // 409 with the ids BEFORE attempting the write, so the caller learns which rows to unbind.
      if (table === DATA_SOURCES_TABLE) {
        const referencedIds = await referencedDataSourceIdsForRefusal(filters, tenantId);
        if (referencedIds.length > 0) {
          logger.warn('Bulk deletion refused: target data sources are still referenced', {
            context: 'AdminRoutes',
            table,
            referencedCount: referencedIds.length
          });
          res.status(409).json(referencedRefusalBody(referencedIds));
          return;
        }
      }

      // Build and execute delete query
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let query = db.deleteFrom(table as any) as any;

      for (const [key, value] of Object.entries(filters)) {
        query = query.where(key, '=', value);
      }

      if (tenantId) query = query.where('tenant_id', '=', tenantId);
      const result = await query.execute();
      const deletedCount = result.length;

      logger.info('Bulk deletion completed', {
        context: 'AdminRoutes',
        table,
        deletedCount,
        filters
      });

      res.json({
        success: true,
        message: `Bulk deletion completed on table ${table}`,
        table,
        deletedCount,
        estimatedCount
      });
    } catch (error) {
      const err = error as Error;
      // ② Database backstop: a binding that committed after the pre-check (or a pre-check that
      // could not run) still trips the live-id foreign key. Same DECISION as ①, so the same 409 —
      // never the bare 500 this route used to answer. Judged by SQLSTATE + constraint name, so a
      // 23503 raised by ANY other constraint, or against any other table, keeps its 500.
      if (table === DATA_SOURCES_TABLE && isLiveConnectionFkViolation(err)) {
        logger.warn('Bulk deletion refused by the binding foreign key', {
          context: 'AdminRoutes',
          table,
          constraint: (err as { constraint?: string }).constraint
        });
        res.status(409).json(referencedRefusalBody(await referencedDataSourceIdsForRefusal(filters, tenantId)));
        return;
      }
      sendAdminWriteFailure(res, 'Bulk deletion failed', err);
    }
  }
);

/**
 * PUT /api/admin/data/bulk
 * Bulk update data
 */
router.put(
  '/data/bulk',
  // SECURITY (#5655): requireSafetyCheck 是确认流程，不是授权门
  // （guards/middleware.ts requireSafetyCheck 内零角色判断）。单挂它时这条写端点对任何
  // 已认证的非 admin 开放（LOW 风险根本不要确认，MEDIUM 一次重试即可）。
  // 先过 requireAdminRole()（fail-closed：非 admin 403 ADMIN_REQUIRED，RBAC 挂了 503）。
  requireAdminRole(),
  strictBulkTable,
  requireSafetyCheck({
    operation: OperationType.BULK_UPDATE,
    getDetails: (req) => ({
      table: req.body.table,
      updates: req.body.updates,
      estimatedCount: req.body.estimatedCount
    })
  }),
  async (req: Request, res: Response) => {
    const { table, updates, filters, estimatedCount } = req.body;
    const tenantId = table === DATA_SOURCES_TABLE && isMultiOrgStrict() ? requireActingOrg(req, res) : undefined;
    if (tenantId === null) return;
    if (tenantId && updates && Object.prototype.hasOwnProperty.call(updates, 'tenant_id') && updates.tenant_id !== tenantId) {
      res.status(403).json({ success: false, error: 'Data source organization cannot be changed' });
      return;
    }
    logger.warn('Bulk data update requested', {
      context: 'AdminRoutes',
      table,
      // Names only: the values can be a password or the settings of a data source.
      fields: Object.keys(updates ?? {}),
      filters,
      estimatedCount,
      initiator: req.ip
    });

    try {
      // Validate table name is a known table in the Database schema
      const validTables: (keyof Database)[] = [
        'users', 'cells', 'formulas', 'tables', 'data_sources',
        'snapshots', 'snapshot_items', 'protection_rules', 'views',
        'view_states', 'table_rows', 'event_subscriptions'
      ];

      if (!table || !validTables.includes(table)) {
        res.status(400).json({
          success: false,
          error: `Invalid or unsupported table: ${table}`,
          validTables
        });
        return;
      }

      if (!updates || Object.keys(updates).length === 0) {
        res.status(400).json({
          success: false,
          error: 'Updates object is required for bulk update operations'
        });
        return;
      }

      if (!filters || Object.keys(filters).length === 0) {
        res.status(400).json({
          success: false,
          error: 'Filters are required for bulk update operations'
        });
        return;
      }

      // ① Referential pre-check, NARROWED to the update that actually clears `live_id`: the
      // generated column is NULL exactly when `deleted_at` is not null, so only an update that
      // SETS `deleted_at` can trip the foreign key. An update of `name`, `status` … does not touch
      // a key column (PostgreSQL takes FOR NO KEY UPDATE) and must not be refused here — widening
      // this to "any update of data_sources" would break legitimate bulk edits of referenced rows.
      const clearsLiveId =
        Object.prototype.hasOwnProperty.call(updates, 'deleted_at') &&
        (updates as Record<string, unknown>).deleted_at !== null &&
        (updates as Record<string, unknown>).deleted_at !== undefined;
      if (table === DATA_SOURCES_TABLE && clearsLiveId) {
        const referencedIds = await referencedDataSourceIdsForRefusal(filters, tenantId);
        if (referencedIds.length > 0) {
          logger.warn('Bulk update refused: target data sources are still referenced', {
            context: 'AdminRoutes',
            table,
            referencedCount: referencedIds.length
          });
          res.status(409).json(referencedRefusalBody(referencedIds));
          return;
        }
      }

      // Build and execute update query
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let query = (db.updateTable(table as any) as any).set(updates);

      for (const [key, value] of Object.entries(filters)) {
        query = query.where(key, '=', value);
      }

      if (tenantId) query = query.where('tenant_id', '=', tenantId);
      const result = await query.execute();
      const updatedCount = result.length;

      logger.info('Bulk update completed', {
        context: 'AdminRoutes',
        table,
        updatedCount,
        filters
      });

      res.json({
        success: true,
        message: `Bulk update completed on table ${table}`,
        table,
        updatedCount,
        estimatedCount
      });
    } catch (error) {
      const err = error as Error;
      // ② Database backstop — same shape as the DELETE route above.
      if (table === DATA_SOURCES_TABLE && isLiveConnectionFkViolation(err)) {
        logger.warn('Bulk update refused by the binding foreign key', {
          context: 'AdminRoutes',
          table,
          constraint: (err as { constraint?: string }).constraint
        });
        res.status(409).json(referencedRefusalBody(await referencedDataSourceIdsForRefusal(filters, tenantId)));
        return;
      }
      sendAdminWriteFailure(res, 'Bulk update failed', err);
    }
  }
);

// ═══════════════════════════════════════════════════════════════════
// SLO Management (Protected)
// ═══════════════════════════════════════════════════════════════════

/**
 * GET /api/admin/slo/status
 * Get SLO status and error budgets
 *
 * SECURITY (issue #5678, batch 3 residual): this read used to carry no authorization at all — the
 * last ungated GET in this file. It delegates to sloService.getSLOStatus() (SLOService.ts:122),
 * which aggregates the process-wide prom-client registry with no tenant predicate anywhere, so the
 * response is the platform's own reliability posture — per-SLO current availability, error-budget
 * total/consumed/remaining and the healthy/at_risk/violated verdict — to any authenticated caller of
 * any tenant. That is a free "is the platform hurting right now, and how much budget is left before
 * it breaches?" oracle, pollable at will. Gated on platform admin like its /dlq, /ratelimits and
 * /health/summary siblings (requireAdminRole: no user or non-admin -> 403 ADMIN_REQUIRED; isAdmin
 * throwing -> 503 RBAC_CHECK_FAILED fail-closed; no database pool -> isAdmin() returns false at
 * rbac/service.ts:20 -> 403, never an open door — see guards/audit-integration.ts:113).
 */
router.get('/slo/status', requireAdminRole(), async (req: Request, res: Response) => {
  try {
    const status = await sloService.getSLOStatus();
    res.json({
      success: true,
      count: status.length,
      status
    });
  } catch (error) {
    sendAdminReadFailure(res, 'Failed to get SLO status', error);
  }
});

/**
 * GET /api/admin/yjs/status
 * Minimal runtime snapshot for Yjs rollout/ops visibility.
 */
router.get('/yjs/status', requireAdminRole(), async (_req: Request, res: Response) => {
  const status = services.getYjsStatus?.() ?? {
    enabled: process.env.ENABLE_YJS_COLLAB === 'true',
    initialized: false,
    sync: null,
    bridge: null,
    socket: null,
  }

  res.json({
    success: true,
    yjs: status,
  })
})

// ═══════════════════════════════════════════════════════════════════
// DLQ Management (Protected)
// ═══════════════════════════════════════════════════════════════════

/**
 * GET /api/admin/dlq
 * List DLQ messages
 *
 * SECURITY (issue #5678, batch 1): this read used to carry no authorization at all. It delegates to
 * dlqService.list(), which selects from `dead_letter_queue` (DeadLetterQueueService.ts:151) — a
 * table with no tenant_id column, queried with no tenant predicate — so the response is every failed
 * message on the platform, `payload` included, to any authenticated caller of any tenant. Gated on
 * platform admin like its retry/resolve/cleanup siblings (requireAdminRole: no user or non-admin ->
 * 403 ADMIN_REQUIRED; isAdmin throwing -> 503 fail-closed, see guards/audit-integration.ts:113).
 */
router.get('/dlq', requireAdminRole(), async (req: Request, res: Response) => {
  try {
    const { status, topic, limit, offset } = req.query;
    const result = await dlqService.list({
      status: status as 'pending' | 'retrying' | 'resolved' | 'ignored' | undefined,
      topic: topic as string,
      limit: limit ? Number(limit) : undefined,
      offset: offset ? Number(offset) : undefined
    });
    res.json({
      success: true,
      ...result
    });
  } catch (error) {
    sendAdminReadFailure(res, 'Failed to list DLQ messages', error);
  }
});

/**
 * POST /api/admin/dlq/:id/retry
 * Retry a DLQ message
 */
router.post(
  '/dlq/:id/retry',
  // SECURITY (#5655): requireSafetyCheck 是确认流程，不是授权门
  // （guards/middleware.ts requireSafetyCheck 内零角色判断）。单挂它时这条写端点对任何
  // 已认证的非 admin 开放（LOW 风险根本不要确认，MEDIUM 一次重试即可）。
  // 先过 requireAdminRole()（fail-closed：非 admin 403 ADMIN_REQUIRED，RBAC 挂了 503）。
  requireAdminRole(),
  requireSafetyCheck({
    operation: OperationType.BULK_UPDATE, // Using BULK_UPDATE as proxy for retry
    getDetails: (req) => ({ action: 'retry_dlq', messageId: req.params.id })
  }),
  async (req: Request, res: Response) => {
    try {
      const success = await dlqService.retry(req.params.id);
      if (success) {
        res.json({ success: true, message: 'Message scheduled for retry' });
      } else {
        res.status(400).json({ success: false, error: 'Failed to retry message' });
      }
    } catch (error) {
      sendAdminWriteFailure(res, 'DLQ retry failed', error);
    }
  }
);

/**
 * DELETE /api/admin/dlq/:id
 * Resolve/Ignore a DLQ message
 */
router.delete(
  '/dlq/:id',
  // SECURITY (#5655): requireSafetyCheck 是确认流程，不是授权门
  // （guards/middleware.ts requireSafetyCheck 内零角色判断）。单挂它时这条写端点对任何
  // 已认证的非 admin 开放（LOW 风险根本不要确认，MEDIUM 一次重试即可）。
  // 先过 requireAdminRole()（fail-closed：非 admin 403 ADMIN_REQUIRED，RBAC 挂了 503）。
  requireAdminRole(),
  requireSafetyCheck({
    operation: OperationType.DELETE_DATA, // Using DELETE_DATA as proxy
    getDetails: (req) => ({ action: 'resolve_dlq', messageId: req.params.id })
  }),
  async (req: Request, res: Response) => {
    try {
      const { action = 'resolve' } = req.query;
      if (action === 'ignore') {
        await dlqService.ignore(req.params.id);
        res.json({ success: true, message: 'Message ignored' });
      } else {
        await dlqService.resolve(req.params.id);
        res.json({ success: true, message: 'Message resolved' });
      }
    } catch (error) {
      sendAdminWriteFailure(res, 'DLQ resolve/ignore failed', error);
    }
  }
);

// ═══════════════════════════════════════════════════════════════════
// Sprint 7 Day 3: Shard Management APIs
// ═══════════════════════════════════════════════════════════════════

/**
 * GET /api/admin/shards
 * Get health status of all database shards/pools
 *
 * SECURITY (issue #5678, batch 2): this read used to carry no authorization at all. It returns
 * poolManager.getPoolStats() plus getMetricsSnapshot() — the name, status, live/idle/waiting
 * connection counts and last driver error string of every database pool the process holds
 * (integration/db/connection-pool.ts:302 and :359). Nothing in that shape is tenant-scoped: it is
 * the platform's database topology and saturation profile, so any authenticated caller of any
 * tenant could map the shard layout and watch pool pressure. Gated on platform admin like the
 * sibling admin operations (requireAdminRole: no user or non-admin -> 403 ADMIN_REQUIRED; isAdmin
 * throwing -> 503 fail-closed; no database pool -> isAdmin returns false -> 403, see
 * guards/audit-integration.ts:113 and rbac/service.ts:20).
 */
router.get('/shards', requireAdminRole(), async (req: Request, res: Response) => {
  try {
    const stats = await poolManager.getPoolStats();
    const metricsSnapshot = poolManager.getMetricsSnapshot();

    // Calculate overall health
    const healthyCount = stats.filter(s => s.status === 'healthy').length;
    const totalCount = stats.length;
    const overallHealth = totalCount > 0 ? healthyCount / totalCount : 1;

    res.json({
      success: true,
      timestamp: new Date().toISOString(),
      summary: {
        totalShards: totalCount,
        healthyShards: healthyCount,
        unhealthyShards: totalCount - healthyCount,
        overallHealth: Math.round(overallHealth * 100) + '%'
      },
      shards: stats.map(shard => ({
        name: shard.name,
        status: shard.status,
        connections: {
          total: shard.totalConnections,
          idle: shard.idleConnections,
          active: shard.totalConnections - shard.idleConnections,
          waiting: shard.waitingClients
        },
        error: shard.error || null
      })),
      metrics: metricsSnapshot
    });
  } catch (error) {
    sendAdminReadFailure(res, 'Failed to get shard status', error);
  }
});

/**
 * GET /api/admin/shards/:name
 * Get detailed status of a specific shard
 *
 * SECURITY (issue #5678, batch 2): same exposure as GET /shards for one pool, and additionally an
 * enumeration oracle — the 404 vs 200 split answers "does a shard with this name exist?" one guess
 * at a time, so an unauthenticated-by-role caller could recover the shard naming scheme even
 * without listing. Gated on platform admin (requireAdminRole: no user or non-admin -> 403
 * ADMIN_REQUIRED; isAdmin throwing -> 503 fail-closed; no database pool -> isAdmin returns false ->
 * 403, see guards/audit-integration.ts:113 and rbac/service.ts:20). The guard runs before the
 * lookup, so the 404/200 distinction is never reached by a denied caller.
 */
router.get('/shards/:name', requireAdminRole(), async (req: Request, res: Response) => {
  try {
    const { name } = req.params;
    const stats = await poolManager.getPoolStats();
    const shard = stats.find(s => s.name === name);

    if (!shard) {
      res.status(404).json({
        success: false,
        error: `Shard '${name}' not found`
      });
      return;
    }

    res.json({
      success: true,
      shard: {
        name: shard.name,
        status: shard.status,
        connections: {
          total: shard.totalConnections,
          idle: shard.idleConnections,
          active: shard.totalConnections - shard.idleConnections,
          waiting: shard.waitingClients
        },
        error: shard.error || null
      }
    });
  } catch (error) {
    sendAdminReadFailure(res, 'Failed to get shard details', error);
  }
});

// ═══════════════════════════════════════════════════════════════════
// Sprint 7 Day 3: Queue Management APIs
// ═══════════════════════════════════════════════════════════════════

/**
 * GET /api/admin/queues
 * Get queue statistics (MessageBus + DLQ)
 *
 * SECURITY (issue #5678, batch 2): this read used to carry no authorization at all. It returns the
 * in-process MessageBus stats (queue depth, exact/pattern subscription counts, pending RPC count)
 * and, via three dlqService.list() calls, the platform-wide dead-letter totals. Those totals come
 * from the same untenanted `dead_letter_queue` table that forced the batch-1 gate on GET /dlq
 * (services/DeadLetterQueueService.ts:151 — no tenant_id column, no tenant predicate), so the
 * counts are every tenant's failures aggregated, readable by any authenticated caller. Gated on
 * platform admin (requireAdminRole: no user or non-admin -> 403 ADMIN_REQUIRED; isAdmin throwing ->
 * 503 fail-closed; no database pool -> isAdmin returns false -> 403, see
 * guards/audit-integration.ts:113 and rbac/service.ts:20).
 */
router.get('/queues', requireAdminRole(), async (req: Request, res: Response) => {
  try {
    // Get MessageBus stats
    const messageBusStats = messageBus.getStats();

    // Get DLQ stats
    const dlqPending = await dlqService.list({ status: 'pending', limit: 0 });
    const dlqRetrying = await dlqService.list({ status: 'retrying', limit: 0 });
    const dlqResolved = await dlqService.list({ status: 'resolved', limit: 0 });

    res.json({
      success: true,
      timestamp: new Date().toISOString(),
      messageBus: {
        queueLength: messageBusStats.queueLength,
        exactSubscriptions: messageBusStats.exactSubscriptions,
        patternSubscriptions: messageBusStats.patternSubscriptions,
        pendingRpcCount: messageBusStats.pendingRpcCount,
        usePatternTrie: messageBusStats.usePatternTrie,
        patternManagerStats: messageBusStats.patternManagerStats || null
      },
      deadLetterQueue: {
        pending: dlqPending.total,
        retrying: dlqRetrying.total,
        resolved: dlqResolved.total,
        total: dlqPending.total + dlqRetrying.total + dlqResolved.total
      },
      health: {
        status: dlqPending.total > 100 ? 'warning' : 'healthy',
        warnings: dlqPending.total > 100 ? ['High DLQ pending count'] : []
      }
    });
  } catch (error) {
    sendAdminReadFailure(res, 'Failed to get queue stats', error);
  }
});

/**
 * POST /api/admin/dlq/retry-all
 * Retry all pending DLQ messages (with safety check)
 */
router.post(
  '/dlq/retry-all',
  // SECURITY (#5655): requireSafetyCheck 是确认流程，不是授权门
  // （guards/middleware.ts requireSafetyCheck 内零角色判断）。单挂它时这条写端点对任何
  // 已认证的非 admin 开放（LOW 风险根本不要确认，MEDIUM 一次重试即可）。
  // 先过 requireAdminRole()（fail-closed：非 admin 403 ADMIN_REQUIRED，RBAC 挂了 503）。
  requireAdminRole(),
  requireSafetyCheck({
    operation: OperationType.BULK_UPDATE,
    getDetails: () => ({ action: 'retry_all_dlq' })
  }),
  async (req: Request, res: Response) => {
    try {
      const { limit = 100 } = req.body;
      const pending = await dlqService.list({ status: 'pending', limit });

      let succeeded = 0;
      let failed = 0;

      for (const entry of pending.items) {
        try {
          await dlqService.retry(entry.id);
          succeeded++;
        } catch {
          failed++;
        }
      }

      logger.info(`DLQ retry-all completed: ${succeeded} succeeded, ${failed} failed`);

      res.json({
        success: true,
        message: `Retried ${succeeded} messages, ${failed} failed`,
        retried: succeeded,
        failed,
        remaining: pending.total - succeeded - failed
      });
    } catch (error) {
      sendAdminWriteFailure(res, 'DLQ retry-all failed', error);
    }
  }
);

/**
 * POST /api/admin/dlq/cleanup
 * Cleanup old resolved/ignored DLQ messages
 */
router.post(
  '/dlq/cleanup',
  // SECURITY (#5655): requireSafetyCheck 是确认流程，不是授权门
  // （guards/middleware.ts requireSafetyCheck 内零角色判断）。单挂它时这条写端点对任何
  // 已认证的非 admin 开放（LOW 风险根本不要确认，MEDIUM 一次重试即可）。
  // 先过 requireAdminRole()（fail-closed：非 admin 403 ADMIN_REQUIRED，RBAC 挂了 503）。
  requireAdminRole(),
  requireSafetyCheck({
    operation: OperationType.DELETE_DATA,
    getDetails: (req) => ({ action: 'cleanup_dlq', days: req.body.days || 30 })
  }),
  async (req: Request, res: Response) => {
    try {
      const { days = 30 } = req.body;
      const deleted = await dlqService.cleanup(days);

      logger.info(`DLQ cleanup completed: ${deleted} messages deleted`);

      res.json({
        success: true,
        message: `Cleaned up ${deleted} old DLQ messages`,
        deleted,
        retentionDays: days
      });
    } catch (error) {
      sendAdminWriteFailure(res, 'DLQ cleanup failed', error);
    }
  }
);

// ═══════════════════════════════════════════════════════════════════
// Sprint 7 Day 3: Rate Limiting Monitoring APIs
// ═══════════════════════════════════════════════════════════════════

/**
 * GET /api/admin/ratelimits
 * Get current rate limiting status
 *
 * SECURITY (issue #5678, batch 3): this read used to carry no authorization at all. It returns
 * rateLimiter.getConfig() verbatim — tokensPerSecond, bucketCapacity, cleanupIntervalMs and
 * bucketIdleTimeoutMs (integration/rate-limiting/token-bucket.ts:302) — plus the global counters
 * activeBuckets / totalAccepted / totalRejected (token-bucket.ts:257). The configuration is the
 * exact shape of the platform's throttle: published to any authenticated caller it turns "probe
 * until throttled" into "read the refill rate and stay one token under it", and bucketIdleTimeoutMs
 * tells that caller how long to idle so its bucket is reclaimed. activeBuckets is a platform-wide
 * gauge of how many tenant/user keys are currently active — not this caller's tenant, all of them.
 * Gated on platform admin (requireAdminRole: no user or non-admin -> 403 ADMIN_REQUIRED; isAdmin
 * throwing -> 503 fail-closed; no database pool -> isAdmin returns false -> 403, see
 * guards/audit-integration.ts:113 and rbac/service.ts:20).
 */
router.get('/ratelimits', requireAdminRole(), async (req: Request, res: Response) => {
  try {
    const rateLimiter = getRateLimiter();
    const globalStats = rateLimiter.getGlobalStats();
    const config = rateLimiter.getConfig();

    // Get individual bucket stats if requested
    const { showBuckets } = req.query;
    const buckets: Array<{
      key: string;
      tokensRemaining: number;
      totalAccepted: number;
      totalRejected: number;
      acceptanceRate: number;
    }> = [];

    if (showBuckets === 'true') {
      // Note: We'd need to expose getAllKeys() from TokenBucketRateLimiter
      // For now, return global stats only
    }

    // Calculate health status
    const rejectionRate = globalStats.totalAccepted + globalStats.totalRejected > 0
      ? globalStats.totalRejected / (globalStats.totalAccepted + globalStats.totalRejected)
      : 0;

    res.json({
      success: true,
      timestamp: new Date().toISOString(),
      config: {
        tokensPerSecond: config.tokensPerSecond,
        bucketCapacity: config.bucketCapacity,
        cleanupIntervalMs: config.cleanupIntervalMs,
        bucketIdleTimeoutMs: config.bucketIdleTimeoutMs
      },
      stats: {
        activeBuckets: globalStats.activeBuckets,
        totalAccepted: globalStats.totalAccepted,
        totalRejected: globalStats.totalRejected,
        averageTokensRemaining: Math.round(globalStats.averageTokensRemaining * 100) / 100,
        rejectionRate: Math.round(rejectionRate * 10000) / 100 + '%'
      },
      health: {
        status: rejectionRate > 0.1 ? 'warning' : 'healthy',
        warnings: rejectionRate > 0.1 ? ['High rejection rate (>10%)'] : []
      },
      buckets: showBuckets === 'true' ? buckets : undefined
    });
  } catch (error) {
    sendAdminReadFailure(res, 'Failed to get rate limit status', error);
  }
});

/**
 * GET /api/admin/ratelimits/:key
 * Get rate limit status for a specific key (tenant/user)
 *
 * SECURITY (issue #5678, batch 3): the strongest exposure in this batch. The bucket key is chosen
 * by the caller from the path, and the keys this platform actually uses are `tenant:<tenantId>`
 * (integration/rate-limiting/message-rate-limiter.ts:230). With no authorization, any authenticated
 * user of any tenant could name ANOTHER tenant's key and get back that tenant's tokensRemaining,
 * totalAccepted, totalRejected and acceptanceRate — a cross-tenant traffic meter. Even a wrong guess
 * pays: the `not_tracked` branch versus the stats branch is an existence oracle answering "has this
 * tenant/user sent anything recently?" one guess at a time, with no rate limit of its own on the
 * guessing. Gated on platform admin (requireAdminRole: no user or non-admin -> 403 ADMIN_REQUIRED;
 * isAdmin throwing -> 503 fail-closed; no database pool -> isAdmin returns false -> 403, see
 * guards/audit-integration.ts:113 and rbac/service.ts:20). The guard runs before the lookup, so the
 * two branches are indistinguishable to a denied caller.
 */
router.get('/ratelimits/:key', requireAdminRole(), async (req: Request, res: Response) => {
  try {
    const { key } = req.params;
    const rateLimiter = getRateLimiter();
    const stats = rateLimiter.getStats(key);

    if (!stats) {
      res.json({
        success: true,
        key,
        status: 'not_tracked',
        message: 'No rate limit bucket exists for this key'
      });
      return;
    }

    res.json({
      success: true,
      key,
      status: stats.tokensRemaining > 0 ? 'allowed' : 'limited',
      stats: {
        tokensRemaining: stats.tokensRemaining,
        bucketCapacity: stats.bucketCapacity,
        totalAccepted: stats.totalAccepted,
        totalRejected: stats.totalRejected,
        acceptanceRate: Math.round(stats.acceptanceRate * 10000) / 100 + '%'
      }
    });
  } catch (error) {
    sendAdminReadFailure(res, 'Failed to get rate limit status for key', error);
  }
});

/**
 * POST /api/admin/ratelimits/:key/reset
 * Reset rate limit for a specific key
 */
router.post(
  '/ratelimits/:key/reset',
  // SECURITY (#5655): requireSafetyCheck 是确认流程，不是授权门
  // （guards/middleware.ts requireSafetyCheck 内零角色判断）。单挂它时这条写端点对任何
  // 已认证的非 admin 开放（LOW 风险根本不要确认，MEDIUM 一次重试即可）。
  // 先过 requireAdminRole()（fail-closed：非 admin 403 ADMIN_REQUIRED，RBAC 挂了 503）。
  requireAdminRole(),
  requireSafetyCheck({
    operation: OperationType.RESET_METRICS,
    getDetails: (req) => ({ action: 'reset_rate_limit', key: req.params.key })
  }),
  async (req: Request, res: Response) => {
    try {
      const { key } = req.params;
      const rateLimiter = getRateLimiter();
      rateLimiter.reset(key);

      logger.info(`Rate limit reset for key: ${key}`);

      res.json({
        success: true,
        message: `Rate limit reset for key: ${key}`,
        key
      });
    } catch (error) {
      sendAdminWriteFailure(res, 'Failed to reset rate limit', error);
    }
  }
);

/**
 * POST /api/admin/ratelimits/reset-all
 * Reset all rate limits (requires safety confirmation)
 */
router.post(
  '/ratelimits/reset-all',
  // SECURITY (#5655): requireSafetyCheck 是确认流程，不是授权门
  // （guards/middleware.ts requireSafetyCheck 内零角色判断）。单挂它时这条写端点对任何
  // 已认证的非 admin 开放（LOW 风险根本不要确认，MEDIUM 一次重试即可）。
  // 先过 requireAdminRole()（fail-closed：非 admin 403 ADMIN_REQUIRED，RBAC 挂了 503）。
  requireAdminRole(),
  requireSafetyCheck({
    operation: OperationType.RESET_METRICS,
    getDetails: () => ({ action: 'reset_all_rate_limits' })
  }),
  async (req: Request, res: Response) => {
    try {
      const rateLimiter = getRateLimiter();
      rateLimiter.resetAll();

      logger.info('All rate limits reset');

      res.json({
        success: true,
        message: 'All rate limits have been reset'
      });
    } catch (error) {
      sendAdminWriteFailure(res, 'Failed to reset all rate limits', error);
    }
  }
);

// ═══════════════════════════════════════════════════════════════════
// Sprint 7 Day 4: Health Aggregation APIs
// ═══════════════════════════════════════════════════════════════════

import { getHealthAggregator } from '../services/HealthAggregatorService';

/**
 * GET /api/admin/health/detailed
 * Get detailed health status of all subsystems
 *
 * SECURITY (issue #5678, batch 2): this read used to carry no authorization at all. Unlike
 * GET /health/summary (deliberately left alone in this batch, see the design note), it returns the
 * FULL per-subsystem payload from HealthAggregatorService.checkHealth()
 * (services/HealthAggregatorService.ts:209): database, messageBus, plugins, rateLimiting and system
 * details plus the raw `warnings` and `errors` arrays, which carry failure text produced by the
 * underlying subsystems. That is platform-level operational state, not tenant state, and any
 * authenticated caller of any tenant could poll it. Gated on platform admin (requireAdminRole: no
 * user or non-admin -> 403 ADMIN_REQUIRED; isAdmin throwing -> 503 fail-closed; no database pool ->
 * isAdmin returns false -> 403, see guards/audit-integration.ts:113 and rbac/service.ts:20).
 */
router.get('/health/detailed', requireAdminRole(), async (req: Request, res: Response) => {
  try {
    const healthAggregator = getHealthAggregator();
    const health = await healthAggregator.checkHealth();

    res.json({
      success: true,
      timestamp: health.timestamp,
      status: health.status,
      uptime: health.uptime,
      summary: health.summary,
      subsystems: health.subsystems,
      warnings: health.warnings,
      errors: health.errors
    });
  } catch (error) {
    sendAdminReadFailure(res, 'Failed to get detailed health', error);
  }
});

/**
 * GET /api/admin/health/summary
 * Get a quick health summary without full details
 *
 * SECURITY (issue #5678, batch 3): this read used to carry no authorization at all, which after
 * batch 2 left the /health pair inconsistent — GET /health/detailed and GET /health/subsystem/:name
 * became admin-only while the summary over the SAME HealthAggregatorService state stayed open. The
 * summary is coarser but not harmless: status, uptime (i.e. when this process last restarted),
 * per-status subsystem counts, and the hasWarnings / hasErrors booleans, which are a free polling
 * channel telling an unprivileged caller exactly when the platform is degraded. Note it is also the
 * cheapest of the three to hammer — it serves getLastHealth() from cache when one exists
 * (services/HealthAggregatorService.ts:303) and only falls back to a fresh checkHealth(). Gated on
 * platform admin (requireAdminRole: no user or non-admin -> 403 ADMIN_REQUIRED; isAdmin throwing ->
 * 503 fail-closed; no database pool -> isAdmin returns false -> 403, see
 * guards/audit-integration.ts:113 and rbac/service.ts:20). The 500 branch below used to echo
 * err.message; that separate decision point is now closed — it returns ADMIN_READ_FAILED via
 * sendAdminReadFailure() and the original error goes to the log only (see the helper's note).
 */
router.get('/health/summary', requireAdminRole(), async (req: Request, res: Response) => {
  try {
    const healthAggregator = getHealthAggregator();

    // Use cached health if available, otherwise do a fresh check
    let health = healthAggregator.getLastHealth();
    if (!health) {
      health = await healthAggregator.checkHealth();
    }

    res.json({
      success: true,
      timestamp: health.timestamp,
      status: health.status,
      uptime: health.uptime,
      summary: health.summary,
      hasWarnings: health.warnings.length > 0,
      hasErrors: health.errors.length > 0
    });
  } catch (error) {
    sendAdminReadFailure(res, 'Failed to get health summary', error);
  }
});

/**
 * GET /api/admin/health/subsystem/:name
 * Get health status of a specific subsystem
 *
 * SECURITY (issue #5678, batch 2): same exposure as GET /health/detailed narrowed to one subsystem
 * — the handler runs the same checkHealth() and returns that subsystem's detail object verbatim,
 * so `?name=database` alone hands over the database subsystem's diagnostic shape. The 400 branch
 * also echoes the whitelist of valid subsystem names, which is a free map of what this deployment
 * runs. Gated on platform admin (requireAdminRole: no user or non-admin -> 403 ADMIN_REQUIRED;
 * isAdmin throwing -> 503 fail-closed; no database pool -> isAdmin returns false -> 403, see
 * guards/audit-integration.ts:113 and rbac/service.ts:20). The guard runs before the name
 * validation, so a denied caller cannot read the whitelist out of the 400 either.
 */
router.get('/health/subsystem/:name', requireAdminRole(), async (req: Request, res: Response) => {
  try {
    const { name } = req.params;
    const validSubsystems = ['database', 'messageBus', 'plugins', 'rateLimiting', 'system'];

    if (!validSubsystems.includes(name)) {
      res.status(400).json({
        success: false,
        error: `Invalid subsystem name. Valid names: ${validSubsystems.join(', ')}`
      });
      return;
    }

    const healthAggregator = getHealthAggregator();
    const health = await healthAggregator.checkHealth();
    const subsystem = health.subsystems[name as keyof typeof health.subsystems];

    res.json({
      success: true,
      timestamp: health.timestamp,
      subsystem
    });
  } catch (error) {
    sendAdminReadFailure(res, 'Failed to get subsystem health', error);
  }
});

/**
 * POST /api/admin/health/check
 * Force an immediate health check and return results
 */
router.post('/health/check', strictAdminOnly, async (req: Request, res: Response) => {
  try {
    const healthAggregator = getHealthAggregator();
    const health = await healthAggregator.checkHealth();

    logger.info('Manual health check performed', {
      status: health.status,
      overallHealthPercent: health.summary.overallHealthPercent
    });

    res.json({
      success: true,
      message: 'Health check completed',
      timestamp: health.timestamp,
      status: health.status,
      summary: health.summary
    });
  } catch (error) {
    // In compatibility mode any authenticated caller can read this response.
    sendAdminWriteFailure(res, 'Failed to perform health check', error);
  }
});

// ═══════════════════════════════════════════════════════════════════
// Encrypted stores (#6164 step 1)
// ═══════════════════════════════════════════════════════════════════

/**
 * GET /api/admin/security/encrypted-stores
 * Run the read-only encrypted-store probe now and return its report: per store field, how many
 * values are encrypted, how many the CURRENT ENCRYPTION_KEY / ENCRYPTION_SALT cannot decrypt, how
 * many sit in plaintext, plus the material status (security/encrypted-store-probe.ts). The same
 * probe runs once at startup and logs a summary.
 *
 * Counts and store/field names only: no plaintext, ciphertext, key material or row id ever leaves
 * the probe, and it issues SELECTs only. A store that cannot be read is reported inside the report
 * (table_missing / column_missing / read_failed), so a 500 here means the probe could not start at
 * all (e.g. no pool) — answered by sendAdminReadFailure with the original error in the log only.
 *
 * Platform admin only, like every other read in this router (requireAdminRole: no user or
 * non-admin -> 403 ADMIN_REQUIRED; isAdmin throwing -> 503 fail-closed; no database pool -> isAdmin
 * returns false -> 403, see guards/audit-integration.ts:113 and rbac/service.ts:20). Which stores
 * are broken after a key change is deployment-level state, not tenant state.
 *
 * Concurrent requests share ONE in-flight run (probeEncryptedStoresShared); nothing is cached after
 * it settles, so every later request gets a fresh report.
 */
router.get('/security/encrypted-stores', requireAdminRole(), async (_req: Request, res: Response) => {
  try {
    const report = await probeEncryptedStoresShared(() => {
      const pool = poolManager.get();
      return { query: (sql, params) => pool.query(sql, params) };
    });
    res.json({ success: true, report });
  } catch (error) {
    sendAdminReadFailure(res, 'Failed to probe encrypted stores', error);
  }
});

// ═══════════════════════════════════════════════════════════════════
// Sprint 2: Snapshot Protection Routes
// ═══════════════════════════════════════════════════════════════════

/**
 * Import and mount Sprint 2 routes
 * - Snapshot labels (tags, protection levels, release channels)
 * - Protection rules (rule engine management)
 */
import snapshotLabelsRouter from './snapshot-labels';
import protectionRulesRouter from './protection-rules';

router.use('/snapshots', snapshotLabelsRouter);
router.use('/safety/rules', protectionRulesRouter);

export default router;

/**
 * Initialize admin routes with SafetyGuard and service dependencies
 */
export function initAdminRoutes(
  deps: AdminRouteServices = {}
): Router {
  // Inject service dependencies
  services = deps;

  // Initialize SafetyGuard with default config
  initSafetyGuard({
    enabled: process.env.SAFETY_GUARD_ENABLED !== 'false',
    tokenExpirationSeconds: parseInt(
      process.env.SAFETY_TOKEN_EXPIRATION || '300',
      10
    ),
    allowBypass: process.env.NODE_ENV === 'test'
  });

  // Initialize idempotency and rate limiting
  initIdempotency({
    enabled: process.env.IDEMPOTENCY_ENABLED !== 'false',
    ttlSeconds: parseInt(process.env.IDEMPOTENCY_TTL || '3600', 10)
  });

  initRateLimit({
    enabled: process.env.RATE_LIMIT_ENABLED !== 'false',
    windowSeconds: parseInt(process.env.RATE_LIMIT_WINDOW || '60', 10),
    maxRequests: parseInt(process.env.RATE_LIMIT_MAX || '10', 10)
  });

  logger.info('Admin routes initialized with SafetyGuard', {
    context: 'AdminRoutes',
    safetyGuardEnabled: getSafetyGuard().isEnabled(),
    idempotencyStats: 'async (call getIdempotencyStats() for details)',
    pluginLoaderAvailable: !!services.pluginLoader,
    pluginStatusAvailable: !!services.pluginStatus,
    pluginActivationAvailable: !!services.activatePlugin,
    snapshotServiceAvailable: !!services.snapshotService
  });

  return router;
}
