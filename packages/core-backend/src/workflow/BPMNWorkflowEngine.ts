/**
 * BPMN Workflow Engine
 * Core engine for executing BPMN 2.0 compliant workflows
 */

import { EventEmitter } from 'events'
import { lookup } from 'node:dns/promises'
import { db } from '../db/db'
import { sql } from 'kysely'
import { Logger } from '../core/logger'
import { v4 as uuidv4 } from 'uuid'
import { metrics } from '../metrics/metrics'
import {
  dispatchPinnedEgressRequest,
  type EgressAddressResolver,
  type PinnedEgressTransport,
} from '../guards/egress-dispatcher'
import { defaultEgressPolicy, type EgressPolicy } from '../guards/egress-guard'
import { createPinnedHttpsJsonTransport } from '../guards/egress-pinned-transport'
import { BpmnTimerPollerDisabledError, isBpmnTimerPollerEnabled } from './bpmnTimerPollerConfig'

// Types for optional dependencies
type ScheduledTaskType = { start: () => void; stop: () => void }
type CronModule = {
  validate: (expression: string) => boolean
  schedule: (expression: string, callback: () => void | Promise<void>) => ScheduledTaskType
}
type Xml2JsModule = {
  parseString: (xml: string, callback: (err: Error | null, result: BPMNParsedDefinition) => void) => void
}

// BPMN Definition Types
interface BPMNParsedDefinition {
  definitions: {
    process: Array<{
      $: {
        id: string
        name?: string
      }
      [key: string]: unknown
    }>
    [key: string]: unknown
  }
  [key: string]: unknown
}

interface BPMNSequenceFlow {
  id: string
  sourceRef?: string
  targetRef?: string
  conditionExpression?: string
  [key: string]: unknown
}

interface BPMNDatabaseDefinition {
  id: string
  key: string
  name: string
  bpmn_xml: string
  version?: number
  description?: string | null
  category?: string | null
  tenant_id?: string | null
  is_executable?: boolean
}

interface BPMNTimerJob {
  id: string
  process_instance_id: string
  activity_id: string
  retries: number
  [key: string]: unknown
}

export interface BPMNHttpTaskEgressOptions {
  policy?: EgressPolicy
  resolveAddresses?: EgressAddressResolver
  transport?: PinnedEgressTransport
  maxRedirects?: number
}

export interface BPMNWorkflowEngineOptions {
  httpTaskEgress?: BPMNHttpTaskEgressOptions
}

type HttpTaskHeaderDecision =
  | { allowed: true; headers: Record<string, string> }
  | { allowed: false; reason: 'HEADER_NOT_ALLOWED' }

const HTTP_TASK_ALLOWED_METHODS = new Set(['GET', 'POST'])
const HTTP_TASK_FORBIDDEN_HEADERS = new Set([
  'authorization',
  'cookie',
  'forwarded',
  'host',
  'proxy-authenticate',
  'proxy-authorization',
])
const HTTP_TASK_MAX_HEADER_COUNT = 32
const HTTP_TASK_MAX_HEADER_BYTES = 8 * 1024
const DEFAULT_HTTP_TASK_MAX_REDIRECTS = 3

const resolveDnsAddresses: EgressAddressResolver = async (hostname) => {
  const records = await lookup(hostname, { all: true, verbatim: true })
  return records.map((record) => ({
    address: record.address,
    family: record.family === 6 ? 6 : 4,
  }))
}

function isForbiddenHttpTaskHeader(name: string): boolean {
  const lower = name.trim().toLowerCase()
  return HTTP_TASK_FORBIDDEN_HEADERS.has(lower)
    || lower.startsWith('proxy-')
    || lower.startsWith('x-forwarded-')
}

function normalizeHttpTaskHeaders(raw: unknown): HttpTaskHeaderDecision {
  if (raw === undefined || raw === null) return { allowed: true, headers: {} }
  if (typeof raw !== 'object' || Array.isArray(raw)) return { allowed: false, reason: 'HEADER_NOT_ALLOWED' }

  const headers: Record<string, string> = {}
  let totalBytes = 0
  const entries = Object.entries(raw as Record<string, unknown>)
  if (entries.length > HTTP_TASK_MAX_HEADER_COUNT) return { allowed: false, reason: 'HEADER_NOT_ALLOWED' }
  for (const [key, value] of entries) {
    if (!key || isForbiddenHttpTaskHeader(key) || typeof value !== 'string') {
      return { allowed: false, reason: 'HEADER_NOT_ALLOWED' }
    }
    totalBytes += Buffer.byteLength(key, 'utf8') + Buffer.byteLength(value, 'utf8')
    if (totalBytes > HTTP_TASK_MAX_HEADER_BYTES) return { allowed: false, reason: 'HEADER_NOT_ALLOWED' }
    headers[key] = value
  }
  return { allowed: true, headers }
}

function httpTaskError(reason: string): Error {
  return new Error(`BPMN_HTTP_EGRESS_DENIED: ${reason}`)
}

// `startTimerProcessor`'s minute poller is registered under this key in `timerJobs` so
// `shutdown()`'s existing sweep also stops it. Never a prefix of a real `instanceId`
// (UUID-shaped), so `cleanupInstanceTimers`'s `key.startsWith(instanceId)` check can never
// match and delete it early.
const TIMER_PROCESSOR_JOB_KEY = '__timer_processor_poller__'

// Dynamic imports for optional dependencies
let xml2js: Xml2JsModule | null = null
let cron: CronModule | null = null

try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  xml2js = require('xml2js')
} catch {
  // xml2js not installed
}

try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  cron = require('node-cron')
} catch {
  // node-cron not installed
}

export interface ProcessDefinition {
  id?: string
  key: string
  name: string
  description?: string
  version?: number
  bpmnXml: string
  category?: string
  tenantId?: string
  isExecutable?: boolean
}

export interface ProcessInstance {
  id: string
  processDefinitionId: string
  processDefinitionKey: string
  businessKey?: string
  name?: string
  state: 'ACTIVE' | 'SUSPENDED' | 'COMPLETED' | 'EXTERNALLY_TERMINATED' | 'INTERNALLY_TERMINATED'
  variables: Record<string, unknown>
  startTime: Date
  endTime?: Date
  startUserId?: string
}

export interface UserTask {
  id: string
  processInstanceId: string
  name: string
  description?: string
  assignee?: string
  candidateUsers?: string[]
  candidateGroups?: string[]
  priority?: number
  dueDate?: Date
  formKey?: string
  formData?: unknown
  state: 'CREATED' | 'READY' | 'RESERVED' | 'IN_PROGRESS' | 'COMPLETED' | 'CANCELLED' | 'SUSPENDED'
  variables?: Record<string, unknown>
}

export interface ActivityDefinition {
  id: string
  name?: string
  type: string // userTask, serviceTask, scriptTask, etc.
  incoming?: string[]
  outgoing?: string[]
  properties?: Record<string, unknown>
}

export interface TimerDefinition {
  type: 'duration' | 'date' | 'cycle'
  value: string
  activityId: string
}

export class BPMNWorkflowEngine extends EventEmitter {
  private logger: Logger
  private processDefinitions: Map<string, BPMNParsedDefinition>
  private runningInstances: Map<string, ProcessInstance>
  private timerJobs: Map<string, ScheduledTaskType>
  private messageSubscriptions: Map<string, Set<string>>
  private signalSubscriptions: Map<string, Set<string>>
  // Tracks the currently in-flight `startTimerProcessor` tick (or a resolved promise when
  // none is running/the poller is env-gated off) so `shutdown()` can drain it before returning.
  private timerProcessorTick: Promise<void> = Promise.resolve()
  /**
   * Set by shutdown(): an initialize() still in flight then stops at its next step — it resumes no instance and starts
   * no poller and no health check (MO-A2b fence, final review of 1d6223dd4).
   */
  private stopped = false
  /** The health check interval, cleared by shutdown() (it used to outlive the engine). */
  private healthCheckTimer: ReturnType<typeof setInterval> | null = null
  private httpTaskEgressPolicy: EgressPolicy
  private httpTaskResolveAddresses: EgressAddressResolver
  private httpTaskTransport: PinnedEgressTransport
  private httpTaskMaxRedirects: number

  constructor(options: BPMNWorkflowEngineOptions = {}) {
    super()
    this.logger = new Logger('BPMNWorkflowEngine')
    this.processDefinitions = new Map()
    this.runningInstances = new Map()
    this.timerJobs = new Map()
    this.messageSubscriptions = new Map()
    this.signalSubscriptions = new Map()
    const httpTaskEgress = options.httpTaskEgress ?? {}
    this.httpTaskEgressPolicy = httpTaskEgress.policy ?? defaultEgressPolicy()
    this.httpTaskResolveAddresses = httpTaskEgress.resolveAddresses ?? resolveDnsAddresses
    this.httpTaskTransport = httpTaskEgress.transport ?? createPinnedHttpsJsonTransport()
    this.httpTaskMaxRedirects = httpTaskEgress.maxRedirects ?? DEFAULT_HTTP_TASK_MAX_REDIRECTS
  }

  /**
   * Initialize the workflow engine
   */
  async initialize(): Promise<void> {
    this.logger.info('Initializing BPMN Workflow Engine')

    if (!xml2js) {
      throw new Error('xml2js package is not installed')
    }

    if (!cron) {
      throw new Error('node-cron package is not installed')
    }

    try {
      // Load process definitions
      await this.loadProcessDefinitions()

      // Resume active instances (none once shut down)
      await this.resumeActiveInstances()
      if (this.stoppedDuringInitialize()) return

      // Start timer job processor
      this.startTimerProcessor()

      // Initialize metrics
      this.initializeMetrics()

      // Start health check interval
      this.startHealthCheck()

      this.logger.info('BPMN Workflow Engine initialized successfully')
    } catch (error: unknown) {
      this.logger.error('Failed to initialize BPMN Workflow Engine:', error as Error)
      throw error
    }
  }

  /**
   * Deploy a new process definition
   */
  async deployProcess(definition: ProcessDefinition): Promise<string> {
    const definitionId = definition.id || uuidv4()

    try {
      // Parse and validate BPMN XML
      const parsed = await this.parseBPMN(definition.bpmnXml)

      // Extract process information
      const process = parsed.definitions.process[0]
      const processKey = process.$.id || definition.key
      const processName = process.$.name || definition.name

      // Get next version number
      const latestVersion = await this.getLatestVersion(processKey, definition.tenantId)
      const version = latestVersion + 1

      // Store definition
      await db
        .insertInto('bpmn_process_definitions')
        .values({
          id: definitionId,
          key: processKey,
          name: processName,
          version,
          bpmn_xml: definition.bpmnXml,
          deployment_id: null,
          is_active: definition.isExecutable !== false
        })
        .execute()

      // Cache the definition
      this.processDefinitions.set(definitionId, parsed)

      // Register event subscriptions
      this.registerEventSubscriptions(definitionId, parsed)

      this.emit('process:deployed', { definitionId, key: processKey, version })
      this.logger.info(`Deployed process: ${processKey} v${version}`)

      return definitionId
    } catch (error: unknown) {
      this.logger.error(`Failed to deploy process: ${error}`)
      throw error
    }
  }

  /**
   * Start a new process instance
   */
  async startProcess(
    processKey: string,
    variables: Record<string, unknown> = {},
    businessKey?: string,
    tenantId?: string
  ): Promise<string> {
    const instanceId = uuidv4()

    try {
      // Get latest process definition
      const definition = await this.getProcessDefinition(processKey, tenantId)
      if (!definition) {
        throw new Error(`Process definition not found: ${processKey}`)
      }

      // Parse definition BEFORE any write (moved up from below the `bpmn_process_instances`
      // insert that used to follow it — owner P1 batch 2, #4783 review; see the fail-closed
      // check immediately below for why this ordering matters).
      const parsed = this.processDefinitions.get(definition.id) || await this.parseBPMN(definition.bpmn_xml)

      // Fail-closed at the ENTRY, zero writes (owner P1 batch 2, #4783 review; batch 1's
      // write gate on `createTimerJob` below was too late — by the time that throw fires,
      // this method has ALREADY persisted the `bpmn_process_instances` row plus whatever
      // `executeStartEvents`/`executeActivity` wrote on the way to the timer, and this
      // method's own catch block only logs and rethrows, never marks anything terminated.
      // Net result pre-fix: the instance is stuck `ACTIVE` forever with an `OPEN` incident
      // nobody resolves — owner-reproduced at `243db11f1`).
      //
      // Owner's ruling (#4783 review, batch 2): fail-closed BEFORE any write if
      // date/duration-timer reachability can be determined at the entry; only fall back to
      // wrapping the whole start in one atomically-rolled-back transaction if it cannot.
      // It CAN be determined here, exactly (not just conservatively): `createTimerJob`'s
      // 'date'/'duration' branch has exactly ONE call site in this class
      // (`handleIntermediateEvent`), itself reachable only from `executeActivity`'s
      // `'intermediateCatchEvent'` case, whose `activityDef.properties.timerDefinition`
      // `findActivity` extracts from this EXACT SAME static parse. So: if this scan finds
      // no date/duration `bpmn:timerEventDefinition` anywhere in the definition, no
      // execution path through it — whichever gateway branches get taken, whatever the
      // input variables, however deep in a `bpmn:subProcess` — can EVER reach that throw,
      // this call or any future one, for this process definition. (It may still reject a
      // start whose timer branch would never actually have executed at runtime — that
      // conservative direction is the correct tradeoff for a zero-write gate over a false
      // "safe to start.") No transaction-wrap fallback is needed.
      if (!isBpmnTimerPollerEnabled() && this.definitionHasPollerDependentTimer(parsed)) {
        throw new BpmnTimerPollerDisabledError()
      }
      this.validateTimerCycles(parsed)

      // Create process instance
      await db
        .insertInto('bpmn_process_instances')
        .values({
          id: instanceId,
          process_definition_id: definition.id,
          process_definition_key: definition.key,
          business_key: businessKey || null,
          parent_process_instance_id: null,
          state: 'ACTIVE',
          variables: JSON.stringify(variables) as string,
          tenant_id: tenantId || null
        })
        .execute()

      // Create the process instance object
      const instance: ProcessInstance = {
        id: instanceId,
        processDefinitionId: definition.id,
        processDefinitionKey: processKey,
        businessKey,
        name: definition.name,
        state: 'ACTIVE',
        variables,
        startTime: new Date(),
        startUserId: variables._startUserId as string | undefined
      }

      // Cache the instance
      this.runningInstances.set(instanceId, instance)

      // Execute start events
      await this.executeStartEvents(instanceId, parsed)

      // Record metric for successful process start
      metrics.bpmnProcessInstancesTotal.labels(processKey, 'success').inc()

      this.emit('process:started', { instanceId, processKey, businessKey })
      this.logger.info(`Started process instance: ${instanceId}`)

      return instanceId
    } catch (error: unknown) {
      // Record metric for failed process start
      metrics.bpmnProcessInstancesTotal.labels(processKey, 'failure').inc()
      metrics.bpmnProcessErrorsTotal.labels('start_failure').inc()
      this.logger.error(`Failed to start process: ${error}`)
      throw error
    }
  }

  /**
   * Execute activities in a process
   */
  async executeActivity(
    instanceId: string,
    activityId: string,
    activityDef: ActivityDefinition
  ): Promise<void> {
    const activityInstanceId = uuidv4()
    const startTime = Date.now()

    try {
      // Record activity start
      await db
        .insertInto('bpmn_activity_instances')
        .values({
          id: activityInstanceId,
          process_instance_id: instanceId,
          activity_id: activityId,
          activity_type: activityDef.type,
          state: 'ACTIVE',
          end_time: null
        })
        .execute()

      // Execute based on activity type
      switch (activityDef.type) {
        case 'userTask':
          await this.createUserTask(instanceId, activityInstanceId, activityDef)
          break

        case 'serviceTask':
          await this.executeServiceTask(instanceId, activityDef)
          await this.completeActivity(instanceId, activityInstanceId, activityDef)
          break

        case 'scriptTask':
          await this.executeScriptTask(instanceId, activityDef)
          await this.completeActivity(instanceId, activityInstanceId, activityDef)
          break

        case 'exclusiveGateway':
          await this.evaluateGateway(instanceId, activityDef)
          await this.completeActivity(instanceId, activityInstanceId, activityDef)
          break

        case 'parallelGateway':
          await this.executeParallelGateway(instanceId, activityDef)
          await this.completeActivity(instanceId, activityInstanceId, activityDef)
          break

        case 'intermediateCatchEvent':
          await this.handleIntermediateEvent(instanceId, activityDef)
          break

        case 'endEvent':
          await this.completeActivity(instanceId, activityInstanceId, activityDef)
          await this.completeProcess(instanceId)
          break

        default:
          // Default execution
          await this.completeActivity(instanceId, activityInstanceId, activityDef)
          break
      }

      // Record activity metrics
      const durationSeconds = (Date.now() - startTime) / 1000
      metrics.bpmnActivityExecutionsTotal.labels(activityDef.type, 'success').inc()
      metrics.bpmnActivityDurationSeconds.labels(activityDef.type).observe(durationSeconds)

      this.emit('activity:executed', { instanceId, activityId, type: activityDef.type })
    } catch (error: unknown) {
      // Record activity failure metrics
      const durationSeconds = (Date.now() - startTime) / 1000
      metrics.bpmnActivityExecutionsTotal.labels(activityDef.type, 'failure').inc()
      metrics.bpmnActivityDurationSeconds.labels(activityDef.type).observe(durationSeconds)
      metrics.bpmnProcessErrorsTotal.labels('activity_failure').inc()

      await this.handleActivityError(instanceId, activityInstanceId, error)
      throw error
    }
  }

  /**
   * Create a user task
   */
  private async createUserTask(
    instanceId: string,
    activityInstanceId: string,
    activityDef: ActivityDefinition
  ): Promise<string> {
    const taskId = uuidv4()
    const instance = this.runningInstances.get(instanceId)

    // Extract task properties
    const props = activityDef.properties || {}
    const assignee = this.resolveExpression(props.assignee, instance?.variables)
    const candidateUsers = this.resolveExpression(props.candidateUsers, instance?.variables)
    const candidateGroups = this.resolveExpression(props.candidateGroups, instance?.variables)

    await db
      .insertInto('bpmn_user_tasks')
      .values({
        id: taskId,
        process_instance_id: instanceId,
        activity_instance_id: activityInstanceId,
        task_definition_key: activityDef.id,
        name: activityDef.name || 'User Task',
        assignee: (assignee as string | null) || null,
        candidate_users: Array.isArray(candidateUsers) ? candidateUsers : candidateUsers ? [candidateUsers as string] : null,
        candidate_groups: Array.isArray(candidateGroups) ? candidateGroups : candidateGroups ? [candidateGroups as string] : null,
        priority: (props.priority as number | undefined) || 50,
        due_date: props.dueDate ? new Date(props.dueDate as string | number | Date).toISOString() : null,
        follow_up_date: null,
        state: assignee ? 'RESERVED' : 'READY',
        variables: JSON.stringify(instance?.variables || {}) as string,
        form_data: null,
        completed_at: null
      })
      .execute()

    this.emit('task:created', { taskId, instanceId, assignee })
    this.logger.info(`Created user task: ${taskId}`)

    return taskId
  }

  /**
   * Complete a user task
   */
  async completeUserTask(
    taskId: string,
    variables: Record<string, unknown> = {},
    userId?: string
  ): Promise<void> {
    try {
      // Get task details
      const task = await db
        .selectFrom('bpmn_user_tasks')
        .selectAll()
        .where('id', '=', taskId)
        .executeTakeFirst()

      if (!task) {
        throw new Error(`Task not found: ${taskId}`)
      }

      if (task.state === 'COMPLETED') {
        throw new Error(`Task already completed: ${taskId}`)
      }

      // Update task
      await db
        .updateTable('bpmn_user_tasks')
        .set({
          state: 'COMPLETED',
          completed_at: new Date().toISOString()
        })
        .where('id', '=', taskId)
        .execute()

      // Update process variables
      await this.updateProcessVariables(task.process_instance_id, variables)

      // Complete the activity
      if (task.activity_instance_id) {
        await db
          .updateTable('bpmn_activity_instances')
          .set({
            state: 'COMPLETED',
            end_time: new Date()
          })
          .where('id', '=', task.activity_instance_id)
          .execute()

        // Continue process execution
        await this.continueProcess(task.process_instance_id, task.task_definition_key)
      }

      this.emit('task:completed', { taskId, userId, variables })
      this.logger.info(`Completed user task: ${taskId}`)
    } catch (error: unknown) {
      this.logger.error(`Failed to complete user task: ${error}`)
      throw error
    }
  }

  /**
   * Execute a service task
   */
  private async executeServiceTask(
    instanceId: string,
    activityDef: ActivityDefinition
  ): Promise<void> {
    const props = activityDef.properties || {}
    const instance = this.runningInstances.get(instanceId)

    // Execute based on implementation type
    if (props.class) {
      // Java class delegation (not supported, log only)
      this.logger.info(`Service task would execute class: ${props.class}`)
    } else if (props.expression) {
      // Expression execution
      const result = this.evaluateExpression(props.expression as string, instance?.variables)
      if (props.resultVariable) {
        await this.updateProcessVariables(instanceId, { [props.resultVariable as string]: result })
      }
    } else if (props.delegateExpression) {
      // Delegate expression
      this.logger.info(`Service task would execute delegate: ${props.delegateExpression}`)
    } else if (props.type === 'http') {
      // HTTP task
      await this.executeHttpTask(instanceId, props)
    } else if (props.topic) {
      // External task
      await this.createExternalTask(instanceId, activityDef)
    }

    this.emit('service:executed', { instanceId, activityId: activityDef.id })
  }

  /**
   * Execute an HTTP task
   */
  private async executeHttpTask(
    instanceId: string,
    props: Record<string, unknown>
  ): Promise<void> {
    const instance = this.runningInstances.get(instanceId)
    const url = this.resolveExpression(props.url, instance?.variables) as string
    const method = typeof props.method === 'string' && props.method.trim()
      ? props.method.trim().toUpperCase()
      : 'GET'
    if (!HTTP_TASK_ALLOWED_METHODS.has(method)) {
      throw httpTaskError('METHOD_NOT_ALLOWED')
    }

    const headerDecision = normalizeHttpTaskHeaders(this.resolveExpression(props.headers, instance?.variables))
    if (headerDecision.allowed === false) {
      throw httpTaskError(headerDecision.reason)
    }
    const headers = { ...headerDecision.headers }
    const body = this.resolveExpression(props.body, instance?.variables)
    const requestBody = method === 'GET' || body === undefined ? undefined : JSON.stringify(body)
    if (requestBody !== undefined && !Object.keys(headers).some((key) => key.toLowerCase() === 'content-type')) {
      headers['Content-Type'] = 'application/json'
    }

    try {
      const decision = await dispatchPinnedEgressRequest(
        {
          url,
          method,
          headers,
          body: requestBody,
        },
        {
          policy: this.httpTaskEgressPolicy,
          resolveAddresses: this.httpTaskResolveAddresses,
          transport: this.httpTaskTransport,
          maxRedirects: this.httpTaskMaxRedirects,
        },
      )
      if (decision.allowed === false) {
        throw httpTaskError(decision.reason)
      }

      // Store response if variable specified
      if (props.responseVariable) {
        await this.updateProcessVariables(instanceId, {
          [props.responseVariable as string]: decision.response.body
        })
      }

      this.logger.info(`HTTP task completed: ${method} ${new URL(decision.finalUrl).hostname}`)
    } catch (error: unknown) {
      this.logger.error(`HTTP task failed: ${error}`)
      throw error
    }
  }

  /**
   * Execute a script task
   */
  private async executeScriptTask(
    instanceId: string,
    activityDef: ActivityDefinition
  ): Promise<void> {
    const props = activityDef.properties || {}
    const instance = this.runningInstances.get(instanceId)

    if (props.scriptFormat === 'javascript' && props.script) {
      try {
        // SECURITY: Validate script before execution - NO arbitrary code execution
        const script = String(props.script || '').trim()

        // Check for dangerous patterns
        const dangerousPatterns = [
          /\beval\b/i,
          /\bFunction\b/i,
          /\brequire\b/i,
          /\bimport\b/i,
          /\bprocess\b/,
          /\bglobal\b/,
          /\b__proto__\b/,
          /\bconstructor\b/,
          /\bprototype\b/,
          /\bchild_process\b/i,
          /\bfs\b/,
          /\bexec\b/,
          /\bspawn\b/,
        ]

        for (const pattern of dangerousPatterns) {
          if (pattern.test(script)) {
            this.logger.error(`Script rejected: dangerous pattern detected - ${pattern}`)
            throw new Error(`Script contains unsafe pattern: ${pattern}`)
          }
        }

        // Safe script execution using limited sandbox
        const variables = instance?.variables || {}
        const result: Record<string, unknown> = {}

        // Parse safe operations only:
        // - Variable assignments: result.varName = value
        // - Simple expressions: result.sum = variables.a + variables.b
        const assignmentPattern = /result\.(\w+)\s*=\s*(.+)/g
        let match

        while ((match = assignmentPattern.exec(script)) !== null) {
          const [, varName, expression] = match
          const value = this.safeEvaluateExpression(expression.trim(), variables)
          result[varName] = value
        }

        // Update process variables with results
        if (Object.keys(result).length > 0) {
          await this.updateProcessVariables(instanceId, result)
        }

        this.logger.info(`Script task executed safely: ${activityDef.id}`)
      } catch (error: unknown) {
        this.logger.error(`Script execution failed: ${error}`)
        throw error
      }
    }
  }

  /**
   * Safely evaluate simple expressions without code execution
   */
  private safeEvaluateExpression(expression: string, variables: Record<string, unknown>): unknown {
    // Replace variable references with actual values
    let result = expression

    // Handle variables.fieldName pattern
    result = result.replace(/variables\.(\w+)/g, (_, field) => {
      const value = variables[field]
      if (typeof value === 'string') return `"${value}"`
      if (value === null || value === undefined) return 'null'
      return String(value)
    })

    // Only allow safe numeric/string operations
    const numericPattern = /^[\d\s+\-*/().]+$/
    if (numericPattern.test(result)) {
      try {
        // Safe arithmetic evaluation
        return this.safeArithmetic(result)
      } catch {
        return null
      }
    }

    // String value
    const stringPattern = /^"([^"]*)"$/
    const stringMatch = result.match(stringPattern)
    if (stringMatch) {
      return stringMatch[1]
    }

    // Boolean
    if (result === 'true') return true
    if (result === 'false') return false
    if (result === 'null') return null

    // Number
    const num = parseFloat(result)
    if (!isNaN(num)) return num

    return result
  }

  /**
   * Safe arithmetic evaluation without eval/Function
   */
  private safeArithmetic(expr: string): number {
    const tokens = expr.match(/[\d.]+|[+\-*/()]/g) || []
    let pos = 0

    const parseNumber = (): number => {
      const num = parseFloat(tokens[pos] || '0')
      pos++
      return num
    }

    const parseFactor = (): number => {
      if (tokens[pos] === '(') {
        pos++
        const result = parseExpression()
        pos++
        return result
      }
      return parseNumber()
    }

    const parseTerm = (): number => {
      let result = parseFactor()
      while (tokens[pos] === '*' || tokens[pos] === '/') {
        const op = tokens[pos]
        pos++
        const right = parseFactor()
        result = op === '*' ? result * right : result / right
      }
      return result
    }

    const parseExpression = (): number => {
      let result = parseTerm()
      while (tokens[pos] === '+' || tokens[pos] === '-') {
        const op = tokens[pos]
        pos++
        const right = parseTerm()
        result = op === '+' ? result + right : result - right
      }
      return result
    }

    return parseExpression()
  }

  /**
   * Evaluate gateway conditions
   */
  private async evaluateGateway(
    instanceId: string,
    activityDef: ActivityDefinition
  ): Promise<void> {
    const instance = this.runningInstances.get(instanceId)
    const outgoing = activityDef.outgoing || []

    // Evaluate conditions on outgoing flows
    for (const flowId of outgoing) {
      const flow = await this.getSequenceFlow(flowId)
      if (!flow) continue

      const condition = flow.conditionExpression
      if (!condition || this.evaluateCondition(condition, instance?.variables)) {
        // Take this path
        await this.takeSequenceFlow(instanceId, flowId)
        break // Exclusive gateway takes only one path
      }
    }
  }

  /**
   * Execute parallel gateway
   */
  private async executeParallelGateway(
    instanceId: string,
    activityDef: ActivityDefinition
  ): Promise<void> {
    const outgoing = activityDef.outgoing || []

    // Create parallel executions for all outgoing flows
    for (const flowId of outgoing) {
      await this.takeSequenceFlow(instanceId, flowId)
    }
  }

  /**
   * Complete an activity
   */
  private async completeActivity(
    instanceId: string,
    activityInstanceId: string,
    activityDef: ActivityDefinition
  ): Promise<void> {
    // Update activity instance
    await db
      .updateTable('bpmn_activity_instances')
      .set({
        state: 'COMPLETED',
        end_time: new Date()
      })
      .where('id', '=', activityInstanceId)
      .execute()

    // Continue with outgoing flows
    const outgoing = activityDef.outgoing || []
    for (const flowId of outgoing) {
      await this.takeSequenceFlow(instanceId, flowId)
    }
  }

  /**
   * Complete a process instance
   */
  private async completeProcess(instanceId: string): Promise<void> {
    const instance = this.runningInstances.get(instanceId)

    // Update instance state
    await db
      .updateTable('bpmn_process_instances')
      .set({
        state: 'COMPLETED',
        end_time: new Date()
      })
      .where('id', '=', instanceId)
      .execute()

    // Record process duration metric if we have start time
    if (instance?.startTime) {
      const durationSeconds = (Date.now() - instance.startTime.getTime()) / 1000
      metrics.bpmnProcessDurationSeconds.labels(instance.processDefinitionKey).observe(durationSeconds)
    }

    // Remove from cache
    this.runningInstances.delete(instanceId)

    // Clean up timers
    this.cleanupInstanceTimers(instanceId)

    this.emit('process:completed', { instanceId })
    this.logger.info(`Process completed: ${instanceId}`)
  }

  /**
   * Send a message event
   */
  async sendMessage(
    messageName: string,
    correlationKey?: string,
    variables?: Record<string, unknown>
  ): Promise<void> {
    const messageId = uuidv4()

    // Store message
    await db
      .insertInto('bpmn_message_events')
      .values({
        id: messageId,
        message_name: messageName,
        correlation_key: correlationKey || null,
        process_instance_id: null,
        payload: variables ? JSON.stringify(variables) as string : null,
        status: 'PENDING'
      })
      .execute()

    // Find subscriptions
    const subscriptions = this.messageSubscriptions.get(messageName)
    if (subscriptions) {
      for (const instanceId of subscriptions) {
        await this.deliverMessage(instanceId, messageName, variables)
      }
    }

    // Record message event metric
    metrics.bpmnMessageEventsTotal.labels(messageName).inc()

    this.emit('message:sent', { messageName, correlationKey })
  }

  /**
   * Broadcast a signal event
   */
  async broadcastSignal(
    signalName: string,
    variables?: Record<string, unknown>
  ): Promise<void> {
    const signalId = uuidv4()

    // Store signal
    await db
      .insertInto('bpmn_signal_events')
      .values({
        id: signalId,
        signal_name: signalName,
        process_instance_id: null,
        payload: variables ? JSON.stringify(variables) as string : null,
        status: 'TRIGGERED'
      })
      .execute()

    // Find subscriptions
    const subscriptions = this.signalSubscriptions.get(signalName)
    if (subscriptions) {
      for (const instanceId of subscriptions) {
        await this.deliverSignal(instanceId, signalName, variables)
      }
    }

    // Record signal event metric
    metrics.bpmnSignalEventsTotal.labels(signalName).inc()

    this.emit('signal:broadcast', { signalName })
  }

  /**
   * Find activity definition by ID in BPMN definition
   */
  private findActivity(definition: BPMNParsedDefinition, activityId: string): ActivityDefinition | null {
    const process = definition.definitions?.process?.[0]
    if (!process) return null

    // BPMN element types to search
    const elementTypes = [
      'bpmn:userTask',
      'bpmn:serviceTask',
      'bpmn:scriptTask',
      'bpmn:exclusiveGateway',
      'bpmn:parallelGateway',
      'bpmn:inclusiveGateway',
      'bpmn:startEvent',
      'bpmn:endEvent',
      'bpmn:intermediateCatchEvent',
      'bpmn:intermediateThrowEvent',
      'bpmn:boundaryEvent',
      'bpmn:callActivity',
      'bpmn:subProcess',
      'bpmn:task'
    ]

    for (const elementType of elementTypes) {
      const elements = this.findElementsByType(process, elementType)
      for (const element of elements) {
        if (element.$?.id === activityId) {
          // Extract activity properties
          const incoming = element['bpmn:incoming'] || []
          const outgoing = element['bpmn:outgoing'] || []

          // Extract additional properties based on element type
          const properties: Record<string, unknown> = {}

          // User task properties
          if (elementType === 'bpmn:userTask') {
            properties.assignee = element.$?.['camunda:assignee'] || element.$?.assignee
            properties.candidateUsers = element.$?.['camunda:candidateUsers'] || element.$?.candidateUsers
            properties.candidateGroups = element.$?.['camunda:candidateGroups'] || element.$?.candidateGroups
            properties.formKey = element.$?.['camunda:formKey'] || element.$?.formKey
            properties.priority = element.$?.priority
            properties.dueDate = element.$?.dueDate
          }

          // Service task properties
          if (elementType === 'bpmn:serviceTask') {
            properties.class = element.$?.['camunda:class'] || element.$?.class
            properties.expression = element.$?.['camunda:expression'] || element.$?.expression
            properties.delegateExpression = element.$?.['camunda:delegateExpression'] || element.$?.delegateExpression
            properties.resultVariable = element.$?.['camunda:resultVariable'] || element.$?.resultVariable
            properties.topic = element.$?.['camunda:topic'] || element.$?.topic
            properties.type = element.$?.['camunda:type'] || element.$?.type
          }

          // Script task properties
          if (elementType === 'bpmn:scriptTask') {
            properties.scriptFormat = element.$?.scriptFormat
            const scriptElement = element['bpmn:script']
            properties.script = Array.isArray(scriptElement) ? scriptElement[0] : scriptElement
          }

          // Timer event properties
          const timerDef = element['bpmn:timerEventDefinition']
          if (timerDef && timerDef[0]) {
            const timer = timerDef[0]
            if (timer['bpmn:timeDuration']) {
              properties.timerDefinition = {
                type: 'duration',
                value: timer['bpmn:timeDuration'][0],
                activityId
              }
            } else if (timer['bpmn:timeDate']) {
              properties.timerDefinition = {
                type: 'date',
                value: timer['bpmn:timeDate'][0],
                activityId
              }
            } else if (timer['bpmn:timeCycle']) {
              properties.timerDefinition = {
                type: 'cycle',
                value: timer['bpmn:timeCycle'][0],
                activityId
              }
            }
          }

          // Message event properties
          const messageDef = element['bpmn:messageEventDefinition']
          if (messageDef && messageDef[0]) {
            properties.messageRef = messageDef[0].$?.messageRef
          }

          // Signal event properties
          const signalDef = element['bpmn:signalEventDefinition']
          if (signalDef && signalDef[0]) {
            properties.signalRef = signalDef[0].$?.signalRef
          }

          return {
            id: activityId,
            name: element.$?.name,
            type: elementType.replace('bpmn:', ''),
            incoming: Array.isArray(incoming) ? incoming : [incoming].filter(Boolean),
            outgoing: Array.isArray(outgoing) ? outgoing : [outgoing].filter(Boolean),
            properties
          }
        }
      }
    }

    return null
  }

  /**
   * Take a sequence flow and execute the target activity
   */
  private async takeSequenceFlow(instanceId: string, flowId: string): Promise<void> {
    const instance = this.runningInstances.get(instanceId)
    if (!instance) {
      this.logger.warn(`Instance not found for sequence flow: ${instanceId}`)
      return
    }

    const definition = this.processDefinitions.get(instance.processDefinitionId)
    if (!definition) {
      this.logger.warn(`Definition not found for instance: ${instanceId}`)
      return
    }

    // Find the sequence flow to get target activity
    const flow = await this.getSequenceFlow(flowId)
    if (!flow) {
      this.logger.warn(`Sequence flow not found: ${flowId}`)
      return
    }

    const targetActivityId = flow.targetRef
    if (!targetActivityId) {
      this.logger.warn(`Target activity not found in flow: ${flowId}`)
      return
    }

    // Find and execute target activity
    const activityDef = this.findActivity(definition, targetActivityId)
    if (activityDef) {
      await this.executeActivity(instanceId, targetActivityId, activityDef)
    } else {
      this.logger.warn(`Activity definition not found: ${targetActivityId}`)
    }
  }

  /**
   * Get sequence flow definition from BPMN
   */
  private async getSequenceFlow(flowId: string): Promise<BPMNSequenceFlow | null> {
    // Search all process definitions for the sequence flow
    for (const [, definition] of this.processDefinitions) {
      const process = definition.definitions?.process?.[0]
      if (!process) continue

      const sequenceFlows = this.findElementsByType(process, 'bpmn:sequenceFlow')
      for (const flow of sequenceFlows) {
        if (flow.$?.id === flowId) {
          // Extract condition expression if present
          let conditionExpression: string | undefined
          const conditionElement = flow['bpmn:conditionExpression']
          if (conditionElement && conditionElement[0]) {
            conditionExpression = typeof conditionElement[0] === 'string'
              ? conditionElement[0]
              : conditionElement[0]._ || conditionElement[0]
          }

          return {
            id: flowId,
            sourceRef: flow.$?.sourceRef,
            targetRef: flow.$?.targetRef,
            conditionExpression
          }
        }
      }
    }

    return null
  }

  private evaluateCondition(condition: string, variables?: Record<string, unknown>): boolean {
    // SECURITY: Safe condition evaluation without Function constructor
    // Supports: comparisons (==, !=, >, <, >=, <=), boolean operators (&&, ||, !)
    try {
      const cond = String(condition || '').trim()
      const vars = variables || {}

      // Check for dangerous patterns
      const dangerousPatterns = [
        /\beval\b/i,
        /\bFunction\b/i,
        /\brequire\b/i,
        /\bimport\b/i,
        /\bprocess\b/,
        /\bglobal\b/,
        /\b__proto__\b/,
        /\bconstructor\b/,
      ]

      for (const pattern of dangerousPatterns) {
        if (pattern.test(cond)) {
          this.logger.warn(`Condition rejected: dangerous pattern - ${pattern}`)
          return false
        }
      }

      // Replace variable references: variables.name or ${name}
      const processed = cond
        .replace(/variables\.(\w+)/g, (_, key) => JSON.stringify(vars[key]))
        .replace(/\$\{(\w+)\}/g, (_, key) => JSON.stringify(vars[key]))

      // Parse simple comparisons: value1 op value2
      const comparisonPattern = /^(.+?)\s*(===|!==|==|!=|>=|<=|>|<)\s*(.+)$/
      const match = processed.match(comparisonPattern)

      if (match) {
        const [, left, op, right] = match
        const leftVal = this.parseConditionValue(left.trim(), vars)
        const rightVal = this.parseConditionValue(right.trim(), vars)

        switch (op) {
          case '===':
          case '==': return leftVal === rightVal
          case '!==':
          case '!=': return leftVal !== rightVal
          case '>': return (leftVal as number) > (rightVal as number)
          case '<': return (leftVal as number) < (rightVal as number)
          case '>=': return (leftVal as number) >= (rightVal as number)
          case '<=': return (leftVal as number) <= (rightVal as number)
          default: return false
        }
      }

      // Handle simple truthy check
      const value = this.parseConditionValue(processed, vars)
      return Boolean(value)
    } catch (error: unknown) {
      this.logger.error('Condition evaluation error:', error instanceof Error ? error : new Error(String(error)))
      return false
    }
  }

  private parseConditionValue(value: string, _variables: Record<string, unknown>): unknown {
    const trimmed = value.trim()

    // Boolean literals
    if (trimmed === 'true') return true
    if (trimmed === 'false') return false
    if (trimmed === 'null') return null
    if (trimmed === 'undefined') return undefined

    // String literals
    const stringMatch = trimmed.match(/^["'](.*)["']$/)
    if (stringMatch) return stringMatch[1]

    // Number literals
    const num = parseFloat(trimmed)
    if (!isNaN(num) && /^-?\d+(\.\d+)?$/.test(trimmed)) return num

    // Variable reference (already resolved)
    try {
      return JSON.parse(trimmed) as unknown
    } catch {
      return trimmed
    }
  }

  private evaluateExpression(expression: string, variables?: Record<string, unknown>): unknown {
    if (!expression) return null

    // Handle ${variable} syntax
    const processed = expression.replace(/\$\{([^}]+)\}/g, (_, key) => {
      return String(variables?.[key] || '')
    })

    return processed
  }

  private resolveExpression(expression: unknown, variables?: Record<string, unknown>): unknown {
    if (typeof expression === 'string') {
      return this.evaluateExpression(expression, variables)
    }
    return expression
  }

  private async updateProcessVariables(
    instanceId: string,
    variables: Record<string, unknown>
  ): Promise<void> {
    const instance = this.runningInstances.get(instanceId)
    if (instance) {
      instance.variables = { ...instance.variables, ...variables }
    }

    // Update in database - JSONColumnType expects string for insert/update
    const mergedVariables = { ...(instance?.variables || {}), ...variables }
    await db
      .updateTable('bpmn_process_instances')
      .set({
        variables: JSON.stringify(mergedVariables) as string
      })
      .where('id', '=', instanceId)
      .execute()

    // Store individual variables
    for (const [name, value] of Object.entries(variables)) {
      const valueAsRecord = typeof value === 'object' && value !== null
        ? value as Record<string, unknown>
        : { _value: value }

      await db
        .insertInto('bpmn_variables')
        .values({
          id: uuidv4(),
          name,
          type: typeof value,
          value: JSON.stringify(valueAsRecord) as string,
          process_instance_id: instanceId
        })
        .onConflict((oc) =>
          oc.columns(['name', 'process_instance_id'])
            .doUpdateSet({
              value: JSON.stringify(valueAsRecord) as string
            })
        )
        .execute()
    }
  }

  private async handleActivityError(
    instanceId: string,
    activityInstanceId: string,
    error: unknown
  ): Promise<void> {
    const errorMessage = error instanceof Error ? error.message : String(error)

    // Update activity with error
    await db
      .updateTable('bpmn_activity_instances')
      .set({
        state: 'FAILED'
      })
      .where('id', '=', activityInstanceId)
      .execute()

    // Create incident
    await db
      .insertInto('bpmn_incidents')
      .values({
        id: uuidv4(),
        incident_type: 'unhandledError',
        message: errorMessage,
        process_instance_id: instanceId,
        activity_instance_id: activityInstanceId,
        stack_trace: null,
        state: 'OPEN',
        resolved_at: null
      })
      .execute()

    this.emit('activity:error', { instanceId, activityInstanceId, error: errorMessage })
  }

  private async createExternalTask(
    instanceId: string,
    activityDef: ActivityDefinition
  ): Promise<void> {
    const props = activityDef.properties || {}
    // Note: instance variable currently unused but kept for future use
    // const instance = this.runningInstances.get(instanceId)

    await db
      .insertInto('bpmn_external_tasks')
      .values({
        id: uuidv4(),
        topic_name: (props.topic as string | undefined) || 'default',
        process_instance_id: instanceId,
        activity_instance_id: activityDef.id,
        worker_id: null,
        lock_expiration_time: null,
        retries: null,
        error_message: null,
        state: 'CREATED'
      })
      .execute()
  }

  private async handleIntermediateEvent(
    instanceId: string,
    activityDef: ActivityDefinition
  ): Promise<void> {
    const props = activityDef.properties || {}

    if (props.messageRef) {
      // Subscribe to message
      const subscriptions = this.messageSubscriptions.get(props.messageRef as string) || new Set()
      subscriptions.add(instanceId)
      this.messageSubscriptions.set(props.messageRef as string, subscriptions)
    }

    if (props.signalRef) {
      // Subscribe to signal
      const subscriptions = this.signalSubscriptions.get(props.signalRef as string) || new Set()
      subscriptions.add(instanceId)
      this.signalSubscriptions.set(props.signalRef as string, subscriptions)
    }

    if (props.timerDefinition) {
      // Create timer job
      await this.createTimerJob(instanceId, activityDef.id, props.timerDefinition as TimerDefinition)
    }
  }

  private async createTimerJob(
    instanceId: string,
    activityId: string,
    timerDef: TimerDefinition
  ): Promise<void> {
    // Note: instance currently unused but kept for future variable substitution in timer expressions
    // const instance = this.runningInstances.get(instanceId)
    let dueTime: Date

    switch (timerDef.type) {
      case 'date':
        dueTime = new Date(timerDef.value)
        break
      case 'duration':
        // Parse ISO 8601 duration
        dueTime = this.parseDuration(timerDef.value)
        break
      case 'cycle':
        // Create recurring job
        this.scheduleRecurringTimer(instanceId, activityId, timerDef.value)
        return
      default:
        return
    }

    // Fail-closed (owner P1-1, #4783 review — see `bpmnTimerPollerConfig.ts` for the full
    // rationale): a 'date'/'duration' `bpmn_timer_jobs` row is only ever read back by
    // `startTimerProcessor`'s poller. Persisting it while that poller is env-gated off
    // would silently create a timer that can never fire — an orphan created AFTER this
    // deploy's poller-off state took effect, not a paused pre-existing one. Reject the
    // write instead of the caller (deploy/start/task-complete/message/signal — any path
    // that can drive process execution into a timer event) getting a silent no-op.
    if (!isBpmnTimerPollerEnabled()) {
      throw new BpmnTimerPollerDisabledError()
    }

    await db
      .insertInto('bpmn_timer_jobs')
      .values({
        id: uuidv4(),
        process_instance_id: instanceId,
        activity_instance_id: activityId,
        timer_type: timerDef.type,
        due_date: dueTime.toISOString(),
        repeat_count: null,
        repeat_interval: null,
        state: 'WAITING'
      })
      .execute()
  }

  private parseDuration(duration: string): Date {
    // Simple ISO 8601 duration parser
    const now = new Date()
    const match = duration.match(/P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?/)

    if (match) {
      const days = parseInt(match[1] || '0')
      const hours = parseInt(match[2] || '0')
      const minutes = parseInt(match[3] || '0')
      const seconds = parseInt(match[4] || '0')

      now.setDate(now.getDate() + days)
      now.setHours(now.getHours() + hours)
      now.setMinutes(now.getMinutes() + minutes)
      now.setSeconds(now.getSeconds() + seconds)
    }

    return now
  }

  private scheduleRecurringTimer(
    instanceId: string,
    activityId: string,
    cronExpression: string
  ): void {
    if (!cron) {
      this.logger.warn('node-cron not available, skipping recurring timer')
      return
    }

    const job = cron.schedule(cronExpression, async () => {
      await this.fireTimer(instanceId, activityId)
    })

    const jobId = `${instanceId}-${activityId}`
    this.timerJobs.set(jobId, job)
    job.start()
  }

  private async fireTimer(instanceId: string, activityId: string): Promise<void> {
    // Continue process from timer activity
    await this.continueProcess(instanceId, activityId)
  }

  private cleanupInstanceTimers(instanceId: string): void {
    // Remove all timers for instance
    for (const [key, job] of this.timerJobs.entries()) {
      if (key.startsWith(instanceId)) {
        job.stop()
        this.timerJobs.delete(key)
      }
    }
  }

  private startTimerProcessor(): void {
    if (this.stopped) return
    // Env-gate (owner ruling 2026-08-05, Plan B — refs #4770/#4779): this poller is a
    // dormant-subsystem side-effect channel (unconditional per-minute `bpmn_timer_jobs`
    // query against the shared `db` pool) and stays OFF unless explicitly enabled. See
    // `bpmnTimerPollerConfig.ts` for why this is its own dedicated flag rather than reusing
    // `DISABLE_WORKFLOW` (opt-OUT, default-on, gates the whole engine) or `WORKFLOW_ENABLED`
    // (frontend-display-only, never read by engine lifecycle code).
    if (!isBpmnTimerPollerEnabled()) {
      this.logger.info('BPMN timer poller disabled by default (set ENABLE_BPMN_TIMER_POLLER=true to enable)')
      return
    }

    if (!cron) {
      this.logger.warn('node-cron not available, timer processor not started')
      return
    }

    // Process due timer jobs every minute. The returned task is stored under
    // `TIMER_PROCESSOR_JOB_KEY` in `timerJobs` (previously discarded here, which meant
    // nothing could ever `.stop()` it — it kept firing against the shared `db` pool for
    // the life of the process, independent of any single engine instance's own
    // `shutdown()`). Each tick's own promise is stashed in `timerProcessorTick` so
    // `shutdown()` can await it — `.stop()` only prevents FUTURE dispatches, it does not
    // abort a callback already executing. The try/catch mirrors `startHealthCheck`'s own
    // guard: without it, a tick whose connection is severed mid-query (e.g. a test's
    // scratch-database teardown) rejects with no catch anywhere in the call chain, which
    // surfaces as an unhandled rejection instead of a caught, logged, values-free error.
    const pollerJob = cron.schedule('* * * * *', async () => {
      this.timerProcessorTick = (async () => {
        try {
          const dueJobs = await db
            .selectFrom('bpmn_timer_jobs')
            .selectAll()
            .where('state', '=', 'WAITING')
            .where('due_date', '<=', sql<Date>`now()`)
            .execute()

          for (const job of dueJobs) {
            const timerJob: BPMNTimerJob = {
              id: job.id,
              process_instance_id: job.process_instance_id,
              activity_id: job.activity_instance_id || '',
              retries: 0
            }
            await this.processTimerJob(timerJob)
          }
        } catch (error: unknown) {
          this.logger.error('Timer job processor tick failed:', error as Error)
        }
      })()
      await this.timerProcessorTick
    })
    this.timerJobs.set(TIMER_PROCESSOR_JOB_KEY, pollerJob)
  }

  private async processTimerJob(job: BPMNTimerJob): Promise<void> {
    try {
      // Atomic WAITING -> LOCKED claim (owner P1-2, #4783 review — same class as #4774's
      // SKIP LOCKED finding). The poller's own `SELECT ... WHERE state = 'WAITING'`
      // (startTimerProcessor) is not itself a lock: `routes/workflow.ts` and
      // `routes/workflow-designer.ts` each construct their OWN independent
      // `BPMNWorkflowEngine` instance, both sharing the same `db` pool, and both run this
      // same poller when `ENABLE_BPMN_TIMER_POLLER=true` — two overlapping ticks (across
      // instances, or across minutes of the same instance) can each read the identical
      // WAITING row before either writes. Gating the UPDATE itself on `state = 'WAITING'`
      // and checking `numUpdatedRows` makes the UPDATE the single atomic claim point:
      // whichever call's UPDATE commits first flips the row's state away from 'WAITING',
      // so every other concurrent claimant's WHERE clause matches zero rows.
      const claim = await db
        .updateTable('bpmn_timer_jobs')
        .set({
          state: 'LOCKED'
        })
        .where('id', '=', job.id)
        .where('state', '=', 'WAITING')
        .executeTakeFirst()

      if (!claim || Number(claim.numUpdatedRows) === 0) {
        // Lost the race: another claimant already owns this job. Exactly one caller must
        // win the claim — backing off silently here is that invariant holding, not an
        // error condition, so this returns without touching FAILED/metrics.
        return
      }

      // Fire timer
      await this.fireTimer(job.process_instance_id, job.activity_id)

      // Complete job
      await db
        .updateTable('bpmn_timer_jobs')
        .set({ state: 'COMPLETED' })
        .where('id', '=', job.id)
        .execute()

      // Record timer job success metric
      metrics.bpmnTimerJobsTotal.labels('success').inc()
    } catch (error: unknown) {
      await db
        .updateTable('bpmn_timer_jobs')
        .set({
          state: 'FAILED'
        })
        .where('id', '=', job.id)
        .execute()

      // Record timer job failure metric
      metrics.bpmnTimerJobsTotal.labels('failure').inc()
      metrics.bpmnProcessErrorsTotal.labels('timer_failure').inc()
    }
  }

  private async deliverMessage(
    instanceId: string,
    messageName: string,
    variables?: Record<string, unknown>
  ): Promise<void> {
    // Update process variables
    if (variables) {
      await this.updateProcessVariables(instanceId, variables)
    }

    // Continue process execution
    // Find waiting message catch event and continue
  }

  private async deliverSignal(
    instanceId: string,
    signalName: string,
    variables?: Record<string, unknown>
  ): Promise<void> {
    // Update process variables
    if (variables) {
      await this.updateProcessVariables(instanceId, variables)
    }

    // Continue process execution
    // Find waiting signal catch event and continue
  }

  /**
   * Initialize metrics collection
   * Uses BPMN-specific metrics from the metrics module
   */
  private initializeMetrics(): void {
    // BPMN metrics are now defined in ../metrics/metrics.ts
    // They are automatically registered and exported via the metrics object
    this.logger.debug('BPMN metrics initialized via metrics module')
  }

  /** True (and logged) when shutdown() ran while initialize() was awaiting: the rest of the initialization is skipped. */
  private stoppedDuringInitialize(): boolean {
    if (!this.stopped) return false
    this.logger.info('BPMN Workflow Engine was shut down before its initialization finished; nothing more is started')
    return true
  }

  /**
   * Start health check interval
   */
  private startHealthCheck(): void {
    if (this.stopped || this.healthCheckTimer) return
    this.healthCheckTimer = setInterval(async () => {
      try {
        // Update metrics - count active instances
        const activeCount = await db
          .selectFrom('bpmn_process_instances')
          .select('id')
          .where('state', '=', 'ACTIVE')
          .execute()

        // Update active instances gauge
        metrics.bpmnProcessInstancesActive.set(activeCount.length)

        // Check for stuck instances (active for more than 24 hours)
        const stuckInstances = await db
          .selectFrom('bpmn_process_instances')
          .selectAll()
          .where('state', '=', 'ACTIVE')
          .where('start_time', '<', sql<Date>`now() - interval '24 hours'`)
          .execute()

        // Update stuck instances gauge
        metrics.bpmnStuckInstancesGauge.set(stuckInstances.length)

        if (stuckInstances.length > 0) {
          this.logger.warn(`Found ${stuckInstances.length} potentially stuck process instances`)
        }
      } catch (error: unknown) {
        this.logger.error('Health check failed:', error as Error)
      }
    }, 60000) // Every minute
  }

  /**
   * Load process definitions from database
   */
  private async loadProcessDefinitions(): Promise<void> {
    try {
      const definitions = await db
        .selectFrom('bpmn_process_definitions')
        .selectAll()
        .where('is_active', '=', true)
        .execute()

      for (const definition of definitions) {
        try {
          const parsed = await this.parseBPMN(definition.bpmn_xml)
          this.processDefinitions.set(definition.id, parsed)
          this.registerEventSubscriptions(definition.id, parsed)
        } catch (error: unknown) {
          this.logger.error(`Failed to load process definition ${definition.key}:`, error as Error)
        }
      }

      this.logger.info(`Loaded ${this.processDefinitions.size} process definitions`)
    } catch (error: unknown) {
      this.logger.error('Failed to load process definitions:', error as Error)
      throw error
    }
  }

  /**
   * Resume active instances on startup
   */
  private async resumeActiveInstances(): Promise<void> {
    if (this.stopped) return
    try {
      const activeInstances = await db
        .selectFrom('bpmn_process_instances')
        .selectAll()
        .where('state', '=', 'ACTIVE')
        .execute()
      // Shut down while the read was in flight: the caches shutdown() cleared stay empty.
      if (this.stopped) return

      for (const instance of activeInstances) {
        const processInstance: ProcessInstance = {
          id: instance.id,
          processDefinitionId: instance.process_definition_id,
          processDefinitionKey: instance.process_definition_id, // Use definition ID as key fallback
          businessKey: instance.business_key || undefined,
          state: instance.state as ProcessInstance['state'],
          variables: instance.variables as Record<string, unknown>,
          startTime: new Date(instance.start_time as unknown as string),
          endTime: instance.end_time ? new Date(instance.end_time as unknown as string) : undefined
        }

        this.runningInstances.set(instance.id, processInstance)
      }

      this.logger.info(`Resumed ${activeInstances.length} active process instances`)
    } catch (error: unknown) {
      this.logger.error('Failed to resume active instances:', error as Error)
      throw error
    }
  }

  /**
   * Parse BPMN XML definition
   */
  private async parseBPMN(bpmnXml: string): Promise<BPMNParsedDefinition> {
    if (!xml2js) {
      throw new Error('xml2js package is not installed')
    }

    const parser = xml2js
    return new Promise((resolve, reject) => {
      parser.parseString(bpmnXml, (err: Error | null, result: BPMNParsedDefinition) => {
        if (err) {
          reject(new Error(`Invalid BPMN XML: ${err.message}`))
        } else {
          resolve(result)
        }
      })
    })
  }

  /**
   * Register event subscriptions for process definition
   */
  private registerEventSubscriptions(definitionId: string, parsed: BPMNParsedDefinition): void {
    try {
      const process = parsed.definitions?.process?.[0]
      if (!process) return

      // Register message events
      const messageEvents = this.findElementsByType(process, 'bpmn:intermediateCatchEvent')
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        .filter((event: any) => event['bpmn:messageEventDefinition'])

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      messageEvents.forEach((event: any) => {
        const messageRef = event['bpmn:messageEventDefinition']?.[0]?.['$']?.messageRef
        if (messageRef) {
          const subscriptions = this.messageSubscriptions.get(messageRef) || new Set()
          subscriptions.add(definitionId)
          this.messageSubscriptions.set(messageRef, subscriptions)
        }
      })

      // Register signal events
      const signalEvents = this.findElementsByType(process, 'bpmn:intermediateCatchEvent')
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        .filter((event: any) => event['bpmn:signalEventDefinition'])

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      signalEvents.forEach((event: any) => {
        const signalRef = event['bpmn:signalEventDefinition']?.[0]?.['$']?.signalRef
        if (signalRef) {
          const subscriptions = this.signalSubscriptions.get(signalRef) || new Set()
          subscriptions.add(definitionId)
          this.signalSubscriptions.set(signalRef, subscriptions)
        }
      })
    } catch (error: unknown) {
      this.logger.error(`Failed to register event subscriptions for ${definitionId}:`, error as Error)
    }
  }

  /**
   * Find elements by type in BPMN definition
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private findElementsByType(parent: Record<string, unknown>, type: string): any[] {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const elements: any[] = []

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const search = (obj: any) => {
      if (obj && typeof obj === 'object') {
        if (obj[type]) {
          elements.push(...obj[type])
        }
        Object.values(obj).forEach(search)
      }
    }

    search(parent)
    return elements
  }

  /**
   * Owner P1 batch 2 (#4783 review): true iff this parsed process definition contains ANY
   * 'date' or 'duration' `bpmn:timerEventDefinition` anywhere in its element tree, at any
   * nesting depth (`bpmn:subProcess` included — `findElementsByType`'s unconditional
   * recursive `Object.values` walk does not stop at any particular element type),
   * regardless of whether that element is actually reachable from the start event under
   * any given set of gateway conditions/variables. Used by `startProcess()` to fail-closed
   * BEFORE any write when the poller is disabled — see that method's own comment for the
   * soundness argument.
   *
   * Deliberately does NOT flag 'cycle' timers: those use a separate in-memory
   * `scheduleRecurringTimer`/`cron.schedule` path (see `createTimerJob`) that never
   * touches `bpmn_timer_jobs` and is unaffected by the poller being off.
   */
  private definitionHasPollerDependentTimer(parsed: BPMNParsedDefinition): boolean {
    const process = parsed.definitions?.process?.[0]
    if (!process) return false

    const timerDefs = this.findElementsByType(process, 'bpmn:timerEventDefinition')
    return timerDefs.some((timerDef) => Boolean(timerDef?.['bpmn:timeDuration'] || timerDef?.['bpmn:timeDate']))
  }

  private validateTimerCycles(parsed: BPMNParsedDefinition): void {
    const process = parsed.definitions?.process?.[0]
    if (!process) return

    for (const event of this.findElementsByType(process, 'bpmn:intermediateCatchEvent')) {
      const timer = event['bpmn:timerEventDefinition']?.[0]
      // Match findActivity's precedence when more than one timer form is present.
      if (!timer?.['bpmn:timeCycle'] || timer['bpmn:timeDuration'] || timer['bpmn:timeDate']) continue
      const expression: unknown = timer['bpmn:timeCycle'][0]
      if (typeof expression !== 'string' || !cron?.validate(expression)) {
        throw new Error('BPMN_INVALID_TIME_CYCLE')
      }
    }
  }

  /**
   * Get latest version of process definition
   */
  private async getLatestVersion(key: string, _tenantId?: string): Promise<number> {
    const result = await db
      .selectFrom('bpmn_process_definitions')
      .select('version')
      .where('key', '=', key)
      .orderBy('version', 'desc')
      .limit(1)
      .executeTakeFirst()

    return result?.version || 0
  }

  /**
   * Get process definition
   */
  private async getProcessDefinition(key: string, _tenantId?: string): Promise<BPMNDatabaseDefinition | undefined> {
    const result = await db
      .selectFrom('bpmn_process_definitions')
      .selectAll()
      .where('key', '=', key)
      .where('is_active', '=', true)
      .orderBy('version', 'desc')
      .limit(1)
      .executeTakeFirst()

    if (!result) return undefined

    return {
      id: result.id,
      key: result.key,
      name: result.name,
      bpmn_xml: result.bpmn_xml,
      version: result.version
    }
  }

  /**
   * Execute start events
   */
  private async executeStartEvents(instanceId: string, parsed: BPMNParsedDefinition): Promise<void> {
    const process = parsed.definitions?.process?.[0]
    if (!process) return

    const startEvents = this.findElementsByType(process, 'bpmn:startEvent')

    for (const startEvent of startEvents) {
      const activityId = startEvent.$.id
      const outgoing = startEvent['bpmn:outgoing']

      // Record start event execution
      const activityInstanceId = uuidv4()
      await db
        .insertInto('bpmn_activity_instances')
        .values({
          id: activityInstanceId,
          process_instance_id: instanceId,
          activity_id: activityId,
          activity_type: 'startEvent',
          state: 'COMPLETED',
          end_time: new Date().toISOString()
        })
        .execute()

      // Follow outgoing sequence flows
      if (outgoing) {
        for (const flowId of outgoing) {
          await this.takeSequenceFlow(instanceId, flowId)
        }
      }
    }
  }

  /**
   * Continue process execution from specific activity
   */
  private async continueProcess(instanceId: string, activityId: string): Promise<void> {
    const instance = this.runningInstances.get(instanceId)
    if (!instance) return

    const definition = this.processDefinitions.get(instance.processDefinitionId)
    if (!definition) return

    // Find activity definition and continue execution
    const activityDef = this.findActivity(definition, activityId)
    if (activityDef) {
      await this.executeActivity(instanceId, activityId, activityDef)
    }
  }

  /**
   * Enhanced incident handling with classification
   */
  private async createIncident(
    type: 'failedJob' | 'failedExternalTask' | 'unhandledError' | 'timeoutError',
    instanceId: string,
    activityId?: string,
    error?: unknown,
    _context?: unknown
  ): Promise<void> {
    const incidentId = uuidv4()
    const errorMessage = error instanceof Error ? error.message : String(error)

    // Map timeoutError to unhandledError since DB doesn't have timeoutError type
    const dbIncidentType: 'failedJob' | 'failedExternalTask' | 'unhandledError' =
      type === 'timeoutError' ? 'unhandledError' : type

    await db
      .insertInto('bpmn_incidents')
      .values({
        id: incidentId,
        incident_type: dbIncidentType,
        message: `${type}: ${errorMessage}`,
        process_instance_id: instanceId,
        activity_instance_id: activityId || null,
        stack_trace: error instanceof Error ? error.stack || null : null,
        state: 'OPEN',
        resolved_at: null
      })
      .execute()

    // Metrics would be updated here if prom-client was exposed

    this.emit('incident:created', { incidentId, type, instanceId, activityId, error })
    this.logger.error(`Incident created: ${type} in process ${instanceId}`, error instanceof Error ? error : new Error(String(error)))
  }

  /**
   * Shutdown the engine
   */
  async shutdown(): Promise<void> {
    this.logger.info('Shutting down BPMN Workflow Engine')
    this.stopped = true
    if (this.healthCheckTimer) {
      clearInterval(this.healthCheckTimer)
      this.healthCheckTimer = null
    }

    // Stop all timer jobs — including the minute poller registered by
    // `startTimerProcessor` under `TIMER_PROCESSOR_JOB_KEY` (only present when the poller
    // was env-gated on; harmless no-op loop otherwise).
    for (const job of this.timerJobs.values()) {
      job.stop()
    }

    // Drain whatever poller tick was already in flight the moment `.stop()` ran above —
    // `.stop()` only prevents FUTURE dispatches, it does not abort a callback already
    // executing. Waiting here keeps a caller that closes the DB pool / drops the database
    // right after `shutdown()` resolves from racing that tick's own in-flight query.
    await this.timerProcessorTick.catch(() => undefined)

    // Clear caches
    this.processDefinitions.clear()
    this.runningInstances.clear()
    this.messageSubscriptions.clear()
    this.signalSubscriptions.clear()

    this.logger.info('BPMN Workflow Engine shutdown complete')
  }
}

export default BPMNWorkflowEngine
