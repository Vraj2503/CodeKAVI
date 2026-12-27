"use client";

import { ContentLoader } from "@/components/twin-orbit";
import dynamic from "next/dynamic";
import { useParams } from "next/navigation";

const TourView = dynamic(() => import("@/components/tour/TourView"), {
  ssr: false,
  loading: () => <ContentLoader>Opening Tour…</ContentLoader>,
});

export default function TourPage() {
  const { repoId } = useParams<{ repoId: string }>();
  return <TourView key={repoId} repoId={repoId} />;
}
