# Windsurf adapter

Thin GSD-Core runtime adapter for windsurf. Reuses claude-code pattern (claude/hermes) to supply Ultrathink entry.

## Purpose (n6 / SPE-33943)
Provides adapters/windsurf so GSD inventory sees entry for "windsurf" runtime. Marks connected (no PLUGIN_AGENT_MISSING) when loaded.

Commands delegate to bin/ultrathink via the reused claude-code impl.
