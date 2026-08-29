"use client";

import dynamic from "next/dynamic";

const Converter = dynamic(() => import("@/components/Converter"), {
  ssr: false,
  loading: () => (
    <main className="mx-auto flex min-h-dvh w-full max-w-lg items-center justify-center px-4">
      <p className="text-sm text-[var(--muted)]">Loading converter…</p>
    </main>
  ),
});

export default function HomePage() {
  return <Converter />;
}
