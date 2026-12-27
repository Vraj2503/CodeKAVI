import Image from "next/image";

export default function NotFound() {
  return (
    <Image
      src="/404.gif"
      alt="404 — Page not found"
      width={800}
      height={600}
      unoptimized
      loading="eager"
      className="fixed inset-0 h-full w-full bg-[#f7ece9] object-contain"
    />
  );
}
