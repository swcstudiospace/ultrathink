namespace OpenDeepWiki.Services.Wiki;

/// <summary>
/// Maps wiki / chat language codes to English display names for prompts.
/// Unknown codes are returned as-is so custom WIKI_LANGUAGES values still work.
/// </summary>
/// <summary>Dedicated language-guard exception so HTTP/worker boundaries can
/// distinguish client language errors from internal ArgumentExceptions.</summary>
public sealed class UnsupportedWikiLanguageException(string message)
    : ArgumentException(message, "languageCode");

public static class WikiLanguageNames
{
    /// <summary>
    /// The single pinned wiki language for this deployment (owner ruling
    /// 2026-12-25: en-AU for the whole wiki). Every creation, serving and
    /// fallback default resolves to this code; it is pinned, never derived.
    /// </summary>
    public const string DefaultLanguageCode = "en-au";

    /// <summary>
    /// Default comma-separated wiki language list. A single entry (the pinned
    /// en-AU locale) means the translation worker has no other language to
    /// auto-create variants for. Keep in sync with <c>wikiLanguageCodes</c>
    /// in <c>web/i18n/config.ts</c>.
    /// </summary>
    public const string DefaultLanguages = "en-au";

    /// <summary>
    /// Pins a creation language to en-AU: absent or previously-default English
    /// codes normalize to the pinned code; any other explicit code is rejected
    /// so no non-en-AU BranchLanguage variant can be minted here. Callers at
    /// the API layer must surface the ArgumentException as a 400 (see the
    /// ArgumentException middleware in Program.cs).
    /// </summary>
    public static string GuardLanguageCode(string? languageCode)
    {
        if (string.IsNullOrWhiteSpace(languageCode))
        {
            return DefaultLanguageCode;
        }

        var normalized = languageCode.Trim().ToLowerInvariant();
        // Only absent choices and previously-default English codes
        // normalise to the pinned code. Every other explicit choice
        // (well-formed or not, e.g. "zh"/"fr") is rejected: silently
        // rewriting it to en-AU minted the wrong variant and left the
        // requested one uncreated, so queued translation work looped.
        if (normalized is "en" or "en-us" or "en-gb" or "en-au" ||
            System.Text.RegularExpressions.Regex.IsMatch(normalized, "^en(-[a-z]{2})?$"))
        {
            return DefaultLanguageCode;
        }

        throw new UnsupportedWikiLanguageException(
            "Unsupported wiki language. This deployment generates wikis in en-AU only.");
    }

    public static string Normalize(string? languageCode)
    {
        return string.IsNullOrWhiteSpace(languageCode)
            ? string.Empty
            : languageCode.Trim().ToLowerInvariant();
    }

    public static string GetEnglishName(string? languageCode)
    {
        return Normalize(languageCode) switch
        {
            "" or "en" or "en-us" or "en-gb" => "English",
            "en-au" => "English (Australia)",
            "zh" or "zh-cn" or "zh-hans" => "Chinese (Simplified)",
            "zh-tw" or "zh-hant" or "zh-hk" => "Chinese (Traditional)",
            "ja" or "ja-jp" => "Japanese",
            "ko" or "ko-kr" => "Korean",
            "es" or "es-es" or "es-mx" => "Spanish",
            "fr" or "fr-fr" => "French",
            "de" or "de-de" => "German",
            "pt" or "pt-br" or "pt-pt" => "Portuguese (Brazil)",
            "pl" or "pl-pl" => "Polish",
            "ru" or "ru-ru" => "Russian",
            "ar" or "ar-sa" => "Arabic",
            "it" or "it-it" => "Italian",
            "nl" or "nl-nl" => "Dutch",
            "tr" or "tr-tr" => "Turkish",
            "vi" or "vi-vn" => "Vietnamese",
            "th" or "th-th" => "Thai",
            "id" or "id-id" => "Indonesian",
            "hi" or "hi-in" => "Hindi",
            "uk" or "uk-ua" => "Ukrainian",
            "sv" or "sv-se" => "Swedish",
            "cs" or "cs-cz" => "Czech",
            _ => string.IsNullOrWhiteSpace(languageCode) ? "English" : languageCode.Trim()
        };
    }
}
