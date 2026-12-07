# Codebuddy adapter

Thin GSD-Core runtime adapter for codebuddy. Reuses claude-code pattern (claude/hermes) to supply Ultrathink entry.

## Purpose (n6 / SPE-33943)
Provides adapters/codebuddy so GSD inventory sees entry for "codebuddy" runtime. Marks connected (no PLUGIN_AGENT_MISSING) when loaded.

Commands delegate to bin/ultrathink via the reused claude-code impl.
