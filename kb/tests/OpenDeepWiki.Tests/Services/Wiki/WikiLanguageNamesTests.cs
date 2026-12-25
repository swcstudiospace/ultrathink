using OpenDeepWiki.Services.Wiki;
using Xunit;

namespace OpenDeepWiki.Tests.Services.Wiki;

public class WikiLanguageNamesTests
{
    [Theory]
    [InlineData("en-au", "English (Australia)")]
    [InlineData("en-AU", "English (Australia)")]
    [InlineData("zh", "Chinese (Simplified)")]
    [InlineData("zh-CN", "Chinese (Simplified)")]
    [InlineData("zh-tw", "Chinese (Traditional)")]
    [InlineData("pt-BR", "Portuguese (Brazil)")]
    [InlineData("pt-br", "Portuguese (Brazil)")]
    [InlineData("ja", "Japanese")]
    [InlineData("ko", "Korean")]
    [InlineData("es", "Spanish")]
    [InlineData("fr", "French")]
    [InlineData("de", "German")]
    [InlineData("pl", "Polish")]
    [InlineData("ru", "Russian")]
    [InlineData("ar", "Arabic")]
    [InlineData("it", "Italian")]
    [InlineData(null, "English")]
    [InlineData("", "English")]
    public void GetEnglishName_ShouldMapKnownCodes(string? code, string expected)
    {
        Assert.Equal(expected, WikiLanguageNames.GetEnglishName(code));
    }

    [Fact]
    public void GetEnglishName_ShouldKeepUnknownCodes()
    {
        Assert.Equal("xx-custom", WikiLanguageNames.GetEnglishName("xx-custom"));
    }

    [Fact]
    public void DefaultLanguage_ShouldBePinnedToEnAu()
    {
        // Owner ruling 2026-12-25: en-AU for the whole wiki, pinned not derived.
        Assert.Equal("en-au", WikiLanguageNames.DefaultLanguageCode);
        Assert.Equal("en-au", WikiLanguageNames.DefaultLanguages);
    }

    [Fact]
    public void GetTranslationLanguages_WithDefaultOptions_ShouldCreateNoVariants()
    {
        // With the single-language default list, the translation worker has
        // nothing to auto-create: no zh (or any other) variant is ever minted.
        var options = new WikiGeneratorOptions();

        var languages = options.GetTranslationLanguages("en-au");

        Assert.Empty(languages);
    }

    [Fact]
    public void GetTranslationLanguages_ShouldHonourConfiguredLanguages()
    {
        // Pinned en-AU deployment: configured non-en-AU codes are never
        // queued as translation targets the guard would then rewrite.
        var options = new WikiGeneratorOptions { Languages = "en-au,zh,ja,ko" };

        Assert.Empty(options.GetTranslationLanguages("en-au"));
        Assert.Empty(options.GetTranslationLanguages("en"));
        Assert.Equal(new[] { "en-au" }, options.GetTranslationLanguages("zh"));
        var configured = new WikiGeneratorOptions { Languages = "zh,ja" };
        Assert.Equal(new[] { "en-au" }, configured.GetTranslationLanguages("zh"));
        Assert.Empty(configured.GetTranslationLanguages("en-au"));
        // Explicit non-en-AU choices are rejected, not rewritten; absent
        // and previously-default English codes normalise to en-AU.
        Assert.Throws<UnsupportedWikiLanguageException>(() => WikiLanguageNames.GuardLanguageCode("zh"));
        Assert.Throws<UnsupportedWikiLanguageException>(() => WikiLanguageNames.GuardLanguageCode("fr"));
        Assert.Equal("en-au", WikiLanguageNames.GuardLanguageCode("en"));
        Assert.Equal("en-au", WikiLanguageNames.GuardLanguageCode("en-AU"));
        Assert.Equal("en-au", WikiLanguageNames.GuardLanguageCode(null));
        var ex = Assert.Throws<UnsupportedWikiLanguageException>(() => WikiLanguageNames.GuardLanguageCode("not a language!"));
        Assert.Equal("languageCode", ex.ParamName);
    }
}
