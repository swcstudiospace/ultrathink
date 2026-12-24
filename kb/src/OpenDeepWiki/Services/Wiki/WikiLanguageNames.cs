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
    /// Pins a creation language to en-AU. This never throws: creation callers
    /// (HTTP, MCP, GitHub import, background) all pin absent, legacy-English,
    /// underscore/casing variants (en_AU, EN-US) and previously valid
    /// non-English codes (zh) to the pinned code, so no surface surfaces an
    /// unhandled error and no non-en-AU primary variant is minted here.
    /// </summary>
    public static string GuardLanguageCode(string? languageCode)
    {
        _ = Normalize(languageCode);
        return DefaultLanguageCode;
    }

    public static string Normalize(string? languageCode)
    {
        return string.IsNullOrWhiteSpace(languageCode)
            ? string.Empty
            : languageCode.Trim().ToLowerInvariant().Replace('_', '-');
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
