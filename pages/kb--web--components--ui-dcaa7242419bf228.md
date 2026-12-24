<!-- openwiki:v1 {"module":"kb/web/components/ui","sourcesHash":"7b0e3afd89b1d6310814b70e7391bdeb02fa5bcc29cc5a7faaf8efd10ee0b29f","sourceSha":"cadc01fe66a4639ad4e84a52a565c769e1e61757","sources":["kb/web/components/ui/accordion.tsx","kb/web/components/ui/alert-dialog.tsx","kb/web/components/ui/alert.tsx","kb/web/components/ui/avatar.tsx","kb/web/components/ui/badge.tsx","kb/web/components/ui/button-group.tsx","kb/web/components/ui/button.tsx","kb/web/components/ui/card.tsx","kb/web/components/ui/checkbox.tsx","kb/web/components/ui/dialog.tsx","kb/web/components/ui/dropdown-menu.tsx","kb/web/components/ui/empty.tsx","kb/web/components/ui/input-group.tsx","kb/web/components/ui/input-otp.tsx","kb/web/components/ui/input.tsx","kb/web/components/ui/item.tsx","kb/web/components/ui/label.tsx","kb/web/components/ui/menubar.tsx","kb/web/components/ui/navigation-menu.tsx","kb/web/components/ui/pagination.tsx","kb/web/components/ui/popover.tsx","kb/web/components/ui/progress.tsx","kb/web/components/ui/scroll-area.tsx","kb/web/components/ui/select.tsx","kb/web/components/ui/separator.tsx","kb/web/components/ui/skeleton.tsx","kb/web/components/ui/slider.tsx","kb/web/components/ui/sonner.tsx","kb/web/components/ui/spinner.tsx","kb/web/components/ui/switch.tsx","kb/web/components/ui/table.tsx","kb/web/components/ui/tabs.tsx","kb/web/components/ui/textarea.tsx"]} -->
# kb/web/components/ui

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module provides reusable styled UI primitives that wrap native elements and third-party controls for the web application.

## Interface

Exports in `kb/web/components/ui/accordion.tsx`: `Accordion`, `AccordionItem`, `AccordionTrigger`, `AccordionContent`; in `kb/web/components/ui/alert-dialog.tsx`: `AlertDialog`, `AlertDialogPortal`, `AlertDialogOverlay`, `AlertDialogTrigger`, `AlertDialogContent`, `AlertDialogHeader`, `AlertDialogFooter`, `AlertDialogTitle`, `AlertDialogDescription`, `AlertDialogAction`, `AlertDialogCancel`; in `kb/web/components/ui/alert.tsx`: `Alert`, `AlertTitle`, `AlertDescription`; in `kb/web/components/ui/avatar.tsx`: `Avatar`, `AvatarImage`, `AvatarFallback`; in `kb/web/components/ui/badge.tsx`: `Badge`, `badgeVariants`, `BadgeProps`; in `kb/web/components/ui/button-group.tsx`: `ButtonGroup`, `ButtonGroupSeparator`, `ButtonGroupText`, `buttonGroupVariants`; in `kb/web/components/ui/button.tsx`: `Button`, `buttonVariants`; in `kb/web/components/ui/card.tsx`: `Card`, `CardHeader`, `CardFooter`, `CardTitle`, `CardAction`, `CardDescription`, `CardContent`; in `kb/web/components/ui/checkbox.tsx`: `Checkbox`; in `kb/web/components/ui/dialog.tsx`: `Dialog`, `DialogPortal`, `DialogOverlay`, `DialogClose`, `DialogTrigger`, `DialogContent`, `DialogHeader`, `DialogFooter`, `DialogTitle`, `DialogDescription`; in `kb/web/components/ui/dropdown-menu.tsx`: `DropdownMenu`, `DropdownMenuPortal`, `DropdownMenuTrigger`, `DropdownMenuContent`, `DropdownMenuGroup`, `DropdownMenuLabel`, `DropdownMenuItem`, `DropdownMenuCheckboxItem`, `DropdownMenuRadioGroup`, `DropdownMenuRadioItem`, `DropdownMenuSeparator`, `DropdownMenuShortcut`, `DropdownMenuSub`, `DropdownMenuSubTrigger`, `DropdownMenuSubContent`; in `kb/web/components/ui/empty.tsx`: `Empty`, `EmptyHeader`, `EmptyTitle`, `EmptyDescription`, `EmptyContent`, `EmptyMedia`; in `kb/web/components/ui/input-group.tsx`: `InputGroup`, `InputGroupAddon`, `InputGroupButton`, `InputGroupText`, `InputGroupInput`, `InputGroupTextarea`; in `kb/web/components/ui/input-otp.tsx`: `InputOTP`, `InputOTPGroup`, `InputOTPSlot`, `InputOTPSeparator`; in `kb/web/components/ui/input.tsx`: `Input`; in `kb/web/components/ui/item.tsx`: `Item`, `ItemMedia`, `ItemContent`, `ItemActions`, `ItemGroup`, `ItemSeparator`, `ItemTitle`, `ItemDescription`, `ItemHeader`, `ItemFooter`; in `kb/web/components/ui/label.tsx`: `Label`; in `kb/web/components/ui/menubar.tsx`: `Menubar`, `MenubarPortal`, `MenubarMenu`, `MenubarTrigger`, `MenubarContent`, `MenubarGroup`, `MenubarSeparator`, `MenubarLabel`, `MenubarItem`, `MenubarShortcut`, `MenubarCheckboxItem`, `MenubarRadioGroup`, `MenubarRadioItem`, `MenubarSub`, `MenubarSubTrigger`, `MenubarSubContent`; in `kb/web/components/ui/navigation-menu.tsx`: `NavigationMenu`, `NavigationMenuList`, `NavigationMenuItem`, `NavigationMenuContent`, `NavigationMenuTrigger`, `NavigationMenuLink`, `NavigationMenuIndicator`, `NavigationMenuViewport`, `navigationMenuTriggerStyle`; in `kb/web/components/ui/pagination.tsx`: `Pagination`, `PaginationContent`, `PaginationLink`, `PaginationItem`, `PaginationPrevious`, `PaginationNext`, `PaginationEllipsis`; in `kb/web/components/ui/popover.tsx`: `Popover`, `PopoverTrigger`, `PopoverContent`, `PopoverAnchor`; in `kb/web/components/ui/progress.tsx`: `Progress`; in `kb/web/components/ui/scroll-area.tsx`: `ScrollArea`, `ScrollBar`; in `kb/web/components/ui/select.tsx`: `Select`, `SelectContent`, `SelectGroup`, `SelectItem`, `SelectLabel`, `SelectScrollDownButton`, `SelectScrollUpButton`, `SelectSeparator`, `SelectTrigger`, `SelectValue`; in `kb/web/components/ui/separator.tsx`: `Separator`; in `kb/web/components/ui/skeleton.tsx`: `Skeleton`; in `kb/web/components/ui/slider.tsx`: `Slider`; in `kb/web/components/ui/sonner.tsx`: `Toaster`; in `kb/web/components/ui/spinner.tsx`: `Spinner`; in `kb/web/components/ui/switch.tsx`: `Switch`; in `kb/web/components/ui/table.tsx`: `Table`, `TableHeader`, `TableBody`, `TableFooter`, `TableHead`, `TableRow`, `TableCell`, `TableCaption`; in `kb/web/components/ui/tabs.tsx`: `Tabs`, `TabsList`, `TabsTrigger`, `TabsContent`; in `kb/web/components/ui/textarea.tsx`: `Textarea`. No external callers are shown in the given source; internal callers include `AlertDialogAction`/`AlertDialogCancel` using `buttonVariants`, `PaginationPrevious`/`PaginationNext` using `PaginationLink`, `NavigationMenu` conditionally rendering `NavigationMenuViewport`, and `InputGroupButton`/`InputGroupInput`/`InputGroupTextarea` wrapping `Button`/`Input`/`Textarea`.

## Contracts

Most wrappers spread remaining props onto the underlying primitive or element and merge a caller `className` after base classes with `cn`, so later classes can override styling. Most set a stable `data-slot` attribute, with exceptions visible in the source such as `Badge`, `AlertDialogAction`, `AlertDialogCancel`, the `kb/web/components/ui/dialog.tsx` exports, `InputGroupText`, and `Spinner`. Variant props are typed from `cva` definitions where present; defaults include `variant="default"` for `Alert`, `Badge`, and `Button`, `size="default"` for `Button`, `orientation="horizontal"` for `ButtonGroup`, `align="inline-start"` for `InputGroupAddon`, `type="button"` and `variant="ghost"` for `InputGroupButton`, `viewport=true` for `NavigationMenu`, `sideOffset=4` for `DropdownMenuContent` and `PopoverContent`, `align="center"` for `PopoverContent`, `position="item-aligned"` for `SelectContent`, and `decorative=true`, `orientation="horizontal"` for `Separator`. No validation or error handling is implemented; invalid, disabled, open, checked, and active states are expressed through attributes and conditional classes. `Progress` in `kb/web/components/ui/progress.tsx` treats a missing `value` as `0` via `(value || 0)`. `Slider` in `kb/web/components/ui/slider.tsx` derives thumb count from array `value`, array `defaultValue`, or `[min, max]`. `InputOTP` slot rendering tolerates a missing context entry with `?? {}`. `DialogContent` always renders a close button with translated screen-reader text; `AlertDialogContent`, `DropdownMenuContent`, `MenubarContent`, `SelectContent`, and `PopoverContent` always render through a portal, and `AlertDialogContent` always includes its overlay.

## Connections

Interactive primitives depend on `radix-ui`; icons depend on `lucide-react`; variant definitions depend on `class-variance-authority`. Almost every file depends on `cn` from `@​/lib/utils`. `kb/web/components/ui/input-otp.tsx` depends on `input-otp`; `kb/web/components/ui/sonner.tsx` depends on `sonner` and `next-themes`; `kb/web/components/ui/dialog.tsx` depends on `useTranslations` from `@​/hooks/use-translations`. `kb/web/components/ui/button-group.tsx` and `kb/web/components/ui/item.tsx` depend on `Separator`; `kb/web/components/ui/input-group.tsx` depends on `Button`, `Input`, and `Textarea`. Files with interactive primitives, hooks, or context use the `"use client"` directive, while purely presentational files such as `kb/web/components/ui/alert.tsx`, `kb/web/components/ui/card.tsx`, `kb/web/components/ui/input.tsx`, and `kb/web/components/ui/table.tsx` do not.

## Review notes

Check changes to exported names, variant keys, and default values, because callers can rely on them through props and `data-variant`, `data-size`, `data-orientation`, and `data-slot` selectors used by sibling styling. Check any change to `data-slot` values or DOM composition, especially portal/overlay structure, automatically inserted icons, scroll buttons, viewport, separator, and close-button elements. Check `className` merge order and whether `className` is applied to the outer primitive or an inner element, as in `AccordionContent` and `InputOTP`. Check removal of `"use client"` from files using Radix primitives, `React.useContext`, `React.useMemo`, or `useTheme`/`useTranslations`. Check updates to shared variant helpers, since `buttonVariants` is reused by alert-dialog actions, input-group buttons, and pagination links.

<!-- openwiki:generated -->

## Files

- `kb/web/components/ui/accordion.tsx`
- `kb/web/components/ui/alert-dialog.tsx`
- `kb/web/components/ui/alert.tsx`
- `kb/web/components/ui/avatar.tsx`
- `kb/web/components/ui/badge.tsx`
- `kb/web/components/ui/button-group.tsx`
- `kb/web/components/ui/button.tsx`
- `kb/web/components/ui/card.tsx`
- `kb/web/components/ui/checkbox.tsx`
- `kb/web/components/ui/dialog.tsx`
- `kb/web/components/ui/dropdown-menu.tsx`
- `kb/web/components/ui/empty.tsx`
- `kb/web/components/ui/input-group.tsx`
- `kb/web/components/ui/input-otp.tsx`
- `kb/web/components/ui/input.tsx`
- `kb/web/components/ui/item.tsx`
- `kb/web/components/ui/label.tsx`
- `kb/web/components/ui/menubar.tsx`
- `kb/web/components/ui/navigation-menu.tsx`
- `kb/web/components/ui/pagination.tsx`
- `kb/web/components/ui/popover.tsx`
- `kb/web/components/ui/progress.tsx`
- `kb/web/components/ui/scroll-area.tsx`
- `kb/web/components/ui/select.tsx`
- `kb/web/components/ui/separator.tsx`
- `kb/web/components/ui/skeleton.tsx`
- `kb/web/components/ui/slider.tsx`
- `kb/web/components/ui/sonner.tsx`
- `kb/web/components/ui/spinner.tsx`
- `kb/web/components/ui/switch.tsx`
- `kb/web/components/ui/table.tsx`
- `kb/web/components/ui/tabs.tsx`
- `kb/web/components/ui/textarea.tsx`
