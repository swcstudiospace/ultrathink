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
        var options = new WikiGeneratorOptions { Languages = "en-au,zh,ja,ko" };

        Assert.Equal(new[] { "zh", "ja", "ko" }, options.GetTranslationLanguages("en-au"));
        Assert.Equal(new[] { "en-au", "zh", "ja", "ko" }, options.GetTranslationLanguages("en"));
        Assert.Empty(new WikiGeneratorOptions { Languages = "en-au" }.GetTranslationLanguages("EN-AU"));
        Assert.Empty(new WikiGeneratorOptions { Languages = "en-au" }.GetTranslationLanguages("EN_AU"));
        // Empty/absent Languages disables translation; absent primary has no targets.
        Assert.Empty(new WikiGeneratorOptions { Languages = "" }.GetTranslationLanguages("zh"));
        Assert.Empty(new WikiGeneratorOptions { Languages = null }.GetTranslationLanguages("zh"));
        Assert.Empty(options.GetTranslationLanguages(""));
        Assert.Empty(options.GetTranslationLanguages(null!));
        // Creation pinning never throws, whatever the legacy code.
        Assert.Equal("en-au", WikiLanguageNames.GuardLanguageCode("zh"));
        Assert.Equal("en-au", WikiLanguageNames.GuardLanguageCode("en"));
        Assert.Equal("en-au", WikiLanguageNames.GuardLanguageCode("en_AU"));
        Assert.Equal("en-au", WikiLanguageNames.GuardLanguageCode(" EN-US "));
        Assert.Equal("en-au", WikiLanguageNames.GuardLanguageCode(null));
        Assert.Equal("en-au", WikiLanguageNames.Normalize("EN_AU"));
    }
}
