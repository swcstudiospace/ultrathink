<!-- openwiki:v1 {"module":"kb/src/OpenDeepWiki.Entities","sourcesHash":"83ba01e736fddf40c8c4e089f5740fac353c34564042cede5f3d5e753477cc7b","sourceSha":"6888b1150fa09cbd49c6a7d31abef62b8c36d231","sources":["kb/src/OpenDeepWiki.Entities/AggregateRoot.cs","kb/src/OpenDeepWiki.Entities/ApiKeys/ApiKey.cs","kb/src/OpenDeepWiki.Entities/Bookmarks/UserBookmark.cs","kb/src/OpenDeepWiki.Entities/Chat/AppStatistics.cs","kb/src/OpenDeepWiki.Entities/Chat/ChatApp.cs","kb/src/OpenDeepWiki.Entities/Chat/ChatAssistantConfig.cs","kb/src/OpenDeepWiki.Entities/Chat/ChatLog.cs","kb/src/OpenDeepWiki.Entities/Chat/ChatMessageHistory.cs","kb/src/OpenDeepWiki.Entities/Chat/ChatMessageQueue.cs","kb/src/OpenDeepWiki.Entities/Chat/ChatProviderConfig.cs","kb/src/OpenDeepWiki.Entities/Chat/ChatSession.cs","kb/src/OpenDeepWiki.Entities/Chat/ChatShareSnapshot.cs","kb/src/OpenDeepWiki.Entities/Departments/Department.cs","kb/src/OpenDeepWiki.Entities/GitHub/GitHubAppInstallation.cs","kb/src/OpenDeepWiki.Entities/Mcp/McpDailyStatistics.cs","kb/src/OpenDeepWiki.Entities/Mcp/McpProvider.cs","kb/src/OpenDeepWiki.Entities/Mcp/McpUsageLog.cs","kb/src/OpenDeepWiki.Entities/OAuth/OAuthProvider.cs","kb/src/OpenDeepWiki.Entities/OAuth/UserOAuth.cs","kb/src/OpenDeepWiki.Entities/Repositories/BranchGenerationTask.cs","kb/src/OpenDeepWiki.Entities/Repositories/BranchLanguage.cs","kb/src/OpenDeepWiki.Entities/Repositories/CatalogItem.cs","kb/src/OpenDeepWiki.Entities/Repositories/DocCatalog.cs","kb/src/OpenDeepWiki.Entities/Repositories/DocFile.cs","kb/src/OpenDeepWiki.Entities/Repositories/GraphifyArtifact.cs","kb/src/OpenDeepWiki.Entities/Repositories/IncrementalUpdateTask.cs","kb/src/OpenDeepWiki.Entities/Repositories/Repository.cs","kb/src/OpenDeepWiki.Entities/Repositories/RepositoryAssignment.cs","kb/src/OpenDeepWiki.Entities/Repositories/RepositoryBranch.cs","kb/src/OpenDeepWiki.Entities/Repositories/RepositoryGenerationLock.cs","kb/src/OpenDeepWiki.Entities/Repositories/RepositoryProcessingLog.cs","kb/src/OpenDeepWiki.Entities/Repositories/RepositorySource.cs","kb/src/OpenDeepWiki.Entities/Repositories/TranslationTask.cs","kb/src/OpenDeepWiki.Entities/Repositories/WikiGenerationSlot.cs","kb/src/OpenDeepWiki.Entities/Repositories/WikiPageGenerationRecord.cs","kb/src/OpenDeepWiki.Entities/Repositories/WikiRegenerationState.cs","kb/src/OpenDeepWiki.Entities/Settings/SystemSetting.cs","kb/src/OpenDeepWiki.Entities/Statistics/TokenUsage.cs","kb/src/OpenDeepWiki.Entities/Statistics/UserActivity.cs","kb/src/OpenDeepWiki.Entities/Statistics/UserDislike.cs","kb/src/OpenDeepWiki.Entities/Statistics/UserPreferenceCache.cs","kb/src/OpenDeepWiki.Entities/Storage/LocalStorage.cs","kb/src/OpenDeepWiki.Entities/Subscriptions/UserSubscription.cs","kb/src/OpenDeepWiki.Entities/Tools/AiModelConfig.cs","kb/src/OpenDeepWiki.Entities/Tools/AiProviderConfig.cs","kb/src/OpenDeepWiki.Entities/Tools/McpConfig.cs","kb/src/OpenDeepWiki.Entities/Tools/ModelConfig.cs","kb/src/OpenDeepWiki.Entities/Tools/SkillConfig.cs","kb/src/OpenDeepWiki.Entities/Users/Role.cs","kb/src/OpenDeepWiki.Entities/Users/User.cs","kb/src/OpenDeepWiki.Entities/Users/UserDepartment.cs","kb/src/OpenDeepWiki.Entities/Users/UserRole.cs"]} -->
# kb/src/OpenDeepWiki.Entities

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module defines the persisted domain entities, aggregate-root base type, enums, and value-model helpers for users, repositories, wiki generation, chat, integrations, statistics, and configuration.

## Interface

`kb/src/OpenDeepWiki.Entities/AggregateRoot.cs` exports `AggregateRoot<​TKey>` with `[Key] Id`, `CreatedAt = DateTime.UtcNow`, nullable `UpdatedAt`/`DeletedAt`, `IsDeleted = false`, `[Timestamp] byte[]? Version`, virtual `MarkAsDeleted()` and `UpdateTimestamp()`.

Most entities derive from `AggregateRoot<​string>` or `AggregateRoot<​Guid>`: `ApiKey` and `TokenUsage` are shown without a visible base type in the supplied source. String-key types include `UserBookmark` in `kb/src/OpenDeepWiki.Entities/Bookmarks/UserBookmark.cs`, `User`, `Role`, `UserRole`, `UserDepartment`, `Department`, `Repository`, `RepositoryBranch`, `BranchLanguage`, `DocCatalog`, `DocFile`, `BranchGenerationTask`, `IncrementalUpdateTask`, `TranslationTask`, `RepositoryProcessingLog`, `RepositoryGenerationLock`, `WikiGenerationSlot`, `WikiPageGenerationRecord`, `WikiRegenerationState`, `GraphifyArtifact`, `GitHubAppInstallation`, `OAuthProvider`, `UserOAuth`, `McpProvider`, `McpUsageLog`, `McpDailyStatistics`, `SystemSetting`, `UserActivity`, `UserDislike`, `UserPreferenceCache`, `LocalStorage`, `UserSubscription`, `AiModelConfig`, `AiProviderConfig`, `McpConfig`, `ModelConfig`, and `SkillConfig` — the latter under namespace `OpenDeepWiki.Entities.Tools` in `kb/src/OpenDeepWiki.Entities/Tools/SkillConfig.cs`. Guid-key types are the `Chat/*` entities (`AppStatistics`, `ChatApp`, `ChatAssistantConfig`, `ChatLog`, `ChatMessageHistory`, `ChatMessageQueue`, `ChatProviderConfig`, `ChatSession`, `ChatShareSnapshot`) and `AppStatistics`.

Non-aggregate exports are `CatalogItem`/`CatalogRoot` in `kb/src/OpenDeepWiki.Entities/Repositories/CatalogItem.cs`, implementing `IEquatable<​T>` with recursive ordered-children equality, and `RepositorySource`/`RepositorySourceInfo`/`RepositorySourceType`/`LocalDirectoryImportMode` in `kb/src/OpenDeepWiki.Entities/Repositories/RepositorySource.cs`. Enums include `RepositoryStatus`, `BranchGenerationTaskStatus`, `MindMapStatus`, `GraphifyArtifactStatus`, `IncrementalUpdateStatus`, `ProcessingStep`, `TranslationTaskStatus`, `WikiPageGenerationRecordStatus`, and `UserActivityType`.

Within the supplied source, only `Repository.SourceType`/`SourceLocation` call `RepositorySource.Parse(GitUrl)` (both `[NotMapped]`), and `LocalStorage` calls `base.MarkAsDeleted()`. No external callers are shown.

## Contracts

`MarkAsDeleted()` sets `IsDeleted = true` and `DeletedAt = UpdatedAt = DateTime.UtcNow`; repeated calls re-stamp both fields. `UpdateTimestamp()` only sets `UpdatedAt`. `LocalStorage.MarkAsDeleted()` additionally sets `Status = 2`, and `IncrementAccessCount()` increments `AccessCount` and stamps `LastAccessAt`.

Validation is expressed only as data annotations such as `[Required]`, `[StringLength]`, `[EmailAddress]`, and `SkillConfig.Name`'s `[RegularExpression]`; no validation, uniqueness, or state-transition logic appears in these files. Defaults fixed by initializers include `Repository.Status = Pending`, `ChatSession.State = "Active"`, `ChatMessageQueue.Status = "Pending"`, `WikiGenerationSlot`'s computed `[NotMapped] IsHeld`, and `ChatShareSnapshot`'s `new CreatedAt` hiding the base property. `SkillConfig` likewise declares `new string Version = "1.0.0"`, hiding the base `byte[]? Version`.

`RepositorySource.Parse` returns `Git` with empty location for null or whitespace input, `Archive` for the `archive::` prefix, `LocalDirectory` for `local::`, and otherwise `Git` with the input unchanged. `EncodeArchivePath`/`EncodeLocalDirectoryPath` store the location as UTF-8 Base64 after the prefix. `DecodeLocation` calls `Convert.FromBase64String` with no error handling in the shown code.

## Connections

The module depends only on `System.ComponentModel.DataAnnotations`, `System.ComponentModel.DataAnnotations.Schema`, `System.Text`, and `System.Text.Json.Serialization` in the supplied files. It has no shown database context, repository, or service code. Internal connections are navigation properties and foreign keys to `User`, `Repository`, `RepositoryBranch`, `BranchLanguage`, `Department`, `Role`, `OAuthProvider`, `ChatSession`, and `DocCatalog`/`DocFile`, plus collection navigations such as `ChatSession.Messages` and `DocCatalog.Children`.

## Review notes

Check any change to `AggregateRoot<​TKey>`, `Id` key type, `Version`, or soft-delete fields against every derived entity. Verify annotation length and requiredness changes, especially inconsistent foreign-key lengths across files, and confirm enum numeric values are not renumbered. Treat string fields holding JSON, secrets, tokens, hashes, and passwords as plain `string?`/`string` properties in this module: no encryption, parsing, or format check is performed in the shown code.

<!-- openwiki:generated -->

## Files

- `kb/src/OpenDeepWiki.Entities/AggregateRoot.cs`
- `kb/src/OpenDeepWiki.Entities/ApiKeys/ApiKey.cs`
- `kb/src/OpenDeepWiki.Entities/Bookmarks/UserBookmark.cs`
- `kb/src/OpenDeepWiki.Entities/Chat/AppStatistics.cs`
- `kb/src/OpenDeepWiki.Entities/Chat/ChatApp.cs`
- `kb/src/OpenDeepWiki.Entities/Chat/ChatAssistantConfig.cs`
- `kb/src/OpenDeepWiki.Entities/Chat/ChatLog.cs`
- `kb/src/OpenDeepWiki.Entities/Chat/ChatMessageHistory.cs`
- `kb/src/OpenDeepWiki.Entities/Chat/ChatMessageQueue.cs`
- `kb/src/OpenDeepWiki.Entities/Chat/ChatProviderConfig.cs`
- `kb/src/OpenDeepWiki.Entities/Chat/ChatSession.cs`
- `kb/src/OpenDeepWiki.Entities/Chat/ChatShareSnapshot.cs`
- `kb/src/OpenDeepWiki.Entities/Departments/Department.cs`
- `kb/src/OpenDeepWiki.Entities/GitHub/GitHubAppInstallation.cs`
- `kb/src/OpenDeepWiki.Entities/Mcp/McpDailyStatistics.cs`
- `kb/src/OpenDeepWiki.Entities/Mcp/McpProvider.cs`
- `kb/src/OpenDeepWiki.Entities/Mcp/McpUsageLog.cs`
- `kb/src/OpenDeepWiki.Entities/OAuth/OAuthProvider.cs`
- `kb/src/OpenDeepWiki.Entities/OAuth/UserOAuth.cs`
- `kb/src/OpenDeepWiki.Entities/Repositories/BranchGenerationTask.cs`
- `kb/src/OpenDeepWiki.Entities/Repositories/BranchLanguage.cs`
- `kb/src/OpenDeepWiki.Entities/Repositories/CatalogItem.cs`
- `kb/src/OpenDeepWiki.Entities/Repositories/DocCatalog.cs`
- `kb/src/OpenDeepWiki.Entities/Repositories/DocFile.cs`
- `kb/src/OpenDeepWiki.Entities/Repositories/GraphifyArtifact.cs`
- `kb/src/OpenDeepWiki.Entities/Repositories/IncrementalUpdateTask.cs`
- `kb/src/OpenDeepWiki.Entities/Repositories/Repository.cs`
- `kb/src/OpenDeepWiki.Entities/Repositories/RepositoryAssignment.cs`
- `kb/src/OpenDeepWiki.Entities/Repositories/RepositoryBranch.cs`
- `kb/src/OpenDeepWiki.Entities/Repositories/RepositoryGenerationLock.cs`
- `kb/src/OpenDeepWiki.Entities/Repositories/RepositoryProcessingLog.cs`
- `kb/src/OpenDeepWiki.Entities/Repositories/RepositorySource.cs`
- `kb/src/OpenDeepWiki.Entities/Repositories/TranslationTask.cs`
- `kb/src/OpenDeepWiki.Entities/Repositories/WikiGenerationSlot.cs`
- `kb/src/OpenDeepWiki.Entities/Repositories/WikiPageGenerationRecord.cs`
- `kb/src/OpenDeepWiki.Entities/Repositories/WikiRegenerationState.cs`
- `kb/src/OpenDeepWiki.Entities/Settings/SystemSetting.cs`
- `kb/src/OpenDeepWiki.Entities/Statistics/TokenUsage.cs`
- `kb/src/OpenDeepWiki.Entities/Statistics/UserActivity.cs`
- `kb/src/OpenDeepWiki.Entities/Statistics/UserDislike.cs`
- `kb/src/OpenDeepWiki.Entities/Statistics/UserPreferenceCache.cs`
- `kb/src/OpenDeepWiki.Entities/Storage/LocalStorage.cs`
- `kb/src/OpenDeepWiki.Entities/Subscriptions/UserSubscription.cs`
- `kb/src/OpenDeepWiki.Entities/Tools/AiModelConfig.cs`
- `kb/src/OpenDeepWiki.Entities/Tools/AiProviderConfig.cs`
- `kb/src/OpenDeepWiki.Entities/Tools/McpConfig.cs`
- `kb/src/OpenDeepWiki.Entities/Tools/ModelConfig.cs`
- `kb/src/OpenDeepWiki.Entities/Tools/SkillConfig.cs`
- `kb/src/OpenDeepWiki.Entities/Users/Role.cs`
- `kb/src/OpenDeepWiki.Entities/Users/User.cs`
- `kb/src/OpenDeepWiki.Entities/Users/UserDepartment.cs`
- `kb/src/OpenDeepWiki.Entities/Users/UserRole.cs`
