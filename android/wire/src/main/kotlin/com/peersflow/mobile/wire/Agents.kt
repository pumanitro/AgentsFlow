package com.peersflow.mobile.wire

/** Which agent (peer) a new chat goes to when the user has not picked one. */
object DefaultAgent {
  const val NAME = "LISA"
  /** [preferredId] when that peer exists, else the peer named LISA, else the first peer; null when there are no peers. */
  fun resolve(peers: List<PeerSummary>, preferredId: String?): PeerSummary? =
    preferredId?.let { id -> peers.firstOrNull { it.id == id } }
      ?: peers.firstOrNull { it.name.equals(NAME, ignoreCase = true) }
      ?: peers.firstOrNull()
}

object ModelCatalog {
  /** Shown until the Mac answered GET /models once (the list the desktop composer shows). */
  val FALLBACK: List<ModelOption> = listOf(
    ModelOption("", "Default"), ModelOption("fable", "Fable"), ModelOption("opus", "Opus"),
    ModelOption("sonnet", "Sonnet"), ModelOption("haiku", "Haiku"))
  /** Label of a model alias: its entry's label, an unknown alias as typed, null/"" as "Default". */
  fun label(models: List<ModelOption>, id: String?): String {
    val key = id.orEmpty()
    return models.firstOrNull { it.id == key }?.label ?: key.ifEmpty { "Default" }
  }
}
