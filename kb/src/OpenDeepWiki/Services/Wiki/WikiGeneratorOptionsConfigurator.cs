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

        // Honour the explicitly configured value, including "" (disable
        // translations). Indexer returns null only when the key is absent,
        // so an explicit empty string is preserved rather than discarded.
        var configuredLanguages = configuration["WIKI_LANGUAGES"]
            ?? configuration[$"{WikiGeneratorOptions.SectionName}:Languages"];
        if (configuredLanguages != null)
        {
            options.Languages = configuredLanguages;
        }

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
