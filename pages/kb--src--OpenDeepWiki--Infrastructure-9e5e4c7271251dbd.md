<!-- openwiki:v1 {"module":"kb/src/OpenDeepWiki/Infrastructure","sourcesHash":"177dd12ed46162520fe785635bc1b77e9bd4af15ad7845505fb3e3eb1c408a3e","sourceSha":"6888b1150fa09cbd49c6a7d31abef62b8c36d231","sources":["kb/src/OpenDeepWiki/Infrastructure/DatabaseServiceExtensions.cs","kb/src/OpenDeepWiki/Infrastructure/DbInitializer.cs","kb/src/OpenDeepWiki/Infrastructure/LoggingOptions.cs","kb/src/OpenDeepWiki/Infrastructure/RepositoryRouteDecoder.cs","kb/src/OpenDeepWiki/Infrastructure/SerilogConfiguration.cs"]} -->
# kb/src/OpenDeepWiki/Infrastructure

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module provides startup infrastructure for database selection and seeding, provider-specific schema patching, Serilog logging, and URL route-segment decoding.

## Interface

- `kb/src/OpenDeepWiki/Infrastructure/DatabaseServiceExtensions.cs` exports `DatabaseServiceExtensions.AddDatabase(IServiceCollection, IConfiguration)`, an `IServiceCollection` extension that selects and registers one database provider; its private `GetDefaultConnectionString(string)` supplies fallback connection strings. No caller is shown in the given source.
- `kb/src/OpenDeepWiki/Infrastructure/DbInitializer.cs` exports `DbInitializer.InitializeAsync(IServiceProvider)`. It creates a DI scope, resolves `IContext` and `IConfiguration`, and internally runs private helpers for roles, the admin user, OAuth providers, MCP providers, SQLite/PostgreSQL migrations, `AiModelConfigs.ProviderType` backfill, legacy AI-settings migration, and bundled-skill refresh. No caller is shown.
- `kb/src/OpenDeepWiki/Infrastructure/LoggingOptions.cs` exports `LoggingOptions` with constant `SectionName = "Logging"` and settable `LogDirectory`, `RetainedFileCountLimit`, and `MinimumLevel`.
- `kb/src/OpenDeepWiki/Infrastructure/RepositoryRouteDecoder.cs` exports `DecodeOwnerAndRepo(string, string)` returning `(Owner, Repo)` and `DecodeRouteSegment(string)`.
- `kb/src/OpenDeepWiki/Infrastructure/SerilogConfiguration.cs` exports `AddSerilogLogging(this WebApplicationBuilder)` returning the builder, and `UseSerilogLogging(this WebApplication)` returning the app after registering request-logging middleware.

## Contracts

- `AddDatabase` resolves type from `Database:Type`, then `DB_TYPE`, then `"sqlite"`, lowercasing the first two; it resolves the connection string from `ConnectionStrings:Default`, then `CONNECTION_STRING`, then the hardcoded default for the type. `"sqlite"` calls `AddOpenDeepWikiSqlite`, `"postgresql"`/`"postgres"` call `AddOpenDeepWikiPostgresql`, and any other value throws `InvalidOperationException`; `GetDefaultConnectionString` also throws for unknown types.
- `InitializeAsync` calls `EnsureCreatedAsync` only when `IContext` is a `DbContext`. Seeding is existence-checked by name/email with `!IsDeleted` filters: roles `Admin` and `User`, OAuth providers `github` and `gitee` (inserted with `IsActive = false` and placeholder client IDs), and an admin user for `admin@​routin.ai` that is silently skipped if that user already exists or the `Admin` role is absent. The MCP provider `OpenDeepWiki Global MCP` is skipped if soft-deleted, inserted if absent, and otherwise only its `ServerUrl` is corrected to `/api/mcp`.
- Schema patching branches on whether `Database.ProviderName` contains `Sqlite` (case-insensitive); the non-SQLite branch is the PostgreSQL one. Both branches use `CREATE TABLE/INDEX IF NOT EXISTS` and add missing columns, covering `GraphifyArtifacts`, `ApiKeys`, `AiProviderConfigs`, `AiModelConfigs`, `BranchGenerationTasks`, `RepositoryGenerationLocks`, `WikiGenerationSlots`, `WikiPageGenerationRecords`, `WikiRegenerationStates`, plus column additions on existing tables. In SQLite, the unique index on `IncrementalUpdateTasks.MergeCommitSha` is created after that column is added.
- `BackfillOpenAIResponsesModelProviderTypesAsync` only touches non-deleted models whose `ProviderType` is null/whitespace, sets it from `AiProviderResolver.NormalizeModelProviderType(null, model.ModelId)` when non-null, stamps `UpdatedAt = DateTime.UtcNow`, and saves only if something changed.
- Failure behaviour differs by step: `MigrateAiConfigurationAsync` and `RefreshBundledSkillsAsync` catch `Exception`, log a warning via `ILoggerFactory` if one is resolvable, and swallow; the remaining steps in `InitializeAsync` have no try/catch, so failures propagate. `DecodeRouteSegment` returns the input unchanged for null/empty or `%`-free values and on any exception from `Uri.UnescapeDataString`.
- `LoggingOptions` defaults are `LogDirectory = "logs"`, `RetainedFileCountLimit = 31`, `MinimumLevel = "Information"`. `AddSerilogLogging` roots a relative log directory at `AppContext.BaseDirectory`, creates it, parses `MinimumLevel` case-insensitively with fallback to `Information`, then hardcodes overrides including `OpenDeepWiki` at `Debug` and several `Microsoft*`/`System` namespaces at `Warning`. Console receives logs at the configured minimum; the file sink receives only `Error`, rolls daily, uses `RetainedFileCountLimit`, and is `shared: true`. Request logging enriches `RequestId`, `ClientIP`, `UserAgent`, `RequestHost`, `RequestScheme`, `QueryString`, and `UserId`/`UserName` when authenticated, and classifies exceptions or status ≥500 as `Error`, ≥400 as `Warning`, `/health` paths as `Verbose`, elapsed >5000 ms as `Warning`, otherwise `Information`.

## Connections

- `DatabaseServiceExtensions.cs` depends on `OpenDeepWiki.Postgresql` (`AddOpenDeepWikiPostgresql`) and `OpenDeepWiki.Sqlite` (`AddOpenDeepWikiSqlite`), plus `IConfiguration`/`IServiceCollection` abstractions.
- `DbInitializer.cs` depends on `OpenDeepWiki.EFCore.IContext`, `OpenDeepWiki.Entities` (`User`, `Role`, `UserRole`, `OAuthProvider`, `McpProvider`), EF Core (`DbContext`, `ExecuteSqlRawAsync`), `OpenDeepWiki.Services.AI.AiProviderResolver`, `IAiConfigurationMigrationService`, `IAdminToolsService`, `SystemSettingDefaults`, and raw SQLite/PostgreSQL SQL.
- `SerilogConfiguration.cs` depends on Serilog and ASP.NET Core hosting types, and reads `LoggingOptions` from configuration; `LoggingOptions.cs` itself has no dependencies shown.

## Review notes

- Check SQLite/PostgreSQL parity whenever DDL changes: table/column sets, index names and uniqueness, and type mappings (e.g. `TEXT`/`INTEGER` vs quoted identifiers, `TIMESTAMP WITH TIME ZONE`, `BOOLEAN`, `NUMERIC(18, 8)`) must stay equivalent, and column-before-index ordering must be preserved.
- Check idempotency and ordering in `InitializeAsync`: seeding runs before schema patching, and the patching assumes tables such as `Repositories` and `IncrementalUpdateTasks` already exist; re-runs must not duplicate seed rows or fail on existing columns.
- Check changes to hardcoded values: the default connection strings, the seeded admin account, placeholder OAuth credentials and `localhost:8080` redirect URIs, and the MCP tool list are embedded in code.
- Check the two swallowed migrations: failures there only surface as warnings, so verify callers do not assume AI-settings migration or skill refresh succeeded.
- Check `DecodeRouteSegment` for double-decoding or `%`-containing legitimate names, since a single `UnescapeDataString` pass is applied whenever `%` is present.
- Check logging changes against the hardcoded `OpenDeepWiki` `Debug` override and the Error-only file sink, which together can diverge console and file output regardless of configured `MinimumLevel`.

<!-- openwiki:generated -->

## Files

- `kb/src/OpenDeepWiki/Infrastructure/DatabaseServiceExtensions.cs`
- `kb/src/OpenDeepWiki/Infrastructure/DbInitializer.cs`
- `kb/src/OpenDeepWiki/Infrastructure/LoggingOptions.cs`
- `kb/src/OpenDeepWiki/Infrastructure/RepositoryRouteDecoder.cs`
- `kb/src/OpenDeepWiki/Infrastructure/SerilogConfiguration.cs`
