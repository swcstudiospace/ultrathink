using System;
using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.EntityFrameworkCore.Migrations;
using OpenDeepWiki.Postgresql;

#nullable disable

namespace OpenDeepWiki.Postgresql.Migrations
{
    [DbContext(typeof(PostgresqlDbContext))]
    [Migration("20261215000000_AddWikiIncrementalImpact")]
    public partial class AddWikiIncrementalImpact : Migration
    {
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.AddColumn<string>(
                name: "MergeCommitSha",
                table: "IncrementalUpdateTasks",
                type: "character varying(40)",
                maxLength: 40,
                nullable: true);
            migrationBuilder.AddColumn<string>(
                name: "ChangedPathsJson",
                table: "IncrementalUpdateTasks",
                type: "text",
                nullable: true);

            migrationBuilder.CreateTable(
                name: "WikiPageGenerationRecords",
                columns: table => new
                {
                    Id = table.Column<string>(type: "text", maxLength: 36, nullable: false),
                    RunId = table.Column<string>(type: "character varying(36)", maxLength: 36, nullable: false),
                    RepositoryBranchId = table.Column<string>(type: "character varying(36)", maxLength: 36, nullable: false),
                    BranchLanguageId = table.Column<string>(type: "character varying(36)", maxLength: 36, nullable: false),
                    MergeCommitSha = table.Column<string>(type: "character varying(40)", maxLength: 40, nullable: true),
                    PreviousCommitSha = table.Column<string>(type: "character varying(40)", maxLength: 40, nullable: true),
                    ChangedPathsJson = table.Column<string>(type: "text", nullable: true),
                    CatalogPath = table.Column<string>(type: "character varying(1000)", maxLength: 1000, nullable: false),
                    ImpactReason = table.Column<string>(type: "character varying(64)", maxLength: 64, nullable: true),
                    BeforeContentSha256 = table.Column<string>(type: "character varying(64)", maxLength: 64, nullable: true),
                    AfterContentSha256 = table.Column<string>(type: "character varying(64)", maxLength: 64, nullable: true),
                    ModelId = table.Column<string>(type: "character varying(200)", maxLength: 200, nullable: true),
                    ToolCallCount = table.Column<int>(type: "integer", nullable: true),
                    Status = table.Column<int>(type: "integer", nullable: false),
                    Error = table.Column<string>(type: "text", nullable: true),
                    CreatedAt = table.Column<DateTime>(type: "timestamp with time zone", nullable: false),
                    UpdatedAt = table.Column<DateTime>(type: "timestamp with time zone", nullable: true),
                    DeletedAt = table.Column<DateTime>(type: "timestamp with time zone", nullable: true),
                    IsDeleted = table.Column<bool>(type: "boolean", nullable: false),
                    Version = table.Column<byte[]>(type: "bytea", rowVersion: true, nullable: true)
                },
                constraints: table =>
                {
                    table.PrimaryKey("PK_WikiPageGenerationRecords", x => x.Id);
                });

            migrationBuilder.CreateIndex(
                name: "IX_WikiPageGenerationRecords_RunId",
                table: "WikiPageGenerationRecords",
                column: "RunId");

            migrationBuilder.CreateIndex(
                name: "IX_WikiPageGenerationRecords_BranchLanguageId_CatalogPath_CreatedAt",
                table: "WikiPageGenerationRecords",
                columns: new[] { "BranchLanguageId", "CatalogPath", "CreatedAt" });

            migrationBuilder.CreateIndex(
                name: "IX_WikiPageGenerationRecords_RepositoryBranchId_CreatedAt",
                table: "WikiPageGenerationRecords",
                columns: new[] { "RepositoryBranchId", "CreatedAt" });

            migrationBuilder.CreateTable(
                name: "WikiRegenerationStates",
                columns: table => new
                {
                    Id = table.Column<string>(type: "text", maxLength: 36, nullable: false),
                    BranchLanguageId = table.Column<string>(type: "character varying(36)", maxLength: 36, nullable: false),
                    LastIncrementalRunId = table.Column<string>(type: "character varying(36)", maxLength: 36, nullable: true),
                    LastIncrementalMergeSha = table.Column<string>(type: "character varying(40)", maxLength: 40, nullable: true),
                    ConsecutiveFailures = table.Column<int>(type: "integer", nullable: false),
                    DriftFlag = table.Column<bool>(type: "boolean", nullable: false),
                    DriftReason = table.Column<string>(type: "character varying(500)", maxLength: 500, nullable: true),
                    DriftRecordedAt = table.Column<DateTime>(type: "timestamp with time zone", nullable: true),
                    DriftRecordedBy = table.Column<string>(type: "character varying(200)", maxLength: 200, nullable: true),
                    NeedsFollowUpCount = table.Column<int>(type: "integer", nullable: false),
                    CreatedAt = table.Column<DateTime>(type: "timestamp with time zone", nullable: false),
                    UpdatedAt = table.Column<DateTime>(type: "timestamp with time zone", nullable: true),
                    DeletedAt = table.Column<DateTime>(type: "timestamp with time zone", nullable: true),
                    IsDeleted = table.Column<bool>(type: "boolean", nullable: false),
                    Version = table.Column<byte[]>(type: "bytea", rowVersion: true, nullable: true)
                },
                constraints: table =>
                {
                    table.PrimaryKey("PK_WikiRegenerationStates", x => x.Id);
                });

            migrationBuilder.CreateIndex(
                name: "IX_WikiRegenerationStates_BranchLanguageId",
                table: "WikiRegenerationStates",
                column: "BranchLanguageId",
                unique: true,
                filter: "\"IsDeleted\" = false");

            migrationBuilder.CreateIndex(
                name: "IX_IncrementalUpdateTasks_RepositoryId_BranchId_MergeCommitSha",
                table: "IncrementalUpdateTasks",
                columns: new[] { "RepositoryId", "BranchId", "MergeCommitSha" },
                unique: true,
                filter: "\"MergeCommitSha\" IS NOT NULL AND \"IsDeleted\" = false");
        }

        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropTable(name: "WikiPageGenerationRecords");
            migrationBuilder.DropTable(name: "WikiRegenerationStates");
            migrationBuilder.DropColumn(name: "MergeCommitSha", table: "IncrementalUpdateTasks");
            migrationBuilder.DropColumn(name: "ChangedPathsJson", table: "IncrementalUpdateTasks");
        }
    }
}
