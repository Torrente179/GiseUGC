import { clsx, type ClassValue } from "clsx"

/**
 * Joins class names. It does not resolve Tailwind conflicts: tailwind-merge is
 * 12 KB gzipped on every page, and no caller passes two competing utilities.
 * A component that accepts overriding utilities should call twMerge itself
 * (see ui/drawer.tsx).
 */
export function cn(...inputs: ClassValue[]) {
  return clsx(inputs)
}
