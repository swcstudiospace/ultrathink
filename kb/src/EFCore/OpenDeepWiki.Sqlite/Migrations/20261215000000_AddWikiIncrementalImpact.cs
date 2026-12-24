using System;
using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.EntityFrameworkCore.Migrations;
using OpenDeepWiki.Sqlite;

#nullable disable

namespace OpenDeepWiki.Sqlite.Migrations
{
    [DbContext(typeof(SqliteDbContext))]
    [Migration("20261215000000_AddWikiIncrementalImpact")]
    public partial class AddWikiIncrementalImpact : Migration
    {
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.AddColumn<string>(
                name: "MergeCommitSha",
                table: "IncrementalUpdateTasks",
                type: "TEXT",
                maxLength: 40,
                nullable: true);
            migrationBuilder.AddColumn<string>(
                name: "ChangedPathsJson",
                table: "IncrementalUpdateTasks",
                type: "TEXT",
                nullable: true);

            migrationBuilder.CreateTable(
                name: "WikiPageGenerationRecords",
                columns: table => new
                {
                    Id = table.Column<string>(type: "TEXT", maxLength: 36, nullable: false),
                    RunId = table.Column<string>(type: "TEXT", maxLength: 36, nullable: false),
                    RepositoryBranchId = table.Column<string>(type: "TEXT", maxLength: 36, nullable: false),
                    BranchLanguageId = table.Column<string>(type: "TEXT", maxLength: 36, nullable: false),
                    MergeCommitSha = table.Column<string>(type: "TEXT", maxLength: 40, nullable: true),
                    PreviousCommitSha = table.Column<string>(type: "TEXT", maxLength: 40, nullable: true),
                    ChangedPathsJson = table.Column<string>(type: "TEXT", nullable: true),
                    CatalogPath = table.Column<string>(type: "TEXT", maxLength: 1000, nullable: false),
                    ImpactReason = table.Column<string>(type: "TEXT", maxLength: 64, nullable: true),
                    BeforeContentSha256 = table.Column<string>(type: "TEXT", maxLength: 64, nullable: true),
                    AfterContentSha256 = table.Column<string>(type: "TEXT", maxLength: 64, nullable: true),
                    ModelId = table.Column<string>(type: "TEXT", maxLength: 200, nullable: true),
                    ToolCallCount = table.Column<int>(type: "INTEGER", nullable: true),
                    Status = table.Column<int>(type: "INTEGER", nullable: false),
                    Error = table.Column<string>(type: "TEXT", nullable: true),
                    CreatedAt = table.Column<DateTime>(type: "TEXT", nullable: false),
                    UpdatedAt = table.Column<DateTime>(type: "TEXT", nullable: true),
                    DeletedAt = table.Column<DateTime>(type: "TEXT", nullable: true),
                    IsDeleted = table.Column<bool>(type: "INTEGER", nullable: false),
                    Version = table.Column<byte[]>(type: "BLOB", rowVersion: true, nullable: true)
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
                    Id = table.Column<string>(type: "TEXT", maxLength: 36, nullable: false),
                    BranchLanguageId = table.Column<string>(type: "TEXT", maxLength: 36, nullable: false),
                    LastIncrementalRunId = table.Column<string>(type: "TEXT", maxLength: 36, nullable: true),
                    LastIncrementalMergeSha = table.Column<string>(type: "TEXT", maxLength: 40, nullable: true),
                    ConsecutiveFailures = table.Column<int>(type: "INTEGER", nullable: false),
                    DriftFlag = table.Column<bool>(type: "INTEGER", nullable: false),
                    DriftReason = table.Column<string>(type: "TEXT", maxLength: 500, nullable: true),
                    DriftRecordedAt = table.Column<DateTime>(type: "TEXT", nullable: true),
                    DriftRecordedBy = table.Column<string>(type: "TEXT", maxLength: 200, nullable: true),
                    NeedsFollowUpCount = table.Column<int>(type: "INTEGER", nullable: false),
                    CreatedAt = table.Column<DateTime>(type: "TEXT", nullable: false),
                    UpdatedAt = table.Column<DateTime>(type: "TEXT", nullable: true),
                    DeletedAt = table.Column<DateTime>(type: "TEXT", nullable: true),
                    IsDeleted = table.Column<bool>(type: "INTEGER", nullable: false),
                    Version = table.Column<byte[]>(type: "BLOB", rowVersion: true, nullable: true)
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
