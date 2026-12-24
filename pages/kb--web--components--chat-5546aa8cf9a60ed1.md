<!-- openwiki:v1 {"module":"kb/web/components/chat","sourcesHash":"646ca15422c68ed64099132e4755e80a553442a853f4b11fbe7d74f69622d1a6","sourceSha":"cadc01fe66a4639ad4e84a52a565c769e1e61757","sources":["kb/web/components/chat/chat-assistant.tsx","kb/web/components/chat/chat-message.tsx","kb/web/components/chat/chat-panel.tsx","kb/web/components/chat/embed-chat-widget.tsx","kb/web/components/chat/floating-ball.tsx","kb/web/components/chat/image-upload.tsx","kb/web/components/chat/index.ts","kb/web/components/chat/model-selector.tsx"]} -->
# kb/web/components/chat

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module provides the client-side chat UI for the knowledge base, including the in-app assistant, a standalone embeddable widget, and their message, model, and image subcomponents.

## Interface

- `kb/web/components/chat/index.ts` re-exports all public names below; no external caller is shown in the given source.
- `kb/web/components/chat/chat-assistant.tsx` exports `ChatAssistant` (`context: DocContext`, optional `appId`, `iconUrl`), `buildCatalogMenu`, and types `ChatAssistantProps` and `RepoTreeNode`. `ChatAssistant` renders `FloatingBall` and `ChatPanel` from the same directory.
- `kb/web/components/chat/chat-panel.tsx` exports `ChatPanel` (`isOpen`, `onClose`, `context`, optional `appId`) and `ChatPanelProps`. `ChatPanel` renders `ChatMessageItem` and `ModelSelector`.
- `kb/web/components/chat/chat-message.tsx` exports `ChatMessageItem` and `ChatMessageProps`; its other renderers (`QuotedTextDisplay`, `ThinkingDisplay`, `ToolCallDisplay`, `ToolResultDisplay`, `TextContentDisplay`, `ContentBlockRenderer`, `MarkdownCode`) are file-local.
- `kb/web/components/chat/floating-ball.tsx` exports `FloatingBall` and `FloatingBallProps` (`enabled`, `isOpen`, `onToggle`, optional `iconUrl`, `className`).
- `kb/web/components/chat/model-selector.tsx` exports `ModelSelector` and `ModelSelectorProps` (`models`, `selectedModelId`, `onModelChange`, optional `disabled`).
- `kb/web/components/chat/image-upload.tsx` exports `ImageUpload`, `ImageUploadProps`, and re-exports `validateImageFile`, `fileToBase64`, `validateBase64Image`, `getMimeTypeFromBase64`, `SUPPORTED_IMAGE_TYPES`, and `MAX_IMAGE_SIZE`.
- `kb/web/components/chat/embed-chat-widget.tsx` exports `EmbedChatWidget` and `EmbedChatWidgetProps` (`appId`, optional `iconUrl`, `position`, `theme`, `apiBaseUrl`); it does not use `ChatPanel`, `FloatingBall`, or `ChatMessageItem`.

## Contracts

- `ChatAssistant` returns `null` while its initial `getChatConfig()` call is pending; on rejection it logs, sets `isEnabled` to `false`, and clears loading in `finally`. `FloatingBall` itself also returns `null` when `enabled` is false.
- `ChatPanel` returns `null` when `isOpen` is false. Its width defaults to 420, is clamped to 320–800 during drag and on load from `localStorage`, and is written back on mouse-up. It aborts the in-flight stream on unmount via `AbortController`.
- `ChatPanel.handleSend` returns without sending when input, images, and quoted text are all empty, and sets a non-retryable `MODEL_UNAVAILABLE` error when no model is selected. Stream `error` events and thrown errors populate an `ErrorState`; `done` clears `lastRequest`, which gates the retry button together with `error.retryable`.
- `ChatMessageItem` renders `contentBlocks` in array order for non-user messages when that array is non-empty; otherwise it falls back to legacy `thinking`, `toolCalls`, and Markdown `content` fields. `ThinkingDisplay` and `QuotedTextDisplay` return `null` for empty input; unknown block types render `null`. Messages with `isHidden` (used for tool results in `ChatPanel`) are filtered out of the visible list.
- `ModelSelector` filters to `isEnabled` models and renders a plain text placeholder instead of a select when none remain.
- `ImageUpload` enforces `maxImages` (default 5) during selection, skips files failing `validateImageFile`, reports accumulated errors joined with `; ` through `onError`, and resets the file input after each selection. `ChatPanel` duplicates type (`png/jpeg/gif/webp`) and 10 MB checks inline rather than using `ImageUpload`.
- `EmbedChatWidget` returns `null` while loading or when disabled. It retries a send up to `DEFAULT_MAX_RETRIES` (2) times with delay `1000 * retryCount` ms for HTTP 5xx/429, `AbortError` timeouts (30 s via `fetchWithTimeout`), and fetch `TypeError`s; on terminal failure it sets an error and removes the placeholder assistant message.

## Connections

- `kb/web/components/chat/chat-assistant.tsx` and `kb/web/components/chat/chat-panel.tsx` depend on `@​/lib/chat-api` (`getChatConfig`, `getAvailableModels`, `streamChat`, `createChatShare`, DTO converters, error helpers) and on `next-intl` for translations and locale.
- `kb/web/components/chat/chat-panel.tsx` and `kb/web/components/chat/chat-message.tsx` depend on `@​/hooks/use-chat-history` for message state and types; `chat-panel.tsx` also uses `@​/components/ui/button`, `textarea`, `scroll-area`, `dialog`, and `input`.
- `kb/web/components/chat/chat-message.tsx` uses `react-markdown` with `remark-gfm`; `kb/web/components/chat/embed-chat-widget.tsx` instead fetches `${apiBaseUrl}/api/v1/embed/config` and `/api/v1/embed/stream` directly and renders Markdown through a regex pipeline ending in `dangerouslySetInnerHTML`.
- `kb/web/components/chat/image-upload.tsx` depends on `@​/lib/image-validation`; the other components use `@​/lib/utils` (`cn`) and `lucide-react` icons.

## Review notes

- Check the retry paths: `handleRetry` in both `kb/web/components/chat/chat-panel.tsx` and `kb/web/components/chat/embed-chat-widget.tsx` calls state setters for input/images and then immediately invokes `handleSend`, which reads the closed-over state values.
- Check stream-event handling in `ChatPanel` when `thinking`, `tool_call`, or `tool_result` events interleave, since blocks are located with `findLast`/`findIndex` and mutated before being copied into `updateMessage`.
- Check the selection listener in `ChatPanel`: the `selectionchange` handler is added anonymously inside the effect and not removed in cleanup, unlike the named `mouseup` handler.
- Check any change to the regex transforms or URL test (`https?:`, `/`, `#`) in `MessageContent` in `kb/web/components/chat/embed-chat-widget.tsx`, because output reaches `dangerouslySetInnerHTML`.
- Check divergence between the two image paths: inline validation in `ChatPanel` versus `ImageUpload`/`@​/lib/image-validation`, including count limits and error reporting.

<!-- openwiki:generated -->

## Files

- `kb/web/components/chat/chat-assistant.tsx`
- `kb/web/components/chat/chat-message.tsx`
- `kb/web/components/chat/chat-panel.tsx`
- `kb/web/components/chat/embed-chat-widget.tsx`
- `kb/web/components/chat/floating-ball.tsx`
- `kb/web/components/chat/image-upload.tsx`
- `kb/web/components/chat/index.ts`
- `kb/web/components/chat/model-selector.tsx`
