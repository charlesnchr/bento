package com.charles.bento.settings

/** Local formatting for the words going into another app. Never touches the surrounding draft. */
enum class DictationStyle(val label: String) {
    ORIGINAL("As dictated"),
    LOWERCASE("Lowercase"),
    CASUAL("Casual");

    fun format(text: String): String {
        if (this == ORIGINAL) return text
        // Links can contain case-sensitive paths and query parameters.
        val lower = token.replace(text) { match ->
            val word = match.value
            if (link.containsMatchIn(word)) word else word.lowercase()
        }
        return if (this == CASUAL && lower.length > 1 && lower.endsWith('.') && lower[lower.lastIndex - 1] != '.') {
            lower.dropLast(1).trimEnd().ifEmpty { lower }
        } else lower
    }

    companion object {
        private val token = Regex("""\S+""")
        private val link = Regex("""(?i)\b(?:https?://|www\.)""")
    }
}
