package com.getinfinitary.kit

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

/**
 * The home's optional display names for the person, first mate, one crewmate and the crew
 * together (docs/saved-names.md), read by a phone from its computer.
 */
data class PhoneSavedNames(
    val captain: String? = null,
    val firstMate: String? = null,
    val crewmate: String? = null,
    val crewTogether: String? = null,
) {
    /** The saved name for a thread's writer, or null for the localized role word. */
    fun threadWho(who: String): String? = when (who) {
        "captain" -> captain
        "crewmate" -> crewmate
        "firstmate" -> firstMate
        else -> null
    }

    /** One crewmate's word: the saved singular name, else the localized role word. */
    val crewmateWord: String
        get() = crewmate ?: PhoneMessages.namesCrewmate()

    /** The first mate's word: the saved name, else the localized role word. */
    val firstMateWord: String
        get() = firstMate ?: PhoneMessages.namesFirstMate()

    /** The record's filing verdict label: the saved first mate name, else the role lead. */
    fun filingVerdict(verdict: String): String =
        firstMate?.let { PhoneMessages.phoneRecordFirstMateVerdictNamed(name = it, verdict = verdict) }
            ?: PhoneMessages.phoneRecordFirstMateVerdict(verdict = verdict)

    /** A stored assignee's label, keeping crew sessions' number (`crewmate 3`). */
    fun assigneeLabel(assignee: String): String {
        if (assignee == "firstmate") return firstMate ?: PhoneMessages.namesFirstMate()
        if (assignee == "crewmate") return crewmateWord
        val match = Regex("^crewmate (\\d+)$").matchEntire(assignee)
        if (match != null) {
            return PhoneMessages.namesCrewmateNumbered(crewmateWord, match.groupValues[1])
        }
        return assignee
    }

    /** The crew scene's accessibility label, named for the crew together when saved. */
    fun sceneLabel(): String =
        crewTogether?.let { PhoneMessages.phoneSceneLabelNamed(it) } ?: PhoneMessages.phoneSceneLabel()

    /** The orbit's state label, named for the crew together when saved. */
    fun orbitLabel(working: String, idle: String): String =
        crewTogether?.let { PhoneMessages.crewOrbitLabelNamed(idle = idle, name = it, working = working) }
            ?: PhoneMessages.crewOrbitLabel(idle = idle, working = working)

    /** The first mate's state label, named for the first mate when saved. */
    fun firstmateLabel(state: String): String =
        firstMate?.let { PhoneMessages.crewFirstmateLabelNamed(name = it, state = state) }
            ?: PhoneMessages.crewFirstmateLabel(state = state)

    /** A contributor line on a shared card's thread: the saved name when set, else the localized words. */
    fun contributor(actor: String?, taskKey: String?, fallback: String?): String? {
        if (actor == "firstmate") return firstMate ?: PhoneMessages.cardContributorFirstMate()
        if (actor == "crewmate" && taskKey != null) {
            return crewmate?.let { PhoneMessages.cardContributorCrewmateNamedOn(key = taskKey, name = it) }
                ?: PhoneMessages.cardContributorCrewmateOn(key = taskKey)
        }
        return fallback
    }

    companion object {
        fun read(value: JsonElement?): PhoneSavedNames {
            val obj = value as? JsonObject ?: return PhoneSavedNames()
            return PhoneSavedNames(
                captain = obj["captain"].text,
                firstMate = obj["firstMate"].text,
                crewmate = obj["crewmate"].text,
                crewTogether = obj["crewTogether"].text,
            )
        }
    }
}
