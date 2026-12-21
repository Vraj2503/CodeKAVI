import { TwinOrbit } from "@/components/twin-orbit";

export default function Loading() {
  return (
    <div className="route-loading pointer-events-none fixed inset-0 z-50 grid place-items-center text-primary">
      <TwinOrbit data-content-loader className="size-3" />
    </div>
  );
}
