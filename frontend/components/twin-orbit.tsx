import { cn } from "@/lib/utils";

export function TwinOrbit({ className, ...props }: React.ComponentProps<"span">) {
  return (
    <span
      role="status"
      className={cn("twin-orbit size-[39px]", className)}
      {...props}
    >
      <span className="sr-only">Loading</span>
    </span>
  );
}

export function ContentLoader({ children }: { children: React.ReactNode }) {
  return (
    <div role="status" className="flex h-full w-full flex-col items-center justify-center gap-3 text-center text-lg font-medium text-foreground">
      <TwinOrbit data-content-loader aria-hidden="true" />
      {children}
    </div>
  );
}
