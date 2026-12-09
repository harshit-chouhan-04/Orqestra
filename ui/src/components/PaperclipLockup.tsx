import type { SVGProps } from "react";
import { BRAND_NAME } from "@/lib/brand";

interface PaperclipLockupProps extends Omit<SVGProps<SVGSVGElement>, "children"> {
  decorative?: boolean;
  title?: string;
}

// A neutral ring mark (the same geometry as `public/favicon.svg`). The ring is
// drawn as an even-odd path so it scales cleanly at any size.
const BRAND_MARK_RING_PATH =
  "M12 3.5a8.5 8.5 0 1 0 0 17a8.5 8.5 0 1 0 0-17zM12 5.75a6.25 6.25 0 1 1 0 12.5a6.25 6.25 0 1 1 0-12.5z";

function BrandMarkShapes() {
  return (
    <>
      <path fillRule="evenodd" d={BRAND_MARK_RING_PATH} />
      <circle cx="12" cy="12" r="3" />
    </>
  );
}

/**
 * The product lockup: the ring mark plus a text wordmark of `BRAND_NAME`.
 * Everything fills `currentColor`, so it follows the theme. The wordmark is
 * set in the page's own font and stretched to a fixed length so the viewBox
 * stays stable.
 *
 * Size it with a height class (`h-5 w-auto`); width follows the aspect.
 * (The component keeps its upstream name so merges stay simple.)
 */
export function PaperclipLockup({
  decorative = false,
  title = BRAND_NAME,
  className,
  ...rest
}: PaperclipLockupProps) {
  return (
    <svg
      {...rest}
      className={className}
      viewBox="0 0 120 24"
      fill="currentColor"
      role={decorative ? undefined : "img"}
      aria-hidden={decorative ? true : undefined}
      aria-label={decorative ? undefined : title}
      focusable="false"
    >
      <BrandMarkShapes />
      <text
        x="30"
        y="18"
        fontFamily="inherit"
        fontSize="18"
        fontWeight="600"
        textLength="88"
        lengthAdjust="spacingAndGlyphs"
      >
        {BRAND_NAME}
      </text>
    </svg>
  );
}

/** The mark alone, square. */
export function PaperclipMark({
  decorative = false,
  title = BRAND_NAME,
  className,
  ...rest
}: PaperclipLockupProps) {
  return (
    <svg
      {...rest}
      className={className}
      viewBox="0 0 24 24"
      fill="currentColor"
      role={decorative ? undefined : "img"}
      aria-hidden={decorative ? true : undefined}
      aria-label={decorative ? undefined : title}
      focusable="false"
    >
      <BrandMarkShapes />
    </svg>
  );
}
