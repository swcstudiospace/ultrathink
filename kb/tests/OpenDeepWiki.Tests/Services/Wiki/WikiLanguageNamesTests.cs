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
    public void GetTranslationLanguages_WithOverriddenLanguages_ShouldNeverMintNonEnAu()
    {
        var options = new WikiGeneratorOptions { Languages = "en-au,zh,ja,ko" };

        Assert.Empty(options.GetTranslationLanguages("en-au"));
        // Legacy English primaries are not the pinned code: exact-match en-au
        // filters miss them, so they must still acquire an en-au variant.
        Assert.Equal(new[] { "en-au" }, options.GetTranslationLanguages("en"));
        Assert.Equal(new[] { "en-au" }, options.GetTranslationLanguages("en-US"));
        Assert.Equal(new[] { "en-au" }, options.GetTranslationLanguages("en-GB"));
        Assert.Empty(options.GetTranslationLanguages("EN-AU"));
        Assert.Equal(new[] { "en-au" }, options.GetTranslationLanguages("zh"));
        // Misconfigured Languages without en-au must not silently disable
        // translation for a legacy primary.
        var misconfigured = new WikiGeneratorOptions { Languages = "zh,ja" };
        Assert.Equal(new[] { "en-au" }, misconfigured.GetTranslationLanguages("zh"));
        Assert.Empty(misconfigured.GetTranslationLanguages("en-au"));
        var ex = Assert.Throws<UnsupportedWikiLanguageException>(() => WikiLanguageNames.GuardLanguageCode("zh"));
        Assert.Equal("languageCode", ex.ParamName);
        Assert.Equal("en-au", WikiLanguageNames.GuardLanguageCode("en"));
        Assert.Equal("en-au", WikiLanguageNames.GuardLanguageCode(null));
    }
}
