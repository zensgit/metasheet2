import { readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { isFnNode } from '../utils/sheet-liveness-route-scan'

/** `handed` is what a call passes after the payload: the organization of the content, or the sending connection. */
type Site = [owner: string, method: string, event: string, recipient: string, handed?: string]
type Review = [owner: string, method: string, event: string, recipient: string, organization: string, handed?: string]

const sheet = 'The sheet belongs to its base. Its room admits readers of that sheet.'
const cursor = 'The sending connection names the organization. The room admits readers of that sheet.'
const comment = 'The comment sheet supplies the organization. Record and sheet rooms require read access to the corresponding scope.'
const mention = 'The comment sheet supplies the organization for membership and target read checks, and for the connections of the recipient.'
const approval = 'The approval instance supplies the organization for approval-comment:mention recipients and their connections.'
const counts = 'The approval supplies the organization, or the session when one action covers several approvals. The numbers cover its approvals only.'
const tasks = 'The task write supplies the organization. tasks:counts-updated asks current and former assignees to refresh their own pending count. It carries no task or count.'
const compatibility = 'Used outside strict organization mode only, where a push names no organization.'
const session = 'The authenticated connection identifies the user. Publishers supply the organization of each item.'
const reply = 'A plugin answers the connection it serves. The organization of a connection does not change.'
const control = 'Connection control reply to the requester, with no tenant content.'
const ended = 'Personal: tells one connection that its own session ended. It carries a code and whether a retry helps.'
const room = 'The caller supplies the content, the room and, for a room of one person, the organization. The room scope identifies the sheet, comment or user to check.'
const plugin = 'The plugin supplies both content and destination. Strict mode admits only registered room prefixes.'
const pluginPush = 'The plugin supplies content, destination and organization. Strict mode admits only registered room prefixes.'
const pluginSocket = 'The connection the plugin sends through supplies the organization. Strict mode admits only registered room prefixes.'
const unscoped = 'A global plugin broadcast has no organization or room scope.'
const record = 'The record belongs to its sheet. The adapter checks record access for the subscriber.'
const yjsControl = 'Protocol reply or invalidation for this record, with no document content.'
const metrics = 'Process-wide metrics, disabled in strict mode.'
const legacy = 'Plugin-provided destination and content, outside the production startup graph.'
const gantt = 'Gantt view selected by the plugin. The view identifier names its room and carries no organization.'

const ganttSocket: Review[] = [
  ['registerWebSocketEvents → gantt:subscribe', 'join', 'join', 'socket.join(`gantt:${viewId}`)', gantt],
  ['registerWebSocketEvents → gantt:subscribe', 'emit', 'gantt:data', 'socket', gantt],
  ['registerWebSocketEvents → gantt:task:update', 'emit', 'gantt:task:updated', 'socket.to(`gantt:${viewId}`)', gantt],
  ['registerWebSocketEvents → gantt:task:update', 'emit', 'gantt:error', 'socket', gantt],
]

// $ denotes a forwarded event expression. Repeated calls are listed in source order.
const reviewed: Record<string, Review[]> = {
  'index.ts': [
    ['constructor', 'setTaskCountsBroadcaster', '$event', 'room', tasks],
    ['constructor → setTaskCountsBroadcaster', 'broadcastTo', '$event', 'room', tasks, 'organizationId'],
    ['constructor', 'setTaskCountsBroadcaster', '$event', 'room', compatibility],
    ['constructor → setTaskCountsBroadcaster', 'broadcastTo', '$event', 'room', compatibility],
    ['createCoreAPI → broadcast', 'broadcast', '$event', 'everyone', unscoped],
    ['createCoreAPI → broadcastTo', 'broadcastTo', '$event', 'room', pluginPush, '...organization'],
    ['createCoreAPI → sendTo', 'sendTo', '$event', 'userId', pluginPush, '...organization'],
    ['createCoreAPI → join', 'join', 'join', 'this.injector.get(ICollabService).join(room, options)', plugin],
    ['startOnce', 'setCommentTargetReadChecker', 'comment:mention / comment:activity', '{ spreadsheetId, rowId, userId, actingOrgId }', mention],
    ['startOnce', 'setApprovalCommentNotifyChecker', 'approval-comment:mention', '{ instanceId, userId, actingOrgId }', approval],
    ['startOnce', 'setApprovalCommentMentionDelivery', '$event', 'userId', approval],
    ['startOnce → setApprovalCommentMentionDelivery', 'sendTo', '$event', 'userId', approval, 'organizationId'],
  ],
  'services/approval-comment-service.ts': [
    ['notifyApprovalCommentMentions', 'approvalCommentMentionDelivery', 'approval-comment:mention', 'userId', approval, 'actingOrgId'],
  ],
  'services/approval-realtime.ts': [
    ['publishApprovalCountsUpdate', 'broadcastTo', 'approval:counts-updated', 'buildAuthenticatedUserRoom(input.userId)', counts,
      '...fromOrganization(input.organizationId)'],
  ],
  'services/todo-realtime.ts': [
    ['publishTodoCountsUpdate', 'broadcastTo', 'todo:counts-updated', 'buildAuthenticatedUserRoom(input.userId)', counts,
      '...fromOrganization(input.organizationId)'],
  ],
  'services/task-counts-realtime.ts': [
    ['sendOne', 'broadcaster', 'tasks:counts-updated', 'buildAuthenticatedUserRoom(userId)', tasks, 'organizationId'],
  ],
  'services/CommentService.ts': [
    ['updateComment', 'sendTo', 'comment:mention', 'mentionUserId', mention, '...organization'],
    ['createComment', 'broadcastTo', 'comment:created', 'buildCommentRecordRoom({ spreadsheetId: data.spreadsheetId, rowId: data.rowId })', comment, '...organization'],
    ['createComment', 'broadcastTo', 'comment:created', 'buildCommentSheetRoom({ spreadsheetId: data.spreadsheetId })', comment, '...organization'],
    ['createComment', 'sendTo', 'comment:mention', 'mentionUserId', mention, '...organization'],
    ['resolveComment', 'broadcastTo', 'comment:resolved', 'buildCommentRecordRoom({ spreadsheetId: result.spreadsheet_id, rowId: result.row_id })', comment, '...organization'],
    ['resolveComment', 'broadcastTo', 'comment:resolved', 'buildCommentSheetRoom({ spreadsheetId: result.spreadsheet_id })', comment, '...organization'],
    ['publishCommentActivity', 'broadcastTo', 'comment:activity', 'buildCommentInboxRoom({ userId })', mention, '...organization'],
    ['publishCommentUpdated', 'broadcastTo', 'comment:updated', 'buildCommentRecordRoom({ spreadsheetId: comment.spreadsheetId, rowId: comment.rowId })', comment, '...organization'],
    ['publishCommentUpdated', 'broadcastTo', 'comment:updated', 'buildCommentSheetRoom({ spreadsheetId: comment.spreadsheetId })', comment, '...organization'],
    ['publishCommentDeleted', 'broadcastTo', 'comment:deleted', 'buildCommentRecordRoom({ spreadsheetId: row.spreadsheet_id, rowId: row.row_id })', comment, '...organization'],
    ['publishCommentDeleted', 'broadcastTo', 'comment:deleted', 'buildCommentSheetRoom({ spreadsheetId: row.spreadsheet_id })', comment, '...organization'],
  ],
  'services/CollabService.ts': [
    ['onSocketAdmitted', 'join', 'join', 'socket.join(userRoom)', session],
    ['onSocketAdmitted', 'join', 'join', 'socket.join(binding.userId)', session],
    ['dropSubscription', 'emit', 'join-denied', 'socket', control],
    ['dropSubscription', 'emit', 'comment-join-denied', 'socket', control],
    ['emitToRoom', 'emit', '$event', 'except.to(room)', room],
    ['emitToRoom', 'emit', '$event', 'this.io.to(room)', room],
    ['deliverToRoom', 'emit', '$event', 'except.to(room)', room],
    ['deliverToRoom', 'emit', '$event', 'this.io.to(room)', room],
    ['deliverToRoom', 'emit', '$event', 'socket', room],
    ['setupEventListeners', 'emitToRoom', 'sheet:op', '`sheet:${data.spreadsheetId}`', sheet, 'undefined'],
    ['joinAuthenticatedUserRoom', 'join', 'join', 'socket.join(buildAuthenticatedUserRoom(userId))', session],
    ['joinAuthenticatedUserRoom', 'join', 'join', 'socket.join(userId)', session],
    ['broadcastCursor', 'emitToRoom', 'sheet:cursor', 'this.buildSheetRoom(sheetId)', cursor, 'undefined, socket'],
    ['emitSheetPresence', 'emitToRoom', 'sheet:presence', 'this.buildSheetRoom(sheetId)', sheet, 'undefined'],
    ['denySheetJoin', 'emit', 'join-denied', 'socket', control],
    ['handleJoinSheet', 'join', 'join', 'socket.join(room)', sheet],
    ['handleJoinSheet', 'emit', 'joined', 'socket', sheet],
    ['denyCommentJoin', 'emit', 'comment-join-denied', 'socket', control],
    ['handleJoinCommentRecord', 'join', 'join', 'socket.join(room)', comment],
    ['handleJoinCommentRecord', 'emit', 'joined-comment-record', 'socket', comment],
    ['handleJoinCommentSheet', 'join', 'join', 'socket.join(room)', comment],
    ['handleJoinCommentInbox', 'join', 'join', 'socket.join(room)', session],
    ['handleJoinCommentInbox', 'emit', 'joined-comment-inbox', 'socket', session],
    ['initialize → ping', 'emit', 'pong', 'socket', control],
    ['broadcast', 'emit', '$event', 'socket', unscoped],
    ['broadcast', 'emit', '$event', 'this.io', unscoped],
    ['broadcastTo', 'emitToRoom', '$event', 'room', room, 'organizationId'],
    ['sendTo', 'emitToRoom', '$event', 'userId', room, 'organizationId'],
    ['join', 'join', 'join', '(socket as Socket).join(room)', plugin],
    ['join', 'socketsJoin', 'join', 'this.io.in(target).socketsJoin(room)', plugin],
    ['constrainedPluginSocket → emit', 'emit', '$event', 'target', reply],
    ['constrainedPluginSocket → join', 'join', 'join', '(target as Socket).join(room)', plugin],
    ['constrainedPluginSocket → to → emit', 'emitToRoom', '$event', 'room', pluginSocket, 'undefined, socket'],
  ],
  'realtime-authz/protected-connections.ts': [
    ['end', 'emit', 'realtime:session-ended', 'socket', ended],
  ],
  'collab/yjs-websocket-adapter.ts': [
    ['dropSubscription', 'emit', 'yjs:error', 'socket', yjsControl],
    ['sendToRequester → send', 'emit', 'yjs:message', 'socket', record],
    ['emitToRecordRoom', 'emit', '$event', 'except.to(room)', record],
    ['emitToRecordRoom', 'emit', '$event', 'this.namespace.to(room)', record],
    ['emitToRecordRoom', 'emit', '$event', 'socket', record],
    ['emitToRecordRoom', 'emit', 'yjs:invalidated', 'member', yjsControl],
    ['answerAfterTheCut', 'emit', 'yjs:error', 'socket', yjsControl],
    ['tellInvalidated', 'emit', 'yjs:invalidated', 'socket', yjsControl],
    ['refuseVisibly', 'emit', 'yjs:error', 'socket', yjsControl],
    ['acceptIncomingUpdate', 'emit', 'yjs:error', 'socket', yjsControl],
    ['acceptIncomingUpdate', 'emit', 'yjs:error', 'socket', yjsControl],
    ['applyGuardedUpdate', 'emit', 'yjs:error', 'socket', yjsControl],
    ['applyGuardedUpdate', 'emitToRecordRoom', 'yjs:update', 'recordId', record, 'socket'],
    ['relayServerUpdate', 'emitToRecordRoom', 'yjs:update', 'recordId', record],
    ['notifyCurrent', 'emit', 'yjs:invalidated', 'socket', yjsControl],
    ['notifyInvalidated', 'emit', 'yjs:invalidated', 'this.namespace.to(room)', yjsControl],
    ['emitPresence', 'emitToRecordRoom', 'yjs:presence', 'recordId', record],
    ['register → yjs:subscribe', 'emit', 'yjs:error', 'socket', yjsControl],
    ['register → yjs:subscribe', 'emit', 'yjs:error', 'socket', yjsControl],
    ['register → yjs:subscribe', 'emit', 'yjs:error', 'socket', yjsControl],
    ['register → yjs:subscribe → checkAccess', 'emit', 'yjs:error', 'socket', yjsControl],
    ['register → yjs:subscribe → checkAccess', 'emit', 'yjs:error', 'socket', yjsControl],
    ['register → yjs:subscribe', 'emit', 'yjs:error', 'socket', yjsControl],
    ['register → yjs:subscribe', 'emit', 'yjs:error', 'socket', yjsControl],
    ['register → yjs:subscribe', 'emit', 'yjs:error', 'socket', yjsControl],
    ['register → yjs:subscribe', 'join', 'join', 'socket.join(incarnationRoom(owner))', record],
    ['register → yjs:subscribe', 'join', 'join', 'socket.join(generationRoom(owner, owner.epoch, owner.openedVersion))', record],
    ['register → yjs:subscribe', 'join', 'join', 'socket.join(room)', record],
    ['register → yjs:subscribe', 'emit', 'yjs:subscribed', 'socket', record],
    ['register → yjs:subscribe', 'sendToRequester', 'yjs:message', 'socket', record],
    ['register → yjs:message', 'emit', 'yjs:error', 'socket', yjsControl],
    ['register → yjs:message', 'emit', 'yjs:error', 'socket', yjsControl],
    ['register → yjs:message', 'emit', 'yjs:error', 'socket', yjsControl],
    ['register → yjs:message', 'sendToRequester', 'yjs:message', 'socket', record],
    ['register → yjs:message', 'emit', 'yjs:error', 'socket', yjsControl],
    ['register → yjs:message', 'emit', 'yjs:error', 'socket', yjsControl],
    ['register → yjs:update', 'emit', 'yjs:error', 'socket', yjsControl],
    ['register → yjs:presence', 'emit', 'yjs:error', 'socket', yjsControl],
    ['register → yjs:presence', 'emit', 'yjs:error', 'socket', yjsControl],
  ],
  'services/MetricsStreamService.ts': [
    ['handleSubscribe', 'emit', 'metrics:subscribed', 'socket', metrics],
    ['tick', 'emit', 'system:update', 'remote', metrics],
    ['tick', 'emit', 'metrics:update', 'remote', metrics],
  ],
  'services/WebSocketService.ts': [
    ['broadcast', 'emit', '$event', 'emitter', legacy],
    ['sendTo', 'sendToSocket', '$event', 'socketId', legacy, 'options'],
    ['sendTo', 'sendToSocket', '$event', 'targetId', legacy, 'options'],
    ['sendToMany', 'sendTo', '$event', 'id', legacy, 'options'],
    ['sendToSocket', 'emit', '$event', 'emitter', legacy],
    ['join', 'join', 'join', 'ioSocket.join(room)', legacy],
    ['joinMany', 'join', 'join', 'this.join(id, room)', legacy],
    ['broadcastToRoom', 'emit', '$event', 'emitter', legacy],
    ['broadcastToRoom', 'sendToSocket', '$event', 'socketId', legacy],
    ['shutdown', 'emit', 'server:shutdown', 'ioSocket', legacy],
  ],
  'plugins/plugin-view-gantt/src/index.ts': ganttSocket,
  'plugins/plugin-view-gantt/dist/index-complex.js': ganttSocket,
  'plugins/plugin-view-gantt/dist/api.js': [
    ['createTask', 'broadcast', 'gantt:taskCreated', 'everyone', unscoped],
    ['updateTask', 'broadcast', 'gantt:taskUpdated', 'everyone', unscoped],
    ['deleteTask', 'broadcast', 'gantt:taskDeleted', 'everyone', unscoped],
    ['createDependency', 'broadcast', 'gantt:dependencyCreated', 'everyone', unscoped],
    ['deleteDependency', 'broadcast', 'gantt:dependencyDeleted', 'everyone', unscoped],
  ],
  'plugins/plugin-view-gantt/dist/handlers.js': [
    ['handleViewUpdate', 'broadcast', '$`gantt:${viewId}`', 'everyone', unscoped],
    ['handleTaskCreated', 'broadcast', '$`gantt:${viewId}`', 'everyone', unscoped],
    ['handleTaskUpdated', 'broadcast', '$`gantt:${viewId}`', 'everyone', unscoped],
    ['handleTaskDeleted', 'broadcast', '$`gantt:${viewId}`', 'everyone', unscoped],
    ['handleDependencyCreated', 'broadcast', '$`gantt:${viewId}`', 'everyone', unscoped],
    ['handleDependencyDeleted', 'broadcast', '$`gantt:${viewId}`', 'everyone', unscoped],
    ['checkResourceConflicts', 'broadcast', '$`gantt:${viewId}`', 'everyone', unscoped],
    ['checkMilestoneCompletion', 'broadcast', '$`gantt:${viewId}`', 'everyone', unscoped],
  ],
  'core-plugins/plugin-view-kanban/src/index.ts': [
    ['activate', 'broadcast', 'kanban:card:created', 'everyone', unscoped],
    ['activate', 'broadcast', 'kanban:card:moved', 'everyone', unscoped],
  ],
}

function text(node: ts.Node | undefined): string {
  return node?.getText().replace(/\s+/g, ' ').trim() ?? ''
}

function unwrap(expression: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(expression) || ts.isAsExpression(expression) || ts.isNonNullExpression(expression)
    || ts.isTypeAssertionExpression(expression) || ts.isSatisfiesExpression(expression)) expression = expression.expression
  return expression
}

function nameOf(expression: ts.Expression): string {
  expression = unwrap(expression)
  if (ts.isIdentifier(expression)) return expression.text
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text
  if (ts.isElementAccessExpression(expression) && ts.isStringLiteralLike(expression.argumentExpression)) return expression.argumentExpression.text
  return ''
}

function enclosing(node: ts.Node): string {
  const parts: string[] = []
  for (let at = node.parent; at; at = at.parent) {
    if (ts.isConstructorDeclaration(at)) return ['constructor', ...parts].join(' → ')
    if (!isFnNode(at)) continue
    if (at.name) return [text(at.name), ...parts].join(' → ')
    const parent = at.parent
    if (ts.isPropertyAssignment(parent) || ts.isVariableDeclaration(parent)) parts.unshift(text(parent.name))
    if (ts.isCallExpression(parent)) {
      const name = nameOf(parent.expression)
      const event = parent.arguments[0]
      if (name === 'on' && event && ts.isStringLiteralLike(event) && event.text !== 'connection') parts.unshift(event.text)
      if (setters.has(name)) parts.unshift(name)
    }
  }
  return parts.join(' → ') || '<module>'
}

const setters = new Set([
  'setApprovalCommentMentionDelivery', 'setTaskCountsBroadcaster', 'setCommentTargetReadChecker', 'setApprovalCommentNotifyChecker',
])
const targeted = new Set([
  'sendTo', 'broadcastTo', 'sendToSocket', 'sendToMany', 'sendToUser', 'sendToRoom', 'broadcastToRoom',
  'emitToRoom', 'emitToRecordRoom', 'broadcaster', 'approvalCommentMentionDelivery',
])
const methods = new Set([...setters, ...targeted, 'broadcast', 'sendToRequester', 'socketsJoin', 'joinMany', 'join', 'emit'])
const candidate = new RegExp('\\b(' + [...methods].join('|') + ')\\b')

// Keep variable array separators explicit so a join on an unfamiliar receiver needs review.
const separators = new Set([
  "nestedParts.join(key === '$or' ? ' OR ' : ' AND ')", 'filtered.join(String(delimiter))',
  'lines.join(CSV_LINE_TERMINATOR)', 'out.split(value).join(REDACTED)',
  'parts .filter((part) => !isBlank(part) && !isBlankAfterTrim(part)) .map((part) => String(part)) .join(separator)',
  'pieces.join(entry.separator)', "entry.text.split('\\n').join(entry.eol)", 'parts.join(to)',
])

function inspect(file: string, code: string): Site[] {
  if (!candidate.test(code)) return []
  const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true)
  const sites: Site[] = []
  const aliases = new Map<string, string>()
  const eventNames = new Map<string, string>()
  const eventOf = (arg?: ts.Expression) => arg && ts.isStringLiteralLike(arg) ? arg.text : eventNames.get(text(arg)) ?? '$' + text(arg)

  function methodOf(value: ts.Expression, scope: Map<string, string>) {
    let ref = unwrap(value)
    if (ts.isCallExpression(ref) && ts.isPropertyAccessExpression(ref.expression) && ref.expression.name.text === 'bind') {
      ref = unwrap(ref.expression.expression)
    }
    const raw = nameOf(ref)
    return ts.isIdentifier(ref) ? scope.get(raw) ?? raw : raw
  }

  function record(call: ts.CallExpression, scope: Map<string, string>) {
    const callee = unwrap(call.expression)
    const direct = ts.isIdentifier(callee)
    const method = methodOf(callee, scope)
    const [first, second, , ...rest] = call.arguments
    const add = (event: string, target: string, ...handed: [string?]) => sites.push([enclosing(call), method, event, target, ...handed])
    const handed: [string?] = rest.length ? [rest.map(text).join(', ')] : []
    if (!methods.has(method)) {
      if (method.startsWith('set') && first && targeted.has(methodOf(first, scope))) add('delegate', text(first))
      return
    }
    const receiver = ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee) ? text(callee.expression) : ''
    if (targeted.has(method)) {
      add(eventOf(second), text(first), ...handed)
    } else if (setters.has(method)) {
      if (first && (ts.isArrowFunction(first) || ts.isFunctionExpression(first))) {
        const target = text(first.parameters[0]?.name)
        if (method === 'setCommentTargetReadChecker') add('comment:mention / comment:activity', target)
        else if (method === 'setApprovalCommentNotifyChecker') add('approval-comment:mention', target)
        else add('$' + text(first.parameters[1]?.name), target)
      } else add('delegate', text(first))
    } else if (method === 'broadcast') {
      add(eventOf(first), 'everyone')
    } else if (method === 'sendToRequester') {
      add('yjs:message', text(first))
    } else if (method === 'socketsJoin' || method === 'joinMany') {
      add('join', text(call))
    } else if (method === 'join' && (!direct || scope.has(callee.text)) && first) {
      if (/^(path|nodePath|pathImpl|posix|win32|path\.posix|path\.win32|sql)$/.test(receiver)) return
      if (ts.isStringLiteralLike(first) && !/(socket|client|connection|peer|collab)\w*$/i.test(receiver) && !/^[a-z0-9]/i.test(first.text)) return
      if (!separators.has(text(call))) add('join', text(call))
    } else if (method === 'emit' && (
      /\.(?:to|in)\(/.test(receiver) || /(?:^|\.)(?:io|nsp|namespace|socket|ioSocket|client|connection|peer|member|remote|target)$/.test(receiver)
      || receiver === 'emitter' && file === 'services/WebSocketService.ts'
    )) {
      add(eventOf(first), receiver)
    }
  }

  function visit(node: ts.Node, scope = aliases) {
    if (ts.isBlock(node) || isFnNode(node)) scope = new Map(scope)
    if (ts.isBindingElement(node) || ts.isImportSpecifier(node)) {
      const key = node.propertyName ?? node.name
      if (ts.isIdentifier(node.name) && (ts.isIdentifier(key) || ts.isStringLiteralLike(key))) {
        if (methods.has(key.text) && (key.text !== 'join' || !ts.isImportSpecifier(node))) scope.set(node.name.text, key.text)
      }
    } else if (ts.isVariableDeclaration(node) || (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken)) {
      const local = ts.isVariableDeclaration(node) ? node.name : node.left
      const init = ts.isVariableDeclaration(node) ? node.initializer : node.right
      if (ts.isIdentifier(local) && init) {
        const method = methodOf(init, scope)
        if (methods.has(method)) scope.set(local.text, method)
        else scope.delete(local.text)
        if (local.text.endsWith('_EVENT') && ts.isStringLiteralLike(init)) eventNames.set(local.text, init.text)
      }
    }
    if (ts.isCallExpression(node)) record(node, scope)
    ts.forEachChild(node, child => visit(child, scope))
  }
  visit(source)
  return sites
}

// Readers share these rooms. Any other room or id may be one person, whose connections can belong to several organizations.
const shared = /^(`sheet:|this\.buildSheetRoom\(|buildComment(Record|Sheet)Room\(|recordId$)/

function lacksOrganization([, method, , recipient, handed]: Site): boolean {
  return targeted.has(method) && !shared.test(recipient) && !/org|\bsocket$/i.test(handed ?? '')
}

function census() {
  const actual: Record<string, Site[]> = {}
  for (const [dir, prefix] of [['../../src', ''], ['../../plugins', 'core-plugins/'], ['../../../../plugins', 'plugins/']] as const) {
    const root = join(__dirname, dir)
    const files = ts.sys.readDirectory(root, ['.ts', '.tsx', '.js', '.mjs', '.cjs', '.mts', '.cts'],
      ['**/__tests__/**', '**/tests/**', '**/test/**', '**/fixtures/**', '**/__fixtures__/**', '**/node_modules/**', '**/*.test.*', '**/*.spec.*', '**/*.d.ts'])
    for (const path of files) {
      const file = prefix + relative(root, path).split(sep).join('/')
      const sites = inspect(file, readFileSync(path, 'utf8'))
      if (sites.length) actual[file] = sites
    }
  }
  return actual
}

describe('realtime push sites', () => {
  it('counts duplicates, computed names, aliases, room joins and callback registrations without counting prose or array separators', () => {
    expect(inspect('new.ts', `
      function publish() {
        // ws.sendTo(user, 'ignored', {})
        const text = "socket.join(room)"
        const { sendTo: send } = ws
        send(user, 'ping', {})
        ws['sendTo'](user, 'ping', {}, organizationId)
        const post = ws.broadcastTo
        post(room, 'pong', {}, undefined, ...organization)
        let bound
        bound = ws.broadcastTo.bind(ws)
        bound(room, 'pong', {})
        setAnotherDelivery(ws.sendTo)
        s.join(room)
        s.join('fixed:room')
        socket.to(room).emit('done')
        setTaskCountsBroadcaster(forward)
        names.join(', ')
      }
    `)).toEqual([
      ['publish', 'sendTo', 'ping', 'user'],
      ['publish', 'sendTo', 'ping', 'user', 'organizationId'],
      ['publish', 'broadcastTo', 'pong', 'room', 'undefined, ...organization'],
      ['publish', 'broadcastTo', 'pong', 'room'],
      ['publish', 'setAnotherDelivery', 'delegate', 'ws.sendTo'],
      ['publish', 'join', 'join', 's.join(room)'],
      ['publish', 'join', 'join', "s.join('fixed:room')"],
      ['publish', 'emit', 'done', 'socket.to(room)'],
      ['publish', 'setTaskCountsBroadcaster', 'delegate', 'forward'],
    ])
  })

  it('matches every reviewed event, destination and enclosing function in both directions', () => {
    const expected: Record<string, Site[]> = {}
    for (const [file, rows] of Object.entries(reviewed)) {
      expected[file] = rows.map(([owner, method, event, recipient, organization, ...handed]) => {
        const site = [file, owner, method, event, recipient, organization, ...handed]
        expect(site.every(field => field.trim()), site.join(' ')).toBe(true)
        return [owner, method, event, recipient, ...handed]
      })
    }
    expect(census()).toEqual(expected)
  }, 120_000)

  it('requires an organization from every push that can reach the room of one person', () => {
    const sites = inspect('new.ts', `
      function publish() {
        ws.sendTo(user, 'content', {})
        ws.broadcastTo(buildAuthenticatedUserRoom(user), 'content', {}, undefined)
        ws.broadcastTo(room, 'content', {}, organizationId)
        ws.broadcastTo(buildCommentSheetRoom(scope), 'content', {})
      }
    `)
    expect(sites.map(lacksOrganization)).toEqual([true, true, false, false])
    for (const [file, rows] of Object.entries(reviewed)) {
      for (const [owner, method, event, recipient, organization, ...handed] of rows) {
        if (organization === compatibility || organization === legacy) continue
        expect(lacksOrganization([owner, method, event, recipient, ...handed]), [file, owner, method, event].join(' ')).toBe(false)
      }
    }
  })
})
