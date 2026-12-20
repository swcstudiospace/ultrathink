using System.Security.Cryptography;
using System.Text;

namespace OpenDeepWiki.Services.Wiki;

/// <summary>
/// Wiki 页面内容哈希（Phase 192）。与 #510 目录接口的 Hash 字段
/// 使用同一小写十六进制 SHA256 配方（DESIGN §3.1.4），两处共用。
/// </summary>
public static class WikiContentHash
{
    /// <summary>
    /// 计算内容的 sha256 小写十六进制摘要。
    /// </summary>
    public static string Sha256Hex(string content)
    {
        return Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(content ?? string.Empty))).ToLowerInvariant();
    }
}
