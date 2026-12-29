import { contextBridge, ipcRenderer, IpcRendererEvent } from 'electron';
import type { TrackedDirectory, AccountsSnapshot, AgentsFlowApi, Conversation, GuardSnapshot, KeeperSnapshot, OpenFileNavPayload, OpenConversationNavPayload, PinnedDivider, PinnedItemRef, PinnedTodo, RemoteHostStatus, RotationStatus, SpawnRequest, WorktreeInfo } from '../shared/types';
import { ROUTINES_IPC, type RoutinesSnapshot } from '../shared/routines';
import { NOTIFICATIONS_IPC, type NotificationsSnapshot } from '../shared/notifications';
import { SERVICES_IPC, type ServicesSnapshot } from '../shared/services';
import { HOOKGUARDS_IPC, type HookGuardsSnapshot } from '../shared/hookguards';
import { makeMobileApi } from './mobile/preload-api';
import { makeRendererPerfApi } from './perf-preload';

const rendererPerf = makeRendererPerfApi(ipcRenderer, process);
rendererPerf.startHeapPings();

const api: AgentsFlowApi = {
  mobile: makeMobileApi(ipcRenderer),
  codexSnapshot: (id, older) => ipcRenderer.invoke('codex:snapshot', id, older),
  codexSend: (id, prompt, images) => ipcRenderer.invoke('codex:send', id, prompt, images),
  codexReply: (id, requestId, reply) => ipcRenderer.invoke('codex:reply', id, requestId, reply),
  onCodexUpdated: (cb) => {
    const listener = (_e: IpcRendererEvent, snapshot: import('../shared/codex').CodexSnapshot) => cb(snapshot);
    ipcRenderer.on('codex:updated', listener);
    return () => ipcRenderer.removeListener('codex:updated', listener);
  },
  listDirectories: () => ipcRenderer.invoke('dirs:list'),
  addDirectory: () => ipcRenderer.invoke('dirs:add'),
  removeDirectory: (id) => ipcRenderer.invoke('dirs:remove', id),

  listSlashCommands: (dirPath, directoryId) => ipcRenderer.invoke('skills:list', dirPath, directoryId),

  probeRemoteDirectory: (req) => ipcRenderer.invoke('dirs:probeRemote', req),
  addRemoteDirectory: (req) => ipcRenderer.invoke('dirs:addRemote', req),
  listRemoteHosts: () => ipcRenderer.invoke('remote:hosts'),
  reconnectRemoteHost: (hostKey) => ipcRenderer.invoke('remote:reconnect', hostKey),
  onDirectoriesUpdated: (cb) => {
    const listener = (_e: IpcRendererEvent, dirs: TrackedDirectory[]) => cb(dirs);
    ipcRenderer.on('dirs:updated', listener);
    return () => ipcRenderer.removeListener('dirs:updated', listener);
  },
  onRemoteHostsUpdated: (cb) => {
    const listener = (_e: IpcRendererEvent, hosts: RemoteHostStatus[]) => cb(hosts);
    ipcRenderer.on('remote:hostsUpdated', listener);
    return () => ipcRenderer.removeListener('remote:hostsUpdated', listener);
  },

  getMcpServerInfo: () => ipcRenderer.invoke('mcp:info'),
  getBridgeHealth: () => ipcRenderer.invoke('bridge:health'),
  getUsage: (force?: boolean) => ipcRenderer.invoke('usage:get', force),
  getPerfSnapshot: () => ipcRenderer.invoke('perf:snapshot'),
  getPerfHistory: () => ipcRenderer.invoke('perf:history'),
  savePerfReport: (rangeMin: number) => ipcRenderer.invoke('perf:report', rangeMin),
  reportChatOpen: (report) => rendererPerf.reportChatOpen(report),
  reportRendererStall: (report) => rendererPerf.reportRendererStall(report),

  getCodexAccount: (force) => ipcRenderer.invoke('codex:account', force),
  listAccounts: () => ipcRenderer.invoke('accounts:list'),
  addAccount: (email, label) => ipcRenderer.invoke('accounts:add', email, label),
  probeAccount: (pendingId) => ipcRenderer.invoke('accounts:probe', pendingId),
  cancelAddAccount: (pendingId) => ipcRenderer.invoke('accounts:cancelAdd', pendingId),
  removeAccount: (id) => ipcRenderer.invoke('accounts:remove', id),
  switchAccount: (id) => ipcRenderer.invoke('accounts:switch', id),
  repairAccounts: () => ipcRenderer.invoke('accounts:repair'),
  getAccountUsage: (id, force?: boolean) => ipcRenderer.invoke('accounts:usage', id, force),
  mintAccountToken: (id) => ipcRenderer.invoke('accounts:mintToken', id),
  cancelMintAccountToken: (id) => ipcRenderer.invoke('accounts:cancelMintToken', id),
  onAccountsUpdated: (cb) => {
    const listener = (_e: IpcRendererEvent, snapshot: AccountsSnapshot) => cb(snapshot);
    ipcRenderer.on('accounts:updated', listener);
    return () => ipcRenderer.removeListener('accounts:updated', listener);
  },

  addCodexAccount: (label) => ipcRenderer.invoke('codexAccounts:add', label),
  probeCodexAccount: (pendingId) => ipcRenderer.invoke('codexAccounts:probe', pendingId),
  cancelAddCodexAccount: (pendingId) => ipcRenderer.invoke('codexAccounts:cancelAdd', pendingId),
  removeCodexAccount: (id) => ipcRenderer.invoke('codexAccounts:remove', id),
  switchCodexAccount: (id) => ipcRenderer.invoke('codexAccounts:switch', id),
  saveCurrentCodexLogin: (label) => ipcRenderer.invoke('codexAccounts:saveCurrent', label),
  listCodexModels: () => ipcRenderer.invoke('codex:models'),

  getRotationPolicy: () => ipcRenderer.invoke('rotation:get'),
  setRotationPolicy: (policy) => ipcRenderer.invoke('rotation:set', policy),
  onRotationStatus: (cb) => {
    const listener = (_e: IpcRendererEvent, status: RotationStatus) => cb(status);
    ipcRenderer.on('rotation:status', listener);
    return () => ipcRenderer.removeListener('rotation:status', listener);
  },

  listConversations: () => ipcRenderer.invoke('convs:list'),
  spawnAgent: (req: SpawnRequest) => ipcRenderer.invoke('convs:spawn', req),
  forkConversation: (conversationId) => ipcRenderer.invoke('convs:fork', conversationId),
  forkConversationTo: (conversationId, provider, model) => ipcRenderer.invoke('convs:forkTo', conversationId, provider, model),
  updateConversationTitle: (id, title) =>
    ipcRenderer.invoke('convs:updateTitle', id, title),
  setConversationPinned: (id, pinned) => ipcRenderer.invoke('convs:setPinned', id, pinned),
  stopAgent: (id) => ipcRenderer.invoke('convs:stop', id),
  removeAgent: (id) => ipcRenderer.invoke('convs:remove', id),
  removeDirectoryWithHistory: (id) => ipcRenderer.invoke('dirs:removeWithHistory', id),

  attachTerminal: (conversationId, cols, rows) =>
    ipcRenderer.invoke('term:attach', conversationId, cols, rows),
  attachShellTerminal: (shellId, cwd, cols, rows) =>
    ipcRenderer.invoke('term:attachShell', shellId, cwd, cols, rows),
  killShell: (shellId) => ipcRenderer.invoke('term:killShell', shellId),
  writeTerminal: (channelId, data) => ipcRenderer.invoke('term:write', channelId, data),
  pasteIntoRemoteChat: (conversationId, channelId, key) => ipcRenderer.invoke('term:pasteRemote', conversationId, channelId, key),
  resizeTerminal: (channelId, cols, rows) => ipcRenderer.invoke('term:resize', channelId, cols, rows),
  detachTerminal: (channelId) => ipcRenderer.invoke('term:detach', channelId),

  onTerminalData: (cb) => {
    const listener = (_e: IpcRendererEvent, channelId: string, data: string) => cb(channelId, data);
    ipcRenderer.on('terminal:data', listener);
    return () => ipcRenderer.removeListener('terminal:data', listener);
  },
  onTerminalExit: (cb) => {
    const listener = (_e: IpcRendererEvent, channelId: string, reason?: string) => cb(channelId, reason);
    ipcRenderer.on('terminal:exit', listener);
    return () => ipcRenderer.removeListener('terminal:exit', listener);
  },
  onConversationsUpdated: (cb) => {
    const listener = (_e: IpcRendererEvent, conversations: Conversation[]) => cb(conversations);
    ipcRenderer.on('conversations:updated', listener);
    return () => ipcRenderer.removeListener('conversations:updated', listener);
  },
  // Field-level changes to a handful of rows, rather than the whole ~2.9 MB
  // history on every daemon heartbeat. See schedulePush in poller.ts.
  onConversationsPatched: (cb) => {
    const listener = (_e: IpcRendererEvent, changed: Conversation[]) => cb(changed);
    ipcRenderer.on('conversations:patched', listener);
    return () => ipcRenderer.removeListener('conversations:patched', listener);
  },
  // Run contracts, the Keeper and the memory guard (electron/keeper, electron/guard).
  setConversationContract: (id, contract) => ipcRenderer.invoke('convs:setContract', id, contract),
  getAutoApprove: () => ipcRenderer.invoke('autoApprove:get'),
  setAutoApprove: (on) => ipcRenderer.invoke('autoApprove:set', on),
  getKeepAwake: () => ipcRenderer.invoke('keepAwake:get'),
  setKeepAwake: (on) => ipcRenderer.invoke('keepAwake:set', on),
  getKeeperSnapshot: () => ipcRenderer.invoke('keeper:snapshot'),
  onKeeperUpdated: (cb) => {
    const listener = (_e: IpcRendererEvent, snapshot: KeeperSnapshot) => cb(snapshot);
    ipcRenderer.on('keeper:updated', listener);
    return () => ipcRenderer.removeListener('keeper:updated', listener);
  },
  getGuardSnapshot: () => ipcRenderer.invoke('guard:snapshot'),
  setGuardPins: (patch) => ipcRenderer.invoke('guard:setPins', patch),
  onGuardUpdated: (cb) => {
    const listener = (_e: IpcRendererEvent, snapshot: GuardSnapshot) => cb(snapshot);
    ipcRenderer.on('guard:updated', listener);
    return () => ipcRenderer.removeListener('guard:updated', listener);
  },
  // Sleeping services (electron/services).
  getServicesSnapshot: () => ipcRenderer.invoke(SERVICES_IPC.snapshot),
  wakeService: (id) => ipcRenderer.invoke(SERVICES_IPC.wake, id),
  sleepService: (id) => ipcRenderer.invoke(SERVICES_IPC.sleep, id),
  setServicePin: (id, pinned) => ipcRenderer.invoke(SERVICES_IPC.setPin, id, pinned),
  setServiceIdle: (id, idleMinutes) => ipcRenderer.invoke(SERVICES_IPC.setIdle, id, idleMinutes),
  setServiceManaged: (id, managed) => ipcRenderer.invoke(SERVICES_IPC.setManaged, id, managed),
  setServicesMode: (mode) => ipcRenderer.invoke(SERVICES_IPC.setMode, mode),
  rediscoverServices: () => ipcRenderer.invoke(SERVICES_IPC.rediscover),
  onServicesUpdated: (cb) => {
    const listener = (_e: IpcRendererEvent, snapshot: ServicesSnapshot) => cb(snapshot);
    ipcRenderer.on(SERVICES_IPC.updated, listener);
    return () => ipcRenderer.removeListener(SERVICES_IPC.updated, listener);
  },
  getHookGuardsSnapshot: () => ipcRenderer.invoke(HOOKGUARDS_IPC.snapshot),
  recheckHookGuards: () => ipcRenderer.invoke(HOOKGUARDS_IPC.recheck),
  onHookGuardsUpdated: (cb) => {
    const listener = (_e: IpcRendererEvent, s: HookGuardsSnapshot) => cb(s);
    ipcRenderer.on(HOOKGUARDS_IPC.updated, listener);
    return () => ipcRenderer.removeListener(HOOKGUARDS_IPC.updated, listener);
  },
  onOpenFile: (cb) => {
    const listener = (_e: IpcRendererEvent, payload: OpenFileNavPayload) => cb(payload);
    ipcRenderer.on('navigate:openFile', listener);
    return () => ipcRenderer.removeListener('navigate:openFile', listener);
  },
  onOpenConversation: (cb) => {
    const listener = (_e: IpcRendererEvent, payload: OpenConversationNavPayload) => cb(payload);
    ipcRenderer.on('navigate:openConversation', listener);
    return () => ipcRenderer.removeListener('navigate:openConversation', listener);
  },

  listDividers: () => ipcRenderer.invoke('dividers:list'),
  addDivider: (afterRef) => ipcRenderer.invoke('dividers:add', afterRef),
  renameDivider: (id, title) => ipcRenderer.invoke('dividers:rename', id, title),
  removeDivider: (id) => ipcRenderer.invoke('dividers:remove', id),
  listPinnedOrder: () => ipcRenderer.invoke('pinned:list'),
  reorderPinned: (orderedRefs) => ipcRenderer.invoke('pinned:reorder', orderedRefs),
  onDividersUpdated: (cb) => {
    const listener = (_e: IpcRendererEvent, dividers: PinnedDivider[]) => cb(dividers);
    ipcRenderer.on('dividers:updated', listener);
    return () => ipcRenderer.removeListener('dividers:updated', listener);
  },
  onPinnedOrderUpdated: (cb) => {
    const listener = (_e: IpcRendererEvent, order: PinnedItemRef[]) => cb(order);
    ipcRenderer.on('pinnedOrder:updated', listener);
    return () => ipcRenderer.removeListener('pinnedOrder:updated', listener);
  },

  listTodos: () => ipcRenderer.invoke('todos:list'),
  addTodo: (directoryId, afterRef, conversationId) => ipcRenderer.invoke('todos:add', directoryId, afterRef, conversationId),
  updateTodoText: (id, text) => ipcRenderer.invoke('todos:updateText', id, text),
  setTodoDone: (id, done) => ipcRenderer.invoke('todos:setDone', id, done),
  removeTodo: (id) => ipcRenderer.invoke('todos:remove', id),
  onTodosUpdated: (cb) => {
    const listener = (_e: IpcRendererEvent, todos: PinnedTodo[]) => cb(todos);
    ipcRenderer.on('todos:updated', listener);
    return () => ipcRenderer.removeListener('todos:updated', listener);
  },

  listRoutines: () => ipcRenderer.invoke(ROUTINES_IPC.list),
  createRoutine: (input) => ipcRenderer.invoke(ROUTINES_IPC.create, input),
  updateRoutine: (id, patch) => ipcRenderer.invoke(ROUTINES_IPC.update, id, patch),
  removeRoutine: (id) => ipcRenderer.invoke(ROUTINES_IPC.remove, id),
  runRoutineNow: (id) => ipcRenderer.invoke(ROUTINES_IPC.runNow, id),
  markRoutineRunDone: (runId) => ipcRenderer.invoke(ROUTINES_IPC.markRunDone, runId),
  onRoutinesUpdated: (cb) => {
    const listener = (_e: IpcRendererEvent, snapshot: RoutinesSnapshot) => cb(snapshot);
    ipcRenderer.on(ROUTINES_IPC.updated, listener);
    return () => ipcRenderer.removeListener(ROUTINES_IPC.updated, listener);
  },

  listNotifications: () => ipcRenderer.invoke(NOTIFICATIONS_IPC.list),   // 'notifications:list'
  markNotificationRead: (id) => ipcRenderer.invoke(NOTIFICATIONS_IPC.markRead, id),   // 'notifications:markRead'
  dismissNotification: (id) => ipcRenderer.invoke(NOTIFICATIONS_IPC.dismiss, id),   // 'notifications:dismiss'
  openNotificationFile: (id, filePath) => ipcRenderer.invoke(NOTIFICATIONS_IPC.openFile, id, filePath),   // 'notifications:openFile'
  onNotificationsUpdated: (cb) => {
    const listener = (_e: IpcRendererEvent, snapshot: NotificationsSnapshot) => cb(snapshot);
    ipcRenderer.on(NOTIFICATIONS_IPC.updated, listener);   // 'notifications:updated'
    return () => ipcRenderer.removeListener(NOTIFICATIONS_IPC.updated, listener);
  },
  onNotificationOpen: (cb) => {
    const listener = (_e: IpcRendererEvent, payload: { id: string }) => cb(payload);
    ipcRenderer.on(NOTIFICATIONS_IPC.open, listener);   // 'notifications:open'
    return () => ipcRenderer.removeListener(NOTIFICATIONS_IPC.open, listener);
  },

  gitStatus: (dirPath) => ipcRenderer.invoke('git:status', dirPath),
  listWorktrees: (dirPath, refBranch) => ipcRenderer.invoke('git:worktrees', dirPath, refBranch),
  onWorktreesUpdated: (cb) => {
    const listener = (_e: IpcRendererEvent, dirPath: string, refBranch: string | undefined, rows: WorktreeInfo[]) => cb(dirPath, refBranch, rows);
    ipcRenderer.on('git:worktreesUpdated', listener);
    return () => ipcRenderer.removeListener('git:worktreesUpdated', listener);
  },
  listBranches: (dirPath) => ipcRenderer.invoke('git:branches', dirPath),
  removeWorktree: (repoDir, worktreePath, force) =>
    ipcRenderer.invoke('git:removeWorktree', repoDir, worktreePath, force),
  listFiles: (dirPath) => ipcRenderer.invoke('files:list', dirPath),

  notesRoot: (dirPath) => ipcRenderer.invoke('notes:root', dirPath),
  globalNotesRoot: () => ipcRenderer.invoke('notes:globalRoot'),
  listNotes: (root) => ipcRenderer.invoke('notes:list', root),
  searchFiles: (dirPath, query, opts) => ipcRenderer.invoke('files:search', dirPath, query, opts),

  watchFiles: (dirPath) => ipcRenderer.invoke('files:watch', dirPath),
  unwatchFiles: (dirPath) => ipcRenderer.invoke('files:unwatch', dirPath),
  onFilesUpdated: (cb) => {
    const listener = (_e: IpcRendererEvent, dirPath: string) => cb(dirPath);
    ipcRenderer.on('files:updated', listener);
    return () => ipcRenderer.removeListener('files:updated', listener);
  },
  saveImageFromPaste: (dataBase64, mimeType) =>
    ipcRenderer.invoke('images:saveFromPaste', dataBase64, mimeType),
  saveImageToDir: (targetDir, dataBase64, mimeType) =>
    ipcRenderer.invoke('images:saveToDir', targetDir, dataBase64, mimeType),
  readTextFile: (filePath) => ipcRenderer.invoke('files:readText', filePath),
  writeTextFile: (filePath, content) => ipcRenderer.invoke('files:writeText', filePath, content),
  readBinaryFile: (filePath) => ipcRenderer.invoke('files:readBinary', filePath),
  createFile: (filePath) => ipcRenderer.invoke('files:create', filePath),
  renamePath: (oldPath, newPath) => ipcRenderer.invoke('files:rename', oldPath, newPath),
  removePath: (targetPath) => ipcRenderer.invoke('files:remove', targetPath),

  copyImageToClipboard: (filePath) => ipcRenderer.invoke('clipboard:copyImage', filePath),
  copyImageDataToClipboard: (dataBase64) => ipcRenderer.invoke('clipboard:copyImageData', dataBase64),
  copyTextToClipboard: (text) => ipcRenderer.invoke('clipboard:writeText', text),
  revealInFinder: (targetPath) => ipcRenderer.invoke('files:revealInFinder', targetPath),
  openFileLink: (link, onRemoteHost) => ipcRenderer.invoke('files:openLink', link, onRemoteHost),
  probePath: (baseDir, token) => ipcRenderer.invoke('files:probePath', baseDir, token),
  startFileDrag: (filePath) => ipcRenderer.invoke('files:startDrag', filePath),
};

contextBridge.exposeInMainWorld('agentsflow', api);
