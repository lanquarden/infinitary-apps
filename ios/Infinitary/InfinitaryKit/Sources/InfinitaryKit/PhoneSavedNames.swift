import Foundation

/// The home's optional display names for the person, first mate, one crewmate and
/// the crew together (docs/saved-names.md), read by a phone from its computer.
public struct PhoneSavedNames: Sendable, Equatable {
    public var captain: String?
    public var firstMate: String?
    public var crewmate: String?
    public var crewTogether: String?

    public init(captain: String? = nil, firstMate: String? = nil, crewmate: String? = nil, crewTogether: String? = nil) {
        self.captain = captain
        self.firstMate = firstMate
        self.crewmate = crewmate
        self.crewTogether = crewTogether
    }

    /// The answered record; an older home's answer or a value out of shape leaves the defaults.
    public init(_ value: PhoneJSON) {
        captain = value["captain"].text
        firstMate = value["firstMate"].text
        crewmate = value["crewmate"].text
        crewTogether = value["crewTogether"].text
    }

    /// The saved name for a thread's writer, or nil for the localized role word.
    public func threadWho(_ who: String) -> String? {
        switch who {
        case "captain": captain
        case "crewmate": crewmate
        case "firstmate": firstMate
        default: nil
        }
    }

    /// One crewmate's word: the saved singular name, else the localized role word.
    public var crewmateWord: String { crewmate ?? PhoneMessages.namesCrewmate() }

    /// The first mate's word: the saved name, else the localized role word.
    public var firstMateWord: String { firstMate ?? PhoneMessages.namesFirstMate() }

    /// The record's filing verdict label: the saved first mate name, else the role lead.
    public func filingVerdict(_ verdict: String) -> String {
        firstMate.map { PhoneMessages.phoneRecordFirstMateVerdictNamed(name: $0, verdict: verdict) }
            ?? PhoneMessages.phoneRecordFirstMateVerdict(verdict: verdict)
    }

    /// A stored assignee's label, keeping crew sessions' number (`crewmate 3`).
    /// Only a canonical positive safe integer (`crewmate 7`, never `crewmate 01`)
    /// is numbered, with the phone locale's grouping, matching the Mac's rule.
    public func assigneeLabel(_ assignee: String) -> String {
        if assignee == "firstmate" { return firstMate ?? PhoneMessages.namesFirstMate() }
        if assignee == "crewmate" { return crewmateWord }
        let prefix = "crewmate "
        if assignee.hasPrefix(prefix) {
            let rest = String(assignee.dropFirst(prefix.count))
            if let number = Int(rest), number > 0, number <= 9_007_199_254_740_991, String(number) == rest {
                let formatted = number.formatted(.number.locale(PhoneFormats.locale))
                // Keep the saved name whole beside the number's direction.
                let word = crewmate.map { "\u{2068}\($0)\u{2069}" } ?? PhoneMessages.namesCrewmate()
                return PhoneMessages.namesCrewmateNumbered(name: word, number: formatted)
            }
        }
        return assignee
    }

    /// The crew scene's accessibility label, named for the crew together when saved.
    public func sceneLabel() -> String {
        crewTogether.map { PhoneMessages.phoneSceneLabelNamed(name: $0) } ?? PhoneMessages.phoneSceneLabel()
    }

    /// A contributor line on a shared card's thread: the saved name when set, else
    /// the localized role words; `taskKey` is the task a crewmate wrote on.
    public func contributor(actor: String?, taskKey: String?, fallback: String?) -> String? {
        if actor == "firstmate" {
            return firstMate ?? PhoneMessages.cardContributorFirstMate()
        }
        if actor == "crewmate", let taskKey {
            return crewmate.map { PhoneMessages.cardContributorCrewmateNamedOn(key: taskKey, name: $0) }
                ?? PhoneMessages.cardContributorCrewmateOn(key: taskKey)
        }
        return fallback
    }
}
