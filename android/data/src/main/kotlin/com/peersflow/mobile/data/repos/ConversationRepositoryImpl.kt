package com.peersflow.mobile.data.repos

import com.peersflow.mobile.data.db.DataDaos
import com.peersflow.mobile.data.db.KvEntity
import com.peersflow.mobile.data.db.Mappers
import com.peersflow.mobile.data.db.PeersFlowDb
import com.peersflow.mobile.data.logic.Deliveries
import com.peersflow.mobile.data.logic.InFlight
import com.peersflow.mobile.data.logic.MessageOrder
import com.peersflow.mobile.data.logic.PageState
import com.peersflow.mobile.data.logic.Paging
import com.peersflow.mobile.data.logic.SendRequest
import com.peersflow.mobile.data.logic.SummaryReducer
import com.peersflow.mobile.wire.AnswerRequest
import com.peersflow.mobile.wire.ApiClient
import com.peersflow.mobile.wire.ApiResult
import com.peersflow.mobile.wire.ConnectionState
import com.peersflow.mobile.wire.ConversationDetail
import com.peersflow.mobile.wire.ConversationRepository
import com.peersflow.mobile.wire.ConversationSummary
import com.peersflow.mobile.wire.Delivery
import com.peersflow.mobile.wire.DeliveryStage
import com.peersflow.mobile.wire.EventStream
import com.peersflow.mobile.wire.ForkRequest
import com.peersflow.mobile.wire.ForkResult
import com.peersflow.mobile.wire.MessageEntry
import com.peersflow.mobile.wire.MessageKinds
import com.peersflow.mobile.wire.MessagesPage
import com.peersflow.mobile.wire.Outbox
import com.peersflow.mobile.wire.OutboxItem
import com.peersflow.mobile.wire.OutboxKind
import com.peersflow.mobile.wire.PeerSummary
import com.peersflow.mobile.wire.ImageAttachment
import com.peersflow.mobile.wire.ReplyRequest
import com.peersflow.mobile.wire.ReplyResponse
import com.peersflow.mobile.wire.SendResult
import com.peersflow.mobile.wire.ServerEvent
import com.peersflow.mobile.wire.ServerFeatures
import com.peersflow.mobile.wire.ServerStatusRepository
import com.peersflow.mobile.wire.SessionStore
import com.peersflow.mobile.wire.SpawnConversationRequest
import com.peersflow.mobile.wire.WireJson
import com.peersflow.mobile.wire.ModelCatalog
import com.peersflow.mobile.wire.ModelOption
import com.peersflow.mobile.wire.ModelsResponse
import com.peersflow.mobile.wire.SkillSummary
import com.peersflow.mobile.wire.SkillsResponse
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.Json
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import kotlin.coroutines.cancellation.CancellationException

/**
 * The local DB is the source of truth for every Flow, so offline the UI shows the last-known state.
 * Live events and REST answers only ever write to the DB.
 *
 * Feed events are NOT handled here: [OutcomesRepositoryImpl] collects `events.events` itself for `Feed`.
 *
 * Two constructors: the Room one (what the app calls) and one over [DataDaos], which JVM tests use with
 * in-memory DAO implementations.
 */
class ConversationRepositoryImpl(
    private val daos: DataDaos,
    private val api: ApiClient,
    private val events: EventStream,
    @Suppress("unused") private val session: SessionStore,
    private val outbox: Outbox,
    private val status: ServerStatusRepository,
    private val scope: CoroutineScope,
    private val json: Json = WireJson,
    private val clock: () -> Long = System::currentTimeMillis,
    private val newId: () -> String = { UUID.randomUUID().toString() },
) : ConversationRepository {

    // Strictly increasing queue stamps: two messages sent in the same millisecond keep the order they were typed in.
    private var lastStamp = 0L
    @Synchronized private fun nextStamp(): Long { val t = maxOf(clock(), lastStamp + 1); lastStamp = t; return t }

    constructor(
        db: PeersFlowDb, api: ApiClient, events: EventStream, session: SessionStore, outbox: Outbox,
        status: ServerStatusRepository, scope: CoroutineScope, json: Json = WireJson,
    ) : this(db.daos(), api, events, session, outbox, status, scope, json)

    private val _lastSpawnedId = MutableStateFlow<String?>(null)

    /** Conversation id of the most recent successful [startChat], for navigation. */
    val lastSpawnedId: StateFlow<String?> = _lastSpawnedId.asStateFlow()

    private var collector: Job? = null

    // ---- the desktop pinned list (cached in kv so it shows offline) ----
    private val pinned = kotlinx.coroutines.flow.MutableStateFlow<com.peersflow.mobile.wire.PinnedListResponse?>(null)
    private var pinnedJob: kotlinx.coroutines.Job? = null
    override fun pinnedList(): Flow<com.peersflow.mobile.wire.PinnedListResponse?> = pinned
    // Picks up a speech key set on the Mac after pairing, without re-pairing.
    private suspend fun syncVoiceKey() {
        val key = (api.voiceKey() as? ApiResult.Ok)?.value?.takeIf { it.isNotBlank() } ?: return
        val s = session.session.value ?: return
        if (s.sttKey != key) session.save(s.copy(sttKey = key))
    }

    private fun refreshPinnedSoon() {
        pinnedJob?.cancel()
        pinnedJob = scope.launch {
            kotlinx.coroutines.delay(300)   // coalesce event bursts
            val r = api.pinned() as? ApiResult.Ok ?: return@launch
            pinned.value = r.value
            runCatching { daos.kv.put(com.peersflow.mobile.data.db.KvEntity("pinned", json.encodeToString(com.peersflow.mobile.wire.PinnedListResponse.serializer(), r.value))) }
        }
    }

    /** Starts applying live events to the DB. Idempotent; call once (WP-30). */
    @Synchronized
    fun start() {
        if (collector != null) return
        scope.launch {
            if (pinned.value == null) runCatching {
                daos.kv.get("pinned")?.let { pinned.value = json.decodeFromString(com.peersflow.mobile.wire.PinnedListResponse.serializer(), it) }
            }
        }
        collector = scope.launch {
            events.events.collect { e -> runCatching { apply(e) } }
        }
    }

    private suspend fun apply(e: ServerEvent) {
        when (e) {
            is ServerEvent.ConversationsUpdated -> storeSummaries(e.summaries)
            is ServerEvent.ConversationUpdated -> storeSummary(e.summary)
            is ServerEvent.ConversationDetailEvent -> storeDetail(e.detail)
            is ServerEvent.MessagesAppended -> {
                storeMessages(e.conversationId, e.entries)
                storeEnd(e.conversationId, e.end)
            }
            is ServerEvent.SendProgress -> change { Deliveries.progress(it, e, clock()) }
            is ServerEvent.Welcome -> {
                catchUp()   // before anything the new connection pushes is stored
                scope.launch { refresh() }
            }
            else -> Unit
        }
        when (e) {
            is ServerEvent.Welcome -> { refreshPinnedSoon(); scope.launch { syncVoiceKey() } }
            is ServerEvent.ConversationsUpdated, is ServerEvent.ConversationUpdated -> refreshPinnedSoon()
            is ServerEvent.Unknown -> if (e.type == "pinned.updated") refreshPinnedSoon()
            else -> Unit
        }
    }

    // ---- reads (DB) ----

    override fun peers(): Flow<List<PeerSummary>> =
        daos.peers.observeAll().map { rows -> rows.mapNotNull { Mappers.peer(it, json) } }

    override fun summaries(): Flow<List<ConversationSummary>> =
        daos.conversations.observeAll().map { rows -> SummaryReducer.sort(rows.mapNotNull { Mappers.conversation(it, json) }) }

    override fun detail(id: String): Flow<ConversationDetail?> =
        daos.details.observe(id).map { row -> row?.let { Mappers.detail(it, json) } }

    override fun messages(id: String): Flow<List<MessageEntry>> =
        daos.messages.observe(id).map { rows -> rows.mapNotNull { Mappers.message(it, json) } }

    // ---- REST -> DB ----

    override suspend fun refresh(): Boolean {
        val peers = api.peers() as? ApiResult.Ok ?: return false
        val convs = api.conversations() as? ApiResult.Ok ?: return false
        daos.peers.replaceAll(peers.value.map { Mappers.peer(it, json) })
        storeSummaries(convs.value)
        refreshPinnedSoon()
        return true
    }

    /** Chats a screen shows right now. */
    private val openIds: MutableSet<String> = ConcurrentHashMap.newKeySet()

    override fun open(id: String) {
        brokenOff(id)
        openIds += id
        events.subscribe(setOf(id))
        scope.launch {
            (api.conversation(id) as? ApiResult.Ok)?.let { storeDetail(it.value) }
            if (!fillHole(id, reopened = true)) fillHoleSoon(id)
        }
    }

    override fun close(id: String) {
        openIds -= id
        brokenOff(id)
        events.unsubscribe(setOf(id))
    }

    // ---- catching up: whatever the live feed missed while the phone was away ----
    //
    // Entries written during a drop leave a hole between what is stored and what the feed brings next. The newest ids
    // from before the drop are kept as the hole's lower edge (in kv, so it outlives the app) until pages fetched from
    // the newest one back reach it.

    /** Goes up whenever the feed of a chat may have missed something. */
    private val epochs = ConcurrentHashMap<String, Int>()
    /** The epoch a chat's stored entries are known to be complete for; any other epoch = there may be a hole. */
    private val wholeSince = ConcurrentHashMap<String, Int>()
    private val chatLocks = ConcurrentHashMap<String, Mutex>()
    private val filling = HashSet<String>()                     // guarded by itself
    private val lastFill = ConcurrentHashMap<String, Long>()

    private fun epoch(id: String) = epochs[id] ?: 0
    private fun brokenOff(id: String) { epochs.merge(id, 1, Int::plus) }
    private fun chatLock(id: String) = chatLocks.getOrPut(id) { Mutex() }

    /** The feed was away, or may have been: call on every welcome and when the app comes to the foreground. */
    fun catchUp() {
        for (id in openIds) {
            brokenOff(id)
            fillHoleSoon(id)
        }
    }

    /** One loop per chat: a flapping socket only moves the epoch, and the loop goes at most once per [FILL_EVERY_MS]. */
    private fun fillHoleSoon(id: String) {
        synchronized(filling) { if (!filling.add(id)) return }
        scope.launch {
            var triesLeft = FILL_TRIES
            while (true) {
                val since = clock() - (lastFill[id] ?: Long.MIN_VALUE / 2)
                delay((FILL_EVERY_MS - since).coerceIn(FILL_AFTER_MS, FILL_EVERY_MS))
                lastFill[id] = clock()
                val from = epoch(id)
                val done = id !in openIds || !online() || try {   // offline: the next welcome asks again
                    fillHole(id, reopened = false)
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    false
                }
                synchronized(filling) {
                    if (epoch(id) != from) triesLeft = FILL_TRIES
                    else if (done || --triesLeft == 0) { filling.remove(id); return@launch }
                }
            }
        }
    }

    /**
     * Brings the newest page, and shows it at once. If it does not reach the hole's lower edge:
     * - [reopened]: the cached entries below it are dropped in the same step, one request in all;
     * - a chat that stayed open, where the user may be reading further up: the pages below follow, each stored as it
     *   comes. Edge not reached within [FILL_PAGES] pages or [WALK_MS]: only then is what lies below the hole dropped.
     * So a gap shows at most while the walk runs, and "Load earlier" goes on without one. False = no answer at all.
     */
    private suspend fun fillHole(id: String, reopened: Boolean): Boolean = chatLock(id).withLock {
        val from = epoch(id)
        if (wholeSince[id] == from) return true
        val edge = storing.withLock { holeEdge(id) }
        val before = pageState(id)
        var oldest = (api.messages(id, null, PAGE) as? ApiResult.Ok)?.value ?: return false
        val newestIds = oldest.entries.takeLast(EDGE_IDS).map { it.id }
        // Nothing although something is stored: the Mac does not find the transcript right now.
        if (oldest.entries.isEmpty() && edge.isNotEmpty()) return true
        var window = oldest.entries
        var pages = 1
        // The start of the transcript counts as reached too: there is nothing left to fetch, so nothing is missing.
        fun closed() = edge.isEmpty() || !oldest.hasMore || window.any { it.id in edge }
        suspend fun show(dropBelow: Boolean) = storing.withLock {
            store(id, window, dropBelow)
            storePaging(id, PageState(oldest.cursor, oldest.hasMore))
        }

        storing.withLock { storeEnd(id, oldest.end) }
        show(dropBelow = reopened && !closed())
        if (!reopened && !closed()) {
            withTimeoutOrNull(WALK_MS) {
                while (!closed() && pages < FILL_PAGES) {
                    val page = (api.messages(id, oldest.cursor, PAGE) as? ApiResult.Ok)?.value
                    if (page == null) {
                        delay(WALK_RETRY_MS)
                        continue
                    }
                    withContext(NonCancellable) {   // window, paging and store move together
                        oldest = page
                        window = (page.entries + window).distinctBy { it.id }
                        pages++
                        show(dropBelow = false)
                    }
                }
            }
            if (!closed()) show(dropBelow = true)
        }
        storing.withLock {
            // What "Load earlier" already brought stays loaded, except on opening, where the stored cursor may be stale.
            val met = window.any { it.id in edge }
            if (!reopened && met && before?.cursor != null && before.cursor <= oldest.cursor) storePaging(id, before)
            if (epoch(id) == from) {
                daos.kv.delete(edgeKey(id))
                wholeSince[id] = from
            } else if (newestIds.isNotEmpty()) {
                // Dropped again meanwhile: complete up to this newest page, so the next hole starts there.
                daos.kv.put(KvEntity(edgeKey(id), newestIds.joinToString("\n")))
            }
        }
        true
    }

    private fun edgeKey(id: String) = "messagesEdge:$id"

    /** The newest ids stored before the feed broke off; noted on first use. Call holding [storing], before storing anything. */
    private suspend fun holeEdge(id: String): Set<String> {
        if (wholeSince[id] == epoch(id)) return emptySet()
        daos.kv.get(edgeKey(id))?.let { return it.split('\n').toSet() }
        val newest = stored(id).takeLast(EDGE_IDS).map { it.id }
        if (newest.isNotEmpty()) daos.kv.put(KvEntity(edgeKey(id), newest.joinToString("\n")))
        return newest.toSet()
    }

    override suspend fun loadOlder(id: String): Boolean = chatLock(id).withLock {
        val state = pageState(id)
        val before = Paging.nextBefore(state ?: PageState(null, true))
        val page = when {
            state == null -> api.messages(id, null, PAGE)     // never opened: load the newest page first
            before == null -> return false
            else -> api.messages(id, before, PAGE)
        }
        val ok = page as? ApiResult.Ok ?: return false
        storePage(id, ok.value, isNewest = state == null)
        ok.value.hasMore
    }

    // ---- writes ----

    override suspend fun send(id: String, text: String, source: String, images: List<ImageAttachment>): SendResult =
        push(replyRequest(id, text, source, images, newId()), tracked = false)

    override suspend fun send(id: String, text: String, source: String, images: List<ImageAttachment>, clientId: String): SendResult =
        deliver(replyRequest(id, text, source, images, clientId))

    private fun replyRequest(id: String, text: String, source: String, images: List<ImageAttachment>, clientId: String) =
        SendRequest(OutboxItem(clientId, OutboxKind.REPLY, id, null, text, source, createdAt = nextStamp()), images = images)

    override suspend fun answer(id: String, questionId: String?, text: String, source: String): SendResult {
        val clientId = newId()
        // A queued answer loses its questionId (OutboxItem has no field for it); the server treats it as free text.
        val queued = OutboxItem(clientId, OutboxKind.ANSWER, id, null, text, source, createdAt = nextStamp())
        if (!online()) return enqueue(queued)
        return replyResult(api.answer(id, AnswerRequest(questionId, text, source, clientId)), queued)
    }

    override suspend fun stop(id: String): SendResult = action { api.stop(id) }
    // The Mac records the new model on the conversation; action()'s refresh pulls the patched summary.
    override suspend fun setModel(id: String, model: String): SendResult = action { api.setModel(id, model) }
    override suspend fun done(id: String): SendResult = action { api.done(id) }
    override suspend fun reopen(id: String): SendResult = action { api.reopen(id) }

    override suspend fun startChat(peerId: String, prompt: String, kind: String, spokenAt: String?, source: String): SendResult =
        startChat(peerId, prompt, kind, spokenAt, source, null)

    override suspend fun startChat(peerId: String, prompt: String, kind: String, spokenAt: String?, source: String, model: String?): SendResult =
        push(spawnRequest(peerId, prompt, kind, spokenAt, source, model, newId()), tracked = false)

    override suspend fun startChat(peerId: String, prompt: String, kind: String, spokenAt: String?, source: String, model: String?, clientId: String): SendResult =
        deliver(spawnRequest(peerId, prompt, kind, spokenAt, source, model, clientId))

    override suspend fun startChat(peerId: String, prompt: String, kind: String, spokenAt: String?, source: String, model: String?, clientId: String?, images: List<ImageAttachment>): SendResult {
        val r = spawnRequest(peerId, prompt, kind, spokenAt, source, model, clientId ?: newId(), images)
        return if (clientId != null) deliver(r) else push(r, tracked = false)
    }

    override fun deliveryImages(clientId: String): List<ImageAttachment> =
        inFlight.value.firstOrNull { it.delivery.clientId == clientId }?.request?.images.orEmpty()

    // A queued chat loses its model: the outbox table has no column for it (no schema change in this run).
    private fun spawnRequest(peerId: String, prompt: String, kind: String, spokenAt: String?, source: String, model: String?, clientId: String, images: List<ImageAttachment> = emptyList()) = SendRequest(
        OutboxItem(clientId, OutboxKind.SPAWN, null, peerId, prompt, source, chatKind = kind, spokenAt = spokenAt, createdAt = nextStamp()),
        model = model?.takeIf { it.isNotBlank() }, images = images,
    )

    override suspend fun fork(id: String): ForkResult {
        if (!online()) return ForkResult.Failed(OFFLINE)
        return when (val r = api.fork(id, ForkRequest(newId()))) {
            is ApiResult.Ok -> {
                refresh()
                ForkResult.Forked(r.value.conversationId, r.value.title, r.value.reused)
            }
            // "not found" is the server's answer for a route it does not have; an unknown chat has its own words.
            is ApiResult.Err -> ForkResult.Failed(if (r.code == "not_found" && r.message == "not found") FORK_NEEDS_UPDATE else r.message)
        }
    }

    // ---- deliveries: sends of this phone that their chat does not show yet (rules in [Deliveries]) ----

    private val inFlight = MutableStateFlow<List<InFlight>>(emptyList())

    override fun deliveries(): Flow<List<Delivery>> = combine(inFlight, outbox.items, Deliveries::merge).distinctUntilChanged()

    /** Applies [f] atomically, starts the 2-minute timer of whatever it made DELIVERED, and returns the list from before. */
    private fun change(f: (List<InFlight>) -> List<InFlight>): List<InFlight> {
        while (true) {
            val before = inFlight.value
            val after = f(before)
            if (!inFlight.compareAndSet(before, after)) continue
            val timed = before.mapNotNullTo(HashSet()) { d -> d.deliveredAt?.let { d.delivery.clientId to it } }
            for (d in after) {
                val at = d.deliveredAt ?: continue
                if (d.delivery.clientId to at in timed) continue
                scope.launch {
                    delay(Deliveries.KEEP_DELIVERED_MS)
                    change { Deliveries.expire(it, at + Deliveries.KEEP_DELIVERED_MS) }
                }
            }
            return before
        }
    }

    private suspend fun deliver(r: SendRequest): SendResult {
        change { Deliveries.add(it, Deliveries.of(r), r) }
        return pushTracked(r)
    }

    private suspend fun pushTracked(r: SendRequest): SendResult =
        inAppScope(onError = { settle(r.item.id, it) }) { push(r, tracked = true) }

    /** Runs in the app's scope: a screen that is left mid-send must not cancel the call or strand its delivery. */
    private suspend fun inAppScope(onError: (SendResult.Failed) -> Unit = {}, block: suspend () -> SendResult): SendResult = scope.async {
        try {
            block()
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            SendResult.Failed(e.message ?: e.toString()).also(onError)
        }
    }.await()

    override suspend fun retryDelivery(clientId: String): SendResult {
        val held = inFlight.value.firstOrNull { it.delivery.clientId == clientId } ?: return retryQueued(clientId)
        val r = held.request
        if (held.delivery.stage == DeliveryStage.FAILED && (r == null || r.images.size < held.delivery.imageCount)) return SendResult.Failed(PHOTOS_GONE)
        // The stage is read inside the atomic change, so a double tap sends once.
        val was = change { Deliveries.retry(it, clientId) }.firstOrNull { it.delivery.clientId == clientId }
        if (r == null || was?.delivery?.stage != DeliveryStage.FAILED) return SendResult.Duplicate   // already on its way
        return pushTracked(r)
    }

    private suspend fun retryQueued(id: String): SendResult {
        suspend fun item() = outbox.items.first().firstOrNull { it.id == id }
        val stuck = item() ?: return SendResult.Failed(NOT_WAITING)
        if (!stuck.needsDecision) return SendResult.Queued(id)
        return inAppScope {
            outbox.enqueue(stuck.copy(needsDecision = false, lastError = null))
            outbox.flush()
            val left = item()
            when {
                left == null -> SendResult.Sent(null)
                left.needsDecision -> SendResult.Failed(left.lastError ?: "not delivered")
                else -> SendResult.Queued(id)
            }
        }
    }

    override suspend fun dismissDelivery(clientId: String) {
        change { Deliveries.remove(it, clientId) }
        outbox.remove(clientId)
    }

    /** Sends [r] now, or hands it to the outbox. [tracked] = it has a delivery; for the others every `change` is a no-op. */
    private suspend fun push(r: SendRequest, tracked: Boolean): SendResult =
        if (r.item.kind == OutboxKind.SPAWN) pushSpawn(r, tracked) else pushReply(r, tracked)

    private suspend fun pushReply(r: SendRequest, tracked: Boolean): SendResult {
        val item = r.item
        val chat = item.conversationId!!
        val answer = if (online()) api.reply(chat, ReplyRequest(item.text, item.source, item.id, r.images)) else NO_CONNECTION
        val result = if (answer is ApiResult.Err && answer.transport) park(r, tracked) else replyResult(answer, item)
        settle(item.id, result)
        if (answer is ApiResult.Ok && answer.value.ok && answer.value.via == VIA_FORK_START) copyStarted(chat)
        return result
    }

    private suspend fun pushSpawn(r: SendRequest, tracked: Boolean): SendResult {
        val item = r.item
        val req = SpawnConversationRequest(
            peerId = item.peerId!!, prompt = item.text, kind = item.chatKind, model = r.model,
            contract = if (item.chatKind == "voice") "until-done" else null,
            clientId = item.id, spokenAt = item.spokenAt, source = item.source, images = r.images,
        )
        val answer = when {
            !online() -> NO_CONNECTION
            // An older Mac app would start the chat and drop the photos without a word.
            r.images.isNotEmpty() && !takesSpawnImages() -> ApiResult.Err("unsupported", PHOTOS_NEED_UPDATE)
            else -> api.spawn(req)
        }
        val result = when (answer) {
            is ApiResult.Ok -> SendResult.Sent(null, answer.value.conversationId)
            is ApiResult.Err -> if (answer.transport) park(r, tracked) else SendResult.Failed(answer.message, notRunning = tracked && answer.code == "conflict")
        }
        settle(item.id, result)
        if (answer is ApiResult.Ok) {
            val chat = answer.value.conversationId
            _lastSpawnedId.value = chat
            // The chat may have been opened before its id was known here; all of a new chat's messages are new.
            storing.withLock { stored(chat).let { shown -> change { Deliveries.landed(it, chat, shown) } } }
            fetchFirstTurn(chat)
            refresh()
        }
        return result
    }

    /** No answer from the Mac: the message may have landed; the clientId makes the outbox's retry safe. */
    private suspend fun park(r: SendRequest, tracked: Boolean): SendResult = when {
        // Photos are too big for the outbox: they go now or the user retries.
        r.images.isNotEmpty() -> SendResult.Failed(PHOTOS_OFFLINE)
        // Dismissed, or shown by its chat, while the call was out: queueing it now would bring it back.
        tracked && inFlight.value.none { it.delivery.clientId == r.item.id } -> SendResult.Duplicate
        else -> enqueue(r.item)
    }

    /** The HTTP answer decides the delivery's last stage. */
    private fun settle(clientId: String, result: SendResult) {
        change {
            when (result) {
                is SendResult.Sent -> Deliveries.delivered(it, clientId, result.conversationId, clock())
                is SendResult.Duplicate -> Deliveries.delivered(it, clientId, null, clock())
                is SendResult.Queued -> Deliveries.remove(it, clientId)   // shown through the outbox from here on
                is SendResult.Failed -> Deliveries.failed(it, clientId, result.message, result.notRunning)
            }
        }
    }

    // ---- a copy (fork) that starts ----

    private val firstTurnFetches = ConcurrentHashMap<String, Job>()

    /**
     * From here on the copy has a file of its own: the same message ids at other byte offsets, so the stored paging is
     * wrong. The live feed starts at that file's current size and can miss the first turn, so the newest page is
     * fetched too, and again for a while if it brings nothing new (the Mac serves the original until the file exists).
     */
    private suspend fun copyStarted(id: String) {
        forgetPaging(id)
        firstTurnFetches.put(id, scope.launch {
            repeat(FIRST_TURN_FETCHES) {
                delay(if (it == 0) FIRST_FETCH_MS else NEXT_FETCH_MS)
                val page = (api.messages(id, null, PAGE) as? ApiResult.Ok)?.value ?: return@repeat
                val known = daos.messages.ids(id).toHashSet()
                storePage(id, page, isNewest = true)
                if (page.entries.any { e -> e.id !in known }) return@launch
            }
        })?.cancel()   // the reply's answer and the new summary both report the same start
    }

    /**
     * Safety net for a new chat on screen: a Mac that follows the transcript from the size it found it at never pushes
     * the first message. Asks for the newest page until that message is stored.
     */
    private fun fetchFirstTurn(id: String) {
        firstTurnFetches.put(id, scope.launch {
            repeat(FIRST_TURN_FETCHES) {
                delay(if (it == 0) FIRST_FETCH_MS else NEXT_FETCH_MS)
                if (id !in openIds) return@repeat   // opening it fetches the page anyway
                if (stored(id).any { e -> e.kind == MessageKinds.USER }) return@launch
                (api.messages(id, null, PAGE) as? ApiResult.Ok)?.let { page -> storePage(id, page.value, isNewest = true) }
            }
        })?.cancel()
    }

    /** Call before storing [incoming]: finds open copies that were waiting for their first message and now run. */
    private suspend fun noticeStartedCopies(incoming: List<ConversationSummary>) {
        for (s in incoming) {
            if (s.pendingFork || s.id !in openIds) continue
            val before = daos.conversations.get(s.id)?.let { Mappers.conversation(it, json) }
            if (before?.pendingFork == true) copyStarted(s.id)
        }
    }

    private suspend fun forgetPaging(id: String) {
        for (key in listOf(Paging.cursorKey(id), Paging.hasMoreKey(id), Paging.endKey(id))) daos.kv.delete(key)
    }

    // ---- model + skill pickers (memory cache, kv copy for offline / older Mac apps) ----

    private val modelsLock = Mutex()
    @Volatile private var modelsMem: List<ModelOption>? = null
    @Volatile private var modelsAt: Long? = null

    override suspend fun models(): List<ModelOption> = modelsLock.withLock {
        val now = clock()
        val mem = modelsMem
        val at = modelsAt
        if (mem != null && at != null && now - at < MODELS_TTL_MS) return@withLock mem
        val r = api.models()
        if (r is ApiResult.Ok && r.value.isNotEmpty()) {
            modelsMem = r.value
            modelsAt = now
            runCatching { daos.kv.put(KvEntity(KV_MODELS, json.encodeToString(ModelsResponse.serializer(), ModelsResponse(r.value)))) }
            return@withLock r.value
        }
        mem
            ?: runCatching { daos.kv.get(KV_MODELS)?.let { json.decodeFromString(ModelsResponse.serializer(), it).models } }
                .getOrNull()?.takeIf { it.isNotEmpty() }?.also { modelsMem = it }
            ?: ModelCatalog.FALLBACK
    }

    private val skillsLock = Mutex()
    private val skillsMem = HashMap<String, Pair<Long, List<SkillSummary>>>()

    override suspend fun skills(peerId: String, force: Boolean): List<SkillSummary> = skillsLock.withLock {
        val now = clock()
        val mem = skillsMem[peerId]
        if (!force && mem != null && now - mem.first < SKILLS_TTL_MS) return@withLock mem.second
        when (val r = api.skills(peerId)) {
            is ApiResult.Ok -> {
                skillsMem[peerId] = now to r.value
                runCatching { daos.kv.put(KvEntity(skillsKey(peerId), json.encodeToString(SkillsResponse.serializer(), SkillsResponse(r.value)))) }
                r.value
            }
            is ApiResult.Err -> mem?.second
                ?: runCatching { daos.kv.get(skillsKey(peerId))?.let { json.decodeFromString(SkillsResponse.serializer(), it).skills } }.getOrNull()
                ?: emptyList()
        }
    }

    private fun skillsKey(peerId: String) = "skills:$peerId"

    // ---- helpers ----

    private suspend fun takesSpawnImages(): Boolean {
        val health = status.health.value ?: (api.health() as? ApiResult.Ok)?.value
        return health != null && ServerFeatures.SPAWN_IMAGES in health.features
    }

    private fun online() = status.state.value == ConnectionState.ONLINE

    private suspend fun enqueue(item: OutboxItem): SendResult {
        outbox.enqueue(item)
        return SendResult.Queued(item.id)
    }

    private suspend fun replyResult(r: ApiResult<ReplyResponse>, queued: OutboxItem): SendResult = when (r) {
        is ApiResult.Ok -> when {
            !r.value.ok -> SendResult.Failed(r.value.error ?: "not delivered")
            r.value.duplicate -> SendResult.Duplicate
            else -> SendResult.Sent(r.value.via)
        }
        is ApiResult.Err -> when {
            r.transport -> enqueue(queued)   // may have landed; the clientId makes the flush retry safe
            r.code == "conflict" -> SendResult.Failed(r.message, notRunning = true)
            else -> SendResult.Failed(r.message)
        }
    }

    private suspend fun action(call: suspend () -> ApiResult<Unit>): SendResult {
        if (!online()) return SendResult.Failed(OFFLINE)
        return when (val r = call()) {
            is ApiResult.Ok -> {
                refresh()
                SendResult.Sent(null)
            }
            is ApiResult.Err -> SendResult.Failed(r.message, notRunning = r.code == "conflict")
        }
    }

    private suspend fun storeSummaries(list: List<ConversationSummary>) {
        noticeStartedCopies(list)
        daos.conversations.replaceAll(SummaryReducer.full(emptyList(), list).map { Mappers.conversation(it, json) })
    }

    private suspend fun storeSummary(s: ConversationSummary) {
        noticeStartedCopies(listOf(s))
        daos.conversations.upsertAll(listOf(Mappers.conversation(s, json)))
    }

    private suspend fun storeDetail(d: ConversationDetail) {
        daos.details.upsert(Mappers.detail(d, json))
        storeSummary(d.summary)
    }

    /** A push and a fetched page may bring the same entries at the same time. */
    private val storing = Mutex()

    private suspend fun storeMessages(convId: String, entries: List<MessageEntry>) {
        if (entries.isEmpty()) return
        storing.withLock {
            holeEdge(convId)
            store(convId, entries)
        }
    }

    /** Call holding [storing]. [dropBelow]: removes what is stored from before the first of [entries]. */
    private suspend fun store(convId: String, entries: List<MessageEntry>, dropBelow: Boolean = false) {
        if (entries.isEmpty()) return
        val known = daos.messages.ids(convId).toHashSet()
        val below = if (dropBelow) MessageOrder.below(stored(convId), entries) else emptyList()
        daos.messages.upsertInOrder(convId, entries.map { Mappers.message(convId, it, json) }, MessageOrder.redo(known, entries) + below)
        // Only a message the chat did not show before can be the one just sent (think of a second "ok").
        change { Deliveries.landed(it, convId, entries.filter { e -> e.id !in known }) }
    }

    private suspend fun stored(convId: String): List<MessageEntry> = messages(convId).first()

    private suspend fun storeEnd(convId: String, end: Long) {
        val prev = daos.kv.get(Paging.endKey(convId))?.toLongOrNull()
        daos.kv.put(KvEntity(Paging.endKey(convId), Paging.nextEnd(prev, end).toString()))
    }

    private suspend fun storePage(convId: String, page: MessagesPage, isNewest: Boolean) {
        storeMessages(convId, page.entries)
        storeEnd(convId, page.end)
        storePaging(convId, Paging.afterPage(pageState(convId), page.cursor, page.hasMore, isNewest))
    }

    private suspend fun storePaging(convId: String, next: PageState) {
        daos.kv.put(KvEntity(Paging.cursorKey(convId), next.cursor.toString()))
        daos.kv.put(KvEntity(Paging.hasMoreKey(convId), next.hasMore.toString()))
    }

    private suspend fun pageState(convId: String): PageState? {
        val cursor = daos.kv.get(Paging.cursorKey(convId))?.toLongOrNull() ?: return null
        val hasMore = daos.kv.get(Paging.hasMoreKey(convId))?.toBooleanStrictOrNull() ?: true
        return PageState(cursor, hasMore)
    }

    private companion object {
        const val PAGE = 50
        const val EDGE_IDS = 20              // several, because the id of a subagent run depends on where a read began
        const val FILL_PAGES = 5
        const val FILL_TRIES = 3
        const val WALK_MS = 10_000L
        const val WALK_RETRY_MS = 1_000L
        const val FILL_AFTER_MS = 300L
        const val FILL_EVERY_MS = 5_000L
        const val OFFLINE = "The Mac is not reachable right now"
        const val FORK_NEEDS_UPDATE = "Update Peers Flow on the Mac to fork chats from the phone"
        const val PHOTOS_NEED_UPDATE = "Restart Peers Flow on the Mac to start a chat with photos. Your message is still here."
        const val PHOTOS_GONE = "The photos are no longer available. Send the message again."
        const val NOT_WAITING = "This message is no longer waiting to be sent"
        const val VIA_FORK_START = "fork-start"
        val NO_CONNECTION = ApiResult.Err("transport", OFFLINE, transport = true)
        const val FIRST_TURN_FETCHES = 4
        const val FIRST_FETCH_MS = 1_500L
        const val NEXT_FETCH_MS = 3_000L
        const val KV_MODELS = "models"
        const val MODELS_TTL_MS = 10 * 60 * 1000L
        const val SKILLS_TTL_MS = 5 * 60 * 1000L
    }
}

private const val PHOTOS_OFFLINE = "Mac not reachable — messages with photos are not queued; try again when it is online"
