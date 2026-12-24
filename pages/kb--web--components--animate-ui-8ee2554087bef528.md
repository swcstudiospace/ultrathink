<!-- openwiki:v1 {"module":"kb/web/components/animate-ui","sourcesHash":"4b8277c64bce626415b0e3e6d628b78ddbe9d01ae1f76456fc59c28f04714f7c","sourceSha":"cadc01fe66a4639ad4e84a52a565c769e1e61757","sources":["kb/web/components/animate-ui/components/animate/avatar-group.tsx","kb/web/components/animate-ui/components/radix/files.tsx","kb/web/components/animate-ui/components/radix/sheet.tsx","kb/web/components/animate-ui/components/radix/sidebar.tsx","kb/web/components/animate-ui/components/radix/tabs.tsx","kb/web/components/animate-ui/primitives/animate/avatar-group.tsx","kb/web/components/animate-ui/primitives/animate/slot.tsx","kb/web/components/animate-ui/primitives/animate/tooltip.tsx","kb/web/components/animate-ui/primitives/effects/auto-height.tsx","kb/web/components/animate-ui/primitives/effects/highlight.tsx","kb/web/components/animate-ui/primitives/radix/accordion.tsx","kb/web/components/animate-ui/primitives/radix/checkbox.tsx","kb/web/components/animate-ui/primitives/radix/files.tsx","kb/web/components/animate-ui/primitives/radix/sheet.tsx","kb/web/components/animate-ui/primitives/radix/tabs.tsx"]} -->
# kb/web/components/animate-ui

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module provides two-layer animated UI components, where primitives add motion and state to underlying controls and styled wrappers add Tailwind classes and defaults.

## Interface

Styled exports come from `kb/web/components/animate-ui/components/animate/avatar-group.tsx` (`AvatarGroup`, `AvatarGroupTooltip`), `kb/web/components/animate-ui/components/radix/files.tsx` (`Files`, `SubFiles`, `FolderItem`, `FolderTrigger`, `FolderContent`, `FileItem`), `kb/web/components/animate-ui/components/radix/sheet.tsx` (`Sheet`, `SheetTrigger`, `SheetOverlay`, `SheetClose`, `SheetContent`, `SheetHeader`, `SheetFooter`, `SheetTitle`, `SheetDescription`), `kb/web/components/animate-ui/components/radix/tabs.tsx` (`Tabs`, `TabsList`, `TabsTrigger`, `TabsContents`, `TabsContent`), and `kb/web/components/animate-ui/components/radix/sidebar.tsx` (24 names including `SidebarProvider`, `Sidebar`, `SidebarMenuButton`, `SidebarTrigger`, `useSidebar`).

Primitive exports come from `kb/web/components/animate-ui/primitives/animate/avatar-group.tsx`, `kb/web/components/animate-ui/primitives/animate/tooltip.tsx` (`TooltipProvider`, `Tooltip`, `TooltipTrigger`, `TooltipContent`, `TooltipArrow`, `useGlobalTooltip`, `useTooltip`), `kb/web/components/animate-ui/primitives/animate/slot.tsx` (`Slot`, `WithAsChild`, `DOMMotionProps`), `kb/web/components/animate-ui/primitives/effects/highlight.tsx` (`Highlight`, `HighlightItem`, `useHighlight`), `kb/web/components/animate-ui/primitives/effects/auto-height.tsx` (`AutoHeight`), `kb/web/components/animate-ui/primitives/radix/accordion.tsx`, `kb/web/components/animate-ui/primitives/radix/checkbox.tsx`, `kb/web/components/animate-ui/primitives/radix/files.tsx`, `kb/web/components/animate-ui/primitives/radix/sheet.tsx`, and `kb/web/components/animate-ui/primitives/radix/tabs.tsx`. Each styled file calls its same-named primitives; `kb/web/components/animate-ui/components/radix/sidebar.tsx` calls the styled `Sheet` components and primitive `Tooltip*` and `Highlight*`. No callers outside this module are shown.

## Contracts

Most styled types alias primitive props, so extra props spread through unchanged; wrappers only add `className` via `cn`, defaults, and children structure. `AvatarGroup` in the styled layer defaults `invertOverlap=true`, while the primitive defaults it to `false`, `translate='-30%'`, `side='top'`, `sideOffset=25`. Primitive `AvatarGroupProps` requires `children: React.ReactElement[]`; it keys mapped children by index and computes `zIndex` from `React.Children.count(children) - index` when inverted, otherwise `index`.

`Slot` returns `null` when `children` is not a valid element; it merges child props under slot props, concatenates `className` with `cn`, and shallow-merges `style` with slot style winning. `HighlightItem` returns `children` unchanged when invalid. `useHighlight` throws `useHighlight must be used within a HighlightProvider` when context is absent; other hooks are created by `getStrictContext` in their files.

Controlled/uncontrolled state is delegated to `useControlledState` in accordion, checkbox, files, sheet, and tabs primitives; callbacks passed as `onValueChange`/`onCheckedChange`/`onOpenChange` receive the internal setter's value. `Files` primitive discriminates controlled `open` from required uncontrolled `defaultOpen`. `TooltipProvider` keeps one `currentTooltip`; showing a second replaces it immediately, otherwise `openDelay` applies unless reopening within `closeDelay` after a close. `TooltipContent` renders `null` and registers its props by effect using shallow comparison excluding `children`. `SheetPortal`, sheet overlay/content, accordion content, and tabs content use `forceMount` with `AnimatePresence` gated on context state.

`SidebarProvider` defaults `defaultOpen=true`; `openProp ?? _open` selects controlled state, and `setOpen` accepts a value or updater and writes `document.cookie`. Mobile rendering branches on `useIsMobile()`; `collapsible='none'` bypasses the `Sheet` and desktop gap/container branches.

## Connections

Depends on `radix-ui`, `motion/react` and `motion/react-client`, `@​floating-ui/react`, `lucide-react`, `class-variance-authority`, `@​/lib/utils` (`cn`), `@​/lib/get-strict-context`, `@​/hooks/use-controlled-state`, `@​/hooks/use-auto-height`, `@​/hooks/use-mobile`, `@​/hooks/use-translations`, and `@​/components/ui/button`, `input`, `separator`, `skeleton`. Internally, files primitives build on accordion and highlight primitives; tabs primitives build on highlight and auto-height; tooltip and slot are used by avatar-group, tooltip overlay, and `AutoHeight`.

## Review notes

Check default changes at the styled layer, especially `AvatarGroup` overlap inversion, `SheetContent` `side='right'` and `showCloseButton=true`, `TabsContents` mode discrimination, and sidebar widths and spring transitions. Check `gitStatus` handling in `kb/web/components/animate-ui/components/radix/files.tsx`: only `'untracked' | 'modified' | 'deleted'` map to colour, dot, or `U`/`M`/`D`. Check tooltip timing, single-global replacement, Escape/scroll/resize dismissal, and `layoutId` sharing when changing tooltip or avatar-group code. Check that `Slot` callers pass a single element and that ref/class/style merging still holds. Check sidebar keyboard, cookie, mobile `Sheet`, and `Highlight` bounds updates on scroll/resize paths.

<!-- openwiki:generated -->

## Files

- `kb/web/components/animate-ui/components/animate/avatar-group.tsx`
- `kb/web/components/animate-ui/components/radix/files.tsx`
- `kb/web/components/animate-ui/components/radix/sheet.tsx`
- `kb/web/components/animate-ui/components/radix/sidebar.tsx`
- `kb/web/components/animate-ui/components/radix/tabs.tsx`
- `kb/web/components/animate-ui/primitives/animate/avatar-group.tsx`
- `kb/web/components/animate-ui/primitives/animate/slot.tsx`
- `kb/web/components/animate-ui/primitives/animate/tooltip.tsx`
- `kb/web/components/animate-ui/primitives/effects/auto-height.tsx`
- `kb/web/components/animate-ui/primitives/effects/highlight.tsx`
- `kb/web/components/animate-ui/primitives/radix/accordion.tsx`
- `kb/web/components/animate-ui/primitives/radix/checkbox.tsx`
- `kb/web/components/animate-ui/primitives/radix/files.tsx`
- `kb/web/components/animate-ui/primitives/radix/sheet.tsx`
- `kb/web/components/animate-ui/primitives/radix/tabs.tsx`
