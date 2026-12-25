using Microsoft.Extensions.Configuration;

namespace OpenDeepWiki.Services.Wiki;

public static class WikiGeneratorOptionsConfigurator
{
    public static void Apply(WikiGeneratorOptions options, IConfiguration configuration)
    {
        ArgumentNullException.ThrowIfNull(options);
        ArgumentNullException.ThrowIfNull(configuration);

        options.CatalogProviderId = ResolveStringValue(
            configuration,
            $"{WikiGeneratorOptions.SectionName}:CatalogProviderId",
            options.CatalogProviderId);
        options.CatalogModel = ResolveStringValue(
            configuration,
            $"{WikiGeneratorOptions.SectionName}:CatalogModel",
            options.CatalogModel) ?? options.CatalogModel;

        options.ContentProviderId = ResolveStringValue(
            configuration,
            $"{WikiGeneratorOptions.SectionName}:ContentProviderId",
            options.ContentProviderId);
        options.ContentModel = ResolveStringValue(
            configuration,
            $"{WikiGeneratorOptions.SectionName}:ContentModel",
            options.ContentModel) ?? options.ContentModel;

        options.TranslationProviderId = ResolveStringValue(
            configuration,
            $"{WikiGeneratorOptions.SectionName}:TranslationProviderId",
            options.TranslationProviderId);
        options.TranslationModel = ResolveStringValue(
            configuration,
            $"{WikiGeneratorOptions.SectionName}:TranslationModel",
            options.TranslationModel);

        // The en-AU pin is deliberate and total (T-03): Languages is always
        // the pinned default at binding, whatever WIKI_LANGUAGES or
        // appsettings say, so no configuration value can mint a non-en-AU
        // variant. (PR #606 F-1: the former discarded ResolveStringValue
        // lookups here were dead code and are removed; the pin stands.)
        options.Languages = WikiLanguageNames.DefaultLanguages;

        options.MaxConcurrentGenerations = ResolveIntValue(
            configuration,
            "WIKI_MAX_CONCURRENT_GENERATIONS",
            ResolveIntValue(
                configuration,
                $"{WikiGeneratorOptions.SectionName}:MaxConcurrentGenerations",
                options.MaxConcurrentGenerations));
    }

    private static int ResolveIntValue(
        IConfiguration configuration,
        string sectionKey,
        int fallbackValue)
    {
        return int.TryParse(configuration[sectionKey], out var parsed)
            ? parsed
            : fallbackValue;
    }

    private static string? ResolveStringValue(
        IConfiguration configuration,
        string sectionKey,
        string? fallbackValue)
    {
        return !string.IsNullOrWhiteSpace(configuration[sectionKey])
            ? configuration[sectionKey]
            : fallbackValue;
    }
}
