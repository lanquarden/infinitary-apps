package com.getinfinitary.kit

import java.text.NumberFormat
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

    /**
     * A stored assignee's label, keeping crew sessions' number (`crewmate 3`).
     * Only a canonical positive safe integer (`crewmate 7`, never `crewmate 01`)
     * is numbered, with the phone locale's grouping, matching the Mac's rule.
     */
    fun assigneeLabel(assignee: String): String {
        if (assignee == "firstmate") return firstMate ?: PhoneMessages.namesFirstMate()
        if (assignee == "crewmate") return crewmateWord
        val prefix = "crewmate "
        if (assignee.startsWith(prefix)) {
            val rest = assignee.substring(prefix.length)
            val number = rest.toLongOrNull()
            if (number != null && number > 0 && number <= 9_007_199_254_740_991L && number.toString() == rest) {
                val formatted = NumberFormat.getIntegerInstance(PhoneFormats.locale).format(number)
                // Keep the saved name whole beside the number's direction.
                val word = crewmate?.let { "\u2068${it}\u2069" } ?: PhoneMessages.namesCrewmate()
                return PhoneMessages.namesCrewmateNumbered(word, formatted)
            }
        }
        return assignee
    }

    /** The crew scene's accessibility label, named for the crew together when saved. */
    fun sceneLabel(): String =
        crewTogether?.let { PhoneMessages.phoneSceneLabelNamed(it) } ?: PhoneMessages.phoneSceneLabel()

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
