"use client";

import dynamic from "next/dynamic";
import { useParams } from "next/navigation";

const TourView = dynamic(() => import("@/components/tour/TourView"), {
  ssr: false,
  loading: () => <p className="m-auto text-sm text-muted-foreground" role="status">Opening Tour…</p>,
});

export default function TourPage() {
  const { repoId } = useParams<{ repoId: string }>();
  return <TourView key={repoId} repoId={repoId} />;
}
