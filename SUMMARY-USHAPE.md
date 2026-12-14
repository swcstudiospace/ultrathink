# SUMMARY - U-SHAPE

Superseded internal summary removed. Current behaviour is defined by
`src/think/shape.ts`, `src/think/pipeline.ts` (per-node selection, one
selector call per node needing selection in every wave, including
multi-node waves; a node whose selector reply stays unusable after retries
is degraded (conclusion and totEvidence cleared), never delivered a
deterministic fallback verdict), and ADR-0006.
There is no wave-bundled selector in production.
