"use client";

import { createContext, useContext } from "react";
import { ThemeProvider as NextThemesProvider, useTheme } from "next-themes";

export const WorkbenchTheme = createContext<"light" | "dark" | undefined>(undefined);

export function useResolvedTheme() {
  const workbenchTheme = useContext(WorkbenchTheme);
  const { resolvedTheme } = useTheme();
  return workbenchTheme ?? resolvedTheme;
}

export function ThemeProvider({ children }: { children: React.ReactNode }) {
  return (
    <NextThemesProvider
      attribute="class"
      defaultTheme="light"
      enableSystem={false}
      disableTransitionOnChange
    >
      {children}
    </NextThemesProvider>
  );
}

// Re-export useTheme so existing imports don't break
export { useTheme } from "next-themes";
