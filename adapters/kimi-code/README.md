# Kimi-code adapter

Thin GSD-Core runtime adapter for kimi-code. Reuses claude-code pattern (claude/hermes) to supply Ultrathink entry.

## Purpose (n6 / SPE-33943)
Provides adapters/kimi-code so GSD inventory sees entry for "kimi-code" runtime. Marks connected (no PLUGIN_AGENT_MISSING) when loaded.

Commands delegate to bin/ultrathink via the reused claude-code impl.
