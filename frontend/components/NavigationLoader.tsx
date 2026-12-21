"use client";

import { useEffect, useRef } from "react";
import { usePathname, useSearchParams } from "next/navigation";

export function NavigationLoader() {
  const pathname = usePathname();
  const query = useSearchParams().toString();
  const barRef = useRef<HTMLDivElement>(null);
  const animation = useRef<Animation | null>(null);

  useEffect(() => {
    const bar = barRef.current;
    if (!bar) return;
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    let timeout: ReturnType<typeof setTimeout> | undefined;

    const finish = () => {
      clearTimeout(timeout);
      const start = getComputedStyle(bar).transform;
      animation.current?.cancel();
      animation.current = bar.animate([
        { transform: reducedMotion ? "scaleX(1)" : start, opacity: 1 },
        { transform: "scaleX(1)", opacity: 1, offset: 0.75 },
        { transform: "scaleX(1)", opacity: 0 },
      ], { duration: reducedMotion ? 180 : 420, easing: "ease-out" });
    };

    const start = (event: Event) => {
      const target = new URL((event as CustomEvent<string>).detail, location.href);
      if (target.pathname === pathname && target.searchParams.toString() === query) return;
      clearTimeout(timeout);
      animation.current?.cancel();
      animation.current = bar.animate([
        { transform: reducedMotion ? "scaleX(1)" : "scaleX(.02)", opacity: 1 },
        { transform: reducedMotion ? "scaleX(1)" : "scaleX(.92)", opacity: 1 },
      ], { duration: 8000, easing: "cubic-bezier(.12,.75,.2,1)", fill: "forwards" });
      // Interrupted navigations can leave the current URL intact.
      timeout = setTimeout(finish, 15000);
    };

    finish();
    window.addEventListener("app:navigating", start);
    window.addEventListener("app:tab-changed", finish);
    return () => {
      clearTimeout(timeout);
      window.removeEventListener("app:navigating", start);
      window.removeEventListener("app:tab-changed", finish);
    };
  }, [pathname, query]);

  return <div ref={barRef} className="navigation-progress" aria-hidden="true" />;
}
